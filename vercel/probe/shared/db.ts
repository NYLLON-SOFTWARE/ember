import type { Client, InStatement } from "@libsql/client";

export interface LeaseState {
  holder: string;
  generation: number;
  expiresAt: number;
}

export interface ProbeEventRow {
  id: number;
  kind: string;
  holder: string;
  generation: number;
  detail: string;
  ts: number;
}

export class StaleLeaseError extends Error {
  constructor(message = "Stale lease rejected by database fence") {
    super(message);
    this.name = "StaleLeaseError";
  }
}

export const PROBE_SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS probe_lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    holder TEXT NOT NULL,
    generation INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS probe_messages (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    seq INTEGER NOT NULL,
    payload_bytes INTEGER NOT NULL,
    writer_holder TEXT NOT NULL,
    writer_gen INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_probe_messages_channel_seq ON probe_messages (channel, seq)`,
  `CREATE TABLE IF NOT EXISTS probe_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    holder TEXT NOT NULL,
    generation INTEGER NOT NULL,
    detail TEXT NOT NULL,
    ts INTEGER NOT NULL
  )`,
];

export async function initProbeSchema(client: Client): Promise<void> {
  await client.batch(PROBE_SCHEMA_STATEMENTS, "write");
}

/**
 * Acquires the single-writer lease if nobody holds it or the current holder's expiry has passed
 * (or if `force` is true, to simulate a competing host taking over in Gate 0 fencing tests).
 */
export async function acquireLease(
  client: Client,
  holder: string,
  ttlMs: number,
  options: { force?: boolean; now?: number } = {},
): Promise<LeaseState | null> {
  const now = options.now ?? Date.now();
  const expiresAt = now + ttlMs;
  const force = options.force === true ? 1 : 0;

  const [, current] = await client.batch(
    [
      {
        sql: `INSERT INTO probe_lease (id, holder, generation, expires_at)
              VALUES (1, ?1, 1, ?2)
              ON CONFLICT (id) DO UPDATE SET
                holder = excluded.holder,
                generation = probe_lease.generation + 1,
                expires_at = excluded.expires_at
              WHERE ?3 = 1 OR probe_lease.expires_at <= ?4 OR probe_lease.holder = excluded.holder`,
        args: [holder, expiresAt, force, now],
      },
      {
        sql: `SELECT holder, generation, expires_at FROM probe_lease WHERE id = 1`,
        args: [],
      },
    ],
    "write",
  );

  const row = current?.rows[0];
  if (!row) return null;
  const actualHolder = String(row.holder);
  if (actualHolder !== holder) return null;
  return {
    holder: actualHolder,
    generation: Number(row.generation),
    expiresAt: Number(row.expires_at),
  };
}

/** Renews an active lease held by `holder` at `generation`. Returns false if another host took over. */
export async function renewLease(client: Client, lease: LeaseState, ttlMs: number, now = Date.now()): Promise<LeaseState | null> {
  const nextExpiresAt = now + ttlMs;
  const result = await client.execute({
    sql: `UPDATE probe_lease
          SET expires_at = ?1
          WHERE id = 1 AND holder = ?2 AND generation = ?3`,
    args: [nextExpiresAt, lease.holder, lease.generation],
  });
  if (result.rowsAffected !== 1) return null;
  return { ...lease, expiresAt: nextExpiresAt };
}

/** Voluntarily expires the lease on graceful SIGTERM so the successor takes over immediately. */
export async function releaseLease(client: Client, lease: LeaseState, now = Date.now()): Promise<boolean> {
  const result = await client.execute({
    sql: `UPDATE probe_lease
          SET expires_at = ?1
          WHERE id = 1 AND holder = ?2 AND generation = ?3`,
    args: [now - 1, lease.holder, lease.generation],
  });
  return result.rowsAffected === 1;
}

export async function readLease(client: Client): Promise<LeaseState | null> {
  const result = await client.execute(`SELECT holder, generation, expires_at FROM probe_lease WHERE id = 1`);
  const row = result.rows[0];
  if (!row) return null;
  return {
    holder: String(row.holder),
    generation: Number(row.generation),
    expiresAt: Number(row.expires_at),
  };
}

/**
 * Fencing statement: in SQLite, assigning NULL to the NOT NULL column `holder` raises
 * `NOT NULL constraint failed: probe_lease.holder` and atomically rolls back the entire batch
 * whenever `holder`, `generation`, or `expires_at` no longer matches.
 */
export function fenceStatement(lease: LeaseState, now = Date.now()): InStatement {
  return {
    sql: `UPDATE probe_lease
          SET holder = CASE
            WHEN holder = ?1 AND generation = ?2 AND expires_at > ?3 THEN holder
            ELSE NULL
          END
          WHERE id = 1`,
    args: [lease.holder, lease.generation, now],
  };
}

function isFenceFailure(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return /NOT NULL constraint failed:\s*probe_lease\.holder|SQLITE_CONSTRAINT_NOTNULL|SQLITE_CONSTRAINT/i.test(text);
}

/**
 * Executes `statements` atomically under `lease`. If the lease moved on or expired,
 * the fence statement aborts the transaction so zero writes from `statements` commit.
 */
export async function executeFencedBatch(
  client: Client,
  lease: LeaseState,
  statements: InStatement[],
  now = Date.now(),
): Promise<{ dbMs: number }> {
  const start = performance.now();
  try {
    const results = await client.batch([fenceStatement(lease, now), ...statements], "write");
    const fenceResult = results[0];
    if (!fenceResult || fenceResult.rowsAffected !== 1) {
      throw new StaleLeaseError("Lease row missing during fenced batch");
    }
    return { dbMs: performance.now() - start };
  } catch (error) {
    if (error instanceof StaleLeaseError) throw error;
    if (isFenceFailure(error)) throw new StaleLeaseError();
    throw error;
  }
}

export async function writeProbeMessageFenced(
  client: Client,
  lease: LeaseState,
  message: { id: string; channel: string; seq: number; payloadBytes: number; createdAt: number },
  now = Date.now(),
): Promise<{ dbMs: number }> {
  return executeFencedBatch(
    client,
    lease,
    [
      {
        sql: `INSERT INTO probe_messages (id, channel, seq, payload_bytes, writer_holder, writer_gen, created_at)
              VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
        args: [message.id, message.channel, message.seq, message.payloadBytes, lease.holder, lease.generation, message.createdAt],
      },
    ],
    now,
  );
}

