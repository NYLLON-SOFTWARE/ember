import type { Client, InStatement, ResultSet } from "@libsql/client";

export const LEASE_TABLE = "ember_vercel_lease";

export const DEFAULT_LEASE_RENEW_MS = 5_000;
export const DEFAULT_LEASE_TTL_MS = 20_000;

export interface LeaseState {
  readonly holder: string;
  readonly generation: number;
  readonly expiresAt: number;
}

export class StaleLeaseError extends Error {
  constructor(message = "Stale lease rejected by database fence") {
    super(message);
    this.name = "StaleLeaseError";
  }
}

export const LEASE_TABLE_DDL = `CREATE TABLE IF NOT EXISTS ${LEASE_TABLE} (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  holder TEXT NOT NULL,
  generation INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
)`;

const FENCE_COLUMN_FAILURE_RE = new RegExp(
  `NOT NULL constraint failed:\\s*${LEASE_TABLE}\\.holder\\b`,
  "i",
);
const GENERIC_NOTNULL_RE = /SQLITE_CONSTRAINT_NOTNULL/i;

const DB_NOW_MS_SQL = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

export async function ensureLeaseTable(client: Client): Promise<void> {
  await client.execute(LEASE_TABLE_DDL);
}

/**
 * Acquires the single-writer lease when no lease exists, when the previous holder's
 * lease has expired, when `holder` already owns it, or when `force: true` is set.
 * Returns `null` if another active holder still owns an unexpired lease.
 */
export async function acquireLease(
  client: Client,
  holder: string,
  ttlMs: number,
  options: { force?: boolean; now?: number } = {},
): Promise<LeaseState | null> {
  if (!holder) {
    throw new TypeError("Lease holder must be a non-empty string.");
  }
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError("Lease ttlMs must be a positive finite number.");
  }

  const force = options.force === true ? 1 : 0;
  const upsertStmt: InStatement =
    options.now !== undefined
      ? {
          sql: `INSERT INTO ${LEASE_TABLE} (id, holder, generation, expires_at)
                VALUES (1, ?1, 1, ?2)
                ON CONFLICT (id) DO UPDATE SET
                  holder = excluded.holder,
                  generation = ${LEASE_TABLE}.generation + 1,
                  expires_at = excluded.expires_at
                WHERE ?3 = 1 OR ${LEASE_TABLE}.expires_at <= ?4 OR ${LEASE_TABLE}.holder = excluded.holder`,
          args: [holder, options.now + ttlMs, force, options.now],
        }
      : {
          sql: `INSERT INTO ${LEASE_TABLE} (id, holder, generation, expires_at)
                VALUES (1, ?1, 1, ${DB_NOW_MS_SQL} + ?2)
                ON CONFLICT (id) DO UPDATE SET
                  holder = excluded.holder,
                  generation = ${LEASE_TABLE}.generation + 1,
                  expires_at = ${DB_NOW_MS_SQL} + ?2
                WHERE ?3 = 1 OR ${LEASE_TABLE}.expires_at <= ${DB_NOW_MS_SQL} OR ${LEASE_TABLE}.holder = excluded.holder`,
          args: [holder, ttlMs, force],
        };

  const [, current] = await client.batch(
    [
      upsertStmt,
      {
        sql: `SELECT holder, generation, expires_at FROM ${LEASE_TABLE} WHERE id = 1`,
        args: [],
      },
    ],
    "write",
  );

  const row = current?.rows[0];
  if (!row) return null;
  const actualHolder = String(row[0] ?? "");
  if (actualHolder !== holder) return null;
  return {
    holder: actualHolder,
    generation: Number(row[1]),
    expiresAt: Number(row[2]),
  };
}

/**
 * Mirrors an acquired or renewed lease onto a companion database (such as an optional
 * dedicated search Turso database) so fenced writes there enforce the same generation.
 */
export async function syncMirrorLease(client: Client, lease: LeaseState): Promise<void> {
  await client.execute({
    sql: `INSERT INTO ${LEASE_TABLE} (id, holder, generation, expires_at)
          VALUES (1, ?1, ?2, ?3)
          ON CONFLICT (id) DO UPDATE SET
            holder = excluded.holder,
            generation = excluded.generation,
            expires_at = excluded.expires_at
          WHERE excluded.generation >= ${LEASE_TABLE}.generation`,
    args: [lease.holder, lease.generation, lease.expiresAt],
  });
}

/**
 * Renews an active, unexpired lease held by `lease.holder` at `lease.generation`.
 * Returns `null` if another host superseded the lease or the lease already expired.
 */
