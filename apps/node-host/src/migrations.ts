import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type {
  D1Database,
  D1Migration,
  DbScope,
  NodeDb,
  SqlMigration,
  SqlStatement,
} from "./types.ts";

type LexState =
  | "INVALID"
  | "START"
  | "NORMAL"
  | "EXPLAIN"
  | "CREATE"
  | "TRIGGER"
  | "SEMI"
  | "END";

type TokenKind =
  | "tkSEMI"
  | "tkWS"
  | "tkOTHER"
  | "tkEXPLAIN"
  | "tkCREATE"
  | "tkTEMP"
  | "tkTRIGGER"
  | "tkEND";

// SQLite's sqlite3_complete() 8-state finite automaton. Tracks CREATE [TEMP|TEMPORARY] TRIGGER
// blocks (including nested CASE ... END inside trigger bodies) without mis-splitting statements.
const TRANSITIONS: Record<LexState, Record<TokenKind, LexState>> = {
  INVALID: {
    tkSEMI: "START",
    tkWS: "INVALID",
    tkOTHER: "NORMAL",
    tkEXPLAIN: "EXPLAIN",
    tkCREATE: "CREATE",
    tkTEMP: "NORMAL",
    tkTRIGGER: "NORMAL",
    tkEND: "NORMAL",
  },
  START: {
    tkSEMI: "START",
    tkWS: "START",
    tkOTHER: "NORMAL",
    tkEXPLAIN: "EXPLAIN",
    tkCREATE: "CREATE",
    tkTEMP: "NORMAL",
    tkTRIGGER: "NORMAL",
    tkEND: "NORMAL",
  },
  NORMAL: {
    tkSEMI: "START",
    tkWS: "NORMAL",
    tkOTHER: "NORMAL",
    tkEXPLAIN: "NORMAL",
    tkCREATE: "NORMAL",
    tkTEMP: "NORMAL",
    tkTRIGGER: "NORMAL",
    tkEND: "NORMAL",
  },
  EXPLAIN: {
    tkSEMI: "START",
    tkWS: "EXPLAIN",
    tkOTHER: "EXPLAIN",
    tkEXPLAIN: "NORMAL",
    tkCREATE: "CREATE",
    tkTEMP: "NORMAL",
    tkTRIGGER: "NORMAL",
    tkEND: "NORMAL",
  },
  CREATE: {
    tkSEMI: "START",
    tkWS: "CREATE",
    tkOTHER: "NORMAL",
    tkEXPLAIN: "NORMAL",
    tkCREATE: "NORMAL",
    tkTEMP: "CREATE",
    tkTRIGGER: "TRIGGER",
    tkEND: "NORMAL",
  },
  TRIGGER: {
    tkSEMI: "SEMI",
    tkWS: "TRIGGER",
    tkOTHER: "TRIGGER",
    tkEXPLAIN: "TRIGGER",
    tkCREATE: "TRIGGER",
    tkTEMP: "TRIGGER",
    tkTRIGGER: "TRIGGER",
    tkEND: "TRIGGER",
  },
  SEMI: {
    tkSEMI: "SEMI",
    tkWS: "SEMI",
    tkOTHER: "TRIGGER",
    tkEXPLAIN: "TRIGGER",
    tkCREATE: "TRIGGER",
    tkTEMP: "TRIGGER",
    tkTRIGGER: "TRIGGER",
    tkEND: "END",
  },
  END: {
    tkSEMI: "START",
    tkWS: "END",
    tkOTHER: "TRIGGER",
    tkEXPLAIN: "TRIGGER",
    tkCREATE: "TRIGGER",
    tkTEMP: "TRIGGER",
    tkTRIGGER: "TRIGGER",
    tkEND: "TRIGGER",
  },
};

function isWhitespace(code: number): boolean {
  return (
    code === 0x20 || // ' '
    code === 0x09 || // '\t'
    code === 0x0a || // '\n'
    code === 0x0d || // '\r'
    code === 0x0c // '\f'
  );
}

function isIdentChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    (code >= 0x30 && code <= 0x39) || // 0-9
    code === 0x5f || // _
    code === 0x24 || // $
    code >= 0x80
  );
}

function classifyKeyword(word: string): TokenKind {
  switch (word.toLowerCase()) {
    case "explain":
      return "tkEXPLAIN";
    case "create":
      return "tkCREATE";
    case "temp":
    case "temporary":
      return "tkTEMP";
    case "trigger":
      return "tkTRIGGER";
    case "end":
      return "tkEND";
    default:
      return "tkOTHER";
  }
}

