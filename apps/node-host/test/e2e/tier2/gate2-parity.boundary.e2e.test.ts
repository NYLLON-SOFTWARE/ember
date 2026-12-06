import { execFile } from "node:child_process";
import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRoom,
  htmlParagraph,
  listSqlMigrationFiles,
  REPO_ROOT,
  roomSocketPath,
  setupWorkspace,
  WORKER_MIGRATIONS_DIR,
  WORKER_SEARCH_MIGRATIONS_DIR,
} from "../helpers/ember-fixtures.ts";
import {
  loadHostApi,
  loadVitestApi,
  type HostInfo,
  type NodeWebSocketLike,
} from "../helpers/node-host-api.ts";
import { createServerTracker } from "../helpers/server.ts";

const execFileAsync = promisify(execFile);

// Verified word-bounded neutrality regex: zero false positives on "redistributed" in OFL.txt
// or standard Web API `Blob` / `ActiveStorage::Blob`.
const PLATFORM_LEAK_REGEX = /\b(vercel|turso|upstash|redis)\b|@vercel\/blob|vercel\s+blob/i;

async function collectFilesRecursively(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFilesRecursively(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

describe("Tier 2 Area F: Gate 2 Shims, Reset/Teardown Safety & Phase 2 Hygiene Invariants", () => {
  const serverTracker = createServerTracker();

  afterEach(async () => {
    await serverTracker.cleanupAll();
  });

  it("T2-F1: cloudflare:test and cloudflare:workers share identical env reference, and exports.default.fetch does not auto-follow HTTPS redirects", async () => {
    const vitestApi = await loadVitestApi();
    const workersShim = await vitestApi.loadCloudflareWorkersShim();
    const testShim = await vitestApi.loadCloudflareTestShim();
    expect("env" in workersShim).toBe(true);
    expect("env" in testShim).toBe(true);
    expect(testShim.env).toBe(workersShim.env);

    // Boot a NodeHost without DISABLE_SSL so http://ember.test/ returns an HTTPS redirect.
    const handle = await serverTracker.startHost({
      env: {
        SESSION_SECRET: "redirect-secret",
        DISABLE_SSL: undefined,
      },
    });

    const redirectRes = await handle.host.exports.default.fetch("http://ember.test/");
    expect([301, 302, 308]).toContain(redirectRes.status);
    expect(redirectRes.headers.get("location")).toBe("https://ember.test/");
    await redirectRes.body?.cancel();
  });

  it("T2-F2: NodeHost.reset() wipes auth/DB/search/FILES/DO KV/alarms/hibernated WebSockets and tracked DO IDs", async () => {
    const handle = await serverTracker.startHost();
    const { client, room } = await setupWorkspace(handle);
    const createdRoom = await createRoom(client, { name: "reset-check", kind: "open" });

    // Open an in-process hibernated room socket and post a message.
    const upgradeRes = await handle.host.fetch(
      new Request(`http://127.0.0.1${roomSocketPath(createdRoom.id)}`, {
        headers: {
          Upgrade: "websocket",
          Origin: "http://127.0.0.1",
          Cookie: client.cookieHeader()!,
        },
      }),
    );
    expect(upgradeRes.status).toBe(101);
    const clientWs = (upgradeRes as unknown as { webSocket: NodeWebSocketLike }).webSocket;
    let wsClosed = false;
    clientWs.addEventListener("close", () => {
      wsClosed = true;
    });
    clientWs.accept();

    const createdPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for message.created")), 5_000);
      timer.unref?.();
      clientWs.addEventListener("message", (ev) => {
        if (typeof ev.data === "string" && ev.data.includes('"message.created"')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    clientWs.send(
      JSON.stringify({
        type: "message.create",
        clientMessageId: "c-reset-1",
        body: htmlParagraph("Reset me"),
      }),
    );
    await createdPromise;

    // Seed FileStore, DO KV, and DO alarm.
    await handle.host.env.FILES!.put("files/stale.bin", new Uint8Array([1, 2, 3]));
    const roomStub = handle.host.env.CHAT_ROOM.getByName(room.id);
    await handle.host.runInDurableObject(roomStub, async (_inst, state) => {
      await state.storage.put("staleKey", "staleVal");
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    expect((await handle.host.listDurableObjectIds(handle.host.env.WORKSPACE)).length).toBeGreaterThan(0);
    expect((await handle.host.listDurableObjectIds(handle.host.env.CHAT_ROOM)).length).toBeGreaterThan(0);

    // Execute reset().
    await handle.host.reset();

    // Verify complete clean slate IMMEDIATELY after reset() (before any new HTTP/DO call).
    const otherNamespaces = [
      handle.host.env.CHAT_ROOM,
      handle.host.env.SEARCH_INDEX,
      handle.host.env.PASSWORD_HASHER,
      handle.host.env.UNFURLER,
      handle.host.env.APP_CONNECTOR,
      handle.host.env.OUTSIDE_AI,
    ] as const;

    for (const ns of [handle.host.env.WORKSPACE, ...otherNamespaces]) {
      expect(await handle.host.listDurableObjectIds(ns)).toEqual([]);
    }

    expect((await handle.host.env.FILES!.list()).objects).toEqual([]);
    expect(
      await handle.host.env.DB_DRIVER!.open("workspace").all("SELECT id FROM users"),
    ).toEqual([]);
    expect(
      await handle.host.env.DB_DRIVER!.open("room").all("SELECT id FROM messages"),
    ).toEqual([]);
    expect(
      await handle.host.env.DB_DRIVER!.open("search").all("SELECT id FROM search_messages"),
    ).toEqual([]);

    // Open hibernated WebSocket was closed during reset.
    await new Promise((r) => setTimeout(r, 20));
    expect(wsClosed || clientWs.readyState >= 2).toBe(true);

    // Next GET /api/bootstrap observes fresh unconfigured state ("pending", user: null)
    // and legitimately tracks WORKSPACE ("workspace") again while the other 6 namespaces remain [].
    const freshClient = handle.createClient();
    const boot = await freshClient.json<{ setup: string; user: unknown }>("/api/bootstrap", {
      expectedStatus: 200,
    });
    expect(boot.data.setup).toBe("pending");
    expect(boot.data.user).toBeNull();

    const workspaceIdsAfterBootstrap = await handle.host.listDurableObjectIds(
      handle.host.env.WORKSPACE,
    );
    expect(workspaceIdsAfterBootstrap).toHaveLength(1);
    expect(workspaceIdsAfterBootstrap[0]?.toString()).toBe(
      handle.host.env.WORKSPACE.idFromName("workspace").toString(),
    );
    for (const ns of otherNamespaces) {
      expect(await handle.host.listDurableObjectIds(ns)).toEqual([]);
    }

    // Previously stored DO KV and alarm are gone.
    await handle.host.runInDurableObject(roomStub, async (_inst, state) => {
      expect(await state.storage.get("staleKey")).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("T2-F3: NodeHost.dispose() during in-flight delayed waitUntil DB work produces zero unhandled rejections", async () => {
    const hostApi = await loadHostApi();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const host = await hostApi.createNodeHost({
        vars: { SESSION_SECRET: "dispose-secret", DISABLE_SSL: "1" },
      });

      const wsStub = host.env.WORKSPACE.getByName("workspace");
      await host.runInDurableObject(wsStub, (_inst, state) => {
        state.waitUntil(
          new Promise<void>((resolve) => setTimeout(resolve, 30)).then(() =>
            host.env.DB_DRIVER!.open("room").run("SELECT 1"),
          ),
        );
      });

      // Dispose immediately before the 30ms delayed waitUntil fires.
      await host.dispose();
      await new Promise((r) => setTimeout(r, 70));

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("T2-F4: Phase 2 neutrality hygiene — zero platform names in worker/protocol/web src and no apps/vercel or vercel.json", async () => {
    const roots = [
      path.join(REPO_ROOT, "apps/worker/src"),
      path.join(REPO_ROOT, "packages/protocol/src"),
      path.join(REPO_ROOT, "apps/web/src"),
    ];

    const violations: string[] = [];
    for (const root of roots) {
      const files = await collectFilesRecursively(root);
      for (const file of files) {
        // Skip binary font/image files; scan text sources and text assets.
        if (/\.(woff2?|ttf|otf|png|jpe?g|webp|gif|ico|mp3|ogg|wav)$/i.test(file)) {
          continue;
        }
        const content = await readFile(file, "utf8");
        const match = PLATFORM_LEAK_REGEX.exec(content);
        if (match) {
          violations.push(`${path.relative(REPO_ROOT, file)}: matched "${match[0]}"`);
        }
      }
    }

    expect(violations).toEqual([]);
    expect(await pathExists(path.join(REPO_ROOT, "apps/vercel"))).toBe(false);
    expect(await pathExists(path.join(REPO_ROOT, "vercel.json"))).toBe(false);
  });

  it("T2-F5: migration directories match MIGRATIONS & SEARCH_MIGRATIONS exactly, released migrations are untouched, and update-ember.yml copies are byte-identical", async () => {
    const mainFiles = await listSqlMigrationFiles(WORKER_MIGRATIONS_DIR);
    const searchFiles = await listSqlMigrationFiles(WORKER_SEARCH_MIGRATIONS_DIR);

    expect(mainFiles.length).toBeGreaterThanOrEqual(95);
    expect(searchFiles.length).toBeGreaterThanOrEqual(7);

    const migrationsTs = await readFile(
      path.join(REPO_ROOT, "apps/worker/src/migrations.ts"),
      "utf8",
    );
    const listedMain = Array.from(
      migrationsTs.matchAll(/name:\s*"(\d{4}_[^"]+\.sql)",\s*scope:\s*"(?:room|workspace)"/g),
      (m) => m[1]!,
    );
    const listedSearch = Array.from(
      migrationsTs.matchAll(/name:\s*"(\d{4}_[^"]+\.sql)",\s*scope:\s*"search"/g),
      (m) => m[1]!,
    );

    expect(listedMain).toEqual(mainFiles);
    expect(listedSearch).toEqual(searchFiles);

    // Zero released migrations modified or deleted since the latest v* release tag (matching CI).
    const { stdout: tagStdout } = await execFileAsync(
      "git",
      ["-c", "versionsort.suffix=-", "tag", "-l", "v*", "--sort=-v:refname"],
      { cwd: REPO_ROOT },
    );
    const latestTag = tagStdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (latestTag) {
      const { stdout: changedReleased } = await execFileAsync(
        "git",
        [
          "diff",
          "--name-only",
          "--no-renames",
          "--diff-filter=DMT",
          latestTag,
          "--",
          "apps/worker/migrations",
          "apps/worker/search-migrations",
        ],
        { cwd: REPO_ROOT },
      );
      expect(changedReleased.trim()).toBe("");
    }

    const workflowCopy = await readFile(
      path.join(REPO_ROOT, ".github/workflows/update-ember.yml"),
    );
    const scriptCopy = await readFile(
      path.join(REPO_ROOT, "apps/worker/scripts/update-ember.yml"),
    );
    expect(Buffer.compare(workflowCopy, scriptCopy)).toBe(0);
  });

  it("T2-F6: Cloudflare invariance — worker vitest preserves do-sqlite/d1/scripts, wrangler.jsonc and worker deps exclude node-host/@libsql/client", async () => {
    const vitestConfig = await readFile(
      path.join(REPO_ROOT, "apps/worker/vitest.config.ts"),
      "utf8",
    );
    expect(vitestConfig).toContain('backend("do-sqlite")');
    expect(vitestConfig).toContain('backend("d1")');
    expect(vitestConfig).toContain('"scripts"');
    expect(vitestConfig).toContain("node-host");

    const wranglerConfig = await readFile(path.join(REPO_ROOT, "wrangler.jsonc"), "utf8");
    expect(wranglerConfig).not.toContain("node-host");
    expect(wranglerConfig).not.toContain("@libsql/client");

    const workerPkg = JSON.parse(
      await readFile(path.join(REPO_ROOT, "apps/worker/package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    const deps = workerPkg.dependencies ?? {};
    expect(deps["@libsql/client"]).toBeUndefined();
    expect(deps["@ember/node-host"]).toBeUndefined();
  });

  it("T2-F7: GET /api/bootstrap omits 'host' key when Env.HOST is unset and returns partial HostInfo when set", async () => {
    const withoutHost = await serverTracker.startHost({
      env: { SESSION_SECRET: "no-host-secret", DISABLE_SSL: "1" },
    });
    const bootWithout = await withoutHost
      .createClient()
      .json<Record<string, unknown>>("/api/bootstrap", { expectedStatus: 200 });
    expect("host" in bootWithout.data).toBe(false);

    const partialHost: HostInfo = { name: "Self-Hosted Node" };
    const withPartial = await serverTracker.startHost({
      hostInfo: partialHost,
      env: { SESSION_SECRET: "partial-host-secret", DISABLE_SSL: "1" },
    });
    const bootWith = await withPartial
      .createClient()
      .json<{ host?: HostInfo }>("/api/bootstrap", { expectedStatus: 200 });
    expect(bootWith.data.host).toEqual(partialHost);
  });
});
