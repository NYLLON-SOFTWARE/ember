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

describe("Tier 1 Area B: LibSQL DbDriver, Real Migrations, FTS5, D1 Facade & Sync SqlStorage", () => {
  const tempTracker = createTempTracker();
  const openHandles: LibsqlDbDriverHandle[] = [];
  const openSyncStorages: NodeSyncSqlStorage[] = [];

  afterEach(async () => {
    try {
      while (openSyncStorages.length > 0) {
        const storage = openSyncStorages.pop();
        storage?.close?.();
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

  it("T1-B1: createLibsqlDbDriver(:memory:) shares room/workspace DB and executes run/all", async () => {
    const dbApi = await loadDbApi();
    const migrations = await dbApi.readMigrationsFromDir(WORKER_MIGRATIONS_DIR);
    const handle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      migrations,
      autoMigrate: true,
    });
    openHandles.push(handle);

    const db = handle.driver.open("room");
    const shared = handle.driver.shared();
    expect(shared).not.toBeNull();

    const runResult = await db.run(
      `INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      "m1",
      "r1",
      "c1",
      "u1",
      "Ada",
      "<p>hello</p>",
      "2026-12-05T00:00:00Z",
      "2026-12-05T00:00:00Z",
    );
    expect(runResult).toBeUndefined();

    const fromRoom = await db.all<{ id: string; body: string }>(
      "SELECT id, body FROM messages WHERE id = ?",
      "m1",
    );
    expect(fromRoom).toEqual([{ id: "m1", body: "<p>hello</p>" }]);

    const fromShared = await shared!.all<{ id: string; body: string }>(
      "SELECT id, body FROM messages WHERE id = ?",
      "m1",
    );
    expect(fromShared).toEqual([{ id: "m1", body: "<p>hello</p>" }]);
  });

  it("T1-B2: file:-backed createLibsqlDbDriver persists rows across close and reopen", async () => {
    const dbApi = await loadDbApi();
    const migrations = await dbApi.readMigrationsFromDir(WORKER_MIGRATIONS_DIR);
    const searchMigrations = await dbApi.readMigrationsFromDir(WORKER_SEARCH_MIGRATIONS_DIR);
    const dir = await tempTracker.createDir("libsql-file");
    const mainUrl = dir.sqliteUrl("main.db");
    const searchUrl = dir.sqliteUrl("search.db");

    const first = await dbApi.createLibsqlDbDriver({
      url: mainUrl,
      searchUrl,
      migrations,
      searchMigrations,
      autoMigrate: true,
    });
    try {
      await first.driver.open("workspace").run(
        `INSERT INTO users (id, name, email_address, role, status, guest, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        "u-ada",
        "Ada Lovelace",
        "ada@example.com",
        1,
        0,
        0,
        "2026-12-05T00:00:00Z",
        "2026-12-05T00:00:00Z",
      );
    } finally {
      await first.close();
    }

    const reopened = await dbApi.createLibsqlDbDriver({
      url: mainUrl,
      searchUrl,
      migrations,
      searchMigrations,
      autoMigrate: true,
    });
    openHandles.push(reopened);

    const rows = await reopened.driver
      .open("workspace")
      .all<{ id: string; name: string; email_address: string }>(
        "SELECT id, name, email_address FROM users WHERE id = ?",
        "u-ada",
      );
    expect(rows).toEqual([
      { id: "u-ada", name: "Ada Lovelace", email_address: "ada@example.com" },
    ]);
  });

  it("T1-B3: LibsqlDb.batch executes multiple statements atomically and returns per-statement result arrays", async () => {
    const dbApi = await loadDbApi();
    const migrations = await dbApi.readMigrationsFromDir(WORKER_MIGRATIONS_DIR);
    const handle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      migrations,
      autoMigrate: true,
    });
    openHandles.push(handle);

    const db = handle.driver.open("room");
    const batchResults = await db.batch([
      {
        query: `INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          "m1",
          "r1",
          "c1",
          "u1",
          "Ada",
          "first",
          "2026-12-05T00:00:00Z",
          "2026-12-05T00:00:00Z",
        ],
      },
      {
        query: "SELECT body FROM messages WHERE id = ?",
        params: ["m1"],
      },
    ]);

    expect(batchResults).toEqual([[], [{ body: "first" }]]);
    expect(await db.all("SELECT id, body FROM messages WHERE id = ?", "m1")).toEqual([
      { id: "m1", body: "first" },
    ]);
  });

  it("T1-B4: applies all real main migrations and all search migrations into isolated databases", async () => {
    const dbApi = await loadDbApi();
    const diskMainFiles = await listSqlMigrationFiles(WORKER_MIGRATIONS_DIR);
    const diskSearchFiles = await listSqlMigrationFiles(WORKER_SEARCH_MIGRATIONS_DIR);
    const migrations = await dbApi.readMigrationsFromDir(WORKER_MIGRATIONS_DIR);
    const searchMigrations = await dbApi.readMigrationsFromDir(WORKER_SEARCH_MIGRATIONS_DIR);
    expect(migrations.length).toBeGreaterThanOrEqual(95);
    expect(migrations.map((m) => m.name)).toEqual(diskMainFiles);
    expect(searchMigrations.length).toBeGreaterThanOrEqual(7);
    expect(searchMigrations.map((m) => m.name)).toEqual(diskSearchFiles);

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

    const handle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      migrations,
      searchMigrations,
      autoMigrate: true,
    });
    openHandles.push(handle);

    const mainApplied = await handle.driver
      .open("workspace")
      .all<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id");
    expect(mainApplied.map((r) => r.name)).toEqual(migrations.map((m) => m.name));
    expect(mainApplied[0]?.name).toBe("0001_messages.sql");
    expect(mainApplied[mainApplied.length - 1]?.name).toBe(diskMainFiles[diskMainFiles.length - 1]);

    const mainTables = await handle.driver
      .open("workspace")
      .all<{ name: string }>(MIGRATED_TABLES_QUERY);
    expect(mainTables.map((t) => t.name)).toEqual(expectedMainTables);
    expect(mainTables.map((t) => t.name)).not.toContain("search_index");

    const searchApplied = await handle.driver
      .open("search")
      .all<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id");
    expect(searchApplied.map((r) => r.name)).toEqual(searchMigrations.map((m) => m.name));
    expect(searchApplied[0]?.name).toBe("0001_search_index.sql");
    expect(searchApplied[searchApplied.length - 1]?.name).toBe(
      diskSearchFiles[diskSearchFiles.length - 1],
    );

    const searchTables = await handle.driver
      .open("search")
      .all<{ name: string }>(MIGRATED_TABLES_QUERY);
    expect(searchTables.map((t) => t.name)).toEqual(expectedSearchTables);
    expect(searchTables.map((t) => t.name)).not.toContain("messages");
  });

  it("T1-B5: search DB FTS5 supports Porter stemming and highlight() markers", async () => {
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
        params: [1001, "m-fts-1", "r1", JSON.stringify({ id: "m-fts-1" })],
      },
      {
        query: "INSERT INTO search_index (rowid, body) VALUES (?, ?)",
        params: [1001, "Analytical engines running swiftly"],
      },
    ]);

    const hits = await searchDb.all<{ number: number; marked: string }>(
      `SELECT search_index.rowid AS number, highlight(search_index, 0, char(1), char(2)) AS marked
       FROM search_index
       WHERE search_index MATCH ?`,
      "run",
    );

    expect(hits).toEqual([
      {
        number: 1001,
        marked: "Analytical engines \u0001running\u0002 swiftly",
      },
    ]);
  });

  it("T1-B6: handle.d1 facade supports prepare, bind, run, all, first, raw, and batch over shared DB", async () => {
    const dbApi = await loadDbApi();
    const migrations = await dbApi.readMigrationsFromDir(WORKER_MIGRATIONS_DIR);
    const handle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      migrations,
      autoMigrate: true,
    });
    openHandles.push(handle);

    const runRes = await handle.d1
      .prepare(
        `INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        "m1",
        "r1",
        "c1",
        "u1",
        "Ada",
        "<p>from d1</p>",
        "2026-12-05T00:00:00Z",
        "2026-12-05T00:00:00Z",
      )
      .run();
    expect(runRes.success).toBe(true);

    const allRes = await handle.d1
      .prepare("SELECT id, body FROM messages WHERE id = ?")
      .bind("m1")
      .all<{ id: string; body: string }>();
    expect(allRes.success).toBe(true);
    expect(allRes.results).toEqual([{ id: "m1", body: "<p>from d1</p>" }]);
    expect(allRes.meta.rows_read).toBe(1);

    const firstBody = await handle.d1
      .prepare("SELECT id, body FROM messages WHERE id = ?")
      .bind("m1")
      .first<string>("body");
    expect(firstBody).toBe("<p>from d1</p>");

    const rawRows = await handle.d1
      .prepare("SELECT id, body FROM messages WHERE id = ?")
      .bind("m1")
      .raw();
    expect(rawRows).toEqual([["m1", "<p>from d1</p>"]]);

    const batchRes = await handle.d1.batch([
      handle.d1
        .prepare(
          `INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          "m2",
          "r1",
          "c2",
          "u1",
          "Ada",
          "<p>batch d1</p>",
          "2026-12-05T00:00:01Z",
          "2026-12-05T00:00:01Z",
        ),
      handle.d1.prepare("SELECT id, body FROM messages WHERE id = ?").bind("m2"),
    ]);
    expect(batchRes).toHaveLength(2);
    expect(batchRes[1]?.results).toEqual([{ id: "m2", body: "<p>batch d1</p>" }]);

    const visibleInDriver = await handle.driver
      .open("room")
      .all<{ id: string }>("SELECT id FROM messages ORDER BY id");
    expect(visibleInDriver).toEqual([{ id: "m1" }, { id: "m2" }]);
  });

  it("T1-B7: createSyncSqlStorage supports transactionSync, exec, columnNames, toArray, raw, and rowsRead", async () => {
    const dbApi = await loadDbApi();
    const sql = dbApi.createSyncSqlStorage();
    openSyncStorages.push(sql);

    sql.transactionSync(() => {
      sql.exec("CREATE TABLE items (id TEXT PRIMARY KEY, n INTEGER NOT NULL)");
      sql.exec("INSERT INTO items (id, n) VALUES (?, ?)", "a", 1);
      sql.exec("INSERT INTO items (id, n) VALUES (?, ?)", "b", 2);
    });

    const cur = sql.exec<{ id: string; n: number }>("SELECT id, n FROM items ORDER BY n");
    expect(cur.columnNames).toEqual(["id", "n"]);
    expect(cur.toArray()).toEqual([
      { id: "a", n: 1 },
      { id: "b", n: 2 },
    ]);
    expect(cur.rowsRead).toBeGreaterThanOrEqual(2);

    const rawCur = sql.exec("SELECT id, n FROM items ORDER BY n");
    expect(Array.from(rawCur.raw())).toEqual([
      ["a", 1],
      ["b", 2],
    ]);

    sql.reset?.();
    sql.close?.();
  });
});
