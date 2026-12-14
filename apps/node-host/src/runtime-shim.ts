import { timingSafeEqual as cryptoTimingSafeEqual } from "node:crypto";
import { types } from "node:util";
import type {
  NodeDurableObjectInstance,
  NodeDurableObjectState,
  NodeHostEnv,
  NodeWebSocketLike,
} from "./types.ts";

// ---------------------------------------------------------------------------
// DurableObject base class
// ---------------------------------------------------------------------------

/**
 * Node-compatible base class matching `cloudflare:workers`'s `DurableObject`.
 * `ctx` and `env` are writable own properties so subclasses without explicit
 * constructors inherit them and test helpers can swap `instance.env` at runtime.
 * Optional lifecycle signatures enable `override` in subclasses while erasing
 * to zero methods on `DurableObject.prototype`.
 */
export class DurableObject<TEnv = unknown> implements NodeDurableObjectInstance {
  protected ctx: NodeDurableObjectState;
  protected env: TEnv;

  constructor(ctx: NodeDurableObjectState, env: TEnv) {
    this.ctx = ctx;
    this.env = env;
  }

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

// ---------------------------------------------------------------------------
// waitUntil tracking
// ---------------------------------------------------------------------------

export type WaitUntilHandler = (promise: Promise<unknown>) => void;

export interface WaitUntilTrackerOptions {
  isShuttingDown?: () => boolean;
  onError?: (error: unknown) => void;
}

export interface DrainWaitUntilOptions {
  timeoutMs?: number;
}

export function isTeardownError(error: unknown): boolean {
  try {
    return error instanceof Error && error.name === "EnvironmentTeardownError";
  } catch {
    // A `name` getter that throws marks no teardown, and mustn't fail the rejection's handling.
    return false;
  }
}

const MAX_TIMEOUT_MS = 0x7fffffff;
const noop = (): void => {};

function attachSafePromiseHandlers(
  promise: unknown,
  onFulfilled: () => void,
  onRejected: (error: unknown) => void,
): void {
  try {
    if (types.isPromise(promise)) {
      thenPastHostileConstructor(promise, onFulfilled, onRejected);
      return;
    }
    Promise.prototype.then.call(Promise.resolve(promise), onFulfilled, onRejected);
  } catch (error) {
    try {
      queueMicrotask(() => {
        onRejected(error);
      });
    } catch {
      onRejected(error);
    }
  }
}

/**
 * then() reads a promise's `constructor` before it attaches anything, so a getter there that throws
 * would leave a rejection unhandled, which takes Node down. When it does, `constructor` is shadowed
 * with Promise for the call and put back after.
 */
function thenPastHostileConstructor(
  promise: Promise<unknown>,
  onFulfilled: () => void,
  onRejected: (error: unknown) => void,
): void {
  try {
    Promise.prototype.then.call(promise, onFulfilled, onRejected);
    return;
  } catch (error) {
    const own = Object.getOwnPropertyDescriptor(promise, "constructor");
    try {
      Object.defineProperty(promise, "constructor", {
        value: Promise,
        writable: true,
        configurable: true,
      });
    } catch {
      throw error;
    }
    try {
      Promise.prototype.then.call(promise, onFulfilled, onRejected);
    } finally {
      if (own === undefined) {
        delete (promise as { constructor?: unknown }).constructor;
      } else {
        Object.defineProperty(promise, "constructor", own);
      }
    }
  }
}

/**
 * Safely attaches no-op fulfillment/rejection handlers without throwing
 * synchronously or leaking unhandled rejections even on hostile Promises.
 */
export function suppressPromiseRejection(promise: unknown): void {
  attachSafePromiseHandlers(promise, noop, noop);
}

/** Hands a rejection of `promise` to `onRejected`, as safely as suppressPromiseRejection() drops it. */
export function catchPromiseRejection(promise: unknown, onRejected: (error: unknown) => void): void {
  attachSafePromiseHandlers(promise, noop, onRejected);
}

export class WaitUntilTracker {
  readonly #pending = new Map<Promise<void>, () => void>();
  readonly #isShuttingDown: (() => boolean) | undefined;
  readonly #onError: ((error: unknown) => void) | undefined;
  #suppressErrors = false;
  #generation = 0;

