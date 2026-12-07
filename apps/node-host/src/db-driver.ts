import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createClient,
  type Client,
  type Config,
  type InValue,
  type ResultSet,
  type Row,
} from "@libsql/client";
import {
  createD1Shim,
  registerDetailedSqlOps,
  type D1BoundValue,
  type DetailedSqlResult,
} from "./d1-shim.ts";
import {
  applyD1Migrations,
  beginLibsqlWalDetach,
  canDetachLibsqlWal,
  endLibsqlWalDetach,
  getPendingExclusiveCloses,
  quoteSqlIdentifier,
  registerLibsqlWalHandle,
  registerPendingExclusiveClose,
  splitSqlStatements,
  unregisterLibsqlWalHandle,
} from "./migrations.ts";
import type {
  D1Migration,
  DbScope,
  LibsqlDbDriverHandle,
  LibsqlDbDriverOptions,
  NodeDb,
  NodeDbDriver,
  SqlStatement,
  SqlValue,
} from "./types.ts";

const FILE_SCHEME_RE = /^file:/i;
const FILE_ABS_SCHEME_RE = /^file:\//i;
const MEMORY_MODE_PARAM_RE = /(?:^|&)mode=memory(?:&|$)/i;
const CREATE_VIRTUAL_TABLE_RE = /^\s*create\s+virtual\s+table\b/i;
const EXPLAIN_QUERY_RE = /^explain\b/i;
const LOCKING_MODE_PRAGMA_RE = /\blocking_mode\b/i;

const kLibsqlDbToken = Symbol("@ember/node-host/libsql-db-token");

// SQLite reserves names beginning "sqlite_", in any case. LIKE's `_` matches any character, which
// would pass over a table of the user's such as sqliteCache, so it's escaped.
const NOT_RESERVED_NAME = "name NOT LIKE 'sqlite\\_%' ESCAPE '\\'";

function hasMemoryModeQueryParam(url: string): boolean {
  const withoutHash = url.split("#", 1)[0] ?? url;
  const queryStart = withoutHash.indexOf("?");
  if (queryStart < 0) {
    return false;
  }
  return MEMORY_MODE_PARAM_RE.test(withoutHash.slice(queryStart + 1));
}

function hasResolvableFileTarget(filePath: string | undefined): boolean {
  if (filePath === undefined) {
    return false;
  }
  try {
    realpathSync(path.resolve(filePath));
    return true;
  } catch {
    return false;
  }
}

function stripLeadingSqlComments(rawSql: string): string {
  const sql = rawSql.charCodeAt(0) === 0xfeff ? rawSql.slice(1) : rawSql;
  const len = sql.length;
  let i = 0;
  while (i < len) {
    const code = sql.charCodeAt(i);
    if (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x0c ||
      code === 0x3b ||
      code === 0xfeff
    ) {
      i += 1;
      continue;
    }
    if (code === 0x2d && i + 1 < len && sql.charCodeAt(i + 1) === 0x2d) {
      i += 2;
      while (i < len && sql.charCodeAt(i) !== 0x0a) {
        i += 1;
      }
      if (i < len) {
        i += 1;
      }
      continue;
    }
    if (code === 0x2f && i + 1 < len && sql.charCodeAt(i + 1) === 0x2a) {
      i += 2;
      while (i + 1 < len && !(sql.charCodeAt(i) === 0x2a && sql.charCodeAt(i + 1) === 0x2f)) {
        i += 1;
      }
      i = i + 1 < len ? i + 2 : len;
      continue;
    }
    break;
  }
  return sql.slice(i);
}

function isExplainQuery(sql: string): boolean {
  return EXPLAIN_QUERY_RE.test(stripLeadingSqlComments(sql));
}

function cloneMigrations(
  migrations: readonly D1Migration[] | undefined,
): D1Migration[] | undefined {
  if (migrations === undefined) {
    return undefined;
  }
  return migrations.map((migration) =>
    migration !== null && typeof migration === "object" && Array.isArray(migration.queries)
      ? { name: migration.name, queries: [...migration.queries] }
      : migration,
  );
}

/**
 * Returns true if the given libSQL URL targets an in-memory SQLite database.
 */
export function isInMemoryLibsqlUrl(url: string): boolean {
  if (url === ":memory:") {
    return true;
  }
  if (!FILE_SCHEME_RE.test(url)) {
    return false;
  }
  return isMemoryPath(url.slice(5)) || hasMemoryModeQueryParam(url);
}

