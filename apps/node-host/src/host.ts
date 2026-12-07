import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createAssetFetcher } from "./asset-fetcher.ts";
import {
  createLibsqlDbDriverInternal,
  extractLocalFilePath,
  isInMemoryLibsqlUrl,
} from "./db-driver.ts";
import {
  createSqliteDoStateStore,
  type DurableObjectStateStore,
} from "./do-state-store.ts";
import {
  NodeDurableObjectNamespace,
  evictDurableObject,
  listDurableObjectIds,
  restoreNamespacePersistedState,
  runDurableObjectAlarm,
  runInDurableObject,
  setNamespaceExecutionWrapper,
  setNamespaceStateStore,
} from "./durable-object.ts";
import { createDiskFileStore, createMemoryFileStore } from "./file-store.ts";
import {
  NodeRequest,
  createSchedulerScope,
  getActiveSchedulerScope,
  installGlobals,
  isGlobalsInstalled,
  runWithSchedulerScope,
  uninstallGlobals,
} from "./globals.ts";
import { loadWorkerModuleInternal, validateWorkerModule } from "./loader.ts";
import { readMigrationsFromDir } from "./migrations.ts";
import {
  WaitUntilTracker,
  registerScopedWaitUntilHandler,
  suppressPromiseRejection,
  type ScopedWaitUntilHandle,
  type WaitUntilHandler,
} from "./runtime-shim.ts";
import { createSyncSqlStorage } from "./sql-storage.ts";
import type {
  D1Database,
  D1Migration,
  DurableObjectEvictionOptions,
  FileStore,
  LibsqlDbDriverHandle,
  NodeDbDriver,
  NodeDurableObjectId,
  NodeDurableObjectInstance,
  NodeDurableObjectNamespace as NodeDurableObjectNamespaceContract,
  NodeDurableObjectState,
  NodeDurableObjectStub,
  NodeHost,
  NodeHostEnv,
  NodeHostOptions,
  WorkerExports,
  WorkerModule,
} from "./types.ts";

const DEFAULT_MIGRATIONS_DIR = path.resolve(import.meta.dirname, "../../worker/migrations");
const DEFAULT_SEARCH_MIGRATIONS_DIR = path.resolve(
  import.meta.dirname,
  "../../worker/search-migrations",
);

const BaseRequest = Object.getPrototypeOf(NodeRequest) as typeof Request;

let cachedDefaultMigrations: Promise<D1Migration[]> | null = null;
let cachedDefaultSearchMigrations: Promise<D1Migration[]> | null = null;

function loadDefaultMigrations(): Promise<D1Migration[]> {
  if (cachedDefaultMigrations === null) {
    cachedDefaultMigrations = readMigrationsFromDir(DEFAULT_MIGRATIONS_DIR).catch((error) => {
      cachedDefaultMigrations = null;
      throw error;
    });
  }
  return cachedDefaultMigrations;
}

function loadDefaultSearchMigrations(): Promise<D1Migration[]> {
  if (cachedDefaultSearchMigrations === null) {
    cachedDefaultSearchMigrations = readMigrationsFromDir(DEFAULT_SEARCH_MIGRATIONS_DIR).catch(
      (error) => {
        cachedDefaultSearchMigrations = null;
        throw error;
      },
    );
  }
  return cachedDefaultSearchMigrations;
}

// ---------------------------------------------------------------------------
// Process-wide refcounted globals & AsyncLocalStorage waitUntil dispatcher
// ---------------------------------------------------------------------------

interface HostWaitUntilState {
  readonly als: AsyncLocalStorage<WaitUntilHandler>;
  readonly fallbackTracker: WaitUntilTracker;
  activeCount: number;
  scopedHandle: ScopedWaitUntilHandle | null;
}

const HOST_WAIT_UNTIL_STATE_KEY = Symbol.for("@ember/node-host/host-wait-until-state");

