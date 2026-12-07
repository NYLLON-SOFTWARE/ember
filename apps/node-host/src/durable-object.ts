import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { types } from "node:util";
import { serializeDoKvValue, type DurableObjectStateStore } from "./do-state-store.ts";
import { NodeRequest, NodeResponse, NodeWebSocketRequestResponsePair } from "./globals.ts";
import { WaitUntilTracker, suppressPromiseRejection } from "./runtime-shim.ts";
import type {
  DurableObjectEvictionOptions,
  DurableObjectListOptions,
  DurableObjectStorageOptions,
  NodeDurableObjectId,
  NodeDurableObjectInstance,
  NodeDurableObjectNamespace as NodeDurableObjectNamespaceContract,
  NodeDurableObjectNamespaceOptions,
  NodeDurableObjectRpcStub,
  NodeDurableObjectState,
  NodeDurableObjectStorage,
  NodeDurableObjectStub,
  NodeSqlStorage,
  NodeSyncSqlStorage,
  NodeWebSocketLike,
  WebSocketHibernationController,
  WebSocketRequestResponsePairLike,
} from "./types.ts";
import {
  attachWebSocketController,
  isNodeWebSocket,
  type WebSocketHibernationHandle,
} from "./websockets.ts";

// ---------------------------------------------------------------------------
// Constants & internal symbols
// ---------------------------------------------------------------------------

const HEX_ID_PATTERN = /^[0-9a-fA-F]{64}$/;
const MIN_ALARM_DELAY_MS = 5;
const FROZEN_CLOCK_REARM_MS = 50;
const MAX_TIMEOUT_MS = 0x7fffffff;
const MAX_WS_TAGS = 10;
const MAX_WS_TAG_LENGTH = 256;

const BLOCKED_RPC_KEYS = new Set<string>([
  "constructor",
  "ctx",
  "env",
  "alarm",
  "webSocketMessage",
  "webSocketClose",
  "webSocketError",
  "connect",
  "then",
  "catch",
  "finally",
  "toJSON",
  "__proto__",
]);

const kDoIdBrand = Symbol.for("@ember/node-host/do-id-brand");

const DO_HELD_INPUT_GATES_KEY = Symbol.for("@ember/node-host/do-held-input-gates");
const DO_ID_REGISTRY_KEY = Symbol.for("@ember/node-host/do-id-registry");
const DO_STORAGE_HOOKS_KEY = Symbol.for("@ember/node-host/do-storage-hooks");
const DO_STATE_HOOKS_KEY = Symbol.for("@ember/node-host/do-state-hooks");
const DO_NAMESPACE_STATES_KEY = Symbol.for("@ember/node-host/do-namespace-states");
const DO_STUB_REGISTRY_KEY = Symbol.for("@ember/node-host/do-stub-registry");

interface GateSlot {
  pendingCount: number;
  releaseChain: () => void;
}

interface HeldGateToken {
  readonly gen: number;
  active: boolean;
  readonly slot: GateSlot;
}

interface DoIdEntry {
  readonly namespaceName: string;
  readonly hex: string;
  readonly name: string | undefined;
  readonly prototype: object;
}

interface DoStorageHooks {
  readonly hasAlarm: () => boolean;
  readonly claimAlarm: (requireDue: boolean) => number | null;
  readonly completeClaimedAlarm: (generation: number) => void | Promise<void>;
  readonly rearmDueAlarmIfUnarmed: (useMinFloor?: boolean) => void;
  readonly armRestoredAlarm: () => void;
  readonly drainStateStore: () => Promise<void>;
  readonly dispose: () => void;
}

interface DoStateHooks {
  readonly isInputGateBlocked: () => boolean;
  readonly waitForInputGate: () => Promise<void>;
  readonly holdGateForStorage: () => void;
  readonly resetGate: () => void;
  readonly getSocketsSnapshot: () => ReadonlySet<NodeWebSocketLike>;
  readonly closeSocketsWithoutWake: (code: number, reason: string) => void;
  readonly closeSocketsAddedSinceWithoutWake: (
    existing: ReadonlySet<NodeWebSocketLike>,
    code: number,
    reason: string,
  ) => void;
  readonly dispose: () => void;
}

function getHeldInputGates(): AsyncLocalStorage<ReadonlyMap<object, HeldGateToken>> {
  const g = globalThis as unknown as Record<
    symbol,
    AsyncLocalStorage<ReadonlyMap<object, HeldGateToken>> | undefined
  >;
  let als = g[DO_HELD_INPUT_GATES_KEY];
  if (als === undefined) {
    als = new AsyncLocalStorage<ReadonlyMap<object, HeldGateToken>>();
    g[DO_HELD_INPUT_GATES_KEY] = als;
  }
  return als;
}

function getDoIdRegistry(): WeakMap<object, DoIdEntry> {
  const g = globalThis as unknown as Record<symbol, WeakMap<object, DoIdEntry> | undefined>;
  let registry = g[DO_ID_REGISTRY_KEY];
  if (registry === undefined) {
    registry = new WeakMap<object, DoIdEntry>();
    g[DO_ID_REGISTRY_KEY] = registry;
  }
  return registry;
}

function getDoStorageHooksRegistry(): WeakMap<object, DoStorageHooks> {
  const g = globalThis as unknown as Record<symbol, WeakMap<object, DoStorageHooks> | undefined>;
  let registry = g[DO_STORAGE_HOOKS_KEY];
  if (registry === undefined) {
    registry = new WeakMap<object, DoStorageHooks>();
    g[DO_STORAGE_HOOKS_KEY] = registry;
  }
  return registry;
}

function getDoStateHooksRegistry(): WeakMap<object, DoStateHooks> {
  const g = globalThis as unknown as Record<symbol, WeakMap<object, DoStateHooks> | undefined>;
  let registry = g[DO_STATE_HOOKS_KEY];
  if (registry === undefined) {
    registry = new WeakMap<object, DoStateHooks>();
    g[DO_STATE_HOOKS_KEY] = registry;
  }
  return registry;
}

const EMPTY_HELD_GATES: ReadonlyMap<object, HeldGateToken> = new Map();
const EMPTY_SOCKET_SET: ReadonlySet<NodeWebSocketLike> = new Set();
const heldInputGates = getHeldInputGates();
const doIdRegistry = getDoIdRegistry();
const doStorageHooks = getDoStorageHooksRegistry();
const doStateHooks = getDoStateHooksRegistry();

function getStorageHooks(storage: object): DoStorageHooks {
  const hooks = doStorageHooks.get(storage);
  if (hooks === undefined) {
    throw new TypeError("Invalid DurableObjectStorage instance.");
  }
  return hooks;
}

function getStateHooks(state: object): DoStateHooks {
  const hooks = doStateHooks.get(state);
  if (hooks === undefined) {
    throw new TypeError("Invalid DurableObjectState instance.");
  }
  return hooks;
}

function getValidDoIdEntry(candidate: unknown): DoIdEntry | undefined {
  if (typeof candidate !== "object" || candidate === null) {
    return undefined;
  }
  const entry = doIdRegistry.get(candidate);
  if (entry === undefined) {
    return undefined;
  }
  if (
    Object.getPrototypeOf(candidate) !== entry.prototype ||
    (candidate as Record<symbol, unknown>)[kDoIdBrand] !== true
  ) {
    return undefined;
  }
  return entry;
}

// Base constructors captured from NodeRequest/NodeResponse prototypes so both
// native Undici Request/Response (e.g. from fetch()) and NodeRequest/NodeResponse
// are recognized regardless of whether installGlobals() is active.
const BaseRequest = Object.getPrototypeOf(NodeRequest) as typeof Request;
const BaseResponse = Object.getPrototypeOf(NodeResponse) as typeof Response;

interface NativeClock {
  readonly dateNow: () => number;
  readonly setTimeout: typeof globalThis.setTimeout;
  readonly setImmediate: typeof globalThis.setImmediate;
}

const NATIVE_CLOCK_KEY = Symbol.for("@ember/node-host/native-clock");

function getNativeClock(): NativeClock {
  const g = globalThis as unknown as Record<symbol, NativeClock | undefined>;
  let clock = g[NATIVE_CLOCK_KEY];
  if (clock === undefined || typeof clock.setImmediate !== "function") {
    clock = {
      dateNow: clock?.dateNow ?? Date.now,
      setTimeout: clock?.setTimeout ?? globalThis.setTimeout,
      setImmediate: globalThis.setImmediate,
    };
    g[NATIVE_CLOCK_KEY] = clock;
  }
  return clock;
}

const nativeClock = getNativeClock();

function yieldMicrotasks(): Promise<void> {
  return new Promise<void>((resolve) => {
    nativeClock.setImmediate(resolve);
  });
}

// Alarm timers use real setTimeout unless tests explicitly fake timers too. Under
// `vi.useFakeTimers({ toFake: ["Date"], now: LATER })` or `vi.spyOn(Date, "now")`,
// comparing against `Math.min(Date.now(), nativeClock.dateNow())` matches workerd's
// wall-clock alarm scheduler without prematurely firing alarms scheduled for LATER
// or alarms held while Date is frozen.
function alarmClockNow(): number {
  if (globalThis.setTimeout !== nativeClock.setTimeout) {
    return Date.now();
  }
  return Math.min(Date.now(), nativeClock.dateNow());
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof timer.unref === "function"
  ) {
    timer.unref();
  }
}

/** An error's message for a log line or an abort's reason, even from a hostile thrown value. */
function describeError(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    return "unknown error";
  }
}