export async function renewLease(
  client: Client,
  lease: LeaseState,
  ttlMs: number,
  now?: number,
): Promise<LeaseState | null> {
  const stmt: InStatement =
    now !== undefined
      ? {
          sql: `UPDATE ${LEASE_TABLE}
                SET expires_at = ?1
                WHERE id = 1 AND holder = ?2 AND generation = ?3 AND expires_at > ?4
                RETURNING expires_at`,
          args: [now + ttlMs, lease.holder, lease.generation, now],
        }
      : {
          sql: `UPDATE ${LEASE_TABLE}
                SET expires_at = ${DB_NOW_MS_SQL} + ?1
                WHERE id = 1 AND holder = ?2 AND generation = ?3 AND expires_at > ${DB_NOW_MS_SQL}
                RETURNING expires_at`,
          args: [ttlMs, lease.holder, lease.generation],
        };
  const result = await client.execute(stmt);
  const row = result.rows[0];
  if (!row) return null;
  return { ...lease, expiresAt: Number(row[0]) };
}

/**
 * Voluntarily expires the lease on graceful shutdown so the successor acquires
 * immediately without waiting for TTL expiry.
 */
export async function releaseLease(
  client: Client,
  lease: LeaseState,
  now?: number,
): Promise<boolean> {
  const stmt: InStatement =
    now !== undefined
      ? {
          sql: `UPDATE ${LEASE_TABLE}
                SET expires_at = ?1
                WHERE id = 1 AND holder = ?2 AND generation = ?3`,
          args: [now - 1, lease.holder, lease.generation],
        }
      : {
          sql: `UPDATE ${LEASE_TABLE}
                SET expires_at = ${DB_NOW_MS_SQL} - 1
                WHERE id = 1 AND holder = ?1 AND generation = ?2`,
          args: [lease.holder, lease.generation],
        };
  const result = await client.execute(stmt);
  return result.rowsAffected === 1;
}

export async function readLease(client: Client): Promise<LeaseState | null> {
  const result = await client.execute(
    `SELECT holder, generation, expires_at FROM ${LEASE_TABLE} WHERE id = 1`,
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    holder: String(row[0] ?? ""),
    generation: Number(row[1]),
    expiresAt: Number(row[2]),
  };
}

/**
 * Atomic SQLite fencing statement: assigning NULL to the NOT NULL `holder` column
 * raises `NOT NULL constraint failed: ember_vercel_lease.holder` and rolls back the
 * entire batch transaction whenever `holder`, `generation`, or `expires_at` no longer
 * matches. When `now` is omitted, expiry is evaluated against SQLite's database clock
 * (`unixepoch('subsec') * 1000`) at execution time so network-delayed writes cannot
 * slip past an expired lease.
 */
