import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { types } from "node:util";
import type {
  FixedLengthStreamQueuingStrategy,
  NodeResponseInit,
  NodeResponseLike,
  NodeScheduler,
  NodeWebSocketLike,
  SchedulerWaitOptions,
  WebSocketRequestResponsePairLike,
} from "./types.ts";
import { NodeCloseEvent, WebSocketPair } from "./websockets.ts";

export { NodeCloseEvent };

interface SavedDescriptor {
  target: object;
  key: PropertyKey;
  descriptor: PropertyDescriptor | undefined;
}

const SUBTLE_CRYPTO_METHODS = [
  "encrypt",
  "decrypt",
  "sign",
  "verify",
  "digest",
  "generateKey",
  "deriveKey",
  "deriveBits",
  "importKey",
  "exportKey",
  "wrapKey",
  "unwrapKey",
] as const;

type SubtleCryptoMethodName = (typeof SUBTLE_CRYPTO_METHODS)[number];

interface SavedSubtleMethod {
  readonly target: object;
  readonly key: SubtleCryptoMethodName;
  readonly original: (...args: unknown[]) => unknown;
  readonly enumerable: boolean;
}

interface NodeResponseMeta {
  readonly status?: number;
  readonly webSocket: NodeWebSocketLike | null;
}

interface GlobalsState {
  readonly OriginalResponse: typeof globalThis.Response;
  readonly OriginalRequest: typeof globalThis.Request;
  readonly originalStatusGet: (this: Response) => number;
  readonly originalOkGet: (this: Response) => boolean;
  readonly kUndiciState: symbol | undefined;
  readonly fixedLengthStreams: WeakMap<ReadableStream, number>;
  readonly responseMeta: WeakMap<object, NodeResponseMeta>;
  readonly responseMetaByState: WeakMap<object, NodeResponseMeta>;
  readonly savedDescriptors: SavedDescriptor[];
  readonly subtleMethods: readonly SavedSubtleMethod[];
  subtleQueue: Promise<void>;
  installed: boolean;
  installedByModule: symbol | null;
}

const GLOBALS_STATE_KEY = Symbol.for("@ember/node-host/globals-state");
const MODULE_TOKEN = Symbol("@ember/node-host/globals-module");

function collectSubtleCryptoMethods(): SavedSubtleMethod[] {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined || subtle === null || typeof subtle !== "object") {
    return [];
  }
  const collected: SavedSubtleMethod[] = [];
  for (const key of SUBTLE_CRYPTO_METHODS) {
    let owner: object | null = subtle;
    let desc: PropertyDescriptor | undefined;
    while (owner !== null) {
      desc = Object.getOwnPropertyDescriptor(owner, key);
      if (desc !== undefined) {
        break;
      }
      owner = Object.getPrototypeOf(owner) as object | null;
    }
    if (
      owner !== null &&
      desc !== undefined &&
      typeof desc.value === "function" &&
      desc.configurable === true
    ) {
      collected.push({
        target: owner,
        key,
        original: desc.value as (...args: unknown[]) => unknown,
        enumerable: desc.enumerable ?? true,
      });
    }
  }
  return collected;
}

