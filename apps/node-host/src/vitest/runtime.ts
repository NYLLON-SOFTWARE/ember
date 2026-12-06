import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  evictDurableObject as baseEvictDurableObject,
  listDurableObjectIds as baseListDurableObjectIds,
  runDurableObjectAlarm as baseRunDurableObjectAlarm,
  runInDurableObject as baseRunInDurableObject,
} from "../durable-object.ts";
import { installGlobals } from "../globals.ts";
import { createNodeHost } from "../host.ts";
import { readMigrationsFromDir } from "../migrations.ts";
import { createTestEmailSender, createTestImageTransformer } from "../test-bindings.ts";
import type {
  D1Migration,
  DurableObjectEvictionOptions,
  NodeDurableObjectId,
  NodeDurableObjectInstance,
  NodeDurableObjectNamespace,
  NodeDurableObjectState,
  NodeDurableObjectStub,
  NodeHost,
  NodeHostEnv,
  WorkerExports,
  WorkerModule,
} from "../types.ts";
import { VIRTUAL_CONFIG_ID } from "./plugin.ts";

const DEFAULT_WORKER_ROOT = path.resolve(import.meta.dirname, "../../../worker");
const RUNTIME_STATE_KEY = Symbol.for("@ember/node-host/vitest-runtime-state");
const FIXTURE_CACHE_KEY = Symbol.for("@ember/node-host/vitest-fixture-cache");
const BEFORE_EXIT_KEY = Symbol.for("@ember/node-host/vitest-before-exit-registered");

interface ResolvedVitestConfig {
  workerEntry: string;
  migrationsDir: string;
  searchMigrationsDir: string;
  recordedImagesDir: string;
  migrations?: readonly D1Migration[];
  searchMigrations?: readonly D1Migration[];
  recordedImages?: Readonly<Record<string, string>>;
  vars: Readonly<Record<string, unknown>>;
}

export interface VitestRuntimeOverrides {
  workerEntry?: string;
  workerModule?: WorkerModule;
  migrationsDir?: string;
  searchMigrationsDir?: string;
  recordedImagesDir?: string;
  migrations?: readonly D1Migration[];
  searchMigrations?: readonly D1Migration[];
  recordedImages?: Readonly<Record<string, string>>;
  vars?: Readonly<Record<string, unknown>>;
}

interface FixtureCache {
  readonly migrations: Map<string, Promise<readonly D1Migration[]>>;
  readonly recordedImages: Map<string, Promise<Readonly<Record<string, string>>>>;
}

function getFixtureCache(): FixtureCache {
  const g = globalThis as unknown as Record<symbol, FixtureCache | undefined>;
  let cache = g[FIXTURE_CACHE_KEY];
  if (cache === undefined) {
    cache = {
      migrations: new Map(),
      recordedImages: new Map(),
    };
    g[FIXTURE_CACHE_KEY] = cache;
  }
  return cache;
}

interface VitestRuntimeState {
  activeHost: NodeHost | null;
  generation: number;
  pendingOp: Promise<void>;
}

function getRuntimeState(): VitestRuntimeState {
  const g = globalThis as unknown as Record<symbol, VitestRuntimeState | undefined>;
  let state = g[RUNTIME_STATE_KEY];
  if (state === undefined) {
    state = {
      activeHost: null,
      generation: 0,
      pendingOp: Promise.resolve(),
    };
    g[RUNTIME_STATE_KEY] = state;
  }
  return state;
}