export function fenceStatement(lease: LeaseState, now?: number): InStatement {
  if (now !== undefined) {
    return {
      sql: `UPDATE ${LEASE_TABLE}
            SET holder = CASE
              WHEN holder = ?1 AND generation = ?2 AND expires_at > ?3 THEN holder
              ELSE NULL
            END
            WHERE id = 1`,
      args: [lease.holder, lease.generation, now],
    };
  }
  return {
    sql: `UPDATE ${LEASE_TABLE}
          SET holder = CASE
            WHEN holder = ?1 AND generation = ?2 AND expires_at > ${DB_NOW_MS_SQL} THEN holder
            ELSE NULL
          END
          WHERE id = 1`,
    args: [lease.holder, lease.generation],
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Determines whether a libSQL batch error was caused by our lease fence rather than
 * an application table's NOT NULL constraint.
 */
async function isLeaseFenceRejection(
  client: Client,
  lease: LeaseState,
  now: number | undefined,
  error: unknown,
): Promise<boolean> {
  const text = errorText(error);
  if (FENCE_COLUMN_FAILURE_RE.test(text)) {
    return true;
  }
  if (!GENERIC_NOTNULL_RE.test(text)) {
    return false;
  }
  // If a proxy stripped the column name, check whether our lease actually lost ownership or expired.
  try {
    const checkNow = now ?? Date.now();
    const current = await readLease(client);
    return (
      current === null ||
      current.holder !== lease.holder ||
      current.generation !== lease.generation ||
      current.expiresAt <= checkNow
    );
  } catch {
    return false;
  }
}

/**
 * Companion guard statement for `executeFencedBatch`: if `ember_vercel_lease` exists
 * with no `id = 1` row, `fenceStatement`'s `UPDATE` matches 0 rows without erroring.
 * This `INSERT ... SELECT 1, NULL ... WHERE NOT EXISTS` triggers a `NOT NULL` constraint
 * failure whenever the `id = 1` row is missing, rolling back the entire batch.
 */
export function missingLeaseRowGuardStatement(): InStatement {
  return {
    sql: `INSERT INTO ${LEASE_TABLE} (id, holder, generation, expires_at)
      SELECT 1, NULL, 0, 0
      WHERE NOT EXISTS (SELECT 1 FROM ${LEASE_TABLE} WHERE id = 1)`,
    args: [],
  };
}

/**
 * Executes `statements` atomically under `lease`. If the lease moved on, expired,
 * or the `id = 1` row is missing, the fence aborts the transaction so zero statements
 * commit and `StaleLeaseError` is thrown.
 */
export async function executeFencedBatch(
  client: Client,
  lease: LeaseState,
  statements: readonly InStatement[],
  now?: number,
): Promise<ResultSet[]> {
  if (statements.length === 0) return [];
  try {
    const results = await client.batch(
      [fenceStatement(lease, now), missingLeaseRowGuardStatement(), ...statements],
      "write",
    );
    return results.slice(2);
  } catch (error) {
    if (await isLeaseFenceRejection(client, lease, now, error)) {
      throw new StaleLeaseError();
    }
    throw error;
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface LeaseManagerOptions {
  readonly client: Client;
  /** Optional dedicated companion DB client (e.g. separate search Turso DB) to keep fenced in lockstep. */
  readonly mirrorClients?: readonly Client[];
  readonly holder: string;
  readonly ttlMs?: number;
  readonly renewIntervalMs?: number;
  readonly acquireRetryMs?: number;
  readonly acquireTimeoutMs?: number;
  /** Optional deterministic clock override for tests; when omitted, SQLite's DB clock is used. */
  readonly now?: () => number;
  readonly onLeaseLost?: (reason: string) => void;
}

/**
 * Manages the Daemon's single-writer Turso lease: acquisition with handoff wait,
 * periodic renewal, fenced batch execution with in-flight draining, and graceful release.
 */
export class LeaseManager {
  readonly #client: Client;
  readonly #mirrorClients: readonly Client[];
  readonly #holder: string;
  readonly #ttlMs: number;
  readonly #renewIntervalMs: number;
  readonly #acquireRetryMs: number;
  readonly #acquireTimeoutMs: number;
  readonly #customNow: (() => number) | undefined;
  readonly #onLeaseLost: ((reason: string) => void) | undefined;

  #lease: LeaseState | null = null;
  #renewTimer: ReturnType<typeof setInterval> | null = null;
  #renewInFlight: Promise<void> | null = null;
  #startAbort: AbortController | null = null;
  #startPromise: Promise<LeaseState> | null = null;
  #startInFlight: Promise<unknown> | null = null;
  readonly #inFlight = new Set<Promise<unknown>>();
  #shutdownPromise: Promise<void> | null = null;
  readonly #abortController = new AbortController();
  #lost = false;
  #stopping = false;

  constructor(options: LeaseManagerOptions) {
    this.#client = options.client;
    this.#mirrorClients = options.mirrorClients ?? [];
    this.#holder = options.holder;
    this.#ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
    this.#renewIntervalMs = options.renewIntervalMs ?? DEFAULT_LEASE_RENEW_MS;
    this.#acquireRetryMs = options.acquireRetryMs ?? 200;
    this.#acquireTimeoutMs = options.acquireTimeoutMs ?? 30_000;
    this.#customNow = options.now;
    this.#onLeaseLost = options.onLeaseLost;
  }

  get holder(): string {
    return this.#holder;
  }

  get currentLease(): LeaseState | null {
    return this.#lease;
  }

  /** Aborted immediately when the lease is lost or the manager begins shutting down. */
  get signal(): AbortSignal {
    return this.#abortController.signal;
  }

  get isHealthy(): boolean {
    return (
      this.#lease !== null &&
      this.#lease.expiresAt > this.#clockNow() &&
      !this.#lost &&
      !this.#stopping
    );
  }

  get isLost(): boolean {
    return this.#lost;
  }

  #clockNow(): number {
    return this.#customNow ? this.#customNow() : Date.now();
  }

  #explicitNow(): number | undefined {
    return this.#customNow ? this.#customNow() : undefined;
  }

  /** Ensures lease tables exist, acquires the lease (retrying during deploy handoff), and starts renewal. */
  start(signal?: AbortSignal): Promise<LeaseState> {
    if (this.#stopping || this.#lost) {
      return Promise.reject(new Error("LeaseManager has already stopped."));
    }
    if (this.#lease !== null) {
      return Promise.resolve(this.#lease);
    }
    if (this.#startPromise !== null) {
      if (!signal) {
        return this.#startPromise;
      }
      if (signal.aborted) {
        return Promise.reject(signal.reason ?? new Error("Lease acquisition aborted"));
      }
      return new Promise<LeaseState>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error("Lease acquisition aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
        this.#startPromise!.then(
          (lease) => {
            signal.removeEventListener("abort", onAbort);
            resolve(lease);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    }

    const internalAbort = new AbortController();
    this.#startAbort = internalAbort;
    const onCallerAbort = () => internalAbort.abort(signal?.reason ?? new Error("Lease acquisition aborted"));
    if (signal) {
      if (signal.aborted) {
        onCallerAbort();
      } else {
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }

    const work = (async (): Promise<LeaseState> => {
      try {
        await ensureLeaseTable(this.#client);
        for (const mirror of this.#mirrorClients) {
          await ensureLeaseTable(mirror);
        }

        const deadline = this.#clockNow() + this.#acquireTimeoutMs;
        while (true) {
          if (this.#stopping || this.#lost || internalAbort.signal.aborted) {
            throw internalAbort.signal.reason ?? new Error("Lease acquisition aborted");
          }
          const explicitNow = this.#explicitNow();
          const acquired = await acquireLease(this.#client, this.#holder, this.#ttlMs, {
            ...(explicitNow !== undefined ? { now: explicitNow } : {}),
          });
          if (acquired !== null) {
            if (this.#stopping || this.#lost || internalAbort.signal.aborted) {
              // Shutdown raced with in-flight acquisition; immediately release so successor isn't blocked.
              await releaseLease(this.#client, acquired, this.#explicitNow()).catch(() => {});
              throw internalAbort.signal.reason ?? new Error("Lease acquisition aborted during shutdown");
            }
            const syncedMirrors: Client[] = [];
            try {
              for (const mirror of this.#mirrorClients) {
                await syncMirrorLease(mirror, acquired);
                syncedMirrors.push(mirror);
              }
            } catch (error) {
              const relNow = this.#explicitNow();
              await releaseLease(this.#client, acquired, relNow).catch(() => {});
              for (const mirror of syncedMirrors) {
                await releaseLease(mirror, acquired, relNow).catch(() => {});
              }
              throw error;
            }
            if (this.#stopping || this.#lost || internalAbort.signal.aborted) {
              const relNow = this.#explicitNow();
              await releaseLease(this.#client, acquired, relNow).catch(() => {});
              for (const mirror of syncedMirrors) {
                await releaseLease(mirror, acquired, relNow).catch(() => {});
              }
              throw internalAbort.signal.reason ?? new Error("Lease acquisition aborted during shutdown");
            }
            this.#lease = acquired;
            this.#startRenewLoop();
            return acquired;
          }
          if (this.#clockNow() >= deadline) {
            throw new Error(
              `Timed out waiting to acquire single-writer lease after ${this.#acquireTimeoutMs}ms.`,
            );
          }
          await sleepAbortable(this.#acquireRetryMs, internalAbort.signal);
        }
      } finally {
        signal?.removeEventListener("abort", onCallerAbort);
        if (this.#startAbort === internalAbort) {
          this.#startAbort = null;
        }
      }
    })();

    this.#startPromise = work;
    const tracked = work.then(
      () => {},
      () => {},
    ).finally(() => {
      if (this.#startPromise === work) {
        this.#startPromise = null;
      }
      if (this.#startInFlight === tracked) {
        this.#startInFlight = null;
      }
    });
    this.#startInFlight = tracked;
    return work;
  }

  /**
   * Verifies atomically against `targetClient` that this manager still holds an unexpired
   * lease before performing irreversible external side effects (e.g. Blob writes/deletes).
   * Always defers expiry validation to SQLite's authoritative fence so host clock skew or
   * in-flight mirror renewal never falsely kills a live writer.
   */
  async assertLeaseHeld(targetClient: Client = this.#client): Promise<void> {
    const lease = this.#lease;
    if (lease === null || this.#lost || this.#stopping) {
      throw new StaleLeaseError("Lease is not active");
    }

    const explicitNow = this.#explicitNow();
    const task = (async () => {
      try {
        await targetClient.batch(
          [fenceStatement(lease, explicitNow), missingLeaseRowGuardStatement()],
          "write",
        );
      } catch (error) {
        if (await isLeaseFenceRejection(targetClient, lease, explicitNow, error)) {
          this.#handleLeaseLost("lease verification rejected");
          throw new StaleLeaseError();
        }
        throw error;
      }
    })();

    this.#inFlight.add(task);
    try {
      await task;
    } finally {
      this.#inFlight.delete(task);
    }
  }

  /**
   * Executes `statements` atomically under the active lease against `targetClient`
   * (defaults to the primary client). Rejects with `StaleLeaseError` if the lease
   * is not held or was superseded, firing `onLeaseLost` immediately.
   */
  async executeFencedBatch(
    statements: readonly InStatement[],
    targetClient: Client = this.#client,
  ): Promise<ResultSet[]> {
    const lease = this.#lease;
    if (lease === null || this.#lost || this.#stopping) {
      throw new StaleLeaseError("Lease is not active");
    }
    if (statements.length === 0) {
      return [];
    }

    const task = (async () => {
      try {
        return await executeFencedBatch(targetClient, lease, statements, this.#explicitNow());
      } catch (error) {
        if (error instanceof StaleLeaseError) {
          this.#handleLeaseLost("fenced write rejected");
        }
        throw error;
      }
    })();

    this.#inFlight.add(task);
    try {
      return await task;
    } finally {
      this.#inFlight.delete(task);
    }
  }

  /** Triggers one immediate renewal cycle (useful in tests and health probes). */
  async renewNow(): Promise<boolean> {
    await this.#tickRenew();
    return this.isHealthy;
  }

  /**
   * Stops accepting new fenced batches, aborts any in-flight `start()`, waits for every
   * in-flight batch, acquisition, and renewal to settle (including after lease loss),
   * and voluntarily expires the lease if still owned.
   */
  shutdown(): Promise<void> {
    if (this.#shutdownPromise !== null) {
      return this.#shutdownPromise;
    }
    this.#stopping = true;
    if (!this.#abortController.signal.aborted) {
      this.#abortController.abort(new StaleLeaseError("LeaseManager shutting down"));
    }
    this.#startAbort?.abort(new Error("LeaseManager shutting down"));
    if (this.#renewTimer !== null) {
      clearInterval(this.#renewTimer);
      this.#renewTimer = null;
    }

    this.#shutdownPromise = (async () => {
      const pending: Promise<unknown>[] = [...this.#inFlight];
      if (this.#renewInFlight !== null) {
        pending.push(this.#renewInFlight);
      }
      if (this.#startInFlight !== null) {
        pending.push(this.#startInFlight);
      }
      await Promise.allSettled(pending);

      const active = this.#lease;
      this.#lease = null;
      if (active !== null && !this.#lost) {
        const explicitNow = this.#explicitNow();
        await releaseLease(this.#client, active, explicitNow).catch(() => {});
        for (const mirror of this.#mirrorClients) {
          await releaseLease(mirror, active, explicitNow).catch(() => {});
        }
      }
    })();

    return this.#shutdownPromise;
  }

  #startRenewLoop(): void {
    if (this.#renewTimer !== null) return;
    this.#renewTimer = setInterval(() => {
      void this.#tickRenew();
    }, this.#renewIntervalMs);
    this.#renewTimer.unref?.();
  }

  #tickRenew(): Promise<void> {
    if (this.#stopping || this.#lost || this.#lease === null) {
      return Promise.resolve();
    }
    if (this.#renewInFlight !== null) {
      return this.#renewInFlight;
    }
    const active = this.#lease;
    const work = (async () => {
      try {
        const renewed = await renewLease(this.#client, active, this.#ttlMs, this.#explicitNow());
        if (renewed === null) {
          this.#handleLeaseLost("lease renewal returned 0 rows");
          return;
        }
        for (const mirror of this.#mirrorClients) {
          await syncMirrorLease(mirror, renewed);
        }
        if (!this.#lost && !this.#stopping) {
          this.#lease = renewed;
        }
      } catch (error) {
        // Transient network blips are retried on the next interval; if expiry passes,
        // the DB fence guarantees zero stale writes can commit.
        console.error(
          "[vercel:lease] renewal error:",
          error instanceof Error ? error.message : String(error),
        );
      }
    })();
    const tracked = work.finally(() => {
      if (this.#renewInFlight === tracked) {
        this.#renewInFlight = null;
      }
    });
    this.#renewInFlight = tracked;
    return tracked;
  }

  #handleLeaseLost(reason: string): void {
    if (this.#lost) return;
    this.#lost = true;
    this.#stopping = true;
    this.#lease = null;
    if (!this.#abortController.signal.aborted) {
      this.#abortController.abort(new StaleLeaseError(reason));
    }
    if (this.#renewTimer !== null) {
      clearInterval(this.#renewTimer);
      this.#renewTimer = null;
    }
    this.#onLeaseLost?.(reason);
  }
}
