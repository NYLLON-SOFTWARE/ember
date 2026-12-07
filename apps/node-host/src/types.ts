// Pure structural TypeScript contracts shared across apps/node-host modules.
// Keep this file free of runtime dependencies, global augmentations, and
// @cloudflare/workers-types imports so it stays compatible with @types/node.

// ---------------------------------------------------------------------------
// WebSockets & Workers Globals
// ---------------------------------------------------------------------------

export type WebSocketReadyState = 0 | 1 | 2 | 3;

export interface NodeCloseEventInit {
  bubbles?: boolean;
  cancelable?: boolean;
  composed?: boolean;
  code?: number;
  reason?: string;
  wasClean?: boolean;
}

export interface WebSocketAcceptOptions {
  allowHalfOpen?: boolean;
}

export interface NodeWebSocketEventMap {
  close: CloseEvent;
  error: Event;
  message: MessageEvent;
  open: Event;
}

export interface NodeWebSocketLike extends EventTarget {
  readonly CONNECTING: 0;
  readonly OPEN: 1;
  readonly CLOSING: 2;
  readonly CLOSED: 3;
  readonly READY_STATE_CONNECTING: 0;
  readonly READY_STATE_OPEN: 1;
  readonly READY_STATE_CLOSING: 2;
  readonly READY_STATE_CLOSED: 3;
  readonly readyState: WebSocketReadyState;
  readonly url: string | null;
  readonly protocol: string;
  readonly extensions: string;
  readonly bufferedAmount: number;
  binaryType: "arraybuffer" | "blob";
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  accept(options?: WebSocketAcceptOptions): void;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
  addEventListener<K extends keyof NodeWebSocketEventMap>(
    type: K,
    listener: ((ev: NodeWebSocketEventMap[K]) => void) | EventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void;
  addEventListener(
    type: string,
    listener: EventListener | EventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void;
  removeEventListener<K extends keyof NodeWebSocketEventMap>(
    type: K,
    listener: ((ev: NodeWebSocketEventMap[K]) => void) | EventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListener | EventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ): void;
}

export interface WebSocketPairLike {
  readonly 0: NodeWebSocketLike;
  readonly 1: NodeWebSocketLike;
  [Symbol.iterator](): IterableIterator<NodeWebSocketLike>;
}

export interface WebSocketRequestResponsePairLike {
  readonly request: string;
  readonly response: string;
}

/**
 * Hibernation controller attached by DurableObjectState.acceptWebSocket.
 * Lives on persistent DO state so auto-response pings work even while the DO
 * JS instance is evicted.
 */
export interface WebSocketHibernationController {
  onMessage(ws: NodeWebSocketLike, data: string | ArrayBuffer): void;
  onClose(ws: NodeWebSocketLike, code: number, reason: string, wasClean: boolean): void;
  onError(ws: NodeWebSocketLike, error: unknown): void;
}

/**
 * External transport sink (live `ws` socket) attached to the client endpoint
 * of a `Response(101, { webSocket })` upgrade.
 */
export interface WebSocketBridge {
  send(data: string | ArrayBuffer): void;
  close(code: number, reason: string, wasClean: boolean): void;
  error?(error: unknown): void;
}

/**
 * Inbound injection handle returned by `attachWebSocketBridge` so the HTTP/WS
 * server can forward real client frames, clean closes, abnormal drops, and
 * transport errors into the paired `NodeWebSocket`.
 */
export interface WebSocketBridgeHandle {
  deliverMessage(data: string | ArrayBuffer | ArrayBufferView): void;
  deliverClose(code?: number, reason?: string): void;
  terminate(code?: number, reason?: string): void;
  deliverError(error: unknown): void;
}

export interface NodeResponseInit extends ResponseInit {
  webSocket?: NodeWebSocketLike | null;
}

export interface NodeResponseLike extends Response {
  readonly webSocket: NodeWebSocketLike | null;
}

export interface SchedulerWaitOptions {
  signal?: AbortSignal;
}

export interface NodeScheduler {
  wait(delay: number, options?: SchedulerWaitOptions): Promise<void>;
}

export interface FixedLengthStreamQueuingStrategy {
  highWaterMark?: number | bigint;
}

// ---------------------------------------------------------------------------
// Database, Migrations, D1 & Sync SQL Storage
// ---------------------------------------------------------------------------

export type DbScope = "room" | "workspace" | "search";
export type SqlValue = string | number | null;
export type SqlStorageValue = ArrayBuffer | string | number | null;

export interface SqlStatement {
  query: string;
  params: SqlValue[];
}

export interface NodeDb {
  all<T = Record<string, unknown>>(query: string, ...params: SqlValue[]): Promise<T[]>;
  run(query: string, ...params: SqlValue[]): Promise<void>;
  batch(statements: SqlStatement[]): Promise<unknown[][]>;
  close?(): Promise<void>;
}

export interface NodeDbDriver {
  open(scope: DbScope): NodeDb;
  shared(): NodeDb | null;
  reset?(): Promise<void>;
  close?(): Promise<void>;
}

export interface D1Migration {
  name: string;
  queries: string[];
}

export interface SqlMigration {
  name: string;
  scope: DbScope;
  sql: string;
}

export interface SqlStorageCursor<T = Record<string, SqlStorageValue>> {
  next(): IteratorResult<T, undefined>;
  toArray(): T[];
  one(): T;
  raw<U extends SqlStorageValue[] = SqlStorageValue[]>(): IterableIterator<U>;
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  [Symbol.iterator](): IterableIterator<T>;
}

export interface NodeSqlStorage {
  exec<T = Record<string, SqlStorageValue>>(
    query: string,
    ...params: unknown[]
  ): SqlStorageCursor<T>;
  readonly databaseSize?: number;
  close?(): void;
  reset?(): void;
}

export interface NodeSyncSqlStorage extends NodeSqlStorage {
  transactionSync<T>(closure: () => T): T;
}

export interface SyncSqlStorageOptions {
  filename?: string;
  wal?: boolean;
}

export interface D1Meta {
  duration: number;
  size_after: number;
  rows_read: number;
  rows_written: number;
  last_row_id: number;
  changed_db: boolean;
  changes: number;
  [key: string]: unknown;
}

export interface D1Result<T = unknown> {
  results: T[];
  success: true;
  meta: D1Meta;
}

export interface D1ExecResult {
  count: number;
  duration: number;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(colName: string): Promise<T | null>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(query: string): Promise<D1ExecResult>;
}

export interface LibsqlDbDriverOptions {
  url: string;
  searchUrl?: string;
  migrations?: D1Migration[];
  searchMigrations?: D1Migration[];
  autoMigrate?: boolean;
}

export interface LibsqlDbDriverHandle {
  driver: NodeDbDriver;
  mainDb: NodeDb;
  searchDb: NodeDb;
  d1: D1Database;
  searchFilePath?: string;
  applyMigrations(): Promise<void>;
  reset(): Promise<void>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Durable Objects
// ---------------------------------------------------------------------------

export interface NodeDurableObjectId {
  toString(): string;
  equals(other: NodeDurableObjectId): boolean;
  readonly name?: string;
}

export interface DurableObjectListOptions {
  start?: string;
  startAfter?: string;
  end?: string;
  prefix?: string;
  reverse?: boolean;
  limit?: number;
  allowConcurrency?: boolean;
  noCache?: boolean;
}

export interface DurableObjectStorageOptions {
  allowConcurrency?: boolean;
  allowUnconfirmed?: boolean;
  noCache?: boolean;
}

export interface NodeDurableObjectStorage {
  get<T = unknown>(key: string, options?: DurableObjectStorageOptions): Promise<T | undefined>;
  get<T = unknown>(
    keys: string[],
    options?: DurableObjectStorageOptions,
  ): Promise<Map<string, T>>;
  list<T = unknown>(options?: DurableObjectListOptions): Promise<Map<string, T>>;
  put<T>(key: string, value: T, options?: DurableObjectStorageOptions): Promise<void>;
  put<T>(entries: Record<string, T>, options?: DurableObjectStorageOptions): Promise<void>;
  delete(key: string, options?: DurableObjectStorageOptions): Promise<boolean>;
  delete(keys: string[], options?: DurableObjectStorageOptions): Promise<number>;
  deleteAll(options?: DurableObjectStorageOptions): Promise<void>;
  getAlarm(options?: DurableObjectStorageOptions): Promise<number | null>;
  setAlarm(scheduledTime: number | Date, options?: DurableObjectStorageOptions): Promise<void>;
  deleteAlarm(options?: DurableObjectStorageOptions): Promise<void>;
  sync(): Promise<void>;
  readonly sql: NodeSqlStorage;
  transactionSync<T>(closure: () => T): T;
}

export interface NodeDurableObjectState {
  readonly id: NodeDurableObjectId;
  readonly storage: NodeDurableObjectStorage;
  waitUntil(promise: Promise<unknown>): void;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  acceptWebSocket(ws: NodeWebSocketLike, tags?: string[]): void;
  getWebSockets(tag?: string): NodeWebSocketLike[];
  setWebSocketAutoResponse(maybeReqResp?: WebSocketRequestResponsePairLike): void;
  getWebSocketAutoResponse(): WebSocketRequestResponsePairLike | null;
  getWebSocketAutoResponseTimestamp(ws: NodeWebSocketLike): Date | null;
  getTags(ws: NodeWebSocketLike): string[];
  abort(reason?: string): void;
}

export interface NodeDurableObjectInstance {
  fetch?(request: Request): Response | Promise<Response>;
  alarm?(): void | Promise<void>;
  webSocketMessage?(ws: NodeWebSocketLike, message: string | ArrayBuffer): void | Promise<void>;
  webSocketClose?(
    ws: NodeWebSocketLike,
    code: number,
    reason: string,
    wasClean: boolean,
  ): void | Promise<void>;
  webSocketError?(ws: NodeWebSocketLike, error: unknown): void | Promise<void>;
}

export interface DurableObjectClass<
  TEnv = unknown,
  TInstance extends object = NodeDurableObjectInstance,
> {
  new (ctx: NodeDurableObjectState, env: TEnv): TInstance;
}

export interface NodeDurableObjectStub<TInstance = unknown> {
  readonly id: NodeDurableObjectId;
  readonly name?: string;
  fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;
  readonly __brand?: TInstance;
}

export type NodeDurableObjectRpcStub<TInstance> = NodeDurableObjectStub<TInstance> & {
  [K in keyof TInstance as K extends
    | "fetch"
    | "alarm"
    | "webSocketMessage"
    | "webSocketClose"
    | "webSocketError"
    | "ctx"
    | "env"
    ? never
    : TInstance[K] extends (...args: infer _A) => unknown
      ? K
      : never]: TInstance[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : never;
};

export interface DurableObjectEvictionOptions {
  webSockets?: "close" | "hibernate";
}

export interface NodeDurableObjectNamespaceOptions<
  TEnv = unknown,
  TInstance extends object = NodeDurableObjectInstance,
> {
  name: string;
  ctor: DurableObjectClass<TEnv, TInstance>;
  getEnv: () => TEnv;
  createSqlStorage?: (id: string) => NodeSyncSqlStorage | undefined;
  onWaitUntil?: (promise: Promise<unknown>) => void;
  isShuttingDown?: () => boolean;
}

export interface NodeDurableObjectNamespace<TInstance extends object = object> {
  readonly name: string;
  idFromName(name: string): NodeDurableObjectId;
  idFromString(hex: string): NodeDurableObjectId;
  newUniqueId(): NodeDurableObjectId;
  get(id: NodeDurableObjectId): NodeDurableObjectRpcStub<TInstance>;
  getByName(name: string): NodeDurableObjectRpcStub<TInstance>;
  listIds(): Promise<NodeDurableObjectId[]>;
  evictAll(options?: DurableObjectEvictionOptions): Promise<void>;
  resetAll(): Promise<void>;
  disposeAll(): Promise<void>;
  drainWaitUntil(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Bindings & Host Platform Contracts
// ---------------------------------------------------------------------------

export interface AssetFetcher {
  fetch(input: Request | URL | string): Promise<Response>;
}

export interface AssetFetcherOptions {
  dir?: string;
}

export interface StoredObject {
  readonly key: string;
  readonly size: number;
  readonly uploaded: Date;
  readonly httpMetadata?: { contentType?: string };
  readonly customMetadata?: Record<string, string>;
}

export interface StoredObjectBody extends StoredObject {
  readonly body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface FilePutOptions {
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
  onlyIf?: Headers;
}

export interface FileGetOptions {
  range?: { offset: number; length: number };
}

export interface FileMultipartPart {
  partNumber: number;
  etag: string;
}

export interface FileMultipartUpload {
  readonly key: string;
  readonly uploadId: string;
  uploadPart(
    partNumber: number,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob,
  ): Promise<FileMultipartPart>;
  complete(uploadedParts: FileMultipartPart[]): Promise<StoredObject>;
  abort(): Promise<void>;
}

export interface FileStore {
  get(key: string, options?: FileGetOptions): Promise<StoredObjectBody | null>;
  head(key: string): Promise<StoredObject | null>;
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: FilePutOptions,
  ): Promise<StoredObject | null>;
  delete(keys: string | string[]): Promise<void>;
  createMultipartUpload(key: string, options?: FilePutOptions): Promise<FileMultipartUpload>;
  resumeMultipartUpload(key: string, uploadId: string): FileMultipartUpload;
  list(options?: { prefix?: string }): Promise<{ objects: Array<{ key: string }> }>;
}

export interface MemoryFileStore extends FileStore {
  clear(): void;
}

export interface DiskFileStore extends FileStore {
  readonly rootDir: string;
  clear(): Promise<void>;
}

export interface ImageOutput {
  image(): ReadableStream<Uint8Array>;
  contentType(): string;
}

export interface ImageTransform {
  transform(options: { width?: number; height?: number; fit?: "scale-down" }): ImageTransform;
  output(options: { format: "image/webp"; anim?: boolean }): Promise<ImageOutput>;
}

export interface ImageTransformer {
  input(stream: ReadableStream<Uint8Array>): ImageTransform;
}

export interface EmailMessage {
  from: string | { name: string; email: string };
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<unknown>;
}

export interface RecordingEmailSender extends EmailSender {
  readonly sent: EmailMessage[];
  clear(): void;
}

export interface HostInfo {
  name?: string;
  secretsLocation?: string;
  huddlesOnboarding?: boolean;
  customDomainSteps?: "cloudflare" | "generic";
  nativeEmail?: boolean;
  dashboardUrl?: string;
}

export interface DirectUploadTarget {
  url: string;
  method?: "PUT";
  headers?: Record<string, string>;
}

export interface DirectUpload {
  target?: DirectUploadTarget;
  parts?: DirectUploadTarget[];
  preview?: DirectUploadTarget;
}

export interface DirectUploadPartReceipt {
  partNumber: number;
  etag: string;
}

export interface DirectUploadPlan {
  partSize?: number;
  parts?: number;
  direct: DirectUpload;
  multipartUploadId?: string;
}

export interface DirectUploadPlanner {
  readonly connectOrigins?: readonly string[];
  plan(input: {
    key: string;
    objectKey: string;
    previewKey: string;
    filename: string;
    contentType: string;
    byteSize: number;
  }): Promise<DirectUploadPlan | null>;
  completeMultipart?(input: {
    key: string;
    objectKey: string;
    multipartUploadId: string;
    parts: DirectUploadPartReceipt[];
  }): Promise<void>;
  finalize(input: {
    key: string;
    objectKey: string;
    contentType: string;
    filename: string;
    byteSize: number;
  }): Promise<void>;
}

// ---------------------------------------------------------------------------
// Worker Module, NodeHost & NodeServer
// ---------------------------------------------------------------------------

export type StorageBackend = "do-sqlite" | "d1";

export interface NodeHostEnv {
  ASSETS: AssetFetcher;
  CHAT_ROOM: NodeDurableObjectNamespace;
  WORKSPACE: NodeDurableObjectNamespace;
  PASSWORD_HASHER: NodeDurableObjectNamespace;
  UNFURLER: NodeDurableObjectNamespace;
  SEARCH_INDEX: NodeDurableObjectNamespace;
  APP_CONNECTOR: NodeDurableObjectNamespace;
  OUTSIDE_AI: NodeDurableObjectNamespace;
  DB?: D1Database;
  DB_DRIVER?: NodeDbDriver;
  FILES?: FileStore;
  IMAGES?: ImageTransformer;
  EMAIL?: EmailSender;
  STORAGE_BACKEND: StorageBackend;
  CLIENT_IP_HEADER?: string;
  LEGACY_ROOMS?: string;
  SESSION_SECRET: string;
  EMBER_GUEST_SIGN_IN?: string;
  EMBER_SETUP_NAME_PLACEHOLDER?: string;
  EMBER_SETUP_EMAIL_PLACEHOLDER?: string;
  REQUIRE_SETUP_CREDENTIAL: true;
  EMBER_SETUP_PASSWORD?: string;
  EMBER_SETUP_TOKEN?: string;
  EMBER_RECOVERY_TOKEN?: string;
  MEMBERFUL_URL?: string;
  MEMBERFUL_CLIENT_ID?: string;
  MEMBERFUL_CLIENT_SECRET?: string;
  MEMBERFUL_API_KEY?: string;
  MEMBERFUL_WEBHOOK_SECRET?: string;
  SSO_ISSUER?: string;
  SSO_CLIENT_ID?: string;
  SSO_CLIENT_SECRET?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_SITEVERIFY_URL?: string;
  RESEND_API_KEY?: string;
  RESEND_API_URL?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  AI_GATEWAY_URL?: string;
  EMBER_MODELS_URL?: string;
  REALTIME_SFU_URL?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  APP_VERSION?: string;
  GIT_REVISION?: string;
  GITHUB_REPOSITORY?: string;
  GIT_BRANCH?: string;
  UPDATE_WORKFLOW?: string;
  BETA_WORKFLOW?: string;
  DISABLE_SSL?: string;
  HOST?: HostInfo;
  DIRECT_UPLOADS?: DirectUploadPlanner;
  [key: string]: unknown;
}

export interface WorkerHandler<TEnv = NodeHostEnv> {
  fetch(request: Request, env: TEnv): Response | Promise<Response>;
}

export interface WorkerModule<TEnv = NodeHostEnv> {
  default: WorkerHandler<TEnv>;
  ChatRoom: DurableObjectClass<TEnv, object>;
  Workspace: DurableObjectClass<TEnv, object>;
  SearchIndex: DurableObjectClass<TEnv, object>;
  PasswordHasher: DurableObjectClass<TEnv, object>;
  Unfurler: DurableObjectClass<TEnv, object>;
  AppConnector: DurableObjectClass<TEnv, object>;
  OutsideAi: DurableObjectClass<TEnv, object>;
}

export interface WorkerExports {
  default: {
    fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;
  };
}

export interface PersistedDoObject {
  readonly idHex: string;
  readonly idName: string | undefined;
  readonly alarmTime: number | null;
}

export interface PersistedDoState {
  readonly exists: boolean;
  readonly idName: string | undefined;
  readonly alarmTime: number | null;
  readonly entries: ReadonlyArray<readonly [string, unknown]>;
}

/**
 * Persistence backend for Durable Object KV entries and alarms.
 * Read methods (`loadObject`, `listObjects`) are synchronous (remote backends preload
 * their small object/KV tables on startup); mutation and close methods may return
 * synchronously or asynchronously.
 */
export interface DurableObjectStateStore {
  loadObject(namespace: string, idHex: string): PersistedDoState;
  listObjects(namespace: string): PersistedDoObject[];
  putEntries(
    namespace: string,
    idHex: string,
    idName: string | undefined,
    entries: ReadonlyArray<readonly [string, Uint8Array]>,
  ): void | Promise<void>;
  deleteKeys(namespace: string, idHex: string, keys: readonly string[]): void | Promise<void>;
  setAlarm(
    namespace: string,
    idHex: string,
    idName: string | undefined,
    alarmTime: number | null,
  ): void | Promise<void>;
  deleteObject(namespace: string, idHex: string): void | Promise<void>;
  clearNamespace(namespace: string): void | Promise<void>;
  clearAll(): void | Promise<void>;
  close(): void | Promise<void>;
}

export interface NodeHostOptions {
  workerModule?: WorkerModule;
  /**
   * Optional caller-owned database driver bound to `env.DB_DRIVER`.
   * When supplied, `createNodeHost` does not open its default local libSQL handle and
   * does not close the caller-owned driver during `dispose()`.
   */
  dbDriver?: NodeDbDriver;
  /**
   * Optional caller-owned D1 binding paired with `dbDriver`.
   */
  d1?: D1Database;
  databaseUrl?: string;
  searchDatabaseUrl?: string;
  /**
   * Optional SQLite path for persisting Durable Object KV and alarms across restarts.
   * Defaults to `<databaseFilePath>.do-state.db` when `databaseUrl` is a local `file:` URL,
   * or in-memory when `databaseUrl` is in-memory or `doStatePath` is `null`.
   * Mutually exclusive with `doStateStore`.
   */
  doStatePath?: string | null;
  /**
   * Optional caller-owned persistence store for Durable Object KV and alarms.
   * Mutually exclusive with `doStatePath`; caller owns closing it after `dispose()`.
   */
  doStateStore?: DurableObjectStateStore;
  migrations?: D1Migration[];
  searchMigrations?: D1Migration[];
  autoMigrate?: boolean;
  syncSearchSqlBridge?: boolean;
  files?: FileStore;
  filesDir?: string;
  assets?: AssetFetcher;
  assetsDir?: string;
  images?: ImageTransformer;
  email?: EmailSender;
  directUploads?: DirectUploadPlanner;
  host?: HostInfo;
  storageBackend?: StorageBackend;
  vars?: Record<string, unknown>;
  installGlobals?: boolean;
}

export interface NodeHost {
  readonly env: NodeHostEnv;
  readonly exports: WorkerExports;
  fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;
  reset(): Promise<void>;
  drainWaitUntil(options?: { timeoutMs?: number }): Promise<void>;
  dispose(): Promise<void>;
  runInDurableObject<TInstance extends object, TResult>(
    stub: NodeDurableObjectStub<TInstance>,
    callback: (instance: TInstance, state: NodeDurableObjectState) => TResult | Promise<TResult>,
  ): Promise<TResult>;
  runInDurableObject<TInstance = NodeDurableObjectInstance, TResult = unknown>(
    stub: NodeDurableObjectStub,
    callback: (instance: TInstance, state: NodeDurableObjectState) => TResult | Promise<TResult>,
  ): Promise<TResult>;
  evictDurableObject(
    stub: NodeDurableObjectStub,
    options?: DurableObjectEvictionOptions,
  ): Promise<void>;
  runDurableObjectAlarm(stub: NodeDurableObjectStub): Promise<boolean>;
  listDurableObjectIds<TInstance extends object = object>(
    namespace: NodeDurableObjectNamespace<TInstance>,
  ): Promise<NodeDurableObjectId[]>;
}

export type TrustProxySetting = boolean | "loopback" | readonly string[];

export interface NodeServerOptions {
  host?: NodeHost;
  hostOptions?: NodeHostOptions;
  hostname?: string;
  port?: number;
  assetsDir?: string;
  handleSignals?: boolean;
  /**
   * Fixed public origin (e.g. `"https://chat.example.com"`) used for both HTTP requests
   * and WebSocket upgrades when TLS terminates at a reverse proxy.
   */
  publicOrigin?: string;
  /**
   * Reverse proxies trusted to supply forwarded client IP and proto/host headers.
   * Defaults to `false` (always use the TCP socket peer address and ignore client-supplied
   * IP/forwarded headers).
   */
  trustProxy?: TrustProxySetting;
}

export interface NodeServer {
  readonly url: string;
  readonly port: number;
  readonly hostname: string;
  readonly host: NodeHost;
  close(): Promise<void>;
}