export async function recordProbeEvent(
  client: Client,
  event: { kind: string; holder: string; generation: number; detail: Record<string, unknown>; ts?: number },
): Promise<void> {
  await client.execute({
    sql: `INSERT INTO probe_events (kind, holder, generation, detail, ts) VALUES (?1, ?2, ?3, ?4, ?5)`,
    args: [event.kind, event.holder, event.generation, JSON.stringify(event.detail), event.ts ?? Date.now()],
  });
}

export async function recentProbeEvents(client: Client, limit = 50): Promise<ProbeEventRow[]> {
  const result = await client.execute({
    sql: `SELECT id, kind, holder, generation, detail, ts FROM probe_events ORDER BY id DESC LIMIT ?1`,
    args: [limit],
  });
  return result.rows.map((row) => ({
    id: Number(row.id),
    kind: String(row.kind),
    holder: String(row.holder),
    generation: Number(row.generation),
    detail: String(row.detail),
    ts: Number(row.ts),
  }));
}

export async function countMessagesByWriter(client: Client, writerGen: number): Promise<number> {
  const result = await client.execute({
    sql: `SELECT count(*) AS n FROM probe_messages WHERE writer_gen = ?1`,
    args: [writerGen],
  });
  return Number(result.rows[0]?.n ?? 0);
}