function compareStorageKeys(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function deriveNamedIdHex(namespaceName: string, name: string): string {
  const nsBuf = Buffer.from(namespaceName, "utf8");
  const nameBuf = Buffer.from(name, "utf8");
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeUInt32BE(nsBuf.byteLength, 0);
  lenBuf.writeUInt32BE(nameBuf.byteLength, 4);
  return createHash("sha256")
    .update("ember-do-id-v1\0")
    .update(lenBuf)
    .update(nsBuf)
    .update(nameBuf)
    .digest("hex");
}

function isValidEchoCloseCode(code: number): boolean {
  if (!Number.isInteger(code)) {
    return false;
  }
  if (code >= 1000 && code <= 1014) {
    return code !== 1004 && code !== 1005 && code !== 1006;
  }
  return code >= 3000 && code <= 4999;
}

function isRequestInstance(value: unknown): value is Request {
  return value instanceof BaseRequest || value instanceof Request;
}

function isResponseInstance(value: unknown): value is Response {
  return value instanceof BaseResponse || value instanceof Response;
}

function isCloneablePrimitive(value: unknown): boolean {
  if (value === null || value === undefined) {
    return true;
  }
  const kind = typeof value;
  return kind === "string" || kind === "number" || kind === "boolean" || kind === "bigint";
}

function isRpcPassthrough(value: object): boolean {
  if (isRequestInstance(value) || isResponseInstance(value)) {
    return true;
  }
  if (typeof ReadableStream === "function" && value instanceof ReadableStream) {
    return true;
  }
  if (typeof WritableStream === "function" && value instanceof WritableStream) {
    return true;
  }
  if (typeof TransformStream === "function" && value instanceof TransformStream) {
    return true;
  }
  return false;
}

function isDomException(obj: object): boolean {
  return (
    (typeof DOMException === "function" && obj instanceof DOMException) ||
    Object.prototype.toString.call(obj) === "[object DOMException]"
  );
}

function isRpcError(obj: object): obj is Error {
  if (isDomException(obj)) {
    return false;
  }
  return obj instanceof Error || types.isNativeError(obj);
}

function createClonedErrorShell(err: Error): Error {
  const hasOwnMessage = Object.hasOwn(err, "message");
  const msg = hasOwnMessage ? String(err.message) : undefined;
  const proto: unknown = Object.getPrototypeOf(err);
  const protoName =
    typeof proto === "object" && proto !== null && "name" in proto
      ? (proto as { name?: unknown }).name
      : undefined;
  const isNative = types.isNativeError(err);

  if (err instanceof AggregateError || (isNative && protoName === "AggregateError")) {
    return msg === undefined ? new AggregateError([]) : new AggregateError([], msg);
  }
  if (err instanceof TypeError || (isNative && protoName === "TypeError")) {
    return msg === undefined ? new TypeError() : new TypeError(msg);
  }
  if (err instanceof RangeError || (isNative && protoName === "RangeError")) {
    return msg === undefined ? new RangeError() : new RangeError(msg);
  }
  if (err instanceof SyntaxError || (isNative && protoName === "SyntaxError")) {
    return msg === undefined ? new SyntaxError() : new SyntaxError(msg);
  }
  if (err instanceof ReferenceError || (isNative && protoName === "ReferenceError")) {
    return msg === undefined ? new ReferenceError() : new ReferenceError(msg);
  }
  if (err instanceof URIError || (isNative && protoName === "URIError")) {
    return msg === undefined ? new URIError() : new URIError(msg);
  }
  if (err instanceof EvalError || (isNative && protoName === "EvalError")) {
    return msg === undefined ? new EvalError() : new EvalError(msg);
  }
  return msg === undefined ? new Error() : new Error(msg);
}

function cloneRpcError(err: Error, seen: WeakMap<object, unknown>): Error {
  const cloned = createClonedErrorShell(err);
  seen.set(err, cloned);

  if (err.name !== cloned.name) {
    const nameDesc = Object.getOwnPropertyDescriptor(err, "name");
    Object.defineProperty(cloned, "name", {
      value: String(err.name),
      writable: true,
      enumerable: nameDesc?.enumerable ?? false,
      configurable: true,
    });
  }

  if (typeof err.stack === "string") {
    Object.defineProperty(cloned, "stack", {
      value: err.stack,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }

  if (Object.hasOwn(err, "cause")) {
    const causeDesc = Object.getOwnPropertyDescriptor(err, "cause");
    const clonedCause = cloneRpcContainerDeep((err as { cause?: unknown }).cause, seen);
    Object.defineProperty(cloned, "cause", {
      value: clonedCause,
      writable: true,
      enumerable: causeDesc?.enumerable ?? false,
      configurable: true,
    });
  }

  if (cloned instanceof AggregateError && Object.hasOwn(err, "errors")) {
    const clonedErrors = cloneRpcContainerDeep((err as AggregateError).errors, seen);
    Object.defineProperty(cloned, "errors", {
      value: clonedErrors,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }

  const record = err as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (
      key === "message" ||
      key === "stack" ||
      key === "cause" ||
      (key === "errors" && cloned instanceof AggregateError)
    ) {
      continue;
    }
    Object.defineProperty(cloned, key, {
      value: cloneRpcContainerDeep(record[key], seen),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  return cloned;
}

function wrapRpcFunction(fn: (...args: unknown[]) => unknown): (...args: unknown[]) => Promise<unknown> {
  return async (...callArgs: unknown[]): Promise<unknown> => {
    const clonedArgs = callArgs.map((arg) => cloneRpcValue(arg));
    const result = await fn(...clonedArgs);
    return cloneRpcValue(result);
  };
}

function cloneRpcContainerDeep(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (isCloneablePrimitive(value)) {
    return value;
  }
  if (typeof value === "symbol") {
    return structuredClone(value);
  }
  if (typeof value === "function") {
    const existing = seen.get(value);
    if (existing !== undefined) {
      return existing;
    }
    const stub = wrapRpcFunction(value as (...args: unknown[]) => unknown);
    seen.set(value, stub);
    return stub;
  }

  const obj = value as object;
  if (isRpcPassthrough(obj)) {
    return obj;
  }

  if (seen.has(obj)) {
    return seen.get(obj);
  }

  if (obj instanceof Headers) {
    const cloned = new Headers(obj);
    seen.set(obj, cloned);
    return cloned;
  }
  if (obj instanceof URL) {
    const cloned = new URL(obj.href);
    seen.set(obj, cloned);
    return cloned;
  }
  if (isRpcError(obj)) {
    return cloneRpcError(obj, seen);
  }

  if (Array.isArray(obj)) {
    const out: unknown[] = new Array(obj.length);
    seen.set(obj, out);
    for (let i = 0; i < obj.length; i += 1) {
      if (i in obj) {
        Object.defineProperty(out, i, {
          value: cloneRpcContainerDeep(obj[i], seen),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    }
    return out;
  }

  if (obj instanceof Map || types.isMap(obj)) {
    const out = new Map<unknown, unknown>();
    seen.set(obj, out);
    for (const [k, v] of (obj as Map<unknown, unknown>).entries()) {
      out.set(cloneRpcContainerDeep(k, seen), cloneRpcContainerDeep(v, seen));
    }
    return out;
  }

  if (obj instanceof Set || types.isSet(obj)) {
    const out = new Set<unknown>();
    seen.set(obj, out);
    for (const entry of (obj as Set<unknown>).values()) {
      out.add(cloneRpcContainerDeep(entry, seen));
    }
    return out;
  }

  const proto: unknown = Object.getPrototypeOf(obj);
  if (proto === Object.prototype || proto === null || Object.getPrototypeOf(proto) === null) {
    const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
    seen.set(obj, out);
    const record = obj as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      Object.defineProperty(out, key, {
        value: cloneRpcContainerDeep(record[key], seen),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out;
  }

  // A copy of a growable SharedArrayBuffer shares its memory, so growing one to learn whether a
  // view tracks its length would grow the caller's: structured clone keeps that, and the memory
  // stays shared with the view's other copies.
  if (ArrayBuffer.isView(obj) && !(types.isSharedArrayBuffer(obj.buffer) && obj.buffer.growable)) {
    return cloneArrayBufferView(obj, seen);
  }

  const cloned = structuredClone(obj);
  seen.set(obj, cloned);
  return cloned;
}

// %TypedArray%.prototype's own Symbol.toStringTag names a view's kind: "Uint8Array" for a Buffer too.
const typedArrayKind = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype) as object,
  Symbol.toStringTag,
)?.get as (this: ArrayBufferView) => string;

type TypedArrayConstructor = new (
  buffer: ArrayBufferLike,
  byteOffset: number,
  length?: number,
) => ArrayBufferView;

/**
 * Clones a typed array or DataView over the clone of its buffer kept in `seen`, so views that share
 * a buffer, or a buffer sent beside a view of it, still share one after the call, as structured
 * clone keeps them. One that tracks a resizable buffer's length, made without a length, still does.
 */
function cloneArrayBufferView(view: ArrayBufferView, seen: WeakMap<object, unknown>): ArrayBufferView {
  const resizable = !types.isSharedArrayBuffer(view.buffer) && view.buffer.resizable;
  const tracks = resizable && tracksLength(view);
  const buffer = cloneRpcContainerDeep(view.buffer, seen) as ArrayBufferLike;
  let cloned: ArrayBufferView;
  if (types.isDataView(view)) {
    cloned = new DataView(buffer, view.byteOffset, tracks ? undefined : view.byteLength);
  } else {
    const TypedArray = (globalThis as unknown as Record<string, TypedArrayConstructor>)[
      typedArrayKind.call(view)
    ] as TypedArrayConstructor;
    const length = tracks ? undefined : (view as Uint8Array).length;
    cloned = new TypedArray(buffer, view.byteOffset, length);
  }
  seen.set(view, cloned);
  return cloned;
}

/**
 * Whether a view over a resizable ArrayBuffer tracks its length. A view doesn't say, so a copy of
 * it is grown by one element, which a tracking view takes in, or, with no room for one, shrunk by
 * one, which leaves a fixed view outside its buffer. Views that neither tells apart behave alike.
 * Copying one already outside its buffer throws DataCloneError, as structured clone does.
 */
function tracksLength(view: ArrayBufferView): boolean {
  const probe = structuredClone(view);
  const buffer = probe.buffer as ArrayBuffer;
  const step = types.isDataView(probe) ? 1 : (probe as Uint8Array).BYTES_PER_ELEMENT;
  const before = probe.byteLength;
  const room = Math.min(step, buffer.maxByteLength - buffer.byteLength);
  buffer.resize(buffer.byteLength + room);
  if (probe.byteLength !== before) {
    return true;
  }
  if (room === step || before === 0) {
    return false;
  }
  buffer.resize(probe.byteOffset + before - step);
  return !isOutOfBounds(probe);
}

/** Reading the bounds of a view outside its buffer throws a TypeError. */
function isOutOfBounds(view: ArrayBufferView): boolean {
  try {
    if (types.isDataView(view)) {
      void view.byteLength;
    } else {
      (view as Uint8Array).slice(0, 0);
    }
    return false;
  } catch {
    return true;
  }
}

function cloneRpcValue<T>(value: T): T {
  if (isCloneablePrimitive(value)) {
    return value;
  }
  if (typeof value === "symbol") {
    return structuredClone(value);
  }
  if (typeof value === "function") {
    return wrapRpcFunction(value as unknown as (...args: unknown[]) => unknown) as unknown as T;
  }

  const obj = value as unknown as object;
  if (isRpcPassthrough(obj)) {
    return value;
  }
  if (obj instanceof Headers) {
    return new Headers(obj) as unknown as T;
  }
  if (obj instanceof URL) {
    return new URL(obj.href) as unknown as T;
  }

  return cloneRpcContainerDeep(value, new WeakMap()) as T;
}

function hasPrototypeMethod(proto: unknown, prop: string): boolean {
  let current: unknown = proto;
  while (current !== null && current !== undefined && current !== Object.prototype) {
    const desc = Object.getOwnPropertyDescriptor(current, prop);
    if (desc !== undefined) {
      return typeof desc.value === "function";
    }
    current = Object.getPrototypeOf(current);
  }
  return false;
}

function parseEvictionMode(options: DurableObjectEvictionOptions | undefined): "hibernate" | "close" {
  if (options === undefined) {
    return "hibernate";
  }
  if (typeof options !== "object" || options === null) {
    throw new TypeError("Eviction options must be an object when specified.");
  }
  if (options.webSockets === undefined) {
    return "hibernate";
  }
  if (options.webSockets !== "hibernate" && options.webSockets !== "close") {
    throw new TypeError(
      `Invalid webSockets eviction mode ${JSON.stringify(options.webSockets)}: expected "hibernate" or "close".`,
    );
  }
  return options.webSockets;
}

function isRecordEntriesObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

// ---------------------------------------------------------------------------
// NodeDurableObjectIdImpl
// ---------------------------------------------------------------------------

export class NodeDurableObjectIdImpl implements NodeDurableObjectId {
  readonly #namespaceName: string;
  readonly #hex: string;
  readonly #name: string | undefined;

  constructor(namespaceName: string, hex: string, name?: string) {
    this.#namespaceName = namespaceName;
    this.#hex = hex;
    this.#name = name;
    doIdRegistry.set(this, {
      namespaceName,
      hex,
      name,
      prototype: Object.getPrototypeOf(this) as object,
    });
  }

  get name(): string | undefined {
    return this.#name;
  }

  toString(): string {
    return this.#hex;
  }

  equals(other: NodeDurableObjectId): boolean {
    const entry = getValidDoIdEntry(other);
    return (
      entry !== undefined &&
      this.#namespaceName === entry.namespaceName &&
      this.#hex === entry.hex
    );
  }
}

Object.defineProperty(NodeDurableObjectIdImpl.prototype, kDoIdBrand, {
  value: true,
  writable: false,
  enumerable: false,
  configurable: false,
});

// ---------------------------------------------------------------------------
// NodeDurableObjectStorageImpl
// ---------------------------------------------------------------------------

interface StorageInternalOptions {
  namespaceName: string;
  idHex: string;
  idName?: string;
  stateStore?: DurableObjectStateStore;
  createSqlStorage?: (id: string) => NodeSyncSqlStorage | undefined;
  onOperation: () => void;
  onMutate: () => void;
  onDeleteAll: () => void;
  onAlarmDue: () => void;
}

export class NodeDurableObjectStorageImpl implements NodeDurableObjectStorage {
  readonly #namespaceName: string;
  readonly #idHex: string;
  readonly #idName: string | undefined;
  readonly #stateStore: DurableObjectStateStore | undefined;
  readonly #createSqlStorage: ((id: string) => NodeSyncSqlStorage | undefined) | undefined;
  readonly #onOperation: () => void;
  readonly #onMutate: () => void;
  readonly #onDeleteAll: () => void;
  readonly #onAlarmDue: () => void;

  readonly #kv = new Map<string, unknown>();
  #alarmTime: number | null = null;
  #alarmGeneration = 0;
  #alarmTimer: ReturnType<typeof setTimeout> | null = null;
  #alarmClearTimer: typeof clearTimeout | null = null;
  #alarmScheduledAtNow = 0;
  #sqlStorage: NodeSyncSqlStorage | null | undefined = undefined;
  #unconfiguredSql: NodeSqlStorage | null = null;
  #stateStoreTail: Promise<void> | null = null;
  #disposed = false;

  constructor(options: StorageInternalOptions) {
    this.#namespaceName = options.namespaceName;
    this.#idHex = options.idHex;
    this.#idName = options.idName;
    this.#stateStore = options.stateStore;
    this.#createSqlStorage = options.createSqlStorage;
    this.#onOperation = options.onOperation;
    this.#onMutate = options.onMutate;
    this.#onDeleteAll = options.onDeleteAll;
    this.#onAlarmDue = options.onAlarmDue;

    if (this.#stateStore !== undefined) {
      const persisted = this.#stateStore.loadObject(this.#namespaceName, this.#idHex);
      for (const [key, value] of persisted.entries) {
        this.#kv.set(key, value);
      }
      this.#alarmTime = persisted.alarmTime;
      if (persisted.exists) {
        this.#onMutate();
      }
    }

    doStorageHooks.set(this, {
      hasAlarm: () => this.#hasAlarm(),
      claimAlarm: (requireDue) => this.#claimAlarm(requireDue),
      completeClaimedAlarm: (generation) => this.#completeClaimedAlarm(generation),
      rearmDueAlarmIfUnarmed: (useMinFloor) => this.#rearmDueAlarmIfUnarmed(useMinFloor),
      armRestoredAlarm: () => this.#armRestoredAlarm(),
      drainStateStore: () => this.#waitForStateStore(),
      dispose: () => this.#dispose(),
    });
  }

  async #waitForStateStore(): Promise<void> {
    while (this.#stateStoreTail !== null) {
      await this.#stateStoreTail;
    }
  }

  async #withStateStoreLock<T>(work: () => T | Promise<T>): Promise<T> {
    if (this.#stateStore === undefined) {
      return await work();
    }
    const previous = this.#stateStoreTail;
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#stateStoreTail = next;
    if (previous !== null) {
      await previous;
    }
    try {
      return await work();
    } finally {
      if (this.#stateStoreTail === next) {
        this.#stateStoreTail = null;
      }
      release();
    }
  }

  get<T = unknown>(key: string, options?: DurableObjectStorageOptions): Promise<T | undefined>;
  get<T = unknown>(keys: string[], options?: DurableObjectStorageOptions): Promise<Map<string, T>>;
  async get<T = unknown>(
    keyOrKeys: string | string[],
    _options?: DurableObjectStorageOptions,
  ): Promise<T | undefined | Map<string, T>> {
    this.#onOperation();
    if (this.#stateStoreTail !== null) {
      await this.#waitForStateStore();
    }
    if (typeof keyOrKeys === "string") {
      if (!this.#kv.has(keyOrKeys)) {
        return undefined;
      }
      return structuredClone(this.#kv.get(keyOrKeys)) as T;
    }

    if (Array.isArray(keyOrKeys)) {
      const seen = new Set<string>();
      const found: string[] = [];
      for (const key of keyOrKeys) {
        if (typeof key !== "string") {
          throw new TypeError("storage.get() keys must be strings.");
        }
        if (!seen.has(key)) {
          seen.add(key);
          if (this.#kv.has(key)) {
            found.push(key);
          }
        }
      }
      found.sort(compareStorageKeys);
      const result = new Map<string, T>();
      for (const key of found) {
        result.set(key, structuredClone(this.#kv.get(key)) as T);
      }
      return result;
    }

    throw new TypeError("storage.get() expects a string key or an array of string keys.");
  }

  put<T>(key: string, value: T, options?: DurableObjectStorageOptions): Promise<void>;
  put<T>(entries: Record<string, T>, options?: DurableObjectStorageOptions): Promise<void>;
  async put<T>(
    keyOrEntries: string | Record<string, T>,
    valueOrOptions?: T | DurableObjectStorageOptions,
    _options?: DurableObjectStorageOptions,
  ): Promise<void> {
    this.#onOperation();
    if (typeof keyOrEntries === "string") {
      const cloned = structuredClone(valueOrOptions);
      await this.#withStateStoreLock(async () => {
        if (this.#disposed) {
          throw new Error("Durable Object storage was disposed before write completed.");
        }
        if (this.#stateStore !== undefined) {
          const encoded = serializeDoKvValue(cloned);
          await this.#stateStore.putEntries(this.#namespaceName, this.#idHex, this.#idName, [
            [keyOrEntries, encoded],
          ]);
          if (this.#disposed) {
            throw new Error("Durable Object storage was disposed before write completed.");
          }
        }
        this.#kv.set(keyOrEntries, cloned);
        this.#onMutate();
      });
      return;
    }

    if (isRecordEntriesObject(keyOrEntries)) {
      const pairs: Array<[string, unknown]> = [];
      for (const [key, value] of Object.entries(keyOrEntries)) {
        pairs.push([key, structuredClone(value)]);
      }
      if (pairs.length === 0) {
        return;
      }
      await this.#withStateStoreLock(async () => {
        if (this.#disposed) {
          throw new Error("Durable Object storage was disposed before write completed.");
        }
        if (this.#stateStore !== undefined) {
          const encodedPairs: Array<readonly [string, Uint8Array]> = pairs.map(([key, value]) => [
            key,
            serializeDoKvValue(value),
          ]);
          await this.#stateStore.putEntries(
            this.#namespaceName,
            this.#idHex,
            this.#idName,
            encodedPairs,
          );
          if (this.#disposed) {
            throw new Error("Durable Object storage was disposed before write completed.");
          }
        }
        for (const [key, value] of pairs) {
          this.#kv.set(key, value);
        }
        this.#onMutate();
      });
      return;
    }

    throw new TypeError("storage.put() expects a (key, value) pair or an entries object.");
  }

  delete(key: string, options?: DurableObjectStorageOptions): Promise<boolean>;
  delete(keys: string[], options?: DurableObjectStorageOptions): Promise<number>;
  async delete(
    keyOrKeys: string | string[],
    _options?: DurableObjectStorageOptions,
  ): Promise<boolean | number> {
    this.#onOperation();
    if (typeof keyOrKeys === "string") {
      return await this.#withStateStoreLock(async () => {
        if (this.#disposed) {
          throw new Error("Durable Object storage was disposed before write completed.");
        }
        const existed = this.#kv.has(keyOrKeys);
        if (existed && this.#stateStore !== undefined) {
          await this.#stateStore.deleteKeys(this.#namespaceName, this.#idHex, [keyOrKeys]);
          if (this.#disposed) {
            throw new Error("Durable Object storage was disposed before write completed.");
          }
        }
        return this.#kv.delete(keyOrKeys);
      });
    }

    if (Array.isArray(keyOrKeys)) {
      for (const key of keyOrKeys) {
        if (typeof key !== "string") {
          throw new TypeError("storage.delete() keys must be strings.");
        }
      }
      return await this.#withStateStoreLock(async () => {
        if (this.#disposed) {
          throw new Error("Durable Object storage was disposed before write completed.");
        }
        const seen = new Set<string>();
        const keysToDelete: string[] = [];
        for (const key of keyOrKeys) {
          if (!seen.has(key) && this.#kv.has(key)) {
            seen.add(key);
            keysToDelete.push(key);
          }
        }
        if (keysToDelete.length > 0 && this.#stateStore !== undefined) {
          await this.#stateStore.deleteKeys(this.#namespaceName, this.#idHex, keysToDelete);
          if (this.#disposed) {
            throw new Error("Durable Object storage was disposed before write completed.");
          }
        }
        for (const key of keysToDelete) {
          this.#kv.delete(key);
        }
        return keysToDelete.length;
      });
    }

    throw new TypeError("storage.delete() expects a string key or an array of string keys.");
  }

  async list<T = unknown>(options?: DurableObjectListOptions): Promise<Map<string, T>> {
    this.#onOperation();
    if (options !== undefined && (typeof options !== "object" || options === null)) {
      throw new TypeError("storage.list() options must be an object when specified.");
    }

    const prefix = options?.prefix;
    const start = options?.start;
    const startAfter = options?.startAfter;
    const end = options?.end;
    const limit = options?.limit;
    const reverse = options?.reverse === true;

    if (start !== undefined && startAfter !== undefined) {
      throw new TypeError("Cannot specify both 'start' and 'startAfter' in storage.list().");
    }
    if (prefix !== undefined && typeof prefix !== "string") {
      throw new TypeError("storage.list() 'prefix' must be a string.");
    }
    if (start !== undefined && typeof start !== "string") {
      throw new TypeError("storage.list() 'start' must be a string.");
    }
    if (startAfter !== undefined && typeof startAfter !== "string") {
      throw new TypeError("storage.list() 'startAfter' must be a string.");
    }
    if (end !== undefined && typeof end !== "string") {
      throw new TypeError("storage.list() 'end' must be a string.");
    }
    if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0)) {
      throw new RangeError("storage.list() 'limit' must be a non-negative integer.");
    }

    if (this.#stateStoreTail !== null) {
      await this.#waitForStateStore();
    }

    // Apply all bounds in ascending UTF-8 bytewise space before reverse/limit.
    let keys: string[] = [];
    for (const key of this.#kv.keys()) {
      if (prefix !== undefined && !key.startsWith(prefix)) {
        continue;
      }
      if (start !== undefined && compareStorageKeys(key, start) < 0) {
        continue;
      }
      if (startAfter !== undefined && compareStorageKeys(key, startAfter) <= 0) {
        continue;
      }
      if (end !== undefined && compareStorageKeys(key, end) >= 0) {
        continue;
      }
      keys.push(key);
    }

    if (reverse) {
      keys.sort((a, b) => compareStorageKeys(b, a));
    } else {
      keys.sort(compareStorageKeys);
    }

    if (limit !== undefined) {
      keys = keys.slice(0, limit);
    }

    const result = new Map<string, T>();
    for (const key of keys) {
      result.set(key, structuredClone(this.#kv.get(key)) as T);
    }
    return result;
  }

  async deleteAll(_options?: DurableObjectStorageOptions): Promise<void> {
    this.#onOperation();
    await this.#withStateStoreLock(async () => {
      if (this.#disposed) {
        throw new Error("Durable Object storage was disposed before write completed.");
      }
      if (this.#stateStore !== undefined) {
        await this.#stateStore.deleteObject(this.#namespaceName, this.#idHex);
        if (this.#disposed) {
          throw new Error("Durable Object storage was disposed before write completed.");
        }
      }
      this.#alarmGeneration += 1;
      this.#kv.clear();
      this.#clearAlarmInternal();

      // Open SQL storage the object hasn't touched yet too: a database on disk keeps an earlier
      // run's rows.
      const sqlStorage = this.#getOptionalSqlStorage();
      if (sqlStorage !== null) {
        if (typeof sqlStorage.reset === "function") {
          sqlStorage.reset();
        } else {
          sqlStorage.close?.();
          this.#sqlStorage = undefined;
        }
      }

      this.#onDeleteAll();
    });
  }

  async getAlarm(_options?: DurableObjectStorageOptions): Promise<number | null> {
    this.#onOperation();
    if (this.#stateStoreTail !== null) {
      await this.#waitForStateStore();
    }
    return this.#alarmTime;
  }

  async setAlarm(
    scheduledTime: number | Date,
    _options?: DurableObjectStorageOptions,
  ): Promise<void> {
    this.#onOperation();
    let ms: number;
    if (types.isDate(scheduledTime)) {
      ms = Date.prototype.getTime.call(scheduledTime);
    } else if (typeof scheduledTime === "number") {
      ms = scheduledTime;
    } else {
      throw new TypeError("storage.setAlarm() expects a number or Date.");
    }

    if (!Number.isFinite(ms)) {
      throw new RangeError(
        `Invalid alarm scheduledTime: ${String(scheduledTime)}. Expected a finite positive timestamp.`,
      );
    }

    const targetMs = Math.trunc(ms);
    if (targetMs <= 0) {
      throw new RangeError(
        `Invalid alarm scheduledTime: ${String(scheduledTime)}. Expected a finite positive timestamp.`,
      );
    }

    await this.#withStateStoreLock(async () => {
      if (this.#disposed) {
        throw new Error("Durable Object storage was disposed before write completed.");
      }
      if (this.#stateStore !== undefined) {
        await this.#stateStore.setAlarm(this.#namespaceName, this.#idHex, this.#idName, targetMs);
        if (this.#disposed) {
          throw new Error("Durable Object storage was disposed before write completed.");
        }
      }
      this.#alarmGeneration += 1;
      this.#cancelAlarmTimer();
      this.#alarmTime = targetMs;
      this.#onMutate();

      this.#scheduleAlarmTimer(Math.max(MIN_ALARM_DELAY_MS, targetMs - alarmClockNow()));
    });
  }

  async deleteAlarm(_options?: DurableObjectStorageOptions): Promise<void> {
    this.#onOperation();
    await this.#withStateStoreLock(async () => {
      if (this.#disposed) {
        throw new Error("Durable Object storage was disposed before write completed.");
      }
      if (this.#stateStore !== undefined) {
        await this.#stateStore.setAlarm(this.#namespaceName, this.#idHex, this.#idName, null);
        if (this.#disposed) {
          throw new Error("Durable Object storage was disposed before write completed.");
        }
      }
      this.#alarmGeneration += 1;
      this.#clearAlarmInternal();
    });
  }

  async sync(): Promise<void> {
    if (this.#stateStoreTail !== null) {
      await this.#waitForStateStore();
    }
    return undefined;
  }

  get sql(): NodeSqlStorage {
    const sqlStorage = this.#getOptionalSqlStorage();
    if (sqlStorage !== null) {
      return sqlStorage;
    }
    if (this.#unconfiguredSql === null) {
      const namespaceName = this.#namespaceName;
      this.#unconfiguredSql = {
        exec() {
          throw new Error(
            `Durable Object SQL storage is not configured for namespace "${namespaceName}".`,
          );
        },
      };
    }
    return this.#unconfiguredSql;
  }

  transactionSync<T>(closure: () => T): T {
    const sqlStorage = this.#getOptionalSqlStorage();
    if (sqlStorage !== null) {
      return sqlStorage.transactionSync(closure);
    }
    return closure();
  }

  #hasAlarm(): boolean {
    return !this.#disposed && this.#alarmTime !== null;
  }

  #claimAlarm(requireDue: boolean): number | null {
    if (this.#disposed || this.#alarmTime === null) {
      return null;
    }
    if (requireDue && this.#alarmTime > alarmClockNow()) {
      if (this.#alarmTimer === null) {
        this.#scheduleAlarmTimer(
          Math.max(MIN_ALARM_DELAY_MS, this.#alarmTime - alarmClockNow()),
        );
      }
      return null;
    }
    this.#cancelAlarmTimer();
    this.#alarmTime = null;
    // Keep the alarm persisted until alarm() completes cleanly so a process stop
    // or failure mid-execution retries on the next restart.
    return this.#alarmGeneration;
  }

  async #completeClaimedAlarm(claimedGeneration: number): Promise<void> {
    await this.#withStateStoreLock(async () => {
      if (
        !this.#disposed &&
        this.#stateStore !== undefined &&
        this.#alarmGeneration === claimedGeneration
      ) {
        await this.#stateStore.setAlarm(this.#namespaceName, this.#idHex, this.#idName, null);
      }
    });
  }

  #rearmDueAlarmIfUnarmed(useMinFloor = false): void {
    if (this.#disposed || this.#alarmTime === null || this.#alarmTimer !== null) {
      return;
    }
    const remaining = this.#alarmTime - alarmClockNow();
    const delay = useMinFloor
      ? Math.max(FROZEN_CLOCK_REARM_MS, remaining)
      : Math.max(1, remaining);
    this.#scheduleAlarmTimer(delay);
  }

  #armRestoredAlarm(): void {
    if (this.#disposed || this.#alarmTime === null || this.#alarmTimer !== null) {
      return;
    }
    this.#scheduleAlarmTimer(Math.max(MIN_ALARM_DELAY_MS, this.#alarmTime - alarmClockNow()));
  }

  #dispose(): void {
    this.#disposed = true;
    this.#clearAlarmInternal();
    this.#kv.clear();
    if (this.#sqlStorage !== undefined && this.#sqlStorage !== null) {
      this.#sqlStorage.close?.();
    }
    this.#sqlStorage = null;
  }

  #getOptionalSqlStorage(): NodeSyncSqlStorage | null {
    if (this.#disposed) {
      return null;
    }
    if (this.#sqlStorage === undefined) {
      this.#sqlStorage = this.#createSqlStorage?.(this.#idHex) ?? null;
    }
    return this.#sqlStorage;
  }

  #cancelAlarmTimer(): void {
    if (this.#alarmTimer !== null) {
      const cancel = this.#alarmClearTimer ?? clearTimeout;
      cancel(this.#alarmTimer);
      this.#alarmTimer = null;
      this.#alarmClearTimer = null;
    }
  }

  #clearAlarmInternal(): void {
    this.#cancelAlarmTimer();
    this.#alarmTime = null;
  }

  #scheduleAlarmTimer(delayMs: number): void {
    this.#cancelAlarmTimer();
    if (this.#disposed || this.#alarmTime === null) {
      return;
    }
    this.#alarmScheduledAtNow = alarmClockNow();
    const clamped = Math.min(MAX_TIMEOUT_MS, Math.max(1, delayMs));
    const armSetTimeout = setTimeout;
    const armClearTimeout = clearTimeout;
    const timer = armSetTimeout(() => {
      heldInputGates.run(EMPTY_HELD_GATES, () => {
        if (this.#alarmTimer !== timer || this.#disposed || this.#alarmTime === null) {
          return;
        }
        this.#alarmTimer = null;
        this.#alarmClearTimer = null;

        // If this alarm was armed on native setTimeout and fake timers have since taken
        // over globalThis.setTimeout, re-arm onto the active fake setTimeout instead of
        // firing spontaneously on wall clock while fake timers are frozen.
        if (
          armSetTimeout === nativeClock.setTimeout &&
          globalThis.setTimeout !== nativeClock.setTimeout
        ) {
          this.#scheduleAlarmTimer(Math.max(1, this.#alarmTime - Date.now()));
          return;
        }

        const now = alarmClockNow();
        const remaining = this.#alarmTime - now;
        if (remaining > 0) {
          // Re-arm for long (>24.85d) chunks, early OS wakes, or frozen fake Date timers.
          const nextDelay =
            now <= this.#alarmScheduledAtNow
              ? Math.max(FROZEN_CLOCK_REARM_MS, remaining)
              : Math.max(1, remaining);
          this.#scheduleAlarmTimer(nextDelay);
          return;
        }
        this.#onAlarmDue();
      });
    }, clamped);
    this.#alarmTimer = timer;
    this.#alarmClearTimer = armClearTimeout;
    unrefTimer(timer);
  }
}

