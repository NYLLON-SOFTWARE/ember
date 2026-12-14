import { types } from "node:util";
import { catchPromiseRejection } from "./runtime-shim.ts";
import type {
  NodeCloseEventInit,
  NodeWebSocketEventMap,
  NodeWebSocketLike,
  WebSocketAcceptOptions,
  WebSocketBridge,
  WebSocketBridgeHandle,
  WebSocketHibernationController,
  WebSocketPairLike,
  WebSocketReadyState,
} from "./types.ts";

type AcceptMode = "none" | "local" | "hibernation" | "bridge";

type IncomingFrame =
  | { kind: "message"; data: string | ArrayBuffer }
  | { kind: "close"; code: number; reason: string; wasClean: boolean; deferMacrotask?: boolean }
  | { kind: "error"; error: unknown };

interface HandlerSlot<E extends Event> {
  listener: ((ev: E) => void) | null;
  wrapper: EventListener | null;
}

const textEncoder = new TextEncoder();

const NATIVE_SET_IMMEDIATE_KEY = Symbol.for("@ember/node-host/native-set-immediate");

function getNativeSetImmediate(): typeof globalThis.setImmediate {
  const g = globalThis as unknown as Record<symbol, typeof globalThis.setImmediate | undefined>;
  let fn = g[NATIVE_SET_IMMEDIATE_KEY];
  if (fn === undefined) {
    fn = globalThis.setImmediate;
    g[NATIVE_SET_IMMEDIATE_KEY] = fn;
  }
  return fn;
}

const nativeSetImmediate = getNativeSetImmediate();

const WS_REGISTRY_KEY = Symbol.for("@ember/node-host/ws-registry");

interface NodeWebSocketRegistryEntry {
  readonly prototype: object;
  readonly getAcceptMode: () => AcceptMode;
  readonly attachController: (controller: WebSocketHibernationController) => void;
  readonly attachBridge: (bridge: WebSocketBridge) => WebSocketBridgeHandle;
  readonly simulateAbnormalClose: (code: number, reason: string) => void;
  readonly simulateError: (error: unknown) => void;
  readonly dispose: () => void;
}

export interface WebSocketHibernationHandle {
  readonly simulateAbnormalClose: (code: number, reason: string) => void;
  readonly dispose: () => void;
}

function getNodeWebSocketRegistry(): WeakMap<object, NodeWebSocketRegistryEntry> {
  const g = globalThis as unknown as Record<
    symbol,
    WeakMap<object, NodeWebSocketRegistryEntry> | undefined
  >;
  let registry = g[WS_REGISTRY_KEY];
  if (registry === undefined) {
    registry = new WeakMap<object, NodeWebSocketRegistryEntry>();
    g[WS_REGISTRY_KEY] = registry;
  }
  return registry;
}

const wsRegistry = getNodeWebSocketRegistry();
const kNodeWebSocketBrand = Symbol.for("@ember/node-host/ws-brand");

const linkWebSocketPair: { link: (a: NodeWebSocket, b: NodeWebSocket) => void } = {
  link() {
    throw new Error("NodeWebSocket pair linker not initialized.");
  },
};

/**
 * Node's EventTarget rethrows a listener's error, or its promise's rejection, on process.nextTick,
 * which takes Node down, where workerd only logs it. So each listener is called through this.
 */
function callListener(
  listener: EventListener | EventListenerObject,
  thisArg: unknown,
  event: Event,
): void {
  try {
    const result: unknown =
      typeof listener === "function" ? listener.call(thisArg, event) : listener.handleEvent(event);
    if (result !== null && (typeof result === "object" || typeof result === "function")) {
      catchPromiseRejection(result, reportListenerError);
    }
  } catch (error) {
    reportListenerError(error);
  }
}

function reportListenerError(error: unknown): void {
  console.error("Uncaught exception in a WebSocket event listener:", error);
}

// The guard standing in for each listener added, by its type and capture, so removing it finds it.
const listenerGuards = new WeakMap<object, Map<string, EventListener>>();

