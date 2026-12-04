import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createClient } from "@libsql/client/web";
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

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isAuthorized(req.headers.authorization, req.url)) {
    return sendJson(res, 401, { error: "Unauthorized" });
  }

  const parsed = new URL(req.url ?? "/api/status", "http://localhost");
  const action = parsed.searchParams.get("action");

  try {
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