// ---------------------------------------------------------------------------
// NodeDurableObjectStateImpl
// ---------------------------------------------------------------------------

interface AcceptedSocketRecord {
  readonly ws: NodeWebSocketLike;
  readonly handle: WebSocketHibernationHandle;
  readonly tags: readonly string[];
  readonly tagSet: ReadonlySet<string>;
  autoResponseTimestamp: Date | null;
  dispatchQueue: Promise<void>;
  removed: boolean;
}

interface StateInternalOptions {
  id: NodeDurableObjectIdImpl;
  storage: NodeDurableObjectStorageImpl;
  enterInstance: <T>(
    invoke: (instance: NodeDurableObjectInstance) => T,
    shouldContinue?: () => boolean,
  ) => Promise<{ readonly value: T } | null>;
  onWaitUntil: (promise: Promise<unknown>) => void;
  onAbort: (reason?: string) => void;
}

export class NodeDurableObjectStateImpl implements NodeDurableObjectState {
  readonly id: NodeDurableObjectIdImpl;
  readonly storage: NodeDurableObjectStorageImpl;
  readonly #storage: NodeDurableObjectStorageImpl;

  readonly #enterInstance: <T>(
    invoke: (instance: NodeDurableObjectInstance) => T,
    shouldContinue?: () => boolean,
  ) => Promise<{ readonly value: T } | null>;
  readonly #onWaitUntil: (promise: Promise<unknown>) => void;
  readonly #onAbort: (reason?: string) => void;

  #gateTail: Promise<void> = Promise.resolve();
  #gatePending = 0;
  #gateGen = 0;
  #storageGateHeld = false;
  readonly #gateWaiters: Array<() => void> = [];
  readonly #gateChainReleases = new Set<() => void>();

  readonly #sockets = new Map<NodeWebSocketLike, AcceptedSocketRecord>();
  #autoResponse: NodeWebSocketRequestResponsePair | null = null;
  readonly #wsController: WebSocketHibernationController;
  #disposed = false;

  constructor(options: StateInternalOptions) {
    this.id = options.id;
    this.storage = options.storage;
    this.#storage = options.storage;
    this.#enterInstance = options.enterInstance;
    this.#onWaitUntil = options.onWaitUntil;
    this.#onAbort = options.onAbort;

    this.#wsController = {
      onMessage: (ws, data) => this.#handleSocketMessage(ws, data),
      onClose: (ws, code, reason, wasClean) => this.#handleSocketClose(ws, code, reason, wasClean),
      onError: (ws, error) => this.#handleSocketError(ws, error),
    };

    doStateHooks.set(this, {
      isInputGateBlocked: () => this.#isInputGateBlocked(),
      waitForInputGate: () => this.#waitForInputGate(),
      holdGateForStorage: () => this.#holdGateForStorage(),
      resetGate: () => this.#resetGate(),
      getSocketsSnapshot: () =>
        this.#sockets.size === 0 ? EMPTY_SOCKET_SET : new Set(this.#sockets.keys()),
      closeSocketsWithoutWake: (code, reason) => this.#closeSocketsWithoutWake(code, reason),
      closeSocketsAddedSinceWithoutWake: (existing, code, reason) =>
        this.#closeSocketsAddedSinceWithoutWake(existing, code, reason),
      dispose: () => this.#dispose(),
    });
  }

  waitUntil(promise: Promise<unknown>): void {
    this.#onWaitUntil(promise);
  }

  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    if (typeof callback !== "function") {
      return Promise.reject(new TypeError("blockConcurrencyWhile() expects a callback function."));
    }

    const gen = this.#gateGen;
    const currentHeld = heldInputGates.getStore();
    const held = currentHeld?.get(this);
    if (held !== undefined && held.active && held.gen === gen) {
      // Nested blockConcurrencyWhile on this same DO runs directly without
      // waiting on #gateTail so it cannot self-deadlock, while retaining its own
      // active token and sharing the outer GateSlot so sibling blocks wait until
      // all nested blocks settle.
      held.slot.pendingCount += 1;
      this.#gatePending += 1;

      const nestedHeld = new Map<object, HeldGateToken>();
      if (currentHeld !== undefined) {
        for (const [stateObj, existingToken] of currentHeld.entries()) {
          if (existingToken.active) {
            nestedHeld.set(stateObj, existingToken);
          }
        }
      }
      const nestedToken: HeldGateToken = { gen, active: true, slot: held.slot };
      nestedHeld.set(this, nestedToken);

      return this.#markHandled(
        (async () => {
          try {
            return await heldInputGates.run(nestedHeld, () => callback());
          } catch (error) {
            this.#resetAfterFailedBlock(gen, error);
            throw error;
          } finally {
            nestedToken.active = false;
            held.slot.pendingCount -= 1;
            if (held.slot.pendingCount === 0) {
              held.slot.releaseChain();
            }
            if (this.#gateGen === gen) {
              this.#gatePending -= 1;
              this.#releaseGateWaiters();
            }
          }
        })(),
      );
    }

    // Increment synchronously so external calls arriving right after return wait.
    this.#gatePending += 1;
    const prev = this.#gateTail;
    let releaseChain: () => void = () => {};
    this.#gateTail = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });
    let released = false;
    const releaseOnce = (): void => {
      if (released) {
        return;
      }
      released = true;
      this.#gateChainReleases.delete(releaseOnce);
      releaseChain();
    };
    this.#gateChainReleases.add(releaseOnce);

    // Preserve only currently-active outer DO gates for outbound DO-to-DO calls while adding `this`.
    const nextHeld = new Map<object, HeldGateToken>();
    if (currentHeld !== undefined) {
      for (const [stateObj, existingToken] of currentHeld.entries()) {
        if (existingToken.active) {
          nextHeld.set(stateObj, existingToken);
        }
      }
    }
    const slot: GateSlot = { pendingCount: 1, releaseChain: releaseOnce };
    const token: HeldGateToken = { gen, active: false, slot };
    nextHeld.set(this, token);

    return this.#markHandled(
      prev.then(async () => {
        try {
          if (this.#gateGen !== gen || this.#disposed) {
            return undefined as T;
          }
          token.active = true;
          return await heldInputGates.run(nextHeld, () => callback());
        } catch (error) {
          this.#resetAfterFailedBlock(gen, error);
          throw error;
        } finally {
          token.active = false;
          slot.pendingCount -= 1;
          if (slot.pendingCount === 0) {
            slot.releaseChain();
          }
          if (this.#gateGen === gen) {
            this.#gatePending -= 1;
            this.#releaseGateWaiters();
          }
        }
      }),
    );
  }

  /**
   * Cloudflare terminates and resets an object whose blockConcurrencyWhile() callback throws, so
   * the calls it held fail rather than enter an instance that never finished starting, and the
   * next call constructs it afresh.
   */
  #resetAfterFailedBlock(gen: number, error: unknown): void {
    if (this.#gateGen === gen && !this.#disposed) {
      this.#onAbort(`blockConcurrencyWhile() callback threw: ${describeError(error)}`);
    }
  }

  /**
   * A caller that awaits the block still sees its rejection, but one that doesn't, like a
   * constructor's `void ctx.blockConcurrencyWhile(...)`, mustn't take Node down with an unhandled
   * rejection: workerd only logs it, and the reset above already failed the calls it held.
   */
  #markHandled<T>(promise: Promise<T>): Promise<T> {
    suppressPromiseRejection(promise);
    return promise;
  }

  acceptWebSocket(ws: NodeWebSocketLike, tags?: string[]): void {
    if (this.#disposed) {
      throw new Error("Cannot accept a WebSocket on a disposed Durable Object.");
    }
    if (!isNodeWebSocket(ws)) {
      throw new TypeError("Expected a NodeWebSocket created by WebSocketPair.");
    }
    if (ws.readyState === 3) {
      throw new TypeError("Cannot accept a closed WebSocket.");
    }

    const tagSet = new Set<string>();
    const uniqueTags: string[] = [];
    if (tags !== undefined) {
      if (!Array.isArray(tags)) {
        throw new TypeError("WebSocket tags must be an array of strings.");
      }
      if (tags.length > MAX_WS_TAGS) {
        throw new TypeError(`A WebSocket cannot have more than ${MAX_WS_TAGS} tags.`);
      }
      for (const raw of tags) {
        const tag = `${raw}`;
        if (tag.length > MAX_WS_TAG_LENGTH) {
          throw new TypeError(
            `WebSocket tag length cannot exceed ${MAX_WS_TAG_LENGTH} characters.`,
          );
        }
        if (!tagSet.has(tag)) {
          tagSet.add(tag);
          uniqueTags.push(tag);
        }
      }
    }

    const handle = attachWebSocketController(ws, this.#wsController);
    this.#sockets.set(ws, {
      ws,
      handle,
      tags: uniqueTags,
      tagSet,
      autoResponseTimestamp: null,
      dispatchQueue: Promise.resolve(),
      removed: false,
    });
  }

  getWebSockets(tag?: string): NodeWebSocketLike[] {
    if (tag === undefined) {
      return [...this.#sockets.keys()];
    }
    const matched: NodeWebSocketLike[] = [];
    for (const record of this.#sockets.values()) {
      if (record.tagSet.has(tag)) {
        matched.push(record.ws);
      }
    }
    return matched;
  }

  setWebSocketAutoResponse(maybeReqResp?: WebSocketRequestResponsePairLike): void {
    if (maybeReqResp === undefined) {
      this.#autoResponse = null;
      return;
    }
    if (
      typeof maybeReqResp !== "object" ||
      maybeReqResp === null ||
      typeof maybeReqResp.request !== "string" ||
      typeof maybeReqResp.response !== "string"
    ) {
      throw new TypeError(
        "setWebSocketAutoResponse() expects a WebSocketRequestResponsePair or undefined.",
      );
    }
    this.#autoResponse = new NodeWebSocketRequestResponsePair(
      maybeReqResp.request,
      maybeReqResp.response,
    );
  }

  getWebSocketAutoResponse(): WebSocketRequestResponsePairLike | null {
    return this.#autoResponse;
  }

  getWebSocketAutoResponseTimestamp(ws: NodeWebSocketLike): Date | null {
    const ts = this.#sockets.get(ws)?.autoResponseTimestamp ?? null;
    return ts === null ? null : new Date(ts.getTime());
  }

  getTags(ws: NodeWebSocketLike): string[] {
    const record = this.#sockets.get(ws);
    return record ? [...record.tags] : [];
  }

  abort(reason?: string): void {
    this.#onAbort(reason);
  }

  #isInputGateBlocked(): boolean {
    const held = heldInputGates.getStore()?.get(this);
    if (held !== undefined && held.active && held.gen === this.#gateGen) {
      return false;
    }
    return (this.#gatePending > 0 || this.#storageGateHeld) && !this.#disposed;
  }

  /**
   * Cloudflare's input gate keeps other calls out of an object while it awaits storage, so a
   * read-modify-write across `await storage.get()` and `storage.put()` can't interleave with
   * another call. Storage here answers at once, so an operation closes the gate until the
   * JavaScript it lets continue has run: the event loop's next turn.
   */
  #holdGateForStorage(): void {
    if (this.#storageGateHeld || this.#disposed) {
      return;
    }
    this.#storageGateHeld = true;
    nativeClock.setImmediate(() => {
      this.#storageGateHeld = false;
      this.#releaseGateWaiters();
    });
  }

  async #waitForInputGate(): Promise<void> {
    while (this.#isInputGateBlocked()) {
      await new Promise<void>((resolve) => {
        this.#gateWaiters.push(resolve);
      });
    }
  }

  #resetGate(): void {
    this.#gateGen += 1;
    this.#gatePending = 0;
    this.#gateTail = Promise.resolve();
    if (this.#gateChainReleases.size > 0) {
      const releases = [...this.#gateChainReleases];
      this.#gateChainReleases.clear();
      for (const release of releases) {
        release();
      }
    }
    this.#releaseGateWaiters();
  }

  #closeSocketsWithoutWake(code: number, reason: string): void {
    if (this.#sockets.size === 0) {
      return;
    }
    const entries = [...this.#sockets.values()];
    for (const entry of entries) {
      entry.removed = true;
    }
    this.#sockets.clear();
    for (const entry of entries) {
      try {
        entry.handle.simulateAbnormalClose(code, reason);
      } catch {
        // Ignore sockets that were already disposed.
      }
    }
  }

  #closeSocketsAddedSinceWithoutWake(
    existing: ReadonlySet<NodeWebSocketLike>,
    code: number,
    reason: string,
  ): void {
    if (this.#sockets.size === 0) {
      return;
    }
    const added: AcceptedSocketRecord[] = [];
    for (const entry of this.#sockets.values()) {
      if (!existing.has(entry.ws)) {
        added.push(entry);
      }
    }
    if (added.length === 0) {
      return;
    }
    for (const entry of added) {
      entry.removed = true;
      this.#sockets.delete(entry.ws);
    }
    for (const entry of added) {
      try {
        entry.handle.simulateAbnormalClose(code, reason);
      } catch {
        // Ignore sockets that were already disposed.
      }
    }
  }

  #dispose(): void {
    this.#disposed = true;
    this.#resetGate();

    const entries = [...this.#sockets.values()];
    for (const entry of entries) {
      entry.removed = true;
    }
    this.#sockets.clear();
    for (const entry of entries) {
      try {
        entry.handle.dispose();
      } catch {
        // Ignore sockets that were already disposed.
      }
    }

    this.#autoResponse = null;
    getStorageHooks(this.#storage).dispose();
  }

  #releaseGateWaiters(): void {
    if (
      ((this.#gatePending !== 0 || this.#storageGateHeld) && !this.#disposed) ||
      this.#gateWaiters.length === 0
    ) {
      return;
    }
    const waiters = this.#gateWaiters.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  }

  #handleSocketMessage(ws: NodeWebSocketLike, data: string | ArrayBuffer): void {
    const record = this.#sockets.get(ws);
    if (!record || record.removed || this.#disposed) {
      return;
    }

    if (
      typeof data === "string" &&
      this.#autoResponse !== null &&
      data === this.#autoResponse.request
    ) {
      if (ws.readyState === 1) {
        record.autoResponseTimestamp = new Date(Date.now());
        try {
          ws.send(this.#autoResponse.response);
        } catch {
          // Socket closed concurrently.
        }
      }
      return;
    }

    this.#enqueueSocketEvent(record, "message", (instance) =>
      instance.webSocketMessage?.(ws, data),
    );
  }

  #handleSocketClose(
    ws: NodeWebSocketLike,
    code: number,
    reason: string,
    wasClean: boolean,
  ): void {
    const record = this.#sockets.get(ws);
    if (!record || record.removed || this.#disposed) {
      return;
    }

    let finalized = false;
    const finalizeClose = (): void => {
      if (finalized) {
        return;
      }
      finalized = true;
      if (!this.#disposed && ws.readyState === 2) {
        try {
          const echoCode = isValidEchoCloseCode(code) ? code : 1000;
          ws.close(echoCode, reason);
        } catch {
          try {
            ws.close(1000);
          } catch {
            // Ignore if already closed or disposed.
          }
        }
      }
      record.removed = true;
      this.#sockets.delete(ws);
    };

    this.#enqueueSocketEvent(
      record,
      "close",
      (instance) => instance.webSocketClose?.(ws, code, reason, wasClean),
      finalizeClose,
    );
  }

  #handleSocketError(ws: NodeWebSocketLike, error: unknown): void {
    const record = this.#sockets.get(ws);
    if (!record || record.removed || this.#disposed) {
      return;
    }

    this.#enqueueSocketEvent(record, "error", (instance) => instance.webSocketError?.(ws, error));
  }

  /**
   * Serializes per-socket wake + `blockConcurrencyWhile` gate + synchronous handler entry
   * WITHOUT awaiting the handler's returned promise, preserving strict FIFO entry while
   * allowing concurrent async handlers on the same socket (matching Cloudflare workerd).
   */
  #enqueueSocketEvent(
    record: AcceptedSocketRecord,
    kind: "message" | "close" | "error",
    invoke: (instance: NodeDurableObjectInstance) => void | Promise<void>,
    onCloseFinalize?: () => void,
  ): void {
    const finalize = (): void => {
      if (kind === "close") {
        onCloseFinalize?.();
      }
    };

    const step = (): Promise<void> =>
      heldInputGates.run(EMPTY_HELD_GATES, async () => {
        if (this.#disposed || record.removed) {
          finalize();
          return;
        }

        const entry = await this.#enterInstance(
          (instance) => {
            if (this.#disposed || record.removed) {
              finalize();
              return;
            }

            let result: void | Promise<void>;
            try {
              result = invoke(instance);
            } catch {
              finalize();
              return;
            }

            if (types.isPromise(result)) {
              try {
                Promise.prototype.then.call(result, finalize, finalize);
              } catch {
                suppressPromiseRejection(result);
                finalize();
              }
              return;
            }

            let isThenable = false;
            if (
              result !== undefined &&
              result !== null &&
              (typeof result === "object" || typeof result === "function")
            ) {
              try {
                isThenable = typeof (result as PromiseLike<void>).then === "function";
              } catch {
                finalize();
                return;
              }
            }

            if (isThenable) {
              try {
                Promise.prototype.then.call(Promise.resolve(result), finalize, finalize);
              } catch {
                finalize();
              }
            } else {
              finalize();
            }
          },
          () => !this.#disposed && !record.removed,
        );

        if (entry === null) {
          finalize();
        }
      });

    record.dispatchQueue = record.dispatchQueue.then(step, step).then(
      () => undefined,
      () => {
        finalize();
      },
    );
  }
}