function getGlobalsState(): GlobalsState {
  const g = globalThis as unknown as Record<symbol, GlobalsState | undefined>;
  let state = g[GLOBALS_STATE_KEY];
  if (state !== undefined) {
    return state;
  }

  const NativeResponse = globalThis.Response;
  const NativeRequest = globalThis.Request;
  const statusGet = Object.getOwnPropertyDescriptor(NativeResponse.prototype, "status")?.get as
    | ((this: Response) => number)
    | undefined;
  const okGet = Object.getOwnPropertyDescriptor(NativeResponse.prototype, "ok")?.get as
    | ((this: Response) => boolean)
    | undefined;

  if (!statusGet || !okGet) {
    throw new Error("Expected native Response.prototype.status and Response.prototype.ok getters.");
  }

  const undiciStateSym = Object.getOwnPropertySymbols(new NativeResponse()).find(
    (sym) => sym.description === "state",
  );

  state = {
    OriginalResponse: NativeResponse,
    OriginalRequest: NativeRequest,
    originalStatusGet: statusGet,
    originalOkGet: okGet,
    kUndiciState: undiciStateSym,
    fixedLengthStreams: new WeakMap<ReadableStream, number>(),
    responseMeta: new WeakMap<object, NodeResponseMeta>(),
    responseMetaByState: new WeakMap<object, NodeResponseMeta>(),
    savedDescriptors: [],
    subtleMethods: collectSubtleCryptoMethods(),
    subtleQueue: Promise.resolve(),
    installed: false,
    installedByModule: null,
  };
  g[GLOBALS_STATE_KEY] = state;
  return state;
}

const globalsState = getGlobalsState();
const OriginalResponse = globalsState.OriginalResponse;
const OriginalRequest = globalsState.OriginalRequest;
const originalStatusGet = globalsState.originalStatusGet;
const originalOkGet = globalsState.originalOkGet;
const kUndiciState = globalsState.kUndiciState;
const fixedLengthStreams = globalsState.fixedLengthStreams;
const responseMeta = globalsState.responseMeta;
const responseMetaByState = globalsState.responseMetaByState;

function resolveResponseMeta(receiver: unknown): NodeResponseMeta | undefined {
  if (typeof receiver !== "object" || receiver === null) {
    return undefined;
  }
  const direct = responseMeta.get(receiver);
  if (direct !== undefined) {
    return direct;
  }
  if (kUndiciState !== undefined) {
    const stateObj = (receiver as Record<symbol, unknown>)[kUndiciState];
    if (typeof stateObj === "object" && stateObj !== null) {
      return responseMetaByState.get(stateObj);
    }
  }
  return undefined;
}

const MAX_TIMEOUT_MS = 0x7fffffff;

type ResponseBodyInit = ConstructorParameters<typeof OriginalResponse>[0];
type RequestInfoInput = ConstructorParameters<typeof OriginalRequest>[0];

export function getFixedLengthStreamSize(stream: ReadableStream): number | undefined {
  return fixedLengthStreams.get(stream);
}

function escapeMultipartParam(value: string): string {
  return value.replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");
}

function normalizeFormDataNewlines(value: string): string {
  return value.replace(/\r(?!\n)|(?<!\r)\n/g, "\r\n");
}

/**
 * Node 22's Undici omits `; filename=""` when serializing `FormData` containing a `File`
 * with an empty filename (such as `new File([], "")`), turning an empty file field into a
 * plain text field. When a `FormData` contains an empty-name `File`, serialize it to a
 * WHATWG-compliant `multipart/form-data` `Blob` preserving `filename=""`.
 */
function normalizeFormDataBody<T>(body: T): T | Blob {
  if (!(body instanceof FormData)) {
    return body;
  }
  let hasEmptyFilenameFile = false;
  for (const [, value] of body.entries()) {
    if (typeof value !== "string" && value.name === "") {
      hasEmptyFilenameFile = true;
      break;
    }
  }
  if (!hasEmptyFilenameFile) {
    return body;
  }

  const boundary = `----formdata-ember-${randomBytes(12).toString("hex")}`;
  const parts: Array<string | Blob> = [];
  for (const [name, value] of body.entries()) {
    const escapedName = escapeMultipartParam(normalizeFormDataNewlines(name));
    if (typeof value === "string") {
      parts.push(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapedName}"\r\n\r\n${normalizeFormDataNewlines(value)}\r\n`,
      );
    } else {
      const escapedFilename = escapeMultipartParam(value.name);
      const contentType = value.type || "application/octet-stream";
      parts.push(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapedName}"; filename="${escapedFilename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
        value,
        "\r\n",
      );
    }
  }
  parts.push(`--${boundary}--\r\n`);
  return new Blob(parts, { type: `multipart/form-data; boundary=${boundary}` });
}

