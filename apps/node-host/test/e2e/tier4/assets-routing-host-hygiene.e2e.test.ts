import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectRoom,
  listSqlMigrationFiles,
  REPO_ROOT,
  setupWorkspace,
  WORKER_MIGRATIONS_DIR,
  WORKER_SEARCH_MIGRATIONS_DIR,
} from "../helpers/ember-fixtures.ts";
import type { DirectUploadPlanner, HostInfo } from "../helpers/node-host-api.ts";
import { createServerTracker } from "../helpers/server.ts";
import { createTempTracker } from "../helpers/temp.ts";

const execFileAsync = promisify(execFile);

// Verified word-bounded platform-name regex: zero false positives on "redistributed" (OFL.txt)
// or standard Web API `Blob` (apps/worker/src/runtime.ts:87).
const FORBIDDEN_PLATFORM_REGEX = /\b(vercel|turso|upstash|redis)\b|@vercel\/blob|vercel\s+blob/i;
const CLOUDFLARE_IMPORT_REGEX = /\b(?:from\s+|import\s*\(\s*|import\s+)["']cloudflare:[^"']+["']/;

async function listFilesRecursively(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listFilesRecursively(fullPath)));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function listSessionIps(dbUrl: string): Promise<string[]> {
  const client = createClient({ url: dbUrl, intMode: "number" });
  try {
    const res = await client.execute("SELECT ip_address FROM session_addresses");
    return res.rows.map((r) => String(r[0]));
  } finally {
    client.close();
  }
}