function listenerKey(
  type: string,
  options: AddEventListenerOptions | EventListenerOptions | boolean | undefined,
): string {
  const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
  return `${capture ? "capture" : "bubble"}:${type}`;
}

function guardListener(listener: EventListener | EventListenerObject, key: string): EventListener {
  let guards = listenerGuards.get(listener);
  if (guards === undefined) {
    guards = new Map();
    listenerGuards.set(listener, guards);
  }
  let guard = guards.get(key);
  if (guard === undefined) {
    guard = function (this: unknown, event: Event): void {
      callListener(listener, this, event);
    };
    guards.set(key, guard);
  }
  return guard;
}

export class NodeCloseEvent extends Event {
  readonly #code: number;
  readonly #reason: string;
  readonly #wasClean: boolean;

  constructor(type: string, init?: NodeCloseEventInit) {
    if (arguments.length === 0) {
      throw new TypeError('The "type" argument must be specified');
    }
    super(type, {
      bubbles: Boolean(init?.bubbles),
      cancelable: Boolean(init?.cancelable),
      composed: Boolean(init?.composed),
    });
    this.#code = init?.code === undefined ? 0 : (Number(init.code) >>> 0) & 0xffff;
    this.#reason = init?.reason === undefined ? "" : String(init.reason);
    this.#wasClean = Boolean(init?.wasClean);
  }

  get code(): number {
    return this.#code;
  }

  get reason(): string {
    return this.#reason;
  }

  get wasClean(): boolean {
    return this.#wasClean;
  }
}

function isValidCloseCode(code: number): boolean {
  if (!Number.isInteger(code)) {
    return false;
  }
  if (code >= 1000 && code <= 1014) {
    return code !== 1004 && code !== 1005 && code !== 1006;
  }
  return code >= 3000 && code <= 4999;
}

function validateCloseArgs(
  code?: number,
  reason?: string,
): { code: number; reason: string } {
  if (code === undefined) {
    if (reason !== undefined) {
      throw new DOMException(
        "If you specify a WebSocket close reason, you must also specify a code.",
        "InvalidAccessError",
      );
    }
    return { code: 1005, reason: "" };
  }

  if (!isValidCloseCode(code)) {
    throw new DOMException(`Invalid WebSocket close code: ${code}.`, "InvalidAccessError");
  }

  const wireReason = reason === undefined ? "" : String(reason);
  if (textEncoder.encode(wireReason).byteLength > 123) {
    throw new DOMException(
      "WebSocket close reason must not be longer than 123 bytes when UTF-8 encoded.",
      "SyntaxError",
    );
  }

  return { code, reason: wireReason };
}

function clonePayload(data: string | ArrayBuffer | ArrayBufferView): string | ArrayBuffer {
  if (typeof data === "string") {
    return data;
  }
  if (types.isArrayBuffer(data)) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(new Uint8Array(data));
    return copy.buffer;
  }
  if (ArrayBuffer.isView(data)) {
    // Copy through a fresh Uint8Array so pooled Node Buffers, subarrays with
    // non-zero byteOffset, and SharedArrayBuffer views become exact ArrayBuffers.
    const copy = new Uint8Array(data.byteLength);
    copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return copy.buffer;
  }
  return String(data);
}

function createErrorEvent(error: unknown): Event {
  const message = error instanceof Error ? error.message : String(error);
  if (typeof globalThis.ErrorEvent === "function") {
    return new globalThis.ErrorEvent("error", { error, message });
  }
  return Object.assign(new Event("error"), { error, message });
}

function createCloseEvent(code: number, reason: string, wasClean: boolean): Event {
  const CloseEventCtor =
    typeof globalThis.CloseEvent === "function" ? globalThis.CloseEvent : NodeCloseEvent;
  return new CloseEventCtor("close", { code, reason, wasClean });
}