// ---------------------------------------------------------------------------
// Response (status 101 + webSocket)
// ---------------------------------------------------------------------------

export class NodeResponse extends OriginalResponse implements NodeResponseLike {
  declare readonly webSocket: NodeWebSocketLike | null;

  constructor(body?: ResponseBodyInit, init?: NodeResponseInit) {
    if (
      init !== undefined &&
      init !== null &&
      init.webSocket !== undefined &&
      init.webSocket !== null
    ) {
      const rawWebSocket = init.webSocket;
      if (typeof rawWebSocket !== "object") {
        throw new TypeError("Response init.webSocket must be a WebSocket");
      }
      const status = init.status === undefined ? undefined : Number(init.status);
      if (status !== 101) {
        throw new RangeError("Responses with a WebSocket must have status code 101.");
      }
      if (body !== null && body !== undefined) {
        throw new TypeError("Response with null body status cannot have body");
      }

      const safeInit: ResponseInit = {
        status: 200,
        ...(init.statusText !== undefined ? { statusText: init.statusText } : {}),
        ...(init.headers !== undefined ? { headers: init.headers } : {}),
      };

      super(null, safeInit);
      const meta: NodeResponseMeta = { status: 101, webSocket: rawWebSocket };
      responseMeta.set(this, meta);
      if (kUndiciState !== undefined) {
        const stateObj = (this as unknown as Record<symbol, unknown>)[kUndiciState];
        if (typeof stateObj === "object" && stateObj !== null) {
          responseMetaByState.set(stateObj, meta);
        }
      }
      return;
    }

    super(normalizeFormDataBody(body) as ResponseBodyInit, init);
  }

  override clone(): NodeResponse {
    const meta = resolveResponseMeta(this);
    if (meta !== undefined && meta.webSocket !== null) {
      throw new TypeError("Cannot clone a response to a WebSocket handshake.");
    }
    const cloned = super.clone();
    Object.setPrototypeOf(cloned, NodeResponse.prototype);
    return cloned as NodeResponse;
  }

  static override error(): NodeResponse {
    const res = OriginalResponse.error();
    Object.setPrototypeOf(res, NodeResponse.prototype);
    return res as NodeResponse;
  }

  static override redirect(url: string | URL, status?: number): NodeResponse {
    const res =
      status === undefined
        ? OriginalResponse.redirect(url)
        : OriginalResponse.redirect(
            url,
            status as Parameters<typeof OriginalResponse.redirect>[1],
          );
    Object.setPrototypeOf(res, NodeResponse.prototype);
    return res as NodeResponse;
  }

  static override json(data: unknown, init?: ResponseInit): NodeResponse {
    const res = OriginalResponse.json(data, init);
    Object.setPrototypeOf(res, NodeResponse.prototype);
    return res as NodeResponse;
  }

  static [Symbol.hasInstance](instance: unknown): boolean {
    if (this === NodeResponse) {
      return instance instanceof OriginalResponse;
    }
    return Function.prototype[Symbol.hasInstance].call(this, instance);
  }
}

// Define status/ok/webSocket getters on the prototype directly to avoid TS2611 against
// undici-types' readonly property declarations on Response.
// WeakMap-backed metadata avoids JS #private crashes when Undici inspects `this.status`
// inside super(), remains consistent across module reloads, and cannot be tampered with
// via own Symbol.for properties.
Object.defineProperties(NodeResponse.prototype, {
  status: {
    get(this: Response): number {
      const meta = resolveResponseMeta(this);
      return meta?.status !== undefined ? meta.status : originalStatusGet.call(this);
    },
    enumerable: true,
    configurable: true,
  },
  ok: {
    get(this: Response): boolean {
      const meta = resolveResponseMeta(this);
      if (meta?.status !== undefined) {
        return meta.status >= 200 && meta.status <= 299;
      }
      return originalOkGet.call(this);
    },
    enumerable: true,
    configurable: true,
  },
  webSocket: {
    get(this: Response): NodeWebSocketLike | null {
      if (typeof this !== "object" || this === null) {
        throw new TypeError("Illegal invocation");
      }
      return resolveResponseMeta(this)?.webSocket ?? null;
    },
    enumerable: true,
    configurable: true,
  },
});

