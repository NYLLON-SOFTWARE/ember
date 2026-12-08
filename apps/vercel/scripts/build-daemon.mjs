import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const SPEED_INSIGHTS_ENTRY = path.join(VERCEL_APP_DIR, "src/speed-insights/client.ts");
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

async function buildSpeedInsightsAsset() {
  const result = await build({
    entryPoints: [SPEED_INSIGHTS_ENTRY],
    bundle: true,
    platform: "browser",
    target: "es2022",
    format: "esm",
    minify: true,
    write: false,
    define: {
      // Force production mode so @vercel/speed-insights loads same-origin `/_vercel/speed-insights/script.js`
      // (or Resilient Intake path) instead of external debug scripts blocked by Ember's strict CSP.
      "process.env.NODE_ENV": '"production"',
      __VERCEL_OBSERVABILITY_CLIENT_CONFIG__: JSON.stringify(
        process.env["VERCEL_OBSERVABILITY_CLIENT_CONFIG"] ?? "",
      ),
    },
  });
  const output = result.outputFiles[0];
  if (!output) {
    throw new Error("esbuild produced no output for Speed Insights client bundle.");
  }
  const contents = Buffer.from(output.contents);
  const hash = createHash("sha256").update(contents).digest("hex").slice(0, 8);
  const filename = `vercel-speed-insights-${hash}.js`;
  return { filename, scriptPath: `/assets/${filename}`, contents };
}

export function injectSpeedInsightsTag(html, scriptPath) {
  const tag = `<script type="module" src="${scriptPath}"></script>`;
  if (html.includes(tag)) return html;
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `  ${tag}\n  </body>`);
  }
  return `${html}\n${tag}\n`;
}

function stageStaticAssets(speedInsightsAsset) {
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

  // 3. Stage the Vercel-only Speed Insights bundle alongside immutable `/assets/*` and inject its module tag.
  mkdirSync(path.join(DAEMON_WEB_DIST, "assets"), { recursive: true });
  mkdirSync(path.join(PUBLIC_DIR, "assets"), { recursive: true });
  writeFileSync(path.join(DAEMON_WEB_DIST, "assets", speedInsightsAsset.filename), speedInsightsAsset.contents);
  writeFileSync(path.join(PUBLIC_DIR, "assets", speedInsightsAsset.filename), speedInsightsAsset.contents);

  const indexHtmlPath = path.join(DAEMON_WEB_DIST, "index.html");
  const indexHtml = readFileSync(indexHtmlPath, "utf8");
  writeFileSync(indexHtmlPath, injectSpeedInsightsTag(indexHtml, speedInsightsAsset.scriptPath), "utf8");
}

async function main() {
  mkdirSync(path.dirname(DAEMON_OUTFILE), { recursive: true });
  mkdirSync(GATEWAY_DIST_DIR, { recursive: true });

  const [, , , speedInsightsAsset] = await Promise.all([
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
    buildSpeedInsightsAsset(),
  ]);

  stageStaticAssets(speedInsightsAsset);
  console.log(
    `[build-daemon] wrote ${path.relative(REPO_ROOT, DAEMON_OUTFILE)}, ${path.relative(REPO_ROOT, HTTP_GATEWAY_OUTFILE)}, ${path.relative(REPO_ROOT, WS_GATEWAY_OUTFILE)}, ${speedInsightsAsset.scriptPath}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error("[build-daemon] failed:", error);
    process.exit(1);
  });
}