function getHostWaitUntilState(): HostWaitUntilState {
  const g = globalThis as unknown as Record<symbol, HostWaitUntilState | undefined>;
  let state = g[HOST_WAIT_UNTIL_STATE_KEY];
  if (state === undefined) {
    state = {
      als: new AsyncLocalStorage<WaitUntilHandler>(),
      fallbackTracker: new WaitUntilTracker(),
      activeCount: 0,
      scopedHandle: null,
    };
    g[HOST_WAIT_UNTIL_STATE_KEY] = state;
  }
  return state;
}

function acquireWaitUntilDispatcher(): () => void {
  const state = getHostWaitUntilState();
  if (state.activeCount === 0 || state.scopedHandle === null || !state.scopedHandle.isLinked()) {
    state.scopedHandle?.release();
    state.scopedHandle = registerScopedWaitUntilHandler((promise) => {
      const scoped = state.als.getStore();
      if (scoped !== undefined) {
        scoped(promise);
        return;
      }
      state.fallbackTracker.track(promise);
    });
  }
  state.activeCount += 1;

  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const currentState = getHostWaitUntilState();
    currentState.activeCount = Math.max(0, currentState.activeCount - 1);
    if (currentState.activeCount === 0) {
      currentState.scopedHandle?.release();
      currentState.scopedHandle = null;
      currentState.fallbackTracker.reset();
    }
  };
}

interface HostGlobalsState {
  pendingCount: number;
  activeCount: number;
  installedByPendingWave: boolean;
}

const HOST_GLOBALS_STATE_KEY = Symbol.for("@ember/node-host/host-globals-state");

function getHostGlobalsState(): HostGlobalsState {
  const g = globalThis as unknown as Record<symbol, HostGlobalsState | undefined>;
  let state = g[HOST_GLOBALS_STATE_KEY];
  if (state === undefined) {
    state = {
      pendingCount: 0,
      activeCount: 0,
      installedByPendingWave: false,
    };
    g[HOST_GLOBALS_STATE_KEY] = state;
  }
  return state;
}

interface HostGlobalsHandle {
  readonly commit: () => void;
  readonly rollback: () => void;
  readonly releaseOnDispose: () => void;
}

function acquireHostGlobals(shouldInstall: boolean): HostGlobalsHandle {
  if (!shouldInstall) {
    return {
      commit: () => {},
      rollback: () => {},
      releaseOnDispose: () => {},
    };
  }

  const globalsRef = getHostGlobalsState();
  const wasInstalled = isGlobalsInstalled();
  installGlobals();
  const installedThisCall = !wasInstalled;
  globalsRef.pendingCount += 1;
  if (installedThisCall && globalsRef.activeCount === 0) {
    globalsRef.installedByPendingWave = true;
  }

  let state: "pending" | "active" | "released" = "pending";

  return {
    commit: () => {
      if (state !== "pending") {
        return;
      }
      state = "active";
      const current = getHostGlobalsState();
      current.pendingCount = Math.max(0, current.pendingCount - 1);
      current.activeCount += 1;
      current.installedByPendingWave = false;
    },
    rollback: () => {
      if (state !== "pending") {
        return;
      }
      state = "released";
      const current = getHostGlobalsState();
      current.pendingCount = Math.max(0, current.pendingCount - 1);
      if (current.pendingCount === 0) {
        const shouldUninstall = current.installedByPendingWave && current.activeCount === 0;
        current.installedByPendingWave = false;
        if (shouldUninstall) {
          uninstallGlobals();
        }
      }
    },
    releaseOnDispose: () => {
      if (state !== "active") {
        return;
      }
      state = "released";
      const current = getHostGlobalsState();
      current.activeCount = Math.max(0, current.activeCount - 1);
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NATIVE_SET_TIMEOUT_KEY = Symbol.for("@ember/node-host/native-set-timeout");

function getNativeSetTimeout(): typeof globalThis.setTimeout {
  const g = globalThis as unknown as Record<symbol, typeof globalThis.setTimeout | undefined>;
  let fn = g[NATIVE_SET_TIMEOUT_KEY];
  if (fn === undefined) {
    fn = globalThis.setTimeout;
    g[NATIVE_SET_TIMEOUT_KEY] = fn;
  }
  return fn;
}

const nativeSetTimeout = getNativeSetTimeout();

function isRequestInstance(value: unknown): value is Request {
  return value instanceof BaseRequest || value instanceof Request;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = nativeSetTimeout(resolve, ms);
    if (
      typeof timer === "object" &&
      timer !== null &&
      "unref" in timer &&
      typeof timer.unref === "function"
    ) {
      timer.unref();
    }
  });
}

async function removeTempDirWithRetry(dirPath: string): Promise<void> {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await rm(dirPath, { recursive: true, force: true });
      return;
    } catch (error) {
      const code =
        error !== null && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      const retryable = code === "EBUSY" || code === "ENOTEMPTY" || code === "EPERM";
      if (!retryable || attempt === maxAttempts) {
        throw error;
      }
      await sleep(25);
    }
  }
}