function enqueueLifecycleOp<T>(fn: () => Promise<T>): Promise<T> {
  const state = getRuntimeState();
  const prev = state.pendingOp;
  const result = prev.then(fn, fn);
  state.pendingOp = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function disposeActiveHost(state: VitestRuntimeState): Promise<void> {
  const host = state.activeHost;
  state.activeHost = null;
  if (host !== null) {
    await host.dispose();
  }
}

function registerBeforeExitCleanup(): void {
  const g = globalThis as unknown as Record<symbol, boolean | undefined>;
  if (g[BEFORE_EXIT_KEY]) {
    return;
  }
  g[BEFORE_EXIT_KEY] = true;
  process.once("beforeExit", () => {
    g[BEFORE_EXIT_KEY] = false;
    const state = getRuntimeState();
    state.generation += 1;
    const orphaned = state.activeHost;
    if (orphaned !== null) {
      state.activeHost = null;
      void orphaned.dispose().catch(() => {});
    }
  });
}

function cloneMigrations(migrations: readonly D1Migration[]): D1Migration[] {
  return migrations.map((migration) => ({
    name: migration.name,
    queries: [...migration.queries],
  }));
}

function loadCachedMigrations(dir: string): Promise<readonly D1Migration[]> {
  const cache = getFixtureCache().migrations;
  let pending = cache.get(dir);
  if (pending === undefined) {
    pending = readMigrationsFromDir(dir).catch((error) => {
      cache.delete(dir);
      throw error;
    });
    cache.set(dir, pending);
  }
  return pending;
}

function loadCachedRecordedImages(dir: string): Promise<Readonly<Record<string, string>>> {
  const cache = getFixtureCache().recordedImages;
  let pending = cache.get(dir);
  if (pending === undefined) {
    pending = (async () => {
      const entries = await readdir(dir, { withFileTypes: true });
      const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
      const pairs = await Promise.all(
        files.map(
          async (name) =>
            [name, (await readFile(path.join(dir, name))).toString("base64")] as const,
        ),
      );
      return Object.fromEntries(pairs);
    })().catch((error) => {
      cache.delete(dir);
      throw error;
    });
    cache.set(dir, pending);
  }
  return pending;
}

function isModuleNotFoundError(error: unknown): boolean {
  if (error === null || typeof error !== "object") {
    return false;
  }
  const code = "code" in error ? String((error as { code?: unknown }).code) : "";
  if (
    code === "ERR_MODULE_NOT_FOUND" ||
    code === "ERR_UNSUPPORTED_ESM_URL_SCHEME" ||
    code === "ERR_LOAD_URL" ||
    code === "ENOENT"
  ) {
    return true;
  }
  const message = "message" in error ? String((error as { message?: unknown }).message) : "";
  return (
    message.includes(VIRTUAL_CONFIG_ID) &&
    (/Cannot find|Failed to load|Failed to resolve|Unsupported URL scheme|Only URLs with a scheme/i.test(
      message,
    ))
  );
}

async function loadVirtualConfig(): Promise<ResolvedVitestConfig> {
  try {
    // Use a string-typed variable so tsc does not try to resolve the Vite virtual module ID.
    const virtualSpecifier: string = VIRTUAL_CONFIG_ID;
    const mod = (await import(virtualSpecifier)) as { config?: Partial<ResolvedVitestConfig> };
    if (mod?.config !== undefined) {
      return {
        workerEntry: mod.config.workerEntry ?? path.resolve(DEFAULT_WORKER_ROOT, "src/index.ts"),
        migrationsDir: mod.config.migrationsDir ?? path.resolve(DEFAULT_WORKER_ROOT, "migrations"),
        searchMigrationsDir:
          mod.config.searchMigrationsDir ?? path.resolve(DEFAULT_WORKER_ROOT, "search-migrations"),
        recordedImagesDir:
          mod.config.recordedImagesDir ??
          path.resolve(DEFAULT_WORKER_ROOT, "test/fixtures/storage"),
        ...(mod.config.migrations !== undefined ? { migrations: mod.config.migrations } : {}),
        ...(mod.config.searchMigrations !== undefined
          ? { searchMigrations: mod.config.searchMigrations }
          : {}),
        ...(mod.config.recordedImages !== undefined
          ? { recordedImages: mod.config.recordedImages }
          : {}),
        vars: mod.config.vars ?? {},
      };
    }
  } catch (error) {
    if (!isModuleNotFoundError(error)) {
      throw error;
    }
  }

  return {
    workerEntry: path.resolve(DEFAULT_WORKER_ROOT, "src/index.ts"),
    migrationsDir: path.resolve(DEFAULT_WORKER_ROOT, "migrations"),
    searchMigrationsDir: path.resolve(DEFAULT_WORKER_ROOT, "search-migrations"),
    recordedImagesDir: path.resolve(DEFAULT_WORKER_ROOT, "test/fixtures/storage"),
    vars: {},
  };
}

function getCurrentHost(): NodeHost | null {
  return getRuntimeState().activeHost;
}

function getActiveHost(): NodeHost {
  const host = getCurrentHost();
  if (host === null) {
    throw new Error(
      "Vitest node-host runtime is not initialized. Ensure apps/node-host/src/vitest/setup.ts is listed first in setupFiles.",
    );
  }
  return host;
}

const EMPTY_ENV: Record<PropertyKey, unknown> = {};
const envProxyTarget: Record<PropertyKey, unknown> = {};

function backingEnv(): Record<PropertyKey, unknown> {
  return (getCurrentHost()?.env as Record<PropertyKey, unknown> | undefined) ?? EMPTY_ENV;
}

/**
 * Live Proxy forwarding all reads, spreads (`{ ...env }`), and mutations directly to the
 * active per-file `NodeHost.env` so `cloudflare:workers.env === cloudflare:test.env` always holds.
 */
export const env: NodeHostEnv = new Proxy(envProxyTarget, {
  get(_target, prop) {
    const backing = backingEnv();
    return Reflect.get(backing, prop, backing);
  },
  set(_target, prop, value) {
    const host = getCurrentHost();
    if (host === null) {
      throw new Error(
        "Vitest node-host runtime is not initialized. Call initializeVitestRuntime() before mutating env.",
      );
    }
    return Reflect.set(host.env, prop, value, host.env);
  },
  has(_target, prop) {
    return Reflect.has(backingEnv(), prop);
  },
  deleteProperty(_target, prop) {
    const host = getCurrentHost();
    if (host === null) {
      return true;
    }
    return Reflect.deleteProperty(host.env, prop);
  },
  ownKeys() {
    return Reflect.ownKeys(backingEnv());
  },
  getOwnPropertyDescriptor(_target, prop) {
    const desc = Reflect.getOwnPropertyDescriptor(backingEnv(), prop);
    if (desc === undefined) {
      return undefined;
    }
    // Proxy target is always an empty plain object, so non-configurable descriptors
    // would violate the ECMAScript Proxy invariant.
    return desc.configurable ? desc : { ...desc, configurable: true };
  },
  defineProperty(_target, prop, descriptor) {
    const host = getCurrentHost();
    if (host === null || descriptor.configurable === false) {
      return false;
    }
    const existing = Reflect.getOwnPropertyDescriptor(host.env, prop);
    if (existing === undefined && descriptor.configurable !== true) {
      return false;
    }
    return Reflect.defineProperty(host.env, prop, descriptor);
  },
  getPrototypeOf() {
    return Object.prototype;
  },
}) as unknown as NodeHostEnv;

export const exports: WorkerExports = {
  default: {
    fetch(input: Request | URL | string, init?: RequestInit): Promise<Response> {
      return getActiveHost().exports.default.fetch(input, init);
    },
  },
};

export function getVitestHost(): NodeHost | null {
  return getCurrentHost();
}

export function initializeVitestRuntime(
  overrides: VitestRuntimeOverrides = {},
): Promise<NodeHost> {
  const state = getRuntimeState();
  const myGen = ++state.generation;

  return enqueueLifecycleOp(async () => {
    // Install Workers globals BEFORE evaluating the Worker entrypoint so classes and
    // top-level module code observe NodeResponse/NodeRequest/WebSocketPair/scheduler.
    installGlobals();

    await disposeActiveHost(state);

    const config = await loadVirtualConfig();
    const workerEntry = overrides.workerEntry ?? config.workerEntry;
    const migrationsDir = overrides.migrationsDir ?? config.migrationsDir;
    const searchMigrationsDir = overrides.searchMigrationsDir ?? config.searchMigrationsDir;
    const recordedImagesDir = overrides.recordedImagesDir ?? config.recordedImagesDir;

    const [migrations, searchMigrations, recordedImages] = await Promise.all([
      overrides.migrations !== undefined
        ? Promise.resolve(overrides.migrations)
        : config.migrations !== undefined
          ? Promise.resolve(config.migrations)
          : loadCachedMigrations(migrationsDir),
      overrides.searchMigrations !== undefined
        ? Promise.resolve(overrides.searchMigrations)
        : config.searchMigrations !== undefined
          ? Promise.resolve(config.searchMigrations)
          : loadCachedMigrations(searchMigrationsDir),
      overrides.recordedImages !== undefined
        ? Promise.resolve(overrides.recordedImages)
        : config.recordedImages !== undefined
          ? Promise.resolve(config.recordedImages)
          : loadCachedRecordedImages(recordedImagesDir),
    ]);

    let workerModule: WorkerModule;
    if (overrides.workerModule !== undefined) {
      workerModule = overrides.workerModule;
    } else {
      // Dynamically import through Vite's module runner using a string-typed variable so
      // tests and the host share one module graph while `tsc -p apps/node-host` stays isolated.
      const entrySpecifier: string = workerEntry;
      workerModule = (await import(entrySpecifier)) as WorkerModule;
    }

    const vars: Record<string, unknown> = {
      ...config.vars,
      TEST_MIGRATIONS: cloneMigrations(migrations),
      TEST_SEARCH_MIGRATIONS: cloneMigrations(searchMigrations),
      TEST_RECORDED_IMAGES: { ...recordedImages },
      ...(overrides.vars ?? {}),
    };

    let host: NodeHost | null = null;
    let installed = false;
    try {
      host = await createNodeHost({
        workerModule,
        databaseUrl: ":memory:",
        syncSearchSqlBridge: true,
        autoMigrate: true,
        migrations: cloneMigrations(migrations),
        searchMigrations: cloneMigrations(searchMigrations),
        storageBackend: "d1",
        images: createTestImageTransformer(),
        email: createTestEmailSender(),
        vars,
        installGlobals: true,
      });

      if (state.generation === myGen) {
        registerBeforeExitCleanup();
        state.activeHost = host;
        installed = true;
      }
      return host;
    } finally {
      if (host !== null && !installed) {
        await host.dispose();
      }
    }
  });
}

export function disposeVitestRuntime(): Promise<void> {
  const state = getRuntimeState();
  state.generation += 1;
  return enqueueLifecycleOp(async () => {
    await disposeActiveHost(state);
  });
}

export function runInDurableObject<TInstance extends object, TResult>(
  stub: NodeDurableObjectStub<TInstance>,
  callback: (instance: TInstance, state: NodeDurableObjectState) => TResult | Promise<TResult>,
): Promise<TResult>;
export function runInDurableObject<TInstance = NodeDurableObjectInstance, TResult = unknown>(
  stub: NodeDurableObjectStub,
  callback: (instance: TInstance, state: NodeDurableObjectState) => TResult | Promise<TResult>,
): Promise<TResult>;
export function runInDurableObject(
  stub: NodeDurableObjectStub,
  callback: (instance: never, state: NodeDurableObjectState) => unknown,
): Promise<unknown> {
  const host = getCurrentHost();
  if (host !== null) {
    return host.runInDurableObject(
      stub,
      callback as (instance: unknown, state: NodeDurableObjectState) => unknown,
    );
  }
  return baseRunInDurableObject(
    stub,
    callback as (instance: unknown, state: NodeDurableObjectState) => unknown,
  );
}

export function evictDurableObject(
  stub: NodeDurableObjectStub,
  options?: DurableObjectEvictionOptions,
): Promise<void> {
  const host = getCurrentHost();
  if (host !== null) {
    return host.evictDurableObject(stub, options);
  }
  return baseEvictDurableObject(stub, options);
}

export function runDurableObjectAlarm(stub: NodeDurableObjectStub): Promise<boolean> {
  const host = getCurrentHost();
  if (host !== null) {
    return host.runDurableObjectAlarm(stub);
  }
  return baseRunDurableObjectAlarm(stub);
}

export function listDurableObjectIds<TInstance extends object = object>(
  namespace: NodeDurableObjectNamespace<TInstance>,
): Promise<NodeDurableObjectId[]> {
  const host = getCurrentHost();
  if (host !== null) {
    return host.listDurableObjectIds(namespace);
  }
  return baseListDurableObjectIds(namespace);
}

export async function reset(): Promise<void> {
  await getActiveHost().reset();
}