// ---------------------------------------------------------------------------
// Request (auto duplex: "half" + FixedLengthStream Content-Length)
// ---------------------------------------------------------------------------

const REQUEST_INIT_KEYS = [
  "method",
  "headers",
  "body",
  "referrer",
  "referrerPolicy",
  "mode",
  "credentials",
  "cache",
  "redirect",
  "integrity",
  "keepalive",
  "signal",
  "duplex",
  "window",
  "priority",
] as const;

function isStreamingBody(body: unknown): boolean {
  if (body === null || body === undefined || typeof body !== "object") {
    return false;
  }
  if (body instanceof ReadableStream) {
    return true;
  }
  return typeof (body as Record<PropertyKey, unknown>)[Symbol.asyncIterator] === "function";
}

function hasContentLengthHeader(headers: RequestInit["headers"]): boolean {
  if (headers === undefined) {
    return false;
  }
  if (headers instanceof Headers) {
    return headers.has("content-length");
  }
  if (Array.isArray(headers)) {
    return headers.some(
      (entry) =>
        Array.isArray(entry) &&
        typeof entry[0] === "string" &&
        entry[0].toLowerCase() === "content-length",
    );
  }
  if (typeof headers === "object" && headers !== null && !(Symbol.iterator in headers)) {
    return Object.keys(headers).some((key) => key.toLowerCase() === "content-length");
  }
  return false;
}

function cloneRequestInit(init: RequestInit): RequestInit {
  const cloned: Record<string, unknown> = { ...init };
  const record = init as Record<string, unknown>;
  for (const key of REQUEST_INIT_KEYS) {
    if (!(key in cloned) && key in record) {
      const value = record[key];
      if (value !== undefined) {
        cloned[key] = value;
      }
    }
  }
  return cloned as RequestInit;
}

export class NodeRequest extends OriginalRequest {
  constructor(input: RequestInfoInput, init?: RequestInit) {
    if (init instanceof OriginalRequest) {
      const fixedLength =
        init.body instanceof ReadableStream ? fixedLengthStreams.get(init.body) : undefined;
      super(input, init);
      if (fixedLength !== undefined && !this.headers.has("content-length")) {
        this.headers.set("content-length", String(fixedLength));
      }
      return;
    }

    if (
      init !== undefined &&
      init !== null &&
      typeof init === "object" &&
      init.body !== undefined &&
      init.body !== null
    ) {
      const normalizedBody = normalizeFormDataBody(init.body);
      const bodyReplaced = normalizedBody !== init.body;
      const streaming = isStreamingBody(normalizedBody);
      const fixedLength =
        normalizedBody instanceof ReadableStream ? fixedLengthStreams.get(normalizedBody) : undefined;
      const needsDuplex = streaming && !("duplex" in init && init.duplex !== undefined);
      const existingHeaders = fixedLength !== undefined ? init.headers : undefined;
      const alreadyHasContentLength =
        fixedLength === undefined ||
        (existingHeaders !== undefined
          ? hasContentLengthHeader(existingHeaders)
          : input instanceof OriginalRequest && input.headers.has("content-length"));

      if (bodyReplaced || needsDuplex || !alreadyHasContentLength) {
        const nextInit = cloneRequestInit(init);
        if (bodyReplaced) {
          nextInit.body = normalizedBody as RequestInit["body"];
        }
        if (needsDuplex) {
          nextInit.duplex = "half";
        }
        if (fixedLength !== undefined && !alreadyHasContentLength) {
          const headers =
            existingHeaders !== undefined
              ? new Headers(existingHeaders)
              : input instanceof OriginalRequest
                ? new Headers(input.headers)
                : new Headers();
          if (!headers.has("content-length")) {
            headers.set("content-length", String(fixedLength));
          }
          nextInit.headers = headers;
        }
        super(input, nextInit);
        return;
      }
    }
    super(input, init);
  }

