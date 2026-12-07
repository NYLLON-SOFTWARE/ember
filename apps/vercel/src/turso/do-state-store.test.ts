import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createClient, type Client } from "@libsql/client";
import {
  DurableObject,
  createNodeHost,
  serializeDoKvValue,
  type NodeHostEnv,
  type WorkerModule,
} from "@ember/node-host";
import { afterEach, describe, expect, it } from "vitest";
import { TursoDbDriver } from "./db-driver.ts";
import { TursoDoStateStore } from "./do-state-store.ts";
import { LeaseManager, StaleLeaseError, acquireLease } from "./lease.ts";
import { applyVercelMigrations } from "./migrations.ts";

const cleanupDirs: string[] = [];
const openClients: Client[] = [];

async function openTempUrl(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ember-vercel-do-state-"));
  cleanupDirs.push(dir);
  return pathToFileURL(path.join(dir, "state.db")).href;
}

function trackClient(url: string): Client {
  const client = createClient({ url });
  openClients.push(client);
  return client;
}

afterEach(async () => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("TursoDoStateStore", () => {
  it("persists DO KV entries and alarms in Turso across cold restarts and respects lease fencing", async () => {
    const dbUrl = await openTempUrl();

    // Daemon 1 boots, acquires lease, runs migrations, writes KV + schedules an alarm.
    const client1 = trackClient(dbUrl);
    const lease1 = new LeaseManager({
      client: client1,
      holder: "daemon-1",
      renewIntervalMs: 60_000,
    });
    await lease1.start();
    await applyVercelMigrations({
      mainClient: client1,
      leaseManager: lease1,
      migrations: [],
      searchMigrations: [],
    });

    const store1 = new TursoDoStateStore(client1, lease1);
    await store1.preload();

    const alarmEvents: string[] = [];
    class AlarmTestDo extends DurableObject {
      override async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname === "/save") {
          await this.ctx.storage.put("payload", { room: "r1", count: 42 });
          await this.ctx.storage.setAlarm(Date.now() + 80);
          return new Response("saved");
        }
        return Response.json({
          payload: await this.ctx.storage.get("payload"),
          alarm: await this.ctx.storage.getAlarm(),
        });
      }
      override async alarm(): Promise<void> {
        const payload = await this.ctx.storage.get<{ room: string; count: number }>("payload");
        alarmEvents.push(`${payload?.room}:${payload?.count}`);
      }
    }
    class IdleDo extends DurableObject {}
    const workerModule: WorkerModule = {
      default: {
        fetch(request, env) {
          return (env as NodeHostEnv).CHAT_ROOM.getByName("room-1").fetch(request);
        },
      },
      ChatRoom: AlarmTestDo,
      Workspace: IdleDo,
      SearchIndex: IdleDo,
      PasswordHasher: IdleDo,
      Unfurler: IdleDo,
      AppConnector: IdleDo,
      OutsideAi: IdleDo,
    };

    const host1 = await createNodeHost({
      workerModule,
      dbDriver: new TursoDbDriver({ mainClient: client1, leaseManager: lease1 }),
      doStateStore: store1,
    });
    await host1.fetch("http://127.0.0.1/save");

    // Shut down Daemon 1 BEFORE the 80ms alarm fires.
    await host1.dispose();
    store1.close();
    await lease1.shutdown();
    expect(alarmEvents).toEqual([]);

    // Daemon 2 boots on a fresh container (new TursoDoStateStore preloaded from Turso).
    const client2 = trackClient(dbUrl);
    const lease2 = new LeaseManager({
      client: client2,
      holder: "daemon-2",
      renewIntervalMs: 60_000,
    });
    await lease2.start();
    const store2 = new TursoDoStateStore(client2, lease2);
    await store2.preload();

    const host2 = await createNodeHost({
      workerModule,
      dbDriver: new TursoDbDriver({ mainClient: client2, leaseManager: lease2 }),
      doStateStore: store2,
    });

    try {
      // Wait for restored alarm to fire automatically on Daemon 2!
      const deadline = Date.now() + 5_000;
      while (alarmEvents.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(alarmEvents).toEqual(["r1:42"]);

      // KV remains readable after alarm completes, and persisted alarm is now cleared.
      const state = (await (await host2.fetch("http://127.0.0.1/read")).json()) as {
        payload: { room: string; count: number };
        alarm: number | null;
      };
      expect(state).toEqual({ payload: { room: "r1", count: 42 }, alarm: null });

      // Stale takeover blocks TursoDoStateStore mutations without mutating cache.
      await acquireLease(client1, "daemon-3", 10_000, { force: true });
      await expect(
        store2.putEntries("CHAT_ROOM", "hex-x", "x", [["k", serializeDoKvValue("bad")]]),
      ).rejects.toBeInstanceOf(StaleLeaseError);
      expect(store2.loadObject("CHAT_ROOM", "hex-x").exists).toBe(false);
    } finally {
      await host2.dispose();
      store2.close();
      await lease2.shutdown();
    }
  });

  it("supports deleteKeys, deleteObject, clearNamespace, and clearAll cleanly", async () => {
    const dbUrl = await openTempUrl();
    const client = trackClient(dbUrl);
    const lease = new LeaseManager({ client, holder: "daemon-ops", renewIntervalMs: 60_000 });
    await lease.start();
    await applyVercelMigrations({
      mainClient: client,
      leaseManager: lease,
      migrations: [],
      searchMigrations: [],
    });

    const store = new TursoDoStateStore(client, lease);
    await store.preload();

    await store.putEntries("CHAT_ROOM", "a", "room-a", [
      ["k1", serializeDoKvValue(1)],
      ["k2", serializeDoKvValue(2)],
    ]);
    await store.putEntries("WORKSPACE", "w", "ws", [["k", serializeDoKvValue("ok")]]);
    await store.setAlarm("CHAT_ROOM", "a", "room-a", 123_456);

    await store.deleteKeys("CHAT_ROOM", "a", ["k1"]);
    expect(store.loadObject("CHAT_ROOM", "a").entries).toEqual([["k2", 2]]);
    expect(store.loadObject("CHAT_ROOM", "a").alarmTime).toBe(123_456);

    await store.setAlarm("CHAT_ROOM", "a", "room-a", null);
    expect(store.loadObject("CHAT_ROOM", "a").alarmTime).toBeNull();

    await store.deleteObject("CHAT_ROOM", "a");
    expect(store.loadObject("CHAT_ROOM", "a").exists).toBe(false);
    expect(store.listObjects("CHAT_ROOM")).toEqual([]);
    expect(store.listObjects("WORKSPACE")).toHaveLength(1);

    await store.clearNamespace("WORKSPACE");
    expect(store.listObjects("WORKSPACE")).toEqual([]);

    await store.putEntries("CHAT_ROOM", "b", "room-b", [["x", serializeDoKvValue(true)]]);
    await store.clearAll();

    // Verify a fresh preload sees empty tables in Turso.
    const verify = new TursoDoStateStore(client, lease);
    await verify.preload();
    expect(verify.listObjects("CHAT_ROOM")).toEqual([]);
    expect(verify.listObjects("WORKSPACE")).toEqual([]);

    verify.close();
    store.close();
    await lease.shutdown();
  });
});
