import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createNodeServer, createTrustedProxyMatcher, parsePublicOrigin } from "./server.ts";
import type {
  NodeDurableObjectNamespace,
  NodeHostOptions,
  NodeServer,
  StorageBackend,
  TrustProxySetting,
} from "./types.ts";

const WORKER_STRING_VARS = [
  "CLIENT_IP_HEADER",
  "LEGACY_ROOMS",
  "DISABLE_SSL",
  "EMBER_GUEST_SIGN_IN",
  "EMBER_SETUP_NAME_PLACEHOLDER",
  "EMBER_SETUP_EMAIL_PLACEHOLDER",
  "EMBER_SETUP_PASSWORD",
  "EMBER_SETUP_TOKEN",
  "EMBER_RECOVERY_TOKEN",
  "MEMBERFUL_URL",
  "MEMBERFUL_CLIENT_ID",
  "MEMBERFUL_CLIENT_SECRET",
  "MEMBERFUL_API_KEY",
  "MEMBERFUL_WEBHOOK_SECRET",
  "SSO_ISSUER",
  "SSO_CLIENT_ID",
  "SSO_CLIENT_SECRET",
  "TURNSTILE_SITE_KEY",
  "TURNSTILE_SECRET_KEY",
  "TURNSTILE_SITEVERIFY_URL",
  "RESEND_API_KEY",
  "RESEND_API_URL",
  "CLOUDFLARE_ACCOUNT_ID",
  "AI_GATEWAY_URL",
  "EMBER_MODELS_URL",
  "REALTIME_SFU_URL",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
  "APNS_KEY_ID",
  "APNS_TEAM_ID",
  "APNS_PRIVATE_KEY",
  "APNS_TOPIC",
  "APP_VERSION",
  "GIT_REVISION",
  "GITHUB_REPOSITORY",
  "GIT_BRANCH",
  "UPDATE_WORKFLOW",
  "BETA_WORKFLOW",
] as const;