  override clone(): NodeRequest {
    const cloned = super.clone();
    Object.setPrototypeOf(cloned, NodeRequest.prototype);
    return cloned as NodeRequest;
  }

  static [Symbol.hasInstance](instance: unknown): boolean {
    if (this === NodeRequest) {
      return instance instanceof OriginalRequest;
    }
    return Function.prototype[Symbol.hasInstance].call(this, instance);
  }
}

// ---------------------------------------------------------------------------
// FixedLengthStream
// ---------------------------------------------------------------------------

function parseExpectedLength(expectedLength: number | bigint): number {
  if (typeof expectedLength === "bigint") {
    if (expectedLength < 0n || expectedLength > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new TypeError(
        `FixedLengthStream expectedLength must be a non-negative safe integer, got ${expectedLength}`,
      );
    }
    return Number(expectedLength);
  }
  if (
    typeof expectedLength !== "number" ||
    !Number.isSafeInteger(expectedLength) ||
    expectedLength < 0
  ) {
    throw new TypeError(
      `FixedLengthStream expectedLength must be a non-negative safe integer, got ${String(expectedLength)}`,
    );
  }
  return expectedLength === 0 ? 0 : expectedLength;
}

function parseWritableStrategy(
  queuingStrategy?: FixedLengthStreamQueuingStrategy | null,
): QueuingStrategy<ArrayBuffer | ArrayBufferView> | undefined {
  if (
    queuingStrategy === undefined ||
    queuingStrategy === null ||
    queuingStrategy.highWaterMark === undefined
  ) {
    return undefined;
  }
  const raw = queuingStrategy.highWaterMark;
  if (typeof raw === "bigint") {
    if (raw < 0n || raw > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError(`Invalid highWaterMark: ${raw}`);
    }
    return { highWaterMark: Number(raw) };
  }
  return { highWaterMark: raw };
}

export class NodeFixedLengthStream extends TransformStream<
  ArrayBuffer | ArrayBufferView,
  Uint8Array
> {
  readonly #state: { written: number };

  constructor(
    expectedLength: number | bigint,
    queuingStrategy?: FixedLengthStreamQueuingStrategy | null,
  ) {
    const expected = parseExpectedLength(expectedLength);
    const state = { written: 0 };
    const writableStrategy = parseWritableStrategy(queuingStrategy);

    // Leave readableStrategy undefined (highWaterMark: 0) so writer.write() blocks
    // until a consumer pulls readable, matching workerd backpressure synchronization.
    super(
      {
        transform(chunk, controller) {
          let bytes: Uint8Array;
          if (ArrayBuffer.isView(chunk)) {
            bytes =
              chunk.constructor === Uint8Array
                ? (chunk as Uint8Array)
                : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          } else if (types.isArrayBuffer(chunk)) {
            bytes = new Uint8Array(chunk);
          } else {
            throw new TypeError(
              "FixedLengthStream chunks must be ArrayBuffer or ArrayBufferView.",
            );
          }

          const nextWritten = state.written + bytes.byteLength;
          if (nextWritten > expected) {
            throw new TypeError(
              `FixedLengthStream wrote ${nextWritten} bytes, exceeding expected length ${expected}.`,
            );
          }
          state.written = nextWritten;
          if (bytes.byteLength > 0) {
            controller.enqueue(bytes);
          }
        },
        flush() {
          if (state.written < expected) {
            throw new TypeError(
              `FixedLengthStream closed after ${state.written} bytes, expected ${expected}.`,
            );
          }
        },
      },
      writableStrategy,
    );

    this.#state = state;
    fixedLengthStreams.set(this.readable, expected);
  }

  get bytesWritten(): number {
    return this.#state.written;
  }
}

