import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createLibsqlDbDriver, LibsqlDb } from "./db-driver.ts";
import { readMigrationsFromDir } from "./migrations.ts";
import { createSyncSqlStorage } from "./sql-storage.ts";
import type { D1Migration, NodeSyncSqlStorage, SqlStorageValue } from "./types.ts";

const SEARCH_MIGRATIONS_DIR = path.resolve(import.meta.dirname, "../../worker/search-migrations");

const EXPECTED_SEARCH_TABLES = [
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

let realSearchMigrations: D1Migration[] = [];
let rawSearchSqlFiles: Array<{ name: string; sql: string }> = [];

const syncStorages: NodeSyncSqlStorage[] = [];
const asyncClosables: Array<{ close(): Promise<void> }> = [];
const createdTempDirs: string[] = [];

function trackSync(storage: NodeSyncSqlStorage): NodeSyncSqlStorage {
  syncStorages.push(storage);
  return storage;
}

function trackAsync<T extends { close(): Promise<void> }>(item: T): T {
  asyncClosables.push(item);
  return item;
}

function makeTempDir(label = "sql"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `ember-node-host-m2-${label}-`));
  createdTempDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  realSearchMigrations = await readMigrationsFromDir(SEARCH_MIGRATIONS_DIR);
  rawSearchSqlFiles = realSearchMigrations.map((m) => ({
    name: m.name,
    sql: readFileSync(path.join(SEARCH_MIGRATIONS_DIR, m.name), "utf8"),
  }));
});