// ---------------------------------------------------------------------------
// Internal namespace & per-DO record management
// ---------------------------------------------------------------------------

type NamespaceExecutionWrapper = <T>(fn: () => T) => T;

interface NamespaceState {
  readonly name: string;
  readonly getPrototype: () => unknown;
  readonly instantiate: (state: NodeDurableObjectState) => object;
  readonly createSqlStorage: ((id: string) => NodeSyncSqlStorage | undefined) | undefined;
  readonly onWaitUntil: ((promise: Promise<unknown>) => void) | undefined;
  readonly isShuttingDown: (() => boolean) | undefined;
  readonly waitUntilTracker: WaitUntilTracker;
  readonly records: Map<string, DurableObjectRecord>;
  stateStore: DurableObjectStateStore | undefined;
  wrapExecution: NamespaceExecutionWrapper | undefined;
  disposed: boolean;
  resetInFlight: Promise<void> | null;
  disposePromise: Promise<void> | null;
}

type ConstructionOutcome =
  | { readonly status: "ready" }
  | { readonly status: "evicted" }
  | { readonly status: "aborted" }
  | { readonly status: "disposed" }
  | { readonly status: "threw"; readonly error: unknown };

class DurableObjectRecord {
  readonly namespace: NamespaceState;
  readonly idHex: string;
  readonly state: NodeDurableObjectStateImpl;
  readonly #storageHooks: DoStorageHooks;
  readonly #stateHooks: DoStateHooks;

