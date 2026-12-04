import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Client, InStatement } from "@libsql/client";
import { summarize, type SummaryStats } from "./stats.js";

export interface EmberSqlCheckReport {
  ok: boolean;
  sqliteVersion: string;
  migrationsApplied: number;
  searchMigrationsApplied: number;
  ftsPorterMatchCount: number;
  markedSnippetWorked: boolean;
  /** Whether Ember's verbatim filtersStatement (without LIMIT -1) returned rows in strict DESC order. */
  recursiveFilterRawOrdered: boolean;
  /** Whether filtersStatement with `LIMIT -1` inside the recursive CTE stays a lazy CO-ROUTINE and returns strict DESC order. */
  recursiveFilterWithLimitMinusOneOrdered: boolean;
  rekey200BatchMs: number;
  rekey200StatementCount: number;
  fencedBatchAbortWorked: boolean;
  singleWriteBatchMs: SummaryStats;
  errors: string[];
}

async function readSortedSqlDir(dir: string): Promise<{ name: string; sql: string }[]> {
  const entries = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  return Promise.all(
    entries.map(async (name) => ({
      name,
      sql: await readFile(path.join(dir, name), "utf8"),
    })),
  );
}

/**
 * Splits a SQL migration file into individual statements while stripping `--` comments.
 * Handles Ember's migration SQL cleanly without relying on driver-specific multi-statement quirks.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        current += ch;
      }
      continue;
    }

    if (!inSingle && !inDouble && ch === "-" && next === "-") {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (ch === ";" && !inSingle && !inDouble) {
      const trimmed = current.trim();
      if (trimmed.length > 0) statements.push(trimmed);
      current = "";
      continue;
    }

    current += ch;
  }

  const tail = current.trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}

export async function runEmberSqlCheck(
  client: Client,
  options: {
    emberWorkerDir?: string;
    writeBatchIterations?: number;
    allowDestructive?: boolean;
  } = {},
): Promise<EmberSqlCheckReport> {
  const defaultWorkerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../apps/worker");
  const workerDir = options.emberWorkerDir ?? defaultWorkerDir;
  const writeIterations = options.writeBatchIterations ?? 30;
  const errors: string[] = [];

  const versionRes = await client.execute(`SELECT sqlite_version() AS v`);
  const sqliteVersion = String(versionRes.rows[0]?.v ?? "unknown");

  if (!options.allowDestructive) {
    const protectedTables = ["users", "messages", "search_messages", "search_rooms"];
    const existingRes = await client.execute(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('users', 'messages', 'search_messages', 'search_rooms')`,
    );
    const existing = new Set(existingRes.rows.map((r) => String(r.name)));
    for (const table of protectedTables) {
      if (!existing.has(table)) continue;
      const countRes = await client.execute(`SELECT COUNT(*) AS n FROM ${table}`);
      if (Number(countRes.rows[0]?.n ?? 0) > 0) {
        throw new Error(
          `Refusing to run destructive SQL probe against a database with existing rows in '${table}'. Use a disposable Turso database or pass --allow-destructive.`,
        );
      }
    }
  }

  await client.execute(`CREATE TABLE IF NOT EXISTS d1_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
  )`);

  const appliedRes = await client.execute(`SELECT name FROM d1_migrations`);
  const applied = new Set(appliedRes.rows.map((r) => String(r.name)));

  const migrations = await readSortedSqlDir(path.join(workerDir, "migrations"));
  let migrationsApplied = 0;
  for (const m of migrations) {
    if (applied.has(m.name)) {
      migrationsApplied++;
      continue;
    }
    const stmts = splitSqlStatements(m.sql);
    await client.batch([...stmts, { sql: `INSERT INTO d1_migrations (name) VALUES (?1)`, args: [m.name] }], "write");
    applied.add(m.name);
    migrationsApplied++;
  }

  const searchMigrations = await readSortedSqlDir(path.join(workerDir, "search-migrations"));
  let searchMigrationsApplied = 0;
  for (const m of searchMigrations) {
    const key = `search:${m.name}`;
    if (applied.has(key)) {
      searchMigrationsApplied++;
      continue;
    }
    const stmts = splitSqlStatements(m.sql);
    await client.batch([...stmts, { sql: `INSERT INTO d1_migrations (name) VALUES (?1)`, args: [key] }], "write");
    applied.add(key);
    searchMigrationsApplied++;
  }

  // Seed sample rows covering Ember's FTS5 porter search, highlight(), and recursive filter walk.
  const baseId = Date.now() * 1024;
  await client.batch(
    [
      `DELETE FROM search_index`,
      `DELETE FROM search_mentions`,
      `DELETE FROM search_messages`,
      `DELETE FROM search_rooms`,
      {
        sql: `INSERT INTO search_rooms (room_id, seq, heard) VALUES ('room-a', 2, 1), ('room-b', 1, 1)`,
        args: [],
      },
      {
        sql: `INSERT INTO search_messages (id, message_id, room_id, message, creator_id, thread_id, has_link, has_file, keyed, paired)
              VALUES (?1, 'm-1', 'room-a', '{"id":"m-1"}', 'u-1', NULL, 1, 0, 0, 1),
                     (?2, 'm-2', 'room-a', '{"id":"m-2"}', 'u-2', 'm-1', 0, 1, 0, 1),
                     (?3, 'm-3', 'room-b', '{"id":"m-3"}', 'u-1', NULL, 0, 0, 0, 1)`,
        args: [baseId + 1, baseId + 2, baseId + 3],
      },
      {
        sql: `INSERT INTO search_index (rowid, body) VALUES
              (?1, 'the runner was running quickly across vercel'),
              (?2, 'another note with an attachment'),
              (?3, 'private room running test')`,
        args: [baseId + 1, baseId + 2, baseId + 3],
      },
      {
        sql: `INSERT INTO search_mentions (id, user_id) VALUES (?1, 'u-2')`,
        args: [baseId + 1],
      },
    ],
    "write",
  );

  // 1) Ember wordsStatement: CROSS JOIN + FTS5 porter MATCH + json_each
  let ftsPorterMatchCount = 0;
  try {
    const wordsRes = await client.execute({
      sql: `SELECT search_messages.id AS number, search_messages.message_id AS messageId, search_messages.room_id AS roomId
            FROM search_index CROSS JOIN search_messages ON search_messages.id = search_index.rowid
            WHERE search_messages.room_id IN (SELECT value FROM json_each(?1)) AND search_index MATCH ?2
            ORDER BY search_index.rowid DESC LIMIT 21`,
      args: [JSON.stringify(["room-a"]), '"runs"'],
    });
    ftsPorterMatchCount = wordsRes.rows.length;
    if (ftsPorterMatchCount !== 1) errors.push(`Expected 1 porter-stemmed match for "runs", got ${ftsPorterMatchCount}`);
  } catch (error) {
    errors.push(`wordsStatement failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // 2) Ember MARKED_PAGE: FTS5 highlight()
  let markedSnippetWorked = false;
  try {
    const markedRes = await client.execute({
      sql: `SELECT search_messages.id AS number, search_messages.message,
                   highlight(search_index, 0, char(1), char(2)) AS marked
            FROM search_index CROSS JOIN search_messages ON search_messages.id = search_index.rowid
            WHERE search_index MATCH ?1 AND search_index.rowid IN (SELECT value FROM json_each(?2))`,
      args: ['"runs"', JSON.stringify([baseId + 1])],
    });
    const marked = String(markedRes.rows[0]?.marked ?? "");
    markedSnippetWorked = marked.includes("\u0001running\u0002");
    if (!markedSnippetWorked) errors.push(`highlight() did not mark stemmed word: ${JSON.stringify(marked)}`);
  } catch (error) {
    errors.push(`MARKED_PAGE highlight() failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // 3) Ember filtersStatement: WITH RECURSIVE ... ORDER BY + INDEXED BY
  // NOTE: On SQLite 3.45.1 (embedded in libSQL), the subquery omit-ORDER-BY optimization drops
  // `ORDER BY id DESC` inside the recursive CTE when joined without `LIMIT -1`, returning rows out of order.
  // We measure BOTH the verbatim query and the `LIMIT -1` fix so Phase 1 knows whether Turso exhibits this too.
  let recursiveFilterRawOrdered = false;
  let recursiveFilterWithLimitMinusOneOrdered = false;
  const makeFiltersSql = (cteSuffix: string) => `WITH RECURSIVE walked AS (
              SELECT (SELECT search_messages.id FROM search_messages INDEXED BY index_search_messages_on_room_id_and_id
                      WHERE search_messages.room_id = rooms.value ORDER BY search_messages.id DESC LIMIT 1) AS id,
                     rooms.value AS room_id
              FROM json_each(?1) AS rooms
              UNION ALL
              SELECT (SELECT search_messages.id FROM search_messages INDEXED BY index_search_messages_on_room_id_and_id
                      WHERE search_messages.room_id = walked.room_id AND search_messages.id < walked.id
                      ORDER BY search_messages.id DESC LIMIT 1),
                     walked.room_id
              FROM walked WHERE walked.id IS NOT NULL
              ORDER BY id DESC${cteSuffix}
            )
            SELECT search_messages.id AS number, search_messages.message_id AS messageId, search_messages.room_id AS roomId
            FROM walked CROSS JOIN search_messages ON search_messages.id = walked.id
            LIMIT 21`;
  try {
    const rawRes = await client.execute({ sql: makeFiltersSql(""), args: [JSON.stringify(["room-a", "room-b"])] });
    const rawIds = rawRes.rows.map((r) => String(r.messageId));
    recursiveFilterRawOrdered = rawIds.join(",") === "m-3,m-2,m-1";

    const fixedRes = await client.execute({ sql: makeFiltersSql(" LIMIT -1"), args: [JSON.stringify(["room-a", "room-b"])] });
    const fixedIds = fixedRes.rows.map((r) => String(r.messageId));
    recursiveFilterWithLimitMinusOneOrdered = fixedIds.join(",") === "m-3,m-2,m-1";
    if (!recursiveFilterWithLimitMinusOneOrdered) {
      errors.push(`filtersStatement with LIMIT -1 returned wrong order: ${fixedIds.join(",")}`);
    }
  } catch (error) {
    errors.push(`filtersStatement failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // 4) Ember SearchIndex.rekey() worst-case batch size: 200 messages (401 statements in one batch).
  let rekey200BatchMs = 0;
  let rekey200StatementCount = 0;
  try {
    const seedStmts: InStatement[] = [];
    const rekeyStmts: InStatement[] = [];
    const ids: number[] = [];
    for (let i = 0; i < 200; i++) {
      const id = baseId + 100 + i;
      ids.push(id);
      seedStmts.push({
        sql: `INSERT INTO search_messages (id, message_id, room_id, message, creator_id, thread_id, has_link, has_file, keyed, paired)
              VALUES (?1, ?2, 'room-rekey', '{"id":"rk"}', 'u-1', NULL, 0, 0, 0, 1)`,
        args: [id, `rk-${i}`],
      });
      seedStmts.push({
        sql: `INSERT INTO search_index (rowid, body) VALUES (?1, ?2)`,
        args: [id, `rekey test message number ${i} discussing distributed systems`],
      });
      rekeyStmts.push({ sql: `DELETE FROM search_index WHERE rowid = ?1`, args: [id] });
      rekeyStmts.push({ sql: `INSERT INTO search_index (rowid, body) VALUES (?1, ?2)`, args: [id, `k1_rekey k1_test k1_message_${i}`] });
    }
    rekeyStmts.push({
      sql: `UPDATE search_messages SET keyed = 1, paired = 1 WHERE id IN (SELECT value FROM json_each(?1))`,
      args: [JSON.stringify(ids)],
    });

    await client.batch(seedStmts, "write");
    const t0 = performance.now();
    await client.batch(rekeyStmts, "write");
    rekey200BatchMs = Math.round((performance.now() - t0) * 100) / 100;
    rekey200StatementCount = rekeyStmts.length;
  } catch (error) {
    errors.push(`200-message rekey batch failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // 5) Fencing abort check + M2 single write-batch latency benchmark (with realistic message + log write).
  await client.batch(
    [
      `CREATE TABLE IF NOT EXISTS probe_sql_fence_lease (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, generation INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
      `INSERT INTO probe_sql_fence_lease (id, holder, generation, expires_at) VALUES (1, 'host-1', 1, 9999999999999)
       ON CONFLICT (id) DO UPDATE SET holder = 'host-1', generation = 1, expires_at = 9999999999999`,
      `CREATE TABLE IF NOT EXISTS probe_sql_fence_msg (id TEXT PRIMARY KEY, body TEXT NOT NULL)`,
      `DELETE FROM probe_sql_fence_msg`,
    ],
    "write",
  );

  let fencedBatchAbortWorked = false;
  try {
    await client.batch(
      [
        {
          sql: `UPDATE probe_sql_fence_lease SET holder = CASE WHEN holder = 'stale-host' AND generation = 1 THEN holder ELSE NULL END WHERE id = 1`,
          args: [],
        },
        {
          sql: `INSERT INTO probe_sql_fence_msg (id, body) VALUES ('should-not-commit', 'nope')`,
          args: [],
        },
      ],
      "write",
    );
    errors.push("Stale fenced batch committed instead of throwing");
  } catch {
    const check = await client.execute(`SELECT count(*) AS n FROM probe_sql_fence_msg WHERE id = 'should-not-commit'`);
    fencedBatchAbortWorked = Number(check.rows[0]?.n ?? -1) === 0;
    if (!fencedBatchAbortWorked) errors.push("Stale fenced batch threw, but row still persisted!");
  }

  const writeBatchTimes: number[] = [];
  for (let i = 0; i < writeIterations; i++) {
    const t0 = performance.now();
    await client.batch(
      [
        {
          sql: `UPDATE probe_sql_fence_lease SET holder = CASE WHEN holder = 'host-1' AND generation = 1 THEN holder ELSE NULL END WHERE id = 1`,
          args: [],
        },
        {
          sql: `INSERT INTO probe_sql_fence_msg (id, body) VALUES (?1, ?2)`,
          args: [`bench-${Date.now()}-${i}`, `{"type":"message","i":${i}}`],
        },
      ],
      "write",
    );
    writeBatchTimes.push(performance.now() - t0);
  }

  return {
    ok:
      errors.length === 0 &&
      ftsPorterMatchCount === 1 &&
      markedSnippetWorked &&
      recursiveFilterWithLimitMinusOneOrdered &&
      rekey200StatementCount === 401 &&
      fencedBatchAbortWorked,
    sqliteVersion,
    migrationsApplied,
    searchMigrationsApplied,
    ftsPorterMatchCount,
    markedSnippetWorked,
    recursiveFilterRawOrdered,
    recursiveFilterWithLimitMinusOneOrdered,
    rekey200BatchMs,
    rekey200StatementCount,
    fencedBatchAbortWorked,
    singleWriteBatchMs: summarize(writeBatchTimes),
    errors,
  };
}