export class NodeWebSocket extends EventTarget implements NodeWebSocketLike {
  declare static readonly CONNECTING: 0;
  declare static readonly OPEN: 1;
  declare static readonly CLOSING: 2;
  declare static readonly CLOSED: 3;
  declare static readonly READY_STATE_CONNECTING: 0;
  declare static readonly READY_STATE_OPEN: 1;
  declare static readonly READY_STATE_CLOSING: 2;
  declare static readonly READY_STATE_CLOSED: 3;

  declare readonly CONNECTING: 0;
  declare readonly OPEN: 1;
  declare readonly CLOSING: 2;
  declare readonly CLOSED: 3;
  declare readonly READY_STATE_CONNECTING: 0;
  declare readonly READY_STATE_OPEN: 1;
  declare readonly READY_STATE_CLOSING: 2;
  declare readonly READY_STATE_CLOSED: 3;

  #peer: NodeWebSocket | null = null;
  #readyState: WebSocketReadyState = NodeWebSocket.OPEN;
  #acceptMode: AcceptMode = "none";
  #allowHalfOpen = false;
  #sentClose = false;
  #closedBySelf = false;
  #receivedClose = false;
  #closeQueued = false;
  #closeDispatched = false;
  #incomingQueue: IncomingFrame[] = [];
  #drainScheduled = false;
  #controller: WebSocketHibernationController | null = null;
  #bridge: WebSocketBridge | null = null;
  #binaryType: "arraybuffer" | "blob" = "arraybuffer";
  #hasAttachment = false;
  #attachment: unknown = null;

  readonly #openSlot: HandlerSlot<Event> = { listener: null, wrapper: null };
  readonly #messageSlot: HandlerSlot<MessageEvent> = { listener: null, wrapper: null };
  readonly #closeSlot: HandlerSlot<CloseEvent> = { listener: null, wrapper: null };
  readonly #errorSlot: HandlerSlot<Event> = { listener: null, wrapper: null };

  static {
    linkWebSocketPair.link = (a: NodeWebSocket, b: NodeWebSocket): void => {
      a.#peer = b;
      b.#peer = a;
    };
  }

  constructor() {
    super();
    wsRegistry.set(this, {
      prototype: Object.getPrototypeOf(this) as object,
      getAcceptMode: () => this.#acceptMode,
      attachController: (controller) => this.#attachController(controller),
      attachBridge: (bridge) => this.#attachBridge(bridge),
      simulateAbnormalClose: (code, reason) => this.#simulateAbnormalClose(code, reason),
      simulateError: (error) => this.#simulateError(error),
      dispose: () => this.#dispose(),
    });
  }

  get readyState(): WebSocketReadyState {
    return this.#readyState;
  }

  get url(): string | null {
    return null;
  }

  get protocol(): string {
    return "";
  }

  get extensions(): string {
    return "";
  }

  get bufferedAmount(): number {
    return 0;
  }

  get binaryType(): "arraybuffer" | "blob" {
    return this.#binaryType;
  }

  set binaryType(value: "arraybuffer" | "blob") {
    if (value === "arraybuffer" || value === "blob") {
      this.#binaryType = value;
    }
  }

  get onopen(): ((ev: Event) => void) | null {
    return this.#openSlot.listener;
  }

  set onopen(listener: ((ev: Event) => void) | null) {
    this.#setHandler("open", this.#openSlot, listener);
  }

  get onmessage(): ((ev: MessageEvent) => void) | null {
    return this.#messageSlot.listener;
  }

  set onmessage(listener: ((ev: MessageEvent) => void) | null) {
    this.#setHandler("message", this.#messageSlot, listener);
  }

  get onclose(): ((ev: CloseEvent) => void) | null {
    return this.#closeSlot.listener;
  }

  set onclose(listener: ((ev: CloseEvent) => void) | null) {
    this.#setHandler("close", this.#closeSlot, listener);
  }

  get onerror(): ((ev: Event) => void) | null {
    return this.#errorSlot.listener;
  }

  set onerror(listener: ((ev: Event) => void) | null) {
    this.#setHandler("error", this.#errorSlot, listener);
  }