  instance: object | null = null;
  listed = false;
  disposed = false;
  #abortCount = 0;
  #evictCount = 0;
  #lastAbortReason = "Aborted";
  #lastEvictCloseReason: string | null = null;
  #activeAlarmToken: symbol | null = null;
  #constructing: {
    readonly beforeCreateAbort: number;
    readonly done: Promise<ConstructionOutcome>;
  } | null = null;

  get isAlarmRunning(): boolean {
    return this.#activeAlarmToken !== null;
  }

  get hasAlarm(): boolean {
    return this.#storageHooks.hasAlarm();
  }

  armRestoredAlarm(): void {
    if (!this.disposed && !this.namespace.disposed) {
      this.#storageHooks.armRestoredAlarm();
    }
  }

  get #isAlarmRunning(): boolean {
    return this.#activeAlarmToken !== null;
  }

  constructor(namespace: NamespaceState, id: NodeDurableObjectIdImpl, idHex: string) {
    this.namespace = namespace;
    this.idHex = idHex;

    const storage = new NodeDurableObjectStorageImpl({
      namespaceName: namespace.name,
      idHex: this.idHex,
      ...(id.name !== undefined ? { idName: id.name } : {}),
      ...(namespace.stateStore !== undefined ? { stateStore: namespace.stateStore } : {}),
      createSqlStorage: namespace.createSqlStorage,
      onOperation: () => {
        this.#stateHooks.holdGateForStorage();
      },
      onMutate: () => {
        if (!this.disposed) {
          this.listed = true;
        }
      },
      onDeleteAll: () => {
        this.listed = false;
      },
      onAlarmDue: () => {
        this.#handleAlarmDue();
      },
    });
    this.#storageHooks = getStorageHooks(storage);

    this.state = new NodeDurableObjectStateImpl({
      id,
      storage,
      enterInstance: (invoke, shouldContinue) => {
        const wrappedInvoke = (instance: object) => invoke(instance as NodeDurableObjectInstance);
        return shouldContinue !== undefined
          ? this.enterInstance(wrappedInvoke, shouldContinue)
          : this.enterInstance(wrappedInvoke);
      },
      onWaitUntil: (promise) => {
        if (this.disposed || namespace.disposed) {
          suppressPromiseRejection(promise);
          return;
        }
        namespace.waitUntilTracker.track(promise);
        namespace.onWaitUntil?.(promise);
      },
      onAbort: (reason) => {
        this.abort(reason);
      },
    });
    this.#stateHooks = getStateHooks(this.state);
  }

  enterInstance<T>(invoke: (instance: object) => T): Promise<{ readonly value: T }>;
  enterInstance<T>(
    invoke: (instance: object) => T,
    shouldContinue: () => boolean,
  ): Promise<{ readonly value: T } | null>;
  async enterInstance<T>(
    invoke: (instance: object) => T,
    shouldContinue?: () => boolean,
  ): Promise<{ readonly value: T } | null> {
    const startAbortCount =
      this.#constructing !== null ? this.#constructing.beforeCreateAbort : this.#abortCount;

    while (true) {
      if (shouldContinue !== undefined && !shouldContinue()) {
        return null;
      }
      if (this.disposed || this.namespace.disposed) {
        throw new Error(`Durable Object namespace "${this.namespace.name}" has been disposed.`);
      }
      if (this.#abortCount !== startAbortCount) {
        throw new Error(
          `Durable Object "${this.namespace.name}" aborted: ${this.#lastAbortReason}`,
        );
      }

      if (this.instance === null && this.#constructing !== null) {
        const outcome = await this.#constructing.done;
        if (outcome.status === "aborted" || this.#abortCount !== startAbortCount) {
          throw new Error(
            `Durable Object "${this.namespace.name}" aborted: ${this.#lastAbortReason}`,
          );
        }
        if (outcome.status === "disposed" || this.disposed || this.namespace.disposed) {
          throw new Error(`Durable Object namespace "${this.namespace.name}" has been disposed.`);
        }
        if (outcome.status === "threw") {
          throw outcome.error;
        }
        if (shouldContinue !== undefined && !shouldContinue()) {
          return null;
        }
        continue;
      }

      if (this.instance === null) {
        const beforeCreateAbort = this.#abortCount;
        const beforeCreateEvict = this.#evictCount;
        const existingSockets = this.#stateHooks.getSocketsSnapshot();
        let finishCtor!: (outcome: ConstructionOutcome) => void;
        const done = new Promise<ConstructionOutcome>((resolve) => {
          finishCtor = resolve;
        });
        this.#constructing = { beforeCreateAbort, done };
        let outcome: ConstructionOutcome = { status: "ready" };
        try {
          let created: object;
          try {
            const wrap = this.namespace.wrapExecution;
            created =
              wrap !== undefined
                ? wrap(() => this.namespace.instantiate(this.state))
                : this.namespace.instantiate(this.state);
          } catch (error) {
            this.instance = null;
            outcome = { status: "threw", error };
            this.#stateHooks.resetGate();
            if (this.#abortCount !== beforeCreateAbort) {
              this.#stateHooks.closeSocketsWithoutWake(1006, this.#lastAbortReason);
            } else if (
              this.#evictCount !== beforeCreateEvict &&
              this.#lastEvictCloseReason !== null
            ) {
              this.#stateHooks.closeSocketsWithoutWake(1006, this.#lastEvictCloseReason);
            } else {
              this.#stateHooks.closeSocketsAddedSinceWithoutWake(
                existingSockets,
                1006,
                "Durable Object constructor threw",
              );
            }
            throw error;
          }

          if (this.#abortCount !== beforeCreateAbort) {
            this.instance = null;
            outcome = { status: "aborted" };
            this.#stateHooks.resetGate();
            this.#stateHooks.closeSocketsWithoutWake(1006, this.#lastAbortReason);
            throw new Error(
              `Durable Object "${this.namespace.name}" aborted: ${this.#lastAbortReason}`,
            );
          }
          if (this.disposed || this.namespace.disposed) {
            this.instance = null;
            outcome = { status: "disposed" };
            this.#stateHooks.resetGate();
            throw new Error(`Durable Object namespace "${this.namespace.name}" has been disposed.`);
          }
          if (this.#evictCount !== beforeCreateEvict) {
            this.instance = null;
            outcome = { status: "evicted" };
            this.#stateHooks.resetGate();
            if (this.#lastEvictCloseReason !== null) {
              this.#stateHooks.closeSocketsWithoutWake(1006, this.#lastEvictCloseReason);
            }
            continue;
          }
          this.instance = created;
          outcome = { status: "ready" };
        } finally {
          this.#constructing = null;
          finishCtor(outcome);
        }
      }

      const candidate = this.instance;
      const beforeWaitEvict = this.#evictCount;
      this.listed = true;
      await this.#stateHooks.waitForInputGate();

      if (this.#abortCount !== startAbortCount) {
        throw new Error(
          `Durable Object "${this.namespace.name}" aborted: ${this.#lastAbortReason}`,
        );
      }
      if (shouldContinue !== undefined && !shouldContinue()) {
        return null;
      }
      if (this.disposed || this.namespace.disposed) {
        throw new Error(`Durable Object namespace "${this.namespace.name}" has been disposed.`);
      }
      if (
        this.instance === null ||
        this.instance !== candidate ||
        this.#evictCount !== beforeWaitEvict ||
        this.#stateHooks.isInputGateBlocked()
      ) {
        continue;
      }
      // Return a non-thenable wrapper so Promises returned by invoke() are never auto-unwrapped
      // before callers control awaiting vs non-blocking dispatch.
      const wrap = this.namespace.wrapExecution;
      const targetInstance = this.instance;
      const value =
        wrap !== undefined ? wrap(() => invoke(targetInstance)) : invoke(targetInstance);
      return { value };
    }
  }

  abort(reason?: string): void {
    if (this.disposed) {
      return;
    }
    this.#abortCount += 1;
    this.#lastAbortReason = reason === undefined ? "Aborted" : String(reason);
    this.instance = null;
    const wasAlarmRunning = this.#activeAlarmToken !== null;
    this.#activeAlarmToken = null;
    this.#stateHooks.resetGate();
    this.#stateHooks.closeSocketsWithoutWake(1006, this.#lastAbortReason);
    if (wasAlarmRunning && !this.disposed && !this.namespace.disposed) {
      this.#storageHooks.rearmDueAlarmIfUnarmed();
    }
  }

  evict(mode: "hibernate" | "close", closeReason = "Durable Object evicted"): void {
    if (this.disposed) {
      return;
    }
    this.#evictCount += 1;
    this.#lastEvictCloseReason = mode === "close" ? closeReason : null;
    this.instance = null;
    const wasAlarmRunning = this.#activeAlarmToken !== null;
    this.#activeAlarmToken = null;
    this.#stateHooks.resetGate();
    if (mode === "close") {
      this.#stateHooks.closeSocketsWithoutWake(1006, closeReason);
    }
    if (wasAlarmRunning && !this.disposed && !this.namespace.disposed) {
      this.#storageHooks.rearmDueAlarmIfUnarmed();
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.instance = null;
    this.listed = false;
    this.#activeAlarmToken = null;
    this.#stateHooks.dispose();
  }

  drainStateStore(): Promise<void> {
    return this.#storageHooks.drainStateStore();
  }

  async #runAlarmInternal(requireDue: boolean): Promise<boolean> {
    const entry = await this.enterInstance<{
      readonly token: symbol;
      readonly claimedGeneration: number;
      readonly raw: void | Promise<void>;
    } | null>(
      (rawInstance) => {
        if (this.disposed || this.namespace.disposed || this.#isAlarmRunning) {
          return null;
        }
        const claimedGeneration = this.#storageHooks.claimAlarm(requireDue);
        if (claimedGeneration === null) {
          return null;
        }
        const token = Symbol("alarm-run");
        this.#activeAlarmToken = token;
        try {
          const raw = (rawInstance as NodeDurableObjectInstance).alarm?.();
          return { token, claimedGeneration, raw };
        } catch (error) {
          if (this.#activeAlarmToken === token) {
            this.#activeAlarmToken = null;
          }
          if (!this.disposed && !this.namespace.disposed && this.#activeAlarmToken === null) {
            this.#storageHooks.rearmDueAlarmIfUnarmed();
          }
          throw error;
        }
      },
      () =>
        !this.disposed &&
        !this.namespace.disposed &&
        !this.#isAlarmRunning &&
        this.#storageHooks.hasAlarm(),
    );

    if (entry === null || entry.value === null) {
      return false;
    }

    const { token, claimedGeneration, raw } = entry.value;
    try {
      await raw;
      if (!this.disposed && !this.namespace.disposed && this.#activeAlarmToken === token) {
        await this.#storageHooks.completeClaimedAlarm(claimedGeneration);
      }
    } finally {
      if (this.#activeAlarmToken === token) {
        this.#activeAlarmToken = null;
      }
      if (!this.disposed && !this.namespace.disposed && this.#activeAlarmToken === null) {
        this.#storageHooks.rearmDueAlarmIfUnarmed();
      }
    }
    return true;
  }

  async runAlarm(): Promise<boolean> {
    if (
      this.disposed ||
      this.namespace.disposed ||
      this.#isAlarmRunning ||
      !this.#storageHooks.hasAlarm()
    ) {
      return false;
    }
    return await this.#runAlarmInternal(false);
  }

  #handleAlarmDue(): void {
    if (this.disposed || this.namespace.disposed || this.#isAlarmRunning) {
      return;
    }
    heldInputGates.run(EMPTY_HELD_GATES, () => {
      void (async () => {
        const hadInstanceBeforeWait = this.instance !== null;
        const abortCountBefore = this.#abortCount;
        try {
          await this.#runAlarmInternal(true);
        } catch {
          if (
            hadInstanceBeforeWait &&
            this.#abortCount !== abortCountBefore &&
            !this.disposed &&
            !this.namespace.disposed &&
            this.#activeAlarmToken === null
          ) {
            this.#storageHooks.rearmDueAlarmIfUnarmed(true);
          }
          // Background timer errors are safely absorbed without console.error or unhandledRejection.
        }
      })();
    });
  }
}

