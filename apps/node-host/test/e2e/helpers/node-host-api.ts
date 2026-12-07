// Centralized opaque-box public API loader for apps/node-host/src/*.
// - Static `import type` ONLY from M1's frozen `../../../src/types.ts`.
// - Runtime imports use string-typed dynamic specifiers so `tsc --noEmit -p test/e2e/tsconfig.e2e.json`
//   stays 0-error during parallel M2-M6 development while strictly typechecking every call site.
// - NEVER imports private/internal symbols or hooks (e.g., attachWebSocketController, attachWebSocketBridge).

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import type {
  AssetFetcher,
  AssetFetcherOptions,
  D1Database,
  D1ExecResult,
  D1Meta,
  D1Migration,
  D1PreparedStatement,
  D1Result,
  DbScope,
  DirectUpload,
  DirectUploadPartReceipt,
  DirectUploadPlan,
  DirectUploadPlanner,
  DirectUploadTarget,
  DiskFileStore,
  DurableObjectClass,
  DurableObjectEvictionOptions,
  DurableObjectListOptions,
  DurableObjectStorageOptions,
  EmailMessage,
  EmailSender,
  FileGetOptions,
  FileMultipartPart,
  FileMultipartUpload,
  FilePutOptions,
  FileStore,
  FixedLengthStreamQueuingStrategy,
  HostInfo,
  ImageOutput,
  ImageTransform,
  ImageTransformer,
  LibsqlDbDriverHandle,
  LibsqlDbDriverOptions,
  MemoryFileStore,
  NodeCloseEventInit,
  NodeDb,
  NodeDbDriver,
  NodeDurableObjectId,
  NodeDurableObjectInstance,
  NodeDurableObjectNamespace,
  NodeDurableObjectNamespaceOptions,
  NodeDurableObjectRpcStub,
  NodeDurableObjectState,
  NodeDurableObjectStorage,
  NodeDurableObjectStub,
  NodeHost,
  NodeHostEnv,
  NodeHostOptions,
  NodeResponseInit,
  NodeResponseLike,
  NodeScheduler,
  NodeServer,
  NodeServerOptions,
  NodeSqlStorage,
  NodeSyncSqlStorage,
  NodeWebSocketLike,
  RecordingEmailSender,
  SchedulerWaitOptions,
  SqlMigration,
  SqlStatement,
  SqlStorageCursor,
  SqlStorageValue,
  SqlValue,
  StorageBackend,
  StoredObject,
  StoredObjectBody,
  SyncSqlStorageOptions,
  TrustProxySetting,
  WebSocketPairLike,
  WebSocketReadyState,
  WebSocketRequestResponsePairLike,
  WorkerExports,
  WorkerHandler,
  WorkerModule,
} from "../../../src/types.ts";

export type {
  AssetFetcher,
  AssetFetcherOptions,
  D1Database,
  D1ExecResult,
  D1Meta,
  D1Migration,
  D1PreparedStatement,
  D1Result,
  DbScope,
  DirectUpload,
  DirectUploadPartReceipt,
  DirectUploadPlan,
  DirectUploadPlanner,
  DirectUploadTarget,
  DiskFileStore,
  DurableObjectClass,
  DurableObjectEvictionOptions,
  DurableObjectListOptions,
  DurableObjectStorageOptions,
  EmailMessage,
  EmailSender,
  FileGetOptions,
  FileMultipartPart,
  FileMultipartUpload,
  FilePutOptions,
  FileStore,
  FixedLengthStreamQueuingStrategy,
  HostInfo,
  ImageOutput,
  ImageTransform,
  ImageTransformer,
  LibsqlDbDriverHandle,
  LibsqlDbDriverOptions,
  MemoryFileStore,
  NodeCloseEventInit,
  NodeDb,
  NodeDbDriver,
  NodeDurableObjectId,
  NodeDurableObjectInstance,
  NodeDurableObjectNamespace,
  NodeDurableObjectNamespaceOptions,
  NodeDurableObjectRpcStub,
  NodeDurableObjectState,
  NodeDurableObjectStorage,
  NodeDurableObjectStub,
  NodeHost,
  NodeHostEnv,
  NodeHostOptions,
  NodeResponseInit,
  NodeResponseLike,
  NodeScheduler,
  NodeServer,
  NodeServerOptions,
  NodeSqlStorage,
  NodeSyncSqlStorage,
  NodeWebSocketLike,
  RecordingEmailSender,
  SchedulerWaitOptions,
  SqlMigration,
  SqlStatement,
  SqlStorageCursor,
  SqlStorageValue,
  SqlValue,
  StorageBackend,
  StoredObject,
  StoredObjectBody,
  SyncSqlStorageOptions,
  TrustProxySetting,
  WebSocketPairLike,
  WebSocketReadyState,
  WebSocketRequestResponsePairLike,
  WorkerExports,
  WorkerHandler,
  WorkerModule,
};

