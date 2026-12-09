import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createD1Shim } from "./d1-shim.ts";
import {
  createLibsqlDbDriver,
  extractLocalFilePath,
  isInMemoryLibsqlUrl,
  LibsqlDb,
} from "./db-driver.ts";
import {
  applyD1Migrations,
  applyMigrationsToDb,
  quoteSqlIdentifier,
  readMigrationsFromDir,
  readMigrationsFromDirSync,
  shouldPreserveWalSidecars,
  splitSqlStatements,
} from "./migrations.ts";
import { createSyncSqlStorage } from "./sql-storage.ts";
import type { D1Migration, LibsqlDbDriverHandle, NodeDb, SqlMigration, SqlStatement, SqlValue } from "./types.ts";

const MAIN_MIGRATIONS_DIR = path.resolve(import.meta.dirname, "../../worker/migrations");
const SEARCH_MIGRATIONS_DIR = path.resolve(import.meta.dirname, "../../worker/search-migrations");

const CORE_MAIN_TABLES = [
  "accounts",
  "boosts",
  "memberships",
  "messages",
  "past_huddles",
  "push_subscriptions",
  "rooms",
  "session_addresses",
  "sessions",
  "thread_follows",
  "users",
];

const CORE_SEARCH_TABLES = [
  "search_index",
  "search_index_config",
  "search_index_content",
  "search_index_data",
  "search_index_docsize",
  "search_index_idx",
  "search_keys",
  "search_mentions",
  "search_messages",
  "search_pairing",
  "search_readers",
  "search_rekeys",
  "search_rooms",
];

const MIGRATED_TABLES_QUERY =
  "SELECT name FROM sqlite_master WHERE type = 'table' " +
  "AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name <> 'd1_migrations' " +
  "ORDER BY name";

const SQL_IDENT = '(?:"([^"]+)"|`([^`]+)`|\\[([^\\]]+)\\]|([A-Za-z_][A-Za-z0-9_]*))';
const QUALIFIED_TABLE_RE = `(?:${SQL_IDENT}\\s*\\.\\s*)?${SQL_IDENT}`;
const CREATE_VIRTUAL_TABLE_RE = new RegExp(
  `^CREATE\\s+VIRTUAL\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${QUALIFIED_TABLE_RE}\\s+USING\\s+([A-Za-z_][A-Za-z0-9_]*)`,
  "i",
);
const CREATE_TABLE_RE = new RegExp(
  `^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${QUALIFIED_TABLE_RE}\\b`,
  "i",
);
const DROP_TABLE_RE = new RegExp(
  `^DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${QUALIFIED_TABLE_RE}\\b`,
  "i",
);
const ALTER_TABLE_RENAME_RE = new RegExp(
  `^ALTER\\s+TABLE\\s+${QUALIFIED_TABLE_RE}\\s+RENAME\\s+TO\\s+${SQL_IDENT}\\b`,
  "i",
);
const FTS5_SHADOW_SUFFIXES = ["_config", "_content", "_data", "_docsize", "_idx"];

function stripLeadingSqlComments(sql: string): string {
  let i = 0;
  while (i < sql.length) {
    while (i < sql.length && /\s/.test(sql[i]!)) {
      i += 1;
    }
    if (sql.startsWith("--", i)) {
      const nl = sql.indexOf("\n", i + 2);
      if (nl === -1) return "";
      i = nl + 1;
      continue;
    }
    if (sql.startsWith("/*", i)) {
      const close = sql.indexOf("*/", i + 2);
      if (close === -1) return "";
      i = close + 2;
      continue;
    }
    break;
  }
  return sql.slice(i);
}

function captureGroup(match: RegExpExecArray, offset: number): string {
  return (match[offset] ?? match[offset + 1] ?? match[offset + 2] ?? match[offset + 3])!;
}

function deriveExpectedTables(migrations: readonly D1Migration[]): string[] {
  const tables = new Set<string>();
  const fts5Tables = new Set<string>();

  for (const migration of migrations) {
    for (const rawQuery of migration.queries) {
      const query = stripLeadingSqlComments(rawQuery);
      if (query.length === 0) continue;

      const virtualMatch = CREATE_VIRTUAL_TABLE_RE.exec(query);
      if (virtualMatch) {
        const name = captureGroup(virtualMatch, 5);
        tables.add(name);
        if (virtualMatch[9]?.toLowerCase() === "fts5") {
          fts5Tables.add(name);
          for (const suffix of FTS5_SHADOW_SUFFIXES) {
            tables.add(`${name}${suffix}`);
          }
        }
        continue;
      }

      const createMatch = CREATE_TABLE_RE.exec(query);
      if (createMatch) {
        tables.add(captureGroup(createMatch, 5));
        continue;
      }

      const dropMatch = DROP_TABLE_RE.exec(query);
      if (dropMatch) {
        const name = captureGroup(dropMatch, 5);
        tables.delete(name);
        if (fts5Tables.delete(name)) {
          for (const suffix of FTS5_SHADOW_SUFFIXES) {
            tables.delete(`${name}${suffix}`);
          }
        }
        continue;
      }

      const renameMatch = ALTER_TABLE_RENAME_RE.exec(query);
      if (renameMatch) {
        const oldName = captureGroup(renameMatch, 5);
        const newName = captureGroup(renameMatch, 9);
        tables.delete(oldName);
        tables.add(newName);
      }
    }
  }

  return Array.from(tables).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function listSqlFilesSync(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

let realMainMigrations: D1Migration[] = [];
let realSearchMigrations: D1Migration[] = [];
let expectedMainTables: string[] = [];
let expectedSearchTables: string[] = [];

const openClosables: Array<{ close(): Promise<void> }> = [];
const createdTempDirs: string[] = [];

function trackClosable<T extends { close(): Promise<void> }>(item: T): T {
  openClosables.push(item);
  return item;
}

function makeTempDir(label = "db"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `ember-node-host-m2-${label}-`));
  createdTempDirs.push(dir);
  return dir;
}

interface CannedHranaStmt {
  readonly sql?: string;
  readonly sql_id?: number;
}

/**
 * A remote libSQL database as @libsql/client reaches one over HTTP (Hrana 2's JSON pipeline). A
 * write with RETURNING reports the changes and row id the server counted for it, 1 and 7, and any
 * other statement an empty result. `queries` lists the SQL it was sent.
 */
async function startCannedHranaServer(): Promise<{
  url: string;
  queries: string[];
  close(): Promise<void>;
}> {
  const queries: string[] = [];
  const storedSql = new Map<number, string>();
  const answer = (stmt: CannedHranaStmt) => {
    const sql = stmt.sql ?? storedSql.get(stmt.sql_id!) ?? "";
    queries.push(sql);
    return /\breturning\b/i.test(sql)
      ? {
          cols: [{ name: "id" }],
          rows: [[{ type: "integer", value: "7" }]],
          affected_row_count: 1,
          last_insert_rowid: "7",
        }
      : { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null };
  };
  const respond = (request: {
    type: string;
    stmt?: CannedHranaStmt;
    batch?: { steps: Array<{ stmt: CannedHranaStmt }> };
    sql_id?: number;
    sql?: string;
  }) => {
    if (request.type === "execute") return { type: "execute", result: answer(request.stmt!) };
    if (request.type === "batch") {
      const stepResults = request.batch!.steps.map((step) => answer(step.stmt));
      return {
        type: "batch",
        result: { step_results: stepResults, step_errors: stepResults.map(() => null) },
      };
    }
    if (request.type === "store_sql") storedSql.set(request.sql_id!, request.sql!);
    return { type: request.type };
  };
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { requests } = JSON.parse(body) as { requests: Parameters<typeof respond>[0][] };
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        baton: null,
        base_url: null,
        results: requests.map((request) => ({ type: "ok", response: respond(request) })),
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    queries,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

beforeAll(async () => {
  realMainMigrations = await readMigrationsFromDir(MAIN_MIGRATIONS_DIR);
  realSearchMigrations = await readMigrationsFromDir(SEARCH_MIGRATIONS_DIR);
  expectedMainTables = deriveExpectedTables(realMainMigrations);
  expectedSearchTables = deriveExpectedTables(realSearchMigrations);
});

afterEach(async () => {
  while (openClosables.length > 0) {
    const item = openClosables.pop()!;
    await item.close();
  }
  while (createdTempDirs.length > 0) {
    const dir = createdTempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("splitSqlStatements & quoteSqlIdentifier", () => {
  it("drops empty, whitespace, semicolon-only, and comment-only inputs", () => {
    expect(splitSqlStatements("")).toEqual([]);
    expect(splitSqlStatements("   \n\t\r\n  ")).toEqual([]);
    expect(splitSqlStatements(";;; ; ;;")).toEqual([]);
    expect(splitSqlStatements("-- only a line comment")).toEqual([]);
    expect(splitSqlStatements("-- line comment with 'quotes'; and /* block")).toEqual([]);
    expect(splitSqlStatements("/* block comment; with 'quotes' */")).toEqual([]);
    expect(splitSqlStatements("/* unterminated block comment")).toEqual([]);
    expect(splitSqlStatements("\uFEFF  -- bom + comment only\n;")).toEqual([]);
  });

  it("handles leading UTF-8 BOM, line/block comments, and bare CR vs CRLF", () => {
    expect(splitSqlStatements("\uFEFFCREATE TABLE t (id INTEGER); SELECT 1;")).toEqual([
      "CREATE TABLE t (id INTEGER)",
      "SELECT 1",
    ]);

    // Bare `\r` does NOT end a `--` comment in SQLite; `\r\n` does.
    expect(splitSqlStatements("SELECT 1 -- comment\rSELECT 2;")).toEqual([
      "SELECT 1 -- comment\rSELECT 2;",
    ]);
    expect(splitSqlStatements("SELECT 1 -- comment\r\n; SELECT 2;")).toEqual([
      "SELECT 1 -- comment",
      "SELECT 2",
    ]);

    // Non-nested block comments: first `*/` closes.
    expect(splitSqlStatements("SELECT /* a /* b ; */ 1; SELECT 2; -- trailing")).toEqual([
      "SELECT /* a /* b ; */ 1",
      "SELECT 2",
    ]);
  });

  it("preserves semicolons and comment tokens inside quoted literals and identifiers", () => {
    const sql = [
      "UPDATE messages SET body = replace(replace(body, '&', '&amp;'), '<', '&lt;');",
      "SELECT 'it''s; -- not a comment /* nope */';",
      'SELECT "col""name;1", `col``name;2`, [col;name];',
    ].join("\n");

    expect(splitSqlStatements(sql)).toEqual([
      "UPDATE messages SET body = replace(replace(body, '&', '&amp;'), '<', '&lt;')",
      "SELECT 'it''s; -- not a comment /* nope */'",
      'SELECT "col""name;1", `col``name;2`, [col;name]',
    ]);
  });

  it("keeps CREATE TRIGGER blocks intact (including TEMP/TEMPORARY, CASE...END, comments, EXPLAIN)", () => {
    const script = [
      `CREATE TRIGGER t1 AFTER INSERT ON a BEGIN
        UPDATE a SET x = CASE WHEN new.x > 0 THEN 1 ELSE 0 END;
        INSERT INTO b VALUES ('END;');
        /* comment before end */
      END;`,
      `CREATE TEMP TRIGGER t2 AFTER DELETE ON a BEGIN INSERT INTO b VALUES (1);END;`,
      `CREATE TEMPORARY TRIGGER t3 BEFORE UPDATE ON a BEGIN SELECT 1; END -- comment\n;`,
      `EXPLAIN QUERY PLAN CREATE TRIGGER t4 AFTER INSERT ON a BEGIN SELECT 1; END;`,
      `CREATE TRIGGER t5 AFTER INSERT ON a BEGIN SELECT 1; END`,
    ].join("\n");

    const parts = splitSqlStatements(script);
    expect(parts).toHaveLength(5);
    expect(parts[0]).toMatch(/^CREATE TRIGGER t1[\s\S]*END$/);
    expect(parts[1]).toBe(
      "CREATE TEMP TRIGGER t2 AFTER DELETE ON a BEGIN INSERT INTO b VALUES (1);END",
    );
    expect(parts[2]).toContain("CREATE TEMPORARY TRIGGER t3");
    expect(parts[3]).toBe(
      "EXPLAIN QUERY PLAN CREATE TRIGGER t4 AFTER INSERT ON a BEGIN SELECT 1; END",
    );
    expect(parts[4]).toBe("CREATE TRIGGER t5 AFTER INSERT ON a BEGIN SELECT 1; END");
  });

  it("retains unterminated quoted literals so SQLite reports syntax errors loudly", () => {
    expect(splitSqlStatements("SELECT 'unterminated")).toEqual(["SELECT 'unterminated"]);
  });

  it("quotes valid SQLite identifiers and rejects empty, whitespace, NUL, and non-strings", () => {
    expect(quoteSqlIdentifier("d1_migrations")).toBe('"d1_migrations"');
    expect(quoteSqlIdentifier('my"weird; -- table')).toBe('"my""weird; -- table"');

    expect(() => quoteSqlIdentifier("")).toThrow(TypeError);
    expect(() => quoteSqlIdentifier("   ")).toThrow(TypeError);
    expect(() => quoteSqlIdentifier("bad\0name")).toThrow(TypeError);
    expect(() => quoteSqlIdentifier(123 as unknown as string)).toThrow(TypeError);
  });
});

describe("readMigrationsFromDir & readMigrationsFromDirSync", () => {
  it("reads all real main and search Ember migrations in exact code-point order", () => {
    const diskMainFiles = listSqlFilesSync(MAIN_MIGRATIONS_DIR);
    const diskSearchFiles = listSqlFilesSync(SEARCH_MIGRATIONS_DIR);

    expect(realMainMigrations.length).toBeGreaterThanOrEqual(95);
    expect(realMainMigrations.map((m) => m.name)).toEqual(diskMainFiles);
    expect(realMainMigrations[0]?.name).toBe("0001_messages.sql");

    let prevMainPrefix = 0;
    for (const migration of realMainMigrations) {
      const prefixMatch = /^(\d{4})_.+\.sql$/.exec(migration.name);
      expect(prefixMatch, `4-digit prefix on ${migration.name}`).not.toBeNull();
      const prefix = Number(prefixMatch![1]);
      expect(prefix).toBeGreaterThan(prevMainPrefix);
      prevMainPrefix = prefix;
      expect(migration.queries.length, `non-empty SQL in ${migration.name}`).toBeGreaterThanOrEqual(1);
    }
    expect(realMainMigrations.reduce((sum, m) => sum + m.queries.length, 0)).toBeGreaterThanOrEqual(216);

    expect(realSearchMigrations.length).toBeGreaterThanOrEqual(7);
    expect(realSearchMigrations.map((m) => m.name)).toEqual(diskSearchFiles);
    expect(realSearchMigrations[0]?.name).toBe("0001_search_index.sql");

    let prevSearchPrefix = 0;
    for (const migration of realSearchMigrations) {
      const prefixMatch = /^(\d{4})_.+\.sql$/.exec(migration.name);
      expect(prefixMatch, `4-digit prefix on ${migration.name}`).not.toBeNull();
      const prefix = Number(prefixMatch![1]);
      expect(prefix).toBeGreaterThan(prevSearchPrefix);
      prevSearchPrefix = prefix;
      expect(migration.queries.length, `non-empty SQL in ${migration.name}`).toBeGreaterThanOrEqual(1);
    }
    expect(realSearchMigrations.reduce((sum, m) => sum + m.queries.length, 0)).toBeGreaterThanOrEqual(28);

    const syncMain = readMigrationsFromDirSync(MAIN_MIGRATIONS_DIR);
    const syncSearch = readMigrationsFromDirSync(SEARCH_MIGRATIONS_DIR);
    expect(syncMain).toEqual(realMainMigrations);
    expect(syncSearch).toEqual(realSearchMigrations);
  });

  it("ignores non-.sql files and subdirectories and uses deterministic ASCII code-point order", async () => {
    const dir = makeTempDir("migdir");
    writeFileSync(path.join(dir, "B_second.sql"), "CREATE TABLE b (id INT);\n");
    writeFileSync(path.join(dir, "a_third.sql"), "CREATE TABLE a (id INT);\n");
    writeFileSync(path.join(dir, "01_first.sql"), "-- comment only\nCREATE TABLE f (id INT);\n");
    writeFileSync(path.join(dir, "README.md"), "not sql");
    mkdirSync(path.join(dir, "99_subdir.sql"));

    const asyncList = await readMigrationsFromDir(dir);
    const syncList = readMigrationsFromDirSync(dir);

    // Code-point order: '0' (48) < 'B' (66) < 'a' (97)
    expect(asyncList.map((m) => m.name)).toEqual(["01_first.sql", "B_second.sql", "a_third.sql"]);
    expect(syncList).toEqual(asyncList);
  });
});

describe("URL classification & path extraction", () => {
  it("classifies in-memory vs file vs remote URLs accurately", () => {
    expect(isInMemoryLibsqlUrl(":memory:")).toBe(true);
    expect(isInMemoryLibsqlUrl("file::memory:")).toBe(true);
    expect(isInMemoryLibsqlUrl("file::memory:?cache=shared")).toBe(true);
    expect(isInMemoryLibsqlUrl("file:memdb1?mode=memory&cache=shared")).toBe(true);
    expect(isInMemoryLibsqlUrl("file:memdb1?cache=shared&mode=memory#frag")).toBe(true);
    // @libsql/client decodes the path, so these are in memory too.
    expect(isInMemoryLibsqlUrl("file:%3Amemory%3A")).toBe(true);
    expect(isInMemoryLibsqlUrl("file:%3amemory%3a?cache=shared")).toBe(true);
    // libsql matches the decoded path against ":memory:" exactly, so these name files.
    expect(isInMemoryLibsqlUrl("file::MEMORY:")).toBe(false);
    expect(isInMemoryLibsqlUrl("file:%3AMEMORY%3A")).toBe(false);
    expect(extractLocalFilePath("file:%3AMEMORY%3A")).toBe(path.resolve(":MEMORY:"));
    expect(isInMemoryLibsqlUrl("file:%E0%A4%A")).toBe(false);
    expect(isInMemoryLibsqlUrl("file:///tmp/test.db")).toBe(false);
    expect(isInMemoryLibsqlUrl("file:///tmp/a.db#?mode=memory")).toBe(false);
    expect(isInMemoryLibsqlUrl("file:./a.db#?mode=memory")).toBe(false);
    expect(isInMemoryLibsqlUrl("file:///tmp/a.db?foo=1#&mode=memory")).toBe(false);
    expect(isInMemoryLibsqlUrl("file:")).toBe(false);
    expect(isInMemoryLibsqlUrl("file:?tls=0")).toBe(false);
    expect(isInMemoryLibsqlUrl("https://example.com")).toBe(false);
    expect(isInMemoryLibsqlUrl("libsql://example.turso.io")).toBe(false);

    expect(extractLocalFilePath(":memory:")).toBeUndefined();
    expect(extractLocalFilePath("file::memory:")).toBeUndefined();
    expect(extractLocalFilePath("file::memory:?cache=shared")).toBeUndefined();
    expect(extractLocalFilePath("file:memdb1?mode=memory")).toBeUndefined();
    expect(extractLocalFilePath("file:%3Amemory%3A")).toBeUndefined();
    expect(extractLocalFilePath("file:")).toBeUndefined();
    expect(extractLocalFilePath("file:?tls=0")).toBeUndefined();
    expect(extractLocalFilePath("file:?cache=shared")).toBeUndefined();
    expect(extractLocalFilePath("file:#frag")).toBeUndefined();
    expect(extractLocalFilePath("https://example.com")).toBeUndefined();

    expect(extractLocalFilePath("file:///tmp/ember.db")).toBe("/tmp/ember.db");
    expect(extractLocalFilePath("file:///tmp/a.db#?mode=memory")).toBe("/tmp/a.db");
    expect(extractLocalFilePath("file:./a.db#?mode=memory")).toBe(path.resolve("./a.db"));
    expect(extractLocalFilePath("file://localhost/tmp/ember.db")).toBe("/tmp/ember.db");
    expect(extractLocalFilePath("file:/tmp/ember.db")).toBe("/tmp/ember.db");
    expect(extractLocalFilePath("file:///tmp/my%20folder/ember%20db.sqlite?tls=0")).toBe(
      "/tmp/my folder/ember db.sqlite",
    );
    expect(extractLocalFilePath("file:./sub%20dir/local.db?foo=1")).toBe(
      path.resolve("./sub dir/local.db"),
    );
  });

  it("opens anonymous file: URLs as local DBs without resolving filePath to process.cwd()", async () => {
    const db = trackClosable(await LibsqlDb.open("file:"));
    expect(db.filePath).toBeUndefined();
    expect(
      (await db.all<{ foreign_keys: number }>("PRAGMA foreign_keys"))[0]?.foreign_keys,
    ).toBe(1);
    expect((await db.all<{ timeout: number }>("PRAGMA busy_timeout"))[0]?.timeout).toBe(5000);

    const handle = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        searchUrl: "file:",
      }),
    );
    expect(handle.searchFilePath).toBeUndefined();
    expect("searchFilePath" in handle).toBe(false);
  });

  it("throws @libsql/client error on invalid URLs and cleans up opened handles on partial failure", async () => {
    await expect(LibsqlDb.open("")).rejects.toThrow();
    await expect(LibsqlDb.open("file://badhost/tmp/a.db")).rejects.toThrow();
    await expect(
      createLibsqlDbDriver({
        url: ":memory:",
        searchUrl: "file://badhost/tmp/search.db",
      }),
    ).rejects.toThrow();
  });
});

describe("applyMigrationsToDb & applyD1Migrations", () => {
  it("applies migrations idempotently, supports scope/custom tableName, and rolls back atomically on failure", async () => {
    const db = trackClosable(await LibsqlDb.open(":memory:"));

    const sqlMigrations: SqlMigration[] = [
      { name: "001_room.sql", scope: "room", sql: "CREATE TABLE r (id INT PRIMARY KEY);" },
      { name: "002_ws.sql", scope: "workspace", sql: "CREATE TABLE w (id INT PRIMARY KEY);" },
    ];

    const first = await applyMigrationsToDb(db, sqlMigrations, {
      tableName: 'my"weird; -- table',
      scope: "room",
    });
    expect(first).toEqual(["001_room.sql"]);

    // Second run is a no-op
    expect(
      await applyMigrationsToDb(db, sqlMigrations, {
        tableName: 'my"weird; -- table',
        scope: "room",
      }),
    ).toEqual([]);

    const tables = await db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    expect(tables.map((t) => t.name)).toEqual(['my"weird; -- table', "r"]);

    // String tableName overload works too
    const d1Migs: D1Migration[] = [
      {
        name: "003_comments_only.sql",
        queries: ["-- comment only", "   ", "CREATE TABLE c (id INT PRIMARY KEY)"],
      },
    ];
    expect(await applyMigrationsToDb(db, d1Migs, "custom_migrations")).toEqual([
      "003_comments_only.sql",
    ]);

    // Atomic rollback when statement #2 fails
    const failing: D1Migration[] = [
      {
        name: "004_broken.sql",
        queries: [
          "CREATE TABLE should_not_exist (id INT PRIMARY KEY)",
          "INSERT INTO nonexistent_table VALUES (1)",
          "CREATE TABLE also_absent (id INT PRIMARY KEY)",
        ],
      },
    ];
    await expect(applyMigrationsToDb(db, failing, "custom_migrations")).rejects.toThrow();

    const afterFailTables = await db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('should_not_exist', 'also_absent')",
    );
    expect(afterFailTables).toEqual([]);
    const recorded = await db.all<{ name: string }>(
      "SELECT name FROM custom_migrations ORDER BY id",
    );
    expect(recorded.map((r) => r.name)).toEqual(["003_comments_only.sql"]);
  });

  it("validates applyD1Migrations inputs structurally and rejects invalid table names", async () => {
    const db = trackClosable(await LibsqlDb.open(":memory:"));
    const d1 = createD1Shim(db);

    await expect(
      applyD1Migrations(null as unknown as typeof d1, []),
    ).rejects.toThrow(TypeError);
    await expect(
      applyD1Migrations(d1, "not-an-array" as unknown as D1Migration[]),
    ).rejects.toThrow(TypeError);
    await expect(applyD1Migrations(d1, [], "")).rejects.toThrow(TypeError);
    await expect(applyD1Migrations(d1, [], "bad\0table")).rejects.toThrow(TypeError);

    // Structural D1Database object (not class-name checked) works cleanly
    const structuralD1 = {
      prepare: d1.prepare.bind(d1),
      batch: d1.batch.bind(d1),
      exec: d1.exec.bind(d1),
    };
    await applyD1Migrations(structuralD1, [
      { name: "001_init.sql", queries: ["-- ignore", "CREATE TABLE items (id INT PRIMARY KEY)"] },
    ]);
    await applyD1Migrations(structuralD1, [
      { name: "001_init.sql", queries: ["CREATE TABLE items (id INT PRIMARY KEY)"] },
    ]);

    const cols = await db.all<{ name: string }>("PRAGMA table_info(d1_migrations)");
    expect(cols.map((c) => c.name)).toEqual(["id", "name", "applied_at"]);
    const applied = await db.all<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id");
    expect(applied).toEqual([{ name: "001_init.sql" }]);
  });
});