// @libsql/client decodes a file: URL's path and matches it against ":memory:" exactly, so
// file:%3Amemory%3A is a database in memory too, while file::MEMORY: is a file of that name.
function isMemoryPath(rest: string): boolean {
  const end = rest.search(/[?#]/);
  try {
    return decodeURIComponent(end === -1 ? rest : rest.slice(0, end)) === ":memory:";
  } catch {
    return false;
  }
}

/**
 * Extracts a resolved local filesystem path from a `file:` libSQL URL, or `undefined`
 * for in-memory, anonymous `file:`, and remote URLs. Avoids `fileURLToPath` traps on
 * `file::memory:` and relative `file:./...` URLs.
 */
export function extractLocalFilePath(url: string): string | undefined {
  if (isInMemoryLibsqlUrl(url)) {
    return undefined;
  }
  if (!FILE_SCHEME_RE.test(url)) {
    return undefined;
  }
  if (FILE_ABS_SCHEME_RE.test(url)) {
    return fileURLToPath(url);
  }
  const rest = url.slice(5);
  const queryOrHash = rest.search(/[?#]/);
  const rawPath = queryOrHash >= 0 ? rest.slice(0, queryOrHash) : rest;
  if (rawPath.length === 0) {
    return undefined;
  }
  return path.resolve(decodeURIComponent(rawPath));
}

function toPlainRow(columns: readonly string[], row: Row): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i]!;
    // Read positionally: @libsql/client's Row object uses first-column-wins and exposes
    // non-enumerable `length` and numeric index properties.
    const value = row[i] ?? null;
    if (col === "__proto__") {
      Object.defineProperty(out, col, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      out[col] = value;
    }
  }
  return out;
}

function toRawRow(columns: readonly string[], row: Row): unknown[] {
  const values: unknown[] = new Array(columns.length);
  for (let i = 0; i < columns.length; i++) {
    values[i] = row[i] ?? null;
  }
  return values;
}

function toPlainRows(rs: ResultSet): Record<string, unknown>[] {
  const columns = rs.columns;
  const rows: Record<string, unknown>[] = new Array(rs.rows.length);
  for (let i = 0; i < rs.rows.length; i++) {
    rows[i] = toPlainRow(columns, rs.rows[i]!);
  }
  return rows;
}

function toDetailedResult(rs: ResultSet): DetailedSqlResult {
  const columns = [...rs.columns];
  const rawRows: unknown[][] = new Array(rs.rows.length);
  const rows: Record<string, unknown>[] = new Array(rs.rows.length);
  for (let i = 0; i < rs.rows.length; i++) {
    const row = rs.rows[i]!;
    rawRows[i] = toRawRow(columns, row);
    rows[i] = toPlainRow(columns, row);
  }
  const lastInsertRowid = rs.lastInsertRowid !== undefined ? Number(rs.lastInsertRowid) : 0;
  return {
    columns,
    rawRows,
    rows,
    rowsAffected: rs.rowsAffected,
    lastInsertRowid,
  };
}

// @libsql/client reports neither changes nor a row id for a local statement that returns rows, so a
// write with RETURNING is bracketed by queries that read them on its connection. total_changes()
// before it tells whether it wrote at all: a SELECT that only mentions RETURNING mustn't take the
// last write's changes(). The row id comes as text, as intMode "number" refuses one past 2^53. A
// remote database counts each statement itself, and its next query may run on another connection.
const MAY_RETURN_WRITES_RE = /\breturning\b/i;
const TOTAL_CHANGES_SQL = "SELECT total_changes()";
const WRITE_COUNTS_SQL = "SELECT changes(), CAST(last_insert_rowid() AS TEXT), total_changes()";

function withWriteCounts(
  result: DetailedSqlResult,
  before: ResultSet,
  after: ResultSet,
): DetailedSqlResult {
  const counts = after.rows[0];
  const wrote = Number(counts?.[2] ?? 0) > Number(before.rows[0]?.[0] ?? 0);
  return {
    ...result,
    rowsAffected: wrote ? Number(counts?.[0] ?? 0) : 0,
    lastInsertRowid: Number(counts?.[1] ?? 0),
  };
}

interface MigrationRowSnapshot {
  readonly id: number;
  readonly name: string;
}

interface FastResetSnapshot {
  readonly schemaVersion: number;
  readonly migrations: readonly MigrationRowSnapshot[];
  readonly userTables: readonly string[];
  readonly hasSqliteSequence: boolean;
  readonly migrationsSeq: number | null;
}

interface InternalFastResetOps {
  enableEphemeralSyncOff(): Promise<void>;
  captureFastResetSnapshot(): Promise<FastResetSnapshot | null>;
  tryFastReset(snapshot: FastResetSnapshot): Promise<boolean>;
}

const fastResetOpsRegistry = new WeakMap<LibsqlDb, InternalFastResetOps>();

function getFastResetOps(db: LibsqlDb): InternalFastResetOps | undefined {
  return fastResetOpsRegistry.get(db);
}

export class LibsqlDb implements NodeDb {
  readonly #client: Client;
  readonly #url: string;
  readonly #filePath: string | undefined;
  readonly #isLocal: boolean;
  #queue: Promise<void> = Promise.resolve();
  #activeOps = 0;
  #closed = false;
  #closePromise: Promise<void> | null = null;
  #needsExplainReconnect = false;
  #mayHoldExclusiveLock = false;
  #walEntered = false;
  #ephemeralSyncOff = false;
  #initialSynchronous: number | undefined = undefined;
  readonly #walRegToken: symbol;
  #walRegKey: string | undefined;

  constructor(
    token: symbol,
    client: Client,
    url: string,
    filePath: string | undefined,
    isLocal: boolean,
    walRegToken: symbol = Symbol("libsql-wal-handle"),
    walRegKey: string | undefined = undefined,
  ) {
    if (token !== kLibsqlDbToken) {
      throw new TypeError("Use LibsqlDb.open(url) to create a LibsqlDb instance.");
    }
    this.#client = client;
    this.#url = url;
    this.#filePath = filePath;
    this.#isLocal = isLocal;
    this.#walRegToken = walRegToken;
    this.#walRegKey = walRegKey;

    registerDetailedSqlOps(this, {
      assertOpen: () => this.#assertOpen(),
      executeDetailed: (query, params) => this.#executeDetailed(query, params),
      batchDetailed: (statements) => this.#batchDetailed(statements),
      execMultiple: (sql) => this.#execMultiple(sql),
    });

    fastResetOpsRegistry.set(this, {
      enableEphemeralSyncOff: () => this.#enableEphemeralSyncOff(),
      captureFastResetSnapshot: () => this.#captureFastResetSnapshot(),
      tryFastReset: (snapshot) => this.#tryFastReset(snapshot),
    });
  }

  static async open(url: string): Promise<LibsqlDb> {
    const isLocal = isInMemoryLibsqlUrl(url) || FILE_SCHEME_RE.test(url);
    // Use concurrency: 1 for local databases so the connection pool never opens a second
    // SQLite handle missing per-connection `PRAGMA foreign_keys = ON`.
    const config: Config = isLocal
      ? { url, intMode: "number", concurrency: 1, timeout: 5000 }
      : { url, intMode: "number" };

    // Extract local file path best-effort before createClient so we can synchronously register
    // this handle and abort any in-flight LibsqlDb.close() WAL detach before opening the file.
    // Malformed URLs leave preFilePath undefined so createClient throws @libsql/client's own
    // LibsqlError.
    let preFilePath: string | undefined;
    try {
      preFilePath = extractLocalFilePath(url);
    } catch {
      preFilePath = undefined;
    }

    if (preFilePath !== undefined) {
      // If a prior handle holding `PRAGMA locking_mode = EXCLUSIVE` on this file is
      // actively closing, wait for it to release EXCLUSIVE before entering SQLite's
      // blocking C++ busy_timeout. Zero awaits when no exclusive close is in flight.
      for (;;) {
        const pending = getPendingExclusiveCloses(preFilePath);
        if (pending.length === 0) {
          break;
        }
        await Promise.allSettled(pending);
      }
    }

    const walToken = Symbol("libsql-wal-handle");
    let hadResolvableTarget = hasResolvableFileTarget(preFilePath);
    let preRegKey =
      preFilePath !== undefined ? registerLibsqlWalHandle(preFilePath, walToken) : undefined;
    let client: Client | undefined;
    let db: LibsqlDb | undefined;
    try {
      client = createClient(config);
      const filePath = preFilePath ?? extractLocalFilePath(url);
      if (preRegKey === undefined && filePath !== undefined) {
        hadResolvableTarget = hasResolvableFileTarget(filePath);
        preRegKey = registerLibsqlWalHandle(filePath, walToken);
      }
      db = new LibsqlDb(kLibsqlDbToken, client, url, filePath, isLocal, walToken, preRegKey);
      preRegKey = undefined;
      // Only re-canonicalize when the target did not already exist before `createClient`
      // (e.g. a dangling symlink whose target file SQLite just materialized). Skipping
      // post-open re-canonicalization for already-existing targets ensures a mid-open
      // symlink repoint never migrates tracking away from the file SQLite actually opened.
      if (!hadResolvableTarget) {
        db.#refreshWalHandleRegistration();
        hadResolvableTarget = hasResolvableFileTarget(filePath);
      }
      await db.#applyConnectionPragmas();
      if (!hadResolvableTarget) {
        db.#refreshWalHandleRegistration();
      }
      return db;
    } catch (error) {
      if (db !== undefined && db.#walRegKey !== undefined) {
        const key = db.#walRegKey;
        db.#walRegKey = undefined;
        unregisterLibsqlWalHandle(key, db.#walRegToken, false, db.#walEntered);
      } else if (preRegKey !== undefined) {
        unregisterLibsqlWalHandle(preRegKey, walToken, false, false);
      }
      client?.close();
      throw error;
    }
  }

  get url(): string {
    return this.#url;
  }

  get filePath(): string | undefined {
    return this.#filePath;
  }

  get closed(): boolean {
    return this.#closed;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error("LibsqlDb is closed.");
    }
  }

  #refreshWalHandleRegistration(): void {
    if (this.#filePath === undefined || this.#closed) {
      return;
    }
    const prevKey = this.#walRegKey;
    const nextKey = registerLibsqlWalHandle(this.#filePath, this.#walRegToken);
    if (prevKey !== undefined && prevKey !== nextKey) {
      unregisterLibsqlWalHandle(prevKey, this.#walRegToken, false, false);
    }
    this.#walRegKey = nextKey;
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    this.#assertOpen();
    if (!this.#isLocal) {
      return fn();
    }
    this.#activeOps += 1;
    const prev = this.#queue;
    let release!: () => void;
    this.#queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return (async () => {
      await prev;
      try {
        this.#assertOpen();
        return await fn();
      } finally {
        this.#activeOps -= 1;
        release();
      }
    })();
  }

  #noteLockingModeSql(sql: string): void {
    if (this.#filePath !== undefined && LOCKING_MODE_PRAGMA_RE.test(sql)) {
      this.#mayHoldExclusiveLock = true;
    }
  }

  async #applyConnectionPragmas(): Promise<void> {
    await this.#client.execute("PRAGMA busy_timeout = 5000");
    if (this.#filePath !== undefined) {
      await this.#client.execute("PRAGMA journal_mode = WAL");
      this.#walEntered = true;
      if (this.#ephemeralSyncOff) {
        await this.#client.execute("PRAGMA synchronous = OFF");
      } else if (this.#initialSynchronous !== undefined) {
        await this.#client.execute(`PRAGMA synchronous = ${this.#initialSynchronous}`);
      } else {
        const syncRs = await this.#client.execute("PRAGMA synchronous");
        const level = Number(syncRs.rows[0]?.[0] ?? Number.NaN);
        if (Number.isInteger(level) && level >= 0 && level <= 3) {
          this.#initialSynchronous = level;
        }
      }
    }
    await this.#client.execute("PRAGMA foreign_keys = ON");
  }

  async #enableEphemeralSyncOff(): Promise<void> {
    return this.#enqueue(async () => {
      if (this.#filePath === undefined) {
        return;
      }
      this.#ephemeralSyncOff = true;
      await this.#client.execute("PRAGMA synchronous = OFF");
    });
  }

  async #captureFastResetSnapshot(): Promise<FastResetSnapshot | null> {
    return this.#enqueue(async () => {
      if (this.#needsExplainReconnect || this.#mayHoldExclusiveLock) {
        return null;
      }

      const objects = await this.#client.execute(
        `SELECT type, name FROM main.sqlite_master WHERE ${NOT_RESERVED_NAME}`,
      );

      let hasMigrationsTable = false;
      const tableNames: string[] = [];

      for (const row of objects.rows) {
        const type = String(row[0] ?? "");
        const name = String(row[1] ?? "");
        if (type === "trigger") {
          // Custom migrations with triggers fall back to full DROP + re-migrate.
          return null;
        }
        if (type === "table") {
          if (name === "d1_migrations") {
            hasMigrationsTable = true;
          } else {
            tableNames.push(name);
          }
        }
      }

      if (!hasMigrationsTable) {
        return null;
      }

      // Use SQLite's exact PRAGMA table_list metadata so regular user tables whose name
      // happens to share a `<virtualTable>_` prefix are never misclassified as shadow tables.
      const tableList = await this.#client.execute("PRAGMA table_list");
      const shadowTables = new Set<string>();
      for (const row of tableList.rows) {
        const schema = String(row[0] ?? "").toLowerCase();
        const name = String(row[1] ?? "");
        const type = String(row[2] ?? "").toLowerCase();
        if (schema === "main" && type === "shadow") {
          shadowTables.add(name);
        }
      }
      const userTables = tableNames.filter((name) => !shadowTables.has(name));

      const migrationRows = await this.#client.execute(
        "SELECT id, name FROM main.d1_migrations ORDER BY id",
      );
      if (migrationRows.rows.length === 0) {
        return null;
      }
      const migrations: MigrationRowSnapshot[] = [];
      for (const row of migrationRows.rows) {
        const id = Number(row[0] ?? Number.NaN);
        if (!Number.isInteger(id)) {
          return null;
        }
        migrations.push({ id, name: String(row[1] ?? "") });
      }

      if (userTables.length > 0) {
        const emptyChecks = await this.#client.batch(
          userTables.map((table) => ({
            sql: `SELECT 1 FROM main.${quoteSqlIdentifier(table)} LIMIT 1`,
            args: [],
          })),
          "read",
        );
        for (const rs of emptyChecks) {
          if (rs.rows.length > 0) {
            // Migrations populated seed rows; always use full DROP + re-migrate.
            return null;
          }
        }
      }

      const seqTable = await this.#client.execute(
        "SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'",
      );
      const hasSqliteSequence = seqTable.rows.length > 0;
      let migrationsSeq: number | null = null;
      if (hasSqliteSequence) {
        const nonMigrationSeq = await this.#client.execute(
          "SELECT 1 FROM main.sqlite_sequence WHERE name <> 'd1_migrations' AND seq <> 0 LIMIT 1",
        );
        if (nonMigrationSeq.rows.length > 0) {
          return null;
        }
        const migSeqRs = await this.#client.execute(
          "SELECT seq FROM main.sqlite_sequence WHERE name = 'd1_migrations'",
        );
        if (migSeqRs.rows.length > 1) {
          return null;
        }
        if (migSeqRs.rows.length === 1) {
          const seq = Number(migSeqRs.rows[0]?.[0] ?? Number.NaN);
          if (!Number.isInteger(seq)) {
            return null;
          }
          migrationsSeq = seq;
        }
      }

      const versionRs = await this.#client.execute("PRAGMA schema_version");
      const schemaVersion = Number(versionRs.rows[0]?.[0] ?? Number.NaN);
      if (!Number.isInteger(schemaVersion)) {
        return null;
      }

      return {
        schemaVersion,
        migrations,
        userTables,
        hasSqliteSequence,
        migrationsSeq,
      };
    });
  }

  async #tryFastReset(snapshot: FastResetSnapshot): Promise<boolean> {
    return this.#enqueue(async () => {
      if (this.#needsExplainReconnect || this.#mayHoldExclusiveLock) {
        return false;
      }

      let foreignKeysDisabled = false;
      try {
        const readStmts: Array<{ sql: string; args: InValue[] }> = [
          { sql: "SELECT 1 FROM sqlite_temp_master LIMIT 1", args: [] },
          { sql: "PRAGMA database_list", args: [] },
          { sql: "PRAGMA schema_version", args: [] },
          { sql: "SELECT id, name FROM main.d1_migrations ORDER BY id", args: [] },
        ];
        const migSeqIdx = snapshot.hasSqliteSequence ? readStmts.length : -1;
        if (snapshot.hasSqliteSequence) {
          readStmts.push({
            sql: "SELECT seq FROM main.sqlite_sequence WHERE name = 'd1_migrations'",
            args: [],
          });
        }
        const fileCheckIdx = this.#filePath !== undefined ? readStmts.length : -1;
        if (this.#filePath !== undefined) {
          readStmts.push(
            { sql: "PRAGMA locking_mode", args: [] },
            { sql: "PRAGMA journal_mode", args: [] },
          );
        }

        const readResults = await this.#client.batch(readStmts, "read");
        const tempObjects = readResults[0];
        const attachedDbs = readResults[1];
        const versionRs = readResults[2];
        const migrationRs = readResults[3];

        if (!tempObjects || !attachedDbs || !versionRs || !migrationRs) {
          return false;
        }
        if (fileCheckIdx >= 0) {
          const lockMode = String(readResults[fileCheckIdx]?.rows[0]?.[0] ?? "").toLowerCase();
          if (lockMode === "exclusive") {
            return false;
          }
          const journalMode = String(
            readResults[fileCheckIdx + 1]?.rows[0]?.[0] ?? "",
          ).toLowerCase();
          if (journalMode !== "wal") {
            return false;
          }
        }
        if (tempObjects.rows.length > 0) {
          return false;
        }
        if (
          attachedDbs.rows.some((row) => {
            const name = String(row[1] ?? "").toLowerCase();
            return name !== "main" && name !== "temp";
          })
        ) {
          return false;
        }
        if (Number(versionRs.rows[0]?.[0] ?? Number.NaN) !== snapshot.schemaVersion) {
          return false;
        }
        if (migrationRs.rows.length !== snapshot.migrations.length) {
          return false;
        }
        for (let i = 0; i < snapshot.migrations.length; i += 1) {
          const expected = snapshot.migrations[i]!;
          const actualId = Number(migrationRs.rows[i]?.[0] ?? Number.NaN);
          const actualName = String(migrationRs.rows[i]?.[1] ?? "");
          if (actualId !== expected.id || actualName !== expected.name) {
            return false;
          }
        }
        if (migSeqIdx >= 0) {
          const migSeqRs = readResults[migSeqIdx];
          if (!migSeqRs) {
            return false;
          }
          if (snapshot.migrationsSeq === null) {
            if (migSeqRs.rows.length !== 0) {
              return false;
            }
          } else {
            if (migSeqRs.rows.length !== 1) {
              return false;
            }
            const actualSeq = Number(migSeqRs.rows[0]?.[0] ?? Number.NaN);
            if (actualSeq !== snapshot.migrationsSeq) {
              return false;
            }
          }
        }

        await this.#client.executeMultiple(
          "PRAGMA query_only = OFF; PRAGMA busy_timeout = 5000; PRAGMA defer_foreign_keys = OFF; PRAGMA recursive_triggers = OFF; PRAGMA ignore_check_constraints = OFF; PRAGMA case_sensitive_like = OFF; PRAGMA reverse_unordered_selects = OFF; PRAGMA locking_mode = NORMAL; PRAGMA foreign_keys = OFF;",
        );
        foreignKeysDisabled = true;

        const deleteStmts: Array<{ sql: string; args: InValue[] }> = snapshot.userTables.map(
          (table) => ({
            sql: `DELETE FROM main.${quoteSqlIdentifier(table)}`,
            args: [],
          }),
        );
        if (snapshot.hasSqliteSequence) {
          deleteStmts.push({
            sql: "DELETE FROM main.sqlite_sequence WHERE name <> 'd1_migrations'",
            args: [],
          });
        }
        if (deleteStmts.length > 0) {
          await this.#client.batch(deleteStmts, "write");
        }
        if (this.#closed) {
          this.#assertOpen();
        }
        return true;
      } catch (error) {
        if (this.#closed) {
          throw error;
        }
        return false;
      } finally {
        if (foreignKeysDisabled && !this.#closed) {
          try {
            await this.#client.execute("PRAGMA foreign_keys = ON");
            if (this.#filePath !== undefined) {
              if (this.#ephemeralSyncOff) {
                await this.#client.execute("PRAGMA synchronous = OFF");
              } else if (this.#initialSynchronous !== undefined) {
                await this.#client.execute(`PRAGMA synchronous = ${this.#initialSynchronous}`);
              }
            }
          } catch {
            // If restoring pragmas fails, fallback full reset or close will handle it.
          }
        }
      }
    });
  }

  async #releaseExclusiveLock(
    restoreWal: boolean,
    preserveQueryOnly = false,
  ): Promise<void> {
    if (this.#filePath === undefined || this.#closed) {
      return;
    }
    if (!this.#mayHoldExclusiveLock) {
      const cur = String(
        (await this.#client.execute("PRAGMA locking_mode")).rows[0]?.[0] ?? "",
      ).toLowerCase();
      if (this.#closed || cur !== "exclusive") {
        return;
      }
    }
    const afterNormal = String(
      (await this.#client.execute("PRAGMA locking_mode = NORMAL")).rows[0]?.[0] ?? "",
    ).toLowerCase();
    if (this.#closed) {
      return;
    }
    if (afterNormal === "exclusive") {
      // WAL_HEAPMEMORY_MODE (no -shm): SQLite ignores `PRAGMA locking_mode = NORMAL`
      // until the connection first switches out of WAL mode via `PRAGMA journal_mode = DELETE`.
      let restoreQueryOnly = false;
      if (preserveQueryOnly) {
        const qo = Number(
          (await this.#client.execute("PRAGMA query_only")).rows[0]?.[0] ?? 0,
        );
        if (this.#closed) {
          return;
        }
        restoreQueryOnly = qo !== 0;
      }
      const regKey = this.#walRegKey;
      const regToken = this.#walRegToken;
      if (regKey !== undefined && !canDetachLibsqlWal(regKey, regToken)) {
        return;
      }
      const tx = await this.#client.transaction("deferred");
      try {
        if (this.#closed) {
          return;
        }
        if (regKey === undefined || canDetachLibsqlWal(regKey, regToken)) {
          // `Sqlite3Transaction.executeMultiple()` invokes `db.exec(sql)` synchronously
          // without an intermediate `#pool.acquire()` await, leaving zero microtask gap
          // between `canDetachLibsqlWal(...)` and `PRAGMA journal_mode = DELETE`.
          // Belt-and-suspenders: also guard with `beginLibsqlWalDetach`/`abortDetach`.
          const sql =
            "COMMIT; PRAGMA query_only = OFF; PRAGMA journal_mode = DELETE; PRAGMA locking_mode = NORMAL; SELECT 1 FROM main.sqlite_master LIMIT 1;" +
            (restoreWal ? " PRAGMA journal_mode = WAL;" : "") +
            (restoreQueryOnly ? " PRAGMA query_only = ON;" : "");
          let detachAborted = false;
          const abortDetach = (): void => {
            detachAborted = true;
            try {
              tx.close();
            } catch {
              // Best-effort abort; transaction may already be settled.
            }
            if (this.#closed) {
              try {
                this.#client.close();
              } catch {
                // Best-effort abort; client may already be closed.
              }
            }
          };
          if (regKey !== undefined) {
            beginLibsqlWalDetach(regKey, abortDetach);
          }
          try {
            await tx.executeMultiple(sql);
            if (!detachAborted) {
              this.#mayHoldExclusiveLock = false;
            }
          } catch (error) {
            if (!detachAborted) {
              throw error;
            }
          } finally {
            if (regKey !== undefined) {
              endLibsqlWalDetach(regKey, abortDetach);
            }
          }
        }
      } finally {
        tx.close();
      }
      return;
    }
    // Regular `-shm` or non-WAL exclusive mode (including when the caller already ran
    // `PRAGMA locking_mode = NORMAL` without a subsequent transaction): a read transaction
    // against `main` releases the held exclusive lock immediately.
    await this.#client.execute("SELECT 1 FROM main.sqlite_master LIMIT 1");
    this.#mayHoldExclusiveLock = false;
  }

  async #recoverAfterExplain(suppressErrors: boolean): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#needsExplainReconnect = false;
    try {
      if (this.#mayHoldExclusiveLock) {
        try {
          await this.#releaseExclusiveLock(false);
        } catch {
          // Best-effort release if EXPLAIN ran in the same batch after locking_mode = EXCLUSIVE.
        }
      }
      if (this.#closed) {
        return;
      }
      await Promise.resolve(this.#client.reconnect());
      if (this.#closed) {
        this.#client.close();
        return;
      }
      this.#mayHoldExclusiveLock = false;
      await this.#applyConnectionPragmas();
      if (this.#closed) {
        this.#client.close();
        return;
      }
    } catch (error) {
      if (this.#closed) {
        this.#client.close();
        return;
      }
      this.#needsExplainReconnect = true;
      if (!suppressErrors) {
        throw error;
      }
    }
  }

  async #withExplainRecovery<T>(hasExplain: boolean, fn: () => Promise<T>): Promise<T> {
    // @libsql/client leaks an unfinalized statement / WAL read mark on EXPLAIN statements,
    // which triggers SQLITE_LOCKED on subsequent DROP TABLE, SQLITE_BUSY on subsequent COMMIT
    // (especially for EXPLAIN UPDATE/DELETE/INSERT), and pins WAL snapshots against sibling
    // DatabaseSync writers. Reconnecting a file-backed DB is lossless and clears the leaked
    // state immediately; for `:memory:` DBs, flag reconnect on the next reset().
    if (!hasExplain) {
      return fn();
    }
    if (this.#filePath === undefined) {
      this.#needsExplainReconnect = true;
      return fn();
    }
    if (this.#mayHoldExclusiveLock) {
      // Release any EXCLUSIVE locking_mode before executing EXPLAIN: once @libsql/client
      // leaks its unfinalized EXPLAIN statement, the active read transaction prevents
      // releasing EXCLUSIVE before reconnect(). Only runs when locking_mode was touched
      // so routine EXPLAIN queries add zero extra queries or microtask hops.
      let releaseThrew = false;
      try {
        await this.#releaseExclusiveLock(true, true);
      } catch {
        releaseThrew = true;
        // Best-effort pre-release; let fn() surface any SQL/file error directly.
      }
      this.#assertOpen();
      if (!releaseThrew && this.#mayHoldExclusiveLock) {
        // Still in WAL_HEAPMEMORY_MODE because a sibling handle prevented detaching WAL.
        // Drop the stale WAL_HEAPMEMORY_MODE connection cleanly instead of blocking 5s in
        // `#recoverAfterExplain()` or running on a stale heap wal-index.
        this.#needsExplainReconnect = true;
        await Promise.resolve(this.#client.reconnect());
        this.#mayHoldExclusiveLock = false;
        throw new Error("SQLITE_BUSY: database is locked");
      }
    }
    let hasPrimaryError = false;
    try {
      return await fn();
    } catch (error) {
      hasPrimaryError = true;
      throw error;
    } finally {
      await this.#recoverAfterExplain(hasPrimaryError);
    }
  }

  async #executeDetailed(
    query: string,
    params: readonly D1BoundValue[],
  ): Promise<DetailedSqlResult> {
    return this.#enqueue(() =>
      this.#withExplainRecovery(isExplainQuery(query), async () => {
        this.#noteLockingModeSql(query);
        const before = this.#needsWriteCounts(query)
          ? await this.#client.execute(TOTAL_CHANGES_SQL)
          : null;
        const rs = await this.#client.execute({
          sql: query,
          args: [...params] as InValue[],
        });
        const result = toDetailedResult(rs);
        if (before === null || rs.columns.length === 0) {
          return result;
        }
        return withWriteCounts(result, before, await this.#client.execute(WRITE_COUNTS_SQL));
      }),
    );
  }

  /** Whether `query` needs its write counts read beside it: see WRITE_COUNTS_SQL. */
  #needsWriteCounts(query: string): boolean {
    return this.#isLocal && MAY_RETURN_WRITES_RE.test(query);
  }

  async #batchDetailed(
    statements: ReadonlyArray<{ query: string; params: readonly D1BoundValue[] }>,
  ): Promise<DetailedSqlResult[]> {
    return this.#enqueue(async () => {
      if (statements.length === 0) {
        return [];
      }
      const hasExplain = statements.some((stmt) => isExplainQuery(stmt.query));
      return this.#withExplainRecovery(hasExplain, async () => {
        for (const stmt of statements) {
          this.#noteLockingModeSql(stmt.query);
        }
        const counted = statements.map(({ query }) => this.#needsWriteCounts(query));
        const results = await this.#client.batch(
          statements.flatMap(({ query, params }, i) => {
            const stmt = { sql: query, args: [...params] as InValue[] };
            return counted[i] ? [TOTAL_CHANGES_SQL, stmt, WRITE_COUNTS_SQL] : [stmt];
          }),
          "write",
        );
        let next = 0;
        return counted.map((isCounted) => {
          if (!isCounted) {
            return toDetailedResult(results[next++]!);
          }
          const [before, rs, after] = [results[next]!, results[next + 1]!, results[next + 2]!];
          next += 3;
          const result = toDetailedResult(rs);
          return rs.columns.length === 0 ? result : withWriteCounts(result, before, after);
        });
      });
    });
  }

  async #execMultiple(sql: string): Promise<void> {
    return this.#enqueue(async () => {
      const hasExplain = splitSqlStatements(sql).some(isExplainQuery);
      await this.#withExplainRecovery(hasExplain, async () => {
        this.#noteLockingModeSql(sql);
        await this.#client.executeMultiple(sql);
      });
    });
  }

  async all<T = Record<string, unknown>>(query: string, ...params: SqlValue[]): Promise<T[]> {
    return this.#enqueue(() =>
      this.#withExplainRecovery(isExplainQuery(query), async () => {
        this.#noteLockingModeSql(query);
        const rs = await this.#client.execute({ sql: query, args: params });
        return toPlainRows(rs) as T[];
      }),
    );
  }

  async run(query: string, ...params: SqlValue[]): Promise<void> {
    return this.#enqueue(async () => {
      await this.#withExplainRecovery(isExplainQuery(query), async () => {
        this.#noteLockingModeSql(query);
        await this.#client.execute({ sql: query, args: params });
      });
    });
  }

  async batch(statements: SqlStatement[]): Promise<unknown[][]> {
    return this.#enqueue(async () => {
      if (statements.length === 0) {
        return [];
      }
      const hasExplain = statements.some((stmt) => isExplainQuery(stmt.query));
      return this.#withExplainRecovery(hasExplain, async () => {
        for (const stmt of statements) {
          this.#noteLockingModeSql(stmt.query);
        }
        const results = await this.#client.batch(
          statements.map(({ query, params }) => ({ sql: query, args: params })),
          "write",
        );
        return results.map(toPlainRows);
      });
    });
  }

  async reset(): Promise<void> {
    return this.#enqueue(async () => {
      // Reconnect private `:memory:` databases in O(1), or file-backed databases when an
      // unrecovered EXPLAIN lock, TEMP object, or ATTACHed database needs clearing. Avoiding
      // unnecessary file-backed reconnects prevents leaving uncollected pre-reconnect handles
      // pinning libsql's in-process WAL shared memory before close().
      let shouldReconnect = this.#filePath === undefined || this.#needsExplainReconnect;
      let hasPrimaryError = false;
      let skipFinallyPragmas = false;
      try {
        if (this.#filePath !== undefined && this.#mayHoldExclusiveLock && !this.#needsExplainReconnect) {
          await this.#releaseExclusiveLock(true);
          if (this.#closed) {
            this.#assertOpen();
          }
          if (this.#mayHoldExclusiveLock) {
            // Still in WAL_HEAPMEMORY_MODE because a sibling handle prevented detaching WAL.
            // Writing DROP TABLE from a stale heap wal-index while a sibling uses -shm would
            // corrupt the database; drop the stale connection and abort cleanly instead.
            skipFinallyPragmas = true;
            this.#needsExplainReconnect = true;
            await Promise.resolve(this.#client.reconnect());
            this.#mayHoldExclusiveLock = false;
            throw new Error("SQLITE_BUSY: database is locked");
          }
        }

        if (!shouldReconnect) {
          await this.#client.execute("PRAGMA busy_timeout = 5000");
          const tempObjects = await this.#client.execute("SELECT 1 FROM sqlite_temp_master LIMIT 1");
          const attachedDbs = await this.#client.execute("PRAGMA database_list");
          const hasAttachedAux = attachedDbs.rows.some((row) => {
            const name = String(row[1] ?? "").toLowerCase();
            return name !== "main" && name !== "temp";
          });
          shouldReconnect = tempObjects.rows.length > 0 || hasAttachedAux;
        }

        if (this.#closed) {
          this.#assertOpen();
        }
        if (this.#filePath !== undefined) {
          if (this.#needsExplainReconnect) {
            try {
              await this.#releaseExclusiveLock(false);
            } catch {
              // Best-effort release if an unrecovered EXPLAIN left a transaction open.
            }
          } else {
            await this.#releaseExclusiveLock(!shouldReconnect);
            if (this.#closed) {
              this.#assertOpen();
            }
            if (this.#mayHoldExclusiveLock) {
              skipFinallyPragmas = true;
              this.#needsExplainReconnect = true;
              await Promise.resolve(this.#client.reconnect());
              this.#mayHoldExclusiveLock = false;
              throw new Error("SQLITE_BUSY: database is locked");
            }
          }
        }
        if (this.#closed) {
          this.#assertOpen();
        }

        if (shouldReconnect) {
          this.#needsExplainReconnect = false;
          await Promise.resolve(this.#client.reconnect());
          if (this.#closed) {
            this.#client.close();
            this.#assertOpen();
          }
          this.#mayHoldExclusiveLock = false;
          if (this.#filePath !== undefined) {
            await this.#client.execute("PRAGMA busy_timeout = 5000");
          }
        } else {
          await this.#client.execute("PRAGMA query_only = OFF");
          await this.#client.execute("PRAGMA busy_timeout = 5000");
          await this.#client.execute("PRAGMA defer_foreign_keys = OFF");
          await this.#client.execute("PRAGMA recursive_triggers = OFF");
          await this.#client.execute("PRAGMA ignore_check_constraints = OFF");
          await this.#client.execute("PRAGMA case_sensitive_like = OFF");
          await this.#client.execute("PRAGMA reverse_unordered_selects = OFF");
          await this.#client.execute("PRAGMA locking_mode = NORMAL");
        }
        await this.#client.execute("PRAGMA foreign_keys = OFF");
        const objects = await this.#client.execute(
          `SELECT type, name, sql FROM main.sqlite_master WHERE ${NOT_RESERVED_NAME}`,
        );

        const views: string[] = [];
        const triggers: string[] = [];
        const virtualTables: string[] = [];

        for (const row of objects.rows) {
          const type = String(row[0] ?? "");
          const name = String(row[1] ?? "");
          const sql = typeof row[2] === "string" ? row[2] : "";
          if (type === "view") {
            views.push(name);
          } else if (type === "trigger") {
            triggers.push(name);
          } else if (type === "table" && CREATE_VIRTUAL_TABLE_RE.test(sql)) {
            virtualTables.push(name);
          }
        }

        for (const name of views) {
          await this.#client.execute(`DROP VIEW IF EXISTS main.${quoteSqlIdentifier(name)}`);
        }
        for (const name of triggers) {
          await this.#client.execute(`DROP TRIGGER IF EXISTS main.${quoteSqlIdentifier(name)}`);
        }
        // Drop virtual tables before regular tables so FTS5 shadow tables are cleaned up cleanly.
        for (const name of virtualTables) {
          await this.#client.execute(`DROP TABLE IF EXISTS main.${quoteSqlIdentifier(name)}`);
        }

        const remainingTables = await this.#client.execute(
          `SELECT name FROM main.sqlite_master WHERE type = 'table' AND ${NOT_RESERVED_NAME}`,
        );
        for (const row of remainingTables.rows) {
          const name = String(row[0] ?? "");
          await this.#client.execute(`DROP TABLE IF EXISTS main.${quoteSqlIdentifier(name)}`);
        }

        const remainingIndexes = await this.#client.execute(
          `SELECT name FROM main.sqlite_master WHERE type = 'index' AND ${NOT_RESERVED_NAME} AND sql IS NOT NULL`,
        );
        for (const row of remainingIndexes.rows) {
          const name = String(row[0] ?? "");
          await this.#client.execute(`DROP INDEX IF EXISTS main.${quoteSqlIdentifier(name)}`);
        }

        const hasSeq = await this.#client.execute(
          "SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'",
        );
        if (hasSeq.rows.length > 0) {
          await this.#client.execute("DELETE FROM main.sqlite_sequence");
          await this.#client.execute("VACUUM");
        }
      } catch (error) {
        hasPrimaryError = true;
        throw error;
      } finally {
        if (!this.#closed && !skipFinallyPragmas) {
          try {
            await this.#applyConnectionPragmas();
          } catch (pragmaError) {
            if (!hasPrimaryError && !this.#closed) {
              throw pragmaError;
            }
          }
        }
      }
    });
  }

  close(): Promise<void> {
    if (this.#closePromise !== null) {
      return this.#closePromise;
    }
    this.#closed = true;
    this.#closePromise = this.#closeInternal();
    return this.#closePromise;
  }

  async #closeSoleExclusiveWal(regKey: string, regToken: symbol): Promise<boolean> {
    let detachedWal = false;
    try {
      await this.#client.execute("PRAGMA busy_timeout = 0");
      const afterNormal = String(
        (await this.#client.execute("PRAGMA locking_mode = NORMAL")).rows[0]?.[0] ?? "",
      ).toLowerCase();

      if (afterNormal !== "exclusive") {
        // Regular `-shm` or non-WAL exclusive mode (never unlinks -wal/-shm):
        // release the exclusive lock BEFORE registering `abortDetach` so a racing
        // handle never pins `EXCLUSIVE` on an un-GC'd client.
        await this.#client.execute("SELECT 1 FROM main.sqlite_master LIMIT 1");
        this.#mayHoldExclusiveLock = false;

        if (canDetachLibsqlWal(regKey, regToken)) {
          await this.#client.execute("PRAGMA query_only = OFF");
        }
        if (canDetachLibsqlWal(regKey, regToken)) {
          let detachAborted = false;
          const abortDetach = (): void => {
            detachAborted = true;
            try {
              this.#client.close();
            } catch {
              // Best-effort abort; client may already be closed.
            }
          };
          beginLibsqlWalDetach(regKey, abortDetach);
          try {
            const rs = await this.#client.execute("PRAGMA journal_mode = DELETE");
            if (!detachAborted) {
              const mode = String(rs.rows[0]?.[0] ?? "").toLowerCase();
              detachedWal = mode === "delete";
            }
          } catch {
            if (!detachAborted) {
              try {
                await this.#client.execute("PRAGMA wal_checkpoint(PASSIVE)");
              } catch {
                // Best-effort checkpoint on close.
              }
            }
          } finally {
            endLibsqlWalDetach(regKey, abortDetach);
          }
        }
        return detachedWal;
      }

      // WAL_HEAPMEMORY_MODE (no -shm): SQLite refuses `PRAGMA locking_mode = NORMAL`
      // until `PRAGMA journal_mode = DELETE` runs. Execute `query_only = OFF`, `DELETE`,
      // `NORMAL`, and `SELECT 1` atomically in one native `executeMultiple` turn with
      // `abortDetach` registered tightly around that call so there is zero microtask gap
      // to leak a `(deleted)` `-journal` FD or leave `EXCLUSIVE` held post-`DELETE`.
      if (canDetachLibsqlWal(regKey, regToken)) {
        let detachAborted = false;
        const abortDetach = (): void => {
          detachAborted = true;
          try {
            this.#client.close();
          } catch {
            // Best-effort abort; client may already be closed.
          }
        };
        beginLibsqlWalDetach(regKey, abortDetach);
        let atomicExitSucceeded = false;
        try {
          await this.#client.executeMultiple(
            "PRAGMA query_only = OFF; PRAGMA journal_mode = DELETE; PRAGMA locking_mode = NORMAL; SELECT 1 FROM main.sqlite_master LIMIT 1;",
          );
          atomicExitSucceeded = true;
          this.#mayHoldExclusiveLock = false;
        } finally {
          endLibsqlWalDetach(regKey, abortDetach);
        }
        if (atomicExitSucceeded && !detachAborted && canDetachLibsqlWal(regKey, regToken)) {
          const rs = await this.#client.execute("PRAGMA journal_mode");
          const mode = String(rs.rows[0]?.[0] ?? "").toLowerCase();
          detachedWal = mode === "delete";
        }
      }
      // If another handle opened before we could exit WAL_HEAPMEMORY_MODE, never run
      // `PRAGMA journal_mode = DELETE` while the sibling is open (which would unlink the
      // sibling's active `-wal`).
    } catch {
      if (!this.#client.closed) {
        if (this.#mayHoldExclusiveLock) {
          try {
            await this.#client.execute("PRAGMA locking_mode = NORMAL");
            await this.#client.execute("SELECT 1 FROM main.sqlite_master LIMIT 1");
            this.#mayHoldExclusiveLock = false;
          } catch {
            // Best-effort exclusive-lock release on close.
          }
        }
        try {
          await this.#client.execute("PRAGMA wal_checkpoint(PASSIVE)");
        } catch {
          // Best-effort checkpoint on close.
        }
      }
    }
    return detachedWal;
  }

  async #closeInternal(): Promise<void> {
    const regKey = this.#walRegKey;
    const regToken = this.#walRegToken;
    let detachedWal = false;

    let unregisterExclusiveClose: (() => void) | undefined;
    let resolveExclusiveDone: (() => void) | undefined;
    if (this.#filePath !== undefined && this.#mayHoldExclusiveLock) {
      const exclusiveKey = regKey ?? this.#filePath;
      const exclusiveDone = new Promise<void>((resolve) => {
        resolveExclusiveDone = resolve;
      });
      unregisterExclusiveClose = registerPendingExclusiveClose(exclusiveKey, exclusiveDone);
    }

    try {
      if (this.#filePath !== undefined && this.#mayHoldExclusiveLock && this.#activeOps > 0) {
        // Drain the single in-flight op (all further queued ops reject immediately at
        // #assertOpen()) so EXCLUSIVE can be cleanly released before deferred GC close.
        await this.#queue.catch(() => {});
      }

      if (
        this.#filePath !== undefined &&
        regKey !== undefined &&
        this.#activeOps === 0 &&
        canDetachLibsqlWal(regKey, regToken)
      ) {
        if (!this.#mayHoldExclusiveLock) {
          let detachAborted = false;
          const abortDetach = (): void => {
            detachAborted = true;
            try {
              this.#client.close();
            } catch {
              // Best-effort abort; client may already be closed.
            }
          };
          beginLibsqlWalDetach(regKey, abortDetach);
          try {
            await this.#client.execute("PRAGMA busy_timeout = 0");
            if (!detachAborted && canDetachLibsqlWal(regKey, regToken)) {
              const rs = await this.#client.execute("PRAGMA journal_mode = DELETE");
              const mode = String(rs.rows[0]?.[0] ?? "").toLowerCase();
              detachedWal = mode === "delete";
            }
          } catch {
            // Another handle or uncollected pre-reconnect connection still holds WAL;
            // if this detach was not already aborted by an incoming handle, perform a
            // non-blocking passive checkpoint while keeping the file tracked so sibling
            // node:sqlite handles do not unlink -wal/-shm under libsql's shm node.
            if (!detachAborted) {
              try {
                await this.#client.execute("PRAGMA wal_checkpoint(PASSIVE)");
              } catch {
                // Best-effort checkpoint on close.
              }
            }
          } finally {
            endLibsqlWalDetach(regKey, abortDetach);
          }
        } else {
          detachedWal = await this.#closeSoleExclusiveWal(regKey, regToken);
        }
      } else if (
        this.#filePath !== undefined &&
        this.#activeOps === 0 &&
        this.#mayHoldExclusiveLock
      ) {
        // Another handle is open on this file, so never switch journal_mode = DELETE;
        // still release any regular exclusive locking_mode before deferred GC close.
        try {
          await this.#client.execute("PRAGMA busy_timeout = 0");
          await this.#client.execute("PRAGMA locking_mode = NORMAL");
          await this.#client.execute("SELECT 1 FROM main.sqlite_master LIMIT 1");
          this.#mayHoldExclusiveLock = false;
        } catch {
          // Best-effort exclusive-lock release on non-sole close.
        }
      }

      if (regKey !== undefined) {
        this.#walRegKey = undefined;
        unregisterLibsqlWalHandle(regKey, regToken, detachedWal, this.#walEntered);
      }
      this.#client.close();
    } finally {
      unregisterExclusiveClose?.();
      resolveExclusiveDone?.();
    }
  }
}

