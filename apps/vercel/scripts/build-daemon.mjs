import { cpSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const VERCEL_APP_DIR = path.resolve(SCRIPTS_DIR, "..");
const REPO_ROOT = path.resolve(VERCEL_APP_DIR, "../..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "apps/web/dist");
const DAEMON_DIR = path.join(VERCEL_APP_DIR, "daemon");
const DAEMON_OUTFILE = path.join(DAEMON_DIR, "dist/daemon.mjs");
const DAEMON_WEB_DIST = path.join(DAEMON_DIR, "web-dist");
const GATEWAY_DIST_DIR = path.join(VERCEL_APP_DIR, "dist");
const HTTP_GATEWAY_ENTRY = path.join(VERCEL_APP_DIR, "api/http.ts");
const HTTP_GATEWAY_OUTFILE = path.join(GATEWAY_DIST_DIR, "vercel-http.mjs");
const WS_GATEWAY_ENTRY = path.join(VERCEL_APP_DIR, "api/ws.ts");
const WS_GATEWAY_OUTFILE = path.join(GATEWAY_DIST_DIR, "vercel-ws.mjs");
const PUBLIC_DIR = path.join(VERCEL_APP_DIR, "public");
const RUNTIME_SHIM_PATH = path.join(REPO_ROOT, "apps/node-host/src/runtime-shim.ts");
const NODE_ESM_REQUIRE_BANNER =
  'import { createRequire as __emberCreateRequire } from "node:module"; const require = __emberCreateRequire(import.meta.url);';

/**
 * Exact static-asset allowlist mirrored from `wrangler.jsonc` `run_worker_first`
 * negative exclusions (`!/...`). Crucially excludes `index.html`, `404.html`, and
 * `500.html` so `/` and SPA routes ALWAYS pass through `api/vercel-http` -> Daemon -> `pages.ts`.
 */
const CDN_STATIC_ENTRIES = [
  "assets",
  "app-version.json",
  "browsers",
  "globe.svg",
  "logos",
  "lucide",
  "iconoir",
  "emojibase",
  "screenshots",
  "shortcuts",
  "ember-icon.png",
  "assistant-avatar.svg",
  "robots.txt",
];

const BUNDLED_DAEMON_ENTRY = `
import path from "node:path";
import * as workerModule from "../worker/src/index.ts";
import { MIGRATIONS, SEARCH_MIGRATIONS } from "../worker/src/migrations.ts";
import { startDaemonProcess } from "./src/daemon/runtime.ts";

const mainMigrations = MIGRATIONS.map((m) => ({ name: m.name, queries: [m.sql] }));
const searchMigrations = SEARCH_MIGRATIONS.map((m) => ({ name: m.name, queries: [m.sql] }));
const defaultWebDist = path.resolve(import.meta.dirname, "../web-dist");

startDaemonProcess({
  workerModule,
  migrations: mainMigrations,
  searchMigrations,
  webDistDir: process.env["EMBER_WEB_DIST_DIR"]?.trim() || defaultWebDist,
})
  .then((running) => {
    console.log(
      \`[ember:daemon] ready holder=\${running.holder} gen=\${running.daemon.currentLease?.generation ?? 0} health=http://127.0.0.1:\${running.healthPort}/health\`,
    );
  })
  .catch((error) => {
    console.error(
      "[ember:daemon] fatal startup error:",
      error instanceof Error ? error.stack ?? error.message : String(error),
    );
    process.exit(1);
  });
`;

const daemonBundlePlugin = {
  name: "ember-vercel-daemon",
  setup(buildCtx) {
    // Redirect Cloudflare Workers runtime imports to @ember/node-host's shared shim.
    buildCtx.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
      path: RUNTIME_SHIM_PATH,
    }));

    // Force pure-JS HTTP Hrana client inside the Alpine Docker bundle (zero native `.node` addons).
    buildCtx.onResolve({ filter: /^@libsql\/client$/ }, (args) =>
      buildCtx.resolve("@libsql/client/web", {
        importer: args.importer,
        resolveDir: args.resolveDir,
        kind: args.kind,
      }),
    );

    // Worker and migrations are statically bundled; stub out esbuild's native runtime loader binary.
    buildCtx.onResolve({ filter: /^esbuild$/ }, () => ({
      path: "esbuild",
      namespace: "ember-stub",
    }));
    buildCtx.onLoad({ filter: /^esbuild$/, namespace: "ember-stub" }, () => ({
      contents: `
        export function transformSync() {
          throw new Error("esbuild runtime transform is unavailable in bundled daemon; workerModule is pre-bundled.");
        }
      `,
      loader: "js",
    }));
  },
};