type ModuleRecord = Record<string, unknown>;

function isModuleNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ERR_MODULE_NOT_FOUND" || code === "ENOENT" || code === "MODULE_NOT_FOUND") {
    return true;
  }
  const msg = error.message;
  return (
    msg.includes("Cannot find module") ||
    msg.includes("Failed to load url") ||
    msg.includes("Does the file exist?") ||
    msg.includes("Failed to resolve import")
  );
}

async function importRuntimeModule(specifier: string): Promise<ModuleRecord> {
  return (await import(specifier)) as ModuleRecord;
}

async function tryImportRuntimeModule(specifier: string): Promise<ModuleRecord | null> {
  try {
    return await importRuntimeModule(specifier);
  } catch (error) {
    if (isModuleNotFoundError(error)) {
      return null;
    }
    throw error;
  }
}

function requireExport<T>(
  modules: readonly (ModuleRecord | null)[],
  name: string,
  expectedMilestone: string,
  aliases: readonly string[] = [],
): T {
  const candidates = [name, ...aliases];
  for (const mod of modules) {
    if (!mod) {
      continue;
    }
    for (const key of candidates) {
      if (mod[key] !== undefined) {
        return mod[key] as T;
      }
    }
  }
  throw new Error(
    `Missing public export "${name}" from @ember/node-host (expected after ${expectedMilestone}).`,
  );
}

function findExport<T>(
  modules: readonly (ModuleRecord | null)[],
  names: readonly string[],
): T | undefined {
  for (const mod of modules) {
    if (!mod) {
      continue;
    }
    for (const key of names) {
      if (mod[key] !== undefined) {
        return mod[key] as T;
      }
    }
  }
  return undefined;
}

function requireOwnExport<T>(
  mod: ModuleRecord,
  name: string,
  expectedMilestone: string,
): T {
  if (Object.prototype.hasOwnProperty.call(mod, name)) {
    return mod[name] as T;
  }
  throw new Error(
    `Missing public export "${name}" from @ember/node-host (expected after ${expectedMilestone}).`,
  );
}

function requireFunctionExport<T>(
  mod: ModuleRecord,
  name: string,
  expectedMilestone: string,
): T {
  const value = mod[name];
  if (typeof value === "function") {
    return value as T;
  }
  throw new Error(
    `Missing function export "${name}" from @ember/node-host (expected after ${expectedMilestone}).`,
  );
}

/**
 * Splits a `.sql` migration file on top-level `;` terminators outside `--` line comments,
 * `/* *\/` block comments, and single/double-quoted literals when a migration module does not
 * export a directory-reading helper.
 */
function splitSqlMigrationStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        current += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }

    if (!inSingle && !inDouble) {
      if (ch === "-" && next === "-") {
        inLineComment = true;
        i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i += 1;
        continue;
      }
    }

    if (ch === "'" && !inDouble) {
      current += ch;
      if (inSingle && next === "'") {
        current += next;
        i += 1;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }

    if (ch === '"' && !inSingle) {
      current += ch;
      if (inDouble && next === '"') {
        current += next;
        i += 1;
      } else {
        inDouble = !inDouble;
      }
      continue;
    }

    if (ch === ";" && !inSingle && !inDouble) {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        statements.push(trimmed);
      }
      current = "";
      continue;
    }

    current += ch;
  }

  const tail = current.trim();
  if (tail.length > 0) {
    statements.push(tail);
  }
  return statements;
}

async function readD1MigrationsFallback(dir: string): Promise<D1Migration[]> {
  const entries = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
  return Promise.all(
    entries.map(async (name) => {
      const sql = await readFile(path.join(dir, name), "utf8");
      return { name, queries: splitSqlMigrationStatements(sql) };
    }),
  );
}

// ---------------------------------------------------------------------------
// Typed Public API Interfaces
// ---------------------------------------------------------------------------

export interface GlobalsApi {
  installGlobals(): void;
  uninstallGlobals(): void;
  isGlobalsInstalled?(): boolean;
}