// WeakMap-backed namespace state keeps class NodeDurableObjectNamespace free of
// private/protected fields so it stays bidirectionally structurally identical to
// the interface NodeDurableObjectNamespace in types.ts.
function getNamespaceStates(): WeakMap<object, NamespaceState> {
  const g = globalThis as unknown as Record<symbol, WeakMap<object, NamespaceState> | undefined>;
  let map = g[DO_NAMESPACE_STATES_KEY];
  if (map === undefined) {
    map = new WeakMap<object, NamespaceState>();
    g[DO_NAMESPACE_STATES_KEY] = map;
  }
  return map;
}

const namespaceStates = getNamespaceStates();

interface StubEntry {
  readonly namespace: NamespaceState;
  readonly hex: string;
  readonly name: string | undefined;
}

function getStubRegistry(): WeakMap<object, StubEntry> {
  const g = globalThis as unknown as Record<symbol, WeakMap<object, StubEntry> | undefined>;
  let map = g[DO_STUB_REGISTRY_KEY];
  if (map === undefined) {
    map = new WeakMap<object, StubEntry>();
    g[DO_STUB_REGISTRY_KEY] = map;
  }
  return map;
}

const stubRegistry = getStubRegistry();

function getNamespaceState(namespace: NodeDurableObjectNamespace<object, unknown>): NamespaceState {
  const state = namespaceStates.get(namespace);
  if (!state) {
    throw new TypeError("Invalid NodeDurableObjectNamespace instance.");
  }
  return state;
}