describe("createLibsqlDbDriver & real Ember migrations", () => {
  for (const mode of ["memory", "file"] as const) {
    it(`applies all main + search migrations with strict isolation (${mode})`, async () => {
      let url = ":memory:";
      let searchUrl: string | undefined;
      let expectedSearchPath: string | undefined;

      if (mode === "file") {
        const dir = makeTempDir("real-migs");
        const mainPath = path.join(dir, "main db.sqlite");
        const searchPath = path.join(dir, "search db.sqlite");
        url = pathToFileURL(mainPath).href;
        searchUrl = pathToFileURL(searchPath).href;
        expectedSearchPath = searchPath;
      }

      const handle = trackClosable(
        await createLibsqlDbDriver({
          url,
          ...(searchUrl !== undefined ? { searchUrl } : {}),
          migrations: realMainMigrations,
          searchMigrations: realSearchMigrations,
        }),
      );

      expect(handle.mainDb).toBeInstanceOf(LibsqlDb);
      expect(handle.searchDb).toBeInstanceOf(LibsqlDb);
      expect(handle.searchDb).not.toBe(handle.mainDb);
      expect(handle.driver.open("room")).toBe(handle.mainDb);
      expect(handle.driver.open("workspace")).toBe(handle.mainDb);
      expect(handle.driver.shared()).toBe(handle.mainDb);
      expect(handle.driver.open("search")).toBe(handle.searchDb);
      expect(handle.searchFilePath).toBe(expectedSearchPath);
      if (mode === "memory") {
        expect("searchFilePath" in handle).toBe(false);
      }

      // Main DB: exact migrated table set derived from disk migrations + exact d1_migrations rows
      expect(expectedMainTables.length).toBeGreaterThanOrEqual(51);
      for (const coreTable of CORE_MAIN_TABLES) {
        expect(expectedMainTables).toContain(coreTable);
      }
      const mainTables = await handle.mainDb.all<{ name: string }>(MIGRATED_TABLES_QUERY);
      expect(mainTables.map((t) => t.name)).toEqual(expectedMainTables);
      const mainMigs = await handle.mainDb.all<{ name: string }>(
        "SELECT name FROM d1_migrations ORDER BY id",
      );
      expect(mainMigs.map((m) => m.name)).toEqual(realMainMigrations.map((m) => m.name));

      // Search DB: exact migrated search table set + exact d1_migrations rows
      expect(expectedSearchTables.length).toBeGreaterThanOrEqual(13);
      for (const coreTable of CORE_SEARCH_TABLES) {
        expect(expectedSearchTables).toContain(coreTable);
      }
      const searchTables = await handle.searchDb.all<{ name: string }>(MIGRATED_TABLES_QUERY);
      expect(searchTables.map((t) => t.name)).toEqual(expectedSearchTables);
      const searchMigs = await handle.searchDb.all<{ name: string }>(
        "SELECT name FROM d1_migrations ORDER BY id",
      );
      expect(searchMigs.map((m) => m.name)).toEqual(realSearchMigrations.map((m) => m.name));

      // PRAGMAs
      const fk = await handle.mainDb.all<{ foreign_keys: number }>("PRAGMA foreign_keys");
      expect(fk[0]?.foreign_keys).toBe(1);
      const timeout = await handle.mainDb.all<{ timeout: number }>("PRAGMA busy_timeout");
      expect(timeout[0]?.timeout).toBe(5000);
      const journal = await handle.mainDb.all<{ journal_mode: string }>("PRAGMA journal_mode");
      expect(journal[0]?.journal_mode.toLowerCase()).toBe(mode === "file" ? "wal" : "memory");
    }, mode === "file" ? 15_000 : 10_000);
  }

  it("supports autoMigrate: false and manual idempotent applyMigrations()", async () => {
    const handle = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        migrations: realMainMigrations.slice(0, 2),
        searchMigrations: realSearchMigrations.slice(0, 1),
        autoMigrate: false,
      }),
    );

    expect(await handle.mainDb.all(MIGRATED_TABLES_QUERY)).toEqual([]);
    expect(await handle.searchDb.all(MIGRATED_TABLES_QUERY)).toEqual([]);

    await handle.applyMigrations();
    await handle.applyMigrations();

    const mainMigs = await handle.mainDb.all<{ name: string }>(
      "SELECT name FROM d1_migrations ORDER BY id",
    );
    expect(mainMigs.map((m) => m.name)).toEqual([
      "0001_messages.sql",
      "0002_client_message_ids.sql",
    ]);
    const searchMigs = await handle.searchDb.all<{ name: string }>(
      "SELECT name FROM d1_migrations ORDER BY id",
    );
    expect(searchMigs.map((m) => m.name)).toEqual(["0001_search_index.sql"]);
  });

  it("runs 0012_rich_text.sql entity-escaping migration accurately without splitting on entity semicolons", async () => {
    const handle = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        migrations: realMainMigrations.slice(0, 1),
      }),
    );

    await handle.mainDb.run(
      "INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      "m1",
      "r1",
      "cm1",
      "u1",
      "Ada",
      "Fish & chips <3 >_< &amp;\r\nLine\u00a02",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    );

    const mig12 = realMainMigrations.find((m) => m.name === "0012_rich_text.sql")!;
    await applyD1Migrations(handle.d1, [mig12]);

    const rows = await handle.mainDb.all<{ body: string; plain_text: string }>(
      "SELECT body, plain_text FROM messages WHERE id = 'm1'",
    );
    expect(rows).toEqual([
      {
        body: "<p>Fish &amp; chips &lt;3 &gt;_&lt; &amp;amp;<br>Line&nbsp;2</p>",
        plain_text: "Fish & chips <3 >_< &amp;\nLine\u00a02",
      },
    ]);
  });

  it("snapshots caller migrations and searchMigrations arrays against external mutation", async () => {
    const mainMigs: D1Migration[] = [
      { name: "001_snap.sql", queries: ["CREATE TABLE snap_main (id INT PRIMARY KEY)"] },
    ];
    const searchMigs: D1Migration[] = [
      { name: "001_snap_search.sql", queries: ["CREATE TABLE snap_search (id INT PRIMARY KEY)"] },
    ];

    const handle = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        migrations: mainMigs,
        searchMigrations: searchMigs,
      }),
    );

    // Mutate caller's arrays and inner queries arrays after driver creation
    mainMigs[0]!.queries.length = 0;
    mainMigs.length = 0;
    searchMigs[0]!.queries.length = 0;
    searchMigs.length = 0;

    await handle.reset();

    expect(
      (await handle.mainDb.all<{ name: string }>(MIGRATED_TABLES_QUERY)).map((r) => r.name),
    ).toEqual(["snap_main"]);
    expect(
      (await handle.searchDb.all<{ name: string }>(MIGRATED_TABLES_QUERY)).map((r) => r.name),
    ).toEqual(["snap_search"]);
  });
});

describe("PRAGMA foreign_keys, concurrency & all 4 Ember ON DELETE CASCADE tables", () => {
  it("enforces PRAGMA foreign_keys across concurrent file: queries and all 4 real CASCADE tables (including after reset)", async () => {
    const dir = makeTempDir("fk-cascade");
    const mainUrl = pathToFileURL(path.join(dir, "main.db")).href;
    const handle = trackClosable(
      await createLibsqlDbDriver({
        url: mainUrl,
        migrations: realMainMigrations,
      }),
    );

    // Concurrency check: 12 concurrent queries on file: DB must all observe foreign_keys = 1.
    const fkChecks = await Promise.all(
      Array.from({ length: 12 }, () =>
        handle.mainDb.all<{ foreign_keys: number }>("PRAGMA foreign_keys"),
      ),
    );
    expect(fkChecks.map((rows) => rows[0]?.foreign_keys)).toEqual(Array(12).fill(1));

    const verifyCascades = async (db: LibsqlDbDriverHandle["mainDb"]): Promise<void> => {
      const ts = "2026-01-01T00:00:00.000Z";

      // Negative FK enforcement
      await expect(
        db.run(
          "INSERT INTO boosts (id, room_id, message_id, booster_id, booster_name, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          "b-orphan",
          "r1",
          "missing-msg",
          "u1",
          "Ada",
          "🔥",
          ts,
        ),
      ).rejects.toThrow(/FOREIGN KEY constraint failed/i);

      await expect(
        db.run(
          "INSERT INTO session_addresses (session_id, ip_address) VALUES (?, ?)",
          "missing-session",
          "203.0.113.1",
        ),
      ).rejects.toThrow(/FOREIGN KEY constraint failed/i);

      // Seed parents
      await db.run(
        "INSERT INTO users (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
        "u1",
        "Ada",
        ts,
        ts,
      );
      await db.run(
        "INSERT INTO sessions (id, user_id, token_digest, last_active_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        "s1",
        "u1",
        "digest-1",
        ts,
        ts,
        ts,
      );
      await db.run(
        "INSERT INTO rooms (id, kind, name, creator_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        "r1",
        "open",
        "General",
        "u1",
        ts,
        ts,
      );
      await db.run(
        "INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        "m1",
        "r1",
        "cm1",
        "u1",
        "Ada",
        "<p>hello</p>",
        ts,
        ts,
      );

      // Seed all 4 CASCADE child tables
      await db.run(
        "INSERT INTO boosts (id, room_id, message_id, booster_id, booster_name, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        "b1",
        "r1",
        "m1",
        "u1",
        "Ada",
        "👍",
        ts,
      );
      await db.run(
        "INSERT INTO memberships (room_id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?)",
        "r1",
        "u1",
        ts,
        ts,
      );
      await db.run(
        "INSERT INTO past_huddles (message_id, room_id, started_at, ended_at, user_ids) VALUES (?, ?, ?, ?, ?)",
        "hm1",
        "r1",
        ts,
        ts,
        '["u1"]',
      );
      await db.run(
        "INSERT INTO session_addresses (session_id, ip_address) VALUES (?, ?)",
        "s1",
        "203.0.113.7",
      );

      // 1. messages -> boosts
      await db.run("DELETE FROM messages WHERE id = ?", "m1");
      expect(await db.all<{ c: number }>("SELECT COUNT(*) AS c FROM boosts")).toEqual([{ c: 0 }]);

      // 2 & 3. rooms -> memberships & past_huddles
      await db.run("DELETE FROM rooms WHERE id = ?", "r1");
      expect(await db.all<{ c: number }>("SELECT COUNT(*) AS c FROM memberships")).toEqual([
        { c: 0 },
      ]);
      expect(await db.all<{ c: number }>("SELECT COUNT(*) AS c FROM past_huddles")).toEqual([
        { c: 0 },
      ]);

      // 4. sessions -> session_addresses
      await db.run("DELETE FROM sessions WHERE id = ?", "s1");
      expect(await db.all<{ c: number }>("SELECT COUNT(*) AS c FROM session_addresses")).toEqual([
        { c: 0 },
      ]);
    };

    await verifyCascades(handle.mainDb);

    // Reset must preserve PRAGMA foreign_keys = ON and re-apply all migrations cleanly
    await handle.reset();
    await verifyCascades(handle.mainDb);
  }, 15_000);
});