export interface NodeWebSocketConstructor {
  new (): NodeWebSocketLike;
  readonly CONNECTING: 0;
  readonly OPEN: 1;
  readonly CLOSING: 2;
  readonly CLOSED: 3;
}

export interface WebSocketsApi {
  WebSocketPair: new () => WebSocketPairLike;
  NodeWebSocket: NodeWebSocketConstructor;
  NodeCloseEvent: new (type: string, init?: NodeCloseEventInit) => CloseEvent;
}

export interface DbApi {
  createLibsqlDbDriver(options: LibsqlDbDriverOptions): Promise<LibsqlDbDriverHandle>;
  createSyncSqlStorage(options?: SyncSqlStorageOptions): NodeSyncSqlStorage;
  applyD1Migrations(db: D1Database, migrations: D1Migration[]): Promise<void>;
  readMigrationsFromDir(dir: string): Promise<D1Migration[]>;
}

export interface DurableObjectBaseInstance<TEnv = unknown> {
  ctx: NodeDurableObjectState;
  env: TEnv;
}

export type DurableObjectBaseConstructor = new <TEnv = unknown>(
  ctx: NodeDurableObjectState,
  env: TEnv,
) => DurableObjectBaseInstance<TEnv>;

export type NodeDurableObjectNamespaceConstructor = new <
  TEnv = unknown,
  TInstance extends object = NodeDurableObjectInstance,
>(
  options: NodeDurableObjectNamespaceOptions<TEnv, TInstance>,
) => NodeDurableObjectNamespace<TInstance>;

export interface DurableObjectApi {
  DurableObject: DurableObjectBaseConstructor;
  waitUntil(promise: Promise<unknown>): void;
  NodeDurableObjectNamespace: NodeDurableObjectNamespaceConstructor;
  runInDurableObject: NodeHost["runInDurableObject"];
  evictDurableObject(
    stub: NodeDurableObjectStub,
    options?: DurableObjectEvictionOptions,
  ): Promise<void>;
  runDurableObjectAlarm(stub: NodeDurableObjectStub): Promise<boolean>;
  listDurableObjectIds<TInstance extends object = object>(
    namespace: NodeDurableObjectNamespace<TInstance>,
  ): Promise<NodeDurableObjectId[]>;
}

export interface BindingsApi {
  createMemoryFileStore(): MemoryFileStore;
  createDiskFileStore(rootDir: string): DiskFileStore;
  createAssetFetcher(options?: AssetFetcherOptions): AssetFetcher;
  createTestImageTransformer(): ImageTransformer;
  createTestEmailSender(): RecordingEmailSender;
}

export interface HostApi {
  registerWorkerHooks(): void;
  loadWorkerModule(): Promise<WorkerModule>;
  createNodeHost(options?: NodeHostOptions): Promise<NodeHost>;
  createNodeServer(options?: NodeServerOptions): Promise<NodeServer>;
}

export interface VitestPluginLike {
  name?: string;
  resolveId?: (
    source: string,
    importer?: string,
  ) => string | { id: string } | null | undefined | Promise<string | { id: string } | null | undefined>;
  load?: (
    id: string,
  ) => string | { code: string } | null | undefined | Promise<string | { code: string } | null | undefined>;
}

export interface CloudflareWorkersShim {
  DurableObject: DurableObjectBaseConstructor;
  waitUntil(promise: Promise<unknown>): void;
  env: NodeHostEnv | undefined;
  exports: WorkerExports | undefined;
}

export interface CloudflareTestShim {
  env: NodeHostEnv | undefined;
  runInDurableObject: NodeHost["runInDurableObject"];
  evictDurableObject(
    stub: NodeDurableObjectStub,
    options?: DurableObjectEvictionOptions,
  ): Promise<void>;
  runDurableObjectAlarm(stub: NodeDurableObjectStub): Promise<boolean>;
  listDurableObjectIds<TInstance extends object = object>(
    namespace: NodeDurableObjectNamespace<TInstance>,
  ): Promise<NodeDurableObjectId[]>;
  applyD1Migrations(db: D1Database, migrations: D1Migration[]): Promise<void>;
  reset(): Promise<void>;
}

export interface VitestApi {
  nodeHostVitestPlugin(): VitestPluginLike;
  loadCloudflareWorkersShim(): Promise<CloudflareWorkersShim>;
  loadCloudflareTestShim(): Promise<CloudflareTestShim>;
}

