import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createClient, type Client } from "@libsql/client";
import { createNodeHost, loadWorkerModule } from "@ember/node-host";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FencedTursoDb, TursoDbDriver, isReadOnlySqliteStatement } from "./db-driver.ts";
import { TursoDoStateStore } from "./do-state-store.ts";
import { LeaseManager, StaleLeaseError, acquireLease } from "./lease.ts";
import { applyVercelMigrations } from "./migrations.ts";

const cleanupDirs: string[] = [];
const openClients: Client[] = [];

async function openTempClient(name = "turso.db"): Promise<{ client: Client; url: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ember-vercel-db-"));
  cleanupDirs.push(dir);
  const url = pathToFileURL(path.join(dir, name)).href;
  const client = createClient({ url });
  openClients.push(client);
  return { client, url };
}

afterEach(async () => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("isReadOnlySqliteStatement", () => {
  it("classifies read-only queries vs mutating statements (including RETURNING and WITH DML)", () => {
    expect(isReadOnlySqliteStatement("SELECT * FROM messages WHERE room_id = ?")).toBe(true);
    expect(isReadOnlySqliteStatement("/* comment */ -- line\n SELECT 1;")).toBe(true);
    expect(isReadOnlySqliteStatement("EXPLAIN QUERY PLAN SELECT 1")).toBe(true);
    expect(
      isReadOnlySqliteStatement(
        `WITH RECURSIVE walked AS (SELECT id FROM search_messages LIMIT 1 UNION ALL SELECT id FROM walked) SELECT * FROM walked`,
      ),
    ).toBe(true);
    expect(isReadOnlySqliteStatement("SELECT 'UPDATE users SET admin = 1' AS txt")).toBe(true);

    // Mutating queries and all PRAGMAs must return false so they run under the atomic Turso lease fence.
    expect(isReadOnlySqliteStatement("PRAGMA table_info(messages)")).toBe(false);
    expect(isReadOnlySqliteStatement("PRAGMA user_version(123)")).toBe(false);
    expect(isReadOnlySqliteStatement("PRAGMA optimize")).toBe(false);
    expect(
      isReadOnlySqliteStatement(
        "UPDATE blobs SET content_type = ? WHERE id = ? RETURNING *",
      ),
    ).toBe(false);
    expect(isReadOnlySqliteStatement("INSERT INTO users (id) VALUES (?) RETURNING id")).toBe(false);
    expect(isReadOnlySqliteStatement("DELETE FROM sessions WHERE id = ? RETURNING *")).toBe(false);
    expect(
      isReadOnlySqliteStatement("WITH cte AS (SELECT 1) UPDATE users SET name = 'x'"),
    ).toBe(false);
    expect(isReadOnlySqliteStatement("PRAGMA foreign_keys = ON")).toBe(false);
    expect(isReadOnlySqliteStatement("SELECT 1; DELETE FROM users")).toBe(false);
    expect(isReadOnlySqliteStatement("")).toBe(false);
  });
});

describe("applyVercelMigrations & FencedTursoDb", () => {
  it("applies all Ember main and FTS5 search migrations idempotently to a single DB", async () => {
    const { client } = await openTempClient();
    const leaseManager = new LeaseManager({
      client,
      holder: "daemon-migrator",
      renewIntervalMs: 60_000,
    });
    await leaseManager.start();

    try {
      const first = await applyVercelMigrations({ mainClient: client, leaseManager });
      expect(first.mainApplied.length).toBeGreaterThanOrEqual(99);
      expect(first.searchApplied.length).toBeGreaterThanOrEqual(7);

      // Re-running is a zero-op.
      const second = await applyVercelMigrations({ mainClient: client, leaseManager });
      expect(second.mainApplied).toEqual([]);
      expect(second.searchApplied).toEqual([]);

      // Verify FTS5 porter table & highlight() work in the same DB alongside main tables.
      const driver = new TursoDbDriver({ mainClient: client, leaseManager });
      const searchDb = driver.open("search");
      await searchDb.batch([
        {
          query:
            "INSERT INTO search_messages (id, message_id, room_id, body) VALUES (1, 'm1', 'r1', 'hi')".replace(
              ", body)",
              ")",
            ).replace(", 'hi')", ")"),
          params: [],
        },
        {
          query: "INSERT INTO search_index (rowid, body) VALUES (1, ?)",
          params: ["running quickly through the forest"],
        },
      ]);
      const hits = await searchDb.all<{ rowid: number; marked: string }>(
        `SELECT rowid, highlight(search_index, 0, '[', ']') AS marked FROM search_index WHERE search_index MATCH ?`,
        "run",
      );
      expect(hits).toEqual([{ rowid: 1, marked: "[running] quickly through the forest" }]);
    } finally {
      await leaseManager.shutdown();
    }
  });

  it("supports an optional split search database while fencing both main and search writes", async () => {
    const { client: mainClient } = await openTempClient("main.db");
    const { client: searchClient } = await openTempClient("search.db");

    const leaseManager = new LeaseManager({
      client: mainClient,
      mirrorClients: [searchClient],
      holder: "daemon-split",
      renewIntervalMs: 60_000,
    });
    await leaseManager.start();

    try {
      const report = await applyVercelMigrations({
        mainClient,
        searchClient,
        leaseManager,
      });
      expect(report.mainApplied.length).toBeGreaterThanOrEqual(99);
      expect(report.searchApplied.length).toBeGreaterThanOrEqual(7);

      const driver = new TursoDbDriver({ mainClient, searchClient, leaseManager });
      expect(driver.open("room")).toBe(driver.shared());
      expect(driver.open("workspace")).toBe(driver.shared());
      expect(driver.open("search")).not.toBe(driver.shared());

      // Stale takeover on searchClient blocks fenced writes through searchDb.
      await acquireLease(searchClient, "intruder", 10_000, { force: true });
      await expect(
        driver
          .open("search")
          .run("INSERT INTO search_rooms (room_id, seq) VALUES (?, ?)", "r1", 1),
      ).rejects.toBeInstanceOf(StaleLeaseError);
    } finally {
      await leaseManager.shutdown();
    }
  });

  it("fences mutating db.all(... RETURNING *) calls so a stale Daemon cannot leak writes", async () => {
    const { client } = await openTempClient();
    const onLost = vi.fn();
    const leaseManager = new LeaseManager({
      client,
      holder: "daemon-old",
      renewIntervalMs: 60_000,
      onLeaseLost: onLost,
    });
    await leaseManager.start();

    await client.execute("CREATE TABLE blobs_test (id TEXT PRIMARY KEY, status TEXT NOT NULL)");
    const db = new FencedTursoDb(client, leaseManager);
    const inserted = await db.all<{ id: string; status: string }>(
      "INSERT INTO blobs_test (id, status) VALUES (?, ?) RETURNING id, status",
      "b1",
      "pending",
    );
    expect(inserted).toEqual([{ id: "b1", status: "pending" }]);

    // Another host takes over the lease.
    await acquireLease(client, "daemon-new", 10_000, { force: true });

    // `UPDATE ... RETURNING` via db.all() MUST be fenced and rejected!
    await expect(
      db.all(
        "UPDATE blobs_test SET status = ? WHERE id = ? RETURNING *",
        "corrupted",
        "b1",
      ),
    ).rejects.toBeInstanceOf(StaleLeaseError);
    expect(onLost).toHaveBeenCalledTimes(1);

    const check = await client.execute("SELECT status FROM blobs_test WHERE id = 'b1'");
    expect(check.rows[0]?.[0]).toBe("pending");
    await leaseManager.shutdown();
  });

  it("runs Ember's real Worker through createNodeHost with TursoDbDriver and TursoDoStateStore", async () => {
    const { client } = await openTempClient("ember.db");
    const leaseManager = new LeaseManager({
      client,
      holder: "daemon-ember",
      renewIntervalMs: 60_000,
    });
    await leaseManager.start();
    await applyVercelMigrations({ mainClient: client, leaseManager });

    const dbDriver = new TursoDbDriver({ mainClient: client, leaseManager });
    const doStateStore = new TursoDoStateStore(client, leaseManager);
    await doStateStore.preload();

    const workerModule = await loadWorkerModule();
    const setupToken = "c".repeat(64);
    const host = await createNodeHost({
      workerModule,
      dbDriver,
      doStateStore,
      vars: {
        SESSION_SECRET: "d".repeat(64),
        EMBER_SETUP_TOKEN: setupToken,
        CLIENT_IP_HEADER: "x-ember-client-ip",
      },
      host: {
        name: "Vercel",
        secretsLocation: "in your Vercel project settings",
        huddlesOnboarding: false,
        customDomainSteps: "generic",
        nativeEmail: false,
      },
    });

    try {
      const bootBefore = (await (
        await host.fetch("https://ember.example.test/api/bootstrap", {
          headers: { "Sec-Fetch-Site": "same-origin" },
        })
      ).json()) as { setup: string; host?: { name?: string } };
      expect(bootBefore.setup).toBe("pending");
      expect(bootBefore.host?.name).toBe("Vercel");

      const firstRun = await host.fetch("https://ember.example.test/api/first_run", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${setupToken}`,
          Origin: "https://ember.example.test",
          "Sec-Fetch-Site": "same-origin",
          "x-ember-client-ip": "198.51.100.10",
        },
        body: JSON.stringify({
          accountName: "Vercel Test",
          name: "Ada",
          emailAddress: "ada@example.test",
          password: "correct horse battery staple",
        }),
      });
      expect(firstRun.status).toBe(201);
      const cookie = firstRun.headers.get("Set-Cookie");
      expect(cookie).toContain("__Host-session_token=");

      const bootAfter = (await (
        await host.fetch("https://ember.example.test/api/bootstrap", {
          headers: {
            Cookie: cookie!.split(";")[0]!,
            "Sec-Fetch-Site": "same-origin",
          },
        })
      ).json()) as { setup: string; user: { name: string } | null };
      expect(bootAfter.setup).toBe("complete");
      expect(bootAfter.user?.name).toBe("Ada");
    } finally {
      await host.dispose();
      // Confirm host.dispose() left caller-owned lease/client intact so graceful release succeeds!
      expect(leaseManager.isHealthy).toBe(true);
      doStateStore.close();
      await leaseManager.shutdown();
    }
  });
});
