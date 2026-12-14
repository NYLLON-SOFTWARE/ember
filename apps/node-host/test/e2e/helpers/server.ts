import { mkdir } from "node:fs/promises";
import { createStaticAssetsFixture, E2E_SETUP_TOKEN } from "./ember-fixtures.ts";
import { createHttpClient, type HttpClient } from "./http-client.ts";
import {
  loadBindingsApi,
  loadHostApi,
  type AssetFetcher,
  type DirectUploadPlanner,
  type EmailSender,
  type FileStore,
  type HostInfo,
  type ImageTransformer,
  type NodeHost,
  type NodeHostOptions,
  type NodeServer,
  type StorageBackend,
  type TrustProxySetting,
} from "./node-host-api.ts";
import { createTempTracker, type TempDirHandle } from "./temp.ts";
import {
  createWsTracker,
  type WsConnectOptions,
  type WsRejectedUpgrade,
  type WsTestClient,
  type WsTracker,
} from "./ws-client.ts";

export interface E2eServerOptions {
  /** When true, uses `file:` SQLite DBs inside `tempDir` so `restart()` preserves state. Default: false (`:memory:`). */
  persistent?: boolean;
  tempDir?: TempDirHandle;
  /** Default: `"disk"` when `persistent: true`, `"memory"` otherwise. */
  fileStore?: "disk" | "memory" | FileStore;
  assets?: AssetFetcher;
  assetsDir?: string;
  /** When true and `assetsDir` omitted, generates an `apps/web/dist`-shaped static fixture dir inside `tempDir`. */
  withStaticAssets?: boolean;
  /** Custom `ImageTransformer` or `false` to omit. Defaults to `createTestImageTransformer()`. */
  images?: ImageTransformer | false;
  email?: EmailSender;
  directUploads?: DirectUploadPlanner;
  hostInfo?: HostInfo;
  storageBackend?: StorageBackend;
  syncSearchSqlBridge?: boolean;
  /** Extra env vars merged over safe E2E defaults (pass `undefined` value to unset a default var). */
  env?: Record<string, unknown>;
  /** Bind hostname. Defaults to `"127.0.0.1"`. */
  host?: string;
  /** Bind port. Defaults to `0` (ephemeral OS-assigned port). */
  port?: number;
  /** Optional public origin passed to `createNodeServer`. */
  publicOrigin?: string;
  /** Optional trusted proxy setting passed to `createNodeServer`. */
  trustProxy?: TrustProxySetting;
}

export interface E2eHostHandle {
  readonly host: NodeHost;
  readonly tempDir: TempDirHandle;
  readonly dbUrl: string;
  readonly searchDbUrl: string;
  readonly filesDir: string | undefined;
  readonly assetsDir: string | undefined;
  readonly setupToken: string;
  createClient(origin?: string): HttpClient;
  restart(envOverrides?: Record<string, unknown>): Promise<void>;
  dispose(): Promise<void>;
}

export interface E2eServerHandle {
  readonly url: string;
  readonly port: number;
  readonly host: NodeHost;
  readonly server: NodeServer;
  readonly tempDir: TempDirHandle;
  readonly dbUrl: string;
  readonly searchDbUrl: string;
  readonly filesDir: string | undefined;
  readonly assetsDir: string | undefined;
  readonly setupToken: string;

  /** Cookie-jar client dynamically bound to `() => this.url` (survives `restart()`). */
  createClient(): HttpClient;
  connectWs(path: string, options?: WsConnectOptions): Promise<WsTestClient>;
  expectRejectedWs(path: string, options?: WsConnectOptions): Promise<WsRejectedUpgrade>;