async function buildGatewayFunction(entryPoint, outfile, extraExternal = []) {
  await build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile,
    sourcemap: true,
    external: extraExternal,
    banner: {
      js: NODE_ESM_REQUIRE_BANNER,
    },
  });
}

function stageStaticAssets() {
  rmSync(DAEMON_WEB_DIST, { recursive: true, force: true });
  rmSync(PUBLIC_DIR, { recursive: true, force: true });
  mkdirSync(DAEMON_WEB_DIST, { recursive: true });
  mkdirSync(PUBLIC_DIR, { recursive: true });

  const hasWebDist = existsSync(path.join(WEB_DIST_DIR, "index.html"));
  if (!hasWebDist) {
    if (process.env["REQUIRE_WEB_DIST"] === "1") {
      throw new Error(
        `Missing built frontend at ${WEB_DIST_DIR}. Run \`pnpm --filter @ember/web build\` first.`,
      );
    }
    console.warn(
      `[build-daemon] ${WEB_DIST_DIR} not built yet; skipping static asset staging (set REQUIRE_WEB_DIST=1 to require).`,
    );
    return;
  }

  // 1. Copy full web dist (including index.html, 404.html, 500.html) into daemon/web-dist for `ASSETS` / `pages.ts`.
  cpSync(WEB_DIST_DIR, DAEMON_WEB_DIST, { recursive: true });

  // 2. Stage ONLY wrangler.jsonc's static-asset allowlist into apps/vercel/public for Vercel Edge CDN.
  for (const entry of CDN_STATIC_ENTRIES) {
    const src = path.join(WEB_DIST_DIR, entry);
    if (!existsSync(src)) continue;
    const dst = path.join(PUBLIC_DIR, entry);
    const stat = statSync(src);
    cpSync(src, dst, { recursive: stat.isDirectory() });
  }
}

async function main() {
  mkdirSync(path.dirname(DAEMON_OUTFILE), { recursive: true });
  mkdirSync(GATEWAY_DIST_DIR, { recursive: true });

  await Promise.all([
    build({
      stdin: {
        contents: BUNDLED_DAEMON_ENTRY,
        resolveDir: VERCEL_APP_DIR,
        sourcefile: "daemon-bundle-entry.ts",
        loader: "ts",
      },
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      outfile: DAEMON_OUTFILE,
      sourcemap: true,
      loader: {
        ".sql": "text",
        ".html": "text",
      },
      banner: {
        js: NODE_ESM_REQUIRE_BANNER,
      },
      plugins: [daemonBundlePlugin],
    }),
    buildGatewayFunction(HTTP_GATEWAY_ENTRY, HTTP_GATEWAY_OUTFILE),
    buildGatewayFunction(WS_GATEWAY_ENTRY, WS_GATEWAY_OUTFILE, ["bufferutil", "utf-8-validate"]),
  ]);

  stageStaticAssets();
  console.log(
    `[build-daemon] wrote ${path.relative(REPO_ROOT, DAEMON_OUTFILE)}, ${path.relative(REPO_ROOT, HTTP_GATEWAY_OUTFILE)}, ${path.relative(REPO_ROOT, WS_GATEWAY_OUTFILE)}`,
  );
}

main().catch((error) => {
  console.error("[build-daemon] failed:", error);
  process.exit(1);
});
