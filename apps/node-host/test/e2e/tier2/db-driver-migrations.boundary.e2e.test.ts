import { afterEach, describe, expect, it } from "vitest";
import {
  CORE_MAIN_TABLES,
  CORE_SEARCH_TABLES,
  deriveExpectedTablesFromMigrations,
  listSqlMigrationFiles,
  WORKER_MIGRATIONS_DIR,
  WORKER_SEARCH_MIGRATIONS_DIR,
} from "../helpers/ember-fixtures.ts";
import {
  loadDbApi,
  type LibsqlDbDriverHandle,
  type NodeSyncSqlStorage,
} from "../helpers/node-host-api.ts";
import { createTempTracker } from "../helpers/temp.ts";

const MIGRATED_TABLES_QUERY = `SELECT name FROM sqlite_master WHERE type = 'table'
  AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name <> 'd1_migrations' ORDER BY name`;

const NOW = "2026-12-05T00:00:00Z";

describe("Tier 2 Area B: LibSQL DbDriver, Migrations, Cascades, FTS5 & WAL Bridge Boundary Cases", () => {
  const tempTracker = createTempTracker();
  const openHandles: LibsqlDbDriverHandle[] = [];
  const openSyncStorages: NodeSyncSqlStorage[] = [];

  afterEach(async () => {
    try {
      while (openSyncStorages.length > 0) {
        openSyncStorages.pop()?.close?.();
      }
      while (openHandles.length > 0) {
        const handle = openHandles.pop();
        if (handle) {
          await handle.close();
        }
      }
    } finally {
      await tempTracker.cleanupAll();
    }
  });

  it("T2-B1: batch([]) resolves to [] on both main and search DBs", async () => {
    const dbApi = await loadDbApi();
    const handle = await dbApi.createLibsqlDbDriver({ url: ":memory:" });
    openHandles.push(handle);

    expect(await handle.driver.open("room").batch([])).toEqual([]);
    expect(await handle.driver.open("search").batch([])).toEqual([]);
  });

  it("T2-B2: batch() rolls back atomically on UNIQUE constraint violation", async () => {
    const dbApi = await loadDbApi();
    const migrations = await dbApi.readMigrationsFromDir(WORKER_MIGRATIONS_DIR);
    const handle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      migrations,
      autoMigrate: true,
    });
    openHandles.push(handle);

    const db = handle.driver.open("room");
    const insertSql = `INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

    await db.run(insertSql, "m1", "r1", "c1", "u1", "Ada", "first", NOW, NOW);

    await expect(
      db.batch([
        { query: insertSql, params: ["m2", "r1", "c2", "u1", "Ada", "second", NOW, NOW] },
        { query: insertSql, params: ["m1", "r1", "c3", "u1", "Ada", "duplicate", NOW, NOW] },
      ]),
    ).rejects.toThrow(/UNIQUE constraint failed: messages\.id/);

    const ids = await db.all<{ id: string }>("SELECT id FROM messages ORDER BY id");
    expect(ids).toEqual([{ id: "m1" }]);
  });

  it("T2-B3: PRAGMA foreign_keys = ON cascades deletes on boosts and memberships", async () => {
    const dbApi = await loadDbApi();
    const migrations = await dbApi.readMigrationsFromDir(WORKER_MIGRATIONS_DIR);
    const handle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      migrations,
      autoMigrate: true,
    });
    openHandles.push(handle);

    const db = handle.driver.open("workspace");
    const fk = await db.all<{ foreign_keys: number }>("PRAGMA foreign_keys");
    expect(fk[0]?.foreign_keys).toBe(1);

    await db.batch([
      {
        query: `INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: ["m1", "r1", "c1", "u1", "Ada", "hi", NOW, NOW],
      },
      {
        query: `INSERT INTO boosts (id, room_id, message_id, booster_id, booster_name, content, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
        params: ["b1", "r1", "m1", "u1", "Ada", "🔥", NOW],
      },
      {
        query: `INSERT INTO users (id, name, role, status, guest, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
        params: ["u1", "Ada", 1, 0, 0, NOW, NOW],
      },
      {
        query: `INSERT INTO rooms (id, kind, name, creator_id, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)`,
        params: ["r1", "open", "general", "u1", NOW, NOW],
      },
      {
        query: `INSERT INTO memberships (room_id, user_id, involvement, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?)`,
        params: ["r1", "u1", "mentions", NOW, NOW],
      },
    ]);

    await db.run("DELETE FROM messages WHERE id = ?", "m1");
    expect(await db.all("SELECT * FROM boosts WHERE message_id = ?", "m1")).toEqual([]);

    await db.run("DELETE FROM rooms WHERE id = ?", "r1");
    expect(await db.all("SELECT * FROM memberships WHERE room_id = ?", "r1")).toEqual([]);
  });

  it("T2-B4: PRAGMA foreign_keys = ON cascades past_huddles and session_addresses across file: reopen", async () => {
    const dbApi = await loadDbApi();
    const migrations = await dbApi.readMigrationsFromDir(WORKER_MIGRATIONS_DIR);
    const dir = await tempTracker.createDir("fk-reopen");
    const mainUrl = dir.sqliteUrl("main.db");

    const first = await dbApi.createLibsqlDbDriver({
      url: mainUrl,
      migrations,
      autoMigrate: true,
    });
    try {
      await first.driver.open("workspace").batch([
        {
          query: `INSERT INTO users (id, name, role, status, guest, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?)`,
          params: ["u1", "Ada", 1, 0, 0, NOW, NOW],
        },
        {
          query: `INSERT INTO rooms (id, kind, name, creator_id, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?)`,
          params: ["r1", "open", "general", "u1", NOW, NOW],
        },
        {
          query: `INSERT INTO past_huddles (message_id, room_id, started_at, ended_at, user_ids, replies)
                  VALUES (?, ?, ?, ?, ?, ?)`,
          params: ["hm1", "r1", NOW, NOW, '["u1"]', 0],
        },
        {
          query: `INSERT INTO sessions (id, user_id, token_digest, ip_address, user_agent, last_active_at, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          params: ["s1", "u1", "digest-1", "198.51.100.1", "test", NOW, NOW, NOW],
        },
        {
          query: "INSERT INTO session_addresses (session_id, ip_address) VALUES (?, ?)",
          params: ["s1", "198.51.100.1"],
        },
      ]);
    } finally {
      await first.close();
    }

    // Reopen fresh connection on the same file: DB and verify FK enforcement persists.
    const reopened = await dbApi.createLibsqlDbDriver({
      url: mainUrl,
      migrations,
      autoMigrate: true,
    });
    openHandles.push(reopened);

    const db = reopened.driver.open("workspace");
    const fk = await db.all<{ foreign_keys: number }>("PRAGMA foreign_keys");
    expect(fk[0]?.foreign_keys).toBe(1);

    await db.run("DELETE FROM rooms WHERE id = ?", "r1");
    expect(await db.all("SELECT * FROM past_huddles WHERE room_id = ?", "r1")).toEqual([]);

    await db.run("DELETE FROM sessions WHERE id = ?", "s1");
    expect(await db.all("SELECT * FROM session_addresses WHERE session_id = ?", "s1")).toEqual([]);
  });

  it("T2-B5: search DB is strictly isolated from room/workspace/shared DB even when searchUrl is omitted", async () => {
    const dbApi = await loadDbApi();
    const migrations = await dbApi.readMigrationsFromDir(WORKER_MIGRATIONS_DIR);
    const searchMigrations = await dbApi.readMigrationsFromDir(WORKER_SEARCH_MIGRATIONS_DIR);

    const handle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      migrations,
      searchMigrations,
      autoMigrate: true,
    });
    openHandles.push(handle);

    const searchDb = handle.driver.open("search");
    const roomDb = handle.driver.open("room");
    const workspaceDb = handle.driver.open("workspace");
    const sharedDb = handle.driver.shared();
    expect(sharedDb).not.toBeNull();

    const expectedMainTables = deriveExpectedTablesFromMigrations(migrations);
    const expectedSearchTables = deriveExpectedTablesFromMigrations(searchMigrations);
    expect(expectedMainTables.length).toBeGreaterThanOrEqual(51);
    for (const coreTable of CORE_MAIN_TABLES) {
      expect(expectedMainTables).toContain(coreTable);
    }
    expect(expectedSearchTables.length).toBeGreaterThanOrEqual(13);
    for (const coreTable of CORE_SEARCH_TABLES) {
      expect(expectedSearchTables).toContain(coreTable);
    }

    const searchTables = await searchDb.all<{ name: string }>(MIGRATED_TABLES_QUERY);
    expect(searchTables.map((t) => t.name)).toEqual(expectedSearchTables);
    await expect(searchDb.all("SELECT * FROM messages")).rejects.toThrow(/no such table/i);

    for (const db of [roomDb, workspaceDb, sharedDb!]) {
      const tables = await db.all<{ name: string }>(MIGRATED_TABLES_QUERY);
      expect(tables.map((t) => t.name)).toEqual(expectedMainTables);
      await expect(db.all("SELECT * FROM search_index")).rejects.toThrow(/no such table/i);
    }
  });

  it("T2-B6: FTS5 supports prefix, quoted phrases, private-use delimiters, and MARKED_PAGE highlight queries", async () => {
    const dbApi = await loadDbApi();
    const searchMigrations = await dbApi.readMigrationsFromDir(WORKER_SEARCH_MIGRATIONS_DIR);
    const handle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      searchMigrations,
      autoMigrate: true,
    });
    openHandles.push(handle);

    const searchDb = handle.driver.open("search");
    await searchDb.batch([
      {
        query: "INSERT INTO search_messages (id, message_id, room_id, message) VALUES (?, ?, ?, ?)",
        params: [1, "m1", "r1", '{"id":"m1"}'],
      },
      {
        query: "INSERT INTO search_index (rowid, body) VALUES (?, ?)",
        params: [1, "The analytical engine (v2) computed C++ & JSON!"],
      },
      {
        query: "INSERT INTO search_messages (id, message_id, room_id, message) VALUES (?, ?, ?, ?)",
        params: [2, "m2", "r2", '{"id":"m2"}'],
      },
      {
        query: "INSERT INTO search_index (rowid, body) VALUES (?, ?)",
        params: [2, "\uE000key1\uE001 hello analytical world"],
      },
      {
        query: "INSERT INTO search_messages (id, message_id, room_id, message) VALUES (?, ?, ?, ?)",
        params: [3, "m3", "r1", '{"id":"m3"}'],
      },
      {
        query: "INSERT INTO search_index (rowid, body) VALUES (?, ?)",
        params: [3, "engine analytical reversed"],
      },
    ]);

    // (a) Prefix query matches all 3 rows.
    const prefixHits = await searchDb.all<{ rowid: number }>(
      "SELECT rowid FROM search_index WHERE search_index MATCH ? ORDER BY rowid",
      "analyt*",
    );
    expect(prefixHits.map((r) => r.rowid)).toEqual([1, 2, 3]);

    // (b) Quoted phrase matches ONLY row 1 (not row 3 where words are reversed).
    const phraseHits = await searchDb.all<{ rowid: number }>(
      "SELECT rowid FROM search_index WHERE search_index MATCH ? ORDER BY rowid",
      '"analytical engine"',
    );
    expect(phraseHits.map((r) => r.rowid)).toEqual([1]);

    // (c) Special-char quoted literal and private-use delimiter token match cleanly.
    const cppHits = await searchDb.all<{ rowid: number }>(
      "SELECT rowid FROM search_index WHERE search_index MATCH ?",
      '"C++"',
    );
    expect(cppHits.map((r) => r.rowid)).toEqual([1]);

    const privateKeyHits = await searchDb.all<{ rowid: number }>(
      "SELECT rowid FROM search_index WHERE search_index MATCH ?",
      '"\uE000key1\uE001"',
    );
    expect(privateKeyHits.map((r) => r.rowid)).toEqual([2]);

    // (d) Exact MARKED_PAGE query shape from search-index.ts with ?1, ?2, json_each, and highlight().
    const marked = await searchDb.all<{ number: number; message: string; marked: string }>(
      `SELECT search_index.rowid AS number, search_messages.message, highlight(search_index, 0, char(1), char(2)) AS marked
       FROM search_index JOIN search_messages ON search_messages.id = search_index.rowid
       WHERE search_index MATCH ?1 AND search_index.rowid IN (SELECT value FROM json_each(?2))
       ORDER BY number`,
      '"analytical engine"',
      JSON.stringify([1, 2, 3]),
    );
    expect(marked).toEqual([
      {
        number: 1,
        message: '{"id":"m1"}',
        marked: "The \u0001analytical engine\u0002 (v2) computed C++ & JSON!",
      },
    ]);
  });

  it("T2-B7: intMode 'number' preserves Number.MAX_SAFE_INTEGER and 53-bit composite IDs as JS numbers", async () => {
    const dbApi = await loadDbApi();
    const searchMigrations = await dbApi.readMigrationsFromDir(WORKER_SEARCH_MIGRATIONS_DIR);
    const handle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      searchMigrations,
      autoMigrate: true,
    });
    openHandles.push(handle);

    const searchDb = handle.driver.open("search");
    const compositeId = Date.parse("2026-12-05T00:00:00Z") * 1024 + 511;

    await searchDb.batch([
      {
        query: "INSERT INTO search_rooms (room_id, seq) VALUES (?, ?)",
        params: ["deleted-room", Number.MAX_SAFE_INTEGER],
      },
      {
        query: "INSERT INTO search_messages (id, message_id, room_id) VALUES (?, ?, ?)",
        params: [compositeId, "m-big", "r1"],
      },
    ]);

    const rooms = await searchDb.all<{ seq: unknown }>(
      "SELECT seq FROM search_rooms WHERE room_id = ?",
      "deleted-room",
    );
    expect(typeof rooms[0]?.seq).toBe("number");
    expect(rooms[0]?.seq).toBe(Number.MAX_SAFE_INTEGER);

    const msgs = await searchDb.all<{ id: unknown }>(
      "SELECT id FROM search_messages WHERE message_id = ?",
      "m-big",
    );
    expect(typeof msgs[0]?.id).toBe("number");
    expect(msgs[0]?.id).toBe(compositeId);
  });

  it("T2-B8: LibsqlDb returns plain objects with last-column-wins duplicate columns in all() and batch()", async () => {
    const dbApi = await loadDbApi();
    const handle = await dbApi.createLibsqlDbDriver({ url: ":memory:" });
    openHandles.push(handle);

    const db = handle.driver.open("room");
    const sql = "SELECT 1 AS dup, 2 AS dup, 'last' AS name, NULL AS empty";

    const allRows = await db.all<Record<string, unknown>>(sql);
    const row1 = allRows[0]!;
    expect(Object.getPrototypeOf(row1)).toBe(Object.prototype);
    expect(Object.keys(row1)).toEqual(["dup", "name", "empty"]);
    expect(row1["dup"]).toBe(2);
    expect(row1["name"]).toBe("last");
    expect(row1["empty"]).toBeNull();
    expect(structuredClone(row1)).toEqual({ dup: 2, name: "last", empty: null });

    const batchRows = await db.batch([{ query: sql, params: [] }]);
    const row2 = (batchRows[0] as Record<string, unknown>[])[0]!;
    expect(Object.getPrototypeOf(row2)).toBe(Object.prototype);
    expect(Object.keys(row2)).toEqual(["dup", "name", "empty"]);
    expect(row2["dup"]).toBe(2);
    expect(row2["empty"]).toBeNull();
    expect(structuredClone(row2)).toEqual({ dup: 2, name: "last", empty: null });
  });

  it("T2-B9: applyMigrations() and applyD1Migrations() are idempotent without duplicating records or wiping data", async () => {
    const dbApi = await loadDbApi();
    const migrations = await dbApi.readMigrationsFromDir(WORKER_MIGRATIONS_DIR);
    const searchMigrations = await dbApi.readMigrationsFromDir(WORKER_SEARCH_MIGRATIONS_DIR);

    const handle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      migrations,
      searchMigrations,
      autoMigrate: true,
    });
    openHandles.push(handle);

    await handle.driver.open("room").run(
      `INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      "m-keep",
      "r1",
      "c1",
      "u1",
      "Ada",
      "<p>preserved</p>",
      NOW,
      NOW,
    );
    await handle.driver
      .open("search")
      .run("INSERT INTO search_rooms (room_id, seq) VALUES (?, ?)", "r1", 7);

    // Re-apply via both handle.applyMigrations() and applyD1Migrations().
    await handle.applyMigrations();
    await dbApi.applyD1Migrations(handle.d1, migrations);

    const diskMainFiles = await listSqlMigrationFiles(WORKER_MIGRATIONS_DIR);
    const diskSearchFiles = await listSqlMigrationFiles(WORKER_SEARCH_MIGRATIONS_DIR);
    expect(diskMainFiles.length).toBeGreaterThanOrEqual(95);
    expect(diskSearchFiles.length).toBeGreaterThanOrEqual(7);

    const mainCount = await handle.driver
      .open("workspace")
      .all<{ n: number }>("SELECT COUNT(*) AS n FROM d1_migrations");
    expect(mainCount[0]?.n).toBe(diskMainFiles.length);

    const searchCount = await handle.driver
      .open("search")
      .all<{ n: number }>("SELECT COUNT(*) AS n FROM d1_migrations");
    expect(searchCount[0]?.n).toBe(diskSearchFiles.length);

    expect(await handle.driver.open("room").all("SELECT id FROM messages WHERE id = ?", "m-keep")).toEqual([
      { id: "m-keep" },
    ]);
    expect(
      await handle.driver.open("search").all("SELECT room_id, seq FROM search_rooms WHERE room_id = ?", "r1"),
    ).toEqual([{ room_id: "r1", seq: 7 }]);
  });

  it("T2-B10: WAL bridge shares live data bidirectionally between async @libsql/client and sync node:sqlite", async () => {
    const dbApi = await loadDbApi();
    const searchMigrations = await dbApi.readMigrationsFromDir(WORKER_SEARCH_MIGRATIONS_DIR);
    const dir = await tempTracker.createDir("wal-bridge");
    const searchPath = dir.path("search.db");
    const searchUrl = dir.sqliteUrl("search.db");

    const handle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      searchUrl,
      searchMigrations,
      autoMigrate: true,
    });
    openHandles.push(handle);

    const syncSql = dbApi.createSyncSqlStorage({ filename: searchPath, wal: true });
    openSyncStorages.push(syncSql);

    // (a) Write via async libSQL -> read immediately via sync node:sqlite.
    const asyncSearch = handle.driver.open("search");
    await asyncSearch.batch([
      { query: "INSERT INTO search_rooms (room_id, seq) VALUES (?, ?)", params: ["r-async", 12] },
      {
        query: "INSERT INTO search_index (rowid, body) VALUES (?, ?)",
        params: [101, "async libsql beacon"],
      },
    ]);

    const seenBySync = syncSql
      .exec<{ room_id: string; seq: number }>("SELECT room_id, seq FROM search_rooms WHERE room_id = ?", "r-async")
      .toArray();
    expect(seenBySync).toEqual([{ room_id: "r-async", seq: 12 }]);

    // (b) Write via sync node:sqlite -> search immediately via async libSQL FTS5.
    syncSql.exec("INSERT INTO search_rooms (room_id, seq) VALUES (?, ?)", "r-sync", 34);
    syncSql.exec("INSERT INTO search_index (rowid, body) VALUES (?, ?)", 202, "synchronous lantern signal");

    const seenByAsync = await asyncSearch.all<{ rowid: number }>(
      "SELECT rowid FROM search_index WHERE search_index MATCH ?",
      "lantern",
    );
    expect(seenByAsync).toEqual([{ rowid: 202 }]);

    // (c) Throwing inside syncSql.transactionSync rolls back cleanly.
    expect(() =>
      syncSql.transactionSync(() => {
        syncSql.exec("INSERT INTO search_rooms (room_id, seq) VALUES (?, ?)", "r-aborted", 99);
        throw new Error("abort-sync-tx");
      }),
    ).toThrow("abort-sync-tx");

    const afterRollback = await asyncSearch.all(
      "SELECT room_id FROM search_rooms WHERE room_id = ?",
      "r-aborted",
    );
    expect(afterRollback).toEqual([]);
  });

  it("T2-B11: D1 facade reports accurate meta.rows_read, null on empty first(), and [] on batch([])", async () => {
    const dbApi = await loadDbApi();
    const migrations = await dbApi.readMigrationsFromDir(WORKER_MIGRATIONS_DIR);
    const handle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      migrations,
      autoMigrate: true,
    });
    openHandles.push(handle);

    const inserts = Array.from({ length: 6 }, (_, i) =>
      handle.d1
        .prepare(
          `INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(`m-${i}`, "rA", `c-${i}`, "u1", "Ada", `msg ${i}`, NOW, NOW),
    );
    await handle.d1.batch(inserts);

    const resA = await handle.d1
      .prepare("SELECT * FROM messages WHERE room_id = ?")
      .bind("rA")
      .all();
    expect(resA.results).toHaveLength(6);
    expect(resA.meta.rows_read).toBe(6);

    const resB = await handle.d1
      .prepare("SELECT * FROM messages WHERE room_id = ?")
      .bind("rB")
      .all();
    expect(resB.results).toEqual([]);
    expect(resB.meta.rows_read).toBe(0);

    expect(
      await handle.d1.prepare("SELECT id FROM messages WHERE room_id = ?").bind("rB").first(),
    ).toBeNull();
    expect(
      await handle.d1.prepare("SELECT id FROM messages WHERE room_id = ?").bind("rB").first("id"),
    ).toBeNull();

    expect(await handle.d1.batch([])).toEqual([]);
  });
});