export interface CliConfig {
  readonly hostname: string;
  readonly port: number;
  readonly assetsDir?: string;
  readonly publicOrigin?: string;
  readonly trustProxy?: TrustProxySetting;
  readonly hostOptions: NodeHostOptions;
  readonly ephemeralSessionSecret: boolean;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") {
    return 8787;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid PORT ${JSON.stringify(raw)}: expected an integer between 0 and 65535.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid PORT ${JSON.stringify(raw)}: expected an integer between 0 and 65535.`);
  }
  return parsed;
}

function parseStorageBackend(raw: string | undefined): StorageBackend {
  if (raw === undefined || raw.trim() === "") {
    return "d1";
  }
  const trimmed = raw.trim();
  if (trimmed === "d1" || trimmed === "do-sqlite") {
    return trimmed;
  }
  throw new Error(
    `Invalid STORAGE_BACKEND ${JSON.stringify(raw)}: expected "d1" or "do-sqlite".`,
  );
}

function parseTrustProxyEnv(raw: string | undefined): TrustProxySetting | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "false" || lower === "0") {
    return false;
  }
  if (lower === "true" || lower === "1") {
    return true;
  }
  if (lower === "loopback") {
    return "loopback";
  }
  const parts = trimmed
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return undefined;
  }
  // Eagerly validate every entry so misconfigured TRUST_PROXY fails fast at startup.
  createTrustedProxyMatcher(parts);
  return parts;
}

function parseDoStatePathEnv(raw: string | undefined): string | null | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "off" || lower === "none" || lower === "false") {
    return null;
  }
  return trimmed;
}

export function parseCliOptions(env: NodeJS.ProcessEnv = process.env): CliConfig {
  const port = parsePort(env["PORT"]);
  const hostname = env["HOST"]?.trim() || "127.0.0.1";
  const storageBackend = parseStorageBackend(env["STORAGE_BACKEND"]);
  const databaseUrl = env["DB_URL"]?.trim() || ":memory:";
  const searchDatabaseUrl = env["SEARCH_DB_URL"]?.trim() || undefined;
  const doStatePath = parseDoStatePathEnv(env["DO_STATE_PATH"]);
  const filesDir = env["FILES_DIR"]?.trim() || undefined;
  const assetsDir = env["ASSETS_DIR"]?.trim() || undefined;
  const rawPublicOrigin = env["PUBLIC_ORIGIN"]?.trim();
  const publicOrigin =
    rawPublicOrigin !== undefined && rawPublicOrigin.length > 0
      ? parsePublicOrigin(rawPublicOrigin)
      : undefined;
  const trustProxy = parseTrustProxyEnv(env["TRUST_PROXY"]);

  const vars: Record<string, unknown> = {};
  const providedSecret = env["SESSION_SECRET"];
  let ephemeralSessionSecret = false;
  if (providedSecret !== undefined && providedSecret.trim().length > 0) {
    vars["SESSION_SECRET"] = providedSecret;
  } else {
    vars["SESSION_SECRET"] = randomBytes(32).toString("hex");
    ephemeralSessionSecret = true;
  }

  for (const key of WORKER_STRING_VARS) {
    const value = env[key];
    if (value !== undefined) {
      vars[key] = value;
    }
  }

  const hostOptions: NodeHostOptions = {
    databaseUrl,
    storageBackend,
    vars,
    host: { secretsLocation: "in the Node server's environment" },
    ...(searchDatabaseUrl !== undefined ? { searchDatabaseUrl } : {}),
    ...(doStatePath !== undefined ? { doStatePath } : {}),
    ...(filesDir !== undefined ? { filesDir } : {}),
    ...(assetsDir !== undefined ? { assetsDir } : {}),
  };

  return {
    hostname,
    port,
    hostOptions,
    ephemeralSessionSecret,
    ...(assetsDir !== undefined ? { assetsDir } : {}),
    ...(publicOrigin !== undefined ? { publicOrigin } : {}),
    ...(trustProxy !== undefined ? { trustProxy } : {}),
  };
}

/** What the CLI asks the Worker's Workspace: the workspace's account, which is null until setup creates it. */
interface WorkspaceAccount {
  account(): Promise<object | null>;
}

/**
 * Whether Ember is still to be set up, as its Workspace (which the Worker names "workspace") says.
 * `/api/bootstrap` would say so too, but it saves the host it's asked at as where Ember is deployed.
 */
async function isSetupPending(server: NodeServer): Promise<boolean> {
  const workspaces = server.host.env.WORKSPACE as NodeDurableObjectNamespace<WorkspaceAccount>;
  return (await workspaces.getByName("workspace").account()) === null;
}

export async function printSetupInstructions(
  server: NodeServer,
  setupToken: string | undefined,
  publicOrigin?: string,
): Promise<void> {
  if (!(await isSetupPending(server))) {
    return;
  }

  if (setupToken === undefined) {
    process.stderr.write(
      "Ember setup is locked. Set EMBER_SETUP_TOKEN or EMBER_SETUP_PASSWORD and restart to open setup.\n",
    );
    return;
  }

  const link = new URL("/first_run", publicOrigin ?? server.url);
  if (publicOrigin === undefined) {
    if (link.hostname === "0.0.0.0") {
      link.hostname = "127.0.0.1";
    } else if (link.hostname === "[::]") {
      link.hostname = "[::1]";
    }
  }
  link.hash = `token=${setupToken}`;
  process.stdout.write(`Set up Ember at ${link.href}\n`);
}

export async function runCli(env: NodeJS.ProcessEnv = process.env): Promise<NodeServer> {
  const needsSetupCredential = !env["EMBER_SETUP_TOKEN"]?.trim() && !env["EMBER_SETUP_PASSWORD"]?.trim();
  const interactive = process.stdin.isTTY && process.stdout.isTTY && !env["CI"];
  const setupToken = needsSetupCredential && interactive ? randomBytes(32).toString("hex") : undefined;
  const config = parseCliOptions(setupToken === undefined ? env : { ...env, EMBER_SETUP_TOKEN: setupToken });
  if (config.ephemeralSessionSecret) {
    process.stderr.write(
      "Notice: SESSION_SECRET is unset; generated an ephemeral secret for this local session.\n",
    );
  }

  const server = await createNodeServer({
    hostname: config.hostname,
    port: config.port,
    hostOptions: config.hostOptions,
    handleSignals: false,
    ...(config.assetsDir !== undefined ? { assetsDir: config.assetsDir } : {}),
    ...(config.publicOrigin !== undefined ? { publicOrigin: config.publicOrigin } : {}),
    ...(config.trustProxy !== undefined ? { trustProxy: config.trustProxy } : {}),
  });

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    let exitCode = 0;
    void server
      .close()
      .catch((error: unknown) => {
        exitCode = 1;
        console.error("Failed to shut down cleanly:", error);
      })
      .finally(() => {
        process.off("SIGTERM", shutdown);
        process.off("SIGINT", shutdown);
        process.exit(exitCode);
      });
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  process.stdout.write(`Ember listening on ${server.url}\n`);
  if (needsSetupCredential) {
    await printSetupInstructions(server, setupToken, config.publicOrigin).catch(() => {
      process.stderr.write(
        "Could not read Ember's setup status. Set EMBER_SETUP_TOKEN or EMBER_SETUP_PASSWORD if setup is needed.\n",
      );
    });
  }

  return server;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const currentFile = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entry) === realpathSync(currentFile);
  } catch {
    return path.resolve(entry) === currentFile;
  }
}

if (isDirectExecution()) {
  void runCli().catch((error: unknown) => {
    console.error("Failed to start Ember Node server:", error);
    process.exit(1);
  });
}
