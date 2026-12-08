import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { StressEmberClient } from "./client.ts";
import { runBrowserPass } from "./phase-browser.ts";
import { runFeatureMatrix } from "./phase-features.ts";
import { LOAD_PROFILES, runLoadPhase, type LoadProfile, type LoadScale } from "./phase-load.ts";
import { runPreflight, runSetupAndProvisioning } from "./phase-setup.ts";
import { CheckRunner, renderMarkdownReport, roundMs, type LoadMetrics, type StressReport } from "./stats.ts";

export interface StressRunOptions {
  readonly url: string;
  readonly scale: LoadScale;
  readonly tag: string;
  readonly skipLoad?: boolean;
  readonly browser?: boolean;
  readonly expectVercelHost?: boolean;
  readonly expectDirectUploads?: boolean;
  readonly setupPassword?: string;
  readonly adminEmail?: string;
  readonly adminPassword?: string;
  readonly usersFile?: string;
  readonly outDir?: string;
  readonly loadProfileOverride?: Partial<LoadProfile>;
  readonly verbose?: boolean;
}

export async function runStressSuite(options: StressRunOptions): Promise<StressReport> {
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const baseProfile = LOAD_PROFILES[options.scale];
  const profile: LoadProfile = { ...baseProfile, ...options.loadProfileOverride };
  const verbose = options.verbose ?? true;

  const client = new StressEmberClient(options.url);
  const runner = new CheckRunner({ verbose });

  if (verbose) {
    console.log(`\nEmber on Vercel Stress Test`);
    console.log(
      `Target: ${client.origin} | Scale: ${options.scale} | Tag: ${options.tag}${options.usersFile ? ` | Users cache: ${options.usersFile}` : ""}\n`,
    );
  }

  let host: { readonly name: string; readonly dashboardUrl?: string } | null = null;
  let loadMetrics: LoadMetrics | null = null;

  try {
    if (verbose) console.log("== Phase 0: Preflight & Platform Invariants ==");
    const preflight = await runPreflight(client, runner, {
      expectVercelHost: options.expectVercelHost ?? true,
    });
    host = preflight.host?.name
      ? {
          name: preflight.host.name,
          ...(preflight.host.dashboardUrl ? { dashboardUrl: preflight.host.dashboardUrl } : {}),
        }
      : null;

    if (verbose) console.log("\n== Phase 1: Bootstrap & Fake User Provisioning ==");
    const setup = await runSetupAndProvisioning(client, runner, preflight, {
      tag: options.tag,
      userCount: profile.users,
      ...(options.setupPassword ? { setupPassword: options.setupPassword } : {}),
      ...(options.adminEmail ? { adminEmail: options.adminEmail } : {}),
      ...(options.adminPassword ? { adminPassword: options.adminPassword } : {}),
      ...(options.usersFile ? { usersFile: options.usersFile } : {}),
      expectVercelHost: options.expectVercelHost ?? true,
    });

    if (verbose) console.log("\n== Phase 2: Soup-to-Nuts Feature Verification Matrix ==");
    const features = await runFeatureMatrix(client, runner, setup, {
      tag: options.tag,
      expectDirectUploads: options.expectDirectUploads ?? true,
    });

    if (!options.skipLoad) {
      if (verbose) console.log("\n== Phase 3: Multi-User Concurrency & Load Stress ==");
      loadMetrics = await runLoadPhase(client, runner, setup, profile, options.tag, {
        browser: options.browser === true,
      });
    } else if (options.browser) {
      if (verbose) console.log("\n== Phase 4: Playwright Real-Browser Verification ==");
      await runBrowserPass(client.origin, runner, {
        roomId: features.openRoom.id,
        userA: setup.users[0]!.session,
        userB: setup.users[1]!.session,
        tag: options.tag,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (verbose) console.error(`\n[ABORT] Fatal setup/phase error: ${message}`);
    // Record fatal abort if it wasn't already recorded by runner.check()
    if (!runner.results.some((r) => r.status === "fail")) {
      await runner.check("Abort", "Fatal", "Suite aborted before completion", async () => {
        throw err instanceof Error ? err : new Error(message);
      });
    }
  }

  const finishedAt = new Date().toISOString();
  const totalDurationMs = roundMs(performance.now() - startedMs);
  const checks = runner.results;
  const passed = checks.filter((c) => c.status === "pass").length;
  const failed = checks.filter((c) => c.status === "fail").length;
  const skipped = checks.filter((c) => c.status === "skip").length;

  const report: StressReport = {
    targetUrl: client.origin,
    tag: options.tag,
    scale: options.scale,
    startedAt,
    finishedAt,
    totalDurationMs,
    host,
    summary: {
      total: checks.length,
      passed,
      failed,
      skipped,
    },
    httpStats: client.snapshotHttpStats(),
    checks,
    load: loadMetrics,
  };

  if (options.outDir) {
    mkdirSync(options.outDir, { recursive: true });
    writeFileSync(path.join(options.outDir, "stress-report.json"), JSON.stringify(report, null, 2), "utf8");
    writeFileSync(path.join(options.outDir, "stress-report.md"), renderMarkdownReport(report), "utf8");
  }

  return report;
}

function parseCliArgs(argv: readonly string[]): StressRunOptions | "help" {
  let url = process.env["EMBER_URL"] ?? "";
  let scale: LoadScale = "light";
  let tag = process.env["EMBER_TAG"] ?? `st${Date.now().toString(36).slice(-5)}`;
  let skipLoad = false;
  let browser = false;
  let expectVercelHost = true;
  let outDir: string | undefined;
  let usersFile = process.env["EMBER_USERS_FILE"] || undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--url" && argv[i + 1]) {
      url = argv[++i]!;
    } else if (arg === "--scale" && argv[i + 1]) {
      const val = argv[++i]!;
      if (val !== "light" && val !== "medium" && val !== "heavy") {
        throw new Error(`Invalid --scale "${val}" (expected light, medium, or heavy)`);
      }
      scale = val;
    } else if (arg === "--tag" && argv[i + 1]) {
      tag = argv[++i]!;
    } else if (arg === "--users-file" && argv[i + 1]) {
      usersFile = path.resolve(argv[++i]!);
    } else if (arg === "--out" && argv[i + 1]) {
      outDir = argv[++i]!;
    } else if (arg === "--skip-load") {
      skipLoad = true;
    } else if (arg === "--browser") {
      browser = true;
    } else if (arg === "--no-vercel-host") {
      expectVercelHost = false;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!url) {
    throw new Error("Missing --url <https://your-ember.vercel.app> (or EMBER_URL env var)");
  }

  const resolvedOut = outDir ?? path.resolve(process.cwd(), ".stress-results", tag);

  return {
    url,
    scale,
    tag,
    skipLoad,
    browser,
    expectVercelHost,
    expectDirectUploads: expectVercelHost,
    ...(process.env["EMBER_SETUP_PASSWORD"] ? { setupPassword: process.env["EMBER_SETUP_PASSWORD"] } : {}),
    ...(process.env["EMBER_ADMIN_EMAIL"] ? { adminEmail: process.env["EMBER_ADMIN_EMAIL"] } : {}),
    ...(process.env["EMBER_ADMIN_PASSWORD"] ? { adminPassword: process.env["EMBER_ADMIN_PASSWORD"] } : {}),
    ...(usersFile ? { usersFile } : {}),
    outDir: resolvedOut,
    verbose: true,
  };
}

function printUsage(): void {
  console.log(`Usage:
  pnpm --filter @ember/vercel stress --url <https://your-deployment.vercel.app> [options]

Options:
  --url <url>            Target Ember deployment URL (or EMBER_URL env var)
  --scale <profile>      light (20 users, ~2m) | medium (50 users, ~5m) | heavy (100 users, ~12m)
  --users-file <path>    Save & reuse fake-user cookies (chmod 600) across runs & scale-ups (or EMBER_USERS_FILE)
  --tag <prefix>         Short tag prefix for fake users & rooms (default: random)
  --skip-load            Run Phase 0–2 feature verification only (skip Phase 3 concurrency stress)
  --browser              Keep 2 real Chromium tabs open DURING Phase 3 fanout storm (live WS, CSP Blob PUT, rAF jank)
  --no-vercel-host       Skip asserting bootstrap.host.name === "Vercel" and direct Blob uploads
  --out <dir>            Output directory for stress-report.md and stress-report.json

Credentials (environment variables only — never passed on CLI):
  Fresh deployment:        EMBER_SETUP_PASSWORD=...
  Already set up:          EMBER_ADMIN_EMAIL=... EMBER_ADMIN_PASSWORD=...
  Re-running with cache:   --users-file ./.stress-users.json (no password needed while cached admin cookie is valid)
`);
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed === "help") {
    printUsage();
    return;
  }

  const report = await runStressSuite(parsed);
  const md = renderMarkdownReport(report);
  console.log("\n" + md);
  if (parsed.outDir) {
    console.log(`Saved reports to ${parsed.outDir}/stress-report.{md,json}`);
  }
  process.exitCode = report.summary.failed === 0 ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