// ---------------------------------------------------------------------------
// scheduler.wait & per-host generation cancellation scopes
// ---------------------------------------------------------------------------

export interface SchedulerCancellationScope {
  readonly hostId: symbol;
  readonly cancelled: boolean;
  register(cancel: () => void): () => void;
  cancelAll(): void;
}

const SCHEDULER_SCOPE_ALS_KEY = Symbol.for("@ember/node-host/scheduler-scope-als");

function getSchedulerScopeAls(): AsyncLocalStorage<SchedulerCancellationScope> {
  const g = globalThis as unknown as Record<
    symbol,
    AsyncLocalStorage<SchedulerCancellationScope> | undefined
  >;
  let als = g[SCHEDULER_SCOPE_ALS_KEY];
  if (als === undefined) {
    als = new AsyncLocalStorage<SchedulerCancellationScope>();
    g[SCHEDULER_SCOPE_ALS_KEY] = als;
  }
  return als;
}

const schedulerScopeAls = getSchedulerScopeAls();

export function createSchedulerScope(hostId: symbol): SchedulerCancellationScope {
  let isCancelled = false;
  const cancels = new Set<() => void>();

  return {
    hostId,
    get cancelled(): boolean {
      return isCancelled;
    },
    register(cancel: () => void): () => void {
      if (isCancelled) {
        cancel();
        return () => {};
      }
      cancels.add(cancel);
      return () => {
        cancels.delete(cancel);
      };
    },
    cancelAll(): void {
      if (isCancelled) {
        return;
      }
      isCancelled = true;
      if (cancels.size === 0) {
        return;
      }
      const pending = [...cancels];
      cancels.clear();
      for (const cancel of pending) {
        try {
          cancel();
        } catch {
          // Best-effort timer cancellation during reset/dispose.
        }
      }
    },
  };
}

export function getActiveSchedulerScope(): SchedulerCancellationScope | undefined {
  return schedulerScopeAls.getStore();
}

export function runWithSchedulerScope<T>(
  scope: SchedulerCancellationScope,
  fn: () => T,
): T {
  return schedulerScopeAls.run(scope, fn);
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason !== undefined
    ? signal.reason
    : new DOMException("The operation was aborted.", "AbortError");
}