// ---------------------------------------------------------------------------
// Loaders
// ---------------------------------------------------------------------------

const INDEX_SPECIFIER = "../../../src/index.ts";

export async function loadGlobalsApi(): Promise<GlobalsApi> {
  const indexMod = await tryImportRuntimeModule(INDEX_SPECIFIER);
  const globalsMod = await tryImportRuntimeModule("../../../src/globals.ts");
  const mods = [indexMod, globalsMod];

  return {
    installGlobals: requireExport(mods, "installGlobals", "M1"),
    uninstallGlobals: requireExport(mods, "uninstallGlobals", "M1"),
    isGlobalsInstalled: findExport(mods, ["isGlobalsInstalled"]),
  };
}

export async function loadWebSocketsApi(): Promise<WebSocketsApi> {
  const indexMod = await tryImportRuntimeModule(INDEX_SPECIFIER);
  const wsMod = await tryImportRuntimeModule("../../../src/websockets.ts");
  const mods = [indexMod, wsMod];

  return {
    WebSocketPair: requireExport(mods, "WebSocketPair", "M1"),
    NodeWebSocket: requireExport(mods, "NodeWebSocket", "M1"),
    NodeCloseEvent: requireExport(mods, "NodeCloseEvent", "M1"),
  };
}

export async function loadDbApi(): Promise<DbApi> {
  const indexMod = await tryImportRuntimeModule(INDEX_SPECIFIER);
  const dbDriverMod = await tryImportRuntimeModule("../../../src/db-driver.ts");
  const sqlStorageMod = await tryImportRuntimeModule("../../../src/sql-storage.ts");
  const migrationsMod = await tryImportRuntimeModule("../../../src/migrations.ts");
  const mods = [indexMod, dbDriverMod, sqlStorageMod, migrationsMod];

  const createLibsqlDbDriver = requireExport<DbApi["createLibsqlDbDriver"]>(
    mods,
    "createLibsqlDbDriver",
    "M2",
  );
  const createSyncSqlStorage = requireExport<DbApi["createSyncSqlStorage"]>(
    mods,
    "createSyncSqlStorage",
    "M2",
  );
  const applyD1Migrations = requireExport<DbApi["applyD1Migrations"]>(
    mods,
    "applyD1Migrations",
    "M2",
  );

  // Prefer M2's exact exported migration directory reader; once M2's migrations module exists,
  // fall back to splitting the real `.sql` files into `D1Migration[]` only if omitted.
  if (!indexMod && !migrationsMod) {
    throw new Error(
      'Missing migrations module "../../../src/migrations.ts" from @ember/node-host (expected after M2).',
    );
  }
  const exportedReader = findExport<DbApi["readMigrationsFromDir"]>(mods, [
    "readMigrationsFromDir",
  ]);

  return {
    createLibsqlDbDriver,
    createSyncSqlStorage,
    applyD1Migrations,
    readMigrationsFromDir: exportedReader ?? readD1MigrationsFallback,
  };
}

export async function loadDurableObjectApi(): Promise<DurableObjectApi> {
  const indexMod = await tryImportRuntimeModule(INDEX_SPECIFIER);
  const runtimeMod = await tryImportRuntimeModule("../../../src/runtime-shim.ts");
  const doMod = await tryImportRuntimeModule("../../../src/durable-object.ts");
  const mods = [indexMod, runtimeMod, doMod];

  return {
    DurableObject: requireExport(mods, "DurableObject", "M3"),
    waitUntil: requireExport(mods, "waitUntil", "M3"),
    NodeDurableObjectNamespace: requireExport(mods, "NodeDurableObjectNamespace", "M3"),
    runInDurableObject: requireExport(mods, "runInDurableObject", "M3"),
    evictDurableObject: requireExport(mods, "evictDurableObject", "M3"),
    runDurableObjectAlarm: requireExport(mods, "runDurableObjectAlarm", "M3"),
    listDurableObjectIds: requireExport(mods, "listDurableObjectIds", "M3"),
  };
}