describe("Row mapping, SQLite features, EXPLAIN QUERY PLAN reset hazard & atomic batch", () => {
  it("returns plain last-column-wins objects without leaked libSQL Row properties", async () => {
    const db = trackClosable(await LibsqlDb.open(":memory:"));

    const dup = await db.all<Record<string, unknown>>("SELECT 1 AS a, 2 AS a, 'ok' AS b");
    expect(dup).toEqual([{ a: 2, b: "ok" }]);
    const row = dup[0]!;
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(Array.isArray(row)).toBe(false);
    expect(Object.getOwnPropertyNames(row)).toEqual(["a", "b"]);

    // Special column aliases: "length", "0", "__proto__"
    const special = await db.all<Record<string, unknown>>(
      'SELECT 42 AS length, 99 AS "0", 7 AS "__proto__"',
    );
    const sRow = special[0]!;
    expect(Object.getPrototypeOf(sRow)).toBe(Object.prototype);
    expect(sRow["length"]).toBe(42);
    expect(sRow["0"]).toBe(99);
    expect(Object.getOwnPropertyDescriptor(sRow, "__proto__")?.value).toBe(7);

    // Number.MAX_SAFE_INTEGER / MIN_SAFE_INTEGER with intMode: "number"
    const ints = await db.all<{ max: number; min: number }>(
      "SELECT ?1 AS max, ?2 AS min",
      Number.MAX_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER,
    );
    expect(typeof ints[0]?.max).toBe("number");
    expect(ints[0]?.max).toBe(Number.MAX_SAFE_INTEGER);
    expect(ints[0]?.min).toBe(Number.MIN_SAFE_INTEGER);

    // Reused ?1 param, json_each, RETURNING
    await db.run("CREATE TABLE kv (id INTEGER PRIMARY KEY, val TEXT)");
    const inserted = await db.all<{ id: number; val: string }>(
      "INSERT INTO kv (val) VALUES (?1 || '-' || ?1) RETURNING id, val",
      "hi",
    );
    expect(inserted).toEqual([{ id: 1, val: "hi-hi" }]);
    const expanded = await db.all<{ value: string }>(
      "SELECT value FROM json_each(?1) ORDER BY value",
      '["b","a"]',
    );
    expect(expanded).toEqual([{ value: "a" }, { value: "b" }]);
  });

  it("handles batch([]), multi-statement results, and atomic rollback preserving UNIQUE error text", async () => {
    const handle = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        migrations: realMainMigrations.slice(0, 1),
      }),
    );

    expect(await handle.mainDb.batch([])).toEqual([]);

    const ts = "2026-01-01T00:00:00.000Z";
    const ok = await handle.mainDb.batch([
      {
        query:
          "INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: ["m1", "r1", "cm1", "u1", "Ada", "first", ts, ts],
      },
      { query: "SELECT body FROM messages WHERE id = ?", params: ["m1"] },
    ]);
    expect(ok).toEqual([[], [{ body: "first" }]]);

    let failure: unknown;
    try {
      await handle.mainDb.batch([
        {
          query:
            "INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          params: ["m2", "r1", "cm2", "u1", "Ada", "should rollback", ts, ts],
        },
        {
          query:
            "INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          params: ["m1", "r1", "cm3", "u1", "Ada", "duplicate pk", ts, ts],
        },
      ]);
    } catch (error) {
      failure = error;
    }
    expect(String(failure)).toMatch(/UNIQUE constraint failed: messages\.id/);

    const remaining = await handle.mainDb.all<{ id: string }>(
      "SELECT id FROM messages ORDER BY id",
    );
    expect(remaining).toEqual([{ id: "m1" }]);
  });

  for (const mode of ["memory", "file"] as const) {
    it(
      `recovers cleanly on reset() immediately after EXPLAIN QUERY PLAN (${mode})`,
      async () => {
        const dir = mode === "file" ? makeTempDir("eqp-reset") : undefined;
        const url = dir !== undefined ? pathToFileURL(path.join(dir, "main.db")).href : ":memory:";
        const searchUrl =
          dir !== undefined ? pathToFileURL(path.join(dir, "search.db")).href : ":memory:";

        const handle = trackClosable(
          await createLibsqlDbDriver({
            url,
            searchUrl,
            migrations: realMainMigrations,
            searchMigrations: realSearchMigrations,
          }),
        );

        // Add a view and trigger on top of migrated schema to exercise all drop branches.
        await handle.mainDb.run("CREATE VIEW v_users AS SELECT id FROM users");
        await handle.mainDb.run(
          "CREATE TRIGGER tr_users AFTER INSERT ON users BEGIN SELECT 1; END",
        );

        // Run EXPLAIN QUERY PLAN (triggers libsql native lock hazard without reconnect())
        const plan = await handle.mainDb.all<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT id FROM push_subscriptions WHERE user_id = ?",
          "u1",
        );
        expect(plan.length).toBeGreaterThan(0);
        expect(typeof plan[0]?.detail).toBe("string");

        const searchPlan = await handle.searchDb.all<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT id FROM search_messages INDEXED BY index_search_messages_on_room_id_and_id WHERE room_id = ? ORDER BY id DESC",
          "r1",
        );
        expect(searchPlan[0]?.detail).toContain("index_search_messages_on_room_id_and_id");

        // Immediately reset while preserving object identity
        const origMain = handle.mainDb;
        const origSearch = handle.searchDb;
        const origD1 = handle.d1;
        await handle.reset();

        expect(handle.mainDb).toBe(origMain);
        expect(handle.searchDb).toBe(origSearch);
        expect(handle.d1).toBe(origD1);

        // Extra view/trigger gone, migrations re-applied, PRAGMAs intact
        const views = await handle.mainDb.all(
          "SELECT name FROM sqlite_master WHERE type IN ('view', 'trigger')",
        );
        expect(views).toEqual([]);
        expect(
          (await handle.mainDb.all<{ name: string }>(MIGRATED_TABLES_QUERY)).map((r) => r.name),
        ).toEqual(expectedMainTables);
        expect(
          (await handle.searchDb.all<{ name: string }>(MIGRATED_TABLES_QUERY)).map((r) => r.name),
        ).toEqual(expectedSearchTables);
        expect(
          (await handle.mainDb.all<{ foreign_keys: number }>("PRAGMA foreign_keys"))[0]
            ?.foreign_keys,
        ).toBe(1);
      },
      mode === "file" ? 15_000 : 10_000,
    );
  }

  it("allows immediate DROP TABLE after EXPLAIN without reset() on file: DBs while preserving :memory: state", async () => {
    const dir = makeTempDir("explain-drop");
    const fileHandle = trackClosable(
      await createLibsqlDbDriver({
        url: pathToFileURL(path.join(dir, "main.db")).href,
      }),
    );

    await fileHandle.mainDb.run("CREATE TABLE t1 (id INT)");
    await fileHandle.mainDb.run("CREATE TABLE t2 (id INT)");
    await fileHandle.mainDb.run("CREATE TABLE t3 (id INT)");
    await fileHandle.mainDb.run("CREATE TABLE t4 (id INT)");

    // EXPLAIN QUERY PLAN with leading comments + BOM via all(), plain EXPLAIN via run(),
    // batch(), and D1 shim — each followed immediately by DROP TABLE without reset()!
    const plan = await fileHandle.mainDb.all<{ detail: string }>(
      "\uFEFF-- leading comment\n/* block */ EXPLAIN QUERY PLAN SELECT * FROM t1",
    );
    expect(plan.length).toBeGreaterThan(0);
    await fileHandle.mainDb.run("DROP TABLE t1");

    await fileHandle.mainDb.run("EXPLAIN SELECT * FROM t2");
    await fileHandle.mainDb.run("DROP TABLE t2");

    await fileHandle.mainDb.batch([{ query: "EXPLAIN QUERY PLAN SELECT * FROM t3", params: [] }]);
    await fileHandle.mainDb.run("DROP TABLE t3");

    await fileHandle.d1.prepare("EXPLAIN QUERY PLAN SELECT * FROM t4").all();
    await fileHandle.d1.batch([fileHandle.d1.prepare("EXPLAIN SELECT * FROM t4")]);
    await fileHandle.d1.exec("EXPLAIN QUERY PLAN SELECT * FROM t4;");
    await fileHandle.mainDb.run("DROP TABLE t4");

    // Leading semicolons before EXPLAIN must also trigger recovery cleanly (no SQLITE_LOCKED)
    await fileHandle.mainDb.run("CREATE TABLE t5 (id INT)");
    await fileHandle.mainDb.run("CREATE TABLE t6 (id INT)");
    const semiPlan = await fileHandle.mainDb.all<{ detail: string }>(
      "; EXPLAIN QUERY PLAN SELECT * FROM t5",
    );
    expect(semiPlan.length).toBeGreaterThan(0);
    await fileHandle.mainDb.run("DROP TABLE t5");

    await fileHandle.mainDb.all(";; -- comment\n; EXPLAIN SELECT * FROM t6");
    await fileHandle.mainDb.run("DROP TABLE t6");

    // Failed EXPLAIN must surface its original SQLite error without masking
    await expect(
      fileHandle.mainDb.all("EXPLAIN QUERY PLAN SELECT * FROM nonexistent_explain_tbl"),
    ).rejects.toThrow(/no such table/i);

    // PRAGMAs stay active after EXPLAIN recovery
    expect(
      (await fileHandle.mainDb.all<{ foreign_keys: number }>("PRAGMA foreign_keys"))[0]
        ?.foreign_keys,
    ).toBe(1);
    expect(
      (await fileHandle.mainDb.all<{ journal_mode: string }>("PRAGMA journal_mode"))[0]
        ?.journal_mode.toLowerCase(),
    ).toBe("wal");

    // :memory: DBs must NEVER reconnect after EXPLAIN (that would wipe in-memory tables!)
    const memDb = trackClosable(await LibsqlDb.open(":memory:"));
    await memDb.run("CREATE TABLE keep_me (id INT)");
    await memDb.run("INSERT INTO keep_me VALUES (42)");
    await memDb.all("EXPLAIN QUERY PLAN SELECT * FROM keep_me");
    expect(await memDb.all<{ id: number }>("SELECT id FROM keep_me")).toEqual([{ id: 42 }]);
  });

  it("serializes concurrent EXPLAIN QUERY PLAN, mixed writes/FK checks, and WAL bridge on file: DBs without CLIENT_CLOSED", async () => {
    const dir = makeTempDir("concurrent-explain");
    const mainPath = path.join(dir, "main.db");
    const mainUrl = pathToFileURL(mainPath).href;
    const handle = trackClosable(await createLibsqlDbDriver({ url: mainUrl }));

    await handle.mainDb.run("CREATE TABLE parents (id INTEGER PRIMARY KEY, label TEXT)");
    await handle.mainDb.run(
      "CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE)",
    );
    await handle.mainDb.run("INSERT INTO parents (id, label) VALUES (1, 'seed')");

    // 1. 11 concurrent Promise.all EXPLAIN QUERY PLAN via BOTH mainDb.all and handle.d1 (mirrors reports.test.ts:670-687)
    const dbPlans = await Promise.all(
      Array.from({ length: 11 }, (_, i) =>
        handle.mainDb.all<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT * FROM parents WHERE id = ?",
          i + 1,
        ),
      ),
    );
    expect(dbPlans).toHaveLength(11);
    for (const plan of dbPlans) {
      expect(plan.length).toBeGreaterThan(0);
    }

    const d1Plans = await Promise.all(
      Array.from({ length: 11 }, (_, i) =>
        handle.d1
          .prepare("EXPLAIN QUERY PLAN SELECT * FROM children WHERE parent_id = ?")
          .bind(i + 1)
          .all<{ detail: string }>(),
      ),
    );
    expect(d1Plans).toHaveLength(11);
    for (const res of d1Plans) {
      expect(res.success).toBe(true);
      expect(res.results.length).toBeGreaterThan(0);
    }

    // 2. Mixed concurrent EXPLAIN + SELECT + valid INSERT + orphan FK INSERT + batch + leading-semicolon EXPLAIN
    const mixed = await Promise.allSettled([
      handle.mainDb.all("EXPLAIN QUERY PLAN SELECT * FROM parents"),
      handle.mainDb.all<{ id: number }>("SELECT id FROM parents ORDER BY id"),
      handle.mainDb.run("INSERT INTO parents (id, label) VALUES (?, ?)", 2, "concurrent-insert"),
      handle.mainDb.run("INSERT INTO children (id, parent_id) VALUES (?, ?)", 100, 999),
      handle.mainDb.batch([
        { query: "INSERT INTO parents (id, label) VALUES (?, ?)", params: [3, "from-batch"] },
        { query: "INSERT INTO children (id, parent_id) VALUES (?, ?)", params: [10, 1] },
      ]),
      handle.mainDb.all("; EXPLAIN QUERY PLAN SELECT * FROM children"),
      handle.mainDb.all<{ foreign_keys: number }>("PRAGMA foreign_keys"),
    ]);

    expect(mixed[0]?.status).toBe("fulfilled");
    expect(mixed[1]?.status).toBe("fulfilled");
    expect(mixed[2]?.status).toBe("fulfilled");
    expect(mixed[3]?.status).toBe("rejected");
    if (mixed[3]?.status === "rejected") {
      expect(String(mixed[3].reason)).toMatch(/FOREIGN KEY constraint failed/i);
      expect(String(mixed[3].reason)).not.toMatch(/CLIENT_CLOSED/);
    }
    expect(mixed[4]?.status).toBe("fulfilled");
    expect(mixed[5]?.status).toBe("fulfilled");
    expect(mixed[6]?.status).toBe("fulfilled");
    if (mixed[6]?.status === "fulfilled") {
      expect((mixed[6].value as Array<{ foreign_keys: number }>)[0]?.foreign_keys).toBe(1);
    }

    expect(
      await handle.mainDb.all<{ id: number; label: string }>(
        "SELECT id, label FROM parents ORDER BY id",
      ),
    ).toEqual([
      { id: 1, label: "seed" },
      { id: 2, label: "concurrent-insert" },
      { id: 3, label: "from-batch" },
    ]);
    expect(await handle.mainDb.all<{ id: number }>("SELECT id FROM children")).toEqual([{ id: 10 }]);

    // 3. Live DatabaseSync WAL interop remains completely unpoisoned after concurrent EXPLAINs
    const syncSql = createSyncSqlStorage({ filename: mainPath, wal: true });
    try {
      syncSql.exec("INSERT INTO parents (id, label) VALUES (4, 'from-sync')");
      await handle.mainDb.run("INSERT INTO parents (id, label) VALUES (5, 'after-sync')");
      expect(
        await handle.mainDb.all<{ id: number }>("SELECT id FROM parents ORDER BY id"),
      ).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
    } finally {
      syncSql.close?.();
    }
  });

  it("handles concurrent close() while operations are queued behind EXPLAIN cleanly without reopening", async () => {
    const dir = makeTempDir("close-race");

    // Queued waiters behind an EXPLAIN must fail cleanly with /closed/i when close() runs
    const db = await LibsqlDb.open(pathToFileURL(path.join(dir, "queued-close.db")).href);
    await db.run("CREATE TABLE t (id INT)");

    const explainPromise = db.all("EXPLAIN QUERY PLAN SELECT * FROM t");
    const queued1 = db.all("SELECT 1");
    const queued2 = db.run("INSERT INTO t VALUES (1)");
    const queued3 = db.batch([{ query: "INSERT INTO t VALUES (2)", params: [] }]);

    // Yield one microtask so EXPLAIN is dequeued, then close while queued1..3 are waiting.
    await Promise.resolve();
    await db.close();

    const settled = await Promise.allSettled([explainPromise, queued1, queued2, queued3]);
    expect(db.closed).toBe(true);
    for (const waiter of settled.slice(1)) {
      expect(waiter.status).toBe("rejected");
      if (waiter.status === "rejected") {
        expect(String(waiter.reason)).toMatch(/closed/i);
      }
    }
    if (settled[0]?.status === "rejected") {
      expect(String(settled[0].reason)).toMatch(/closed/i);
    }

    // Closing synchronously before the queued EXPLAIN dequeues rejects with "LibsqlDb is closed."
    const syncCloseDb = await LibsqlDb.open(pathToFileURL(path.join(dir, "sync-close.db")).href);
    await syncCloseDb.run("CREATE TABLE t (id INT)");
    const syncExplain = syncCloseDb.all("EXPLAIN QUERY PLAN SELECT * FROM t");
    await syncCloseDb.close();
    await expect(syncExplain).rejects.toThrow(/LibsqlDb is closed/i);

    // Repeated microtask hop timing sweep: closing during #recoverAfterExplain (reconnect +
    // #applyConnectionPragmas) must never leave the handle reopened or reject an already-completed
    // EXPLAIN with CLIENT_CLOSED.
    for (let hops = 1; hops <= 8; hops++) {
      const hopDb = await LibsqlDb.open(pathToFileURL(path.join(dir, `hop-${hops}.db`)).href);
      await hopDb.run("CREATE TABLE t (id INT)");

      const p = hopDb.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT * FROM t");
      let chain: Promise<void> = Promise.resolve();
      for (let h = 0; h < hops; h++) {
        chain = chain.then(() => undefined);
      }
      await chain;
      await hopDb.close();

      const rows = await p;
      expect(rows.length).toBeGreaterThan(0);
      expect(hopDb.closed).toBe(true);
      await expect(hopDb.all("SELECT 1")).rejects.toThrow(/LibsqlDb is closed/i);
    }
  });

  it("serializes concurrent reset() with overlapping queries without CLIENT_CLOSED or foreign_keys = 0 leakage", async () => {
    const dir = makeTempDir("concurrent-reset");
    const db = trackClosable(
      await LibsqlDb.open(pathToFileURL(path.join(dir, "reset-race.db")).href),
    );
    await db.run("CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)");
    await db.run("INSERT INTO items (v) VALUES ('one')");

    const results = await Promise.all([
      db.all<{ foreign_keys: number }>("PRAGMA foreign_keys"),
      db.reset(),
      db.all<{ foreign_keys: number }>("PRAGMA foreign_keys"),
      db.all<{ foreign_keys: number }>("PRAGMA foreign_keys"),
      db.all<{ name: string }>("SELECT name FROM sqlite_master"),
    ]);

    expect(results[0][0]?.foreign_keys).toBe(1);
    expect(results[2][0]?.foreign_keys).toBe(1);
    expect(results[3][0]?.foreign_keys).toBe(1);
    expect(results[4]).toEqual([]);
  });

  for (const mode of ["memory", "file"] as const) {
    it(`resets sticky connection PRAGMAs consistently on reset() (${mode}) without forcing file: reconnect`, async () => {
      const dir = mode === "file" ? makeTempDir("reset-pragmas") : undefined;
      const dbPath = dir !== undefined ? path.join(dir, "pragmas.db") : undefined;
      const dbUrl = dbPath !== undefined ? pathToFileURL(dbPath).href : ":memory:";

      const db = trackClosable(await LibsqlDb.open(dbUrl));
      await db.run("CREATE TABLE t (x INTEGER CHECK (x > 0))");
      await db.run("INSERT INTO t VALUES (1)");

      await db.run("PRAGMA query_only = ON");
      await db.run("PRAGMA busy_timeout = 0");
      await db.run("PRAGMA recursive_triggers = ON");
      await db.run("PRAGMA ignore_check_constraints = ON");
      await db.run("PRAGMA defer_foreign_keys = ON");
      await db.run("PRAGMA case_sensitive_like = ON");
      await db.run("PRAGMA locking_mode = EXCLUSIVE");

      // Must NOT throw SQLITE_READONLY and must restore all connection-scoped PRAGMAs
      await db.reset();

      expect((await db.all<{ query_only: number }>("PRAGMA query_only"))[0]?.query_only).toBe(0);
      expect((await db.all<{ timeout: number }>("PRAGMA busy_timeout"))[0]?.timeout).toBe(5000);
      expect(
        (await db.all<{ recursive_triggers: number }>("PRAGMA recursive_triggers"))[0]
          ?.recursive_triggers,
      ).toBe(0);
      expect(
        (await db.all<{ defer_foreign_keys: number }>("PRAGMA defer_foreign_keys"))[0]
          ?.defer_foreign_keys,
      ).toBe(0);
      expect(
        (await db.all<{ locking_mode: string }>("PRAGMA locking_mode"))[0]?.locking_mode.toLowerCase(),
      ).toBe("normal");
      expect((await db.all<{ foreign_keys: number }>("PRAGMA foreign_keys"))[0]?.foreign_keys).toBe(
        1,
      );
      expect((await db.all<{ m: number }>("SELECT 'a' LIKE 'A' AS m"))[0]?.m).toBe(1);
      if (mode === "file") {
        expect(
          (await db.all<{ journal_mode: string }>("PRAGMA journal_mode"))[0]?.journal_mode.toLowerCase(),
        ).toBe("wal");
      }

      // CHECK constraints must be re-enforced (ignore_check_constraints = OFF)
      await db.run("CREATE TABLE chk (x INTEGER CHECK (x > 0))");
      await expect(db.run("INSERT INTO chk VALUES (-1)")).rejects.toThrow(/CHECK constraint failed/i);

      if (dbPath !== undefined) {
        // Also verify empty-DB reset() releases EXCLUSIVE lock so a sibling handle can immediately write
        await db.reset();
        await db.run("PRAGMA locking_mode = EXCLUSIVE");
        await db.run("CREATE TABLE tmp_lock (x INT)");
        await db.run("DROP TABLE tmp_lock");
        await db.reset();

        const sibling = createSyncSqlStorage({ filename: dbPath, wal: true });
        try {
          sibling.exec("CREATE TABLE sib (x INT)");
          sibling.exec("INSERT INTO sib VALUES (42)");
        } finally {
          sibling.close?.();
        }
        expect(await db.all<{ x: number }>("SELECT x FROM sib")).toEqual([{ x: 42 }]);
      }

      // Sole-handle file: close() after routine reset() must leave zero -wal/-shm sidecars
      await db.close();
      if (dbPath !== undefined) {
        expect(existsSync(`${dbPath}-wal`)).toBe(false);
        expect(existsSync(`${dbPath}-shm`)).toBe(false);
      }
    });
  }

  it("releases WAL_HEAPMEMORY_MODE, TEMP/ATTACH, EXPLAIN, and sole-close EXCLUSIVE locks without SQLITE_BUSY", async () => {
    const dir = makeTempDir("exclusive-unlock-all");

    // 1. Fresh empty/write/reopened/user-NORMAL WAL_HEAPMEMORY_MODE -> db.reset() -> sibling LibsqlDb.open()
    for (const variant of [
      "fresh-empty-select",
      "fresh-create-drop",
      "reopened-after-close",
      "user-called-normal",
    ] as const) {
      const dbPath = path.join(dir, `heap_${variant}.db`);
      const dbUrl = pathToFileURL(dbPath).href;

      if (variant === "reopened-after-close") {
        const init = await LibsqlDb.open(dbUrl);
        await init.run("CREATE TABLE legacy (x INT)");
        await init.close();
      }

      const db = trackClosable(await LibsqlDb.open(dbUrl));
      await db.run("PRAGMA locking_mode = EXCLUSIVE");
      if (variant === "fresh-empty-select") {
        await db.all("SELECT 1 FROM sqlite_master");
      } else if (variant === "fresh-create-drop") {
        await db.run("CREATE TABLE tmp_lock (x INT)");
        await db.run("DROP TABLE tmp_lock");
      } else if (variant === "reopened-after-close") {
        await db.all("SELECT * FROM legacy");
      } else {
        await db.run("CREATE TABLE tmp_lock (x INT)");
        await db.run("PRAGMA locking_mode = NORMAL");
      }
      expect(existsSync(`${dbPath}-shm`)).toBe(false);

      await db.reset();

      // Same-engine sibling LibsqlDb.open() must succeed immediately with bidirectional visibility (zero split-brain).
      const sibling = trackClosable(await LibsqlDb.open(dbUrl));
      await sibling.run("CREATE TABLE sib (v INT)");
      await sibling.run("INSERT INTO sib VALUES (77)");
      expect(await db.all<{ v: number }>("SELECT v FROM sib")).toEqual([{ v: 77 }]);
      await db.run("INSERT INTO sib VALUES (88)");
      expect(await sibling.all<{ v: number }>("SELECT v FROM sib ORDER BY v")).toEqual([
        { v: 77 },
        { v: 88 },
      ]);
      await sibling.close();
      await db.close();

      // Sole-handle WAL_HEAPMEMORY_MODE reset() -> close() (no second LibsqlDb) must also leave 0 -wal/-shm.
      const solePath = path.join(dir, `heap_sole_${variant}.db`);
      const soleUrl = pathToFileURL(solePath).href;
      const soleDb = trackClosable(await LibsqlDb.open(soleUrl));
      await soleDb.run("PRAGMA locking_mode = EXCLUSIVE");
      await soleDb.all("SELECT 1 FROM sqlite_master");
      await soleDb.reset();
      await soleDb.close();
      expect(existsSync(`${solePath}-wal`)).toBe(false);
      expect(existsSync(`${solePath}-shm`)).toBe(false);
    }

    // 2. TEMP TABLE + EXCLUSIVE (+ query_only = ON) -> db.reset()
    {
      const dbPath = path.join(dir, "temp_excl.db");
      const dbUrl = pathToFileURL(dbPath).href;
      const db = trackClosable(await LibsqlDb.open(dbUrl));
      await db.run("CREATE TABLE t (x INT)");
      await db.run("CREATE TEMP TABLE tt (y INT)");
      await db.run("PRAGMA locking_mode = EXCLUSIVE");
      await db.run("INSERT INTO t VALUES (1)");
      await db.run("PRAGMA query_only = ON");

      await db.reset();
      expect(await db.all("SELECT name FROM sqlite_master")).toEqual([]);
      expect(await db.all("SELECT name FROM sqlite_temp_master")).toEqual([]);

      const sib = trackClosable(await LibsqlDb.open(dbUrl));
      await sib.run("CREATE TABLE after_temp (x INT)");
      await sib.close();
      await db.close();
    }

    // 3. ATTACH DATABASE ':memory:' AS aux + EXCLUSIVE -> db.reset()
    {
      const dbPath = path.join(dir, "attach_excl.db");
      const dbUrl = pathToFileURL(dbPath).href;
      const db = trackClosable(await LibsqlDb.open(dbUrl));
      await db.run("CREATE TABLE t (x INT)");
      await db.run("ATTACH DATABASE ':memory:' AS aux");
      await db.run("PRAGMA locking_mode = EXCLUSIVE");
      await db.run("INSERT INTO t VALUES (1)");

      await db.reset();
      const dbs = await db.all<{ name: string }>("PRAGMA database_list");
      expect(dbs.some((r) => r.name === "aux")).toBe(false);

      const sib = trackClosable(await LibsqlDb.open(dbUrl));
      await sib.run("CREATE TABLE after_attach (x INT)");
      await sib.close();
      await db.close();
    }

    // 4. EXCLUSIVE (both -shm and WAL_HEAPMEMORY_MODE, with and without query_only) + EXPLAIN QUERY PLAN
    for (const variant of ["shm", "heap", "heap-query-only"] as const) {
      const dbPath = path.join(dir, `explain_${variant}.db`);
      const dbUrl = pathToFileURL(dbPath).href;
      const db = trackClosable(await LibsqlDb.open(dbUrl));
      if (variant === "shm") {
        await db.run("CREATE TABLE t (x INT)");
        await db.run("INSERT INTO t VALUES (1)");
        await db.run("PRAGMA locking_mode = EXCLUSIVE");
        await db.run("INSERT INTO t VALUES (2)");
      } else {
        await db.run("PRAGMA locking_mode = EXCLUSIVE");
        await db.run("CREATE TABLE t (x INT)");
        await db.run("INSERT INTO t VALUES (1)");
        if (variant === "heap-query-only") {
          await db.run("PRAGMA query_only = ON");
        }
      }

      const plan = await db.all("EXPLAIN QUERY PLAN SELECT * FROM t");
      expect(plan.length).toBeGreaterThan(0);
      await db.run("DROP TABLE t");
      await db.close();
    }

    // 5. EXCLUSIVE (+ query_only = ON, both -shm and WAL_HEAPMEMORY_MODE) -> sole close() -> immediate LibsqlDb.open()
    for (const variant of ["shm", "shm-qo", "heap", "heap-qo"] as const) {
      const dbPath = path.join(dir, `close_${variant}.db`);
      const dbUrl = pathToFileURL(dbPath).href;
      const db = trackClosable(await LibsqlDb.open(dbUrl));
      if (variant.startsWith("shm")) {
        await db.run("CREATE TABLE t (x INT)");
        await db.run("INSERT INTO t VALUES (1)");
        await db.run("PRAGMA locking_mode = EXCLUSIVE");
        await db.run("INSERT INTO t VALUES (2)");
      } else {
        await db.run("PRAGMA locking_mode = EXCLUSIVE");
        await db.run("CREATE TABLE t (x INT)");
        await db.run("INSERT INTO t VALUES (1)");
      }
      if (variant.endsWith("-qo")) {
        await db.run("PRAGMA query_only = ON");
      }

      await db.close();
      expect(existsSync(`${dbPath}-wal`)).toBe(false);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);

      const reopened = trackClosable(await LibsqlDb.open(dbUrl));
      const rows = await reopened.all<{ x: number }>("SELECT x FROM t ORDER BY x");
      expect(rows.length).toBeGreaterThan(0);
      await reopened.run("INSERT INTO t VALUES (99)");
      await reopened.close();
      expect(existsSync(`${dbPath}-wal`)).toBe(false);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);
    }
  });

  it("prunes WAL tracking when LibsqlDb.open() fails before opening (missing dir / dir path) while preserving already-WAL paths", async () => {
    const dir = makeTempDir("open-fail-prune");

    // 1. Missing parent directory (hadWalBefore === false) -> must prune cleanly
    const missingParentDir = path.join(dir, "does-not-exist-yet");
    const missingPath = path.join(missingParentDir, "future.db");
    await expect(LibsqlDb.open(pathToFileURL(missingPath).href)).rejects.toThrow();
    expect(shouldPreserveWalSidecars(missingPath)).toBe(false);

    // Creating the directory later and opening/closing a sole syncSql must leave zero -wal/-shm sidecars
    mkdirSync(missingParentDir, { recursive: true });
    const sync = createSyncSqlStorage({ filename: missingPath, wal: true });
    try {
      sync.exec("CREATE TABLE t (x INT); INSERT INTO t VALUES (1);");
    } finally {
      sync.close?.();
    }
    expect(existsSync(`${missingPath}-wal`)).toBe(false);
    expect(existsSync(`${missingPath}-shm`)).toBe(false);

    // 2. Directory passed as database path (hadWalBefore === false) -> must prune cleanly
    const dirAsDb = path.join(dir, "dir-as-db");
    mkdirSync(dirAsDb, { recursive: true });
    await expect(LibsqlDb.open(pathToFileURL(dirAsDb).href)).rejects.toThrow();
    expect(shouldPreserveWalSidecars(dirAsDb)).toBe(false);

    // 3. Failed LibsqlDb.open() on an already-WAL path (hadWalBefore === true) -> must preserve tracking
    const activePath = path.join(dir, "active-wal.db");
    const activeUrl = pathToFileURL(activePath).href;
    const activeDb = trackClosable(await LibsqlDb.open(activeUrl));
    await activeDb.run("CREATE TABLE t (x INT)");
    expect(shouldPreserveWalSidecars(activePath)).toBe(true);

    await expect(LibsqlDb.open(`${activeUrl}?unsupportedParam=1`)).rejects.toThrow();
    expect(shouldPreserveWalSidecars(activePath)).toBe(true);

    await activeDb.close();
    expect(shouldPreserveWalSidecars(activePath)).toBe(false);
    expect(existsSync(`${activePath}-wal`)).toBe(false);
    expect(existsSync(`${activePath}-shm`)).toBe(false);
  });

  it("prunes WAL tracking when LibsqlDb.open() fails during connection pragmas (SQLITE_NOTADB and 0444 DELETE DB) without poisoning syncSql", async () => {
    const dir = makeTempDir("open-pragma-fail-prune");

    // 1. Corrupt non-SQLite file -> createClient succeeds, PRAGMA journal_mode = WAL throws SQLITE_NOTADB
    const corruptPath = path.join(dir, "corrupt.db");
    writeFileSync(corruptPath, "NOT A SQLITE DATABASE".repeat(20));
    await expect(LibsqlDb.open(pathToFileURL(corruptPath).href)).rejects.toThrow(/SQLITE_NOTADB|not a database/i);
    expect(shouldPreserveWalSidecars(corruptPath)).toBe(false);

    // Replacing the corrupt file and closing a normal sole syncSql must leave zero -wal/-shm
    unlinkSync(corruptPath);
    const s1 = createSyncSqlStorage({ filename: corruptPath, wal: true });
    try {
      s1.exec("CREATE TABLE t (x INT); INSERT INTO t VALUES (1);");
    } finally {
      s1.close?.();
    }
    expect(existsSync(`${corruptPath}-wal`)).toBe(false);
    expect(existsSync(`${corruptPath}-shm`)).toBe(false);

    // Sole WAL_HEAPMEMORY_MODE syncSql.reset() on the same path must succeed immediately (< 1s)
    unlinkSync(corruptPath);
    const s2 = createSyncSqlStorage({ filename: corruptPath, wal: true });
    try {
      s2.exec("PRAGMA locking_mode = EXCLUSIVE; CREATE TABLE t (x INT); INSERT INTO t VALUES (2);");
      const t0 = performance.now();
      s2.reset?.();
      expect(performance.now() - t0).toBeLessThan(1000);
    } finally {
      s2.close?.();
    }
    expect(existsSync(`${corruptPath}-wal`)).toBe(false);
    expect(existsSync(`${corruptPath}-shm`)).toBe(false);

    // 2. Read-only (0444) DELETE-mode DB -> PRAGMA journal_mode = WAL throws SQLITE_READONLY
    if (process.getuid?.() !== 0) {
      const roPath = path.join(dir, "readonly-delete.db");
      const initSync = createSyncSqlStorage({ filename: roPath, wal: false });
      try {
        initSync.exec("CREATE TABLE t (x INT); INSERT INTO t VALUES (1);");
      } finally {
        initSync.close?.();
      }
      chmodSync(roPath, 0o444);
      try {
        await expect(LibsqlDb.open(pathToFileURL(roPath).href)).rejects.toThrow(/SQLITE_READONLY|readonly/i);
        expect(shouldPreserveWalSidecars(roPath)).toBe(false);
      } finally {
        chmodSync(roPath, 0o644);
      }

      const s3 = createSyncSqlStorage({ filename: roPath, wal: true });
      try {
        s3.exec("INSERT INTO t VALUES (2);");
      } finally {
        s3.close?.();
      }
      expect(existsSync(`${roPath}-wal`)).toBe(false);
      expect(existsSync(`${roPath}-shm`)).toBe(false);

      const s4 = createSyncSqlStorage({ filename: roPath, wal: true });
      try {
        s4.exec("PRAGMA locking_mode = EXCLUSIVE; INSERT INTO t VALUES (3);");
        const t0 = performance.now();
        s4.reset?.();
        expect(performance.now() - t0).toBeLessThan(1000);
      } finally {
        s4.close?.();
      }
      expect(existsSync(`${roPath}-wal`)).toBe(false);
      expect(existsSync(`${roPath}-shm`)).toBe(false);
    }
  });

  it(
    "gates LibsqlDb.open() behind unawaited EXCLUSIVE LibsqlDb.close() across microtask hops without SQLITE_BUSY",
    async () => {
      const waitHops = async (hops: number): Promise<void> => {
        let gate: Promise<void> = Promise.resolve();
        for (let h = 0; h < hops; h++) {
          gate = gate.then(() => undefined);
        }
        await gate;
      };

      const dir = makeTempDir("exclusive-close-open-race");
      for (const variant of [
        "shm",
        "heap",
        "user-normal-shm",
        "user-normal-heap",
        "heap-qo",
      ] as const) {
        for (let hops = 0; hops <= 10; hops++) {
          const dbPath = path.join(dir, `${variant}-h${hops}.db`);
          const dbUrl = pathToFileURL(dbPath).href;

          const db1 = trackClosable(await LibsqlDb.open(dbUrl));
          if (variant === "shm" || variant === "user-normal-shm") {
            await db1.run("CREATE TABLE t (x INT)");
            await db1.run("INSERT INTO t VALUES (1)");
            await db1.run("PRAGMA locking_mode = EXCLUSIVE");
            await db1.run("INSERT INTO t VALUES (2)");
            if (variant === "user-normal-shm") {
              await db1.run("PRAGMA locking_mode = NORMAL");
            }
          } else {
            await db1.run("PRAGMA locking_mode = EXCLUSIVE");
            await db1.run("CREATE TABLE t (x INT)");
            await db1.run("INSERT INTO t VALUES (1)");
            if (variant === "user-normal-heap") {
              await db1.run("PRAGMA locking_mode = NORMAL");
            }
            if (variant === "heap-qo") {
              await db1.run("PRAGMA query_only = ON");
            }
          }

          const t0 = performance.now();
          const closeP = db1.close();
          await waitHops(hops);
          const [db2] = await Promise.all([LibsqlDb.open(dbUrl), closeP]);
          trackClosable(db2);
          expect(performance.now() - t0).toBeLessThan(2000);

          const rows = await db2.all<{ x: number }>("SELECT x FROM t ORDER BY x");
          expect(rows.length).toBeGreaterThanOrEqual(1);
          await db2.run("INSERT INTO t VALUES (99)");
          await db2.close();
          expect(existsSync(`${dbPath}-wal`)).toBe(false);
          expect(existsSync(`${dbPath}-shm`)).toBe(false);
        }
      }
    },
    30_000,
  );

  it(
    "drains in-flight operation and releases EXCLUSIVE lock when LibsqlDb.close() is called while #activeOps > 0",
    async () => {
      const dir = makeTempDir("exclusive-active-ops-close");

      for (const mode of ["shm", "heap"] as const) {
        for (const op of ["select", "insert", "explain", "reset"] as const) {
          const dbPath = path.join(dir, `${mode}-${op}.db`);
          const dbUrl = pathToFileURL(dbPath).href;

          const db1 = trackClosable(await LibsqlDb.open(dbUrl));
          if (mode === "shm") {
            await db1.run("CREATE TABLE t (x INT)");
            await db1.run("INSERT INTO t VALUES (1)");
            await db1.run("PRAGMA locking_mode = EXCLUSIVE");
            await db1.run("INSERT INTO t VALUES (2)");
          } else {
            await db1.run("PRAGMA locking_mode = EXCLUSIVE");
            await db1.run("CREATE TABLE t (x INT)");
            await db1.run("INSERT INTO t VALUES (1)");
          }

          const t0 = performance.now();
          const opP =
            op === "select"
              ? db1.all("SELECT * FROM t")
              : op === "insert"
                ? db1.run("INSERT INTO t VALUES (3)")
                : op === "explain"
                  ? db1.all("EXPLAIN QUERY PLAN SELECT * FROM t")
                  : db1.reset();
          const closeP = db1.close();
          const [, closeRes] = await Promise.allSettled([opP, closeP]);
          expect(closeRes.status).toBe("fulfilled");

          const db2 = trackClosable(await LibsqlDb.open(dbUrl));
          expect(performance.now() - t0).toBeLessThan(2000);
          await db2.run("CREATE TABLE IF NOT EXISTS t (x INT)");
          await db2.run("INSERT INTO t VALUES (42)");
          await db2.close();
          expect(existsSync(`${dbPath}-wal`)).toBe(false);
          expect(existsSync(`${dbPath}-shm`)).toBe(false);
        }
      }
    },
    15_000,
  );

  it(
    "starts mainDb.close() and searchDb.close() synchronously together in createLibsqlDbDriver() without tick-0 leakage or 5s SQLITE_BUSY",
    async () => {
      const waitHops = async (hops: number): Promise<void> => {
        let gate: Promise<void> = Promise.resolve();
        for (let h = 0; h < hops; h++) {
          gate = gate.then(() => undefined);
        }
        await gate;
      };

      const dir = makeTempDir("driver-parallel-close");
      for (const mainKind of ["memory", "file"] as const) {
        for (const mode of ["shm", "heap"] as const) {
          for (let hops = 0; hops <= 4; hops++) {
            const mainUrl =
              mainKind === "memory"
                ? ":memory:"
                : pathToFileURL(path.join(dir, `main-${mode}-h${hops}.db`)).href;
            const searchPath = path.join(dir, `search-${mainKind}-${mode}-h${hops}.db`);
            const searchUrl = pathToFileURL(searchPath).href;

            const handle = trackClosable(
              await createLibsqlDbDriver({
                url: mainUrl,
                searchUrl,
                autoMigrate: false,
              }),
            );
            if (mainKind === "file") {
              await handle.mainDb.run("CREATE TABLE m (x INT)");
              await handle.mainDb.run("INSERT INTO m VALUES (1)");
            }
            if (mode === "shm") {
              await handle.searchDb.run("CREATE TABLE s (x INT)");
              await handle.searchDb.run("PRAGMA locking_mode = EXCLUSIVE");
              await handle.searchDb.run("INSERT INTO s VALUES (1)");
            } else {
              await handle.searchDb.run("PRAGMA locking_mode = EXCLUSIVE");
              await handle.searchDb.run("CREATE TABLE s (x INT)");
              await handle.searchDb.run("INSERT INTO s VALUES (1)");
            }

            const t0 = performance.now();
            const closeP = handle.close();
            // Tick 0: both handles are synchronously marked closed and reject writes.
            expect(handle.mainDb instanceof LibsqlDb && handle.mainDb.closed).toBe(true);
            expect(handle.searchDb instanceof LibsqlDb && handle.searchDb.closed).toBe(true);
            await expect(handle.searchDb.run("INSERT INTO s VALUES (999)")).rejects.toThrow(
              "LibsqlDb is closed.",
            );

            await waitHops(hops);
            const [reopened] = await Promise.all([LibsqlDb.open(searchUrl), closeP]);
            trackClosable(reopened);
            expect(performance.now() - t0).toBeLessThan(2000);
            expect(await reopened.all<{ x: number }>("SELECT x FROM s")).toEqual([{ x: 1 }]);
            await reopened.close();
          }
        }
      }
    },
    20_000,
  );

  it("does not poison sqliteWalBridgeByPath when concurrent LibsqlDb.open() calls fail pre-WAL", async () => {
    const dir = makeTempDir("concurrent-open-fail-prune");

    // 1. Concurrent SQLITE_NOTADB opens
    const corruptPath = path.join(dir, "corrupt-concurrent.db");
    writeFileSync(corruptPath, "NOT A SQLITE DATABASE".repeat(25));
    const corruptUrl = pathToFileURL(corruptPath).href;
    const corruptResults = await Promise.allSettled([
      LibsqlDb.open(corruptUrl),
      LibsqlDb.open(corruptUrl),
    ]);
    expect(corruptResults.every((r) => r.status === "rejected")).toBe(true);
    expect(shouldPreserveWalSidecars(corruptPath)).toBe(false);

    unlinkSync(corruptPath);
    const s1 = createSyncSqlStorage({ filename: corruptPath, wal: true });
    try {
      s1.exec("CREATE TABLE t (x INT); INSERT INTO t VALUES (1);");
    } finally {
      s1.close?.();
    }
    expect(existsSync(`${corruptPath}-wal`)).toBe(false);
    expect(existsSync(`${corruptPath}-shm`)).toBe(false);

    unlinkSync(corruptPath);
    const s2 = createSyncSqlStorage({ filename: corruptPath, wal: true });
    try {
      s2.exec("PRAGMA locking_mode = EXCLUSIVE; CREATE TABLE t (x INT); INSERT INTO t VALUES (2);");
      const t0 = performance.now();
      s2.reset?.();
      expect(performance.now() - t0).toBeLessThan(500);
    } finally {
      s2.close?.();
    }
    expect(existsSync(`${corruptPath}-wal`)).toBe(false);
    expect(existsSync(`${corruptPath}-shm`)).toBe(false);

    // 2. Concurrent 0444 DELETE-mode DB opens
    if (process.getuid?.() !== 0) {
      const roPath = path.join(dir, "readonly-concurrent.db");
      const initSync = createSyncSqlStorage({ filename: roPath, wal: false });
      try {
        initSync.exec("CREATE TABLE t (x INT); INSERT INTO t VALUES (1);");
      } finally {
        initSync.close?.();
      }
      chmodSync(roPath, 0o444);
      try {
        const roUrl = pathToFileURL(roPath).href;
        const roResults = await Promise.allSettled([LibsqlDb.open(roUrl), LibsqlDb.open(roUrl)]);
        expect(roResults.every((r) => r.status === "rejected")).toBe(true);
        expect(shouldPreserveWalSidecars(roPath)).toBe(false);
      } finally {
        chmodSync(roPath, 0o644);
      }

      const s3 = createSyncSqlStorage({ filename: roPath, wal: true });
      try {
        s3.exec("INSERT INTO t VALUES (2);");
      } finally {
        s3.close?.();
      }
      expect(existsSync(`${roPath}-wal`)).toBe(false);
      expect(existsSync(`${roPath}-shm`)).toBe(false);

      const s4 = createSyncSqlStorage({ filename: roPath, wal: true });
      try {
        s4.exec("PRAGMA locking_mode = EXCLUSIVE; INSERT INTO t VALUES (3);");
        const t0 = performance.now();
        s4.reset?.();
        expect(performance.now() - t0).toBeLessThan(500);
      } finally {
        s4.close?.();
      }
      expect(existsSync(`${roPath}-wal`)).toBe(false);
      expect(existsSync(`${roPath}-shm`)).toBe(false);

      // 3. Pre-WAL failed opens must never clear an existing un-detached WAL flag
      const mixedPath = path.join(dir, "mixed-undetached.db");
      const mixedUrl = pathToFileURL(mixedPath).href;
      const liveDb = trackClosable(await LibsqlDb.open(mixedUrl));
      await liveDb.run("CREATE TABLE t (x INT)");
      const siblingSync = createSyncSqlStorage({ filename: mixedPath, wal: true });
      try {
        await liveDb.close(); // Blocked from detaching WAL while siblingSync is open
      } finally {
        siblingSync.close?.();
      }
      expect(shouldPreserveWalSidecars(mixedPath)).toBe(true);
      chmodSync(mixedPath, 0o000);
      try {
        const failedPair = await Promise.allSettled([
          LibsqlDb.open(mixedUrl),
          LibsqlDb.open(mixedUrl),
        ]);
        expect(failedPair.every((r) => r.status === "rejected")).toBe(true);
      } finally {
        chmodSync(mixedPath, 0o644);
      }
      expect(shouldPreserveWalSidecars(mixedPath)).toBe(true);
    }
  });

  it("keeps WAL tracking pinned to the opened target across mid-open atomic symlink repoints while still tracking newly materialized dangling symlinks", async () => {
    const waitHops = async (hops: number): Promise<void> => {
      let gate: Promise<void> = Promise.resolve();
      for (let h = 0; h < hops; h++) {
        gate = gate.then(() => undefined);
      }
      await gate;
    };
    const deletedFdsFor = (needle: string): string[] => {
      if (process.platform !== "linux") {
        return [];
      }
      try {
        return readdirSync("/proc/self/fd")
          .map((fd) => {
            try {
              return readlinkSync(`/proc/self/fd/${fd}`);
            } catch {
              return "";
            }
          })
          .filter((target) => target.includes(needle) && target.includes("(deleted)"));
      } catch {
        return [];
      }
    };

    const dir = makeTempDir("mid-open-symlink-repoint");

    // 1. Atomic repoint of existing symlink link -> realA to realB across hops 0..5
    for (let hops = 0; hops <= 5; hops++) {
      const realA = path.join(dir, `realA-h${hops}.db`);
      const realB = path.join(dir, `realB-h${hops}.db`);
      const link = path.join(dir, `link-h${hops}.db`);
      const tmpLink = path.join(dir, `tmp-link-h${hops}.db`);

      const initA = createSyncSqlStorage({ filename: realA, wal: true });
      try {
        initA.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('init_A');");
      } finally {
        initA.close?.();
      }
      const initB = createSyncSqlStorage({ filename: realB, wal: true });
      try {
        initB.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('init_B');");
      } finally {
        initB.close?.();
      }

      symlinkSync(realA, link);
      const openP = LibsqlDb.open(pathToFileURL(link).href);
      await waitHops(hops);
      symlinkSync(realB, tmpLink);
      renameSync(tmpLink, link);

      const db = trackClosable(await openP);
      expect(await db.all<{ v: string }>("SELECT v FROM t")).toEqual([{ v: "init_A" }]);
      expect(shouldPreserveWalSidecars(realA)).toBe(true);
      expect(shouldPreserveWalSidecars(realB)).toBe(false);

      await db.run("INSERT INTO t VALUES ('db_write_1')");
      const sync1 = createSyncSqlStorage({ filename: realA, wal: true });
      try {
        sync1.exec("INSERT INTO t VALUES ('sync_write_1');");
      } finally {
        sync1.close?.();
      }
      expect(deletedFdsFor(`realA-h${hops}.db`)).toEqual([]);

      const sync2 = createSyncSqlStorage({ filename: realA, wal: true });
      try {
        sync2.exec("INSERT INTO t VALUES ('sync_write_2');");
        await db.run("INSERT INTO t VALUES ('db_write_2')");
      } finally {
        await db.close();
        sync2.close?.();
      }

      const verify = trackClosable(await LibsqlDb.open(pathToFileURL(realA).href));
      const finalRows = await verify.all<{ v: string }>("SELECT v FROM t ORDER BY v");
      expect(finalRows.map((r) => r.v)).toEqual([
        "db_write_1",
        "db_write_2",
        "init_A",
        "sync_write_1",
        "sync_write_2",
      ]);
      await verify.close();
    }

    // 2. Dangling symlink newly materialized by LibsqlDb.open() still tracks canonical target
    const danglingTarget = path.join(dir, "dangling-target.db");
    const danglingOther = path.join(dir, "dangling-other.db");
    const danglingLink = path.join(dir, "dangling-link.db");
    const danglingTmp = path.join(dir, "dangling-tmp.db");

    const initOther = createSyncSqlStorage({ filename: danglingOther, wal: true });
    try {
      initOther.exec("CREATE TABLE t (v TEXT);");
    } finally {
      initOther.close?.();
    }

    symlinkSync(danglingTarget, danglingLink);
    const danglingOpenP = LibsqlDb.open(pathToFileURL(danglingLink).href);
    symlinkSync(danglingOther, danglingTmp);
    renameSync(danglingTmp, danglingLink);

    const danglingDb = trackClosable(await danglingOpenP);
    expect(existsSync(danglingTarget)).toBe(true);
    expect(shouldPreserveWalSidecars(danglingTarget)).toBe(true);
    expect(shouldPreserveWalSidecars(danglingOther)).toBe(false);

    await danglingDb.run("CREATE TABLE t (v TEXT)");
    await danglingDb.run("INSERT INTO t VALUES ('from_dangling')");
    const danglingSync = createSyncSqlStorage({ filename: danglingTarget, wal: true });
    try {
      expect(danglingSync.exec<{ v: string }>("SELECT v FROM t").one().v).toBe("from_dangling");
    } finally {
      danglingSync.close?.();
    }
    expect(deletedFdsFor("dangling-target.db")).toEqual([]);
    await danglingDb.close();
  });

  it("removes sqlite_sequence on reset() for shared in-memory DBs (file::memory:?cache=shared)", async () => {
    const shared1 = trackClosable(await LibsqlDb.open("file::memory:?cache=shared"));
    const shared2 = trackClosable(await LibsqlDb.open("file::memory:?cache=shared"));

    await shared1.run("CREATE TABLE seq_shared (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)");
    await shared1.run("INSERT INTO seq_shared (name) VALUES ('a')");

    const before = await shared1.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE name = 'sqlite_sequence'",
    );
    expect(before).toEqual([{ name: "sqlite_sequence" }]);

    await shared1.reset();

    expect(await shared1.all("SELECT name FROM sqlite_master")).toEqual([]);
    expect(await shared2.all("SELECT name FROM sqlite_master")).toEqual([]);
    expect(
      (await shared1.all<{ foreign_keys: number }>("PRAGMA foreign_keys"))[0]?.foreign_keys,
    ).toBe(1);
  });

  it("executes real Ember FTS5 porter highlight, recursive CTE INDEXED BY, and FORGOTTEN MAX_SAFE_INTEGER", async () => {
    const handle = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        searchMigrations: realSearchMigrations,
      }),
    );

    const searchDb = handle.searchDb;
    await searchDb.run(
      "INSERT INTO search_rooms (room_id, seq, heard) VALUES (?, ?, 1)",
      "r-forgotten",
      Number.MAX_SAFE_INTEGER,
    );
    const forgotten = await searchDb.all<{ seq: number }>(
      "SELECT seq FROM search_rooms WHERE room_id = ?",
      "r-forgotten",
    );
    expect(forgotten).toEqual([{ seq: Number.MAX_SAFE_INTEGER }]);

    // Insert 12 messages across rooms r1 (odd ids) and r2 (even ids)
    const stmts: SqlStatement[] = [];
    for (let id = 1; id <= 12; id++) {
      const roomId = id % 2 === 1 ? "r1" : "r2";
      const body = `Ada is running tests number ${id}`;
      stmts.push({
        query:
          "INSERT INTO search_messages (id, message_id, room_id, creator_id, message) VALUES (?, ?, ?, ?, ?)",
        params: [id, `m${id}`, roomId, "u1", JSON.stringify({ id: `m${id}`, body })],
      });
      stmts.push({
        query: "INSERT INTO search_index (rowid, body) VALUES (?, ?)",
        params: [id, body],
      });
    }
    await searchDb.batch(stmts);

    // Porter stemming + highlight(search_index, 0, char(1), char(2)) + json_each
    const hits = await searchDb.all<{ number: number; marked: string }>(
      `SELECT search_index.rowid AS number, highlight(search_index, 0, char(1), char(2)) AS marked
       FROM search_index
       JOIN search_messages ON search_messages.id = search_index.rowid
       WHERE search_index MATCH ?1 AND search_index.rowid IN (SELECT value FROM json_each(?2))
       ORDER BY search_index.rowid`,
      "run",
      JSON.stringify([1, 3]),
    );
    expect(hits).toEqual([
      { number: 1, marked: "Ada is \u0001running\u0002 tests number 1" },
      { number: 3, marked: "Ada is \u0001running\u0002 tests number 3" },
    ]);

    // Recursive CTE with INDEXED BY and ORDER BY id DESC LIMIT -1
    const walked = await searchDb.all<{ number: number }>(
      `WITH RECURSIVE walked AS (
         SELECT (SELECT search_messages.id FROM search_messages INDEXED BY index_search_messages_on_room_id_and_id
                 WHERE search_messages.room_id = rooms.value ORDER BY search_messages.id DESC LIMIT 1) AS id,
                rooms.value AS room_id
         FROM json_each(?) AS rooms
         UNION ALL
         SELECT (SELECT search_messages.id FROM search_messages INDEXED BY index_search_messages_on_room_id_and_id
                 WHERE search_messages.room_id = walked.room_id AND search_messages.id < walked.id
                 ORDER BY search_messages.id DESC LIMIT 1),
                walked.room_id
         FROM walked WHERE walked.id IS NOT NULL
         ORDER BY id DESC LIMIT -1
       )
       SELECT search_messages.id AS number
       FROM walked CROSS JOIN search_messages ON search_messages.id = walked.id
       LIMIT 51`,
      JSON.stringify(["r1"]),
    );
    expect(walked.map((r) => r.number)).toEqual([11, 9, 7, 5, 3, 1]);
  });

  it("closes idempotently and rejects subsequent operations cleanly", async () => {
    const handle = await createLibsqlDbDriver({ url: ":memory:" });
    await handle.close();
    await handle.close(); // idempotent

    await expect(handle.mainDb.all("SELECT 1")).rejects.toThrow(/closed/i);
    await expect(handle.mainDb.run("SELECT 1")).rejects.toThrow(/closed/i);
    await expect(handle.mainDb.batch([])).rejects.toThrow(/closed/i);
    await expect(handle.d1.batch([])).rejects.toThrow(/closed/i);
    await expect(handle.d1.exec("")).rejects.toThrow(/closed/i);
    await expect(handle.d1.exec("  -- comment only\n;;")).rejects.toThrow(/closed/i);
    await expect(handle.reset()).rejects.toThrow(/closed/i);
  });
});