/**
 * Splits a SQL script into individual executable SQLite statements, dropping empty,
 * whitespace-only, semicolon-only, and comment-only fragments.
 */
export function splitSqlStatements(rawSql: string): string[] {
  const sql = rawSql.charCodeAt(0) === 0xfeff ? rawSql.slice(1) : rawSql;
  const len = sql.length;
  const statements: string[] = [];

  let start = 0;
  let i = 0;
  let state: LexState = "INVALID";
  let hasUsefulToken = false;

  while (i < len) {
    const code = sql.charCodeAt(i);
    let token: TokenKind;
    const tokenStart = i;

    if (isWhitespace(code)) {
      i += 1;
      while (i < len && isWhitespace(sql.charCodeAt(i))) {
        i += 1;
      }
      token = "tkWS";
    } else if (code === 0x2d && i + 1 < len && sql.charCodeAt(i + 1) === 0x2d) {
      // SQLite line comment (`--`) ends only at `\n` or EOF (not bare `\r`).
      i += 2;
      while (i < len && sql.charCodeAt(i) !== 0x0a) {
        i += 1;
      }
      if (i < len) {
        i += 1;
      }
      token = "tkWS";
    } else if (code === 0x2f && i + 1 < len && sql.charCodeAt(i + 1) === 0x2a) {
      // SQLite block comments (`/* ... */`) are non-nested; unterminated extends to EOF as ws.
      i += 2;
      while (i + 1 < len && !(sql.charCodeAt(i) === 0x2a && sql.charCodeAt(i + 1) === 0x2f)) {
        i += 1;
      }
      i = i + 1 < len ? i + 2 : len;
      token = "tkWS";
    } else if (code === 0x3b) {
      i += 1;
      token = "tkSEMI";
    } else if (code === 0x27 || code === 0x22 || code === 0x60) {
      // Quoted literal (`'...'`) or quoted identifier (`"..."`, `` `...` ``) with doubled escapes.
      i += 1;
      while (i < len) {
        if (sql.charCodeAt(i) === code) {
          if (i + 1 < len && sql.charCodeAt(i + 1) === code) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      token = "tkOTHER";
    } else if (code === 0x5b) {
      // Bracket identifier (`[...]`); SQLite closes at the first `]` with no `]]` escape.
      i += 1;
      while (i < len && sql.charCodeAt(i) !== 0x5d) {
        i += 1;
      }
      if (i < len) {
        i += 1;
      }
      token = "tkOTHER";
    } else if (isIdentChar(code)) {
      i += 1;
      while (i < len && isIdentChar(sql.charCodeAt(i))) {
        i += 1;
      }
      token = classifyKeyword(sql.slice(tokenStart, i));
    } else {
      i += 1;
      token = "tkOTHER";
    }

    if (token !== "tkSEMI" && token !== "tkWS") {
      hasUsefulToken = true;
    }

    state = TRANSITIONS[state][token];

    if (token === "tkSEMI" && state === "START") {
      if (hasUsefulToken) {
        const fragment = sql.slice(start, tokenStart).trim();
        if (fragment.length > 0) {
          statements.push(fragment);
        }
      }
      start = i;
      state = "INVALID";
      hasUsefulToken = false;
    }
  }

  if (hasUsefulToken && start < len) {
    const tail = sql.slice(start).trim();
    if (tail.length > 0) {
      statements.push(tail);
    }
  }

  return statements;
}

/**
 * Validates and double-quote escapes a SQLite identifier (table/column/trigger/view/index name).
 */
export function quoteSqlIdentifier(identifier: string): string {
  if (
    typeof identifier !== "string" ||
    identifier.trim().length === 0 ||
    identifier.includes("\0")
  ) {
    throw new TypeError(`Invalid SQL identifier: ${JSON.stringify(identifier)}`);
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Reads top-level `.sql` files from a migration directory in deterministic ASCII/code-point order.
 */
export async function readMigrationsFromDir(dirPath: string): Promise<D1Migration[]> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  const filenames = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort(compareCodePoint);

  const migrations: D1Migration[] = [];
  for (const name of filenames) {
    const sql = await readFile(path.join(dirPath, name), "utf8");
    migrations.push({ name, queries: splitSqlStatements(sql) });
  }
  return migrations;
}

/**
 * Synchronous variant of `readMigrationsFromDir`.
 */
export function readMigrationsFromDirSync(dirPath: string): D1Migration[] {
  const entries = readdirSync(dirPath, { withFileTypes: true });
  const filenames = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort(compareCodePoint);

  return filenames.map((name) => {
    const sql = readFileSync(path.join(dirPath, name), "utf8");
    return { name, queries: splitSqlStatements(sql) };
  });
}

export interface ApplyMigrationsOptions {
  tableName?: string;
  scope?: DbScope;
}

function createMigrationsTableSql(quotedTable: string): string {
  return `CREATE TABLE IF NOT EXISTS ${quotedTable} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
)`;
}

function extractMigrationStatements(migration: D1Migration | SqlMigration): string[] {
  if ("sql" in migration) {
    return splitSqlStatements(migration.sql);
  }
  return migration.queries.flatMap((query) => splitSqlStatements(query));
}

/**
 * Applies migrations idempotently to a `NodeDb`, recording each applied migration atomically
 * with its statements in the migrations tracking table. Returns the newly applied migration names.
 */
export async function applyMigrationsToDb(
  db: NodeDb,
  migrations: readonly (D1Migration | SqlMigration)[],
  tableNameOrOptions?: string | ApplyMigrationsOptions,
): Promise<string[]> {
  const options: ApplyMigrationsOptions =
    typeof tableNameOrOptions === "string"
      ? { tableName: tableNameOrOptions }
      : (tableNameOrOptions ?? {});
  const quotedTable = quoteSqlIdentifier(options.tableName ?? "d1_migrations");

  await db.run(createMigrationsTableSql(quotedTable));
  const existingRows = await db.all<{ name: string }>(`SELECT name FROM ${quotedTable}`);
  const applied = new Set<string>(existingRows.map((row) => row.name));
  const newlyApplied: string[] = [];

  for (const migration of migrations) {
    if (
      options.scope !== undefined &&
      "scope" in migration &&
      migration.scope !== options.scope
    ) {
      continue;
    }
    if (applied.has(migration.name)) {
      continue;
    }

    const queries = extractMigrationStatements(migration);
    const batchStatements: SqlStatement[] = [
      ...queries.map((query): SqlStatement => ({ query, params: [] })),
      { query: `INSERT INTO ${quotedTable} (name) VALUES (?)`, params: [migration.name] },
    ];
    await db.batch(batchStatements);
    applied.add(migration.name);
    newlyApplied.push(migration.name);
  }

  return newlyApplied;
}

/**
 * Applies D1-format migrations idempotently to any structural `D1Database` implementation,
 * matching `cloudflare:test`'s `applyD1Migrations` contract.
 */
export async function applyD1Migrations(
  db: D1Database,
  migrations: readonly D1Migration[],
  migrationsTableName = "d1_migrations",
): Promise<void> {
  if (
    db === null ||
    typeof db !== "object" ||
    typeof db.prepare !== "function" ||
    typeof db.batch !== "function"
  ) {
    throw new TypeError("applyD1Migrations requires a valid D1Database instance.");
  }
  if (!Array.isArray(migrations)) {
    throw new TypeError("applyD1Migrations requires an array of migrations.");
  }

  const quotedTable = quoteSqlIdentifier(migrationsTableName);
  await db.prepare(createMigrationsTableSql(quotedTable)).run();

  const existing = await db.prepare(`SELECT name FROM ${quotedTable}`).all<{ name: string }>();
  const applied = new Set<string>(existing.results.map((row) => row.name));
  const recordStmt = db.prepare(`INSERT INTO ${quotedTable} (name) VALUES (?)`);

  for (const migration of migrations) {
    if (
      migration === null ||
      typeof migration !== "object" ||
      typeof migration.name !== "string" ||
      !Array.isArray(migration.queries as unknown)
    ) {
      throw new TypeError("Each migration must have a string name and queries array.");
    }
    if (applied.has(migration.name)) {
      continue;
    }

    const queries = migration.queries.flatMap((query: string) => {
      if (typeof query !== "string") {
        throw new TypeError("Each migration query must be a string.");
      }
      return splitSqlStatements(query);
    });
    const statements = [
      ...queries.map((query: string) => db.prepare(query)),
      recordStmt.bind(migration.name),
    ];
    await db.batch(statements);
    applied.add(migration.name);
  }
}

interface SqliteWalBridgeState {
  openLibsqlTokens: Set<symbol>;
  openSyncTokens: Set<symbol>;
  hasUnDetachedLibsqlWal: boolean;
  detachAborters: Set<() => void>;
  pendingExclusiveCloses: Set<Promise<void>>;
}

const SQLITE_WAL_BRIDGE_KEY = Symbol.for("@ember/node-host/sqlite-wal-bridge");

function getSqliteWalBridgeByPath(): Map<string, SqliteWalBridgeState> {
  const g = globalThis as unknown as Record<
    symbol,
    Map<string, SqliteWalBridgeState> | undefined
  >;
  let map = g[SQLITE_WAL_BRIDGE_KEY];
  if (map === undefined) {
    map = new Map<string, SqliteWalBridgeState>();
    g[SQLITE_WAL_BRIDGE_KEY] = map;
  }
  return map;
}

function canonicalizeSqlitePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    try {
      return path.join(realpathSync(path.dirname(resolved)), path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

function getOrCreateWalBridgeState(key: string): SqliteWalBridgeState {
  const bridgeByPath = getSqliteWalBridgeByPath();
  let state = bridgeByPath.get(key);
  if (state === undefined) {
    state = {
      openLibsqlTokens: new Set(),
      openSyncTokens: new Set(),
      hasUnDetachedLibsqlWal: false,
      detachAborters: new Set(),
      pendingExclusiveCloses: new Set(),
    };
    bridgeByPath.set(key, state);
  }
  return state;
}

function pruneWalBridgeState(key: string, state: SqliteWalBridgeState): void {
  const bridgeByPath = getSqliteWalBridgeByPath();
  if (
    state.openLibsqlTokens.size === 0 &&
    state.openSyncTokens.size === 0 &&
    state.detachAborters.size === 0 &&
    state.pendingExclusiveCloses.size === 0 &&
    !state.hasUnDetachedLibsqlWal
  ) {
    bridgeByPath.delete(key);
    return;
  }
  if (bridgeByPath.size > 1024) {
    for (const [entryKey, entryState] of bridgeByPath) {
      if (
        entryState.openLibsqlTokens.size === 0 &&
        entryState.openSyncTokens.size === 0 &&
        entryState.detachAborters.size === 0 &&
        entryState.pendingExclusiveCloses.size === 0 &&
        !existsSync(entryKey)
      ) {
        bridgeByPath.delete(entryKey);
      }
    }
  }
}

function abortDetachesForKey(key: string): void {
  const state = getSqliteWalBridgeByPath().get(key);
  if (state === undefined || state.detachAborters.size === 0) {
    return;
  }
  const aborters = [...state.detachAborters];
  state.detachAborters.clear();
  for (const abort of aborters) {
    try {
      abort();
    } catch {
      // Best-effort synchronous abort; never prevent a new handle from opening.
    }
  }
  pruneWalBridgeState(key, state);
}

/**
 * @internal Not re-exported from the package barrel (`src/index.ts`).
 * Registers an in-flight `LibsqlDb.close()` that may hold a SQLite `EXCLUSIVE` lock on
 * `filePath`, returning an idempotent cleanup callback invoked once exclusive-lock release
 * and client close finish.
 */
export function registerPendingExclusiveClose(
  filePath: string,
  promise: Promise<void>,
): () => void {
  const key = canonicalizeSqlitePath(filePath);
  const state = getOrCreateWalBridgeState(key);
  state.pendingExclusiveCloses.add(promise);
  let cleaned = false;
  return (): void => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    const current = getSqliteWalBridgeByPath().get(key);
    if (current === undefined) {
      return;
    }
    current.pendingExclusiveCloses.delete(promise);
    pruneWalBridgeState(key, current);
  };
}

/**
 * @internal Not re-exported from the package barrel (`src/index.ts`).
 * Returns a snapshot of any in-flight `EXCLUSIVE` close promises targeting `filePath`
 * (checking both canonicalized and resolved keys), or an empty array when none exist.
 */
export function getPendingExclusiveCloses(filePath: string): Promise<void>[] {
  const bridgeByPath = getSqliteWalBridgeByPath();
  const canonical = canonicalizeSqlitePath(filePath);
  const state = bridgeByPath.get(canonical);
  const resolved = path.resolve(filePath);
  const resolvedState = resolved !== canonical ? bridgeByPath.get(resolved) : undefined;
  const hasCanonical = state !== undefined && state.pendingExclusiveCloses.size > 0;
  const hasResolved = resolvedState !== undefined && resolvedState.pendingExclusiveCloses.size > 0;
  if (!hasCanonical && !hasResolved) {
    return [];
  }
  const out = new Set<Promise<void>>();
  if (hasCanonical) {
    for (const p of state.pendingExclusiveCloses) {
      out.add(p);
    }
  }
  if (hasResolved) {
    for (const p of resolvedState.pendingExclusiveCloses) {
      out.add(p);
    }
  }
  return [...out];
}

/**
 * @internal Not re-exported from the package barrel (`src/index.ts`).
 * Registers a synchronous abort callback while a closing `@libsql/client` handle is
 * detaching WAL asynchronously so any same-file handle opening during an `await` gap
 * can cancel the in-flight `PRAGMA journal_mode = DELETE` before SQLite executes it.
 */
export function beginLibsqlWalDetach(canonicalKey: string, abortFn: () => void): void {
  const state = getOrCreateWalBridgeState(canonicalKey);
  state.detachAborters.add(abortFn);
}

/**
 * @internal Not re-exported from the package barrel (`src/index.ts`).
 * Unregisters a previously registered WAL-detach abort callback once close finishes.
 */
export function endLibsqlWalDetach(canonicalKey: string, abortFn: () => void): void {
  const state = getSqliteWalBridgeByPath().get(canonicalKey);
  if (state === undefined) {
    return;
  }
  state.detachAborters.delete(abortFn);
  pruneWalBridgeState(canonicalKey, state);
}

/**
 * @internal Not re-exported from the package barrel (`src/index.ts`).
 * Synchronously aborts any in-flight `@libsql/client` WAL-detach operations targeting
 * `filePath` (checking both canonicalized and resolved path keys).
 */
export function abortPendingLibsqlWalDetaches(filePath: string): void {
  const canonical = canonicalizeSqlitePath(filePath);
  abortDetachesForKey(canonical);
  const resolved = path.resolve(filePath);
  if (resolved !== canonical) {
    abortDetachesForKey(resolved);
  }
}

/**
 * @internal Not re-exported from the package barrel (`src/index.ts`).
 * Registers an open file-backed `@libsql/client` handle under its canonical path and
 * synchronously aborts any in-flight WAL detach on that file so sibling handles never
 * race `PRAGMA journal_mode = DELETE`.
 */
export function registerLibsqlWalHandle(filePath: string, token: symbol): string {
  const key = canonicalizeSqlitePath(filePath);
  const state = getOrCreateWalBridgeState(key);
  state.openLibsqlTokens.add(token);
  abortDetachesForKey(key);
  const resolved = path.resolve(filePath);
  if (resolved !== key) {
    abortDetachesForKey(resolved);
  }
  return key;
}

/**
 * @internal Not re-exported from the package barrel (`src/index.ts`).
 * Returns true if `token` is the sole open handle (across both `@libsql/client` and
 * `node:sqlite`) on `canonicalKey`, making it safe to detach WAL via `PRAGMA journal_mode = DELETE`.
 */
export function canDetachLibsqlWal(canonicalKey: string, token: symbol): boolean {
  const state = getSqliteWalBridgeByPath().get(canonicalKey);
  if (state === undefined) {
    return true;
  }
  if (state.openSyncTokens.size > 0) {
    return false;
  }
  if (state.openLibsqlTokens.size === 0) {
    return true;
  }
  return state.openLibsqlTokens.size === 1 && state.openLibsqlTokens.has(token);
}

/**
 * @internal Not re-exported from the package barrel (`src/index.ts`).
 * Unregisters a closing `@libsql/client` handle. Leaves `hasUnDetachedLibsqlWal` untouched
 * when the handle never entered WAL mode (`enteredWal === false`), clears it when the final
 * handle cleanly detached WAL, and marks it true when a WAL handle closed without detaching.
 */
export function unregisterLibsqlWalHandle(
  canonicalKey: string,
  token: symbol,
  detachedWal: boolean,
  enteredWal = true,
): void {
  const state = getSqliteWalBridgeByPath().get(canonicalKey);
  if (state === undefined) {
    return;
  }
  state.openLibsqlTokens.delete(token);
  if (enteredWal) {
    if (detachedWal && state.openLibsqlTokens.size === 0) {
      state.hasUnDetachedLibsqlWal = false;
    } else if (!detachedWal) {
      state.hasUnDetachedLibsqlWal = true;
    }
  }
  pruneWalBridgeState(canonicalKey, state);
}

/**
 * @internal Not re-exported from the package barrel (`src/index.ts`).
 * Registers an open file-backed `node:sqlite` handle under its canonical path and
 * synchronously aborts any in-flight `@libsql/client` WAL detach on that file.
 */
export function registerSyncWalHandle(filePath: string, token: symbol): string {
  const key = canonicalizeSqlitePath(filePath);
  const state = getOrCreateWalBridgeState(key);
  state.openSyncTokens.add(token);
  abortDetachesForKey(key);
  const resolved = path.resolve(filePath);
  if (resolved !== key) {
    abortDetachesForKey(resolved);
  }
  return key;
}

/**
 * @internal Not re-exported from the package barrel (`src/index.ts`).
 * Unregisters a closing `node:sqlite` handle and reports whether `-wal`/`-shm` sidecars
 * must be preserved for active or un-detached `@libsql/client` handles on the same file.
 */
export function unregisterSyncWalHandle(
  canonicalKey: string,
  token: symbol,
): { preserveWalSidecars: boolean; canTruncateCheckpoint: boolean } {
  const state = getSqliteWalBridgeByPath().get(canonicalKey);
  if (state === undefined) {
    return { preserveWalSidecars: false, canTruncateCheckpoint: false };
  }
  state.openSyncTokens.delete(token);
  const preserveWalSidecars = state.openLibsqlTokens.size > 0 || state.hasUnDetachedLibsqlWal;
  const canTruncateCheckpoint =
    preserveWalSidecars && state.openLibsqlTokens.size === 0 && state.openSyncTokens.size === 0;
  pruneWalBridgeState(canonicalKey, state);
  return { preserveWalSidecars, canTruncateCheckpoint };
}

/**
 * @internal Not re-exported from the package barrel (`src/index.ts`).
 * Checks whether an unregistered/failing `node:sqlite` handle closing on `filePath`
 * must preserve `-wal`/`-shm` sidecars for an active or un-detached `@libsql/client` handle.
 */
export function shouldPreserveWalSidecars(filePath: string): boolean {
  const bridgeByPath = getSqliteWalBridgeByPath();
  const canonical = canonicalizeSqlitePath(filePath);
  const state = bridgeByPath.get(canonical);
  if (state !== undefined && (state.openLibsqlTokens.size > 0 || state.hasUnDetachedLibsqlWal)) {
    return true;
  }
  const resolved = path.resolve(filePath);
  if (resolved !== canonical) {
    const resolvedState = bridgeByPath.get(resolved);
    if (
      resolvedState !== undefined &&
      (resolvedState.openLibsqlTokens.size > 0 || resolvedState.hasUnDetachedLibsqlWal)
    ) {
      return true;
    }
  }
  return false;
}

function isSoleSyncWalState(state: SqliteWalBridgeState | undefined, token: symbol): boolean {
  if (state === undefined) {
    return true;
  }
  if (state.openLibsqlTokens.size > 0 || state.hasUnDetachedLibsqlWal) {
    return false;
  }
  if (state.openSyncTokens.size === 0) {
    return true;
  }
  return state.openSyncTokens.size === 1 && state.openSyncTokens.has(token);
}

/**
 * @internal Not re-exported from the package barrel (`src/index.ts`).
 * Returns true if `token` is the sole open handle (across both `node:sqlite` and
 * `@libsql/client`, with no un-detached libSQL WAL state) on `filePath`, making it safe
 * to temporarily leave WAL mode via `PRAGMA journal_mode = DELETE` to exit SQLite's
 * `WAL_HEAPMEMORY_MODE`.
 */
export function canDetachSyncWal(filePath: string, token: symbol): boolean {
  const bridgeByPath = getSqliteWalBridgeByPath();
  const canonical = canonicalizeSqlitePath(filePath);
  if (!isSoleSyncWalState(bridgeByPath.get(canonical), token)) {
    return false;
  }
  const resolved = path.resolve(filePath);
  if (resolved !== canonical && !isSoleSyncWalState(bridgeByPath.get(resolved), token)) {
    return false;
  }
  return true;
}