  override addEventListener<K extends keyof NodeWebSocketEventMap>(
    type: K,
    listener: ((ev: NodeWebSocketEventMap[K]) => void) | EventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void;
  override addEventListener(
    type: string,
    listener: EventListener | EventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void;
  override addEventListener(
    type: string,
    listener: ((ev: never) => void) | EventListener | EventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void {
    if (!listener) {
      return;
    }
    const guard = guardListener(
      listener as EventListener | EventListenerObject,
      listenerKey(type, options),
    );
    super.addEventListener(type, guard, options);
  }

  override removeEventListener<K extends keyof NodeWebSocketEventMap>(
    type: K,
    listener: ((ev: NodeWebSocketEventMap[K]) => void) | EventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ): void;
  override removeEventListener(
    type: string,
    listener: EventListener | EventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ): void;
  override removeEventListener(
    type: string,
    listener: ((ev: never) => void) | EventListener | EventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ): void {
    if (!listener) {
      return;
    }
    // An aborted `signal` removes what was added, which is the guard itself.
    const guard = listenerGuards.get(listener)?.get(listenerKey(type, options));
    super.removeEventListener(
      type,
      guard ?? (listener as EventListener | EventListenerObject),
      options,
    );
  }

  accept(options?: WebSocketAcceptOptions): void {
    if (this.#acceptMode === "hibernation") {
      throw new TypeError("Can't accept() WebSocket after enabling hibernation.");
    }
    if (this.#acceptMode === "bridge") {
      throw new TypeError("Can't accept() WebSocket after attaching bridge.");
    }
    if (this.#acceptMode === "local") {
      return;
    }

    this.#acceptMode = "local";
    this.#allowHalfOpen = options?.allowHalfOpen === true;
    if (this.#incomingQueue.length > 0) {
      this.#scheduleNextDrain();
    }
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.#acceptMode === "none") {
      throw new TypeError(
        "You must call one of accept() or state.acceptWebSocket() on this WebSocket before sending messages.",
      );
    }
    if (this.#closedBySelf) {
      throw new TypeError("Can't call WebSocket send() after close().");
    }

    const payload = clonePayload(data);
    if (this.#readyState !== NodeWebSocket.OPEN) {
      return;
    }
    if (this.#peer && !this.#peer.#closeQueued && !this.#peer.#closeDispatched) {
      this.#peer.#enqueue({ kind: "message", data: payload });
    }
  }

  close(code?: number, reason?: string): void {
    const wire = validateCloseArgs(code, reason);

    if (this.#acceptMode === "none") {
      throw new TypeError(
        "You must call one of accept() or state.acceptWebSocket() on this WebSocket before sending messages.",
      );
    }
    this.#closedBySelf = true;
    if (this.#sentClose || this.#readyState === NodeWebSocket.CLOSED) {
      return;
    }

    this.#sentClose = true;
    this.#readyState = this.#receivedClose ? NodeWebSocket.CLOSED : NodeWebSocket.CLOSING;

    if (this.#peer && !this.#peer.#closeQueued && !this.#peer.#closeDispatched) {
      const deferMacrotask =
        this.#acceptMode === "hibernation" && this.#peer.#acceptMode === "local";
      this.#peer.#enqueue({
        kind: "close",
        code: wire.code,
        reason: wire.reason,
        wasClean: true,
        ...(deferMacrotask ? { deferMacrotask: true } : {}),
      });
    }
  }

  serializeAttachment(value: unknown): void {
    this.#attachment = structuredClone(value);
    this.#hasAttachment = true;
  }

  deserializeAttachment(): unknown {
    return this.#hasAttachment ? structuredClone(this.#attachment) : null;
  }