async function waitForNamespaceReset(state: NamespaceState): Promise<void> {
  while (state.resetInFlight !== null) {
    await state.resetInFlight.catch(() => {});
  }
}

function getOrCreateRecord(
  state: NamespaceState,
  hex: string,
  name: string | undefined,
): DurableObjectRecord {
  if (state.disposed) {
    throw new Error(`Durable Object namespace "${state.name}" has been disposed.`);
  }
  if (state.resetInFlight !== null) {
    throw new Error(`Durable Object namespace "${state.name}" is resetting.`);
  }
  let record = state.records.get(hex);
  if (!record) {
    const canonicalId = new NodeDurableObjectIdImpl(state.name, hex, name);
    record = new DurableObjectRecord(state, canonicalId, hex);
    state.records.set(hex, record);
  }
  return record;
}

function resolveStub(stub: unknown, fnName: string): StubEntry {
  if (typeof stub !== "object" || stub === null) {
    throw new TypeError(
      `Failed to execute '${fnName}': parameter 1 is not a NodeDurableObjectStub.`,
    );
  }
  const entry = stubRegistry.get(stub);
  if (!entry) {
    throw new TypeError(
      `Failed to execute '${fnName}': parameter 1 is not a NodeDurableObjectStub.`,
    );
  }
  return entry;
}

function createStub<TInstance extends object>(
  namespace: NamespaceState,
  hex: string,
  name: string | undefined,
): NodeDurableObjectRpcStub<TInstance> {
  const stubId = new NodeDurableObjectIdImpl(namespace.name, hex, name);
  const rpcWrappers = new Map<string, (...args: unknown[]) => Promise<unknown>>();

  const boundFetch = async (
    input: Request | URL | string,
    init?: RequestInit,
  ): Promise<Response> => {
    const request =
      isRequestInstance(input) && init === undefined ? input : new Request(input, init);
    if (namespace.resetInFlight !== null) {
      await waitForNamespaceReset(namespace);
    }
    const record = getOrCreateRecord(namespace, hex, name);
    const entry = await record.enterInstance((rawInstance) => {
      const instance = rawInstance as NodeDurableObjectInstance;
      const fetchFn = instance.fetch;
      if (typeof fetchFn !== "function") {
        throw new TypeError(
          `Durable Object "${namespace.name}" does not implement a fetch() method.`,
        );
      }
      return fetchFn.call(instance, request);
    });
    return await entry.value;
  };

  const target: Record<PropertyKey, unknown> = {};
  Object.defineProperties(target, {
    id: { value: stubId, writable: false, enumerable: true, configurable: false },
    name: { value: name, writable: false, enumerable: true, configurable: false },
    fetch: { value: boundFetch, writable: false, enumerable: true, configurable: false },
    [Symbol.toStringTag]: {
      value: "DurableObjectStub",
      writable: false,
      enumerable: false,
      configurable: true,
    },
  });
  Object.freeze(target);

  const proxy = new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === "id") {
        return stubId;
      }
      if (prop === "name") {
        return name;
      }
      if (prop === "fetch") {
        return boundFetch;
      }
      if (typeof prop === "symbol") {
        return Reflect.get(t, prop, receiver);
      }
      if (BLOCKED_RPC_KEYS.has(prop)) {
        return undefined;
      }
      if (prop in Object.prototype) {
        return Reflect.get(t, prop, receiver);
      }
      if (!hasPrototypeMethod(namespace.getPrototype(), prop)) {
        return undefined;
      }

      let wrapper = rpcWrappers.get(prop);
      if (wrapper === undefined) {
        wrapper = async (...args: unknown[]): Promise<unknown> => {
          const clonedArgs = args.map((arg) => cloneRpcValue(arg));
          if (namespace.resetInFlight !== null) {
            await waitForNamespaceReset(namespace);
          }
          const record = getOrCreateRecord(namespace, hex, name);
          const entry = await record.enterInstance((instance) => {
            const fn = (instance as Record<string, unknown>)[prop];
            if (typeof fn !== "function") {
              throw new TypeError(
                `Durable Object "${namespace.name}" does not implement RPC method "${prop}".`,
              );
            }
            return (fn as (...callArgs: unknown[]) => unknown).apply(instance, clonedArgs);
          });
          const result = await entry.value;
          return cloneRpcValue(result);
        };
        rpcWrappers.set(prop, wrapper);
      }
      return wrapper;
    },

    has(t, prop) {
      if (prop === "id" || prop === "name" || prop === "fetch") {
        return true;
      }
      if (typeof prop === "symbol") {
        return Reflect.has(t, prop);
      }
      if (BLOCKED_RPC_KEYS.has(prop)) {
        return false;
      }
      if (prop in Object.prototype) {
        return true;
      }
      return hasPrototypeMethod(namespace.getPrototype(), prop);
    },

    set() {
      return false;
    },
  });

  stubRegistry.set(proxy, { namespace, hex, name });
  return proxy as unknown as NodeDurableObjectRpcStub<TInstance>;
}