export const nodeScheduler: NodeScheduler = {
  wait(delay: number, options?: SchedulerWaitOptions): Promise<void> {
    try {
      const numericDelay = Number(delay);
      const signal = options?.signal;
      if (signal !== undefined) {
        if (
          signal === null ||
          typeof signal !== "object" ||
          typeof signal.addEventListener !== "function"
        ) {
          return Promise.reject(
            new TypeError("scheduler.wait options.signal must be an AbortSignal."),
          );
        }
        if (signal.aborted) {
          return Promise.reject(abortReason(signal));
        }
      }

      const scope = schedulerScopeAls.getStore();
      if (scope?.cancelled) {
        // Leave unwinding background work from a superseded/disposed host generation
        // cleanly unsettled without arming new timers or rejecting.
        return new Promise<void>(() => {});
      }

      if (numericDelay === Infinity) {
        return new Promise<void>((_resolve, reject) => {
          if (!signal) {
            return;
          }
          let settled = false;
          let unregisterScope: (() => void) | undefined;
          const onAbort = () => {
            if (settled) {
              return;
            }
            settled = true;
            unregisterScope?.();
            unregisterScope = undefined;
            reject(abortReason(signal));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          if (scope !== undefined) {
            unregisterScope = scope.register(() => {
              if (settled) {
                return;
              }
              settled = true;
              if (typeof signal.removeEventListener === "function") {
                signal.removeEventListener("abort", onAbort);
              }
            });
          }
        });
      }

      let remaining =
        Number.isFinite(numericDelay) && numericDelay > 0 ? numericDelay : 0;

      return new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let clearTimer: typeof clearTimeout | undefined;
        let settled = false;
        let onAbort: (() => void) | undefined;
        let unregisterScope: (() => void) | undefined;

        const cancelActiveTimer = (): void => {
          if (timer !== undefined) {
            const activeTimer = timer;
            const cancel = clearTimer ?? clearTimeout;
            timer = undefined;
            clearTimer = undefined;
            cancel(activeTimer);
          }
        };

        const cleanupListeners = (): void => {
          if (signal && onAbort && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", onAbort);
          }
          if (unregisterScope !== undefined) {
            const fn = unregisterScope;
            unregisterScope = undefined;
            fn();
          }
        };

        const armNext = (): void => {
          if (settled) {
            return;
          }
          if (scope?.cancelled) {
            settled = true;
            cleanupListeners();
            return;
          }
          const chunk = Math.min(remaining, MAX_TIMEOUT_MS);
          try {
            // Capture the paired clearTimeout alongside setTimeout so switching to/from
            // fake timers before abort/reset/dispose still cancels the real timer handle.
            clearTimer = clearTimeout;
            timer = setTimeout(() => {
              if (settled) {
                return;
              }
              timer = undefined;
              clearTimer = undefined;
              remaining -= chunk;
              if (remaining > 0) {
                armNext();
                return;
              }
              settled = true;
              cleanupListeners();
              resolve();
            }, chunk);
          } catch (err) {
            settled = true;
            timer = undefined;
            clearTimer = undefined;
            cleanupListeners();
            reject(err);
          }
        };

        if (signal) {
          onAbort = () => {
            if (settled) {
              return;
            }
            settled = true;
            cancelActiveTimer();
            cleanupListeners();
            reject(abortReason(signal));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }

        if (settled) {
          return;
        }

        if (scope !== undefined) {
          unregisterScope = scope.register(() => {
            if (settled) {
              return;
            }
            settled = true;
            cancelActiveTimer();
            if (signal && onAbort && typeof signal.removeEventListener === "function") {
              signal.removeEventListener("abort", onAbort);
            }
          });
        }

        armNext();
      });
    } catch (err) {
      return Promise.reject(err);
    }
  },
};

// ---------------------------------------------------------------------------
// WebSocketRequestResponsePair
// ---------------------------------------------------------------------------

export class NodeWebSocketRequestResponsePair implements WebSocketRequestResponsePairLike {
  readonly #request: string;
  readonly #response: string;

  constructor(request: string, response: string) {
    if (arguments.length < 2) {
      throw new TypeError(
        "WebSocketRequestResponsePair requires both request and response arguments.",
      );
    }
    this.#request = `${request}`;
    this.#response = `${response}`;
  }

  get request(): string {
    return this.#request;
  }

  get response(): string {
    return this.#response;
  }
}

// ---------------------------------------------------------------------------
// installGlobals / uninstallGlobals / isGlobalsInstalled
// ---------------------------------------------------------------------------

function defineRestorable(
  target: object,
  key: PropertyKey,
  descriptor: PropertyDescriptor,
): void {
  globalsState.savedDescriptors.push({
    target,
    key,
    descriptor: Object.getOwnPropertyDescriptor(target, key),
  });
  Object.defineProperty(target, key, descriptor);
}

// Invoke native SubtleCrypto synchronously at call time so W3C WebCrypto §14.3
// argument/BufferSource snapshotting happens before returning and libuv can run
// concurrent crypto jobs in parallel, while serializing only promise settlement FIFO.
function enqueueSubtle<T>(fn: () => T): Promise<Awaited<T>> {
  let settled: Promise<{ ok: true; value: Awaited<T> } | { ok: false; error: unknown }>;
  try {
    settled = Promise.resolve(fn()).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  } catch (error) {
    settled = Promise.resolve({ ok: false as const, error });
  }

  const prev = globalsState.subtleQueue;
  let release!: () => void;
  globalsState.subtleQueue = new Promise<void>((resolve) => {
    release = resolve;
  });

  return prev.then(async (): Promise<Awaited<T>> => {
    try {
      const outcome = await settled;
      if (!outcome.ok) {
        throw outcome.error;
      }
      return outcome.value;
    } finally {
      release();
    }
  });
}

