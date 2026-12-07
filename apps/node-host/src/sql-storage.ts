import { realpathSync } from "node:fs";
import path from "node:path";
import {
  DatabaseSync,
  type SQLInputValue,
  type SQLOutputValue,
  type StatementSync,
} from "node:sqlite";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import {
  abortPendingLibsqlWalDetaches,
  canDetachSyncWal,
  quoteSqlIdentifier,
  registerSyncWalHandle,
  shouldPreserveWalSidecars,
  splitSqlStatements,
  unregisterSyncWalHandle,
} from "./migrations.ts";
import type {
  NodeSyncSqlStorage,
  SqlStorageCursor,
  SqlStorageValue,
  SyncSqlStorageOptions,
} from "./types.ts";

const IN_MEMORY_FILE_RE = /^file::memory:(?:[?#].*)?$/i;
const FILE_SCHEME_RE = /^file:/i;
const FILE_ABS_SCHEME_RE = /^file:\//i;
const MEMORY_MODE_PARAM_RE = /(?:^|&)mode=memory(?:&|$)/i;
const CREATE_VIRTUAL_TABLE_RE = /^\s*create\s+virtual\s+table\b/i;

// V8 gives 0-byte ArrayBuffers a nullptr backing pointer, which node:sqlite binds via
// sqlite3_bind_blob(nullptr, 0) as SQL NULL instead of an empty BLOB (x'').
// A 0-length view over a 1-byte ArrayBuffer guarantees a non-null backing pointer.
const EMPTY_BLOB = new Uint8Array(new ArrayBuffer(1), 0, 0);

interface SqliteTarget {
  path: string;
  isMemory: boolean;
}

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

function resolveSqliteTarget(filename?: string): SqliteTarget {
  if (
    filename === undefined ||
    filename === "" ||
    filename === ":memory:" ||
    IN_MEMORY_FILE_RE.test(filename)
  ) {
    return { path: ":memory:", isMemory: true };
  }
  if (FILE_SCHEME_RE.test(filename)) {
    if (hasMemoryModeQueryParam(filename)) {
      return { path: ":memory:", isMemory: true };
    }
    if (FILE_ABS_SCHEME_RE.test(filename)) {
      return { path: fileURLToPath(filename), isMemory: false };
    }
    const rest = filename.slice(5);
    const queryOrHash = rest.search(/[?#]/);
    const rawPath = queryOrHash >= 0 ? rest.slice(0, queryOrHash) : rest;
    if (rawPath.length === 0 || rawPath.toLowerCase() === ":memory:") {
      return { path: ":memory:", isMemory: true };
    }
    return { path: path.resolve(decodeURIComponent(rawPath)), isMemory: false };
  }
  return { path: path.resolve(filename), isMemory: false };
}

function canonicalizeOpenedPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function normalizeInputParam(value: unknown): SQLInputValue {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return value;
  }
  if (types.isArrayBuffer(value)) {
    // Construct view first so detached ArrayBuffers still throw TypeError.
    const view = new Uint8Array(value);
    return view.byteLength === 0 ? EMPTY_BLOB : view;
  }
  if (ArrayBuffer.isView(value)) {
    // Construct view first so views over detached ArrayBuffers still throw TypeError.
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return view.byteLength === 0 ? EMPTY_BLOB : view;
  }
  throw new TypeError(`Unsupported SQL parameter type: ${typeof value}`);
}

function normalizeOutputCell(value: SQLOutputValue): SqlStorageValue {
  if (value === null || typeof value === "string" || typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (value instanceof Uint8Array || ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }
  return value as SqlStorageValue;
}

function toRowObject(
  columnNames: readonly string[],
  values: readonly SqlStorageValue[],
): Record<string, SqlStorageValue> {
  const row: Record<string, SqlStorageValue> = {};
  for (let i = 0; i < columnNames.length; i++) {
    const name = columnNames[i]!;
    const value = values[i] ?? null;
    if (name === "__proto__") {
      Object.defineProperty(row, name, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      row[name] = value;
    }
  }
  return row;
}

class NodeSqlStorageCursor<T = Record<string, SqlStorageValue>> implements SqlStorageCursor<T> {
  readonly #columnNames: readonly string[];
  readonly #rawRows: readonly SqlStorageValue[][];
  readonly #rowsRead: number;
  readonly #rowsWritten: number;
  #index = 0;

  constructor(
    columnNames: readonly string[],
    rawRows: readonly SqlStorageValue[][],
    rowsWritten: number,
  ) {
    this.#columnNames = columnNames;
    this.#rawRows = rawRows;
    this.#rowsRead = rawRows.length;
    this.#rowsWritten = rowsWritten;
  }

  get columnNames(): string[] {
    return [...this.#columnNames];
  }

  get rowsRead(): number {
    return this.#rowsRead;
  }

  get rowsWritten(): number {
    return this.#rowsWritten;
  }

  next(): IteratorResult<T, undefined> {
    if (this.#index >= this.#rawRows.length) {
      return { done: true, value: undefined };
    }
    const values = this.#rawRows[this.#index++]!;
    return {
      done: false,
      value: toRowObject(this.#columnNames, values) as T,
    };
  }

  [Symbol.iterator](): IterableIterator<T> {
    return this;
  }

  toArray(): T[] {
    const out: T[] = [];
    while (this.#index < this.#rawRows.length) {
      out.push(toRowObject(this.#columnNames, this.#rawRows[this.#index++]!) as T);
    }
    return out;
  }

  one(): T {
    const remaining = this.#rawRows.length - this.#index;
    if (remaining === 0) {
      throw new Error("Expected exactly one result from SQL query, but got no results.");
    }
    if (remaining > 1) {
      this.#index = this.#rawRows.length;
      throw new Error("Expected exactly one result from SQL query, but got multiple results.");
    }
    return toRowObject(this.#columnNames, this.#rawRows[this.#index++]!) as T;
  }

  raw<U extends SqlStorageValue[] = SqlStorageValue[]>(): IterableIterator<U> {
    const self = this;
    const iterator: IterableIterator<U> = {
      next(): IteratorResult<U, undefined> {
        if (self.#index >= self.#rawRows.length) {
          return { done: true, value: undefined };
        }
        return {
          done: false,
          value: self.#rawRows[self.#index++]!.slice() as U,
        };
      },
      [Symbol.iterator](): IterableIterator<U> {
        return iterator;
      },
    };
    return iterator;
  }
}

function closeDatabaseSync(
  db: DatabaseSync,
  filePath: string | undefined,
  preserveWalSidecars: boolean,
  canTruncateCheckpoint: boolean,
): void {
  if (!db.isOpen) {
    return;
  }
  if (!preserveWalSidecars || filePath === undefined) {
    db.close();
    return;
  }
  try {
    // Never wait up to 5s on error/teardown cleanup if another handle holds a lock.
    db.exec("PRAGMA busy_timeout = 0;");
  } catch {
    // Best-effort timeout reset; never fail close().
  }
  try {
    // Release any exclusive locking mode on `db` before checkpointing or opening the
    // ephemeral read-only guard so the guard does not hit SQLITE_BUSY against `db`.
    db.exec("PRAGMA locking_mode = NORMAL;");
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
  } catch {
    // Best-effort release of exclusive locking mode; never fail close().
  }
  try {
    if (canTruncateCheckpoint) {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } else {
      db.exec("PRAGMA wal_checkpoint(PASSIVE);");
    }
  } catch {
    // Best-effort checkpoint; never fail close() if another handle holds a snapshot.
  }

  // Because POSIX fcntl() locks are per-process, closing the last writable node:sqlite
  // handle checkpoints and unlinks `-wal`/`-shm` even while an in-process @libsql/client
  // handle (or an uncollected Statement holding libsql's unixShmNode) still maps them.
  // An ephemeral read-only DatabaseSync keeps node:sqlite's inode refcount >= 1 across
  // db.close(), and closing a read-only handle never unlinks `-wal`/`-shm`.
  let guard: DatabaseSync | undefined;
  try {
    guard = new DatabaseSync(filePath, { readOnly: true });
    guard.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
  } catch {
    if (guard?.isOpen) {
      try {
        guard.close();
      } catch {
        // Ignore guard cleanup errors.
      }
    }
    guard = undefined;
  }

  try {
    db.close();
  } finally {
    if (guard?.isOpen) {
      try {
        guard.close();
      } catch {
        // Ignore guard cleanup errors.
      }
    }
  }
}

function openDatabase(target: SqliteTarget, useWal: boolean): DatabaseSync {
  const db = new DatabaseSync(target.path, { enableForeignKeyConstraints: true });
  const notifyPath = target.isMemory ? undefined : canonicalizeOpenedPath(target.path);
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    if (!target.isMemory) {
      db.exec("PRAGMA busy_timeout = 5000;");
      if (useWal) {
        db.exec("PRAGMA journal_mode = WAL;");
      }
    }
    return db;
  } catch (error) {
    if (db.isOpen) {
      const preserve =
        !target.isMemory && shouldPreserveWalSidecars(notifyPath ?? target.path);
      closeDatabaseSync(db, notifyPath ?? target.path, preserve, false);
    }
    throw error;
  }
}

function prepareTotalChanges(db: DatabaseSync): StatementSync {
  const stmt = db.prepare("SELECT total_changes() AS n");
  stmt.setReturnArrays(true);
  stmt.setReadBigInts(false);
  return stmt;
}

function readPragmaNumber(db: DatabaseSync, pragma: string): number {
  const stmt = db.prepare(pragma);
  stmt.setReturnArrays(true);
  stmt.setReadBigInts(false);
  const row = stmt.get() as unknown as SQLOutputValue[] | undefined;
  const val = row?.[0];
  return typeof val === "number" ? val : Number(val ?? 0);
}

function queryArrays(db: DatabaseSync, sql: string): SQLOutputValue[][] {
  const stmt = db.prepare(sql);
  stmt.setReturnArrays(true);
  stmt.setReadBigInts(false);
  return stmt.all() as unknown as SQLOutputValue[][];
}

/**
 * Runs one statement. `params` is undefined for a statement before the last of several, which
 * Cloudflare runs unbound and refuses if it has parameters: only those make its expanded SQL, with
 * the values put in (NULL when unbound), differ from its source.
 */
function executeSingleStatement(
  db: DatabaseSync,
  sql: string,
  params?: readonly SQLInputValue[],
): { columnNames: string[]; rawRows: SqlStorageValue[][] } {
  const stmt = db.prepare(sql);
  if (params === undefined && stmt.expandedSQL !== stmt.sourceSQL) {
    throw new Error(
      "When executing multiple SQL statements in a single call, only the last statement " +
        "can have parameters.",
    );
  }
  const columnNames = stmt.columns().map((col) => col.name);
  if (columnNames.length > 0) {
    // Always call setReturnArrays(true) on the StatementSync directly: Node v22.23.5
    // silently ignores `{ returnArrays: true }` passed as a 2nd argument to `db.prepare()`.
    stmt.setReturnArrays(true);
    // node:sqlite throws on an integer past Number's safe range unless it reads BigInts; Cloudflare
    // returns it as a number, possibly imprecise, which normalizeOutputCell() makes it.
    stmt.setReadBigInts(true);
    const rows = stmt.all(...(params ?? [])) as unknown as SQLOutputValue[][];
    const rawRows = rows.map((row) => row.map(normalizeOutputCell));
    return { columnNames, rawRows };
  }

  stmt.run(...(params ?? []));
  return { columnNames: [], rawRows: [] };
}

/**
 * Creates a synchronous Cloudflare Durable Object `SqlStorage`-compatible store backed by
 * Node 22's built-in `node:sqlite` (`DatabaseSync`). When `filename` points to a local SQLite
 * file with `wal: true` (default), it can share a live WAL database with `@libsql/client`.
 */
export function createSyncSqlStorage(options?: SyncSqlStorageOptions): NodeSyncSqlStorage {
  const target = resolveSqliteTarget(options?.filename);
  const useWal = !target.isMemory && (options?.wal ?? true);

  const syncWalToken = Symbol("sync-wal-handle");
  // Register before openDatabase() so any in-flight async LibsqlDb.close() WAL detach on the
  // same file is synchronously aborted before node:sqlite opens or maps -wal/-shm.
  let syncWalKey = !target.isMemory
    ? registerSyncWalHandle(target.path, syncWalToken)
    : undefined;
  let openedDb: DatabaseSync | undefined;
  let openedPath: string | undefined;
  let totalChangesStmt: StatementSync;
  try {
    openedDb = openDatabase(target, useWal);
    openedPath = target.isMemory ? undefined : canonicalizeOpenedPath(target.path);
    if (!target.isMemory && openedPath !== undefined) {
      const nextWalKey = registerSyncWalHandle(openedPath, syncWalToken);
      if (syncWalKey !== undefined && syncWalKey !== nextWalKey) {
        unregisterSyncWalHandle(syncWalKey, syncWalToken);
      }
      syncWalKey = nextWalKey;
    }
    totalChangesStmt = prepareTotalChanges(openedDb);
  } catch (error) {
    let preserve = false;
    let canTruncate = false;
    if (syncWalKey !== undefined) {
      const key = syncWalKey;
      syncWalKey = undefined;
      ({ preserveWalSidecars: preserve, canTruncateCheckpoint: canTruncate } =
        unregisterSyncWalHandle(key, syncWalToken));
    }
    if (openedDb !== undefined && openedDb.isOpen) {
      closeDatabaseSync(openedDb, openedPath ?? target.path, preserve, canTruncate);
    }
    throw error;
  }
  let db: DatabaseSync = openedDb;
  let closed = false;
  let savepointCounter = 0;

  function assertOpen(): void {
    if (closed || !db.isOpen) {
      throw new Error("SqlStorage is closed.");
    }
  }

  function getTotalChanges(): number {
    const row = totalChangesStmt.get() as unknown as SQLOutputValue[] | undefined;
    const val = row?.[0];
    return typeof val === "number" ? val : Number(val ?? 0);
  }

  function exec<T = Record<string, SqlStorageValue>>(
    query: string,
    ...params: unknown[]
  ): SqlStorageCursor<T> {
    assertOpen();
    const statements = splitSqlStatements(query);
    if (statements.length === 0) {
      return new NodeSqlStorageCursor<T>([], [], 0);
    }
    const bound = params.map(normalizeInputParam);
    const before = getTotalChanges();

    let columnNames: string[];
    let rawRows: SqlStorageValue[][];
    if (statements.length === 1) {
      ({ columnNames, rawRows } = executeSingleStatement(db, statements[0]!, bound));
    } else {
      // Cloudflare applies a multi-statement query's bindings to its last statement.
      for (let i = 0; i < statements.length - 1; i++) {
        executeSingleStatement(db, statements[i]!);
      }
      ({ columnNames, rawRows } = executeSingleStatement(
        db,
        statements[statements.length - 1]!,
        bound,
      ));
    }

    const rowsWritten = Math.max(0, getTotalChanges() - before);
    return new NodeSqlStorageCursor<T>(columnNames, rawRows, rowsWritten);
  }

  function transactionSync<T>(closure: () => T): T {
    assertOpen();
    if (!db.isTransaction) {
      db.exec("BEGIN");
      try {
        const result = closure();
        if (!closed && db.isOpen && db.isTransaction) {
          db.exec("COMMIT");
        }
        return result;
      } catch (error) {
        if (!closed && db.isOpen && db.isTransaction) {
          db.exec("ROLLBACK");
        }
        throw error;
      }
    }

    const sp = `__ember_sp_${++savepointCounter}`;
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = closure();
      if (!closed && db.isOpen && db.isTransaction) {
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      }
      return result;
    } catch (error) {
      if (!closed && db.isOpen && db.isTransaction) {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      }
      throw error;
    }
  }

  function reset(): void {
    assertOpen();
    if (target.isMemory) {
      if (db.isOpen) {
        if (db.isTransaction) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Best-effort rollback before reopening.
          }
        }
        db.close();
      }
      db = openDatabase(target, useWal);
      totalChangesStmt = prepareTotalChanges(db);
      savepointCounter = 0;
      return;
    }

    if (db.isTransaction) {
      db.exec("ROLLBACK");
    }

    let hasPrimaryError = false;
    try {
      db.exec("PRAGMA query_only = OFF;");
      db.exec("PRAGMA busy_timeout = 5000;");
      const lockingModeStmt = db.prepare("PRAGMA locking_mode = NORMAL;");
      lockingModeStmt.setReturnArrays(true);
      const lockingModeRow = lockingModeStmt.get() as unknown as SQLOutputValue[] | undefined;
      const afterNormal = String(lockingModeRow?.[0] ?? "").toLowerCase();
      if (
        afterNormal === "exclusive" &&
        (openedPath === undefined || canDetachSyncWal(openedPath, syncWalToken))
      ) {
        // WAL_HEAPMEMORY_MODE (no -shm): SQLite ignores `PRAGMA locking_mode = NORMAL`
        // until the connection first switches out of WAL mode via `PRAGMA journal_mode = DELETE`.
        db.exec("PRAGMA journal_mode = DELETE;");
        db.exec("PRAGMA locking_mode = NORMAL;");
        db.prepare("SELECT 1 FROM main.sqlite_master LIMIT 1;").get();
        if (useWal) {
          db.exec("PRAGMA journal_mode = WAL;");
        }
      }
      db.exec("PRAGMA foreign_keys = OFF;");
      const objects = queryArrays(
        db,
        `SELECT type, name, sql FROM main.sqlite_master WHERE ${NOT_RESERVED_NAME}`,
      );

      const views: string[] = [];
      const triggers: string[] = [];
      const virtualTables: string[] = [];

      for (const row of objects) {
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
        db.exec(`DROP VIEW IF EXISTS main.${quoteSqlIdentifier(name)};`);
      }
      for (const name of triggers) {
        db.exec(`DROP TRIGGER IF EXISTS main.${quoteSqlIdentifier(name)};`);
      }
      // Drop virtual tables before regular tables so FTS5 shadow tables are cleaned up cleanly.
      for (const name of virtualTables) {
        db.exec(`DROP TABLE IF EXISTS main.${quoteSqlIdentifier(name)};`);
      }

      const remainingTables = queryArrays(
        db,
        `SELECT name FROM main.sqlite_master WHERE type = 'table' AND ${NOT_RESERVED_NAME}`,
      );
      for (const row of remainingTables) {
        db.exec(`DROP TABLE IF EXISTS main.${quoteSqlIdentifier(String(row[0] ?? ""))};`);
      }

      const remainingIndexes = queryArrays(
        db,
        `SELECT name FROM main.sqlite_master WHERE type = 'index' AND ${NOT_RESERVED_NAME} AND sql IS NOT NULL`,
      );
      for (const row of remainingIndexes) {
        db.exec(`DROP INDEX IF EXISTS main.${quoteSqlIdentifier(String(row[0] ?? ""))};`);
      }

      const hasSeq = queryArrays(
        db,
        "SELECT 1 AS present FROM main.sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'",
      );
      if (hasSeq.length > 0) {
        db.exec("DELETE FROM main.sqlite_sequence;");
      }

      // VACUUM removes sqlite_sequence from sqlite_master while preserving WAL mode.
      db.exec("VACUUM;");
    } catch (error) {
      hasPrimaryError = true;
      throw error;
    } finally {
      if (!closed && db.isOpen) {
        try {
          db.exec("PRAGMA foreign_keys = ON;");
          db.exec("PRAGMA busy_timeout = 5000;");
          if (useWal) {
            db.exec("PRAGMA journal_mode = WAL;");
          }
        } catch (pragmaError) {
          if (!hasPrimaryError) {
            throw pragmaError;
          }
        }
      }
    }

    // Reopen the SQLite handle after VACUUM to wipe sqlite_temp_master (TEMP tables/views/triggers)
    // and reset connection state while preserving the on-disk file inode and WAL mode.
    // Abort any in-flight LibsqlDb.close() WAL detach on target.path (important if a symlink
    // was repointed to another database before reset()).
    abortPendingLibsqlWalDetaches(target.path);
    const nextDb = openDatabase(target, useWal);
    const nextOpenedPath = canonicalizeOpenedPath(target.path);
    let nextTotalChangesStmt: StatementSync;
    try {
      nextTotalChangesStmt = prepareTotalChanges(nextDb);
    } catch (error) {
      const preserve = shouldPreserveWalSidecars(nextOpenedPath);
      closeDatabaseSync(nextDb, nextOpenedPath, preserve, false);
      throw error;
    }
    const prevDb = db;
    const prevOpenedPath = openedPath;
    const prevWalKey = syncWalKey;
    db = nextDb;
    openedPath = nextOpenedPath;
    totalChangesStmt = nextTotalChangesStmt;
    if (prevOpenedPath !== undefined && prevOpenedPath !== nextOpenedPath) {
      syncWalKey = registerSyncWalHandle(nextOpenedPath, syncWalToken);
      let preserve = false;
      let canTruncate = false;
      if (prevWalKey !== undefined) {
        ({ preserveWalSidecars: preserve, canTruncateCheckpoint: canTruncate } =
          unregisterSyncWalHandle(prevWalKey, syncWalToken));
      }
      closeDatabaseSync(prevDb, prevOpenedPath, preserve, canTruncate);
    } else if (prevDb.isOpen) {
      prevDb.close();
    }
    savepointCounter = 0;
  }

  function close(): void {
    if (closed) {
      return;
    }
    closed = true;
    let preserve = false;
    let canTruncate = false;
    if (syncWalKey !== undefined) {
      const key = syncWalKey;
      syncWalKey = undefined;
      ({ preserveWalSidecars: preserve, canTruncateCheckpoint: canTruncate } =
        unregisterSyncWalHandle(key, syncWalToken));
    }
    if (db.isOpen) {
      if (db.isTransaction) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Best-effort rollback on close.
        }
      }
      closeDatabaseSync(db, openedPath ?? target.path, preserve, canTruncate);
    }
  }

  return {
    exec,
    transactionSync,
    get databaseSize(): number {
      if (closed || !db.isOpen) {
        return 0;
      }
      return readPragmaNumber(db, "PRAGMA page_count") * readPragmaNumber(db, "PRAGMA page_size");
    },
    reset,
    close,
  };
}