export interface LibsqlDbDriverInternalOptions {
  ephemeralSearchSyncOff?: boolean;
}

async function isEmptyDatabase(db: LibsqlDb): Promise<boolean> {
  const objects = await db.all(`SELECT 1 FROM main.sqlite_master WHERE ${NOT_RESERVED_NAME} LIMIT 1`);
  return objects.length === 0;
}

/**
 * Internal factory used by `host.ts` to opt ephemeral temp `search.db` files into
 * `PRAGMA synchronous = OFF` without altering caller-supplied persistent databases.
 */
export async function createLibsqlDbDriverInternal(
  options: LibsqlDbDriverOptions,
  internalOptions?: LibsqlDbDriverInternalOptions,
): Promise<LibsqlDbDriverHandle> {
  const mainUrl = options.url;
  const searchUrl = options.searchUrl ?? ":memory:";
  const autoMigrate = options.autoMigrate ?? true;
  const mainMigrations = cloneMigrations(options.migrations);
  const searchMigrations = cloneMigrations(options.searchMigrations);

  const mainDb = await LibsqlDb.open(mainUrl);
  let searchDb: LibsqlDb | undefined;

  try {
    searchDb = await LibsqlDb.open(searchUrl);
    if (internalOptions?.ephemeralSearchSyncOff === true) {
      await getFastResetOps(searchDb)?.enableEphemeralSyncOff();
    }

    const d1 = createD1Shim(mainDb);
    const searchD1 = createD1Shim(searchDb);

    const applyMainMigrations = async (): Promise<void> => {
      if (mainMigrations !== undefined && mainMigrations.length > 0) {
        await applyD1Migrations(d1, mainMigrations);
      }
    };

    const applySearchMigrations = async (): Promise<void> => {
      if (searchMigrations !== undefined && searchMigrations.length > 0) {
        await applyD1Migrations(searchD1, searchMigrations);
      }
    };

    const applyMigrations = async (): Promise<void> => {
      await applyMainMigrations();
      await applySearchMigrations();
    };

    const activeSearchDb = searchDb;
    const mainOps = getFastResetOps(mainDb);
    const searchOps = getFastResetOps(activeSearchDb);

    let mainSnapshot: FastResetSnapshot | null = null;
    let searchSnapshot: FastResetSnapshot | null = null;

    if (autoMigrate) {
      // A database that held anything before its migrations ran can hold what they don't make,
      // which a fast reset would keep, so only one they built from nothing is the fast baseline;
      // another's first reset rebuilds it.
      const mainWasEmpty = await isEmptyDatabase(mainDb);
      const searchWasEmpty = await isEmptyDatabase(activeSearchDb);
      await applyMigrations();
      if (
        mainWasEmpty &&
        mainMigrations !== undefined &&
        mainMigrations.length > 0 &&
        mainOps !== undefined
      ) {
        mainSnapshot = await mainOps.captureFastResetSnapshot();
      }
      if (
        searchWasEmpty &&
        searchMigrations !== undefined &&
        searchMigrations.length > 0 &&
        searchOps !== undefined
      ) {
        searchSnapshot = await searchOps.captureFastResetSnapshot();
      }
    }

    const resetOne = async (
      db: LibsqlDb,
      ops: InternalFastResetOps | undefined,
      migrations: readonly D1Migration[] | undefined,
      applyOne: () => Promise<void>,
      getSnapshot: () => FastResetSnapshot | null,
      setSnapshot: (next: FastResetSnapshot | null) => void,
    ): Promise<void> => {
      const snapshot = getSnapshot();
      if (autoMigrate && snapshot !== null && ops !== undefined) {
        const fastOk = await ops.tryFastReset(snapshot);
        if (fastOk) {
          return;
        }
      }
      await db.reset();
      if (autoMigrate) {
        await applyOne();
        if (migrations !== undefined && migrations.length > 0 && ops !== undefined) {
          setSnapshot(await ops.captureFastResetSnapshot());
        } else {
          setSnapshot(null);
        }
      } else {
        setSnapshot(null);
      }
    };

    const reset = async (): Promise<void> => {
      await resetOne(
        mainDb,
        mainOps,
        mainMigrations,
        applyMainMigrations,
        () => mainSnapshot,
        (next) => {
          mainSnapshot = next;
        },
      );
      await resetOne(
        activeSearchDb,
        searchOps,
        searchMigrations,
        applySearchMigrations,
        () => searchSnapshot,
        (next) => {
          searchSnapshot = next;
        },
      );
    };

    const close = async (): Promise<void> => {
      // Start both closes synchronously before awaiting so both handles mark closed
      // and register any pending EXCLUSIVE closes on tick 0.
      const mainClose = mainDb.close();
      const searchClose = activeSearchDb.close();
      const [mainResult, searchResult] = await Promise.allSettled([mainClose, searchClose]);
      if (mainResult.status === "rejected") {
        throw mainResult.reason;
      }
      if (searchResult.status === "rejected") {
        throw searchResult.reason;
      }
    };

    const driver: NodeDbDriver = {
      open(scope: DbScope): NodeDb {
        return scope === "search" ? activeSearchDb : mainDb;
      },
      shared(): NodeDb {
        return mainDb;
      },
      reset,
      close,
    };

    const searchFilePath = activeSearchDb.filePath;
    return {
      driver,
      mainDb,
      searchDb: activeSearchDb,
      d1,
      ...(searchFilePath !== undefined ? { searchFilePath } : {}),
      applyMigrations,
      reset,
      close,
    };
  } catch (error) {
    const closes: Promise<void>[] = [mainDb.close()];
    if (searchDb !== undefined) {
      closes.push(searchDb.close());
    }
    await Promise.allSettled(closes);
    throw error;
  }
}

/**
 * Opens an isolated pair of libSQL databases — a shared main DB for `"room"` / `"workspace"`
 * and a dedicated `"search"` DB — along with a D1 shim and migration/reset lifecycle helpers.
 */
export async function createLibsqlDbDriver(
  options: LibsqlDbDriverOptions,
): Promise<LibsqlDbDriverHandle> {
  return createLibsqlDbDriverInternal(options);
}
