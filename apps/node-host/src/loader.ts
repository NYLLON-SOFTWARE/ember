import { readFileSync, realpathSync, statSync } from "node:fs";
import { registerHooks, type LoadHookSync, type ResolveHookSync } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { transformSync } from "esbuild";
import { installGlobals, isGlobalsInstalled } from "./globals.ts";
import { DurableObject, waitUntil } from "./runtime-shim.ts";
import type { WorkerModule } from "./types.ts";

interface CloudflareWorkersBridge {
  readonly DurableObject: typeof DurableObject;
  readonly waitUntil: typeof waitUntil;
}

const HOOKS_REGISTERED_KEY = Symbol.for("@ember/node-host/worker-hooks-registered");
const CF_WORKERS_BRIDGE_KEY = Symbol.for("@ember/node-host/cloudflare-workers-bridge");
const VIRTUAL_CF_WORKERS_URL = "ember-node-host:cloudflare-workers";

const VIRTUAL_CF_WORKERS_SOURCE = `const BRIDGE_KEY = Symbol.for("@ember/node-host/cloudflare-workers-bridge");
function getBridge() {
  const bridge = globalThis[BRIDGE_KEY];
  if (!bridge) {
    throw new Error("cloudflare:workers bridge is not registered. Call registerWorkerHooks() first.");
  }
  return bridge;
}
export const DurableObject = getBridge().DurableObject;
export function waitUntil(promise) {
  return getBridge().waitUntil(promise);
}
`;

const REQUIRED_DO_CLASSES = [
  "ChatRoom",
  "Workspace",
  "SearchIndex",
  "PasswordHasher",
  "Unfurler",
  "AppConnector",
  "OutsideAi",
] as const;

function realpathSafe(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

const LOADER_DIR = path.dirname(fileURLToPath(import.meta.url));
const RAW_REPO_ROOT = path.resolve(LOADER_DIR, "../../..");
const REPO_ROOT = realpathSafe(RAW_REPO_ROOT);

const MANAGED_SOURCE_ROOTS = [
  path.join(REPO_ROOT, "apps/worker/src"),
  path.join(REPO_ROOT, "packages/protocol/src"),
  path.join(REPO_ROOT, "packages/richtext/src"),
] as const;

const WORKER_DIR = path.join(REPO_ROOT, "apps/worker");
const WEB_PUBLIC_DIR = path.join(REPO_ROOT, "apps/web/public");
const DEFAULT_WORKER_ENTRY = path.join(REPO_ROOT, "apps/worker/src/index.ts");

// Indirect dynamic import prevents Vite/Vitest ssrTransform from rewriting
// `import(...)` into `__vite_ssr_dynamic_import__`, ensuring the Worker always
// loads through Node's native ESM loader and our `registerHooks`.
const directDynamicImport = new Function(
  "specifier",
  "return import(specifier);",
) as (specifier: string) => Promise<unknown>;

let vmDynamicImport: ((specifier: string) => Promise<unknown>) | null = null;

async function nativeImport(specifier: string): Promise<unknown> {
  if (vmDynamicImport !== null) {
    return await vmDynamicImport(specifier);
  }
  try {
    return await directDynamicImport(specifier);
  } catch (error) {
    // Vitest evaluates transformed modules inside `vm.compileFunction` without
    // an `importModuleDynamically` hook. Fall back to Node's main-context ESM
    // loader only in that environment so standalone Node runs emit zero warnings.
    if (error instanceof TypeError && error.message.includes("dynamic import callback")) {
      vmDynamicImport = vm.runInThisContext("(specifier) => import(specifier)", {
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      }) as (specifier: string) => Promise<unknown>;
      return await vmDynamicImport(specifier);
    }
    throw error;
  }
}

function isRelativePathWithin(filePath: string, dir: string): boolean {
  const rel = path.relative(dir, filePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isUnderDir(filePath: string, dir: string): boolean {
  const resolved = path.resolve(filePath);
  if (isRelativePathWithin(resolved, dir)) {
    return true;
  }
  if (REPO_ROOT !== RAW_REPO_ROOT) {
    return isRelativePathWithin(realpathSafe(resolved), dir);
  }
  return false;
}

function isInsideNodeModules(filePath: string): boolean {
  return filePath.split(path.sep).includes("node_modules");
}

function isManagedSource(filePath: string): boolean {
  if (isInsideNodeModules(filePath)) {
    return false;
  }
  return MANAGED_SOURCE_ROOTS.some((root) => isUnderDir(filePath, root));
}

function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier === "." ||
    specifier === ".." ||
    specifier.startsWith("./") ||
    specifier.startsWith("../")
  );
}

function isRegularFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function resolveTsCandidate(base: string): string | null {
  if (isRegularFile(base)) {
    return null;
  }

  const withTs = `${base}.ts`;
  if (isRegularFile(withTs)) {
    return withTs;
  }

  const indexTs = path.join(base, "index.ts");
  if (isRegularFile(indexTs)) {
    return indexTs;
  }

  if (base.endsWith(".js")) {
    const tsSibling = `${base.slice(0, -3)}.ts`;
    if (isRegularFile(tsSibling)) {
      return tsSibling;
    }
  }

  return null;
}

function compileJsonAsEsm(filePath: string): string {
  const raw = readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  let code = `const data = JSON.parse(${JSON.stringify(raw)});\nexport default data;\n`;

  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    let index = 0;
    for (const key of Object.keys(parsed)) {
      if (key === "default" || !key.isWellFormed()) {
        continue;
      }
      // Use ES2022 quoted module export names so keys like "private" or "__proto__"
      // in package.json never trigger strict-mode SyntaxErrors.
      const local = `__k${index}`;
      index += 1;
      code += `const ${local} = Object.getOwnPropertyDescriptor(data, ${JSON.stringify(key)})?.value;\n`;
      code += `export { ${local} as ${JSON.stringify(key)} };\n`;
    }
  }

  return code;
}

