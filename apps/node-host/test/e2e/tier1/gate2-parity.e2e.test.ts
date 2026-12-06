import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REPO_ROOT, WORKER_MIGRATIONS_DIR } from "../helpers/ember-fixtures.ts";
import {
  loadBindingsApi,
  loadDbApi,
  loadHostApi,
  loadVitestApi,
  type HostInfo,
  type LibsqlDbDriverHandle,
} from "../helpers/node-host-api.ts";
import { createServerTracker } from "../helpers/server.ts";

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

const MIGRATED_TABLES_QUERY = `SELECT name FROM sqlite_master WHERE type = 'table'
  AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name <> 'd1_migrations' ORDER BY name`;

function extractId(
  result: string | { id: string } | null | undefined,
): string | null {
  if (typeof result === "string") {
    return result;
  }
  if (result && typeof result === "object" && "id" in result) {
    return result.id;
  }
  return null;
}

function extractCode(
  result: string | { code: string } | null | undefined,
): string | null {
  if (typeof result === "string") {
    return result;
  }
  if (result && typeof result === "object" && "code" in result) {
    return result.code;
  }
  return null;
}

function parseDefaultStringExport(code: string): string {
  const match = /export\s+default\s+([\s\S]+?);?\s*$/.exec(code.trim());
  if (!match?.[1]) {
    throw new Error(`Expected ESM default string export, got:\n${code.slice(0, 200)}`);
  }
  return JSON.parse(match[1]) as string;
}

