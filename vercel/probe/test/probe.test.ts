import http from "node:http";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { ProbeHost } from "../daemon/src/host";
import {
  acquireLease,
  countMessagesByWriter,
  initProbeSchema,
  readLease,
  recentProbeEvents,
  StaleLeaseError,
  writeProbeMessageFenced,
} from "../shared/db";
import { runEmberSqlCheck } from "../shared/ember-sql-check";
import { ProbeGateway } from "../shared/gateway";
import { isAuthorized, type ClientFrame, type ServerFrame } from "../shared/protocol";
import { InMemoryRelay } from "../shared/redis";

const TEST_SECRET = "test-probe-secret-0123456789";

describe("Phase 0 Probe — local verification", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("fails closed when PROBE_AUTH_SECRET is unset or wrong and accepts matching Bearer/query tokens", () => {
    const prev = process.env.PROBE_AUTH_SECRET;
    try {
      delete process.env.PROBE_AUTH_SECRET;
      expect(isAuthorized(undefined, "/api/status")).toBe(false);
      expect(isAuthorized("Bearer anything", "/api/status")).toBe(false);
      process.env.PROBE_AUTH_SECRET = "   ";
      expect(isAuthorized("Bearer anything", "/api/status")).toBe(false);

      expect(isAuthorized(undefined, "/api/status", TEST_SECRET)).toBe(false);
      expect(isAuthorized("Bearer wrong", "/api/status", TEST_SECRET)).toBe(false);
      expect(isAuthorized(`Bearer ${TEST_SECRET}`, "/api/status", TEST_SECRET)).toBe(true);
      expect(isAuthorized(undefined, `/api/ws?token=${TEST_SECRET}`, TEST_SECRET)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.PROBE_AUTH_SECRET;
      else process.env.PROBE_AUTH_SECRET = prev;
    }
  });

  it("refuses every stale write atomically under the SQLite NOT NULL lease fence (Gate 0 #5) without misclassifying duplicate message IDs", async () => {
    const db = createClient({ url: ":memory:" });
    cleanups.push(() => db.close());
    await initProbeSchema(db);

    const leaseA = await acquireLease(db, "daemon-a", 30_000);
    expect(leaseA).not.toBeNull();
    expect(leaseA!.generation).toBe(1);

    // Active holder succeeds.
    await writeProbeMessageFenced(db, leaseA!, {
      id: "ok-1",
      channel: "ch",
      seq: 1,
      payloadBytes: 32,
      createdAt: Date.now(),
    });
    expect(await countMessagesByWriter(db, leaseA!.generation)).toBe(1);

    // Duplicate primary key must fail with a regular DB error, NOT StaleLeaseError.
    let dupError: unknown;
    try {
      await writeProbeMessageFenced(db, leaseA!, {
        id: "ok-1",
        channel: "ch",
        seq: 2,
        payloadBytes: 32,
        createdAt: Date.now(),
      });
    } catch (error) {
      dupError = error;
    }
    expect(dupError).toBeDefined();
    expect(dupError).not.toBeInstanceOf(StaleLeaseError);

    // Competing host takes over with higher generation.
    const leaseB = await acquireLease(db, "daemon-b", 30_000, { force: true });
    expect(leaseB).not.toBeNull();
    expect(leaseB!.generation).toBe(2);

    // Every stale write from A is refused and rolls back completely.
    for (let i = 0; i < 25; i++) {
      await expect(
        writeProbeMessageFenced(db, leaseA!, {
          id: `stale-${i}`,
          channel: "ch",
          seq: i + 2,
          payloadBytes: 32,
          createdAt: Date.now(),
        }),
      ).rejects.toBeInstanceOf(StaleLeaseError);
    }

    // Still only the 1 pre-takeover row from generation 1.
    expect(await countMessagesByWriter(db, leaseA!.generation)).toBe(1);

    // New holder writes cleanly.
    await writeProbeMessageFenced(db, leaseB!, {
      id: "ok-2",
      channel: "ch",
      seq: 2,
      payloadBytes: 32,
      createdAt: Date.now(),
    });
    expect(await countMessagesByWriter(db, leaseB!.generation)).toBe(1);
  });

  it("runs all 93 Ember migrations, 7 search migrations (FTS5 porter), recursive filters, 200-message rekey batch, and refuses populated DBs unless allowDestructive is set", async () => {
    const db = createClient({ url: ":memory:" });
    cleanups.push(() => db.close());

    const report = await runEmberSqlCheck(db, { writeBatchIterations: 10 });
    expect(report.errors).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.sqliteVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(report.migrationsApplied).toBeGreaterThanOrEqual(93);
    expect(report.searchMigrationsApplied).toBeGreaterThanOrEqual(7);
    expect(report.ftsPorterMatchCount).toBe(1);
    expect(report.markedSnippetWorked).toBe(true);
    expect(report.recursiveFilterWithLimitMinusOneOrdered).toBe(true);
    expect(report.rekey200StatementCount).toBe(401);
    expect(report.fencedBatchAbortWorked).toBe(true);

    // Second run against the now-populated DB must refuse unless allowDestructive is passed.
    await expect(runEmberSqlCheck(db, { writeBatchIterations: 5 })).rejects.toThrow(/allow-destructive/i);
    const second = await runEmberSqlCheck(db, { writeBatchIterations: 5, allowDestructive: true });
    expect(second.ok).toBe(true);
  });

  it("drains queued accepted sends during shutdown and keeps daemon healthy on duplicate message IDs", async () => {
    const db = createClient({ url: ":memory:" });
    const relay = new InMemoryRelay();
    let leaseLostCount = 0;
    const host = new ProbeHost(db, relay, {
      holder: "daemon-drain",
      deploymentId: "test-dpl",
      leaseRenewMs: 5_000,
      onLeaseLost: () => {
        leaseLostCount++;
      },
    });
    cleanups.push(async () => {
      await host.shutdown("cleanup");
      await relay.close();
      db.close();
    });

    await host.start();
    const outFrames: unknown[] = [];
    const outAbort = new AbortController();
    cleanups.push(() => outAbort.abort());
    void relay.consumeOut("gw-drain", outAbort.signal, (msg) => {
      outFrames.push(msg);
    });

    // Queue multiple sends back-to-back on the same channel, then immediately shut down.
    await relay.publishIn({ kind: "channel.open", gatewayId: "gw-drain", socketId: "s1", channel: "drain-ch", sentAt: Date.now() });
    await relay.publishIn({ kind: "send", gatewayId: "gw-drain", socketId: "s1", id: "d-1", channel: "drain-ch", payloadBytes: 16, tClient: Date.now(), sentAt: Date.now() });
    await relay.publishIn({ kind: "send", gatewayId: "gw-drain", socketId: "s1", id: "d-1", channel: "drain-ch", payloadBytes: 16, tClient: Date.now(), sentAt: Date.now() });
    await relay.publishIn({ kind: "send", gatewayId: "gw-drain", socketId: "s1", id: "d-2", channel: "drain-ch", payloadBytes: 16, tClient: Date.now(), sentAt: Date.now() });
    // Yield a microtask so InMemoryRelay delivers all four into ProbeHost's channel queue.
    await new Promise((r) => setTimeout(r, 5));

    await host.shutdown("SIGTERM");
    expect(leaseLostCount).toBe(0);
    // Both distinct sends ("d-1" and "d-2") must have committed during drain!
    expect(await countMessagesByWriter(db, 1)).toBe(2);
    // The duplicate "d-1" returned an ordinary error frame without dropping the daemon lease.
    expect(outFrames.some((f) => typeof f === "object" && f !== null && (f as { kind?: string; id?: string }).kind === "error" && (f as { id?: string }).id === "d-1")).toBe(true);
  });

  it("completes 1,000 cross-gateway channel handovers with frames in flight and zero loss or duplication (M11 / Gate 0 #4)", async () => {
    const db = createClient({ url: ":memory:" });
    const relay = new InMemoryRelay();
    const host = new ProbeHost(db, relay, { holder: "daemon-local", deploymentId: "test-dpl", leaseRenewMs: 500 });
    await host.start();

    // Two distinct gateway instances simulating handover across different Vercel Function instances!
    const gwA = new ProbeGateway(relay, { gatewayId: "gw-a", deploymentId: "test-dpl", maxDurationSec: 800, cutoffLeadSec: 75, authSecret: TEST_SECRET });
    const gwB = new ProbeGateway(relay, { gatewayId: "gw-b", deploymentId: "test-dpl", maxDurationSec: 800, cutoffLeadSec: 75, authSecret: TEST_SECRET });

    const startWsServer = async (gw: ProbeGateway) => {
      const server = http.createServer();
      const wss = new WebSocketServer({ server });
      gw.attach(wss);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      cleanups.push(async () => {
        await gw.close();
        wss.close();
        await new Promise<void>((r) => server.close(() => r()));
      });
      return `ws://127.0.0.1:${port}`;
    };

    cleanups.push(async () => {
      await host.shutdown("test");
      await relay.close();
      db.close();
    });

    const urlA = await startWsServer(gwA);
    const urlB = await startWsServer(gwB);

    // Unauthorized WebSocket connection must be closed with 4401.
    const unauthCode = await new Promise<number>((resolve, reject) => {
      const bad = new WebSocket(urlA);
      bad.once("close", (code) => resolve(code));
      bad.once("error", reject);
    });
    expect(unauthCode).toBe(4401);

    const connect = async (url: string) => {
      const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${TEST_SECRET}` } });
      const frames: ServerFrame[] = [];
      const listeners = new Set<(f: ServerFrame) => void>();
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString("utf8")) as ServerFrame;
        frames.push(parsed);
        for (const l of listeners) l(parsed);
      });
      await new Promise<void>((r, rej) => {
        ws.once("open", () => r());
        ws.once("error", rej);
      });
      const waitFor = <T extends ServerFrame["type"]>(
        type: T,
        pred?: (f: Extract<ServerFrame, { type: T }>) => boolean,
      ): Promise<Extract<ServerFrame, { type: T }>> => {
        const idx = frames.findIndex((f) => f.type === type && (!pred || pred(f as Extract<ServerFrame, { type: T }>)));
        if (idx >= 0) {
          const [hit] = frames.splice(idx, 1);
          return Promise.resolve(hit as Extract<ServerFrame, { type: T }>);
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${type}`)), 5_000);
          const fn = (f: ServerFrame) => {
            if (f.type === type && (!pred || pred(f as Extract<ServerFrame, { type: T }>))) {
              clearTimeout(timer);
              listeners.delete(fn);
              const pos = frames.indexOf(f);
              if (pos >= 0) frames.splice(pos, 1);
              resolve(f as Extract<ServerFrame, { type: T }>);
            }
          };
          listeners.add(fn);
        });
      };
      const hello = await waitFor("hello");
      cleanups.push(() => ws.close());
      return {
        ws,
        hello,
        send: (frame: ClientFrame) => ws.send(JSON.stringify(frame)),
        waitFor,
        onFrame: (fn: (f: ServerFrame) => void) => listeners.add(fn),
      };
    };

    const sockA = await connect(urlA);
    const sockB = await connect(urlB);

    // Quick ping check on Gateway A.
    sockA.send({ type: "ping", t: 123 });
    const pong = await sockA.waitFor("pong");
    expect(pong.t).toBe(123);
    expect(pong.gatewayId).toBe("gw-a");

    const channel = "handover-ch";
    const seenIds = new Set<string>();
    const seenSeqs: number[] = [];
    let wireDuplicates = 0;
    let nextExpectedSeq = 1;
    const reorderBuffer = new Map<number, Extract<ServerFrame, { type: "deliver" }>>();

    const track = (f: ServerFrame) => {
      if (f.type !== "deliver" || f.channel !== channel) return;
      if (seenIds.has(f.id) || reorderBuffer.has(f.seq)) {
        wireDuplicates++;
        return;
      }
      reorderBuffer.set(f.seq, f);
      while (reorderBuffer.has(nextExpectedSeq)) {
        const next = reorderBuffer.get(nextExpectedSeq)!;
        reorderBuffer.delete(nextExpectedSeq);
        seenIds.add(next.id);
        seenSeqs.push(next.seq);
        nextExpectedSeq++;
      }
    };
    sockA.onFrame(track);
    sockB.onFrame(track);

    let active = sockA;
    let standby = sockB;
    active.send({ type: "channel.open", channel });
    await active.waitFor("channel.opened", (f) => f.channel === channel);

    const HANDOVERS = 1_000;
    for (let h = 0; h < HANDOVERS; h++) {
      const id = `msg-${h}`;
      active.send({ type: "send", id, channel, payloadBytes: 64, tClient: Date.now() });

      const fromSocketId = active.hello.socketId;
      const toSocketId = standby.hello.socketId;
      standby.send({
        type: "channel.handover",
        channel,
        fromSocketId,
      });

      await Promise.all([
        active.waitFor("channel.handover_marker", (f) => f.channel === channel && f.toSocketId === toSocketId),
        standby.waitFor("channel.handed_over", (f) => f.channel === channel && f.fromSocketId === fromSocketId),
      ]);

      const deadline = Date.now() + 5_000;
      while (!seenIds.has(id)) {
        if (Date.now() > deadline) throw new Error(`Missing frame ${id} at handover ${h}`);
        await new Promise((r) => setTimeout(r, 1));
      }

      const prev = active;
      active = standby;
      standby = prev;
    }

    expect(seenIds.size).toBe(HANDOVERS);
    expect(wireDuplicates).toBe(0);
    expect(seenSeqs).toEqual(Array.from({ length: HANDOVERS }, (_, i) => i + 1));

    // Verify graceful SIGTERM releases the lease and records daemon.stopped (M9).
    await host.shutdown("SIGTERM");
    const leaseAfter = await readLease(db);
    expect(leaseAfter).not.toBeNull();
    expect(leaseAfter!.expiresAt).toBeLessThanOrEqual(Date.now());
    const events = await recentProbeEvents(db, 10);
    expect(events.some((e) => e.kind === "daemon.stopped")).toBe(true);
  }, 30_000);
});