  #setHandler<E extends Event>(
    type: string,
    slot: HandlerSlot<E>,
    listener: ((ev: E) => void) | null,
  ): void {
    if (typeof listener === "function") {
      slot.listener = listener;
      if (slot.wrapper === null) {
        const wrapper: EventListener = (ev) => {
          const handler = slot.listener;
          if (handler !== null) {
            callListener(handler as EventListener, this, ev);
          }
        };
        slot.wrapper = wrapper;
        super.addEventListener(type, wrapper);
      }
      return;
    }

    if (slot.wrapper !== null) {
      super.removeEventListener(type, slot.wrapper);
      slot.wrapper = null;
    }
    slot.listener = null;
  }

  #enqueue(frame: IncomingFrame): void {
    if (this.#closeDispatched) {
      return;
    }
    if (frame.kind === "close") {
      if (this.#closeQueued) {
        return;
      }
      this.#closeQueued = true;
    } else if (this.#closeQueued) {
      return;
    }

    this.#incomingQueue.push(frame);
    if (this.#acceptMode !== "none") {
      this.#scheduleNextDrain();
    }
  }

  #scheduleNextDrain(): void {
    if (this.#drainScheduled || this.#incomingQueue.length === 0 || this.#acceptMode === "none") {
      return;
    }
    const next = this.#incomingQueue[0];
    let deferMacrotask = false;
    if (next !== undefined && next.kind === "close" && next.deferMacrotask === true) {
      next.deferMacrotask = false;
      deferMacrotask = true;
    }
    this.#drainScheduled = true;
    if (deferMacrotask) {
      nativeSetImmediate(() => this.#drain());
    } else {
      queueMicrotask(() => this.#drain());
    }
  }

  #drain(): void {
    try {
      while (this.#incomingQueue.length > 0 && this.#acceptMode !== "none") {
        if (this.#closeDispatched) {
          this.#incomingQueue.length = 0;
          break;
        }
        const frame = this.#incomingQueue[0];
        if (!frame) {
          break;
        }
        if (frame.kind === "close" && frame.deferMacrotask === true) {
          // Leave deferred close at the head so the finally block reschedules it via
          // nativeSetImmediate after current microtasks settle.
          break;
        }
        this.#incomingQueue.shift();
        if (frame.kind === "message") {
          this.#deliverMessage(frame.data);
        } else if (frame.kind === "error") {
          this.#deliverError(frame.error);
        } else {
          this.#deliverClose(frame.code, frame.reason, frame.wasClean);
          this.#incomingQueue.length = 0;
          break;
        }
      }
    } finally {
      this.#drainScheduled = false;
      if (
        this.#incomingQueue.length > 0 &&
        this.#acceptMode !== "none" &&
        !this.#closeDispatched
      ) {
        this.#scheduleNextDrain();
      }
    }
  }

  #deliverMessage(data: string | ArrayBuffer): void {
    if (this.#acceptMode === "hibernation") {
      this.#controller?.onMessage(this, data);
      return;
    }
    if (this.#acceptMode === "bridge") {
      this.#bridge?.send(data);
      return;
    }
    const payload =
      typeof data === "string" || this.#binaryType === "arraybuffer" ? data : new Blob([data]);
    this.dispatchEvent(new MessageEvent("message", { data: payload }));
  }

  #deliverError(error: unknown): void {
    if (this.#acceptMode === "hibernation") {
      this.#controller?.onError(this, error);
      return;
    }
    if (this.#acceptMode === "bridge") {
      this.#bridge?.error?.(error);
      return;
    }
    this.dispatchEvent(createErrorEvent(error));
  }

  #deliverClose(code: number, reason: string, wasClean: boolean): void {
    if (this.#closeDispatched) {
      return;
    }
    this.#receivedClose = true;
    this.#closeDispatched = true;

    if (!wasClean) {
      this.#sentClose = true;
      this.#readyState = NodeWebSocket.CLOSED;
    } else if (this.#acceptMode === "local") {
      if (!this.#sentClose && !this.#allowHalfOpen) {
        // Match workerd default (allowHalfOpen: false): auto-reciprocate Close so
        // server-initiated closes complete the handshake and trigger DO webSocketClose.
        this.#sentClose = true;
        this.#readyState = NodeWebSocket.CLOSED;
        if (this.#peer && !this.#peer.#closeQueued && !this.#peer.#closeDispatched) {
          this.#peer.#enqueue({ kind: "close", code, reason, wasClean: true });
        }
      } else {
        this.#readyState = this.#sentClose ? NodeWebSocket.CLOSED : NodeWebSocket.CLOSING;
      }
    } else {
      // Hibernation DOs echo ws.close() in webSocketClose; bridged TCP sockets
      // receive the peer's Close reply via WebSocketBridgeHandle.deliverClose.
      this.#readyState = this.#sentClose ? NodeWebSocket.CLOSED : NodeWebSocket.CLOSING;
    }

    if (this.#acceptMode === "hibernation") {
      this.#controller?.onClose(this, code, reason, wasClean);
      return;
    }
    if (this.#acceptMode === "bridge") {
      this.#bridge?.close(code, reason, wasClean);
      return;
    }
    this.dispatchEvent(createCloseEvent(code, reason, wasClean));
  }

  #attachController(controller: WebSocketHibernationController): void {
    if (this.#readyState === NodeWebSocket.CLOSED) {
      throw new TypeError("Cannot accept a closed WebSocket.");
    }
    if (this.#acceptMode !== "none") {
      throw new Error(
        "Cannot call `acceptWebSocket()` if the WebSocket was already accepted via `accept()`",
      );
    }
    this.#acceptMode = "hibernation";
    this.#controller = controller;
    if (this.#incomingQueue.length > 0) {
      this.#scheduleNextDrain();
    }
  }

  #attachBridge(bridge: WebSocketBridge): WebSocketBridgeHandle {
    if (this.#acceptMode !== "none") {
      throw new Error("Cannot attach bridge to a WebSocket that was already accepted");
    }
    this.#acceptMode = "bridge";
    this.#bridge = bridge;
    if (this.#incomingQueue.length > 0) {
      this.#scheduleNextDrain();
    }

    return {
      deliverMessage: (data: string | ArrayBuffer | ArrayBufferView): void => {
        if (this.#sentClose || this.#readyState === NodeWebSocket.CLOSED) {
          return;
        }
        const payload = clonePayload(data);
        if (this.#peer && !this.#peer.#closeQueued && !this.#peer.#closeDispatched) {
          this.#peer.#enqueue({ kind: "message", data: payload });
        }
      },
      deliverClose: (code = 1005, reason = ""): void => {
        if (this.#sentClose || this.#readyState === NodeWebSocket.CLOSED) {
          return;
        }
        this.#sentClose = true;
        this.#readyState = this.#receivedClose ? NodeWebSocket.CLOSED : NodeWebSocket.CLOSING;
        if (this.#peer && !this.#peer.#closeQueued && !this.#peer.#closeDispatched) {
          this.#peer.#enqueue({
            kind: "close",
            code,
            reason: String(reason),
            wasClean: true,
          });
        }
      },
      terminate: (code = 1006, reason = ""): void => {
        this.#sentClose = true;
        this.#receivedClose = true;
        this.#closeQueued = true;
        this.#closeDispatched = true;
        this.#readyState = NodeWebSocket.CLOSED;
        this.#incomingQueue.length = 0;
        if (this.#peer && !this.#peer.#closeQueued && !this.#peer.#closeDispatched) {
          this.#peer.#enqueue({
            kind: "close",
            code,
            reason: String(reason),
            wasClean: false,
          });
        }
      },
      deliverError: (error: unknown): void => {
        if (this.#peer && !this.#peer.#closeQueued && !this.#peer.#closeDispatched) {
          this.#peer.#enqueue({ kind: "error", error });
        }
      },
    };
  }

  #simulateAbnormalClose(code: number, reason: string): void {
    const frame: IncomingFrame = { kind: "close", code, reason, wasClean: false };
    this.#enqueue(frame);
    if (this.#peer && !this.#peer.#closeQueued && !this.#peer.#closeDispatched) {
      this.#peer.#enqueue(frame);
    }
  }

  #simulateError(error: unknown): void {
    this.#enqueue({ kind: "error", error });
  }

  #dispose(): void {
    this.#incomingQueue.length = 0;
    this.#controller = null;
    this.#bridge = null;
    this.#peer = null;
    this.#readyState = NodeWebSocket.CLOSED;
    this.#sentClose = true;
    this.#receivedClose = true;
    this.#closeQueued = true;
    this.#closeDispatched = true;
  }
}