describe("createD1Shim parity (LibsqlDb & generic NodeDb)", () => {
  it("supports immutable bind, binary/boolean params, meta, first, raw, batch, and exec on LibsqlDb", async () => {
    const db = trackClosable(await LibsqlDb.open(":memory:"));
    const d1 = createD1Shim(db);

    // exec() with empty / comment-only returns count 0
    const emptyExec = await d1.exec("  -- comment only\n;; ");
    expect(emptyExec.count).toBe(0);
    expect(emptyExec.duration).toBeGreaterThanOrEqual(0);

    // exec() with BOM + multi-statement DDL + explicit BEGIN/COMMIT
    const execRes = await d1.exec(
      "\uFEFFCREATE TABLE docs (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, active INTEGER, data BLOB, note TEXT);" +
        "BEGIN; INSERT INTO docs (title, active, note) VALUES ('first', 1, ''); COMMIT;",
    );
    expect(execRes.count).toBe(4);
    expect(execRes.duration).toBeGreaterThanOrEqual(0);

    // Immutable bind() — reusing same prepared statement produces independent bindings
    const insertStmt = d1.prepare(
      "INSERT INTO docs (title, active, data, note) VALUES (?, ?, ?, ?)",
    );
    const backing = new Uint8Array([9, 10, 11, 12, 13]);
    const slice = backing.subarray(1, 4); // [10, 11, 12]
    const crossRealmBuf = vm.runInNewContext("new Uint8Array([1, 2, 3]).buffer") as ArrayBuffer;

    const bound1 = insertStmt.bind("second", true, slice, null);
    const bound2 = insertStmt.bind("third", false, crossRealmBuf, "hello");
    const bound3 = insertStmt.bind("fourth", true, [65, 66], "0");

    // Mutate source slice after bind() to prove defensive copy
    backing[1] = 255;

    const run1 = await bound1.run();
    expect(run1.success).toBe(true);
    expect(run1.results).toEqual([]);
    expect(run1.meta.rows_read).toBe(0);
    expect(run1.meta.rows_written).toBe(1);
    expect(run1.meta.changes).toBe(1);
    expect(run1.meta.changed_db).toBe(true);
    expect(run1.meta.last_row_id).toBe(2);

    await bound2.run();
    await bound3.run();

    // Verify invalid parameter types (including sparse arrays!) reject with D1_TYPE_ERROR
    expect(() => insertStmt.bind(undefined)).toThrow(/D1_TYPE_ERROR/);
    expect(() => insertStmt.bind(Number.NaN)).toThrow(/D1_TYPE_ERROR/);
    expect(() => insertStmt.bind(Number.POSITIVE_INFINITY)).toThrow(/D1_TYPE_ERROR/);
    expect(() => insertStmt.bind(1n)).toThrow(/D1_TYPE_ERROR/);
    expect(() => insertStmt.bind(Symbol("s"))).toThrow(/D1_TYPE_ERROR/);
    expect(() => insertStmt.bind({ a: 1 })).toThrow(/D1_TYPE_ERROR/);
    expect(() => insertStmt.bind([256])).toThrow(/D1_TYPE_ERROR/);
    const sparse = [1, , 3];
    expect(() => insertStmt.bind(sparse)).toThrow(/D1_TYPE_ERROR/);
    expect(() => insertStmt.bind(new Array(4))).toThrow(/D1_TYPE_ERROR/);
    // Dense empty byte array remains valid
    expect(
      await d1.prepare("SELECT typeof(?) AS t, length(?) AS l").bind([], []).first(),
    ).toEqual({ t: "blob", l: 0 });

    // Verify all() meta.rows_read and stored bytes/booleans
    const allRes = await d1
      .prepare("SELECT id, title, active, data, note FROM docs ORDER BY id")
      .all<{ id: number; title: string; active: number; data: ArrayBuffer | null; note: string | null }>();
    expect(allRes.success).toBe(true);
    expect(allRes.meta.rows_read).toBe(4);
    expect(allRes.meta.rows_written).toBe(0);
    expect(allRes.meta.changed_db).toBe(false);
    expect(allRes.results[1]?.active).toBe(1);
    expect(Array.from(new Uint8Array(allRes.results[1]!.data!))).toEqual([10, 11, 12]);
    expect(allRes.results[2]?.active).toBe(0);
    expect(Array.from(new Uint8Array(allRes.results[2]!.data!))).toEqual([1, 2, 3]);
    expect(Array.from(new Uint8Array(allRes.results[3]!.data!))).toEqual([65, 66]);

    // first() & first(colName)
    expect(await d1.prepare("SELECT * FROM docs WHERE id = ?").bind(999).first()).toBeNull();
    expect(
      await d1.prepare("SELECT * FROM docs WHERE id = ?").bind(999).first("title"),
    ).toBeNull();
    expect(
      await d1.prepare("SELECT title, note, active FROM docs WHERE id = ?").bind(1).first(),
    ).toEqual({ title: "first", note: "", active: 1 });
    expect(
      await d1.prepare("SELECT note FROM docs WHERE id = ?").bind(1).first("note"),
    ).toBe("");
    expect(
      await d1.prepare("SELECT note FROM docs WHERE id = ?").bind(2).first("note"),
    ).toBeNull();
    expect(
      await d1.prepare("SELECT active FROM docs WHERE id = ?").bind(3).first("active"),
    ).toBe(0);
    await expect(
      d1.prepare("SELECT title FROM docs WHERE id = ?").bind(1).first("missing"),
    ).rejects.toThrow(/D1_COLUMN_NOTFOUND/);
    await expect(
      d1.prepare("SELECT title FROM docs WHERE id = ?").bind(1).first("toString"),
    ).rejects.toThrow(/D1_COLUMN_NOTFOUND/);

    // raw() & raw({ columnNames: true }) including 0-row SELECT & duplicate column names
    expect(await d1.prepare("SELECT 1 AS a, 2 AS a").raw()).toEqual([[1, 2]]);
    expect(await d1.prepare("SELECT 1 AS a, 2 AS a").raw({ columnNames: true })).toEqual([
      ["a", "a"],
      [1, 2],
    ]);
    expect(
      await d1.prepare("SELECT id, title FROM docs WHERE id = -1").raw(),
    ).toEqual([]);
    expect(
      await d1.prepare("SELECT id, title FROM docs WHERE id = -1").raw({ columnNames: true }),
    ).toEqual([["id", "title"]]);

    // batch() empty, multi-statement, rollback, and foreign statement rejection
    expect(await d1.batch([])).toEqual([]);

    const batchRes = await d1.batch([
      d1.prepare("INSERT INTO docs (title, active) VALUES (?, ?)").bind("batched", 1),
      d1.prepare("SELECT title FROM docs WHERE title = ?").bind("batched"),
    ]);
    expect(batchRes).toHaveLength(2);
    expect(batchRes[0]?.meta.rows_written).toBe(1);
    expect(batchRes[1]?.meta.rows_read).toBe(1);
    expect(batchRes[1]?.results).toEqual([{ title: "batched" }]);

    // Atomic d1.batch rollback on error
    await expect(
      d1.batch([
        d1.prepare("INSERT INTO docs (id, title, active) VALUES (?, ?, ?)").bind(100, "rolled", 1),
        d1.prepare("INSERT INTO docs (id, title, active) VALUES (?, ?, ?)").bind(1, "dup-pk", 1),
      ]),
    ).rejects.toThrow(/UNIQUE constraint failed: docs\.id/);
    expect(await d1.prepare("SELECT id FROM docs WHERE id = ?").bind(100).first()).toBeNull();

    // Failed d1.exec inside explicit transaction leaves connection usable and rolled back
    await expect(
      d1.exec("BEGIN; INSERT INTO docs (id, title, active) VALUES (101, 'bad', 1); SELECT * FROM missing_tbl; COMMIT;"),
    ).rejects.toThrow();
    expect(await d1.prepare("SELECT id FROM docs WHERE id = ?").bind(101).first()).toBeNull();

    // Foreign statement from another shim must fail
    const otherD1 = createD1Shim(db);
    await expect(d1.batch([otherD1.prepare("SELECT 1")])).rejects.toThrow(TypeError);
  });

  it("reports the changes and row id of a write with RETURNING, alone and in a batch", async () => {
    const db = trackClosable(await LibsqlDb.open(":memory:"));
    const d1 = createD1Shim(db);
    await d1.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");

    const inserted = await d1
      .prepare("INSERT INTO t (v) VALUES (?), (?) RETURNING id")
      .bind("a", "b")
      .all<{ id: number }>();
    expect(inserted.results).toEqual([{ id: 1 }, { id: 2 }]);
    expect(inserted.meta).toMatchObject({ changes: 2, rows_written: 2, last_row_id: 2, changed_db: true });

    const [updated, untouched, selected] = await d1.batch([
      d1.prepare("UPDATE t SET v = 'c' WHERE id = 1 RETURNING id"),
      d1.prepare("UPDATE t SET v = 'd' WHERE id = 9 RETURNING id"),
      d1.prepare("SELECT 'returning' AS word"),
    ]);
    expect(updated!.results).toEqual([{ id: 1 }]);
    expect(updated!.meta).toMatchObject({ changes: 1, changed_db: true });
    expect(untouched!.meta).toMatchObject({ changes: 0, changed_db: false });
    expect(selected!.results).toEqual([{ word: "returning" }]);
    expect(selected!.meta).toMatchObject({ changes: 0, changed_db: false });
  });

  it("reports a RETURNING write's row id past Number's safe range rather than failing the write", async () => {
    const db = trackClosable(await LibsqlDb.open(":memory:"));
    const d1 = createD1Shim(db);
    await d1.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    await d1.exec("INSERT INTO t VALUES (9007199254740993, 'a')");

    const alone = await d1.prepare("INSERT INTO t (v) VALUES ('b') RETURNING v").run();
    expect(alone.meta).toMatchObject({ changes: 1, last_row_id: 9007199254740994 });
    const [batched] = await d1.batch([d1.prepare("INSERT INTO t (v) VALUES ('c') RETURNING v")]);
    expect(batched!.results).toEqual([{ v: "c" }]);
    expect(batched!.meta.changes).toBe(1);
    expect(await d1.prepare("SELECT count(*) AS n FROM t").first("n")).toBe(3);
  });

  it("takes a remote database's own write counts for RETURNING, whose next query may reach another connection", async () => {
    const remote = await startCannedHranaServer();
    let db: LibsqlDb | undefined;
    try {
      db = await LibsqlDb.open(remote.url);
      const d1 = createD1Shim(db);

      const alone = await d1.prepare("INSERT INTO t (v) VALUES ('a') RETURNING id").run();
      expect(alone.meta).toMatchObject({ changes: 1, last_row_id: 7, changed_db: true });
      const [batched] = await d1.batch([d1.prepare("INSERT INTO t (v) VALUES ('b') RETURNING id")]);
      expect(batched!.meta).toMatchObject({ changes: 1, last_row_id: 7, changed_db: true });
      expect(remote.queries.filter((sql) => /changes\(\)/i.test(sql))).toEqual([]);
    } finally {
      await db?.close();
      await remote.close();
    }
  });

  it("falls back seamlessly on any generic NodeDb without DetailedSqlOps", async () => {
    const backing = trackClosable(await LibsqlDb.open(":memory:"));
    const runSpy = vi.fn((query: string, ...params: SqlValue[]) => backing.run(query, ...params));
    const genericDb: NodeDb = {
      all: <T = Record<string, unknown>>(query: string, ...params: SqlValue[]) =>
        backing.all<T>(query, ...params),
      run: runSpy,
      batch: (statements: SqlStatement[]) => backing.batch(statements),
    };

    const d1 = createD1Shim(genericDb);

    await applyD1Migrations(d1, [
      { name: "001_generic.sql", queries: ["CREATE TABLE g (id INT PRIMARY KEY, name TEXT)"] },
    ]);

    const execOut = await d1.exec(
      "INSERT INTO g VALUES (1, 'one'); INSERT INTO g VALUES (2, 'two');",
    );
    expect(execOut.count).toBe(2);
    expect(runSpy).toHaveBeenCalled();

    const allOut = await d1.prepare("SELECT id, name FROM g ORDER BY id").all();
    expect(allOut.results).toEqual([
      { id: 1, name: "one" },
      { id: 2, name: "two" },
    ]);
    expect(allOut.meta.rows_read).toBe(2);

    expect(await d1.prepare("SELECT id, name FROM g WHERE id = ?").bind(2).first("name")).toBe(
      "two",
    );
    expect(
      await d1.prepare("SELECT id, name FROM g ORDER BY id").raw({ columnNames: true }),
    ).toEqual([
      ["id", "name"],
      [1, "one"],
      [2, "two"],
    ]);
    expect(await d1.prepare("SELECT id, name FROM g ORDER BY id").raw()).toEqual([
      [1, "one"],
      [2, "two"],
    ]);

    expect(await d1.batch([])).toEqual([]);
    const batched = await d1.batch([
      d1.prepare("INSERT INTO g VALUES (?, ?)").bind(3, "three"),
      d1.prepare("SELECT name FROM g WHERE id = ?").bind(3),
    ]);
    expect(batched[1]?.results).toEqual([{ name: "three" }]);
    expect(batched[1]?.meta.rows_read).toBe(1);

    // Leading SQL comments / BOM in .run() still return rows on generic NodeDb fallback
    const commentedRun = await d1.prepare("-- line comment\nSELECT 1 AS x").run<{ x: number }>();
    expect(commentedRun.results).toEqual([{ x: 1 }]);
    expect(commentedRun.meta.rows_read).toBe(1);
    const blockCommentRun = await d1
      .prepare("/* block */ SELECT 2 AS x")
      .run<{ x: number }>();
    expect(blockCommentRun.results).toEqual([{ x: 2 }]);
    const bomRun = await d1.prepare("\uFEFFSELECT 3 AS x").run<{ x: number }>();
    expect(bomRun.results).toEqual([{ x: 3 }]);
    const combinedRun = await d1
      .prepare("\uFEFF  -- c1\r\n/* c2 */ WITH cte AS (SELECT 4 AS x) SELECT x FROM cte")
      .run<{ x: number }>();
    expect(combinedRun.results).toEqual([{ x: 4 }]);
    const semiRun = await d1.prepare("; SELECT 5 AS x").run<{ x: number }>();
    expect(semiRun.results).toEqual([{ x: 5 }]);
    const multiSemiRun = await d1
      .prepare(";; -- c\n; /* b */ SELECT 6 AS x")
      .run<{ x: number }>();
    expect(multiSemiRun.results).toEqual([{ x: 6 }]);

    // Binary params reject cleanly on generic NodeDb fallback
    await expect(
      d1.prepare("SELECT ?").bind(new Uint8Array([1, 2])).all(),
    ).rejects.toThrow(/D1_TYPE_ERROR/);

    // Generic NodeDb d1.batch([]) delegates to db.batch([]) so closed-DB errors propagate uniformly
    const batchSpy = vi.fn((statements: SqlStatement[]) => backing.batch(statements));
    const closedAwareGenericDb: NodeDb = {
      all: <T = Record<string, unknown>>(query: string, ...params: SqlValue[]) =>
        backing.all<T>(query, ...params),
      run: (query: string, ...params: SqlValue[]) => backing.run(query, ...params),
      batch: batchSpy,
    };
    const closedAwareD1 = createD1Shim(closedAwareGenericDb);
    expect(await closedAwareD1.batch([])).toEqual([]);
    expect(batchSpy).toHaveBeenCalledWith([]);
    await backing.close();
    await expect(closedAwareD1.batch([])).rejects.toThrow(/closed/i);
  });

  it("uses fast-path reset to wipe rows, sqlite_sequence, and FTS5 shadow tables while falling back cleanly on DDL and seed-row migrations", async () => {
    const dir = makeTempDir("fast-reset");
    const searchUrl = pathToFileURL(path.join(dir, "search.db")).href;

    const mainMigrations: D1Migration[] = [
      {
        name: "0001_init.sql",
        queries: [
          "CREATE TABLE parents (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)",
          "CREATE TABLE children (id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE, label TEXT NOT NULL)",
        ],
      },
      {
        name: "0002_backfill_empty.sql",
        queries: [
          "CREATE TABLE backfilled (id INTEGER PRIMARY KEY AUTOINCREMENT, val TEXT)",
          "INSERT INTO backfilled (val) SELECT name FROM parents",
        ],
      },
    ];
    const searchMigrations: D1Migration[] = [
      {
        name: "0001_fts.sql",
        queries: [
          "CREATE TABLE search_docs (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)",
          "CREATE VIRTUAL TABLE search_fts USING fts5(body)",
        ],
      },
    ];

    const handle = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        searchUrl,
        migrations: mainMigrations,
        searchMigrations,
        autoMigrate: true,
      }),
    );

    const initialMainSchemaVersion = Number(
      (await handle.mainDb.all<{ schema_version: number }>("PRAGMA schema_version"))[0]
        ?.schema_version,
    );
    const initialSearchSchemaVersion = Number(
      (await handle.searchDb.all<{ schema_version: number }>("PRAGMA schema_version"))[0]
        ?.schema_version,
    );

    // Populate user tables (including FK parent/child + AUTOINCREMENT + FTS5) and flip sticky pragmas.
    await handle.mainDb.run("INSERT INTO parents (name) VALUES (?)", "p1");
    await handle.mainDb.run("INSERT INTO children (parent_id, label) VALUES (?, ?)", 1, "c1");
    await handle.mainDb.run("PRAGMA query_only = ON");
    await handle.searchDb.run("INSERT INTO search_docs (body) VALUES (?)", "nebula");
    await handle.searchDb.run("INSERT INTO search_fts (rowid, body) VALUES (1, 'nebula')");

    // Routine reset takes fast-path (schema_version unchanged, rows & sqlite_sequence & FTS5 wiped, foreign_keys restored).
    await handle.reset();

    expect(
      (await handle.mainDb.all<{ schema_version: number }>("PRAGMA schema_version"))[0]
        ?.schema_version,
    ).toBe(initialMainSchemaVersion);
    expect(
      (await handle.searchDb.all<{ schema_version: number }>("PRAGMA schema_version"))[0]
        ?.schema_version,
    ).toBe(initialSearchSchemaVersion);
    expect(await handle.mainDb.all("SELECT * FROM parents")).toEqual([]);
    expect(await handle.mainDb.all("SELECT * FROM children")).toEqual([]);
    expect(await handle.searchDb.all("SELECT * FROM search_docs")).toEqual([]);
    expect(await handle.searchDb.all("SELECT * FROM search_fts")).toEqual([]);
    expect(await handle.searchDb.all("SELECT * FROM search_fts_content")).toEqual([]);
    expect((await handle.mainDb.all<{ query_only: number }>("PRAGMA query_only"))[0]?.query_only).toBe(
      0,
    );
    expect(
      (await handle.mainDb.all<{ foreign_keys: number }>("PRAGMA foreign_keys"))[0]?.foreign_keys,
    ).toBe(1);

    // AUTOINCREMENT sequence was reset to start at 1 again.
    await handle.mainDb.run("INSERT INTO parents (name) VALUES (?)", "after-fast-reset");
    expect(await handle.mainDb.all<{ id: number }>("SELECT id FROM parents")).toEqual([{ id: 1 }]);
    // FTS5 re-insert and MATCH work cleanly after fast-path wipe.
    await handle.searchDb.run("INSERT INTO search_fts (rowid, body) VALUES (1, 'quasar')");
    expect(
      await handle.searchDb.all<{ body: string }>("SELECT body FROM search_fts WHERE search_fts MATCH 'quasar'"),
    ).toEqual([{ body: "quasar" }]);

    // Mutate schema via DDL on mainDb -> must detect schema_version change and fall back to full rebuild.
    await handle.mainDb.run("CREATE TABLE extra_temp_ddl (x INTEGER)");
    await handle.mainDb.run("INSERT INTO extra_temp_ddl VALUES (99)");
    await handle.reset();
    expect(
      await handle.mainDb.all(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'extra_temp_ddl'",
      ),
    ).toEqual([]);
    expect(await handle.mainDb.all("SELECT * FROM parents")).toEqual([]);

    // Custom migrations that populate seed rows MUST bypass fast-path and restore seed rows on reset().
    const seededHandle = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        migrations: [
          {
            name: "0001_seed.sql",
            queries: [
              "CREATE TABLE settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
              "INSERT INTO settings (k, v) VALUES ('theme', 'warm')",
            ],
          },
        ],
        autoMigrate: true,
      }),
    );
    await seededHandle.mainDb.run("UPDATE settings SET v = 'cold' WHERE k = 'theme'");
    await seededHandle.mainDb.run("INSERT INTO settings (k, v) VALUES ('extra', '1')");
    await seededHandle.reset();
    expect(await seededHandle.mainDb.all("SELECT k, v FROM settings ORDER BY k")).toEqual([
      { k: "theme", v: "warm" },
    ]);
  });

  it("recovers :memory: DBs after EXPLAIN QUERY PLAN UPDATE on reset() and executes multi-statement SQL in d1.prepare()", async () => {
    const handle = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        migrations: [
          {
            name: "0001_items.sql",
            queries: [
              "CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL)",
            ],
          },
        ],
        autoMigrate: true,
      }),
    );

    // Multi-statement SQL passed to d1.prepare().all() executes every statement in order (D1 parity).
    const multiOut = await handle.d1
      .prepare(
        "CREATE TABLE IF NOT EXISTS extra_notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO extra_notes (id, body) VALUES (1, 'one'), (2, 'two'); SELECT body FROM extra_notes ORDER BY id;",
      )
      .all<{ body: string }>();
    expect(multiOut.results).toEqual([{ body: "one" }, { body: "two" }]);

    // EXPLAIN QUERY PLAN UPDATE on :memory: leaks an unfinalized statement in @libsql/client;
    // reset() must fall back to reconnect so subsequent batch() transactions never fail with SQLITE_BUSY.
    const plan = await handle.d1
      .prepare("EXPLAIN QUERY PLAN UPDATE items SET label = ? WHERE id = ?")
      .bind("x", 1)
      .all();
    expect(plan.results.length).toBeGreaterThan(0);

    await handle.reset();
    await handle.mainDb.batch([{ query: "INSERT INTO items (label) VALUES (?)", params: ["fresh"] }]);
    expect(await handle.mainDb.all<{ label: string }>("SELECT label FROM items")).toEqual([
      { label: "fresh" },
    ]);
  });

  it("rejects multi-statement SQL with bound params in prepare() and multi-statement SQL in batch() without dropping statements", async () => {
    const db = trackClosable(await LibsqlDb.open(":memory:"));
    const d1 = createD1Shim(db);
    await d1.exec("CREATE TABLE t (v TEXT NOT NULL)");

    // Multi-statement prepare() with bound parameters must reject across all execution methods.
    await expect(
      d1.prepare("INSERT INTO t VALUES (?); SELECT 'from_second' AS tag").bind("p1").all(),
    ).rejects.toThrow(/D1_ERROR.*Multi-statement/i);
    await expect(
      d1.prepare("INSERT INTO t VALUES (?); INSERT INTO t VALUES (?)").bind("b1", "b2").run(),
    ).rejects.toThrow(/D1_ERROR.*Multi-statement/i);
    await expect(
      d1.prepare("SELECT ? AS x; INSERT INTO t VALUES ('dropped?')").bind("hi").first(),
    ).rejects.toThrow(/D1_ERROR.*Multi-statement/i);
    await expect(
      d1.prepare("INSERT INTO t VALUES ('first'); INSERT INTO t VALUES (?)").bind("second").raw(),
    ).rejects.toThrow(/D1_ERROR.*Multi-statement/i);

    // Multi-statement prepare() passed to d1.batch() must also reject before executing anything.
    await expect(
      d1.batch([d1.prepare("INSERT INTO t VALUES ('a'); INSERT INTO t VALUES ('b')")]),
    ).rejects.toThrow(/D1_ERROR.*Multi-statement/i);
    expect((await d1.prepare("SELECT v FROM t").all()).results).toEqual([]);

    // Single-statement SQL with trailing semicolon and bound params continues working in prepare() and batch().
    await d1.prepare("INSERT INTO t VALUES (?);").bind("single-semi").run();
    expect(await d1.prepare("SELECT v FROM t WHERE v = ?;").bind("single-semi").first()).toEqual({
      v: "single-semi",
    });
    const batchOut = await d1.batch([
      d1.prepare("INSERT INTO t VALUES (?);").bind("batched-semi"),
      d1.prepare("SELECT v FROM t WHERE v = ?;").bind("batched-semi"),
    ]);
    expect(batchOut[1]?.results).toEqual([{ v: "batched-semi" }]);

    // Unparameterized multi-statement SQL continues working across all(), run(), first(), and raw().
    const multiAll = await d1
      .prepare("INSERT INTO t VALUES ('m1'); SELECT v FROM t WHERE v = 'm1';")
      .all<{ v: string }>();
    expect(multiAll.results).toEqual([{ v: "m1" }]);
    const multiRun = await d1
      .prepare("INSERT INTO t VALUES ('m2'); INSERT INTO t VALUES ('m3');")
      .run();
    expect(multiRun.success).toBe(true);
    expect(
      await d1.prepare("INSERT INTO t VALUES ('m4'); SELECT v FROM t WHERE v = 'm4'").first("v"),
    ).toBe("m4");
    expect(
      await d1.prepare("INSERT INTO t VALUES ('m5'); SELECT v FROM t WHERE v = 'm5'").raw(),
    ).toEqual([["m5"]]);
  });

  it("runs a multi-statement prepare() all or nothing, as batch() does, so a failing statement undoes those before it", async () => {
    const db = trackClosable(await LibsqlDb.open(":memory:"));
    const d1 = createD1Shim(db);
    await d1.exec("CREATE TABLE t (v TEXT NOT NULL)");

    const failing = (label: string) =>
      d1.prepare(`INSERT INTO t VALUES ('${label}'); INSERT INTO t VALUES (NULL)`);
    await expect(failing("run").run()).rejects.toThrow(/NOT NULL/);
    await expect(failing("all").all()).rejects.toThrow(/NOT NULL/);
    await expect(failing("first").first()).rejects.toThrow(/NOT NULL/);
    await expect(failing("raw").raw()).rejects.toThrow(/NOT NULL/);
    expect((await d1.prepare("SELECT v FROM t").all()).results).toEqual([]);

    const made = await d1.prepare("INSERT INTO t VALUES ('a'); INSERT INTO t VALUES ('b')").run();
    expect(made.meta.last_row_id).toBe(2);
    expect((await d1.prepare("SELECT v FROM t ORDER BY v").raw()).flat()).toEqual(["a", "b"]);
  });

  it("excludes only true SQLite shadow tables via PRAGMA table_list so <vtable>_* regular tables wipe and restore seeds cleanly", async () => {
    // (a) Regular table prefixed with virtual table name (`docs_meta` alongside FTS5 `docs`) must be wiped on fast-path reset.
    const handle = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        migrations: [
          {
            name: "0001_vtab_prefix.sql",
            queries: [
              "CREATE VIRTUAL TABLE docs USING fts5(body)",
              "CREATE TABLE docs_meta (id INTEGER PRIMARY KEY, note TEXT NOT NULL)",
            ],
          },
        ],
        autoMigrate: true,
      }),
    );

    const initialSchemaVersion = Number(
      (await handle.mainDb.all<{ schema_version: number }>("PRAGMA schema_version"))[0]
        ?.schema_version,
    );
    await handle.mainDb.run("INSERT INTO docs (rowid, body) VALUES (1, 'hello world')");
    await handle.mainDb.run("INSERT INTO docs_meta (id, note) VALUES (1, 'must be wiped')");

    await handle.reset();

    expect(
      (await handle.mainDb.all<{ schema_version: number }>("PRAGMA schema_version"))[0]
        ?.schema_version,
    ).toBe(initialSchemaVersion);
    expect(await handle.mainDb.all("SELECT * FROM docs")).toEqual([]);
    expect(await handle.mainDb.all("SELECT * FROM docs_meta")).toEqual([]);

    // (b) Migration seeding a row into `docs_meta` must skip fast-path and restore the seed row across reset().
    const seeded = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        migrations: [
          {
            name: "0001_vtab_prefix_seed.sql",
            queries: [
              "CREATE VIRTUAL TABLE docs USING fts5(body)",
              "CREATE TABLE docs_meta (id INTEGER PRIMARY KEY, note TEXT NOT NULL)",
              "INSERT INTO docs_meta (id, note) VALUES (1, 'seed-note')",
            ],
          },
        ],
        autoMigrate: true,
      }),
    );

    await seeded.mainDb.run("INSERT INTO docs (rowid, body) VALUES (1, 'transient')");
    await seeded.mainDb.run("UPDATE docs_meta SET note = 'mutated' WHERE id = 1");
    await seeded.mainDb.run("INSERT INTO docs_meta (id, note) VALUES (2, 'extra')");

    await seeded.reset();

    expect(await seeded.mainDb.all("SELECT * FROM docs")).toEqual([]);
    expect(await seeded.mainDb.all("SELECT id, note FROM docs_meta ORDER BY id")).toEqual([
      { id: 1, note: "seed-note" },
    ]);
  });

  it("wipes user tables whose names only look like SQLite's own (sqliteCache) on reset()", async () => {
    const handle = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        migrations: [
          { name: "0001_cache.sql", queries: ["CREATE TABLE sqliteCache (id INTEGER PRIMARY KEY)"] },
        ],
        autoMigrate: true,
      }),
    );

    // The fast path empties the migration's own table.
    await handle.mainDb.run("INSERT INTO sqliteCache (id) VALUES (1)");
    await handle.reset();
    expect(await handle.mainDb.all("SELECT * FROM sqliteCache")).toEqual([]);

    // The full rebuild drops a table made since, and makes the migration's afresh.
    await handle.mainDb.run("CREATE TABLE sqliteLater (id INTEGER PRIMARY KEY)");
    await handle.mainDb.run("INSERT INTO sqliteCache (id) VALUES (2)");
    await handle.reset();
    expect(
      await handle.mainDb.all("SELECT name FROM sqlite_master WHERE name = 'sqliteLater'"),
    ).toEqual([]);
    expect(await handle.mainDb.all("SELECT * FROM sqliteCache")).toEqual([]);
  });

  it("rebuilds a database that held more than its migrations make on its first reset()", async () => {
    const url = pathToFileURL(path.join(makeTempDir("preexisting"), "main.db")).href;
    const migrations = [{ name: "0001_t.sql", queries: ["CREATE TABLE t (id INTEGER PRIMARY KEY)"] }];
    const first = await createLibsqlDbDriver({ url, migrations, autoMigrate: true });
    await first.mainDb.run("CREATE TABLE untracked (id INTEGER PRIMARY KEY)");
    await first.mainDb.run("ALTER TABLE t ADD COLUMN extra TEXT");
    await first.close();

    // Every migration is recorded already, so none runs, and the database is empty.
    const handle = trackClosable(await createLibsqlDbDriver({ url, migrations, autoMigrate: true }));
    await handle.reset();

    expect(
      await handle.mainDb.all("SELECT name FROM sqlite_master WHERE name = 'untracked'"),
    ).toEqual([]);
    expect(
      (await handle.mainDb.all<{ name: string }>("PRAGMA table_info(t)")).map((column) => column.name),
    ).toEqual(["id"]);
  });

  it("detects d1_migrations id and sqlite_sequence.seq drift and restores exact migration ids on reset()", async () => {
    const handle = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        migrations: [
          { name: "0001_a.sql", queries: ["CREATE TABLE a (id INTEGER PRIMARY KEY)"] },
          { name: "0002_b.sql", queries: ["CREATE TABLE b (id INTEGER PRIMARY KEY)"] },
        ],
        autoMigrate: true,
      }),
    );

    // Delete last migration row and re-insert with the same name -> id and sqlite_sequence.seq both drift from 2 to 3.
    const lastRows = await handle.mainDb.all<{ id: number; name: string }>(
      "SELECT id, name FROM d1_migrations ORDER BY id DESC LIMIT 1",
    );
    const last = lastRows[0]!;
    expect(last).toEqual({ id: 2, name: "0002_b.sql" });

    await handle.mainDb.run("DELETE FROM d1_migrations WHERE id = ?", last.id);
    await handle.mainDb.run("INSERT INTO d1_migrations (name) VALUES (?)", last.name);
    expect(
      (await handle.mainDb.all<{ max_id: number }>("SELECT MAX(id) AS max_id FROM d1_migrations"))[0]
        ?.max_id,
    ).toBe(3);

    await handle.reset();

    expect(
      (await handle.mainDb.all<{ max_id: number }>("SELECT MAX(id) AS max_id FROM d1_migrations"))[0]
        ?.max_id,
    ).toBe(2);
    expect(
      (
        await handle.mainDb.all<{ seq: number }>(
          "SELECT seq FROM sqlite_sequence WHERE name = 'd1_migrations'",
        )
      )[0]?.seq,
    ).toBe(2);

    // Even if id is forced back to 2 while sqlite_sequence.seq drifts to 9, reset() must still restore seq = 2.
    await handle.mainDb.run("UPDATE sqlite_sequence SET seq = 9 WHERE name = 'd1_migrations'");
    await handle.reset();
    expect(
      (
        await handle.mainDb.all<{ seq: number }>(
          "SELECT seq FROM sqlite_sequence WHERE name = 'd1_migrations'",
        )
      )[0]?.seq,
    ).toBe(2);
  });

  it("restores file/memory connection PRAGMAs across reset() and marks :memory: EXPLAIN uniformly across exec and batch", async () => {
    const dir = makeTempDir("pragma-reset");
    const persistentUrl = pathToFileURL(path.join(dir, "persistent.db")).href;
    const migrations: D1Migration[] = [
      {
        name: "0001_items.sql",
        queries: ["CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL)"],
      },
    ];

    const fileHandle = trackClosable(
      await createLibsqlDbDriver({
        url: persistentUrl,
        migrations,
        autoMigrate: true,
      }),
    );

    const initialSync = Number(
      (await fileHandle.mainDb.all<{ synchronous: number }>("PRAGMA synchronous"))[0]?.synchronous,
    );
    expect(initialSync).toBeGreaterThan(0);
    expect(
      String(
        (await fileHandle.mainDb.all<{ journal_mode: string }>("PRAGMA journal_mode"))[0]
          ?.journal_mode ?? "",
      ).toLowerCase(),
    ).toBe("wal");

    // Fast-path reset restores persistent `synchronous` and `reverse_unordered_selects`.
    const beforeFastSchemaVersion = Number(
      (await fileHandle.mainDb.all<{ schema_version: number }>("PRAGMA schema_version"))[0]
        ?.schema_version,
    );
    await fileHandle.mainDb.run("PRAGMA synchronous = OFF");
    await fileHandle.mainDb.run("PRAGMA reverse_unordered_selects = ON");
    await fileHandle.reset();
    expect(
      (await fileHandle.mainDb.all<{ schema_version: number }>("PRAGMA schema_version"))[0]
        ?.schema_version,
    ).toBe(beforeFastSchemaVersion);
    expect(
      Number(
        (await fileHandle.mainDb.all<{ synchronous: number }>("PRAGMA synchronous"))[0]
          ?.synchronous,
      ),
    ).toBe(initialSync);
    expect(
      Number(
        (
          await fileHandle.mainDb.all<{ reverse_unordered_selects: number }>(
            "PRAGMA reverse_unordered_selects",
          )
        )[0]?.reverse_unordered_selects,
      ),
    ).toBe(0);

    // Changing journal_mode away from WAL on a persistent file DB forces fallback and restores WAL + synchronous + reverse_unordered_selects.
    await fileHandle.mainDb.run("PRAGMA journal_mode = DELETE");
    await fileHandle.mainDb.run("PRAGMA synchronous = OFF");
    await fileHandle.mainDb.run("PRAGMA reverse_unordered_selects = ON");
    await fileHandle.reset();
    expect(
      String(
        (await fileHandle.mainDb.all<{ journal_mode: string }>("PRAGMA journal_mode"))[0]
          ?.journal_mode ?? "",
      ).toLowerCase(),
    ).toBe("wal");
    expect(
      Number(
        (await fileHandle.mainDb.all<{ synchronous: number }>("PRAGMA synchronous"))[0]
          ?.synchronous,
      ),
    ).toBe(initialSync);
    expect(
      Number(
        (
          await fileHandle.mainDb.all<{ reverse_unordered_selects: number }>(
            "PRAGMA reverse_unordered_selects",
          )
        )[0]?.reverse_unordered_selects,
      ),
    ).toBe(0);

    // On :memory:, locking_mode = EXCLUSIVE and reverse_unordered_selects = ON both reset cleanly,
    // and EXPLAIN via d1.exec(), mainDb.batch(), and d1.batch() all flag reconnect uniformly.
    const memHandle = trackClosable(
      await createLibsqlDbDriver({
        url: ":memory:",
        migrations,
        autoMigrate: true,
      }),
    );

    await memHandle.mainDb.run("PRAGMA locking_mode = EXCLUSIVE");
    await memHandle.mainDb.run("PRAGMA reverse_unordered_selects = ON");
    await memHandle.reset();
    expect(
      String(
        (await memHandle.mainDb.all<{ locking_mode: string }>("PRAGMA locking_mode"))[0]
          ?.locking_mode ?? "",
      ).toLowerCase(),
    ).toBe("normal");
    expect(
      Number(
        (
          await memHandle.mainDb.all<{ reverse_unordered_selects: number }>(
            "PRAGMA reverse_unordered_selects",
          )
        )[0]?.reverse_unordered_selects,
      ),
    ).toBe(0);

    // EXPLAIN DELETE via d1.exec() on :memory: sets #needsExplainReconnect so reset() reconnects cleanly.
    await memHandle.mainDb.run("PRAGMA user_version = 77");
    await memHandle.d1.exec("EXPLAIN DELETE FROM items");
    await memHandle.reset();
    expect(
      Number(
        (await memHandle.mainDb.all<{ user_version: number }>("PRAGMA user_version"))[0]
          ?.user_version,
      ),
    ).toBe(0);
    await memHandle.mainDb.batch([
      { query: "INSERT INTO items (label) VALUES (?)", params: ["post-exec-explain"] },
    ]);
    expect(await memHandle.mainDb.all<{ label: string }>("SELECT label FROM items")).toEqual([
      { label: "post-exec-explain" },
    ]);

    // EXPLAIN via mainDb.batch() and d1.batch() on :memory: also flag reconnect cleanly.
    await memHandle.mainDb.run("PRAGMA user_version = 88");
    await memHandle.mainDb.batch([{ query: "EXPLAIN SELECT 1", params: [] }]);
    await memHandle.reset();
    expect(
      Number(
        (await memHandle.mainDb.all<{ user_version: number }>("PRAGMA user_version"))[0]
          ?.user_version,
      ),
    ).toBe(0);

    await memHandle.mainDb.run("PRAGMA user_version = 99");
    await memHandle.d1.batch([memHandle.d1.prepare("EXPLAIN SELECT 1")]);
    await memHandle.reset();
    expect(
      Number(
        (await memHandle.mainDb.all<{ user_version: number }>("PRAGMA user_version"))[0]
          ?.user_version,
      ),
    ).toBe(0);
  });

  it("shares SQLite WAL bridge and D1 detailedOpsByDb across vi.resetModules() without split-WAL data loss or binary/meta degradation (R3-C2-1)", async () => {
    const dir = makeTempDir("r3-c2-1-wal-d1-reload");
    const dbPath = path.join(dir, "wal-bridge.db");
    const dbUrl = pathToFileURL(dbPath).href;

    const libsql = trackClosable(await LibsqlDb.open(dbUrl));
    await libsql.run("CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT, payload BLOB)");
    await libsql.run("INSERT INTO items (label) VALUES (?)", "row-1-libsql");

    // Reload modules while pre-reload LibsqlDb holds the file DB open in WAL mode.
    vi.resetModules();
    const reloadedSqlStorage = await import("./sql-storage.ts");
    const reloadedMigrations = await import("./migrations.ts");
    const reloadedD1 = await import("./d1-shim.ts");

    // 1. Companion detailedOpsByDb check: post-reload createD1Shim(preReloadLibsqlDb) keeps
    //    binary Uint8Array bindings, accurate rows_written/last_row_id, and 0-row columnNames.
    const crossD1 = reloadedD1.createD1Shim(libsql);
    const binPayload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const insertRes = await crossD1
      .prepare("INSERT INTO items (label, payload) VALUES (?, ?)")
      .bind("row-bin-d1", binPayload)
      .run();
    expect(insertRes.success).toBe(true);
    expect(insertRes.meta.rows_written).toBe(1);
    expect(insertRes.meta.last_row_id).toBe(2);

    const readBack = await crossD1
      .prepare("SELECT payload FROM items WHERE label = ?")
      .bind("row-bin-d1")
      .first<{ payload: Uint8Array | ArrayBuffer }>();
    const readBytes =
      readBack?.payload instanceof Uint8Array
        ? [...readBack.payload]
        : readBack?.payload instanceof ArrayBuffer
          ? [...new Uint8Array(readBack.payload)]
          : [];
    expect(readBytes).toEqual([0xde, 0xad, 0xbe, 0xef]);

    const zeroRowRaw = await crossD1
      .prepare("SELECT id, label, payload FROM items WHERE 1 = 0")
      .raw({ columnNames: true });
    expect(zeroRowRaw).toEqual([["id", "label", "payload"]]);

    // 2. Shared WAL bridge check: closing post-reload sync1 while pre-reload libsql is open
    //    must preserve -wal/-shm sidecars so subsequent libsql & sync2 writes never split WAL.
    expect(reloadedMigrations.shouldPreserveWalSidecars(dbPath)).toBe(true);

    const sync1 = reloadedSqlStorage.createSyncSqlStorage({ filename: dbPath, wal: true });
    try {
      sync1.exec("INSERT INTO items (label) VALUES (?)", "row-2-sync1");
    } finally {
      sync1.close?.();
    }

    expect(reloadedMigrations.shouldPreserveWalSidecars(dbPath)).toBe(true);
    expect(existsSync(`${dbPath}-wal`)).toBe(true);
    expect(existsSync(`${dbPath}-shm`)).toBe(true);

    // Live pre-reload libsql writes to the intact shared WAL.
    await libsql.run("INSERT INTO items (label) VALUES (?)", "row-3-libsql");

    // Fresh post-reload sync2 sees all prior committed rows (including row-3-libsql) and appends row-4-sync2.
    const sync2 = reloadedSqlStorage.createSyncSqlStorage({ filename: dbPath, wal: true });
    try {
      const seenBeforeInsert = sync2
        .exec<{ label: string }>("SELECT label FROM items ORDER BY id")
        .toArray()
        .map((r) => r.label);
      expect(seenBeforeInsert).toEqual(["row-1-libsql", "row-bin-d1", "row-2-sync1", "row-3-libsql"]);
      sync2.exec("INSERT INTO items (label) VALUES (?)", "row-4-sync2");
    } finally {
      sync2.close?.();
    }

    // Closing the final live handle cleanly detaches WAL & removes sidecars without losing row-4-sync2.
    await libsql.close();
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    const verifyDb = trackClosable(await LibsqlDb.open(dbUrl));
    const finalLabels = (
      await verifyDb.all<{ label: string }>("SELECT label FROM items ORDER BY id")
    ).map((r) => r.label);
    expect(finalLabels).toEqual([
      "row-1-libsql",
      "row-bin-d1",
      "row-2-sync1",
      "row-3-libsql",
      "row-4-sync2",
    ]);
    await verifyDb.close();
  });
});