  /**
   * Closes all client WSs + running NodeServer + NodeHost, then boots a fresh NodeHost + NodeServer
   * on the exact same `dbUrl`, `searchDbUrl`, `filesDir`, and `assetsDir`.
   * Requires `persistent: true`.
   */
  restart(envOverrides?: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

export interface ServerTracker {
  startServer(options?: E2eServerOptions): Promise<E2eServerHandle>;
  startHost(options?: Omit<E2eServerOptions, "host" | "port">): Promise<E2eHostHandle>;
  /** Ordered teardown: (1) all client WSs -> (2) all servers & hosts -> (3) all owned temp dirs. */
  cleanupAll(): Promise<void>;
}

interface ResolvedHostConfig {
  tempDir: TempDirHandle;
  persistent: boolean;
  dbUrl: string;
  searchDbUrl: string;
  filesDir: string | undefined;
  assetsDir: string | undefined;
  setupToken: string;
  buildHostOptions(envOverrides?: Record<string, unknown>): Promise<NodeHostOptions>;
}

async function resolveHostConfig(
  options: Omit<E2eServerOptions, "host" | "port"> | undefined,
  allocateTempDir: (label: string) => Promise<TempDirHandle>,
): Promise<ResolvedHostConfig> {
  const persistent = options?.persistent === true;
  const tempDir = options?.tempDir ?? (await allocateTempDir(persistent ? "persist" : "ephemeral"));

  const dbUrl = persistent ? tempDir.sqliteUrl("main.db") : ":memory:";
  const searchDbUrl = persistent ? tempDir.sqliteUrl("search.db") : ":memory:";

  const fileStoreMode = options?.fileStore ?? (persistent ? "disk" : "memory");
  let filesDir: string | undefined;
  if (fileStoreMode === "disk") {
    filesDir = tempDir.path("files");
    await mkdir(filesDir, { recursive: true });
  }

  let assetsDir = options?.assetsDir;
  if (!assetsDir && options?.withStaticAssets) {
    const fixture = await createStaticAssetsFixture(tempDir);
    assetsDir = fixture.dir;
  }

  const baseEnv = options?.env ?? {};
  const setupToken =
    typeof baseEnv["EMBER_SETUP_TOKEN"] === "string"
      ? baseEnv["EMBER_SETUP_TOKEN"]
      : E2E_SETUP_TOKEN;

  async function buildHostOptions(envOverrides?: Record<string, unknown>): Promise<NodeHostOptions> {
    const bindings = await loadBindingsApi();

    const mergedVars: Record<string, unknown> = {
      SESSION_SECRET: "e2e-test-session-secret",
      EMBER_GUEST_SIGN_IN: "true",
      EMBER_SETUP_TOKEN: E2E_SETUP_TOKEN,
      EMBER_MODELS_URL: "",
      DISABLE_SSL: "1",
    };

    const applyVars = (extra: Record<string, unknown> | undefined) => {
      if (!extra) {
        return;
      }
      for (const [k, v] of Object.entries(extra)) {
        if (k === "HOST" || k === "DIRECT_UPLOADS") {
          continue;
        }
        if (v === undefined) {
          delete mergedVars[k];
        } else {
          mergedVars[k] = v;
        }
      }
    };
    applyVars(options?.env);
    applyVars(envOverrides);

    const resolvedHostInfo: HostInfo | undefined =
      envOverrides && "HOST" in envOverrides
        ? (envOverrides["HOST"] as HostInfo | undefined)
        : (options?.hostInfo ?? (options?.env?.["HOST"] as HostInfo | undefined));
    const resolvedDirectUploads: DirectUploadPlanner | undefined =
      envOverrides && "DIRECT_UPLOADS" in envOverrides
        ? (envOverrides["DIRECT_UPLOADS"] as DirectUploadPlanner | undefined)
        : (options?.directUploads ??
          (options?.env?.["DIRECT_UPLOADS"] as DirectUploadPlanner | undefined));

    const hostOptions: NodeHostOptions = {
      databaseUrl: dbUrl,
      searchDatabaseUrl: searchDbUrl,
      autoMigrate: true,
      vars: mergedVars,
      storageBackend: options?.storageBackend ?? "d1",
    };

    if (options?.syncSearchSqlBridge !== undefined) {
      hostOptions.syncSearchSqlBridge = options.syncSearchSqlBridge;
    }

    if (typeof fileStoreMode === "object") {
      hostOptions.files = fileStoreMode;
    } else if (fileStoreMode === "disk" && filesDir) {
      hostOptions.filesDir = filesDir;
    } else {
      hostOptions.files = bindings.createMemoryFileStore();
    }

    if (options?.assets) {
      hostOptions.assets = options.assets;
    } else if (assetsDir) {
      hostOptions.assetsDir = assetsDir;
    }

    if (options?.images !== false) {
      hostOptions.images = options?.images ?? bindings.createTestImageTransformer();
    }

    if (options?.email) {
      hostOptions.email = options.email;
    }

    if (resolvedHostInfo !== undefined) {
      hostOptions.host = resolvedHostInfo;
    }

    if (resolvedDirectUploads !== undefined) {
      hostOptions.directUploads = resolvedDirectUploads;
    }

    return hostOptions;
  }

  return {
    tempDir,
    persistent,
    dbUrl,
    searchDbUrl,
    filesDir,
    assetsDir,
    setupToken,
    buildHostOptions,
  };
}

export function createServerTracker(): ServerTracker {
  const tempTracker = createTempTracker();
  const wsTrackers = new Set<WsTracker>();
  const servers = new Set<E2eServerHandle>();
  const hosts = new Set<E2eHostHandle>();

  async function allocateTempDir(label: string): Promise<TempDirHandle> {
    return tempTracker.createDir(label);
  }

  async function startHost(
    options?: Omit<E2eServerOptions, "host" | "port">,
  ): Promise<E2eHostHandle> {
    const hostApi = await loadHostApi();
    const cfg = await resolveHostConfig(options, allocateTempDir);
    let currentHost = await hostApi.createNodeHost(await cfg.buildHostOptions());
    let disposed = false;

    const handle: E2eHostHandle = {
      get host(): NodeHost {
        return currentHost;
      },
      tempDir: cfg.tempDir,
      dbUrl: cfg.dbUrl,
      searchDbUrl: cfg.searchDbUrl,
      filesDir: cfg.filesDir,
      assetsDir: cfg.assetsDir,
      setupToken: cfg.setupToken,

      createClient(origin = "http://127.0.0.1"): HttpClient {
        return createHttpClient(origin, {
          fetchImpl: (input, init) => currentHost.fetch(input, init),
        });
      },

      async restart(envOverrides?: Record<string, unknown>): Promise<void> {
        if (disposed) {
          throw new Error("Cannot restart a disposed E2eHostHandle.");
        }
        if (!cfg.persistent) {
          throw new Error("E2eHostHandle.restart() requires persistent: true");
        }
        disposed = true;
        await currentHost.dispose();
        currentHost = await hostApi.createNodeHost(await cfg.buildHostOptions(envOverrides));
        disposed = false;
      },

      async dispose(): Promise<void> {
        if (disposed) {
          return;
        }
        disposed = true;
        hosts.delete(handle);
        await currentHost.dispose();
      },
    };

    hosts.add(handle);
    return handle;
  }

  async function startServer(options?: E2eServerOptions): Promise<E2eServerHandle> {
    const hostApi = await loadHostApi();
    const cfg = await resolveHostConfig(options, allocateTempDir);
    const hostname = options?.host ?? "127.0.0.1";
    const port = options?.port ?? 0;
    const publicOrigin = options?.publicOrigin;
    const trustProxy = options?.trustProxy;

    const serverWsTracker = createWsTracker();
    let currentHost = await hostApi.createNodeHost(await cfg.buildHostOptions());
    let currentServer: NodeServer;
    try {
      currentServer = await hostApi.createNodeServer({
        host: currentHost,
        hostname,
        port,
        ...(cfg.assetsDir ? { assetsDir: cfg.assetsDir } : {}),
        ...(publicOrigin !== undefined ? { publicOrigin } : {}),
        ...(trustProxy !== undefined ? { trustProxy } : {}),
        handleSignals: false,
      });
    } catch (err) {
      await currentHost.dispose().catch(() => {});
      throw err;
    }
    let closed = false;

    const handle: E2eServerHandle = {
      get url(): string {
        return currentServer.url;
      },
      get port(): number {
        return currentServer.port;
      },
      get host(): NodeHost {
        return currentHost;
      },
      get server(): NodeServer {
        return currentServer;
      },
      tempDir: cfg.tempDir,
      dbUrl: cfg.dbUrl,
      searchDbUrl: cfg.searchDbUrl,
      filesDir: cfg.filesDir,
      assetsDir: cfg.assetsDir,
      setupToken: cfg.setupToken,

      createClient(): HttpClient {
        return createHttpClient(() => currentServer.url);
      },

      connectWs(path: string, wsOpts?: WsConnectOptions): Promise<WsTestClient> {
        return serverWsTracker.connect(currentServer.url, path, wsOpts);
      },

      expectRejectedWs(path: string, wsOpts?: WsConnectOptions): Promise<WsRejectedUpgrade> {
        return serverWsTracker.expectRejectedUpgrade(currentServer.url, path, wsOpts);
      },

      async restart(envOverrides?: Record<string, unknown>): Promise<void> {
        if (closed) {
          throw new Error("Cannot restart a closed E2eServerHandle.");
        }
        if (!cfg.persistent) {
          throw new Error("E2eServerHandle.restart() requires persistent: true");
        }
        await serverWsTracker.closeAll();
        closed = true;
        try {
          await currentServer.close();
        } finally {
          await currentHost.dispose();
        }

        const nextHost = await hostApi.createNodeHost(await cfg.buildHostOptions(envOverrides));
        let nextServer: NodeServer;
        try {
          nextServer = await hostApi.createNodeServer({
            host: nextHost,
            hostname,
            port,
            ...(cfg.assetsDir ? { assetsDir: cfg.assetsDir } : {}),
            ...(publicOrigin !== undefined ? { publicOrigin } : {}),
            ...(trustProxy !== undefined ? { trustProxy } : {}),
            handleSignals: false,
          });
        } catch (err) {
          await nextHost.dispose().catch(() => {});
          throw err;
        }
        currentHost = nextHost;
        currentServer = nextServer;
        closed = false;
      },

      async close(): Promise<void> {
        if (closed) {
          return;
        }
        closed = true;
        servers.delete(handle);
        try {
          await currentServer.close();
        } finally {
          await currentHost.dispose();
        }
      },
    };

    wsTrackers.add(serverWsTracker);
    servers.add(handle);
    return handle;
  }

  async function cleanupAll(): Promise<void> {
    const errors: unknown[] = [];

    // 1. Close/terminate all client WebSockets first so servers never hang on open sockets.
    const wsResults = await Promise.allSettled(
      Array.from(wsTrackers).map((tracker) => tracker.closeAll()),
    );
    wsTrackers.clear();
    for (const r of wsResults) {
      if (r.status === "rejected") {
        errors.push(r.reason);
      }
    }

    // 2. Close all servers and dispose all hosts (closing @libsql/client & node:sqlite handles).
    const serverResults = await Promise.allSettled(
      Array.from(servers).map((server) => server.close()),
    );
    const hostResults = await Promise.allSettled(Array.from(hosts).map((host) => host.dispose()));
    for (const r of [...serverResults, ...hostResults]) {
      if (r.status === "rejected") {
        errors.push(r.reason);
      }
    }

    // 3. Remove all owned temp directories AFTER DB handles are closed.
    try {
      await tempTracker.cleanupAll();
    } catch (err) {
      errors.push(err);
    }

    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        `Errors occurred during E2E ServerTracker cleanup (${errors.length}).`,
      );
    }
  }

  return {
    startServer,
    startHost,
    cleanupAll,
  };
}