describe("Tier 1 Area F: Gate 2 Vitest node-host Backend, Shims, Parity & HostInfo", () => {
  const serverTracker = createServerTracker();
  const dbHandles: LibsqlDbDriverHandle[] = [];

  afterEach(async () => {
    try {
      while (dbHandles.length > 0) {
        const handle = dbHandles.pop();
        if (handle) {
          await handle.close();
        }
      }
    } finally {
      await serverTracker.cleanupAll();
    }
  });

  it("T1-F1: nodeHostVitestPlugin resolves cloudflare:workers/test and loads .sql & .html while leaving ?raw untouched", async () => {
    const vitestApi = await loadVitestApi();
    const plugin = vitestApi.nodeHostVitestPlugin();

    expect(typeof plugin.resolveId).toBe("function");
    expect(typeof plugin.load).toBe("function");

    const workersResolved = extractId(await plugin.resolveId!("cloudflare:workers"));
    const testResolved = extractId(await plugin.resolveId!("cloudflare:test"));
    expect(workersResolved).toBeTruthy();
    expect(testResolved).toBeTruthy();
    expect(workersResolved).not.toBe(testResolved);

    const sqlPath = path.join(WORKER_MIGRATIONS_DIR, "0001_messages.sql");
    const expectedSql = await readFile(sqlPath, "utf8");
    const sqlResolvedId = extractId(await plugin.resolveId?.(sqlPath)) ?? sqlPath;
    const sqlLoaded = extractCode(await plugin.load!(sqlResolvedId));
    expect(sqlLoaded).not.toBeNull();
    expect(parseDefaultStringExport(sqlLoaded!)).toBe(expectedSql);

    const htmlPath = path.join(REPO_ROOT, "apps/web/public/404.html");
    const expectedHtml = await readFile(htmlPath, "utf8");
    const htmlResolvedId = extractId(await plugin.resolveId?.(htmlPath)) ?? htmlPath;
    const htmlLoaded = extractCode(await plugin.load!(htmlResolvedId));
    expect(htmlLoaded).not.toBeNull();
    expect(parseDefaultStringExport(htmlLoaded!)).toBe(expectedHtml);

    // Query-suffixed paths like `?raw` must remain untouched for Vite's native loader.
    const rawResolvedId = extractId(await plugin.resolveId?.(`${sqlPath}?raw`)) ?? `${sqlPath}?raw`;
    const rawSuffixed = await plugin.load!(rawResolvedId);
    expect(rawSuffixed ?? null).toBeNull();
  });

  it("T1-F2: cloudflare:workers and cloudflare:test shims export all Gate 2 symbols and NodeHost exposes required & optional bindings", async () => {
    const vitestApi = await loadVitestApi();
    const workersShim = await vitestApi.loadCloudflareWorkersShim();
    const testShim = await vitestApi.loadCloudflareTestShim();

    expect(typeof workersShim.DurableObject).toBe("function");
    expect(typeof workersShim.waitUntil).toBe("function");
    expect("env" in workersShim).toBe(true);
    expect("exports" in workersShim).toBe(true);
    expect("env" in testShim).toBe(true);
    if (workersShim.env !== undefined) {
      expect(typeof workersShim.env).toBe("object");
      expect(workersShim.env).not.toBeNull();
      expect(testShim.env).toBe(workersShim.env);
    }
    if (workersShim.exports !== undefined) {
      expect(typeof workersShim.exports).toBe("object");
      expect(workersShim.exports).not.toBeNull();
    }

    expect(typeof testShim.runInDurableObject).toBe("function");
    expect(typeof testShim.evictDurableObject).toBe("function");
    expect(typeof testShim.runDurableObjectAlarm).toBe("function");
    expect(typeof testShim.listDurableObjectIds).toBe("function");
    expect(typeof testShim.applyD1Migrations).toBe("function");
    expect(typeof testShim.reset).toBe("function");

    // Default createNodeHost exposes all required structural Ember runtime bindings.
    const hostApi = await loadHostApi();
    const host = await hostApi.createNodeHost({
      vars: { SESSION_SECRET: "gate2-bindings-secret", DISABLE_SSL: "1" },
    });
    try {
      expect(host.env.STORAGE_BACKEND).toBe("d1");
      for (const ns of [
        host.env.WORKSPACE,
        host.env.CHAT_ROOM,
        host.env.SEARCH_INDEX,
        host.env.PASSWORD_HASHER,
        host.env.UNFURLER,
        host.env.APP_CONNECTOR,
        host.env.OUTSIDE_AI,
      ]) {
        expect(typeof ns.getByName).toBe("function");
        expect(typeof ns.newUniqueId).toBe("function");
      }
      expect(typeof host.env.FILES?.put).toBe("function");
      expect(typeof host.env.ASSETS.fetch).toBe("function");
      expect(typeof host.env.DB?.prepare).toBe("function");
      expect(typeof host.env.DB_DRIVER?.open).toBe("function");
    } finally {
      await host.dispose();
    }

    // Optional IMAGES & EMAIL bindings wire cleanly when supplied explicitly (as Gate 2 setup.ts does).
    const bindingsApi = await loadBindingsApi();
    const hostWithBindings = await hostApi.createNodeHost({
      vars: { SESSION_SECRET: "gate2-optional-bindings-secret", DISABLE_SSL: "1" },
      images: bindingsApi.createTestImageTransformer(),
      email: bindingsApi.createTestEmailSender(),
    });
    try {
      expect(typeof hostWithBindings.env.IMAGES?.input).toBe("function");
      expect(typeof hostWithBindings.env.EMAIL?.send).toBe("function");
    } finally {
      await hostWithBindings.dispose();
    }
  });

  it("T1-F3: applyD1Migrations creates d1_migrations, runs queries in order, and records migration names", async () => {
    const dbApi = await loadDbApi();
    const handle = await dbApi.createLibsqlDbDriver({
      url: ":memory:",
      autoMigrate: false,
    });
    dbHandles.push(handle);

    const migrations = [
      {
        name: "0001_alpha.sql",
        queries: [
          "CREATE TABLE alpha (id TEXT PRIMARY KEY, label TEXT NOT NULL)",
          "INSERT INTO alpha (id, label) VALUES ('a1', 'first')",
        ],
      },
      {
        name: "0002_beta.sql",
        queries: [
          "ALTER TABLE alpha ADD COLUMN rank INTEGER NOT NULL DEFAULT 0",
          "UPDATE alpha SET rank = 10 WHERE id = 'a1'",
        ],
      },
    ];

    await dbApi.applyD1Migrations(handle.d1, migrations);

    const recorded = await handle.d1
      .prepare("SELECT name FROM d1_migrations ORDER BY id")
      .all<{ name: string }>();
    expect(recorded.results).toEqual([
      { name: "0001_alpha.sql" },
      { name: "0002_beta.sql" },
    ]);

    const rows = await handle.d1
      .prepare("SELECT id, label, rank FROM alpha")
      .all<{ id: string; label: string; rank: number }>();
    expect(rows.results).toEqual([{ id: "a1", label: "first", rank: 10 }]);
  });

  it("T1-F4: NodeHost isolates env.DB (room+workspace) from SearchIndex WAL-bridged search DB", async () => {
    const handle = await serverTracker.startHost({
      persistent: true,
      syncSearchSqlBridge: true,
    });

    const mainTables = await handle.host.env.DB!.prepare(MIGRATED_TABLES_QUERY).all<{
      name: string;
    }>();
    expect(mainTables.results.some((r) => r.name.startsWith("search_"))).toBe(false);
    expect(mainTables.results.some((r) => r.name === "messages")).toBe(true);
    expect(mainTables.results.some((r) => r.name === "users")).toBe(true);

    const searchStub = handle.host.env.SEARCH_INDEX.getByName("search");
    const syncTables = await handle.host.runInDurableObject(searchStub, (_inst, state) =>
      state.storage.sql.exec<{ name: string }>(MIGRATED_TABLES_QUERY).toArray(),
    );
    expect(syncTables.map((t) => t.name)).toEqual(EXPECTED_SEARCH_TABLES);

    const asyncTables = await handle.host.env.DB_DRIVER!
      .open("search")
      .all<{ name: string }>(MIGRATED_TABLES_QUERY);
    expect(asyncTables.map((t) => t.name)).toEqual(EXPECTED_SEARCH_TABLES);

    // Live bidirectional visibility across the WAL bridge.
    await handle.host.env.DB_DRIVER!
      .open("search")
      .run("INSERT INTO search_rooms (room_id, seq) VALUES (?, ?)", "wal-parity", 5);

    const seenBySync = await handle.host.runInDurableObject(searchStub, (_inst, state) =>
      state.storage.sql
        .exec<{ room_id: string; seq: number }>(
          "SELECT room_id, seq FROM search_rooms WHERE room_id = ?",
          "wal-parity",
        )
        .toArray(),
    );
    expect(seenBySync).toEqual([{ room_id: "wal-parity", seq: 5 }]);
  });

  it("T1-F5: workspace config, @ember/node-host scripts, and apps/worker/vitest.config.ts declare all 4 projects", async () => {
    const workspaceYaml = await readFile(path.join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8");
    expect(workspaceYaml).toMatch(/['"]?apps\/\*['"]?/);

    const nodeHostPkg = JSON.parse(
      await readFile(path.join(REPO_ROOT, "apps/node-host/package.json"), "utf8"),
    ) as { name: string; scripts?: Record<string, string> };
    expect(nodeHostPkg.name).toBe("@ember/node-host");
    expect(nodeHostPkg.scripts?.["typecheck"]).toBeTruthy();
    expect(nodeHostPkg.scripts?.["test"]).toBeTruthy();
    expect(nodeHostPkg.scripts?.["build"]).toBeTruthy();

    const workerVitestConfig = await readFile(
      path.join(REPO_ROOT, "apps/worker/vitest.config.ts"),
      "utf8",
    );
    expect(workerVitestConfig).toContain("do-sqlite");
    expect(workerVitestConfig).toContain("d1");
    expect(workerVitestConfig).toContain("node-host");
    expect(workerVitestConfig).toContain("scripts");
  });

  it("T1-F6: createNodeHost exposes configured Env.HOST (HostInfo) on GET /api/bootstrap", async () => {
    const hostInfo: HostInfo = {
      name: "Node Local",
      secretsLocation: ".env",
      huddlesOnboarding: false,
      customDomainSteps: "generic",
      nativeEmail: false,
    };

    const handle = await serverTracker.startHost({
      hostInfo,
      env: {
        SESSION_SECRET: "host-info-secret",
        DISABLE_SSL: "1",
      },
    });

    const client = handle.createClient();
    const boot = await client.json<{ host?: HostInfo }>("/api/bootstrap", {
      expectedStatus: 200,
    });
    expect(boot.data.host).toEqual(hostInfo);
  });
});