function defineGlobalShims(recordOriginal: boolean): void {
  const apply = recordOriginal ? defineRestorable : Object.defineProperty;

  if (recordOriginal) {
    if (!("webSocket" in OriginalResponse.prototype)) {
      defineRestorable(OriginalResponse.prototype, "webSocket", {
        get() {
          return null;
        },
        enumerable: true,
        configurable: true,
      });
    }
  }

  apply(globalThis, "Response", {
    value: NodeResponse,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  apply(globalThis, "Request", {
    value: NodeRequest,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  if (recordOriginal) {
    if (typeof globalThis.CloseEvent === "undefined") {
      defineRestorable(globalThis, "CloseEvent", {
        value: NodeCloseEvent,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
  } else if (
    globalsState.savedDescriptors.some(
      (entry) => entry.target === globalThis && entry.key === "CloseEvent",
    )
  ) {
    Object.defineProperty(globalThis, "CloseEvent", {
      value: NodeCloseEvent,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }

  apply(globalThis, "FixedLengthStream", {
    value: NodeFixedLengthStream,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  apply(globalThis, "scheduler", {
    value: nodeScheduler,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  apply(globalThis, "WebSocketRequestResponsePair", {
    value: NodeWebSocketRequestResponsePair,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  apply(globalThis, "WebSocketPair", {
    value: WebSocketPair,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  // Node 22 dispatches WebCrypto ops across the 4-thread libuv pool, whereas workerd
  // executes SubtleCrypto sequentially on a single isolate thread. Dispatch each native
  // call synchronously (preserving W3C WebCrypto §14.3 buffer/algorithm snapshotting and
  // libuv parallelism) while serializing settlement FIFO so concurrent batches (e.g.
  // Web Push) settle deterministically without throttling throughput.
  for (const entry of globalsState.subtleMethods) {
    const originalMethod = entry.original;
    const wrapped = {
      [entry.key](this: unknown, ...args: unknown[]): Promise<unknown> {
        return enqueueSubtle(() => Reflect.apply(originalMethod, this, args));
      },
    }[entry.key]!;
    apply(entry.target, entry.key, {
      value: wrapped,
      writable: true,
      enumerable: entry.enumerable,
      configurable: true,
    });
  }
}

export function installGlobals(): void {
  if (globalsState.installed) {
    if (globalsState.installedByModule === MODULE_TOKEN) {
      return;
    }
    // Rebind active globals to this module reload's fresh shim classes while preserving
    // the original pre-patch descriptors saved on first installation.
    defineGlobalShims(false);
    globalsState.installedByModule = MODULE_TOKEN;
    return;
  }

  defineGlobalShims(true);
  globalsState.installed = true;
  globalsState.installedByModule = MODULE_TOKEN;
}

export function uninstallGlobals(): void {
  if (!globalsState.installed) {
    return;
  }

  for (let i = globalsState.savedDescriptors.length - 1; i >= 0; i -= 1) {
    const entry = globalsState.savedDescriptors[i];
    if (!entry) {
      continue;
    }
    if (entry.descriptor !== undefined) {
      Object.defineProperty(entry.target, entry.key, entry.descriptor);
    } else {
      Reflect.deleteProperty(entry.target, entry.key);
    }
  }

  globalsState.savedDescriptors.length = 0;
  globalsState.installed = false;
  globalsState.installedByModule = null;
}

export function isGlobalsInstalled(): boolean {
  return globalsState.installed;
}