afterEach(async () => {
  while (syncStorages.length > 0) {
    syncStorages.pop()!.close?.();
  }
  while (asyncClosables.length > 0) {
    await asyncClosables.pop()!.close();
  }
  while (createdTempDirs.length > 0) {
    rmSync(createdTempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("createSyncSqlStorage cursor & query semantics", () => {
  it("supports single-pass cursor iteration, toArray, one, raw, duplicate columns, and worker rowsOf", () => {
    const sql = trackSync(createSyncSqlStorage());
    sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)");
    sql.exec("INSERT INTO items (id, name) VALUES (1, 'a'), (2, 'b'), (3, 'c')");

    expect(sql.databaseSize).toBeGreaterThan(0);

    // Single-pass exhaustion across next(), raw(), and toArray()
    const cursor = sql.exec<{ id: number; name: string }>("SELECT id, name FROM items ORDER BY id");
    expect(cursor.columnNames).toEqual(["id", "name"]);
    // Defensive copy check on columnNames
    const colsCopy = cursor.columnNames;
    colsCopy.push("mutated");
    expect(cursor.columnNames).toEqual(["id", "name"]);

    expect(cursor.rowsRead).toBe(3);
    expect(cursor.rowsWritten).toBe(0);
    expect(cursor.next()).toEqual({ done: false, value: { id: 1, name: "a" } });
    expect(cursor.raw().next()).toEqual({ done: false, value: [2, "b"] });
    expect(cursor.toArray()).toEqual([{ id: 3, name: "c" }]);
    expect(cursor.toArray()).toEqual([]);
    expect(cursor.next()).toEqual({ done: true, value: undefined });

    // for..of iteration
    const collected = [...sql.exec<{ id: number }>("SELECT id FROM items ORDER BY id")];
    expect(collected).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);

    // one(): exact 1 row succeeds; 0 and >1 throw
    expect(sql.exec<{ name: string }>("SELECT name FROM items WHERE id = ?", 2).one()).toEqual({
      name: "b",
    });
    expect(() => sql.exec("SELECT name FROM items WHERE id = ?", 999).one()).toThrow(
      /no results/i,
    );
    const multi = sql.exec("SELECT id FROM items");
    expect(() => multi.one()).toThrow(/multiple results/i);
    expect(multi.toArray()).toEqual([]);

    // Duplicate column names: raw() preserves both, toArray() is last-column-wins with Object.prototype
    const dupCursor = sql.exec("SELECT 1 AS a, 2 AS a, 3 AS \"__proto__\"");
    expect(dupCursor.columnNames).toEqual(["a", "a", "__proto__"]);
    expect([...dupCursor.raw()]).toEqual([[1, 2, 3]]);

    const dupObj = sql.exec('SELECT 1 AS a, 2 AS a, 3 AS "__proto__"').one();
    expect(Object.getPrototypeOf(dupObj)).toBe(Object.prototype);
    expect(dupObj["a"]).toBe(2);
    expect(Object.getOwnPropertyDescriptor(dupObj, "__proto__")?.value).toBe(3);

    // Worker `rowsOf` compatibility (apps/worker/src/db.ts:51-60)
    const workerCursor = sql.exec("SELECT 10 AS x, 20 AS x, 'ok' AS label");
    const names = workerCursor.columnNames;
    const rows: Record<string, SqlStorageValue>[] = [];
    for (const values of workerCursor.raw()) {
      const row: Record<string, SqlStorageValue> = {};
      for (let i = 0; i < names.length; i++) {
        row[names[i]!] = values[i]!;
      }
      rows.push(row);
    }
    expect(rows).toEqual([{ x: 20, label: "ok" }]);

    // vi.spyOn(sql, "exec") compatibility (apps/worker/test/search.test.ts:434, 1003)
    const spy = vi.spyOn(sql, "exec");
    sql.exec("SELECT 1");
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("normalizes all input parameters and returns detached ArrayBuffer BLOBs", () => {
    const sql = trackSync(createSyncSqlStorage());
    sql.exec("CREATE TABLE blobs (id INTEGER PRIMARY KEY, label TEXT, num INTEGER, data BLOB)");

    const backing = new Uint8Array([0, 10, 20, 30, 40]);
    const sub = backing.subarray(1, 4); // [10, 20, 30]
    const crossRealmBuf = vm.runInNewContext("new Uint8Array([7, 8, 9]).buffer") as ArrayBuffer;
    const dv = new DataView(new Uint8Array([99, 100, 101]).buffer, 1, 2); // [100, 101]
    const nodeBuf = Buffer.from([5, 6]);

    sql.exec(
      "INSERT INTO blobs (id, label, num, data) VALUES (?, ?, ?, ?)",
      1,
      undefined, // normalizes to null
      Number.MAX_SAFE_INTEGER,
      sub,
    );
    sql.exec("INSERT INTO blobs (id, label, num, data) VALUES (?1, ?2, ?1, ?3)", 2, "cr", crossRealmBuf);
    sql.exec("INSERT INTO blobs (id, label, num, data) VALUES (?, ?, ?, ?)", 3, "dv", 3n, dv);
    sql.exec("INSERT INTO blobs (id, label, num, data) VALUES (?, ?, ?, ?)", 4, null, 0, nodeBuf);

    const rows = sql
      .exec<{ id: number; label: string | null; num: number; data: ArrayBuffer }>(
        "SELECT id, label, num, data FROM blobs ORDER BY id",
      )
      .toArray();

    expect(rows[0]?.label).toBeNull();
    expect(rows[0]?.num).toBe(Number.MAX_SAFE_INTEGER);
    expect(rows[0]?.data).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(rows[0]!.data))).toEqual([10, 20, 30]);

    // Mutate returned ArrayBuffer to verify subsequent queries return untouched detached copies
    new Uint8Array(rows[0]!.data)[0] = 255;
    const refetch = sql.exec<{ data: ArrayBuffer }>("SELECT data FROM blobs WHERE id = 1").one();
    expect(Array.from(new Uint8Array(refetch.data))).toEqual([10, 20, 30]);

    expect(rows[1]?.num).toBe(2);
    expect(Array.from(new Uint8Array(rows[1]!.data))).toEqual([7, 8, 9]);
    expect(rows[2]?.num).toBe(3);
    expect(Array.from(new Uint8Array(rows[2]!.data))).toEqual([100, 101]);
    expect(Array.from(new Uint8Array(rows[3]!.data))).toEqual([5, 6]);

    // Unsupported parameter types throw TypeError
    expect(() => sql.exec("SELECT ?", true)).toThrow(TypeError);
    expect(() => sql.exec("SELECT ?", { a: 1 })).toThrow(TypeError);
    expect(() => sql.exec("SELECT ?", Symbol("bad"))).toThrow(TypeError);

    // 0-byte BLOBs (all ArrayBuffer / view / Buffer / cross-realm variants) MUST bind as
    // genuine 0-byte BLOBs (never SQL NULL), even on BLOB NOT NULL columns.
    sql.exec("CREATE TABLE empty_blobs (id INTEGER PRIMARY KEY, b BLOB NOT NULL)");
    const emptyInputs: unknown[] = [
      new ArrayBuffer(0),
      new Uint8Array(0),
      new DataView(new ArrayBuffer(0)),
      Buffer.alloc(0),
      vm.runInNewContext("new ArrayBuffer(0)"),
      vm.runInNewContext("new Uint8Array(0)"),
    ];
    for (let i = 0; i < emptyInputs.length; i++) {
      sql.exec("INSERT INTO empty_blobs (id, b) VALUES (?, ?)", i + 1, emptyInputs[i]);
    }
    const emptyRows = sql
      .exec<{ id: number; b: ArrayBuffer; tb: string; lb: number }>(
        "SELECT id, b, typeof(b) AS tb, length(b) AS lb FROM empty_blobs ORDER BY id",
      )
      .toArray();
    expect(emptyRows).toHaveLength(emptyInputs.length);
    for (const row of emptyRows) {
      expect(row.tb).toBe("blob");
      expect(row.lb).toBe(0);
      expect(row.b).toBeInstanceOf(ArrayBuffer);
      expect(row.b.byteLength).toBe(0);
    }

    // Detached ArrayBuffers and views over detached ArrayBuffers must still throw TypeError.
    const detachedAb = new ArrayBuffer(4);
    const detachedU8 = new Uint8Array(detachedAb);
    const detachedDv = new DataView(detachedAb);
    structuredClone(detachedAb, { transfer: [detachedAb] });
    expect(() => sql.exec("SELECT ?", detachedAb)).toThrow(TypeError);
    expect(() => sql.exec("SELECT ?", detachedU8)).toThrow(TypeError);
    expect(() => sql.exec("SELECT ?", detachedDv)).toThrow(TypeError);
  });

  it("returns 64-bit integers past Number's safe range as numbers, as Cloudflare does", () => {
    const sql = trackSync(createSyncSqlStorage());
    sql.exec("CREATE TABLE big (n INTEGER)");
    sql.exec("INSERT INTO big (n) VALUES (?), (9223372036854775807)", 9007199254740993n);

    expect(sql.exec<{ n: number }>("SELECT n FROM big").toArray()).toEqual([
      { n: 9007199254740992 },
      { n: 9223372036854775807 },
    ]);
    expect([...sql.exec("SELECT ? AS n", -9007199254740993n).raw()]).toEqual([[-9007199254740992]]);
  });

  it("computes accurate rowsWritten via total_changes() delta without stale bleed-over and enforces FKs", () => {
    const sql = trackSync(createSyncSqlStorage());

    expect(sql.exec("CREATE TABLE parent (id INTEGER PRIMARY KEY)").rowsWritten).toBe(0);
    expect(
      sql.exec(
        "CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id) ON DELETE CASCADE)",
      ).rowsWritten,
    ).toBe(0);

    expect(sql.exec("INSERT INTO parent VALUES (1), (2)").rowsWritten).toBe(2);
    // DDL/PRAGMA/SELECT immediately after INSERT must report 0 (no stale changes bleed-over!)
    expect(sql.exec("CREATE TABLE unrelated (x INT)").rowsWritten).toBe(0);
    expect(sql.exec("PRAGMA foreign_keys = ON").rowsWritten).toBe(0);
    expect(sql.exec("SELECT * FROM parent").rowsWritten).toBe(0);

    // INSERT ... RETURNING reports both rowsRead and rowsWritten accurately
    const ret = sql.exec<{ id: number }>("INSERT INTO parent VALUES (3) RETURNING id");
    expect(ret.rowsRead).toBe(1);
    expect(ret.rowsWritten).toBe(1);
    expect(ret.toArray()).toEqual([{ id: 3 }]);

    expect(sql.exec("DELETE FROM parent WHERE id = 999").rowsWritten).toBe(0);

    // Foreign key enforcement + ON DELETE CASCADE
    expect(() => sql.exec("INSERT INTO child VALUES (1, 999)")).toThrow(
      /FOREIGN KEY constraint failed/i,
    );
    expect(sql.exec("INSERT INTO child VALUES (10, 1)").rowsWritten).toBe(1);
    sql.exec("DELETE FROM parent WHERE id = 1");
    expect(sql.exec("SELECT * FROM child").toArray()).toEqual([]);
  });

  it("handles empty/comment SQL, multi-statement SQL, triggers, and all 7 real search-migrations", () => {
    const sql = trackSync(createSyncSqlStorage());

    // Empty / comment-only / semicolon-only return empty cursor cleanly
    for (const empty of ["", "   \n ", "; ; ;", "-- comment only", "/* block */"]) {
      const c = sql.exec(empty);
      expect(c.columnNames).toEqual([]);
      expect(c.rowsRead).toBe(0);
      expect(c.rowsWritten).toBe(0);
      expect(c.toArray()).toEqual([]);
    }

    // Multi-statement with trailing SELECT returns last statement's rows & cumulative rowsWritten
    const multi = sql.exec<{ id: number }>(
      "CREATE TABLE m (id INT); INSERT INTO m VALUES (1); INSERT INTO m VALUES (2); SELECT id FROM m ORDER BY id;",
    );
    expect(multi.rowsWritten).toBe(2);
    expect(multi.rowsRead).toBe(2);
    expect(multi.toArray()).toEqual([{ id: 1 }, { id: 2 }]);

    // A multi-statement query's bindings go to its last statement, as Cloudflare's exec() applies them
    sql.exec("CREATE TABLE IF NOT EXISTS b (v TEXT); INSERT INTO b VALUES (?)", "bound");
    expect(sql.exec<{ v: string }>("SELECT v FROM b").toArray()).toEqual([{ v: "bound" }]);
    expect(sql.exec("SELECT 1; SELECT ? AS x, ? AS y;", 1, 2).toArray()).toEqual([{ x: 1, y: 2 }]);
    // and it refuses a parameter in any statement before the last, having run those before that one
    const onlyLast = /single call, only the last statement can have parameters\.$/;
    expect(() =>
      sql.exec("UPDATE b SET v = 'first'; UPDATE b SET v = ?; SELECT ? AS n", 7),
    ).toThrow(onlyLast);
    expect(sql.exec<{ v: string }>("SELECT v FROM b").toArray()).toEqual([{ v: "first" }]);
    expect(() => sql.exec("SELECT :named; SELECT 1")).toThrow(onlyLast);
    expect(sql.exec("SELECT '?' AS q; SELECT ? AS n", 7).toArray()).toEqual([{ n: 7 }]);

    // Trigger with nested CASE ... END; and no trailing semicolon after END
    sql.exec("CREATE TABLE log (msg TEXT)");
    sql.exec(`CREATE TRIGGER tr_m AFTER INSERT ON m BEGIN
      INSERT INTO log VALUES (CASE WHEN new.id > 5 THEN 'big' ELSE 'small' END);
    END`);
    sql.exec("INSERT INTO m VALUES (10)");
    expect(sql.exec<{ msg: string }>("SELECT msg FROM log").one()).toEqual({ msg: "big" });

    // Mirror apps/worker/src/migrations.ts:migrate("search") across all 7 real search-migrations
    const searchSql = trackSync(createSyncSqlStorage());
    searchSql.exec(`CREATE TABLE IF NOT EXISTS d1_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
    )`);
    for (const mig of rawSearchSqlFiles) {
      searchSql.transactionSync(() => {
        searchSql.exec(mig.sql);
        searchSql.exec("INSERT INTO d1_migrations (name) VALUES (?)", mig.name);
      });
    }

    expect(
      searchSql.exec<{ name: string }>(MIGRATED_TABLES_QUERY).toArray().map((r) => r.name),
    ).toEqual(EXPECTED_SEARCH_TABLES);
    expect(
      searchSql
        .exec<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id")
        .toArray()
        .map((r) => r.name),
    ).toEqual(realSearchMigrations.map((m) => m.name));

    // Verify FTS5 + fts5vocab work on node:sqlite
    searchSql.exec("INSERT INTO search_index (rowid, body) VALUES (1, 'quokkas running fast')");
    const vocab = searchSql
      .exec<{ term: string }>(
        "CREATE VIRTUAL TABLE IF NOT EXISTS v_vocab USING fts5vocab(search_index, 'row'); SELECT term FROM v_vocab ORDER BY term",
      )
      .toArray();
    expect(vocab.map((r) => r.term)).toContain("run");
  });

  it("supports transactionSync and nested SAVEPOINT rollback/commit semantics", () => {
    const sql = trackSync(createSyncSqlStorage());
    sql.exec("CREATE TABLE tx (v TEXT)");

    // Top-level commit + return value
    const val = sql.transactionSync(() => {
      sql.exec("INSERT INTO tx VALUES ('outer-ok')");
      return 42;
    });
    expect(val).toBe(42);

    // Top-level rollback
    expect(() =>
      sql.transactionSync(() => {
        sql.exec("INSERT INTO tx VALUES ('rolled-back')");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(sql.exec<{ v: string }>("SELECT v FROM tx").toArray()).toEqual([{ v: "outer-ok" }]);

    // Nested savepoint: inner throws and is caught -> outer + later inner commit cleanly
    sql.transactionSync(() => {
      sql.exec("INSERT INTO tx VALUES ('outer-1')");
      expect(() =>
        sql.transactionSync(() => {
          sql.exec("INSERT INTO tx VALUES ('inner-aborted')");
          throw new Error("inner-fail");
        }),
      ).toThrow("inner-fail");
      sql.transactionSync(() => {
        sql.exec("INSERT INTO tx VALUES ('inner-committed')");
      });
    });

    expect(sql.exec<{ v: string }>("SELECT v FROM tx ORDER BY rowid").toArray()).toEqual([
      { v: "outer-ok" },
      { v: "outer-1" },
      { v: "inner-committed" },
    ]);

    // Inner commit + outer throw rolls back both
    expect(() =>
      sql.transactionSync(() => {
        sql.transactionSync(() => {
          sql.exec("INSERT INTO tx VALUES ('inner-then-outer-fail')");
        });
        throw new Error("outer-fail");
      }),
    ).toThrow("outer-fail");

    expect(sql.exec<{ v: string }>("SELECT v FROM tx ORDER BY rowid").toArray()).toEqual([
      { v: "outer-ok" },
      { v: "outer-1" },
      { v: "inner-committed" },
    ]);

    // Closing storage inside transactionSync must neither crash with ERR_INVALID_STATE
    // nor mask errors thrown by the closure (both top-level and nested).
    const closeReturnSql = trackSync(createSyncSqlStorage());
    closeReturnSql.exec("CREATE TABLE tc (x INT)");
    expect(
      closeReturnSql.transactionSync(() => {
        closeReturnSql.close?.();
        return "closed-cleanly";
      }),
    ).toBe("closed-cleanly");

    const closeThrowSql = trackSync(createSyncSqlStorage());
    closeThrowSql.exec("CREATE TABLE tc (x INT)");
    expect(() =>
      closeThrowSql.transactionSync(() => {
        closeThrowSql.close?.();
        throw new Error("AFTER_CLOSE_ERR");
      }),
    ).toThrow("AFTER_CLOSE_ERR");

    const nestedCloseReturnSql = trackSync(createSyncSqlStorage());
    expect(
      nestedCloseReturnSql.transactionSync(() =>
        nestedCloseReturnSql.transactionSync(() => {
          nestedCloseReturnSql.close?.();
          return "nested-closed-cleanly";
        }),
      ),
    ).toBe("nested-closed-cleanly");

    const nestedCloseThrowSql = trackSync(createSyncSqlStorage());
    expect(() =>
      nestedCloseThrowSql.transactionSync(() =>
        nestedCloseThrowSql.transactionSync(() => {
          nestedCloseThrowSql.close?.();
          throw new Error("NESTED_CLOSE_ERR");
        }),
      ),
    ).toThrow("NESTED_CLOSE_ERR");
  });

  it("resets :memory: and file: DBs cleanly (removing sqlite_sequence!) and closes idempotently", () => {
    const checkMasterQuery = "SELECT name FROM sqlite_master WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\'";

    for (const mode of ["memory", "file-url", "file-raw"] as const) {
      const dir = mode === "memory" ? undefined : makeTempDir("reset");
      const rawPath = dir !== undefined ? path.join(dir, "sync db.sqlite") : undefined;
      const filename =
        mode === "file-url" && rawPath !== undefined
          ? pathToFileURL(rawPath).href
          : mode === "file-raw"
            ? rawPath
            : undefined;

      const sql = trackSync(createSyncSqlStorage(filename !== undefined ? { filename, wal: true } : {}));

      // Create AUTOINCREMENT table (generates sqlite_sequence!), view, trigger, FTS5,
      // standalone index, and TEMP objects (sqlite_temp_master).
      sql.exec(`
        CREATE TABLE seq_t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
        INSERT INTO seq_t (name) VALUES ('a');
        CREATE INDEX idx_seq_name ON seq_t (name);
        CREATE VIEW v_seq AS SELECT name FROM seq_t;
        CREATE TRIGGER tr_seq AFTER INSERT ON seq_t BEGIN SELECT 1; END;
        CREATE VIRTUAL TABLE fts_t USING fts5(body, tokenize = 'porter');
        INSERT INTO fts_t (rowid, body) VALUES (1, 'hello');
        CREATE TEMP TABLE tmp_leak (x INT);
        INSERT INTO tmp_leak VALUES (99);
        CREATE TEMP VIEW tmp_view AS SELECT x FROM tmp_leak;
        CREATE TEMP TRIGGER tmp_trig AFTER INSERT ON tmp_leak BEGIN SELECT 1; END;
      `);

      // Confirm sqlite_sequence and sqlite_temp_master objects exist before reset
      const beforeMaster = sql.exec<{ name: string }>(checkMasterQuery).toArray().map((r) => r.name);
      expect(beforeMaster).toContain("sqlite_sequence");
      expect(
        sql
          .exec<{ name: string }>("SELECT name FROM sqlite_temp_master WHERE name NOT LIKE 'sqlite_%'")
          .toArray()
          .map((r) => r.name),
      ).toEqual(["tmp_leak", "tmp_view", "tmp_trig"]);

      sql.reset?.();

      // After reset, both sqlite_master AND sqlite_temp_master MUST be literally []!
      expect(sql.exec<{ name: string }>(checkMasterQuery).toArray()).toEqual([]);
      expect(
        sql
          .exec<{ name: string }>("SELECT name FROM sqlite_temp_master WHERE name NOT LIKE 'sqlite_%'")
          .toArray(),
      ).toEqual([]);

      // PRAGMAs and rowsWritten delta tracking preserved after reset
      expect(sql.exec<{ foreign_keys: number }>("PRAGMA foreign_keys").one().foreign_keys).toBe(1);
      if (mode !== "memory") {
        expect(
          String(sql.exec<{ journal_mode: string }>("PRAGMA journal_mode").one().journal_mode).toLowerCase(),
        ).toBe("wal");
        expect(sql.exec<{ timeout: number }>("PRAGMA busy_timeout").one().timeout).toBe(5000);
      }
      sql.exec("CREATE TABLE post_reset (id INT)");
      expect(sql.exec("INSERT INTO post_reset VALUES (1), (2)").rowsWritten).toBe(2);
      expect(sql.exec("SELECT * FROM post_reset").rowsWritten).toBe(0);

      // Close is idempotent; post-close ops reject
      sql.close?.();
      sql.close?.();
      expect(sql.databaseSize).toBe(0);
      expect(() => sql.exec("SELECT 1")).toThrow(/closed/i);
      expect(() => sql.transactionSync(() => 1)).toThrow(/closed/i);
      expect(() => sql.reset?.()).toThrow(/closed/i);
    }

    // file::memory:, empty file:, and file:?cache=shared resolve to in-memory
    for (const memSpec of ["file::memory:?cache=shared", "file:", "file:?cache=shared"]) {
      const memUrlSql = trackSync(createSyncSqlStorage({ filename: memSpec }));
      expect(
        String(memUrlSql.exec<{ journal_mode: string }>("PRAGMA journal_mode").one().journal_mode).toLowerCase(),
      ).toBe("memory");
      memUrlSql.exec("CREATE TABLE t (x INT); INSERT INTO t VALUES (1);");
      expect(memUrlSql.exec<{ x: number }>("SELECT x FROM t").one()).toEqual({ x: 1 });
    }

    // Fragment #?mode=memory must NOT misclassify a file: URL as in-memory
    const fragDir = makeTempDir("frag-url");
    const fragPath = path.join(fragDir, "frag.db");
    const fragUrl = `${pathToFileURL(fragPath).href}#?mode=memory`;
    const fragSql = trackSync(createSyncSqlStorage({ filename: fragUrl, wal: true }));
    expect(
      String(fragSql.exec<{ journal_mode: string }>("PRAGMA journal_mode").one().journal_mode).toLowerCase(),
    ).toBe("wal");
    fragSql.exec("CREATE TABLE persisted (x INT); INSERT INTO persisted VALUES (7);");
    fragSql.close?.();

    const reopenFragSql = trackSync(createSyncSqlStorage({ filename: fragPath, wal: true }));
    expect(reopenFragSql.exec<{ x: number }>("SELECT x FROM persisted").one()).toEqual({ x: 7 });

    const dir = makeTempDir("no-wal");
    const noWalSql = trackSync(
      createSyncSqlStorage({ filename: path.join(dir, "nowal.db"), wal: false }),
    );
    expect(
      String(noWalSql.exec<{ journal_mode: string }>("PRAGMA journal_mode").one().journal_mode).toLowerCase(),
    ).not.toBe("wal");
  });

  it("wipes persistent main.* objects during file: reset() even when shadowed by same-named TEMP objects", () => {
    const dir = makeTempDir("shadow-reset");
    const dbPath = path.join(dir, "shadow.db");
    const sql = trackSync(createSyncSqlStorage({ filename: dbPath, wal: true }));

    sql.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT);
      INSERT INTO items (v) VALUES ('LEAKED_DATA');
      CREATE INDEX idx_items ON items (v);
      CREATE VIEW v_items AS SELECT v FROM items;
      CREATE TRIGGER tr_items AFTER INSERT ON items BEGIN SELECT 1; END;
      CREATE TEMP TABLE items (x INT);
      CREATE INDEX temp.idx_items ON items (x);
      CREATE TEMP VIEW v_items AS SELECT 1;
      CREATE TEMP TRIGGER tr_items AFTER INSERT ON items BEGIN SELECT 1; END;
    `);

    expect(
      sql.exec<{ v: string }>("SELECT v FROM main.items").toArray(),
    ).toEqual([{ v: "LEAKED_DATA" }]);

    sql.reset?.();

    expect(sql.exec("SELECT type, name FROM sqlite_master ORDER BY name").toArray()).toEqual([]);
    expect(sql.exec("SELECT type, name FROM sqlite_temp_master ORDER BY name").toArray()).toEqual(
      [],
    );
    expect(sql.exec<{ foreign_keys: number }>("PRAGMA foreign_keys").one().foreign_keys).toBe(1);
    expect(
      String(sql.exec<{ journal_mode: string }>("PRAGMA journal_mode").one().journal_mode).toLowerCase(),
    ).toBe("wal");
    expect(sql.exec<{ timeout: number }>("PRAGMA busy_timeout").one().timeout).toBe(5000);

    // Reopening from disk confirms zero persistent tables, rows, or sqlite_sequence survived
    sql.close?.();
    const reopened = trackSync(createSyncSqlStorage({ filename: dbPath, wal: true }));
    expect(reopened.exec("SELECT type, name FROM sqlite_master").toArray()).toEqual([]);
  });

  it("wipes user tables whose names only look like SQLite's own (sqliteCache) during file: reset()", () => {
    const dir = makeTempDir("lookalike-reset");
    const sql = trackSync(createSyncSqlStorage({ filename: path.join(dir, "lookalike.db") }));
    sql.exec(`
      CREATE TABLE sqliteCache (v TEXT);
      INSERT INTO sqliteCache (v) VALUES ('stale');
      CREATE INDEX sqlite1_by_v ON sqliteCache (v);
    `);

    sql.reset?.();

    expect(sql.exec("SELECT type, name FROM sqlite_master").toArray()).toEqual([]);
  });
});

describe("Live bidirectional WAL bridge (@libsql/client <-> node:sqlite)", () => {
  it("shares all 7 real SEARCH_MIGRATIONS FTS5 tables bidirectionally across @libsql/client and DatabaseSync", async () => {
    const dir = makeTempDir("wal-bridge");
    const searchPath = path.join(dir, "search.db");
    const searchUrl = pathToFileURL(searchPath).href;

    const handle = trackAsync(
      await createLibsqlDbDriver({
        url: ":memory:",
        searchUrl,
        searchMigrations: realSearchMigrations,
      }),
    );
    expect(handle.searchFilePath).toBe(searchPath);

    const syncSql = trackSync(
      createSyncSqlStorage({ filename: handle.searchFilePath, wal: true }),
    );

    // 1. Both handles confirm WAL, busy_timeout=5000, foreign_keys=1
    expect(
      (await handle.searchDb.all<{ journal_mode: string }>("PRAGMA journal_mode"))[0]
        ?.journal_mode.toLowerCase(),
    ).toBe("wal");
    expect(
      String(syncSql.exec<{ journal_mode: string }>("PRAGMA journal_mode").one().journal_mode).toLowerCase(),
    ).toBe("wal");
    expect(syncSql.exec<{ foreign_keys: number }>("PRAGMA foreign_keys").one().foreign_keys).toBe(1);

    // 2. Sync handle immediately sees all 13 SEARCH_TABLES and 7 d1_migrations created by @libsql/client
    expect(
      syncSql.exec<{ name: string }>(MIGRATED_TABLES_QUERY).toArray().map((r) => r.name),
    ).toEqual(EXPECTED_SEARCH_TABLES);
    expect(
      syncSql
        .exec<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id")
        .toArray()
        .map((r) => r.name),
    ).toEqual(realSearchMigrations.map((m) => m.name));

    // 3. Sync write -> async @libsql/client FTS5 MATCH + highlight(search_index, 0, char(1), char(2))
    syncSql.transactionSync(() => {
      syncSql.exec(
        "INSERT INTO search_messages (id, message_id, room_id, creator_id, message) VALUES (?, ?, ?, ?, ?)",
        1,
        "m-sync-1",
        "r1",
        "u1",
        JSON.stringify({ id: "m-sync-1", body: "running quokkas across the island" }),
      );
      syncSql.exec(
        "INSERT INTO search_index (rowid, body) VALUES (?, ?)",
        1,
        "running quokkas across the island",
      );
    });

    const asyncRead = await handle.searchDb.all<{ number: number; marked: string }>(
      `SELECT search_index.rowid AS number, highlight(search_index, 0, char(1), char(2)) AS marked
       FROM search_index
       JOIN search_messages ON search_messages.id = search_index.rowid
       WHERE search_index MATCH ?1 AND search_index.rowid IN (SELECT value FROM json_each(?2))`,
      "run quokka",
      JSON.stringify([1]),
    );
    expect(asyncRead).toEqual([
      { number: 1, marked: "\u0001running\u0002 \u0001quokkas\u0002 across the island" },
    ]);

    // 4. Async @libsql/client batch write -> sync DatabaseSync FTS5 MATCH + highlight() + recursive CTE
    await handle.searchDb.batch([
      {
        query: "INSERT INTO search_rooms (room_id, seq, heard) VALUES (?, ?, 1)",
        params: ["r1", Number.MAX_SAFE_INTEGER],
      },
      {
        query:
          "INSERT INTO search_messages (id, message_id, room_id, creator_id, message) VALUES (?, ?, ?, ?, ?)",
        params: [
          2,
          "m-async-2",
          "r1",
          "u2",
          JSON.stringify({ id: "m-async-2", body: "building distributed bridges cleanly" }),
        ],
      },
      {
        query: "INSERT INTO search_index (rowid, body) VALUES (?, ?)",
        params: [2, "building distributed bridges cleanly"],
      },
    ]);

    const syncRead = syncSql
      .exec<{ number: number; marked: string }>(
        `SELECT search_index.rowid AS number, highlight(search_index, 0, char(1), char(2)) AS marked
         FROM search_index
         JOIN search_messages ON search_messages.id = search_index.rowid
         WHERE search_index MATCH ?1`,
        "build bridge",
      )
      .toArray();
    expect(syncRead).toEqual([
      { number: 2, marked: "\u0001building\u0002 distributed \u0001bridges\u0002 cleanly" },
    ]);

    expect(
      syncSql.exec<{ seq: number }>("SELECT seq FROM search_rooms WHERE room_id = ?", "r1").one(),
    ).toEqual({ seq: Number.MAX_SAFE_INTEGER });

    // Recursive CTE with INDEXED BY sees both rows [2, 1] in descending id order
    const cteRows = syncSql
      .exec<{ number: number }>(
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
         FROM walked CROSS JOIN search_messages ON search_messages.id = walked.id`,
        JSON.stringify(["r1"]),
      )
      .toArray();
    expect(cteRows.map((r) => r.number)).toEqual([2, 1]);

    // 5. Live handle.reset() + re-migration while BOTH handles remain open
    await handle.reset();
    expect(syncSql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM search_messages").one().c).toBe(
      0,
    );
    expect(
      syncSql
        .exec<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id")
        .toArray()
        .map((r) => r.name),
    ).toEqual(realSearchMigrations.map((m) => m.name));

    // Post-reset bidirectional write still works seamlessly
    syncSql.exec("INSERT INTO search_index (rowid, body) VALUES (5, 'post reset visibility')");
    expect(
      await handle.searchDb.all<{ rowid: number }>(
        "SELECT rowid FROM search_index WHERE search_index MATCH ?",
        "reset",
      ),
    ).toEqual([{ rowid: 5 }]);

    // 6. Live syncSql.reset() while BOTH handles remain open -> async handle sees clean empty master
    syncSql.reset?.();
    expect(
      await handle.searchDb.all("SELECT name FROM sqlite_master WHERE name NOT LIKE '_cf_%'"),
    ).toEqual([]);
    await handle.applyMigrations();
    expect(
      syncSql.exec<{ name: string }>(MIGRATED_TABLES_QUERY).toArray().map((r) => r.name),
    ).toEqual(EXPECTED_SEARCH_TABLES);

    // Explicit close in libsql -> sync order (afterEach handles any remaining)
    await handle.close();
    syncSql.close?.();
  });

  it("closes cleanly in reverse order (sync -> libsql) with zero WAL lock errors", async () => {
    const dir = makeTempDir("wal-close-order");
    const searchPath = path.join(dir, "search.db");

    const handle = trackAsync(
      await createLibsqlDbDriver({
        url: ":memory:",
        searchUrl: pathToFileURL(searchPath).href,
        searchMigrations: realSearchMigrations,
      }),
    );
    const syncSql = trackSync(createSyncSqlStorage({ filename: handle.searchFilePath, wal: true }));

    syncSql.exec("INSERT INTO search_index (rowid, body) VALUES (1, 'reverse close order check')");
    expect(
      await handle.searchDb.all<{ rowid: number }>(
        "SELECT rowid FROM search_index WHERE search_index MATCH ?",
        "reverse",
      ),
    ).toEqual([{ rowid: 1 }]);

    syncSql.close?.();
    await handle.close();
  });

  it("does not poison live WAL bridge writes or snapshots after EXPLAIN / EXPLAIN QUERY PLAN on LibsqlDb", async () => {
    const dir = makeTempDir("wal-explain");
    const searchPath = path.join(dir, "search.db");

    const handle = trackAsync(
      await createLibsqlDbDriver({
        url: ":memory:",
        searchUrl: pathToFileURL(searchPath).href,
        searchMigrations: realSearchMigrations,
      }),
    );
    const syncSql = trackSync(createSyncSqlStorage({ filename: handle.searchFilePath, wal: true }));

    // Exact WAL bridge poisoning repro: EXPLAIN QUERY PLAN -> libsql write -> sync write -> libsql write & read
    const eqp = await handle.searchDb.all<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT * FROM search_messages WHERE room_id = ?",
      "r1",
    );
    expect(eqp.length).toBeGreaterThan(0);

    await handle.searchDb.run("INSERT INTO search_index (rowid, body) VALUES (2, 'from libsql')");
    syncSql.exec("INSERT INTO search_index (rowid, body) VALUES (1, 'from sync')");

    // Must NOT throw 0ms SQLITE_BUSY and must see syncSql's committed rowid 1!
    await handle.searchDb.run("INSERT INTO search_index (rowid, body) VALUES (3, 'from libsql 3')");
    expect(
      await handle.searchDb.all<{ rowid: number }>("SELECT rowid FROM search_index ORDER BY rowid"),
    ).toEqual([{ rowid: 1 }, { rowid: 2 }, { rowid: 3 }]);

    // Also verify plain EXPLAIN with leading comment & batch([EXPLAIN]) do not poison WAL
    await handle.searchDb.all("-- comment\nEXPLAIN SELECT * FROM search_messages");
    syncSql.exec("INSERT INTO search_index (rowid, body) VALUES (4, 'from sync 4')");
    await handle.searchDb.batch([
      { query: "/* block */ EXPLAIN QUERY PLAN SELECT * FROM search_messages", params: [] },
    ]);
    syncSql.exec("INSERT INTO search_index (rowid, body) VALUES (5, 'from sync 5')");
    await handle.searchDb.run("INSERT INTO search_index (rowid, body) VALUES (6, 'from libsql 6')");

    expect(
      await handle.searchDb.all<{ rowid: number }>("SELECT rowid FROM search_index ORDER BY rowid"),
    ).toEqual([{ rowid: 1 }, { rowid: 2 }, { rowid: 3 }, { rowid: 4 }, { rowid: 5 }, { rowid: 6 }]);
  });

  it("recovers searchDb (with FTS5) and mainDb after read-only syncSql.close() without split-brain or SQLITE_IOERR_SHORT_READ", async () => {
    const dir = makeTempDir("wal-close-invalidation");
    const mainPath = path.join(dir, "main.db");
    const searchPath = path.join(dir, "search.db");
    const mainUrl = pathToFileURL(mainPath).href;
    const searchUrl = pathToFileURL(searchPath).href;

    const handle = trackAsync(
      await createLibsqlDbDriver({
        url: mainUrl,
        searchUrl,
        searchMigrations: realSearchMigrations,
      }),
    );

    // Seed row 1 on BOTH mainDb and searchDb (including FTS5 search_index)
    await handle.mainDb.run("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)");
    await handle.mainDb.run("INSERT INTO items (id, label) VALUES (1, 'one')");
    await handle.searchDb.run("CREATE TABLE t (x INTEGER PRIMARY KEY)");
    await handle.searchDb.run("INSERT INTO t VALUES (1)");
    await handle.searchDb.run(
      "INSERT INTO search_index (rowid, body) VALUES (1, 'first indexed message')",
    );

    // Open read-only sync handles on BOTH files and close them (preserving -wal/-shm sidecars for live libsql handles)
    const syncSearch1 = trackSync(createSyncSqlStorage({ filename: handle.searchFilePath, wal: true }));
    expect(syncSearch1.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray()).toEqual([
      { x: 1 },
    ]);
    syncSearch1.close?.();

    const syncMain1 = trackSync(createSyncSqlStorage({ filename: mainPath, wal: true }));
    expect(syncMain1.exec<{ id: number; label: string }>("SELECT id, label FROM items").toArray()).toEqual([
      { id: 1, label: "one" },
    ]);
    syncMain1.close?.();

    // Subsequent writes via run(), batch(), and d1 MUST persist cleanly without split-brain
    await handle.searchDb.run("INSERT INTO t VALUES (2)");
    await handle.searchDb.batch([
      { query: "INSERT INTO t VALUES (?)", params: [3] },
      {
        query: "INSERT INTO search_index (rowid, body) VALUES (?, ?)",
        params: [2, "second running quokka message"],
      },
    ]);

    await handle.mainDb.run("INSERT INTO items (id, label) VALUES (2, 'two')");
    await handle.d1.prepare("INSERT INTO items (id, label) VALUES (?, ?)").bind(3, "three").run();

    // Connection PRAGMAs must remain intact after sibling syncSql.close()
    expect(
      (await handle.searchDb.all<{ foreign_keys: number }>("PRAGMA foreign_keys"))[0]?.foreign_keys,
    ).toBe(1);
    expect(
      (await handle.mainDb.all<{ foreign_keys: number }>("PRAGMA foreign_keys"))[0]?.foreign_keys,
    ).toBe(1);

    // Fresh sync handles MUST immediately see rows [1, 2, 3] and FTS5 highlight() (zero split-brain)
    const syncSearch2 = trackSync(createSyncSqlStorage({ filename: handle.searchFilePath, wal: true }));
    expect(syncSearch2.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray()).toEqual([
      { x: 1 },
      { x: 2 },
      { x: 3 },
    ]);
    expect(
      syncSearch2
        .exec<{ rowid: number; marked: string }>(
          "SELECT rowid, highlight(search_index, 0, '[', ']') AS marked FROM search_index WHERE search_index MATCH ? ORDER BY rowid",
          "run quokka",
        )
        .toArray(),
    ).toEqual([{ rowid: 2, marked: "second [running] [quokka] message" }]);
    syncSearch2.close?.();

    const syncMain2 = trackSync(createSyncSqlStorage({ filename: mainPath, wal: true }));
    expect(
      syncMain2.exec<{ id: number; label: string }>("SELECT id, label FROM items ORDER BY id").toArray(),
    ).toEqual([
      { id: 1, label: "one" },
      { id: 2, label: "two" },
      { id: 3, label: "three" },
    ]);
    syncMain2.close?.();

    await handle.close();

    // Same-process LibsqlDb.open MUST succeed with all rows and ZERO SQLITE_IOERR_SHORT_READ
    const reopenedSearch = trackAsync(await LibsqlDb.open(searchUrl));
    expect(await reopenedSearch.all<{ x: number }>("SELECT x FROM t ORDER BY x")).toEqual([
      { x: 1 },
      { x: 2 },
      { x: 3 },
    ]);
    expect(
      await reopenedSearch.all<{ rowid: number; marked: string }>(
        "SELECT rowid, highlight(search_index, 0, '[', ']') AS marked FROM search_index WHERE search_index MATCH ?",
        "run quokka",
      ),
    ).toEqual([{ rowid: 2, marked: "second [running] [quokka] message" }]);

    const reopenedMain = trackAsync(await LibsqlDb.open(mainUrl));
    expect(
      await reopenedMain.all<{ id: number; label: string }>("SELECT id, label FROM items ORDER BY id"),
    ).toEqual([
      { id: 1, label: "one" },
      { id: 2, label: "two" },
      { id: 3, label: "three" },
    ]);
  });

  it("recovers LibsqlDb after a wal: false read-only syncSql closes on a WAL database", async () => {
    const dir = makeTempDir("wal-false-close");
    const searchPath = path.join(dir, "search.db");
    const searchUrl = pathToFileURL(searchPath).href;

    const handle = trackAsync(
      await createLibsqlDbDriver({
        url: ":memory:",
        searchUrl,
        autoMigrate: false,
      }),
    );

    await handle.searchDb.run("CREATE TABLE t (x INTEGER PRIMARY KEY)");
    await handle.searchDb.run("INSERT INTO t VALUES (1)");

    // Even wal: false joins a WAL DB via its header, so closeDatabaseSync preserves -wal/-shm for live libsql handles
    const noWalSync = trackSync(createSyncSqlStorage({ filename: searchPath, wal: false }));
    expect(noWalSync.exec<{ x: number }>("SELECT x FROM t").toArray()).toEqual([{ x: 1 }]);
    noWalSync.close?.();

    await handle.searchDb.run("INSERT INTO t VALUES (2)");
    await handle.searchDb.batch([{ query: "INSERT INTO t VALUES (?)", params: [3] }]);

    const syncCheck = trackSync(createSyncSqlStorage({ filename: searchPath, wal: true }));
    expect(syncCheck.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray()).toEqual([
      { x: 1 },
      { x: 2 },
      { x: 3 },
    ]);
    syncCheck.close?.();
    await handle.close();

    const reopened = trackAsync(await LibsqlDb.open(searchUrl));
    expect(await reopened.all<{ x: number }>("SELECT x FROM t ORDER BY x")).toEqual([
      { x: 1 },
      { x: 2 },
      { x: 3 },
    ]);
  });

  it("handles multiple concurrent syncSql handles and multiple LibsqlDb handles on the same file", async () => {
    const dir = makeTempDir("wal-multi-handles");
    const dbPath = path.join(dir, "shared.db");
    const dbUrl = pathToFileURL(dbPath).href;

    const dbA = trackAsync(await LibsqlDb.open(dbUrl));
    const dbB = trackAsync(await LibsqlDb.open(dbUrl));

    await dbA.run("CREATE TABLE t (x INTEGER PRIMARY KEY)");
    await dbA.run("INSERT INTO t VALUES (1)");

    const sync1 = trackSync(createSyncSqlStorage({ filename: dbPath, wal: true }));
    const sync2 = trackSync(createSyncSqlStorage({ filename: dbPath, wal: true }));
    expect(sync1.exec<{ x: number }>("SELECT x FROM t").toArray()).toEqual([{ x: 1 }]);
    expect(sync2.exec<{ x: number }>("SELECT x FROM t").toArray()).toEqual([{ x: 1 }]);

    // Close sync1 while sync2 stays open -> dbA write is visible to sync2
    sync1.close?.();
    await dbA.run("INSERT INTO t VALUES (2)");
    expect(sync2.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray()).toEqual([
      { x: 1 },
      { x: 2 },
    ]);

    // Close sync2 (last sync handle, preserving -wal/-shm for dbA and dbB) -> BOTH dbA and dbB continue cleanly
    sync2.close?.();
    await dbA.run("INSERT INTO t VALUES (3)");
    await dbB.run("INSERT INTO t VALUES (4)");

    const sync3 = trackSync(createSyncSqlStorage({ filename: dbPath, wal: true }));
    expect(sync3.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray()).toEqual([
      { x: 1 },
      { x: 2 },
      { x: 3 },
      { x: 4 },
    ]);
    sync3.close?.();

    await dbA.close();
    await dbB.close();

    const reopened = trackAsync(await LibsqlDb.open(dbUrl));
    expect(await reopened.all<{ x: number }>("SELECT x FROM t ORDER BY x")).toEqual([
      { x: 1 },
      { x: 2 },
      { x: 3 },
      { x: 4 },
    ]);
  });

  it("canonicalizes file symlinks, directory symlinks, and relative paths across LibsqlDb and syncSql", async () => {
    const dir = makeTempDir("wal-symlink");
    const linkParentDir = makeTempDir("wal-symlink-parent");
    const realPath = path.join(dir, "real.db");
    const fileLinkPath = path.join(dir, "link.db");
    const unlinkedLinkPath = path.join(dir, "ephemeral-link.db");
    const dirLink = path.join(linkParentDir, "dirlink");

    const realUrl = pathToFileURL(realPath).href;
    const handle = trackAsync(
      await createLibsqlDbDriver({
        url: ":memory:",
        searchUrl: realUrl,
        autoMigrate: false,
      }),
    );

    await handle.searchDb.run("CREATE TABLE t (x INTEGER PRIMARY KEY)");
    await handle.searchDb.run("INSERT INTO t VALUES (1)");

    symlinkSync(realPath, fileLinkPath);
    symlinkSync(realPath, unlinkedLinkPath);
    symlinkSync(dir, dirLink);

    // 1. File symlink closed
    const syncViaFileLink = trackSync(createSyncSqlStorage({ filename: fileLinkPath, wal: true }));
    expect(syncViaFileLink.exec<{ x: number }>("SELECT x FROM t").toArray()).toEqual([{ x: 1 }]);
    syncViaFileLink.close?.();
    await handle.searchDb.run("INSERT INTO t VALUES (2)");

    // 2. Directory symlink via file:// URL closed
    const syncViaDirLinkUrl = trackSync(
      createSyncSqlStorage({ filename: pathToFileURL(path.join(dirLink, "real.db")).href, wal: true }),
    );
    expect(syncViaDirLinkUrl.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray()).toEqual([
      { x: 1 },
      { x: 2 },
    ]);
    syncViaDirLinkUrl.close?.();
    await handle.searchDb.run("INSERT INTO t VALUES (3)");

    // 3. Relative filesystem path (and relative file: URL) closed
    const relPath = path.relative(process.cwd(), realPath);
    const syncViaRelPath = trackSync(createSyncSqlStorage({ filename: relPath, wal: true }));
    expect(syncViaRelPath.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray()).toEqual([
      { x: 1 },
      { x: 2 },
      { x: 3 },
    ]);
    syncViaRelPath.close?.();
    await handle.searchDb.run("INSERT INTO t VALUES (4)");

    const syncViaRelUrl = trackSync(createSyncSqlStorage({ filename: `file:${relPath}`, wal: true }));
    expect(syncViaRelUrl.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray()).toEqual([
      { x: 1 },
      { x: 2 },
      { x: 3 },
      { x: 4 },
    ]);
    syncViaRelUrl.close?.();
    await handle.searchDb.run("INSERT INTO t VALUES (5)");

    // 4. Symlink unlinked BEFORE syncSql.close() still notifies canonical realPath
    const syncViaEphemeralLink = trackSync(
      createSyncSqlStorage({ filename: unlinkedLinkPath, wal: true }),
    );
    expect(syncViaEphemeralLink.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray()).toEqual([
      { x: 1 },
      { x: 2 },
      { x: 3 },
      { x: 4 },
      { x: 5 },
    ]);
    unlinkSync(unlinkedLinkPath);
    syncViaEphemeralLink.close?.();
    await handle.searchDb.run("INSERT INTO t VALUES (6)");

    const verifySync = trackSync(createSyncSqlStorage({ filename: realPath, wal: true }));
    expect(verifySync.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray()).toEqual([
      { x: 1 },
      { x: 2 },
      { x: 3 },
      { x: 4 },
      { x: 5 },
      { x: 6 },
    ]);
    verifySync.close?.();
    await handle.close();

    const reopened = trackAsync(await LibsqlDb.open(realUrl));
    expect(await reopened.all<{ x: number }>("SELECT x FROM t ORDER BY x")).toEqual([
      { x: 1 },
      { x: 2 },
      { x: 3 },
      { x: 4 },
      { x: 5 },
      { x: 6 },
    ]);
  });

  it(
    "leaves zero -wal/-shm files on immediate syncSql.close() -> handle.close() and empty batch([])",
    async () => {
    // Case 1: Immediate syncSql.close() -> handle.close()
    const dir1 = makeTempDir("wal-clean-close");
    const dbPath1 = path.join(dir1, "search.db");
    const handle1 = trackAsync(
      await createLibsqlDbDriver({
        url: ":memory:",
        searchUrl: pathToFileURL(dbPath1).href,
        autoMigrate: false,
      }),
    );
    await handle1.searchDb.run("CREATE TABLE t (x INT);");
    await handle1.searchDb.run("INSERT INTO t VALUES (1)");

    const sync1 = trackSync(createSyncSqlStorage({ filename: dbPath1, wal: true }));
    expect(sync1.exec<{ x: number }>("SELECT x FROM t").toArray()).toEqual([{ x: 1 }]);
    sync1.close?.();
    await handle1.close();

    expect(existsSync(`${dbPath1}-wal`)).toBe(false);
    expect(existsSync(`${dbPath1}-shm`)).toBe(false);

    // Case 2: syncSql.close() -> empty batch([]) / d1.batch([]) -> handle.close()
    const dir2 = makeTempDir("wal-empty-batch");
    const mainPath2 = path.join(dir2, "main.db");
    const searchPath2 = path.join(dir2, "search.db");
    const handle2 = trackAsync(
      await createLibsqlDbDriver({
        url: pathToFileURL(mainPath2).href,
        searchUrl: pathToFileURL(searchPath2).href,
        autoMigrate: false,
      }),
    );
    await handle2.mainDb.run("CREATE TABLE m (x INT)");
    await handle2.mainDb.run("INSERT INTO m VALUES (10)");
    await handle2.searchDb.run("CREATE TABLE s (x INT)");
    await handle2.searchDb.run("INSERT INTO s VALUES (20)");

    const syncMain = trackSync(createSyncSqlStorage({ filename: mainPath2, wal: true }));
    const syncSearch = trackSync(createSyncSqlStorage({ filename: searchPath2, wal: true }));
    syncMain.close?.();
    syncSearch.close?.();

    expect(await handle2.d1.batch([])).toEqual([]);
    expect(await handle2.searchDb.batch([])).toEqual([]);
    await handle2.close();

    expect(existsSync(`${mainPath2}-wal`)).toBe(false);
    expect(existsSync(`${mainPath2}-shm`)).toBe(false);
    expect(existsSync(`${searchPath2}-wal`)).toBe(false);
    expect(existsSync(`${searchPath2}-shm`)).toBe(false);

    // Case 3: empty batch([]) and handle.reset() after syncSql.close() persist cleanly
    // and still detach WAL cleanly on handle.close().
    const dir3 = makeTempDir("wal-empty-then-write");
    const searchPath3 = path.join(dir3, "search.db");
    const searchUrl3 = pathToFileURL(searchPath3).href;
    const handle3 = trackAsync(
      await createLibsqlDbDriver({
        url: ":memory:",
        searchUrl: searchUrl3,
        autoMigrate: false,
      }),
    );
    await handle3.searchDb.run("CREATE TABLE t (x INT)");
    await handle3.searchDb.run("INSERT INTO t VALUES (1)");
    const sync3a = trackSync(createSyncSqlStorage({ filename: searchPath3, wal: true }));
    sync3a.close?.();

    expect(await handle3.searchDb.batch([])).toEqual([]);
    await handle3.searchDb.run("INSERT INTO t VALUES (2)");

    const sync3b = trackSync(createSyncSqlStorage({ filename: searchPath3, wal: true }));
    expect(sync3b.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray()).toEqual([
      { x: 1 },
      { x: 2 },
    ]);
    sync3b.close?.();

    // handle.reset() right after sync3b.close()
    await handle3.reset();
    await handle3.searchDb.run("CREATE TABLE after_reset (x INT)");
    await handle3.searchDb.run("INSERT INTO after_reset VALUES (99)");
    await handle3.close();

    expect(existsSync(`${searchPath3}-wal`)).toBe(false);
    expect(existsSync(`${searchPath3}-shm`)).toBe(false);

    const reopened3 = trackAsync(await LibsqlDb.open(searchUrl3));
    expect(await reopened3.all<{ x: number }>("SELECT x FROM after_reset")).toEqual([{ x: 99 }]);

    // Case 4: Repeated same-process cold restarts across BOTH close orders (sync->handle and handle->sync)
    for (const closeOrder of ["sync-first", "handle-first"] as const) {
      const dir4 = makeTempDir(`wal-restart-${closeOrder}`);
      const dbPath4 = path.join(dir4, "restart.db");
      const dbUrl4 = pathToFileURL(dbPath4).href;

      for (let cycle = 1; cycle <= 4; cycle++) {
        const h = trackAsync(
          await createLibsqlDbDriver({
            url: ":memory:",
            searchUrl: dbUrl4,
            autoMigrate: false,
          }),
        );
        if (cycle === 1) {
          await h.searchDb.run("CREATE TABLE cycles (n INT)");
        }
        await h.searchDb.run("INSERT INTO cycles VALUES (?)", cycle * 10 + 1);

        const s = trackSync(createSyncSqlStorage({ filename: dbPath4, wal: true }));
        expect(s.exec<{ c: number }>("SELECT COUNT(*) AS c FROM cycles").one().c).toBe(
          (cycle - 1) * 2 + 1,
        );
        s.exec("INSERT INTO cycles VALUES (?)", cycle * 10 + 2);

        if (closeOrder === "sync-first") {
          s.close?.();
          await h.close();
          expect(existsSync(`${dbPath4}-wal`)).toBe(false);
          expect(existsSync(`${dbPath4}-shm`)).toBe(false);
        } else {
          await h.close();
          s.close?.();
        }
      }

      const verify = trackAsync(await LibsqlDb.open(dbUrl4));
      expect(await verify.all<{ n: number }>("SELECT n FROM cycles ORDER BY n")).toEqual([
        { n: 11 },
        { n: 12 },
        { n: 21 },
        { n: 22 },
        { n: 31 },
        { n: 32 },
        { n: 41 },
        { n: 42 },
      ]);
    }

    // Case 5: EXPLAIN QUERY PLAN (which triggers reconnect) interleaved with syncSql.close(),
    // subsequent LibsqlDb writes, handle.close(), and same-process LibsqlDb.open()
    const dir5 = makeTempDir("wal-explain-sync-close");
    const dbPath5 = path.join(dir5, "explain.db");
    const dbUrl5 = pathToFileURL(dbPath5).href;
    const handle5 = trackAsync(
      await createLibsqlDbDriver({
        url: ":memory:",
        searchUrl: dbUrl5,
        autoMigrate: false,
      }),
    );
    await handle5.searchDb.run("CREATE TABLE t (x INTEGER PRIMARY KEY)");
    await handle5.searchDb.run("INSERT INTO t VALUES (1)");
    await handle5.searchDb.all("EXPLAIN QUERY PLAN SELECT * FROM t WHERE x = 1");

    const sync5a = trackSync(createSyncSqlStorage({ filename: dbPath5, wal: true }));
    expect(sync5a.exec<{ x: number }>("SELECT x FROM t").toArray()).toEqual([{ x: 1 }]);
    sync5a.close?.();

    await handle5.searchDb.run("INSERT INTO t VALUES (2)");
    const sync5b = trackSync(createSyncSqlStorage({ filename: dbPath5, wal: true }));
    expect(sync5b.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray()).toEqual([
      { x: 1 },
      { x: 2 },
    ]);
    sync5b.close?.();
    await handle5.close();

    const reopened5 = trackAsync(await LibsqlDb.open(dbUrl5));
    expect(await reopened5.all<{ x: number }>("SELECT x FROM t ORDER BY x")).toEqual([
      { x: 1 },
      { x: 2 },
    ]);
  }, 15_000);

  it("handles concurrent LibsqlDb.close() racing with post-syncSql.close() queued operations cleanly", async () => {
    const dir = makeTempDir("wal-close-race");
    const dbPath = path.join(dir, "race.db");
    const dbUrl = pathToFileURL(dbPath).href;

    const init = trackAsync(await LibsqlDb.open(dbUrl));
    await init.run("CREATE TABLE t (x INT)");
    await init.run("INSERT INTO t VALUES (1)");
    await init.close();

    for (let hops = 0; hops <= 6; hops++) {
      const db = trackAsync(await LibsqlDb.open(dbUrl));
      const syncSql = trackSync(createSyncSqlStorage({ filename: dbPath, wal: true }));
      expect(syncSql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM t").one().c).toBeGreaterThanOrEqual(
        1,
      );
      syncSql.close?.();

      const p1 = db.run("INSERT INTO t VALUES (?)", 100 + hops);
      const p2 = db.all("SELECT x FROM t");
      const p3 = db.batch([{ query: "INSERT INTO t VALUES (?)", params: [200 + hops] }]);

      // Wait `hops` microtasks before closing to hit queued/WAL-detach/pragma boundaries
      let gate: Promise<void> = Promise.resolve();
      for (let h = 0; h < hops; h++) {
        gate = gate.then(() => undefined);
      }
      await gate;
      const closePromise = db.close();

      const settled = await Promise.allSettled([p1, p2, p3, closePromise]);
      expect(settled[3]?.status).toBe("fulfilled");
      expect(db.closed).toBe(true);

      for (const result of settled.slice(0, 3)) {
        if (result.status === "rejected") {
          expect(result.reason).toBeInstanceOf(Error);
          const msg = (result.reason as Error).message;
          expect(msg).toMatch(/LibsqlDb is closed\.|CLIENT_CLOSED/i);
        }
      }

      // Post-close operations must consistently reject with "LibsqlDb is closed."
      await expect(db.all("SELECT 1")).rejects.toThrow("LibsqlDb is closed.");
    }

    // Reopening the database cleanly after all close races must succeed with zero IOERR
    const finalDb = trackAsync(await LibsqlDb.open(dbUrl));
    const rows = await finalDb.all<{ x: number }>("SELECT x FROM t ORDER BY x");
    expect(rows[0]).toEqual({ x: 1 });
  });

  it(
    "aborts in-flight LibsqlDb.close() WAL detach when createSyncSqlStorage() opens concurrently across microtask hops",
    async () => {
      const waitHops = async (hops: number): Promise<void> => {
        let gate: Promise<void> = Promise.resolve();
        for (let h = 0; h < hops; h++) {
          gate = gate.then(() => undefined);
        }
        await gate;
      };

      const dir = makeTempDir("detach-race-sync");
      for (const variant of ["wal-true", "wal-false", "symlink"] as const) {
        for (let hops = 0; hops <= 8; hops++) {
          const dbPath = path.join(dir, `${variant}-h${hops}.db`);
          const linkPath = path.join(dir, `${variant}-h${hops}-link.db`);
          const dbUrl = pathToFileURL(dbPath).href;

          const db1 = trackAsync(await LibsqlDb.open(dbUrl));
          await db1.run("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
          await db1.run("INSERT INTO t (id, v) VALUES (1, ?)", "from-db1");
          if (variant === "symlink") {
            symlinkSync(dbPath, linkPath);
          }

          const closeP = db1.close();
          await waitHops(hops);
          const sync1 = trackSync(
            createSyncSqlStorage({
              filename: variant === "symlink" ? linkPath : dbPath,
              wal: variant !== "wal-false",
            }),
          );
          expect(sync1.exec<{ id: number }>("SELECT id FROM t ORDER BY id").toArray()).toEqual([
            { id: 1 },
          ]);
          await closeP;

          if (variant !== "wal-false") {
            expect(
              sync1
                .exec<{ journal_mode: string }>("PRAGMA journal_mode")
                .one()
                .journal_mode.toLowerCase(),
            ).toBe("wal");
          }

          sync1.exec("INSERT INTO t (id, v) VALUES (2, ?)", "from-sync");

          // Sibling createSyncSqlStorage({ wal: true }) must open cleanly with zero SQLITE_BUSY
          const sync2 = trackSync(createSyncSqlStorage({ filename: dbPath, wal: true }));
          expect(sync2.exec<{ id: number }>("SELECT id FROM t ORDER BY id").toArray()).toEqual([
            { id: 1 },
            { id: 2 },
          ]);
          sync2.close?.();

          // Newly opened LibsqlDb must see sync1's row immediately (zero split-brain)
          const db2 = trackAsync(await LibsqlDb.open(dbUrl));
          expect(await db2.all<{ id: number }>("SELECT id FROM t ORDER BY id")).toEqual([
            { id: 1 },
            { id: 2 },
          ]);
          await db2.run("INSERT INTO t (id, v) VALUES (3, ?)", "from-db2");
          sync1.close?.();
          await db2.close();

          // Reopen must retain all 3 rows with zero silent data loss
          const db3 = trackAsync(await LibsqlDb.open(dbUrl));
          expect(await db3.all<{ id: number }>("SELECT id FROM t ORDER BY id")).toEqual([
            { id: 1 },
            { id: 2 },
            { id: 3 },
          ]);
          await db3.close();
        }
      }
    },
    15_000,
  );

  it(
    "aborts in-flight LibsqlDb.close() WAL detach when LibsqlDb.open() opens concurrently across microtask hops",
    async () => {
      const waitHops = async (hops: number): Promise<void> => {
        let gate: Promise<void> = Promise.resolve();
        for (let h = 0; h < hops; h++) {
          gate = gate.then(() => undefined);
        }
        await gate;
      };

      const dir = makeTempDir("detach-race-open");
      for (let hops = 0; hops <= 8; hops++) {
        const dbPath = path.join(dir, `open-h${hops}.db`);
        const dbUrl = pathToFileURL(dbPath).href;

        const db1 = trackAsync(await LibsqlDb.open(dbUrl));
        await db1.run("CREATE TABLE t (id INTEGER PRIMARY KEY)");
        await db1.run("INSERT INTO t VALUES (1)");

        const closeP = db1.close();
        await waitHops(hops);
        const [db2] = await Promise.all([LibsqlDb.open(dbUrl), closeP]);
        trackAsync(db2);

        expect(
          (await db2.all<{ journal_mode: string }>("PRAGMA journal_mode"))[0]?.journal_mode.toLowerCase(),
        ).toBe("wal");
        await db2.run("INSERT INTO t VALUES (2)");

        const sync = trackSync(createSyncSqlStorage({ filename: dbPath, wal: true }));
        expect(sync.exec<{ id: number }>("SELECT id FROM t ORDER BY id").toArray()).toEqual([
          { id: 1 },
          { id: 2 },
        ]);
        sync.exec("INSERT INTO t VALUES (3)");
        sync.close?.();
        await db2.close();

        const db3 = trackAsync(await LibsqlDb.open(dbUrl));
        expect(await db3.all<{ id: number }>("SELECT id FROM t ORDER BY id")).toEqual([
          { id: 1 },
          { id: 2 },
          { id: 3 },
        ]);
        await db3.close();
      }
    },
    15_000,
  );

  it(
    "aborts in-flight createLibsqlDbDriver().close() WAL detach on FTS5 searchFilePath across microtask hops",
    async () => {
      const waitHops = async (hops: number): Promise<void> => {
        let gate: Promise<void> = Promise.resolve();
        for (let h = 0; h < hops; h++) {
          gate = gate.then(() => undefined);
        }
        await gate;
      };

      const dir = makeTempDir("detach-race-fts");
      for (let hops = 0; hops <= 10; hops++) {
        const mainUrl = pathToFileURL(path.join(dir, `main-h${hops}.db`)).href;
        const searchUrl = pathToFileURL(path.join(dir, `search-h${hops}.db`)).href;

        const handle = trackAsync(
          await createLibsqlDbDriver({
            url: mainUrl,
            searchUrl,
            searchMigrations: realSearchMigrations,
          }),
        );
        await handle.searchDb.run(
          "INSERT INTO search_index (rowid, body) VALUES (1, ?)",
          "alpha document",
        );

        const closeP = handle.close();
        await waitHops(hops);
        const sync = trackSync(createSyncSqlStorage({ filename: handle.searchFilePath, wal: true }));
        await closeP;

        expect(
          sync.exec<{ journal_mode: string }>("PRAGMA journal_mode").one().journal_mode.toLowerCase(),
        ).toBe("wal");
        sync.exec("INSERT INTO search_index (rowid, body) VALUES (2, ?)", "beta document from sync");

        const db2 = trackAsync(await LibsqlDb.open(searchUrl));
        expect(
          await db2.all<{ rowid: number }>(
            "SELECT rowid FROM search_index WHERE search_index MATCH ?",
            "beta",
          ),
        ).toEqual([{ rowid: 2 }]);
        await db2.run(
          "INSERT INTO search_index (rowid, body) VALUES (3, ?)",
          "gamma document from libsql",
        );
        sync.close?.();
        await db2.close();

        const db3 = trackAsync(await LibsqlDb.open(searchUrl));
        expect(
          (await db3.all<{ body: string }>("SELECT body FROM search_index ORDER BY rowid")).map(
            (row) => row.body,
          ),
        ).toEqual(["alpha document", "beta document from sync", "gamma document from libsql"]);
        await db3.close();
      }
    },
    15_000,
  );

  it("resets file: syncSql after PRAGMA query_only/locking_mode and preserves WAL when closing an EXCLUSIVE sync handle", async () => {
    const dir = makeTempDir("sync-pragmas-exclusive");
    const dbPath = path.join(dir, "pragmas.db");
    const dbUrl = pathToFileURL(dbPath).href;

    // 1. file: syncSql.reset() succeeds after query_only = ON, busy_timeout = 0, locking_mode = EXCLUSIVE
    const syncReset = trackSync(createSyncSqlStorage({ filename: dbPath, wal: true }));
    syncReset.exec("CREATE TABLE t (x INTEGER PRIMARY KEY)");
    syncReset.exec("INSERT INTO t VALUES (1)");
    syncReset.exec("PRAGMA query_only = ON");
    syncReset.exec("PRAGMA busy_timeout = 0");
    syncReset.exec("PRAGMA locking_mode = EXCLUSIVE");
    syncReset.reset?.();

    expect(syncReset.exec<{ query_only: number }>("PRAGMA query_only").one().query_only).toBe(0);
    expect(syncReset.exec<{ timeout: number }>("PRAGMA busy_timeout").one().timeout).toBe(5000);
    expect(
      syncReset.exec<{ locking_mode: string }>("PRAGMA locking_mode").one().locking_mode.toLowerCase(),
    ).toBe("normal");
    expect(syncReset.exec<{ foreign_keys: number }>("PRAGMA foreign_keys").one().foreign_keys).toBe(1);
    expect(
      syncReset.exec<{ journal_mode: string }>("PRAGMA journal_mode").one().journal_mode.toLowerCase(),
    ).toBe("wal");
    syncReset.close?.();

    // 2. Closing a syncSql handle that held PRAGMA locking_mode = EXCLUSIVE while LibsqlDb is open
    //    must release the exclusive lock before guarding WAL sidecars (zero split-brain / IOERR).
    const handle = trackAsync(
      await createLibsqlDbDriver({
        url: ":memory:",
        searchUrl: dbUrl,
        autoMigrate: false,
      }),
    );
    await handle.searchDb.run("CREATE TABLE t (x INTEGER PRIMARY KEY)");
    await handle.searchDb.run("INSERT INTO t VALUES (1)");

    const syncExclusive = trackSync(createSyncSqlStorage({ filename: dbPath, wal: true }));
    syncExclusive.exec("PRAGMA locking_mode = EXCLUSIVE; INSERT INTO t VALUES (10);");
    syncExclusive.close?.();

    await handle.searchDb.run("INSERT INTO t VALUES (2)");
    await handle.searchDb.run("INSERT INTO t VALUES (3)");

    const syncCheck = trackSync(createSyncSqlStorage({ filename: dbPath, wal: true }));
    expect(syncCheck.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray()).toEqual([
      { x: 1 },
      { x: 2 },
      { x: 3 },
      { x: 10 },
    ]);
    await handle.close();
    syncCheck.close?.();

    const reopened = trackAsync(await LibsqlDb.open(dbUrl));
    expect(await reopened.all<{ x: number }>("SELECT x FROM t ORDER BY x")).toEqual([
      { x: 1 },
      { x: 2 },
      { x: 3 },
      { x: 10 },
    ]);
  });

  it("exits WAL_HEAPMEMORY_MODE cleanly on file: syncSql.reset() without 5s lock deadlock", async () => {
    const dir = makeTempDir("sync-wal-heapmem-reset");

    for (const variant of [
      "fresh-populated",
      "fresh-empty",
      "reopened-after-libsql-close",
      "user-called-normal",
    ] as const) {
      const dbPath = path.join(dir, `${variant}.db`);
      const dbUrl = pathToFileURL(dbPath).href;

      if (variant === "reopened-after-libsql-close") {
        // Sole LibsqlDb.close() detaches WAL to DELETE (no -shm on disk).
        const initial = await LibsqlDb.open(dbUrl);
        await initial.run("CREATE TABLE legacy (x INT)");
        await initial.run("INSERT INTO legacy VALUES (9)");
        await initial.close();
        expect(existsSync(`${dbPath}-wal`)).toBe(false);
        expect(existsSync(`${dbPath}-shm`)).toBe(false);
      }

      const sync = trackSync(createSyncSqlStorage({ filename: dbPath, wal: true }));
      if (variant === "fresh-populated" || variant === "reopened-after-libsql-close") {
        sync.exec("PRAGMA locking_mode = EXCLUSIVE; CREATE TABLE t (x INT); INSERT INTO t VALUES (1);");
      } else if (variant === "fresh-empty") {
        sync.exec("PRAGMA locking_mode = EXCLUSIVE; SELECT 1 FROM sqlite_master;");
      } else {
        sync.exec(
          "PRAGMA locking_mode = EXCLUSIVE; CREATE TABLE t (x INT); INSERT INTO t VALUES (1); PRAGMA locking_mode = NORMAL;",
        );
      }
      expect(existsSync(`${dbPath}-shm`)).toBe(false);

      const started = performance.now();
      sync.reset?.();
      expect(performance.now() - started).toBeLessThan(2000);

      expect(
        sync.exec<{ locking_mode: string }>("PRAGMA locking_mode").one().locking_mode.toLowerCase(),
      ).toBe("normal");
      expect(
        sync.exec<{ journal_mode: string }>("PRAGMA journal_mode").one().journal_mode.toLowerCase(),
      ).toBe("wal");

      // Both a sibling createSyncSqlStorage and a sibling LibsqlDb must connect and share writes immediately.
      const sibSync = trackSync(createSyncSqlStorage({ filename: dbPath, wal: true }));
      sibSync.exec("CREATE TABLE sib (v INT); INSERT INTO sib VALUES (11);");
      const sibLibsql = trackAsync(await LibsqlDb.open(dbUrl));
      await sibLibsql.run("INSERT INTO sib VALUES (22)");
      expect(sync.exec<{ v: number }>("SELECT v FROM sib ORDER BY v").toArray()).toEqual([
        { v: 11 },
        { v: 22 },
      ]);
      expect(await sibLibsql.all<{ v: number }>("SELECT v FROM sib ORDER BY v")).toEqual([
        { v: 11 },
        { v: 22 },
      ]);

      sync.close?.();
      sibSync.close?.();
      await sibLibsql.close();
      expect(existsSync(`${dbPath}-wal`)).toBe(false);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);
    }
  });

  it(
    "races unawaited EXCLUSIVE LibsqlDb.close() against createSyncSqlStorage() across microtask hops without deleted-journal FDs or split-brain",
    async () => {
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

      const dir = makeTempDir("exclusive-close-sync-race");
      for (const variant of ["shm", "user-normal-shm", "heap", "heap-qo"] as const) {
        const isShm = variant === "shm" || variant === "user-normal-shm";
        for (const wal of [true, false]) {
          for (let hops = 0; hops <= 10; hops++) {
            const label = `${variant}-${wal ? "wal" : "nowal"}-h${hops}.db`;
            const dbPath = path.join(dir, label);
            const dbUrl = pathToFileURL(dbPath).href;

            const db1 = trackAsync(await LibsqlDb.open(dbUrl));
            if (isShm) {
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
              if (variant === "heap-qo") {
                await db1.run("PRAGMA query_only = ON");
              }
            }

            const t0 = performance.now();
            const closeP = db1.close();
            await waitHops(hops);

            const sync = trackSync(createSyncSqlStorage({ filename: dbPath, wal }));
            const initialRows = sync.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray();
            expect(initialRows.length).toBeGreaterThanOrEqual(1);
            sync.exec("INSERT INTO t VALUES (99)");
            await closeP;

            expect(deletedFdsFor(label)).toEqual([]);
            sync.close?.();

            // Regular -shm EXCLUSIVE releases before abortDetach on ALL hops 0..10;
            // WAL_HEAPMEMORY_MODE releases atomically via executeMultiple on hops >= 4
            // (on hops 0..3 node:sqlite opened before libsql's async close ran SQL,
            // where cross-engine WAL_HEAPMEMORY_MODE refuses PRAGMA journal_mode = DELETE
            // to preserve sync's writes).
            if (isShm || hops >= 4) {
              const db2 = trackAsync(await LibsqlDb.open(dbUrl));
              expect(performance.now() - t0).toBeLessThan(2000);
              const rows = await db2.all<{ x: number }>("SELECT x FROM t ORDER BY x");
              expect(rows.some((r) => r.x === 99)).toBe(true);
              await db2.close();
            }
          }
        }
      }
    },
    30_000,
  );

  it(
    "atomically guards WAL_HEAPMEMORY_MODE EXPLAIN and reset() against racing createSyncSqlStorage() without deleted -wal FDs or lost committed writes",
    async () => {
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

      const dir = makeTempDir("wal-heapmem-release-lock-race");

      // 1. WAL_HEAPMEMORY_MODE EXPLAIN (hops 0..10) x wal: true | false
      for (const wal of [true, false]) {
        let postDetachVerified = 0;
        for (let hops = 0; hops <= 10; hops++) {
          const label = `explain-${wal ? "wal" : "nowal"}-h${hops}.db`;
          const dbPath = path.join(dir, label);
          const dbUrl = pathToFileURL(dbPath).href;

          const db1 = trackAsync(await LibsqlDb.open(dbUrl));
          await db1.run("PRAGMA locking_mode = EXCLUSIVE");
          await db1.run("CREATE TABLE t (x INT)");
          await db1.run("INSERT INTO t VALUES (1)");

          const explainP = db1.all("EXPLAIN QUERY PLAN SELECT * FROM t");
          await waitHops(hops);

          const sync = trackSync(createSyncSqlStorage({ filename: dbPath, wal }));
          sync.exec("INSERT INTO t VALUES (777);");
          const [explainResult] = await Promise.allSettled([explainP]);

          expect(deletedFdsFor(label)).toEqual([]);
          const syncRows = sync.exec<{ x: number }>("SELECT x FROM t ORDER BY x").toArray();
          expect(syncRows.map((r) => r.x)).toEqual([1, 777]);

          if (explainResult.status === "fulfilled") {
            const db1Rows = await db1.all<{ x: number }>("SELECT x FROM t ORDER BY x");
            expect(db1Rows.map((r) => r.x)).toEqual([1, 777]);
            // Verify db1 stays open and usable after atomic release
            await db1.run("INSERT INTO t VALUES (778)");
            postDetachVerified += 1;
          }

          sync.close?.();
          await db1.close();

          const fresh = new DatabaseSync(dbPath, { readOnly: true });
          try {
            const freshRows = fresh
              .prepare("SELECT x FROM t ORDER BY x")
              .all() as Array<{ x: number }>;
            expect(freshRows.map((r) => r.x)).toEqual(
              explainResult.status === "fulfilled" ? [1, 777, 778] : [1, 777],
            );
          } finally {
            fresh.close();
          }
        }
        expect(postDetachVerified).toBeGreaterThan(0);
      }

      // 2. WAL_HEAPMEMORY_MODE reset() (hops 0..12) x wal: true | false
      for (const wal of [true, false]) {
        let postDetachVerified = 0;
        for (let hops = 0; hops <= 12; hops++) {
          const label = `reset-${wal ? "wal" : "nowal"}-h${hops}.db`;
          const dbPath = path.join(dir, label);
          const dbUrl = pathToFileURL(dbPath).href;

          const db1 = trackAsync(await LibsqlDb.open(dbUrl));
          await db1.run("PRAGMA locking_mode = EXCLUSIVE");
          await db1.run("CREATE TABLE t (x INT)");
          await db1.run("INSERT INTO t VALUES (1)");

          const resetP = db1.reset();
          await waitHops(hops);

          const sync = trackSync(createSyncSqlStorage({ filename: dbPath, wal }));
          const [resetResult] = await Promise.allSettled([resetP]);
          expect(deletedFdsFor(label)).toEqual([]);

          sync.exec("CREATE TABLE IF NOT EXISTS post_t (x INT); INSERT INTO post_t VALUES (777);");
          expect(deletedFdsFor(label)).toEqual([]);
          const syncRows = sync.exec<{ x: number }>("SELECT x FROM post_t ORDER BY x").toArray();
          expect(syncRows.map((r) => r.x)).toEqual([777]);

          if (resetResult.status === "fulfilled") {
            const db1Rows = await db1.all<{ x: number }>("SELECT x FROM post_t ORDER BY x");
            expect(db1Rows.map((r) => r.x)).toEqual([777]);
            await db1.run("INSERT INTO post_t VALUES (778)");
            postDetachVerified += 1;
          }

          sync.close?.();
          await db1.close();

          const fresh = new DatabaseSync(dbPath, { readOnly: true });
          try {
            const freshRows = fresh
              .prepare("SELECT x FROM post_t ORDER BY x")
              .all() as Array<{ x: number }>;
            expect(freshRows.map((r) => r.x)).toEqual(
              resetResult.status === "fulfilled" ? [777, 778] : [777],
            );
          } finally {
            fresh.close();
          }
        }
        expect(postDetachVerified).toBeGreaterThan(0);
      }
    },
    30_000,
  );
});