  constructor(options?: WaitUntilTrackerOptions) {
    this.#isShuttingDown = options?.isShuttingDown;
    this.#onError = options?.onError;
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  setSuppressErrors(suppress: boolean): void {
    this.#suppressErrors = suppress;
  }

  track(promise: Promise<unknown>): void {
    const generation = this.#generation;
    let resolveTracked!: () => void;
    const tracked = new Promise<void>((resolve) => {
      resolveTracked = resolve;
    });
    this.#pending.set(tracked, resolveTracked);

    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      this.#pending.delete(tracked);
      resolveTracked();
    };

    const handleRejection = (error: unknown): void => {
      if (settled) {
        return;
      }
      finish();
      let shuttingDown = false;
      if (this.#isShuttingDown !== undefined) {
        try {
          shuttingDown = Boolean(this.#isShuttingDown());
        } catch {
          shuttingDown = false;
        }
      }
      if (
        generation === this.#generation &&
        !this.#suppressErrors &&
        !shuttingDown &&
        !isTeardownError(error) &&
        this.#onError !== undefined
      ) {
        try {
          this.#onError(error);
        } catch {
          // Never turn an error callback throw into an unhandled rejection.
        }
      }
    };

    try {
      attachSafePromiseHandlers(promise, finish, handleRejection);
    } catch (error) {
      handleRejection(error);
    }
  }

  async drain(options?: DrainWaitUntilOptions): Promise<void> {
    if (this.#pending.size === 0) {
      return;
    }

    const startGeneration = this.#generation;
    const drainAll = async (): Promise<void> => {
      while (this.#pending.size > 0 && this.#generation === startGeneration) {
        const batch = [...this.#pending.keys()];
        await Promise.allSettled(batch);
      }
    };

    const timeoutMs = options?.timeoutMs;
    if (timeoutMs === undefined || timeoutMs === Number.POSITIVE_INFINITY) {
      await drainAll();
      return;
    }

    const clampedMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(MAX_TIMEOUT_MS, timeoutMs) : 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let clearTimer: typeof clearTimeout | undefined;
    try {
      await Promise.race([
        drainAll(),
        new Promise<void>((resolve) => {
          clearTimer = clearTimeout;
          timer = setTimeout(resolve, clampedMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        (clearTimer ?? clearTimeout)(timer);
      }
    }
  }

  reset(): void {
    this.#generation += 1;
    const resolvers = [...this.#pending.values()];
    this.#pending.clear();
    for (const resolve of resolvers) {
      resolve();
    }
  }
}

interface ActiveWaitUntilEntry {
  readonly handler: WaitUntilHandler | null;
  previous: ActiveWaitUntilEntry | null;
}

interface WaitUntilState {
  readonly defaultTracker: WaitUntilTracker;
  activeEntry: ActiveWaitUntilEntry | null;
}

export interface ScopedWaitUntilHandle {
  readonly isLinked: () => boolean;
  readonly release: () => void;
}

const WAIT_UNTIL_STATE_KEY = Symbol.for("@ember/node-host/wait-until-state");

function getWaitUntilState(): WaitUntilState {
  const g = globalThis as unknown as Record<symbol, WaitUntilState | undefined>;
  let state = g[WAIT_UNTIL_STATE_KEY];
  if (state === undefined) {
    state = {
      defaultTracker: new WaitUntilTracker(),
      activeEntry: null,
    };
    g[WAIT_UNTIL_STATE_KEY] = state;
  }
  return state;
}

export function waitUntil(promise: Promise<unknown>): void {
  const state = getWaitUntilState();
  const handler = state.activeEntry?.handler ?? null;
  if (handler !== null) {
    handler(promise);
    return;
  }
  state.defaultTracker.track(promise);
}

/**
 * Installs a host/test handler for module-level `waitUntil(...)` calls.
 * Returns a restore function that only restores the previous entry if
 * this installation is still the active one. Passing `null` routes calls
 * back to the default tracker until restored.
 */
export function setWaitUntilHandler(handler: WaitUntilHandler | null): () => void {
  const state = getWaitUntilState();
  const entry: ActiveWaitUntilEntry = {
    handler,
    previous: state.activeEntry,
  };
  state.activeEntry = entry;
  return () => {
    const currentState = getWaitUntilState();
    if (currentState.activeEntry === entry) {
      currentState.activeEntry = entry.previous;
    }
  };
}

/**
 * @internal Not re-exported from the package barrel (`src/index.ts`).
 * Installs a scoped `waitUntil(...)` handler whose `release()` unlinks its exact
 * entry from the linked handler chain even if another handler was layered above it,
 * preventing disposed hosts from ever resurrecting when outer/inner handlers unwind.
 */
export function registerScopedWaitUntilHandler(
  handler: WaitUntilHandler | null,
): ScopedWaitUntilHandle {
  const state = getWaitUntilState();
  const entry: ActiveWaitUntilEntry = {
    handler,
    previous: state.activeEntry,
  };
  state.activeEntry = entry;
  let released = false;

  const isLinked = (): boolean => {
    if (released) {
      return false;
    }
    let cursor = getWaitUntilState().activeEntry;
    while (cursor !== null) {
      if (cursor === entry) {
        return true;
      }
      cursor = cursor.previous;
    }
    return false;
  };

  const release = (): void => {
    if (released) {
      return;
    }
    released = true;
    const currentState = getWaitUntilState();
    if (currentState.activeEntry === entry) {
      currentState.activeEntry = entry.previous;
      entry.previous = null;
      return;
    }
    let cursor = currentState.activeEntry;
    while (cursor !== null) {
      if (cursor.previous === entry) {
        cursor.previous = entry.previous;
        entry.previous = null;
        return;
      }
      cursor = cursor.previous;
    }
    entry.previous = null;
  };

  return { isLinked, release };
}

export function drainWaitUntil(options?: DrainWaitUntilOptions): Promise<void> {
  return getWaitUntilState().defaultTracker.drain(options);
}

export function resetWaitUntil(): void {
  const state = getWaitUntilState();
  state.activeEntry = null;
  state.defaultTracker.reset();
}

// ---------------------------------------------------------------------------
// Runtime helpers matching apps/worker/src/runtime.ts
// ---------------------------------------------------------------------------

/**
 * The client's IP address as reported by the configured proxy header, or
 * `CF-Connecting-IP` by default when `env.CLIENT_IP_HEADER` is unset/blank.
 */
export function clientIpOf(
  request: Request,
  env?: Pick<NodeHostEnv, "CLIENT_IP_HEADER">,
): string | null {
  const header = env?.CLIENT_IP_HEADER?.trim();
  if (!header) {
    return request.headers.get("CF-Connecting-IP");
  }
  const raw = request.headers.get(header);
  if (raw === null) {
    return null;
  }
  const first = raw.split(",")[0]?.trim();
  return first || null;
}

function toByteView(value: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (types.isArrayBuffer(value)) {
    return new Uint8Array(value);
  }
  throw new TypeError("timingSafeEqual arguments must be ArrayBuffer or ArrayBufferView.");
}

export function timingSafeEqual(
  a: ArrayBuffer | ArrayBufferView,
  b: ArrayBuffer | ArrayBufferView,
): boolean {
  const left = toByteView(a);
  const right = toByteView(b);
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  return cryptoTimingSafeEqual(left, right);
}

type FixedLengthStreamConstructor = new (
  expectedLength: number,
) => ReadableWritablePair<Uint8Array, Uint8Array>;

export function byteStream(length: number): ReadableWritablePair<Uint8Array, Uint8Array> {
  const FixedLengthStreamCtor = (
    globalThis as unknown as { FixedLengthStream?: FixedLengthStreamConstructor }
  ).FixedLengthStream;
  if (typeof FixedLengthStreamCtor === "function") {
    return new FixedLengthStreamCtor(length);
  }
  return new TransformStream<Uint8Array, Uint8Array>();
}