const READY_STATE_DESCRIPTORS: PropertyDescriptorMap = {
  CONNECTING: { value: 0, writable: false, enumerable: true, configurable: false },
  OPEN: { value: 1, writable: false, enumerable: true, configurable: false },
  CLOSING: { value: 2, writable: false, enumerable: true, configurable: false },
  CLOSED: { value: 3, writable: false, enumerable: true, configurable: false },
  READY_STATE_CONNECTING: { value: 0, writable: false, enumerable: true, configurable: false },
  READY_STATE_OPEN: { value: 1, writable: false, enumerable: true, configurable: false },
  READY_STATE_CLOSING: { value: 2, writable: false, enumerable: true, configurable: false },
  READY_STATE_CLOSED: { value: 3, writable: false, enumerable: true, configurable: false },
};
Object.defineProperties(NodeWebSocket, READY_STATE_DESCRIPTORS);
Object.defineProperties(NodeWebSocket.prototype, READY_STATE_DESCRIPTORS);
Object.defineProperty(NodeWebSocket.prototype, kNodeWebSocketBrand, {
  value: true,
  writable: false,
  enumerable: false,
  configurable: false,
});

export class WebSocketPair implements WebSocketPairLike {
  readonly 0: NodeWebSocket;
  readonly 1: NodeWebSocket;