async function clearFileStore(store: unknown): Promise<void> {
  if (store === null || typeof store !== "object") {
    return;
  }

  if ("clear" in store) {
    const clearFn = (store as { clear?: unknown }).clear;
    if (typeof clearFn === "function") {
      await (clearFn as (this: unknown) => void | Promise<void>).call(store);
      return;
    }
  }

  // Fallback for generic FileStore implementations without `.clear()`.
  const maybeStore = store as { list?: unknown; delete?: unknown };
  if (typeof maybeStore.list !== "function" || typeof maybeStore.delete !== "function") {
    return;
  }

  const listFn = maybeStore.list as (
    this: unknown,
  ) => Promise<{ objects: readonly { key: string }[] }>;
  const deleteFn = maybeStore.delete as (this: unknown, keys: string | string[]) => Promise<void>;

  const maxRounds = 100;
  for (let round = 0; round < maxRounds; round += 1) {
    const listed = await listFn.call(store);
    if (!listed || !Array.isArray(listed.objects) || listed.objects.length === 0) {
      return;
    }
    const keys = listed.objects.map((obj) => obj.key);
    await deleteFn.call(store, keys);
  }
}

async function clearEmailSender(email: unknown): Promise<void> {
  if (email !== null && typeof email === "object" && "clear" in email) {
    const clearFn = (email as { clear?: unknown }).clear;
    if (typeof clearFn === "function") {
      await (clearFn as (this: unknown) => void | Promise<void>).call(email);
    }
  }
}

function resolveDoStatePath(
  options: NodeHostOptions,
  effectiveDatabaseUrl: string,
): string | undefined {
  if (options.doStatePath === null) {
    return undefined;
  }
  if (options.doStatePath !== undefined) {
    if (typeof options.doStatePath !== "string" || options.doStatePath.trim().length === 0) {
      throw new TypeError(
        "Invalid doStatePath: expected a non-empty file path string, ':memory:', or null.",
      );
    }
    const trimmed = options.doStatePath.trim();
    if (trimmed === ":memory:") {
      return ":memory:";
    }
    if (trimmed.toLowerCase().startsWith("file:")) {
      if (isInMemoryLibsqlUrl(trimmed)) {
        return ":memory:";
      }
      const extracted = extractLocalFilePath(trimmed);
      if (extracted === undefined) {
        throw new TypeError(`Invalid doStatePath ${JSON.stringify(options.doStatePath)}.`);
      }
      return extracted;
    }
    return path.resolve(trimmed);
  }
  const mainDbFilePath = extractLocalFilePath(effectiveDatabaseUrl);
  return mainDbFilePath !== undefined ? `${mainDbFilePath}.do-state.db` : undefined;
}

// ---------------------------------------------------------------------------
// createNodeHost
// ---------------------------------------------------------------------------

