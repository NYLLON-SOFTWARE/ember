import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createClient, type Client } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LeaseManager,
  StaleLeaseError,
  acquireLease,
  ensureLeaseTable,
  executeFencedBatch,
  readLease,
  releaseLease,
  renewLease,
} from "./lease.ts";

const cleanupDirs: string[] = [];
const openClients: Client[] = [];

async function openTempDb(name = "lease.db"): Promise<{ client: Client; url: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ember-vercel-lease-"));
  cleanupDirs.push(dir);
  const url = pathToFileURL(path.join(dir, name)).href;
  const client = createClient({ url });
  openClients.push(client);
  return { client, url };
}

afterEach(async () => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Turso single-writer lease & atomic NOT NULL fencing", () => {
  it("acquires, prevents competing acquisition while unexpired, takes over after expiry, renews, and releases", async () => {
    const { client } = await openTempDb();
    await ensureLeaseTable(client);

    const t0 = 1_700_000_000_000;
    const lease1 = await acquireLease(client, "host-a", 10_000, { now: t0 });
    expect(lease1).toEqual({ holder: "host-a", generation: 1, expiresAt: t0 + 10_000 });

    // Competing host cannot acquire while host-a's lease is unexpired.
    expect(await acquireLease(client, "host-b", 10_000, { now: t0 + 5_000 })).toBeNull();

    // Renewal extends expiry and keeps the same generation.
    const renewed = await renewLease(client, lease1!, 10_000, t0 + 6_000);
    expect(renewed).toEqual({ holder: "host-a", generation: 1, expiresAt: t0 + 16_000 });

    // Once expired, host-b acquires with generation 2.
    const lease2 = await acquireLease(client, "host-b", 10_000, { now: t0 + 16_000 });
    expect(lease2).toEqual({ holder: "host-b", generation: 2, expiresAt: t0 + 26_000 });

    // Stale host-a renewal fails cleanly.
    expect(await renewLease(client, renewed!, 10_000, t0 + 17_000)).toBeNull();

    // Voluntary release expires host-b's lease immediately so host-c can acquire without waiting.
    expect(await releaseLease(client, lease2!, t0 + 18_000)).toBe(true);
    const current = await readLease(client);
    expect(current?.expiresAt).toBe(t0 + 17_999);

    const lease3 = await acquireLease(client, "host-c", 10_000, { now: t0 + 18_000 });
    expect(lease3).toEqual({ holder: "host-c", generation: 3, expiresAt: t0 + 28_000 });
  });

  it("atomically rolls back stale writes (0 leaked) while preserving genuine application NOT NULL errors", async () => {
    const { client } = await openTempDb();
    await ensureLeaseTable(client);
    await client.execute(
      `CREATE TABLE items (id TEXT PRIMARY KEY, body TEXT NOT NULL)`,
    );

    const t0 = 1_700_000_000_000;
    const leaseA = (await acquireLease(client, "host-a", 10_000, { now: t0 }))!;

    // Valid fenced batch commits.
    await executeFencedBatch(
      client,
      leaseA,
      [{ sql: "INSERT INTO items (id, body) VALUES (?, ?)", args: ["1", "ok"] }],
      t0 + 1_000,
    );

    // Genuine application NOT NULL violation must NOT be misclassified as StaleLeaseError.
    await expect(
      executeFencedBatch(
        client,
        leaseA,
        [{ sql: "INSERT INTO items (id, body) VALUES (?, ?)", args: ["2", null] }],
        t0 + 1_500,
      ),
    ).rejects.toSatisfy((err: unknown) => !(err instanceof StaleLeaseError));

    // Host B forces takeover (simulating split-brain failover).
    const leaseB = (await acquireLease(client, "host-b", 10_000, {
      force: true,
      now: t0 + 2_000,
    }))!;
    expect(leaseB.generation).toBe(2);

    // Stale host A attempts 10 fenced writes — 100% rejected, 0 leaked.
    for (let i = 0; i < 10; i++) {
      await expect(
        executeFencedBatch(
          client,
          leaseA,
          [{ sql: "INSERT INTO items (id, body) VALUES (?, ?)", args: [`stale-${i}`, "bad"] }],
          t0 + 2_100 + i,
        ),
      ).rejects.toBeInstanceOf(StaleLeaseError);
    }

    // Expired lease is also rejected even without a new holder.
    await expect(
      executeFencedBatch(
        client,
        leaseB,
        [{ sql: "INSERT INTO items (id, body) VALUES (?, ?)", args: ["expired", "bad"] }],
        t0 + 12_000,
      ),
    ).rejects.toBeInstanceOf(StaleLeaseError);

    const rows = await client.execute("SELECT id FROM items ORDER BY id");
    expect(rows.rows.map((r) => String(r[0]))).toEqual(["1"]);
  });

  it("LeaseManager retries during deploy handoff, mirrors lease to companion DB, and notifies onLeaseLost", async () => {
    const { url: mainUrl } = await openTempDb("main.db");
    const { url: searchUrl } = await openTempDb("search.db");

    const client1 = createClient({ url: mainUrl });
    const search1 = createClient({ url: searchUrl });
    const client2 = createClient({ url: mainUrl });
    const search2 = createClient({ url: searchUrl });
    openClients.push(client1, search1, client2, search2);

    const onLost1 = vi.fn();
    const mgr1 = new LeaseManager({
      client: client1,
      mirrorClients: [search1],
      holder: "daemon-1",
      ttlMs: 10_000,
      renewIntervalMs: 60_000,
      onLeaseLost: onLost1,
    });
    const lease1 = await mgr1.start();
    expect(lease1.generation).toBe(1);
    expect((await readLease(search1))?.generation).toBe(1);

    // Start daemon-2 while daemon-1 still holds the lease; release daemon-1 shortly after.
    const mgr2 = new LeaseManager({
      client: client2,
      mirrorClients: [search2],
      holder: "daemon-2",
      ttlMs: 10_000,
      renewIntervalMs: 60_000,
      acquireRetryMs: 25,
      acquireTimeoutMs: 5_000,
    });
    const acquiring = mgr2.start();
    setTimeout(() => {
      void mgr1.shutdown();
    }, 60);

    const lease2 = await acquiring;
    expect(lease2.holder).toBe("daemon-2");
    expect(lease2.generation).toBe(2);
    expect((await readLease(search2))?.generation).toBe(2);
    expect(onLost1).not.toHaveBeenCalled();

    // Force a takeover behind mgr2's back: next fenced write rejects and fires onLeaseLost.
    const onLost3 = vi.fn();
    const mgr2WithCallback = new LeaseManager({
      client: client2,
      mirrorClients: [search2],
      holder: "daemon-2",
      ttlMs: 10_000,
      renewIntervalMs: 60_000,
      onLeaseLost: onLost3,
    });
    await mgr2.shutdown();
    await mgr2WithCallback.start();
    await acquireLease(client1, "daemon-3", 10_000, { force: true });

    await expect(
      mgr2WithCallback.executeFencedBatch([{ sql: "SELECT 1", args: [] }]),
    ).rejects.toBeInstanceOf(StaleLeaseError);
    expect(onLost3).toHaveBeenCalledTimes(1);
    expect(mgr2WithCallback.isLost).toBe(true);
    expect(mgr2WithCallback.isHealthy).toBe(false);
    await mgr2WithCallback.shutdown();
  });

  it("evaluates expiry against SQLite DB clock when now is omitted and drains in-flight work in shutdown() after lease loss", async () => {
    const { client } = await openTempDb("dbclock.db");
    await ensureLeaseTable(client);
    await client.execute("CREATE TABLE log (v TEXT NOT NULL)");

    // Acquire a very short TTL lease using SQLite's DB clock (no explicit `now`).
    const shortLease = (await acquireLease(client, "host-short", 60))!;
    // Immediate fenced write succeeds.
    await executeFencedBatch(client, shortLease, [
      { sql: "INSERT INTO log (v) VALUES (?)", args: ["fresh"] },
    ]);

    // Wait past the 60ms TTL; SQLite's own DB clock rejects the write even with no takeover!
    await new Promise((r) => setTimeout(r, 90));
    await expect(
      executeFencedBatch(client, shortLease, [
        { sql: "INSERT INTO log (v) VALUES (?)", args: ["expired"] },
      ]),
    ).rejects.toBeInstanceOf(StaleLeaseError);
    // renewLease also refuses to resurrect an expired lease.
    expect(await renewLease(client, shortLease, 10_000)).toBeNull();

    // Verify shutdown() drains in-flight batches even if another batch triggers lease loss first!
    let releaseBlockedBatch!: () => void;
    let blockedEntered!: () => void;
    const blockedEnteredPromise = new Promise<void>((r) => {
      blockedEntered = r;
    });
    const blockedGate = new Promise<void>((r) => {
      releaseBlockedBatch = r;
    });
    let secondCallBlocked = false;
    let blockedFinished = false;

    const realBatch = client.batch.bind(client);
    const slowClient = new Proxy(client, {
      get(target, prop) {
        if (prop === "batch") {
          return async (
            stmts: Parameters<Client["batch"]>[0],
            mode?: Parameters<Client["batch"]>[1],
          ) => {
            if (
              !secondCallBlocked &&
              Array.isArray(stmts) &&
              stmts.some(
                (s) =>
                  typeof s === "object" && s !== null && "sql" in s && s.sql.includes("slow-tag"),
              )
            ) {
              secondCallBlocked = true;
              blockedEntered();
              await blockedGate;
              try {
                return await realBatch(stmts, mode);
              } finally {
                blockedFinished = true;
              }
            }
            return await realBatch(stmts, mode);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const mgr = new LeaseManager({
      client: slowClient,
      holder: "host-drain",
      ttlMs: 10_000,
      renewIntervalMs: 60_000,
    });
    await mgr.start();

    const slowBatch = mgr.executeFencedBatch([
      { sql: "INSERT INTO log (v) VALUES ('slow-tag')", args: [] },
    ]);
    await blockedEnteredPromise;

    // Force takeover and trigger lease loss from a second concurrent batch.
    await acquireLease(client, "host-new", 10_000, { force: true });
    await expect(
      mgr.executeFencedBatch([{ sql: "INSERT INTO log (v) VALUES ('fast-fail')", args: [] }]),
    ).rejects.toBeInstanceOf(StaleLeaseError);
    expect(mgr.isLost).toBe(true);

    // shutdown() MUST wait for slowBatch to finish rather than returning immediately!
    let shutdownDone = false;
    const shuttingDown = mgr.shutdown().then(() => {
      shutdownDone = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(shutdownDone).toBe(false);
    expect(blockedFinished).toBe(false);

    const slowBatchAssertion = expect(slowBatch).rejects.toBeInstanceOf(StaleLeaseError);
    releaseBlockedBatch();
    await slowBatchAssertion;
    await shuttingDown;
    expect(blockedFinished).toBe(true);
    expect(shutdownDone).toBe(true);

    // Verify isHealthy becomes false once expiresAt passes even before a renewal runs.
    let fakeNow = 1_800_000_000_000;
    const { client: healthClient } = await openTempDb("health.db");
    const healthMgr = new LeaseManager({
      client: healthClient,
      holder: "host-health",
      ttlMs: 5_000,
      renewIntervalMs: 60_000,
      now: () => fakeNow,
    });
    await healthMgr.start();
    expect(healthMgr.isHealthy).toBe(true);
    fakeNow += 5_001;
    expect(healthMgr.isHealthy).toBe(false);
    await healthMgr.shutdown();

    // Verify shutdown() during start() aborts retry wait and never leaks a lease.
    const { client: raceClient } = await openTempDb("start-race.db");
    await ensureLeaseTable(raceClient);
    await acquireLease(raceClient, "holder-blocking", 60_000);
    const waitingMgr = new LeaseManager({
      client: raceClient,
      holder: "holder-waiting",
      ttlMs: 10_000,
      acquireRetryMs: 50,
      acquireTimeoutMs: 10_000,
    });
    const starting = waitingMgr.start();
    const startingAssertion = expect(starting).rejects.toThrow(/shutting down|aborted/i);
    await new Promise((r) => setTimeout(r, 25));
    await waitingMgr.shutdown();
    await startingAssertion;
    // Calling start() after shutdown also rejects immediately.
    await expect(waitingMgr.start()).rejects.toThrow(/already stopped/i);
    expect((await readLease(raceClient))?.holder).toBe("holder-blocking");
  });

  it("rejects fenced batches when the lease row is missing and deduplicates concurrent start() calls", async () => {
    const { client } = await openTempDb("missing-row-and-dedup.db");
    await client.execute("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, val TEXT)");

    // Concurrent start() calls must share one acquisition and produce generation 1.
    const mgr = new LeaseManager({
      client,
      holder: "host-concurrent",
      ttlMs: 10_000,
      renewIntervalMs: 60_000,
    });
    const [leaseA, leaseB] = await Promise.all([mgr.start(), mgr.start()]);
    expect(leaseA.generation).toBe(1);
    expect(leaseB.generation).toBe(1);
    expect((await readLease(client))?.generation).toBe(1);

    await mgr.assertLeaseHeld();

    // Delete the id = 1 lease row entirely: executeFencedBatch and assertLeaseHeld MUST reject!
    await client.execute("DELETE FROM ember_vercel_lease WHERE id = 1");

    await expect(
      executeFencedBatch(client, leaseA, [
        { sql: "INSERT INTO items (id, val) VALUES (?, ?)", args: [1, "must-rollback"] },
      ]),
    ).rejects.toBeInstanceOf(StaleLeaseError);

    const rows = await client.execute("SELECT * FROM items");
    expect(rows.rows).toHaveLength(0);

    await expect(mgr.assertLeaseHeld()).rejects.toBeInstanceOf(StaleLeaseError);
    expect(mgr.isLost).toBe(true);
    expect(mgr.signal.aborted).toBe(true);
    await mgr.shutdown();
  });

  it("defers assertLeaseHeld expiry to SQLite and releases primary/mirrors when mirror sync fails in start()", async () => {
    // 1. Even if local cached expiresAt appears stale (e.g. renewal extended DB while mirror
    //    sync is in progress or host clock skewed forward), assertLeaseHeld lets SQLite decide.
    const { client: dbClient } = await openTempDb("clock-skew.db");
    const mgr = new LeaseManager({
      client: dbClient,
      holder: "host-skew",
      ttlMs: 10_000,
      renewIntervalMs: 60_000,
    });
    const acquired = await mgr.start();
    // Simulate DB lease renewed further into the future while in-memory expiresAt is still old:
    await dbClient.execute({
      sql: "UPDATE ember_vercel_lease SET expires_at = ?1 WHERE id = 1",
      args: [Date.now() + 60_000],
    });
    // Mutate the cached expiresAt backward by forcing a second DB check against real SQLite time:
    (acquired as { expiresAt: number }).expiresAt = Date.now() - 5_000;
    await expect(mgr.assertLeaseHeld()).resolves.toBeUndefined();
    expect(mgr.isLost).toBe(false);
    expect(mgr.signal.aborted).toBe(false);
    await mgr.shutdown();
    expect(mgr.signal.aborted).toBe(true);

    // 2. If a mirror rejects during start(), the primary and already-synced mirrors are
    //    immediately released so a successor does not block for the lease TTL.
    const { client: primary } = await openTempDb("mirror-rollback-primary.db");
    const { client: mirror1 } = await openTempDb("mirror-rollback-m1.db");
    const { client: mirror2Raw } = await openTempDb("mirror-rollback-m2.db");
    let mirror2ExecCalls = 0;
    const mirror2 = new Proxy(mirror2Raw, {
      get(target, prop) {
        if (prop === "execute") {
          const realExec = target.execute.bind(target);
          return async (stmt: Parameters<typeof target.execute>[0]) => {
            mirror2ExecCalls += 1;
            // Call 1 is ensureLeaseTable; call 2 is syncMirrorLease -> fail it!
            if (mirror2ExecCalls >= 2) {
              throw new Error("mirror2 unreachable");
            }
            return await realExec(stmt);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const failingMgr = new LeaseManager({
      client: primary,
      mirrorClients: [mirror1, mirror2],
      holder: "host-failing",
      ttlMs: 60_000,
      renewIntervalMs: 60_000,
    });
    await expect(failingMgr.start()).rejects.toThrow(/mirror2 unreachable/);

    // A successor must be able to acquire on primary immediately (without force!)
    const successor = await acquireLease(primary, "host-successor", 10_000);
    expect(successor).not.toBeNull();
    expect(successor?.holder).toBe("host-successor");
    // And mirror1's lease row was also released (expiresAt <= now).
    const m1Row = await readLease(mirror1);
    expect(m1Row).not.toBeNull();
    expect(m1Row!.expiresAt).toBeLessThanOrEqual(Date.now());
  });
});