const resolveHook: ResolveHookSync = (specifier, context, nextResolve) => {
  if (specifier === "cloudflare:workers") {
    return {
      url: VIRTUAL_CF_WORKERS_URL,
      format: "module",
      shortCircuit: true,
    };
  }

  if (
    context.parentURL !== undefined &&
    context.parentURL.startsWith("file:") &&
    isRelativeSpecifier(specifier) &&
    !specifier.includes("?") &&
    !specifier.includes("#")
  ) {
    const parentPath = fileURLToPath(context.parentURL);
    if (isManagedSource(parentPath)) {
      const base = path.resolve(path.dirname(parentPath), specifier);
      const candidate = resolveTsCandidate(base);
      if (candidate !== null) {
        return {
          url: pathToFileURL(candidate).href,
          format: "module",
          shortCircuit: true,
        };
      }
    }
  }

  return nextResolve(specifier, context);
};

const loadHook: LoadHookSync = (url, context, nextLoad) => {
  if (url === VIRTUAL_CF_WORKERS_URL) {
    return {
      format: "module",
      shortCircuit: true,
      source: VIRTUAL_CF_WORKERS_SOURCE,
    };
  }

  if (!url.startsWith("file:")) {
    return nextLoad(url, context);
  }

  const filePath = fileURLToPath(url);

  if (filePath.endsWith(".sql") && isUnderDir(filePath, WORKER_DIR)) {
    const text = readFileSync(filePath, "utf8");
    return {
      format: "module",
      shortCircuit: true,
      source: `export default ${JSON.stringify(text)};\n`,
    };
  }

  if (filePath.endsWith(".html") && isUnderDir(filePath, WEB_PUBLIC_DIR)) {
    const text = readFileSync(filePath, "utf8");
    return {
      format: "module",
      shortCircuit: true,
      source: `export default ${JSON.stringify(text)};\n`,
    };
  }

  if (filePath.endsWith(".json")) {
    if (context.importAttributes?.type === "json") {
      return nextLoad(url, context);
    }
    if (isUnderDir(filePath, REPO_ROOT) && !isInsideNodeModules(filePath)) {
      return {
        format: "module",
        shortCircuit: true,
        source: compileJsonAsEsm(filePath),
      };
    }
    return nextLoad(url, context);
  }

  if (filePath.endsWith(".ts") && isManagedSource(filePath)) {
    const raw = readFileSync(filePath, "utf8");
    const transformed = transformSync(raw, {
      loader: "ts",
      format: "esm",
      target: "node22",
      sourcemap: "inline",
      sourcefile: filePath,
    });
    return {
      format: "module",
      shortCircuit: true,
      source: transformed.code,
    };
  }

  return nextLoad(url, context);
};

export function validateWorkerModule(mod: unknown, sourceLabel: string): WorkerModule {
  if (mod === null || typeof mod !== "object") {
    throw new TypeError(`Worker module (${sourceLabel}) must export a module namespace object.`);
  }

  const record = mod as Record<string, unknown>;
  const missing: string[] = [];

  const defaultExport = record["default"];
  if (
    defaultExport === null ||
    typeof defaultExport !== "object" ||
    typeof (defaultExport as Record<string, unknown>)["fetch"] !== "function"
  ) {
    missing.push("default.fetch");
  }

  for (const name of REQUIRED_DO_CLASSES) {
    if (typeof record[name] !== "function") {
      missing.push(name);
    }
  }

  if (missing.length > 0) {
    throw new TypeError(
      `Invalid Worker module (${sourceLabel}): missing required export(s): ${missing.join(", ")}.`,
    );
  }

  return mod as WorkerModule;
}

/**
 * Idempotently installs Node 22 `module.registerHooks` so Ember's TypeScript
 * Worker entrypoint (`apps/worker/src/index.ts`) and all 7 Durable Object
 * classes can be imported directly in Node without Vite/Wrangler.
 */
export function registerWorkerHooks(): void {
  const globalSlots = globalThis as Record<symbol, unknown>;

  // Always refresh the bridge before returning early so Vitest module resets
  // or dual-realm imports stay bound to the live `runtime-shim.ts` instance.
  const bridge: CloudflareWorkersBridge = { DurableObject, waitUntil };
  globalSlots[CF_WORKERS_BRIDGE_KEY] = bridge;

  if (globalSlots[HOOKS_REGISTERED_KEY] === true) {
    return;
  }

  registerHooks({
    resolve: resolveHook,
    load: loadHook,
  });

  globalSlots[HOOKS_REGISTERED_KEY] = true;
}

/**
 * Internal loader used by `createNodeHost` after it has handled its own
 * `installGlobals` option and refcounting. Not re-exported from `src/index.ts`.
 */
export async function loadWorkerModuleInternal(entryPath?: string): Promise<WorkerModule> {
  registerWorkerHooks();
  const targetPath = entryPath !== undefined ? path.resolve(entryPath) : DEFAULT_WORKER_ENTRY;
  const loaded = await nativeImport(pathToFileURL(targetPath).href);
  return validateWorkerModule(loaded, targetPath);
}

/**
 * Loads Ember's real Worker entrypoint (`apps/worker/src/index.ts` by default)
 * natively in Node 22 via `registerWorkerHooks()`. Ensures Web/Workers globals
 * are installed when called standalone.
 */
export async function loadWorkerModule(entryPath?: string): Promise<WorkerModule> {
  if (!isGlobalsInstalled()) {
    installGlobals();
  }
  return await loadWorkerModuleInternal(entryPath);
}