export async function createNodeHost(options: NodeHostOptions = {}): Promise<NodeHost> {
  if (options.doStateStore !== undefined && options.doStatePath !== undefined) {
    throw new TypeError("Cannot specify both doStateStore and doStatePath.");
  }

  const globalsHandle = acquireHostGlobals(options.installGlobals !== false);
  let releaseWaitUntil: (() => void) | null = null;
  let ownedTempDir: string | undefined;
  let ownedDbHandle: LibsqlDbDriverHandle | undefined;
  let doStateStore: DurableObjectStateStore | undefined;
  let ownsDoStateStore = false;
  let namespaces: readonly NodeDurableObjectNamespace[] = [];

  try {
    releaseWaitUntil = acquireWaitUntilDispatcher();

    // 1. Validate or load Ember's Worker module (default + 7 DO classes).
    const workerModule: WorkerModule =
      options.workerModule !== undefined
        ? validateWorkerModule(options.workerModule, "options.workerModule")
        : await loadWorkerModuleInternal();

    // 2. Resolve database driver (caller-owned `dbDriver` or managed local LibSQL).
    const effectiveDatabaseUrl = options.databaseUrl ?? ":memory:";
    let activeDbDriver: NodeDbDriver;
    let activeD1: D1Database | undefined;
    let searchBridgePath: string | undefined;

    if (options.dbDriver !== undefined) {
      activeDbDriver = options.dbDriver;
      activeD1 = options.d1;
      searchBridgePath = undefined;
    } else {
      const syncSearchSqlBridge = options.syncSearchSqlBridge;

      let effectiveSearchUrl: string;
      if (syncSearchSqlBridge === true) {
        if (
          options.searchDatabaseUrl === undefined ||
          isInMemoryLibsqlUrl(options.searchDatabaseUrl)
        ) {
          ownedTempDir = await mkdtemp(path.join(os.tmpdir(), "ember-node-host-search-"));
          effectiveSearchUrl = pathToFileURL(path.join(ownedTempDir, "search.db")).href;
        } else if (extractLocalFilePath(options.searchDatabaseUrl) !== undefined) {
          effectiveSearchUrl = options.searchDatabaseUrl;
        } else {
          throw new TypeError(
            "syncSearchSqlBridge requires an in-memory or local file: searchDatabaseUrl.",
          );
        }
      } else {
        effectiveSearchUrl = options.searchDatabaseUrl ?? ":memory:";
      }

      // Resolve migrations and initialize LibSQL DbDriver.
      const autoMigrate = options.autoMigrate ?? true;
      let migrations = options.migrations;
      let searchMigrations = options.searchMigrations;
      if (autoMigrate) {
        const [defaultMain, defaultSearch] = await Promise.all([
          migrations === undefined ? loadDefaultMigrations() : Promise.resolve(migrations),
          searchMigrations === undefined
            ? loadDefaultSearchMigrations()
            : Promise.resolve(searchMigrations),
        ]);
        migrations = defaultMain;
        searchMigrations = defaultSearch;
      }

      ownedDbHandle = await createLibsqlDbDriverInternal(
        {
          url: effectiveDatabaseUrl,
          searchUrl: effectiveSearchUrl,
          ...(migrations !== undefined ? { migrations } : {}),
          ...(searchMigrations !== undefined ? { searchMigrations } : {}),
          autoMigrate,
        },
        {
          ephemeralSearchSyncOff: ownedTempDir !== undefined,
        },
      );
      activeDbDriver = ownedDbHandle.driver;
      activeD1 = ownedDbHandle.d1;
      searchBridgePath = syncSearchSqlBridge === false ? undefined : ownedDbHandle.searchFilePath;
    }

    // 3. Resolve Durable Object KV/alarm persistence store.
    if (options.doStateStore !== undefined) {
      doStateStore = options.doStateStore;
      ownsDoStateStore = false;
    } else {
      const resolvedDoStatePath = resolveDoStatePath(options, effectiveDatabaseUrl);
      if (resolvedDoStatePath !== undefined) {
        doStateStore = createSqliteDoStateStore(resolvedDoStatePath);
        ownsDoStateStore = true;
      }
    }

    // 4. Host lifecycle flags, per-host waitUntil tracker & scheduler cancellation scope.
    let disposed = false;
    let shuttingDown = false;
    let resetting = false;
    let activeReset: Promise<void> | null = null;
    let disposePromise: Promise<void> | null = null;

    const hostId = Symbol("ember-node-host");
    let currentSchedulerScope = createSchedulerScope(hostId);

    const isShuttingDown = (): boolean => disposed || shuttingDown || resetting;
    const hostWaitUntilTracker = new WaitUntilTracker({ isShuttingDown });

    const trackWaitUntil = (promise: Promise<unknown>): void => {
      if (disposed || shuttingDown) {
        suppressPromiseRejection(promise);
        return;
      }
      hostWaitUntilTracker.track(promise);
    };

    const runInHostContext = <T>(fn: () => T): T => {
      const als = getHostWaitUntilState().als;
      const existing = getActiveSchedulerScope();
      if (existing !== undefined && existing.hostId === hostId && existing.cancelled) {
        // Keep the superseded generation scope so unwinding background tasks cannot
        // re-arm scheduler.wait timers into the new generation after reset()/dispose().
        return als.run(trackWaitUntil, fn);
      }
      return als.run(trackWaitUntil, () => runWithSchedulerScope(currentSchedulerScope, fn));
    };

    // 5. Wire all 7 Durable Object namespaces.
    const createMemorySqlStorage = () => createSyncSqlStorage();
    const createSearchSqlStorage =
      searchBridgePath !== undefined
        ? () => createSyncSqlStorage({ filename: searchBridgePath, wal: true })
        : createMemorySqlStorage;

    let env!: NodeHostEnv;
    const getEnv = (): NodeHostEnv => env;

    const chatRoomNs = new NodeDurableObjectNamespace({
      name: "CHAT_ROOM",
      ctor: workerModule.ChatRoom,
      getEnv,
      createSqlStorage: createMemorySqlStorage,
      onWaitUntil: trackWaitUntil,
      isShuttingDown,
    });
    const workspaceNs = new NodeDurableObjectNamespace({
      name: "WORKSPACE",
      ctor: workerModule.Workspace,
      getEnv,
      createSqlStorage: createMemorySqlStorage,
      onWaitUntil: trackWaitUntil,
      isShuttingDown,
    });
    const searchIndexNs = new NodeDurableObjectNamespace({
      name: "SEARCH_INDEX",
      ctor: workerModule.SearchIndex,
      getEnv,
      createSqlStorage: createSearchSqlStorage,
      onWaitUntil: trackWaitUntil,
      isShuttingDown,
    });
    const passwordHasherNs = new NodeDurableObjectNamespace({
      name: "PASSWORD_HASHER",
      ctor: workerModule.PasswordHasher,
      getEnv,
      createSqlStorage: createMemorySqlStorage,
      onWaitUntil: trackWaitUntil,
      isShuttingDown,
    });
    const unfurlerNs = new NodeDurableObjectNamespace({
      name: "UNFURLER",
      ctor: workerModule.Unfurler,
      getEnv,
      createSqlStorage: createMemorySqlStorage,
      onWaitUntil: trackWaitUntil,
      isShuttingDown,
    });
    const appConnectorNs = new NodeDurableObjectNamespace({
      name: "APP_CONNECTOR",
      ctor: workerModule.AppConnector,
      getEnv,
      createSqlStorage: createMemorySqlStorage,
      onWaitUntil: trackWaitUntil,
      isShuttingDown,
    });
    const outsideAiNs = new NodeDurableObjectNamespace({
      name: "OUTSIDE_AI",
      ctor: workerModule.OutsideAi,
      getEnv,
      createSqlStorage: createMemorySqlStorage,
      onWaitUntil: trackWaitUntil,
      isShuttingDown,
    });

    namespaces = [
      chatRoomNs,
      workspaceNs,
      searchIndexNs,
      passwordHasherNs,
      unfurlerNs,
      appConnectorNs,
      outsideAiNs,
    ];
    for (const ns of namespaces) {
      setNamespaceExecutionWrapper(ns, runInHostContext);
      if (doStateStore !== undefined) {
        setNamespaceStateStore(ns, doStateStore);
      }
    }

    // 6. Build Env with defaults -> options.vars -> explicit typed options precedence.
    const defaultFiles: FileStore =
      options.files ??
      (options.filesDir !== undefined
        ? createDiskFileStore(options.filesDir)
        : createMemoryFileStore());

    const defaultAssets =
      options.assets ??
      (options.assetsDir !== undefined
        ? createAssetFetcher({ dir: options.assetsDir })
        : createAssetFetcher());

    env = {
      ASSETS: defaultAssets,
      CHAT_ROOM: chatRoomNs,
      WORKSPACE: workspaceNs,
      PASSWORD_HASHER: passwordHasherNs,
      UNFURLER: unfurlerNs,
      SEARCH_INDEX: searchIndexNs,
      APP_CONNECTOR: appConnectorNs,
      OUTSIDE_AI: outsideAiNs,
      ...(activeD1 !== undefined ? { DB: activeD1 } : {}),
      DB_DRIVER: activeDbDriver,
      FILES: defaultFiles,
      STORAGE_BACKEND: "d1",
      SESSION_SECRET: randomBytes(32).toString("hex"),
      REQUIRE_SETUP_CREDENTIAL: true,
    };

    if (options.vars !== undefined) {
      for (const [key, value] of Object.entries(options.vars)) {
        if (
          key === "__proto__" ||
          key === "constructor" ||
          key === "prototype" ||
          key === "REQUIRE_SETUP_CREDENTIAL"
        ) {
          continue;
        }
        if (value === undefined) {
          delete env[key];
        } else {
          env[key] = value;
        }
      }
    }

    if (options.storageBackend !== undefined) {
      env.STORAGE_BACKEND = options.storageBackend;
    }
    if (options.dbDriver !== undefined) {
      env.DB_DRIVER = activeDbDriver;
    }
    if (options.d1 !== undefined) {
      env.DB = options.d1;
    }
    if (options.files !== undefined || options.filesDir !== undefined) {
      env.FILES = defaultFiles;
    }
    if (options.assets !== undefined || options.assetsDir !== undefined) {
      env.ASSETS = defaultAssets;
    }
    if (options.images !== undefined) {
      env.IMAGES = options.images;
    }
    if (options.email !== undefined) {
      env.EMAIL = options.email;
    }
    if (options.host !== undefined) {
      env.HOST = options.host;
    }
    if (options.directUploads !== undefined) {
      env.DIRECT_UPLOADS = options.directUploads;
    }

    // Capture non-null handles for closures.
    const activeOwnedDbHandle = ownedDbHandle;
    const activeNamespaces = namespaces;
    const activeOwnedTempDir = ownedTempDir;
    const activeOwnsDoStateStore = ownsDoStateStore;
    const releaseActiveWaitUntil = releaseWaitUntil;

    // 7. Fetch, exports, host controls, reset(), and dispose().
    async function hostFetch(
      input: Request | URL | string,
      init?: RequestInit,
    ): Promise<Response> {
      if (disposed) {
        throw new Error("NodeHost has been disposed.");
      }
      const request =
        isRequestInstance(input) && init === undefined ? input : new Request(input, init);
      return await runInHostContext(async () => await workerModule.default.fetch(request, env));
    }

    const exports: WorkerExports = {
      default: {
        fetch: (input, init) => hostFetch(input, init),
      },
    };

    function hostRunInDurableObject<TInstance extends object, TResult>(
      stub: NodeDurableObjectStub<TInstance>,
      callback: (instance: TInstance, state: NodeDurableObjectState) => TResult | Promise<TResult>,
    ): Promise<TResult>;
    function hostRunInDurableObject<TInstance = NodeDurableObjectInstance, TResult = unknown>(
      stub: NodeDurableObjectStub,
      callback: (instance: TInstance, state: NodeDurableObjectState) => TResult | Promise<TResult>,
    ): Promise<TResult>;
    function hostRunInDurableObject(
      stub: NodeDurableObjectStub,
      callback: (instance: never, state: NodeDurableObjectState) => unknown,
    ): Promise<unknown> {
      if (disposed) {
        return Promise.reject(new Error("NodeHost has been disposed."));
      }
      return runInHostContext(() =>
        runInDurableObject(
          stub,
          callback as (instance: unknown, state: NodeDurableObjectState) => unknown,
        ),
      );
    }

    function hostEvictDurableObject(
      stub: NodeDurableObjectStub,
      evictOptions?: DurableObjectEvictionOptions,
    ): Promise<void> {
      return evictDurableObject(stub, evictOptions);
    }

    function hostRunDurableObjectAlarm(stub: NodeDurableObjectStub): Promise<boolean> {
      if (disposed) {
        return Promise.reject(new Error("NodeHost has been disposed."));
      }
      return runInHostContext(() => runDurableObjectAlarm(stub));
    }

    function hostListDurableObjectIds<TInstance extends object = object>(
      namespace: NodeDurableObjectNamespaceContract<TInstance>,
    ): Promise<NodeDurableObjectId[]> {
      return listDurableObjectIds(namespace);
    }

    async function performReset(): Promise<void> {
      resetting = true;
      currentSchedulerScope.cancelAll();
      currentSchedulerScope = createSchedulerScope(hostId);
      hostWaitUntilTracker.setSuppressErrors(true);
      hostWaitUntilTracker.reset();

      try {
        // Close peer WebSockets cleanly without waking DOs BEFORE resetting records.
        const evicts = activeNamespaces.map((ns) => ns.evictAll({ webSockets: "close" }));
        const resets = activeNamespaces.map((ns) => ns.resetAll());
        await Promise.all([...evicts, ...resets]);

        if (disposed) {
          return;
        }

        if (activeOwnedDbHandle !== undefined) {
          await activeOwnedDbHandle.reset();
        } else {
          await activeDbDriver.reset?.();
        }

        if (disposed) {
          return;
        }

        if (env.FILES !== undefined) {
          await clearFileStore(env.FILES);
        }

        if (env.EMAIL !== undefined) {
          await clearEmailSender(env.EMAIL);
        }

        // Sweep any ghost DO records that an in-flight pre-reset background
        // Courier may have re-instantiated while `dbHandle.reset()` was running.
        const postEvicts = activeNamespaces.map((ns) => ns.evictAll({ webSockets: "close" }));
        const postResets = activeNamespaces.map((ns) => ns.resetAll());
        await Promise.all([...postEvicts, ...postResets]);
      } finally {
        resetting = false;
        if (!disposed) {
          hostWaitUntilTracker.setSuppressErrors(false);
        }
      }
    }

    async function reset(): Promise<void> {
      if (disposed) {
        throw new Error("Cannot reset a disposed NodeHost.");
      }
      if (activeOwnedDbHandle === undefined && typeof activeDbDriver.reset !== "function") {
        throw new Error(
          "Cannot reset NodeHost: caller-owned dbDriver does not implement reset().",
        );
      }
      while (activeReset !== null) {
        await activeReset.catch(() => {});
        if (disposed) {
          throw new Error("Cannot reset a disposed NodeHost.");
        }
      }
      const task = performReset();
      activeReset = task;
      try {
        await task;
      } finally {
        if (activeReset === task) {
          activeReset = null;
        }
      }
    }

    function dispose(): Promise<void> {
      if (disposePromise !== null) {
        return disposePromise;
      }

      disposed = true;
      shuttingDown = true;
      currentSchedulerScope.cancelAll();
      hostWaitUntilTracker.setSuppressErrors(true);
      hostWaitUntilTracker.reset();

      disposePromise = (async () => {
        const errors: unknown[] = [];

        try {
          // Step A: Close DO WebSockets and dispose all 7 DO namespaces FIRST so
          // SEARCH_INDEX's sync node:sqlite handle closes before LibsqlDb detaches WAL.
          const evicts = activeNamespaces.map((ns) => ns.evictAll({ webSockets: "close" }));
          const disposes = activeNamespaces.map((ns) => ns.disposeAll());
          for (const result of await Promise.allSettled([...evicts, ...disposes])) {
            if (result.status === "rejected") {
              errors.push(result.reason);
            }
          }

          // Step B: Wait for any in-flight reset() to unwind.
          if (activeReset !== null) {
            await activeReset.catch(() => {});
          }

          // Step C: Close owned LibSQL DB handles & owned DO state store SECOND
          // (never closing caller-owned `dbDriver` or `doStateStore`).
          if (activeOwnedDbHandle !== undefined) {
            try {
              await activeOwnedDbHandle.close();
            } catch (error) {
              errors.push(error);
            }
          }
          if (activeOwnsDoStateStore && doStateStore !== undefined) {
            try {
              await doStateStore.close();
            } catch (error) {
              errors.push(error);
            }
          }

          // Step D: Delete owned temp dir THIRD (never caller-supplied directories).
          if (activeOwnedTempDir !== undefined) {
            try {
              await removeTempDirWithRetry(activeOwnedTempDir);
            } catch (error) {
              errors.push(error);
            }
          }
        } finally {
          // Step E: Release per-host waitUntil dispatcher and active globals refcount.
          // Process-wide Workers globals (notably `scheduler`) remain installed
          // after a live host disposes so unwinding background Worker Couriers
          // (apps/worker/src/courier.ts) never fail with ReferenceError.
          globalsHandle.releaseOnDispose();
          releaseActiveWaitUntil();
        }

        if (errors.length === 1) {
          throw errors[0];
        }
        if (errors.length > 1) {
          throw new AggregateError(errors, "Errors occurred while disposing NodeHost.");
        }
      })();

      return disposePromise;
    }

    async function hostDrainWaitUntil(drainOptions?: { timeoutMs?: number }): Promise<void> {
      const timeoutMs = drainOptions?.timeoutMs;
      const deadline =
        timeoutMs !== undefined && Number.isFinite(timeoutMs)
          ? Date.now() + Math.max(0, timeoutMs)
          : undefined;
      const fallbackTracker = getHostWaitUntilState().fallbackTracker;

      const remaining = (): { timeoutMs?: number } | undefined => {
        if (deadline === undefined) {
          return undefined;
        }
        return { timeoutMs: Math.max(0, deadline - Date.now()) };
      };

      // Loop briefly because a settling DO or Worker waitUntil task can schedule follow-up work.
      while (!disposed) {
        const opts = remaining();
        if (opts !== undefined && opts.timeoutMs === 0) {
          return;
        }
        const pendingBefore =
          hostWaitUntilTracker.pendingCount + fallbackTracker.pendingCount;
        await Promise.all([
          hostWaitUntilTracker.drain(opts),
          fallbackTracker.drain(opts),
          ...activeNamespaces.map((ns) => ns.drainWaitUntil(opts)),
        ]);
        const pendingAfter =
          hostWaitUntilTracker.pendingCount + fallbackTracker.pendingCount;
        if (pendingAfter === 0) {
          return;
        }
        if (deadline !== undefined && Date.now() >= deadline) {
          return;
        }
        if (pendingBefore === pendingAfter && deadline === undefined) {
          return;
        }
      }
    }

    // Hydrate persisted DO KV/alarms and arm timers for pending alarms before returning.
    if (doStateStore !== undefined) {
      for (const ns of activeNamespaces) {
        restoreNamespacePersistedState(ns);
      }
    }

    globalsHandle.commit();

    return {
      env,
      exports,
      fetch: hostFetch,
      reset,
      drainWaitUntil: hostDrainWaitUntil,
      dispose,
      runInDurableObject: hostRunInDurableObject,
      evictDurableObject: hostEvictDurableObject,
      runDurableObjectAlarm: hostRunDurableObjectAlarm,
      listDurableObjectIds: hostListDurableObjectIds,
    };
  } catch (error) {
    // Full constructor error rollback: never leak DO timers, DB handles, temp dirs, or globals.
    if (namespaces.length > 0) {
      const evicts = namespaces.map((ns) => ns.evictAll({ webSockets: "close" }));
      const disposes = namespaces.map((ns) => ns.disposeAll());
      await Promise.allSettled([...evicts, ...disposes]);
    }
    if (ownsDoStateStore && doStateStore !== undefined) {
      try {
        await doStateStore.close();
      } catch {
        // Ignore secondary close error on rollback.
      }
    }
    if (ownedDbHandle !== undefined) {
      await ownedDbHandle.close().catch(() => {});
    }
    if (ownedTempDir !== undefined) {
      await removeTempDirWithRetry(ownedTempDir).catch(() => {});
    }
    releaseWaitUntil?.();
    globalsHandle.rollback();
    throw error;
  }
}
