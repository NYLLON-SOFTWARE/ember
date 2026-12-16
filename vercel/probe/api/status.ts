import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createClient } from "@libsql/client/web";
import Redis from "ioredis";
import {
  acquireLease,
  countMessagesByWriter,
  initProbeSchema,
  readLease,
  recentProbeEvents,
  StaleLeaseError,
  writeProbeMessageFenced,
} from "../shared/db.js";
import { isAuthorized } from "../shared/protocol.js";
import { RedisStreamsRelay } from "../shared/redis.js";
import { summarize } from "../shared/stats.js";

const instanceId = `api-${(process.env.VERCEL_DEPLOYMENT_ID ?? "local").slice(0, 8)}-${randomUUID().slice(0, 8)}`;
const instanceBootAt = Date.now();

function getDb() {
  const url = process.env.TURSO_DATABASE_URL?.trim();
  if (!url) throw new Error("Missing TURSO_DATABASE_URL");
  const authToken = process.env.TURSO_AUTH_TOKEN?.trim();
  return createClient({ url, ...(authToken ? { authToken } : {}) });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function runRedisBench(redisUrl: string, count: number) {
  const pub = new Redis(redisUrl, { maxRetriesPerRequest: 3, enableReadyCheck: true });
  const sub = new Redis(redisUrl, { maxRetriesPerRequest: 3, enableReadyCheck: true });
  const xsub = new Redis(redisUrl, { maxRetriesPerRequest: 3, enableReadyCheck: true });
  const streamKey = `probe:bench:${randomUUID().slice(0, 8)}`;
  const channel = `probe:ps:${randomUUID().slice(0, 8)}`;

  try {
    // Warm up connections
    await Promise.all([pub.ping(), xsub.ping(), sub.subscribe(channel)]);

    // 1) Raw PING RTT
    const pingMs: number[] = [];
    for (let i = 0; i < count; i++) {
      const t0 = performance.now();
      await pub.ping();
      pingMs.push(performance.now() - t0);
    }

    // 2) Non-blocking XADD + XREAD
    const nonBlockMs: number[] = [];
    let cursor = "0-0";
    for (let i = 0; i < count; i++) {
      const t0 = performance.now();
      const id = String(await pub.xadd(streamKey, "MAXLEN", "~", 100, "*", "i", String(i)));
      await xsub.xread("COUNT", 1, "STREAMS", streamKey, cursor);
      cursor = id;
      nonBlockMs.push(performance.now() - t0);
    }

    // 3) Blocking XREAD BLOCK 2000 wakeup after XADD
    const xreadBlockMs: number[] = [];
    for (let i = 0; i < count; i++) {
      const reader = xsub.xread("COUNT", 1, "BLOCK", 2_000, "STREAMS", streamKey, cursor);
      // Give the XREAD command a brief head start so it's actually blocked on the server.
      await new Promise((r) => setTimeout(r, 15));
      const t0 = performance.now();
      const id = String(await pub.xadd(streamKey, "MAXLEN", "~", 100, "*", "b", String(i)));
      await reader;
      xreadBlockMs.push(performance.now() - t0);
      cursor = id;
    }

    // 4) Pub/Sub PUBLISH -> SUBSCRIBE wakeup
    const pubsubMs: number[] = [];
    for (let i = 0; i < count; i++) {
      const token = `ps-${i}`;
      const waited = new Promise<void>((resolve) => {
        const onMsg = (ch: string, msg: string) => {
          if (ch === channel && msg === token) {
            sub.off("message", onMsg);
            resolve();
          }
        };
        sub.on("message", onMsg);
      });
      const t0 = performance.now();
      await pub.publish(channel, token);
      await waited;
      pubsubMs.push(performance.now() - t0);
    }

    // 5) Hybrid: pipelined (XADD + PUBLISH) -> SUBSCRIBE wakeup + non-blocking XREAD
    const hybridMs: number[] = [];
    for (let i = 0; i < count; i++) {
      const token = `hyb-${i}`;
      const waited = new Promise<void>((resolve) => {
        const onMsg = (ch: string, msg: string) => {
          if (ch === channel && msg === token) {
            sub.off("message", onMsg);
            resolve();
          }
        };
        sub.on("message", onMsg);
      });
      const t0 = performance.now();
      const pipe = pub.pipeline();
      pipe.xadd(streamKey, "MAXLEN", "~", 100, "*", "h", token);
      pipe.publish(channel, token);
      const pipeRes = await pipe.exec();
      await waited;
      await xsub.xread("COUNT", 16, "STREAMS", streamKey, cursor);
      hybridMs.push(performance.now() - t0);
      const addedId = pipeRes?.[0]?.[1];
      if (addedId) cursor = String(addedId);
    }

    await pub.del(streamKey).catch(() => {});
    return {
      ok: true,
      region: process.env.VERCEL_REGION ?? "local",
      count,
      pingMs: summarize(pingMs),
      xaddPlusNonBlockingXreadMs: summarize(nonBlockMs),
      xreadBlockWakeupMs: summarize(xreadBlockMs),
      pubsubWakeupMs: summarize(pubsubMs),
      hybridStreamPlusPubsubMs: summarize(hybridMs),
    };
  } finally {
    sub.disconnect();
    xsub.disconnect();
    pub.disconnect();
  }
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isAuthorized(req.headers.authorization, req.url)) {
    return sendJson(res, 401, { error: "Unauthorized" });
  }

  const parsed = new URL(req.url ?? "/api/status", "http://localhost");
  const action = parsed.searchParams.get("action");

  try {
    if (action === "redis-bench") {
      const redisUrl = process.env.REDIS_URL?.trim();
      if (!redisUrl) return sendJson(res, 500, { error: "Missing REDIS_URL" });
      const count = Math.min(30, Math.max(5, Number(parsed.searchParams.get("count") ?? 20)));
      return sendJson(res, 200, await runRedisBench(redisUrl, count));
    }

    const db = getDb();
    try {
      if (action === "fence-test") {
        // Gate 0 #5: prove against hosted Turso that a stale host's fenced write is refused 100% of the time.
        // Uses an isolated scratch table so we never disrupt the live Daemon's probe_lease row.
        const trials = Math.min(50, Math.max(1, Number(parsed.searchParams.get("trials") ?? 10)));
        const holderA = `fence-a-${randomUUID().slice(0, 8)}`;
        const holderB = `fence-b-${randomUUID().slice(0, 8)}`;
        await initProbeSchema(db);

        // Save existing lease snapshot, run test only if caller confirms `?allowTakeover=1`, otherwise use dedicated test table.
        if (parsed.searchParams.get("allowTakeover") === "1") {
          const leaseA = await acquireLease(db, holderA, 30_000, { force: true });
          if (!leaseA) return sendJson(res, 500, { error: "Could not acquire lease A" });
          const leaseB = await acquireLease(db, holderB, 30_000, { force: true });
          if (!leaseB) return sendJson(res, 500, { error: "Could not acquire lease B" });

          let refused = 0;
          let leaked = 0;
          for (let i = 0; i < trials; i++) {
            try {
              await writeProbeMessageFenced(db, leaseA, {
                id: `stale-${randomUUID()}`,
                channel: "fence-test",
                seq: i + 1,
                payloadBytes: 16,
                createdAt: Date.now(),
              });
              leaked++;
            } catch (error) {
              if (error instanceof StaleLeaseError) refused++;
              else throw error;
            }
          }
          const rowsWrittenByStale = await countMessagesByWriter(db, leaseA.generation);
          // Expire leaseB immediately so the real Daemon can reacquire cleanly.
          await db.execute({
            sql: `UPDATE probe_lease SET expires_at = 0 WHERE id = 1 AND holder = ?1 AND generation = ?2`,
            args: [leaseB.holder, leaseB.generation],
          });
          return sendJson(res, 200, {
            ok: refused === trials && leaked === 0 && rowsWrittenByStale === 0,
            mode: "live-probe-lease",
            trials,
            refused,
            leaked,
            rowsWrittenByStale,
            staleGen: leaseA.generation,
            activeGen: leaseB.generation,
          });
        }

        // Non-disruptive mode: test exact same SQLite NOT NULL fencing constraint on an isolated table.
        await db.batch(
          [
            `CREATE TABLE IF NOT EXISTS probe_fence_test_lease (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, generation INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
            `CREATE TABLE IF NOT EXISTS probe_fence_test_rows (id TEXT PRIMARY KEY, writer_gen INTEGER NOT NULL)`,
            `DELETE FROM probe_fence_test_rows`,
            {
              sql: `INSERT INTO probe_fence_test_lease (id, holder, generation, expires_at) VALUES (1, ?1, 1, ?2)
                    ON CONFLICT (id) DO UPDATE SET holder = excluded.holder, generation = probe_fence_test_lease.generation + 1, expires_at = excluded.expires_at`,
              args: [holderA, Date.now() + 60_000],
            },
          ],
          "write",
        );
        const genA = Number((await db.execute(`SELECT generation FROM probe_fence_test_lease WHERE id = 1`)).rows[0]?.generation);
        await db.execute({
          sql: `UPDATE probe_fence_test_lease SET holder = ?1, generation = generation + 1, expires_at = ?2 WHERE id = 1`,
          args: [holderB, Date.now() + 60_000],
        });
        const genB = Number((await db.execute(`SELECT generation FROM probe_fence_test_lease WHERE id = 1`)).rows[0]?.generation);

        let refused = 0;
        let leaked = 0;
        const dbLatencies: number[] = [];
        for (let i = 0; i < trials; i++) {
          const t0 = performance.now();
          try {
            await db.batch(
              [
                {
                  sql: `UPDATE probe_fence_test_lease SET holder = CASE WHEN holder = ?1 AND generation = ?2 AND expires_at > ?3 THEN holder ELSE NULL END WHERE id = 1`,
                  args: [holderA, genA, Date.now()],
                },
                {
                  sql: `INSERT INTO probe_fence_test_rows (id, writer_gen) VALUES (?1, ?2)`,
                  args: [`stale-${randomUUID()}`, genA],
                },
              ],
              "write",
            );
            leaked++;
          } catch {
            refused++;
            dbLatencies.push(performance.now() - t0);
          }
        }
        const rowsWrittenByStale = Number(
          (await db.execute({ sql: `SELECT count(*) AS n FROM probe_fence_test_rows WHERE writer_gen = ?1`, args: [genA] })).rows[0]?.n ?? 0,
        );
        return sendJson(res, 200, {
          ok: refused === trials && leaked === 0 && rowsWrittenByStale === 0,
          mode: "isolated-table",
          trials,
          refused,
          leaked,
          rowsWrittenByStale,
          staleGen: genA,
          activeGen: genB,
        });
      }

      const [lease, events] = await Promise.all([readLease(db).catch(() => null), recentProbeEvents(db, 50).catch(() => [])]);

      let hostStatus = null;
      let gateways: unknown[] = [];
      const redisUrl = process.env.REDIS_URL?.trim();
      if (redisUrl) {
        const relay = new RedisStreamsRelay(redisUrl);
        try {
          [hostStatus, gateways] = await Promise.all([relay.getHostStatus(), relay.getGatewayHeartbeats()]);
        } finally {
          await relay.close();
        }
      }

      return sendJson(res, 200, {
        ok: true,
        now: Date.now(),
        apiInstance: {
          instanceId,
          deploymentId: process.env.VERCEL_DEPLOYMENT_ID ?? "local",
          region: process.env.VERCEL_REGION ?? "local",
          bootAt: instanceBootAt,
          uptimeMs: Date.now() - instanceBootAt,
        },
        lease,
        hostStatus,
        gateways,
        recentEvents: events,
      });
    } finally {
      db.close();
    }
  } catch (error) {
    return sendJson(res, 500, { error: error instanceof Error ? error.message : "Status error" });
  }
}