export async function loadBindingsApi(): Promise<BindingsApi> {
  const indexMod = await tryImportRuntimeModule(INDEX_SPECIFIER);
  const fileStoreMod = await tryImportRuntimeModule("../../../src/file-store.ts");
  const assetFetcherMod = await tryImportRuntimeModule("../../../src/asset-fetcher.ts");
  const testBindingsMod = await tryImportRuntimeModule("../../../src/test-bindings.ts");
  const mods = [indexMod, fileStoreMod, assetFetcherMod, testBindingsMod];

  return {
    createMemoryFileStore: requireExport(mods, "createMemoryFileStore", "M4"),
    createDiskFileStore: requireExport(mods, "createDiskFileStore", "M4"),
    createAssetFetcher: requireExport(mods, "createAssetFetcher", "M4"),
    createTestImageTransformer: requireExport(mods, "createTestImageTransformer", "M4"),
    createTestEmailSender: requireExport(mods, "createTestEmailSender", "M4"),
  };
}

export async function loadHostApi(): Promise<HostApi> {
  const indexMod = await tryImportRuntimeModule(INDEX_SPECIFIER);
  if (!indexMod) {
    throw new Error(
      'Missing package barrel "../../../src/index.ts" from @ember/node-host (expected after M5).',
    );
  }
  const mods = [indexMod];

  return {
    registerWorkerHooks: requireExport(mods, "registerWorkerHooks", "M5"),
    loadWorkerModule: requireExport(mods, "loadWorkerModule", "M5"),
    createNodeHost: requireExport(mods, "createNodeHost", "M5"),
    createNodeServer: requireExport(mods, "createNodeServer", "M5"),
  };
}

export async function loadVitestApi(): Promise<VitestApi> {
  const pluginMod = await tryImportRuntimeModule("../../../src/vitest/plugin.ts");
  if (!pluginMod) {
    throw new Error(
      'Missing Vitest plugin "../../../src/vitest/plugin.ts" from @ember/node-host (expected after M6).',
    );
  }
  const nodeHostVitestPlugin = requireExport<VitestApi["nodeHostVitestPlugin"]>(
    [pluginMod],
    "nodeHostVitestPlugin",
    "M6",
  );

  return {
    nodeHostVitestPlugin,
    async loadCloudflareWorkersShim(): Promise<CloudflareWorkersShim> {
      const mod = await tryImportRuntimeModule("../../../src/vitest/cloudflare-workers.ts");
      if (!mod) {
        throw new Error(
          'Missing Vitest shim "../../../src/vitest/cloudflare-workers.ts" (expected after M6).',
        );
      }
      return {
        DurableObject: requireFunctionExport(mod, "DurableObject", "M6"),
        waitUntil: requireFunctionExport(mod, "waitUntil", "M6"),
        env: requireOwnExport(mod, "env", "M6"),
        exports: requireOwnExport(mod, "exports", "M6"),
      };
    },
    async loadCloudflareTestShim(): Promise<CloudflareTestShim> {
      const mod = await tryImportRuntimeModule("../../../src/vitest/cloudflare-test.ts");
      if (!mod) {
        throw new Error(
          'Missing Vitest shim "../../../src/vitest/cloudflare-test.ts" (expected after M6).',
        );
      }
      return {
        env: requireOwnExport(mod, "env", "M6"),
        runInDurableObject: requireFunctionExport(mod, "runInDurableObject", "M6"),
        evictDurableObject: requireFunctionExport(mod, "evictDurableObject", "M6"),
        runDurableObjectAlarm: requireFunctionExport(mod, "runDurableObjectAlarm", "M6"),
        listDurableObjectIds: requireFunctionExport(mod, "listDurableObjectIds", "M6"),
        applyD1Migrations: requireFunctionExport(mod, "applyD1Migrations", "M6"),
        reset: requireFunctionExport(mod, "reset", "M6"),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Typed Global Accessor Helper (zero `declare global` / zero `@ts-expect-error`)
// ---------------------------------------------------------------------------

export interface WorkersGlobalsView {
  Response: new (
    body?: ConstructorParameters<typeof globalThis.Response>[0],
    init?: NodeResponseInit,
  ) => NodeResponseLike;
  Request: typeof globalThis.Request;
  CloseEvent: new (type: string, init?: NodeCloseEventInit) => CloseEvent;
  FixedLengthStream: new (
    expectedLength: number | bigint,
    strategy?: FixedLengthStreamQueuingStrategy | null,
  ) => TransformStream<Uint8Array, Uint8Array>;
  scheduler: NodeScheduler;
  WebSocketPair: new () => WebSocketPairLike;
  WebSocketRequestResponsePair: new (
    request: string,
    response: string,
  ) => WebSocketRequestResponsePairLike;
}

export function workersGlobals(): WorkersGlobalsView {
  return globalThis as unknown as WorkersGlobalsView;
}