// ---------------------------------------------------------------------------
// NodeDurableObjectNamespace
// ---------------------------------------------------------------------------

export class NodeDurableObjectNamespace<
  TInstance extends object = object,
  TEnv = unknown,
> implements NodeDurableObjectNamespaceContract<TInstance> {
  declare readonly name: string;

  constructor(options: NodeDurableObjectNamespaceOptions<TEnv, TInstance>) {
    if (typeof options !== "object" || options === null) {
      throw new TypeError("NodeDurableObjectNamespace requires an options object.");
    }
    if (typeof options.name !== "string" || options.name.length === 0) {
      throw new TypeError("NodeDurableObjectNamespace requires a non-empty string 'name'.");
    }
    if (typeof options.ctor !== "function") {
      throw new TypeError("NodeDurableObjectNamespace requires a Durable Object constructor 'ctor'.");
    }
    if (typeof options.getEnv !== "function") {
      throw new TypeError("NodeDurableObjectNamespace requires a 'getEnv' function.");
    }

    Object.defineProperty(this, "name", {
      value: options.name,
      writable: false,
      enumerable: true,
      configurable: false,
    });
    namespaceStates.set(this, {
      name: options.name,
      getPrototype: () => options.ctor.prototype as unknown,
      instantiate: (state) => new options.ctor(state, options.getEnv()),
      createSqlStorage: options.createSqlStorage,
      onWaitUntil: options.onWaitUntil,
      isShuttingDown: options.isShuttingDown,
      waitUntilTracker: new WaitUntilTracker({ isShuttingDown: options.isShuttingDown }),
      records: new Map(),
      stateStore: undefined,
      wrapExecution: undefined,
      disposed: false,
      resetInFlight: null,
      disposePromise: null,
    });
  }

  idFromName(name: string): NodeDurableObjectId {
    const state = getNamespaceState(this);
    if (typeof name !== "string") {
      throw new TypeError("idFromName() expects a string name.");
    }
    const hex = deriveNamedIdHex(state.name, name);
    return new NodeDurableObjectIdImpl(state.name, hex, name);
  }

  idFromString(hex: string): NodeDurableObjectId {
    const state = getNamespaceState(this);
    if (typeof hex !== "string" || !HEX_ID_PATTERN.test(hex)) {
      throw new TypeError(
        `Invalid Durable Object ID ${JSON.stringify(hex)}: expected a 64-character hexadecimal string.`,
      );
    }
    return new NodeDurableObjectIdImpl(state.name, hex.toLowerCase(), undefined);
  }

  newUniqueId(): NodeDurableObjectId {
    const state = getNamespaceState(this);
    const hex = randomBytes(32).toString("hex");
    return new NodeDurableObjectIdImpl(state.name, hex, undefined);
  }

  get(id: NodeDurableObjectId): NodeDurableObjectRpcStub<TInstance> {
    const state = getNamespaceState(this);
    const entry = getValidDoIdEntry(id);
    if (entry === undefined) {
      throw new TypeError("get() expects a NodeDurableObjectId.");
    }
    if (entry.namespaceName !== state.name) {
      throw new TypeError(
        `DurableObjectId belongs to namespace "${entry.namespaceName}", not "${state.name}".`,
      );
    }
    return createStub<TInstance>(state, entry.hex, entry.name);
  }

  getByName(name: string): NodeDurableObjectRpcStub<TInstance> {
    return this.get(this.idFromName(name));
  }

  async listIds(): Promise<NodeDurableObjectId[]> {
    const state = getNamespaceState(this);
    if (state.resetInFlight !== null) {
      await waitForNamespaceReset(state);
    }
    const ids: NodeDurableObjectId[] = [];
    for (const record of state.records.values()) {
      if (record.listed && !record.disposed) {
        ids.push(new NodeDurableObjectIdImpl(state.name, record.idHex, undefined));
      }
    }
    return ids;
  }

  async evictAll(options?: DurableObjectEvictionOptions): Promise<void> {
    const mode = parseEvictionMode(options);
    const state = getNamespaceState(this);
    if (state.resetInFlight !== null) {
      await waitForNamespaceReset(state);
    }
    for (const record of state.records.values()) {
      record.evict(mode);
    }
  }

  async resetAll(): Promise<void> {
    const state = getNamespaceState(this);
    const previous = state.resetInFlight;
    const current = (async () => {
      if (previous !== null) {
        await previous.catch(() => {});
      }
      const records = [...state.records.values()];
      state.records.clear();
      for (const record of records) {
        record.dispose();
      }
      await Promise.allSettled(records.map((record) => record.drainStateStore()));
      await state.stateStore?.clearNamespace(state.name);
      state.waitUntilTracker.reset();
    })();

    state.resetInFlight = current;
    try {
      await current;
    } finally {
      if (state.resetInFlight === current) {
        state.resetInFlight = null;
      }
    }
  }

  disposeAll(): Promise<void> {
    const state = getNamespaceState(this);
    if (state.disposePromise !== null) {
      return state.disposePromise;
    }
    state.disposed = true;
    state.waitUntilTracker.setSuppressErrors(true);
    state.disposePromise = (async () => {
      if (state.resetInFlight !== null) {
        await state.resetInFlight.catch(() => {});
      }
      const records = [...state.records.values()];
      state.records.clear();
      for (const record of records) {
        record.dispose();
      }
      await Promise.allSettled(records.map((record) => record.drainStateStore()));
      state.waitUntilTracker.reset();
    })();
    return state.disposePromise;
  }

  async drainWaitUntil(options?: { timeoutMs?: number }): Promise<void> {
    const state = getNamespaceState(this);
    await state.waitUntilTracker.drain(options);
  }
}

// ---------------------------------------------------------------------------
// Host control functions
// ---------------------------------------------------------------------------

export function runInDurableObject<TInstance extends object, TResult>(
  stub: NodeDurableObjectStub<TInstance>,
  callback: (instance: TInstance, state: NodeDurableObjectState) => TResult | Promise<TResult>,
): Promise<TResult>;
export function runInDurableObject<TInstance = NodeDurableObjectInstance, TResult = unknown>(
  stub: NodeDurableObjectStub,
  callback: (instance: TInstance, state: NodeDurableObjectState) => TResult | Promise<TResult>,
): Promise<TResult>;
export async function runInDurableObject(
  stub: NodeDurableObjectStub,
  callback: (instance: never, state: NodeDurableObjectState) => unknown,
): Promise<unknown> {
  const { namespace, hex, name } = resolveStub(stub, "runInDurableObject");
  if (typeof callback !== "function") {
    throw new TypeError("Failed to execute 'runInDurableObject': parameter 2 must be a function.");
  }
  if (namespace.resetInFlight !== null) {
    await waitForNamespaceReset(namespace);
  }
  const record = getOrCreateRecord(namespace, hex, name);
  const entry = await record.enterInstance((instance) => callback(instance as never, record.state));
  return await entry.value;
}

export async function evictDurableObject(
  stub: NodeDurableObjectStub,
  options?: DurableObjectEvictionOptions,
): Promise<void> {
  const { namespace, hex } = resolveStub(stub, "evictDurableObject");
  const mode = parseEvictionMode(options);
  const record = namespace.records.get(hex);
  if (!record) {
    return;
  }
  record.evict(mode);
}

export async function runDurableObjectAlarm(stub: NodeDurableObjectStub): Promise<boolean> {
  const { namespace, hex } = resolveStub(stub, "runDurableObjectAlarm");
  let record = namespace.records.get(hex);
  if (!record || (!record.isAlarmRunning && !record.hasAlarm)) {
    // Match workerd's IPC boundary by allowing already-queued DO microtask chains
    // (e.g. a background waitUntil finishing `storage.setAlarm()` right after sending
    // a WebSocket frame) to complete before reporting that no alarm is scheduled.
    await yieldMicrotasks();
    record = namespace.records.get(hex);
  }
  if (!record || !record.hasAlarm) {
    return false;
  }
  return await record.runAlarm();
}

export async function listDurableObjectIds<TInstance extends object = object>(
  namespace: NodeDurableObjectNamespaceContract<TInstance>,
): Promise<NodeDurableObjectId[]> {
  if (
    typeof namespace !== "object" ||
    namespace === null ||
    typeof namespace.listIds !== "function"
  ) {
    throw new TypeError(
      "Failed to execute 'listDurableObjectIds': parameter 1 is not a NodeDurableObjectNamespace.",
    );
  }
  return await namespace.listIds();
}

/**
 * Internal host hook to bind AsyncLocalStorage scopes (waitUntil & scheduler cancellation)
 * across all Durable Object entries (RPC, fetch, WebSocket events, alarms, constructors).
 */
export function setNamespaceExecutionWrapper(
  namespace: NodeDurableObjectNamespace<object, unknown>,
  wrapper: NamespaceExecutionWrapper | undefined,
): void {
  const state = getNamespaceState(namespace);
  state.wrapExecution = wrapper;
}

/**
 * Internal host hook to attach a persistent SQLite KV/alarm store to a namespace.
 */
export function setNamespaceStateStore(
  namespace: NodeDurableObjectNamespace<object, unknown>,
  store: DurableObjectStateStore | undefined,
): void {
  const state = getNamespaceState(namespace);
  state.stateStore = store;
}

/**
 * Internal host hook invoked at startup to hydrate persisted Durable Object records
 * (KV, listed state, and pending alarms) and arm timers for pending alarms without
 * eagerly constructing DO class instances.
 */
export function restoreNamespacePersistedState(
  namespace: NodeDurableObjectNamespace<object, unknown>,
): void {
  const state = getNamespaceState(namespace);
  if (state.disposed || state.stateStore === undefined) {
    return;
  }
  const persistedObjects = state.stateStore.listObjects(state.name);
  for (const persisted of persistedObjects) {
    const record = getOrCreateRecord(state, persisted.idHex, persisted.idName);
    if (record.hasAlarm) {
      record.armRestoredAlarm();
    }
  }
}