describe("Tier 4 Scenario 5: Static Web Assets, run_worker_first Routing, Host/IP Headers & Phase 2 Hygiene Invariants", () => {
  const tracker = createServerTracker();
  const tempTracker = createTempTracker();

  afterEach(async () => {
    try {
      await tracker.cleanupAll();
    } finally {
      await tempTracker.cleanupAll();
    }
  });

  it("T4-5.1: static web dist fixture, run_worker_first routing, ETag/304, inline script CSP + connectOrigins, HOST & CLIENT_IP_HEADER", async () => {
    const tmp = await tempTracker.createDir("web-dist-fixture");
    const distDir = tmp.path("dist");
    await mkdir(path.join(distDir, "assets"), { recursive: true });

    const inlineScript = 'window.__emberTheme="system";';
    const inlineScriptHash = crypto
      .createHash("sha256")
      .update(inlineScript, "utf8")
      .digest("base64");

    await Promise.all([
      writeFile(
        path.join(distDir, "index.html"),
        `<!doctype html><html><head><script>${inlineScript}</script><script type="module" src="/assets/main-123.js"></script></head><body><div id="root"></div></body></html>`,
        "utf8",
      ),
      writeFile(
        path.join(distDir, "assets", "main-123.js"),
        'console.log("ember-bundle-123");\n',
        "utf8",
      ),
      writeFile(
        path.join(distDir, "assets", "app-123.css"),
        "body { margin: 0; }\n",
        "utf8",
      ),
      writeFile(
        path.join(distDir, "app-version.json"),
        '{"version":"2.5.0"}\n',
        "utf8",
      ),
      writeFile(path.join(distDir, "robots.txt"), "User-agent: *\nDisallow:\n", "utf8"),
      writeFile(
        path.join(distDir, "assistant-avatar.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>\n',
        "utf8",
      ),
      writeFile(
        path.join(distDir, "404.html"),
        "<!doctype html><html><body>Ember Custom 404</body></html>",
        "utf8",
      ),
    ]);

    const hostInfo: HostInfo = {
      name: "Self-Hosted Node",
      secretsLocation: "in your .env file",
      huddlesOnboarding: false,
      customDomainSteps: "generic",
      nativeEmail: false,
      dashboardUrl: "https://host.example.com",
    };

    const planner: DirectUploadPlanner = {
      connectOrigins: ["https://uploads.example.com"],
      plan: async () => null,
      finalize: async () => {},
    };

    const server = await tracker.startServer({
      persistent: true,
      fileStore: "disk",
      assetsDir: distDir,
      hostInfo,
      directUploads: planner,
      trustProxy: ["loopback", "10.0.0.0/8"],
      env: {
        CLIENT_IP_HEADER: "X-Forwarded-For",
        APP_VERSION: "2.5.0-node",
        GIT_REVISION: "cafe123",
      },
    });
    const client = server.createClient();

    // 1. Static paths bypassed by run_worker_first: accurate Content-Type, ETag, 304, HEAD, NO X-Version/CSP.
    const staticChecks: ReadonlyArray<[string, string]> = [
      ["/assets/main-123.js", "javascript"],
      ["/assets/app-123.css", "text/css"],
      ["/app-version.json", "application/json"],
      ["/robots.txt", "text/plain"],
    ];
    for (const [assetPath, expectedMimePart] of staticChecks) {
      const res = await client.get(assetPath);
      expect(res.status, `GET ${assetPath}`).toBe(200);
      expect((res.headers.get("content-type") ?? "").toLowerCase()).toContain(expectedMimePart);
      const etag = res.headers.get("etag");
      expect(etag).toBeTruthy();
      expect(res.headers.get("x-version")).toBeNull();
      expect(res.headers.get("content-security-policy")).toBeNull();
      await res.body?.cancel();

      const notMod = await client.get(assetPath, { headers: { "If-None-Match": etag! } });
      expect(notMod.status).toBe(304);
      expect((await notMod.arrayBuffer()).byteLength).toBe(0);

      const headRes = await client.head(assetPath);
      expect(headRes.status).toBe(200);
      expect((await headRes.arrayBuffer()).byteLength).toBe(0);
    }

    // 2. Worker-first SPA pages serve index.html with Worker version, Rails headers, Link, Vary & CSP.
    for (const spaPath of ["/", "/rooms/general", "/searches"]) {
      const res = await client.get(spaPath);
      expect(res.status, `GET ${spaPath}`).toBe(200);
      expect(res.headers.get("x-version")).toBe("2.5.0-node");
      expect(res.headers.get("x-rev")).toBe("cafe123");
      expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("link") ?? "").toContain(
        "</api/bootstrap>; rel=preload; as=fetch; crossorigin",
      );
      expect(res.headers.get("vary") ?? "").toContain("Cookie");

      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain(`'sha256-${inlineScriptHash}'`);
      expect(csp).toContain(
        `connect-src 'self' ws://127.0.0.1:${server.port} https://uploads.example.com`,
      );
      expect(await res.text()).toContain(inlineScript);
    }

    // 3. Unknown non-app path returns 404.html with status 404 + Worker security headers.
    const notFoundRes = await client.get("/not-a-real-route-at-all");
    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.headers.get("x-version")).toBe("2.5.0-node");
    expect(notFoundRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(await notFoundRes.text()).toContain("Ember Custom 404");

    // 4. /up & /up.json return 200 with NO X-Version.
    const upRes = await client.get("/up");
    expect(upRes.status).toBe(200);
    expect(upRes.headers.get("x-version")).toBeNull();
    await upRes.body?.cancel();

    const upJsonRes = await client.get("/up.json");
    expect(upJsonRes.status).toBe(200);
    expect(upJsonRes.headers.get("x-version")).toBeNull();
    expect(((await upJsonRes.json()) as { status: string }).status).toBe("up");

    // 5. /api/bootstrap exposes configured HOST and APP_VERSION.
    const boot = await client.json<{ host?: HostInfo; version: string }>("/api/bootstrap", {
      expectedStatus: 200,
    });
    expect(boot.data.host).toEqual(hostInfo);
    expect(boot.data.version).toBe("2.5.0-node");

    // 6. CLIENT_IP_HEADER (X-Forwarded-For, read past trusted proxy hop 10.0.0.5) takes precedence over CF-Connecting-IP.
    const forwardedHeaders = {
      "X-Forwarded-For": "203.0.113.88, 10.0.0.5",
      "CF-Connecting-IP": "9.9.9.9",
    };
    const ada = await setupWorkspace(server, { headers: forwardedHeaders });
    await connectRoom(server, ada.client, ada.room.id, { headers: forwardedHeaders });

    const ips = await listSessionIps(server.dbUrl);
    expect(ips).toContain("203.0.113.88");
    expect(ips).not.toContain("9.9.9.9");
  });

  it("T4-5.2: automated Phase 2 repository hygiene invariants (platform neutrality, single cloudflare:* seam, migrations, version & git diff)", async () => {
    // 1. Zero forbidden platform names in neutral packages (worker/protocol/web src).
    const neutralSrcRoots = [
      path.join(REPO_ROOT, "apps/worker/src"),
      path.join(REPO_ROOT, "packages/protocol/src"),
      path.join(REPO_ROOT, "apps/web/src"),
    ];
    const platformViolations: string[] = [];
    for (const root of neutralSrcRoots) {
      const files = await listFilesRecursively(root);
      for (const file of files) {
        if (!/\.(ts|tsx)$/i.test(file)) {
          continue;
        }
        const content = await readFile(file, "utf8");
        const match = FORBIDDEN_PLATFORM_REGEX.exec(content);
        if (match) {
          platformViolations.push(`${path.relative(REPO_ROOT, file)}: matched "${match[0]}"`);
        }
      }
    }
    expect(platformViolations).toEqual([]);

    // 2. Single `cloudflare:*` import seam in apps/worker/src/ MUST be apps/worker/src/runtime.ts only.
    const workerSrcFiles = await listFilesRecursively(path.join(REPO_ROOT, "apps/worker/src"));
    const cloudflareImporters: string[] = [];
    for (const file of workerSrcFiles) {
      if (!/\.(ts|tsx)$/i.test(file)) {
        continue;
      }
      const content = await readFile(file, "utf8");
      if (CLOUDFLARE_IMPORT_REGEX.test(content)) {
        cloudflareImporters.push(path.relative(REPO_ROOT, file).replaceAll("\\", "/"));
      }
    }
    expect(cloudflareImporters).toEqual(["apps/worker/src/runtime.ts"]);

    // 3. No premature Phase 3+ Vercel files in Phase 2.
    expect(await pathExists(path.join(REPO_ROOT, "apps/vercel"))).toBe(false);
    expect(await pathExists(path.join(REPO_ROOT, "vercel.json"))).toBe(false);

    // 4. Real migration counts (>= 95 main, >= 7 search) and exact parity with migrations.ts.
    const mainMigrations = await listSqlMigrationFiles(WORKER_MIGRATIONS_DIR);
    const searchMigrations = await listSqlMigrationFiles(WORKER_SEARCH_MIGRATIONS_DIR);
    expect(mainMigrations.length).toBeGreaterThanOrEqual(95);
    expect(searchMigrations.length).toBeGreaterThanOrEqual(7);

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
    expect(listedMain).toEqual(mainMigrations);
    expect(listedSearch).toEqual(searchMigrations);

    // 5. Unbumped apps/worker/package.json version matching HEAD (and origin/main when present).
    const workerPkg = JSON.parse(
      await readFile(path.join(REPO_ROOT, "apps/worker/package.json"), "utf8"),
    ) as { version: string };
    expect(typeof workerPkg.version).toBe("string");
    expect(workerPkg.version.length).toBeGreaterThan(0);

    const { stdout: headPkgRaw } = await execFileAsync(
      "git",
      ["show", "HEAD:apps/worker/package.json"],
      { cwd: REPO_ROOT },
    );
    const headWorkerPkg = JSON.parse(headPkgRaw) as { version: string };
    expect(workerPkg.version).toBe(headWorkerPkg.version);

    let hasOriginMain = false;
    try {
      await execFileAsync(
        "git",
        ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"],
        { cwd: REPO_ROOT },
      );
      hasOriginMain = true;
    } catch {
      hasOriginMain = false;
    }
    if (hasOriginMain) {
      const { stdout: originMainPkgRaw } = await execFileAsync(
        "git",
        ["show", "origin/main:apps/worker/package.json"],
        { cwd: REPO_ROOT },
      );
      const originMainWorkerPkg = JSON.parse(originMainPkgRaw) as { version: string };
      expect(workerPkg.version).toBe(originMainWorkerPkg.version);
    }

    // 6. Byte-for-byte parity between workflow and worker script copies of update-ember.yml.
    const [workflowYml, scriptYml] = await Promise.all([
      readFile(path.join(REPO_ROOT, ".github/workflows/update-ember.yml")),
      readFile(path.join(REPO_ROOT, "apps/worker/scripts/update-ember.yml")),
    ]);
    expect(Buffer.compare(workflowYml, scriptYml)).toBe(0);

    // 7. Zero released migrations modified/deleted since latest v* tag (matching CI)
    //    and zero working-tree diff on migrations, wrangler.jsonc, or apps/worker/package.json.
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
      const { stdout: releasedDiff } = await execFileAsync(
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
      expect(releasedDiff.trim()).toBe("");
    }

    const { stdout: headDiff } = await execFileAsync(
      "git",
      [
        "diff",
        "HEAD",
        "--",
        "apps/worker/migrations",
        "apps/worker/search-migrations",
        "wrangler.jsonc",
        "apps/worker/package.json",
      ],
      { cwd: REPO_ROOT },
    );
    expect(headDiff.trim()).toBe("");
  });
});