  constructor() {
    const client = new NodeWebSocket();
    const server = new NodeWebSocket();
    linkWebSocketPair.link(client, server);
    this[0] = client;
    this[1] = server;
  }

  *[Symbol.iterator](): IterableIterator<NodeWebSocket> {
    yield this[0];
    yield this[1];
  }
}

function getValidNodeWebSocketEntry(value: unknown): NodeWebSocketRegistryEntry | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const entry = wsRegistry.get(value);
  if (entry === undefined) {
    return undefined;
  }
  if (
    Object.getPrototypeOf(value) !== entry.prototype ||
    (value as Record<symbol, unknown>)[kNodeWebSocketBrand] !== true
  ) {
    return undefined;
  }
  return entry;
}

export function isNodeWebSocket(value: unknown): value is NodeWebSocket {
  return getValidNodeWebSocketEntry(value) !== undefined;
}

export function getNodeWebSocketAcceptMode(ws: unknown): AcceptMode | undefined {
  return getValidNodeWebSocketEntry(ws)?.getAcceptMode();
}

function assertNodeWebSocketEntry(ws: NodeWebSocketLike): NodeWebSocketRegistryEntry {
  const entry = getValidNodeWebSocketEntry(ws);
  if (entry === undefined) {
    throw new TypeError("Expected a NodeWebSocket created by WebSocketPair.");
  }
  return entry;
}

export function attachWebSocketController(
  ws: NodeWebSocketLike,
  controller: WebSocketHibernationController,
): WebSocketHibernationHandle {
  const entry = assertNodeWebSocketEntry(ws);
  entry.attachController(controller);
  return {
    simulateAbnormalClose: entry.simulateAbnormalClose,
    dispose: entry.dispose,
  };
}

export function attachWebSocketBridge(
  ws: NodeWebSocketLike,
  bridge: WebSocketBridge,
): WebSocketBridgeHandle {
  return assertNodeWebSocketEntry(ws).attachBridge(bridge);
}

export function simulateWebSocketAbnormalClose(
  ws: NodeWebSocketLike,
  code = 1006,
  reason = "",
): void {
  assertNodeWebSocketEntry(ws).simulateAbnormalClose(code, reason);
}

export function simulateWebSocketError(ws: NodeWebSocketLike, error: unknown): void {
  assertNodeWebSocketEntry(ws).simulateError(error);
}

export function disposeWebSocket(ws: NodeWebSocketLike): void {
  assertNodeWebSocketEntry(ws).dispose();
}
