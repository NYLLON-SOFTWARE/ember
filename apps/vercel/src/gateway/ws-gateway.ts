import { randomUUID } from "node:crypto";
import type http from "node:http";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket as WsWebSocket, WebSocketServer, type RawData } from "ws";
import {
  isBodylessStatus,
  isValidWireCloseCode,
  sanitizeStatusMessage,
  truncateCloseReason,
  type ControlEnvelope,
  type HeaderPair,
  type RelayOutEnvelope,
} from "../relay/protocol.ts";
import type { EmberRelay } from "../relay/redis-relay.ts";
import { buildForwardHeaders, reconstructRequestUrl } from "./client-ip.ts";

/** Exact ping/pong contract configured via `setWebSocketAutoResponse` in ChatRoom and Workspace. */
export const LOCAL_PING_PAYLOAD = '{"type":"ping"}';
export const LOCAL_PONG_PAYLOAD = '{"type":"pong"}';

/** Matches `apps/worker/src/sockets.ts` (`MAX_WORKSPACE_FRAME_SIZE`, `MAX_ROOM_FRAME_SIZE`). */
export const MAX_WORKSPACE_FRAME_BYTES = 1 << 10; // 1 KiB
export const MAX_ROOM_FRAME_BYTES = 1 << 20; // 1 MiB

/** Set above 1 MiB so oversized frames reach our clean `1009 "Message too big"` handler. */
const WS_SERVER_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

export const DEFAULT_WS_CUTOFF_MIN_MS = 680_000;
export const DEFAULT_WS_CUTOFF_MAX_MS = 740_000;
const DEFAULT_OPEN_TIMEOUT_MS = 15_000;
const DEFAULT_FAILOVER_STAGGER_MIN_MS = 250;
const DEFAULT_FAILOVER_STAGGER_MAX_MS = 4_000;
const DEFAULT_FAILOVER_STAGGER_LARGE_MAX_MS = 8_000;
const LARGE_STAGGER_SOCKET_THRESHOLD = 25;
/** Default per-socket outbound buffer cap (16 MiB) coordinated with Daemon outbound queue for large ChatRoom opening-history frames. */
export const DEFAULT_MAX_WS_BUFFERED_BYTES = 16 * 1024 * 1024;
/** Default per-socket inbound client-to-Redis queue cap (4 MiB) before disconnecting a flooding client. */
export const DEFAULT_MAX_WS_INBOUND_BUFFERED_BYTES = 4 * 1024 * 1024;
/** Minimum per-frame memory accounting overhead so tiny frames cannot queue unbounded closures. */
const MIN_QUEUED_FRAME_OVERHEAD_BYTES = 1_024;
/** Default interval (20 s) for flushing batched `ws.heartbeat` liveness updates to the Daemon. */
export const DEFAULT_HEARTBEAT_FLUSH_MS = 20_000;
/**
 * Default minimum delay (20 ms) after `wss.handleUpgrade` before sending a Daemon `ws.close`
 * frame (e.g. `closedAtOnce(4004)`), giving edge WS proxies a tick to flush the `101` upgrade.
 */
export const DEFAULT_BUFFERED_CLOSE_DELAY_MS = 20;
/**
 * Default grace window (50 ms) after sending a server-initiated WebSocket Close frame before
 * sending TCP FIN (`rawSocket.end()`). Prevents 2 s browser / 30 s Node `ws` stalls when an edge
 * WS proxy forwards the Close frame to the client without relaying the client's Close echo back.
 */
export const DEFAULT_SERVER_CLOSE_FIN_MS = 50;

const ROOM_SOCKET_RE = /^\/api\/rooms\/[^/]+\/socket$/;
const ROOM_HUDDLE_RE = /^\/api\/rooms\/[^/]+\/huddle$/;
const WS_KEY_RE = /^[+/0-9A-Za-z]{22}==$/;
const CRLF_RE = /[\r\n]/g;

const SKIPPED_UPGRADE_HEADERS = new Set([
  "upgrade",
  "connection",
  "sec-websocket-accept",
  "sec-websocket-extensions",
  "content-length",
  "transfer-encoding",
]);

export type WsRouteKind = "workspace" | "room" | "huddle";

export interface WsRouteSpec {
  readonly kind: WsRouteKind;
  readonly maxFrameBytes: number;
}

export function classifyWsPath(pathname: string): WsRouteSpec | null {
  if (pathname === "/api/socket") {
    return { kind: "workspace", maxFrameBytes: MAX_WORKSPACE_FRAME_BYTES };
  }
  if (ROOM_SOCKET_RE.test(pathname)) {
    return { kind: "room", maxFrameBytes: MAX_ROOM_FRAME_BYTES };
  }
  if (ROOM_HUDDLE_RE.test(pathname)) {
    return { kind: "huddle", maxFrameBytes: MAX_ROOM_FRAME_BYTES };
  }
  return null;
}

export interface EmberWsGatewayOptions {
  readonly relay: EmberRelay;
  readonly gatewayId?: string;
  readonly openTimeoutMs?: number;
  /** Minimum socket lifetime before proactive `1012` rotation (default 680 s). */
  readonly cutoffMinMs?: number;
  /** Maximum socket lifetime before proactive `1012` rotation (default 740 s). */
  readonly cutoffMaxMs?: number;
  /** Minimum stagger delay before `1012` rotation on `host.started` failover (default 250 ms). */
  readonly failoverStaggerMinMs?: number;
  /** Maximum stagger delay on `host.started` failover with < 25 sockets (default 4,000 ms). */
  readonly failoverStaggerMaxMs?: number;
  /** Maximum stagger delay on `host.started` failover with >= 25 sockets (default 8,000 ms). */
  readonly failoverStaggerLargeMaxMs?: number;
  /** Maximum outbound buffered bytes per client before disconnecting a slow consumer (default 4 MiB). */
  readonly maxBufferedBytes?: number;
  /** Maximum queued inbound client-to-Redis bytes per socket before disconnecting a flooding client (default 4 MiB). */
  readonly maxInboundBufferedBytes?: number;
  /** Interval for flushing batched `ws.heartbeat` updates to refresh Daemon autoResponseTimestamp (default 20 s). */
  readonly heartbeatFlushMs?: number;
  /** Minimum delay after `wss.handleUpgrade` before sending a Daemon `ws.close` (default 20 ms). */
  readonly bufferedCloseDelayMs?: number;
  /** Grace window after a server-initiated WS Close frame before flushing TCP FIN (default 50 ms). */
  readonly serverCloseFinMs?: number;
  readonly defaultProto?: "http" | "https";
  readonly trustSocketRemoteAddress?: boolean;
  /** Optional random source `[0, 1)` for deterministic jitter testing. */
  readonly random?: () => number;
}

interface BufferedFrame {
  readonly encoding: "utf8" | "base64";
  readonly data: string;
}

interface BufferedClose {
  readonly code: number;
  readonly reason: string;
  readonly wasClean: boolean;
}

interface ManagedSocket {
  readonly socketId: string;
  readonly kind: WsRouteKind;
  readonly maxFrameBytes: number;
  readonly rawSocket: Duplex;
  readonly openAbort: AbortController;
  state: "opening" | "upgrading" | "open" | "closed";
  leaseGen: number;
  ws: WsWebSocket | null;
  upgradedAt: number;
  publishedOpen: boolean;
  openTimer: ReturnType<typeof setTimeout> | null;
  cutoffTimer: ReturnType<typeof setTimeout> | null;
  failoverTimer: ReturnType<typeof setTimeout> | null;
  closedByDaemon: boolean;
  closedByFailover: boolean;
  dropQueuedFrames: boolean;
  publishChain: Promise<void>;
  pendingPublishBytes: number;
  readonly bufferedFrames: BufferedFrame[];
  bufferedBytes: number;
  bufferedClose: BufferedClose | null;
  resolveOpen: ((result: OpenOutcome) => void) | null;
  readonly onRawSocketClosed: () => void;
  readonly onRawSocketError: () => void;
}

class WsOpenAbortedError extends Error {
  constructor() {
    super("WebSocket upgrade aborted.");
    this.name = "WsOpenAbortedError";
  }
}

function raceWsAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new WsOpenAbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new WsOpenAbortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

type RejectedOpenOutcome = {
  readonly ok: false;
  readonly status: number;
  readonly statusText?: string;
  readonly headers: readonly HeaderPair[];
  readonly bodyB64?: string;
};

type OpenOutcome =
  | { readonly ok: true; readonly leaseGen: number; readonly headers: readonly HeaderPair[] }
  | RejectedOpenOutcome;

function isRejectedOpenOutcome(outcome: OpenOutcome): outcome is RejectedOpenOutcome {
  return !outcome.ok;
}

function rawDataByteLength(data: RawData): number {
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) {
    let total = 0;
    for (const part of data) total += part.byteLength;
    return total;
  }
  return data.byteLength;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function safeCloseWs(ws: WsWebSocket, code: number, reason: string, wasClean: boolean): void {
  if (ws.readyState === WsWebSocket.CLOSED || ws.readyState === WsWebSocket.CLOSING) {
    return;
  }
  try {
    if (!wasClean) {
      if (isValidWireCloseCode(code)) {
        ws.close(code, truncateCloseReason(reason));
      } else {
        ws.terminate();
      }
      return;
    }
    if (code === 1005) {
      ws.close();
      return;
    }
    if (isValidWireCloseCode(code)) {
      ws.close(code, truncateCloseReason(reason));
    } else {
      ws.close(1000);
    }
  } catch {
    try {
      ws.terminate();
    } catch {
      // Ignore secondary teardown errors.
    }
  }
}

function writeRawHttpResponse(
  socket: Duplex,
  status: number,
  statusText: string | undefined,
  headers: readonly HeaderPair[],
  body?: Buffer,
): void {
  if (socket.destroyed || !socket.writable) {
    socket.destroy();
    return;
  }
  const bodyBuf = body && !isBodylessStatus(status) ? body : Buffer.alloc(0);
  const cleanStatus = sanitizeStatusMessage(statusText, status);
  const lines: string[] = [`HTTP/1.1 ${status} ${cleanStatus}`];
  const setCookies: string[] = [];

  for (const [rawName, rawValue] of headers) {
    const cleanName = rawName.replace(CRLF_RE, "").trim();
    if (!cleanName) continue;
    const lower = cleanName.toLowerCase();
    if (
      lower === "connection" ||
      lower === "transfer-encoding" ||
      lower === "content-length"
    ) {
      continue;
    }
    const cleanValue = rawValue.replace(CRLF_RE, "");
    if (lower === "set-cookie") {
      setCookies.push(cleanValue);
      continue;
    }
    lines.push(`${cleanName}: ${cleanValue}`);
  }
  for (const cookie of setCookies) {
    lines.push(`Set-Cookie: ${cookie}`);
  }
  if (!isBodylessStatus(status)) {
    lines.push(`Content-Length: ${bodyBuf.byteLength}`);
  }
  lines.push("Connection: close");

  socket.once("finish", () => {
    socket.destroy();
  });
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  if (bodyBuf.byteLength > 0) {
    socket.end(bodyBuf);
  } else {
    socket.end();
  }
}

function formatExtraUpgradeHeaders(headers: readonly HeaderPair[]): string[] {
  const lines: string[] = [];
  for (const [rawName, rawValue] of headers) {
    const cleanName = rawName.replace(CRLF_RE, "").trim();
    if (!cleanName) continue;
    const lower = cleanName.toLowerCase();
    if (SKIPPED_UPGRADE_HEADERS.has(lower)) continue;
    const cleanValue = rawValue.replace(CRLF_RE, "");
    lines.push(`${cleanName}: ${cleanValue}`);
  }
  return lines;
}

/**
 * Fluid Compute WebSocket gateway (`maxDuration: 800`):
 * - validates upgrade routes and defers `wss.handleUpgrade` until Daemon approves (`ws.opened`)
 * - buffers early frames & `closedAtOnce(4004)` closes across `wss.handleUpgrade`
 * - answers exact `{"type":"ping"}` locally with `{"type":"pong"}` (0 Redis commands)
 * - enforces per-route frame-size limits (`1009`) before publishing to Redis
 * - rotates sockets proactively with jittered `1012` closes (680–740 s) and staggered `1012` on failover.
 */
export class EmberWsGateway {
  readonly gatewayId: string;
  readonly #relay: EmberRelay;
  readonly #openTimeoutMs: number;
  readonly #cutoffMinMs: number;
  readonly #cutoffMaxMs: number;
  readonly #failoverStaggerMinMs: number;
  readonly #failoverStaggerMaxMs: number;
  readonly #failoverStaggerLargeMaxMs: number;
  readonly #maxBufferedBytes: number;
  readonly #maxInboundBufferedBytes: number;
  readonly #heartbeatFlushMs: number;
  readonly #bufferedCloseDelayMs: number;
  readonly #serverCloseFinMs: number;
  readonly #defaultProto: "http" | "https";
  readonly #trustSocketRemoteAddress: boolean;
  readonly #random: () => number;

  readonly #wss: WebSocketServer;
  readonly #extraUpgradeHeaders = new WeakMap<IncomingMessage, readonly string[]>();
  readonly #abort = new AbortController();
  readonly #sockets = new Map<string, ManagedSocket>();
  readonly #deferredCloses = new Map<ReturnType<typeof setTimeout>, WsWebSocket>();
  readonly #pendingHeartbeats = new Set<string>();
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  #startPromise: Promise<void> | null = null;
  #closed = false;
  #highestLeaseGen = 0;
  #lastHandledHostStartedGen = 0;

  constructor(options: EmberWsGatewayOptions) {
    this.#relay = options.relay;
    this.gatewayId = options.gatewayId ?? `gw-ws-${randomUUID()}`;
    this.#openTimeoutMs = options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
    this.#cutoffMinMs = options.cutoffMinMs ?? DEFAULT_WS_CUTOFF_MIN_MS;
    this.#cutoffMaxMs = Math.max(this.#cutoffMinMs, options.cutoffMaxMs ?? DEFAULT_WS_CUTOFF_MAX_MS);
    this.#failoverStaggerMinMs = options.failoverStaggerMinMs ?? DEFAULT_FAILOVER_STAGGER_MIN_MS;
    this.#failoverStaggerMaxMs = Math.max(
      this.#failoverStaggerMinMs,
      options.failoverStaggerMaxMs ?? DEFAULT_FAILOVER_STAGGER_MAX_MS,
    );
    this.#failoverStaggerLargeMaxMs = Math.max(
      this.#failoverStaggerMaxMs,
      options.failoverStaggerLargeMaxMs ?? DEFAULT_FAILOVER_STAGGER_LARGE_MAX_MS,
    );
    this.#maxBufferedBytes = Math.max(
      1024,
      options.maxBufferedBytes ?? DEFAULT_MAX_WS_BUFFERED_BYTES,
    );
    this.#maxInboundBufferedBytes = Math.max(
      1024,
      options.maxInboundBufferedBytes ??
        options.maxBufferedBytes ??
        DEFAULT_MAX_WS_INBOUND_BUFFERED_BYTES,
    );
    this.#heartbeatFlushMs = Math.max(
      50,
      options.heartbeatFlushMs ?? DEFAULT_HEARTBEAT_FLUSH_MS,
    );
    this.#bufferedCloseDelayMs = Math.max(
      0,
      options.bufferedCloseDelayMs ?? DEFAULT_BUFFERED_CLOSE_DELAY_MS,
    );
    this.#serverCloseFinMs = Math.max(
      0,
      options.serverCloseFinMs ?? DEFAULT_SERVER_CLOSE_FIN_MS,
    );
    this.#defaultProto = options.defaultProto ?? "https";
    this.#trustSocketRemoteAddress = options.trustSocketRemoteAddress ?? false;
    this.#random = options.random ?? Math.random;

    this.#wss = new WebSocketServer({
      noServer: true,
      maxPayload: WS_SERVER_MAX_PAYLOAD_BYTES,
    });
    this.#wss.on("headers", (headers: string[], req: IncomingMessage) => {
      const extra = this.#extraUpgradeHeaders.get(req);
      if (extra) {
        this.#extraUpgradeHeaders.delete(req);
        headers.push(...extra);
      }
    });
  }

  get activeSockets(): number {
    return this.#sockets.size;
  }

  get highestLeaseGen(): number {
    return this.#highestLeaseGen;
  }

  attachToServer(server: http.Server): void {
    server.on("upgrade", (req, socket, head) => {
      void this.handleUpgrade(req, socket, head);
    });
  }

  start(): Promise<void> {
    if (this.#closed) {
      return Promise.reject(new Error("EmberWsGateway has been closed."));
    }
    if (this.#startPromise !== null) {
      return this.#startPromise;
    }

    this.#startHeartbeatLoop();

    this.#startPromise = new Promise<void>((resolve) => {
      let remaining = 2;
      const markReady = () => {
        remaining -= 1;
        if (remaining <= 0) resolve();
      };

      void this.#relay
        .consumeOut(this.gatewayId, this.#abort.signal, (msg) => this.#onRelayOut(msg), {
          onReady: markReady,
        })
        .catch(() => {});

      void this.#relay
        .subscribeControl(this.#abort.signal, (msg) => this.#onControl(msg), {
          onReady: markReady,
        })
        .catch(() => {});
    });

    return this.#startPromise;
  }

  #startHeartbeatLoop(): void {
    if (this.#heartbeatTimer !== null) return;
    this.#heartbeatTimer = setInterval(() => {
      this.#flushHeartbeats();
    }, this.#heartbeatFlushMs);
    this.#heartbeatTimer.unref?.();
  }

  #flushHeartbeats(): void {
    if (this.#closed || this.#pendingHeartbeats.size === 0) return;
    const socketIds = [...this.#pendingHeartbeats];
    this.#pendingHeartbeats.clear();
    void this.#relay
      .publishIn({
        type: "ws.heartbeat",
        gatewayId: this.gatewayId,
        socketIds,
      })
      .catch(() => {});
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#abort.abort();
    if (this.#heartbeatTimer !== null) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
    this.#pendingHeartbeats.clear();

    for (const [timer, ws] of this.#deferredCloses) {
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {
        // Ignore secondary teardown errors.
      }
    }
    this.#deferredCloses.clear();

    for (const entry of [...this.#sockets.values()]) {
      entry.openAbort.abort();
      entry.dropQueuedFrames = true;
      this.#clearTimers(entry);
      entry.rawSocket.off("close", entry.onRawSocketClosed);
      if (entry.resolveOpen) {
        const resolve = entry.resolveOpen;
        entry.resolveOpen = null;
        resolve({
          ok: false,
          status: 503,
          headers: [["Retry-After", "2"]],
          bodyB64: Buffer.from("Service Unavailable").toString("base64"),
        });
      }
      entry.state = "closed";
      if (entry.ws) {
        safeCloseWs(entry.ws, 1012, "Service Restart", true);
        if (!entry.rawSocket.destroyed && !entry.rawSocket.writableEnded) {
          entry.rawSocket.end();
        }
      } else if (!entry.rawSocket.destroyed) {
        entry.rawSocket.destroy();
      }
    }
    this.#sockets.clear();
    await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    // Always install a socket error handler synchronously before any async work or response
    // writes so a TCP reset (`ECONNRESET`) during pre-upgrade waits never crashes the process.
    let activeEntry: ManagedSocket | null = null;
    const onPreUpgradeSocketError = () => {
      if (activeEntry && (activeEntry.state === "opening" || activeEntry.state === "upgrading")) {
        this.#abortOpeningSocket(activeEntry, "socket_error");
      }
      if (!socket.destroyed) {
        socket.destroy();
      }
    };
    socket.on("error", onPreUpgradeSocketError);

    if (this.#closed) {
      writeRawHttpResponse(
        socket,
        503,
        "Service Unavailable",
        [
          ["Content-Type", "text/plain; charset=utf-8"],
          ["Retry-After", "2"],
        ],
        Buffer.from("Service Unavailable"),
      );
      return;
    }

    const parsedUrl = reconstructRequestUrl(req, { defaultProto: this.#defaultProto });
    if (parsedUrl === null) {
      writeRawHttpResponse(socket, 400, "Bad Request", [], Buffer.from("Bad Request"));
      return;
    }

    const route = classifyWsPath(parsedUrl.pathname);
    if (route === null) {
      writeRawHttpResponse(socket, 404, "Not Found", [], Buffer.from("Not Found"));
      return;
    }

    const upgradeHeader = req.headers.upgrade;
    const wsKey = req.headers["sec-websocket-key"];
    if (
      typeof upgradeHeader !== "string" ||
      upgradeHeader.toLowerCase() !== "websocket" ||
      typeof wsKey !== "string" ||
      !WS_KEY_RE.test(wsKey)
    ) {
      writeRawHttpResponse(socket, 400, "Bad Request", [], Buffer.from("Invalid WebSocket upgrade"));
      return;
    }

    const headers = buildForwardHeaders(req, {
      defaultProto: this.#defaultProto,
      trustSocketRemoteAddress: this.#trustSocketRemoteAddress,
      isWebSocket: true,
    });

    const socketId = randomUUID();
    const openAbort = new AbortController();
    let resolveOpen!: (outcome: OpenOutcome) => void;
    const openPromise = new Promise<OpenOutcome>((resolve) => {
      resolveOpen = resolve;
    });

    const entry: ManagedSocket = {
      socketId,
      kind: route.kind,
      maxFrameBytes: route.maxFrameBytes,
      rawSocket: socket,
      openAbort,
      state: "opening",
      leaseGen: this.#highestLeaseGen,
      ws: null,
      upgradedAt: 0,
      publishedOpen: false,
      openTimer: null,
      cutoffTimer: null,
      failoverTimer: null,
      closedByDaemon: false,
      closedByFailover: false,
      dropQueuedFrames: false,
      publishChain: Promise.resolve(),
      pendingPublishBytes: 0,
      bufferedFrames: [],
      bufferedBytes: 0,
      bufferedClose: null,
      resolveOpen,
      onRawSocketClosed: () => {
        if (entry.state === "opening" || entry.state === "upgrading") {
          this.#abortOpeningSocket(entry, "upgrade_aborted");
        }
      },
      onRawSocketError: onPreUpgradeSocketError,
    };
    activeEntry = entry;

    socket.once("close", entry.onRawSocketClosed);
    this.#sockets.set(socketId, entry);

    // Arm the open deadline BEFORE `start()` and `publishIn(ws.open)` so a Redis outage
    // cleanly returns `503 Retry-After: 2` instead of hanging until platform timeout.
    entry.openTimer = setTimeout(() => {
      if (entry.state !== "opening") return;
      entry.openAbort.abort();
      const shouldNotifyDaemon = entry.publishedOpen;
      const resolve = entry.resolveOpen;
      entry.resolveOpen = null;
      resolve?.({
        ok: false,
        status: 503,
        statusText: "Service Unavailable",
        headers: [
          ["Content-Type", "text/plain; charset=utf-8"],
          ["Retry-After", "2"],
        ],
        bodyB64: Buffer.from("Service Unavailable").toString("base64"),
      });
      if (shouldNotifyDaemon) {
        void this.#relay
          .publishIn({
            type: "ws.close",
            socketId,
            gatewayId: this.gatewayId,
            code: 1006,
            reason: "open_timeout",
            wasClean: false,
          })
          .catch(() => {});
      }
    }, this.#openTimeoutMs);
    entry.openTimer.unref?.();

    try {
      await raceWsAbort(this.start(), openAbort.signal);
      if (entry.state === "closed" || socket.destroyed || this.#closed) {
        this.#cleanupSocket(entry);
        return;
      }

      entry.publishedOpen = true;
      await raceWsAbort(
        this.#relay.publishIn({
          type: "ws.open",
          socketId,
          gatewayId: this.gatewayId,
          url: parsedUrl.href,
          headers,
          sentAt: Date.now(),
        }),
        openAbort.signal,
      );
    } catch (error) {
      if (error instanceof WsOpenAbortedError) {
        // Deadline timer, socket close/error, or gateway shutdown already settled openPromise.
        const outcome = await openPromise;
        if (entry.state !== "closed") {
          this.#cleanupSocket(entry);
        }
        if (isRejectedOpenOutcome(outcome) && !socket.destroyed && outcome.status !== 499) {
          writeRawHttpResponse(
            socket,
            outcome.status,
            outcome.statusText,
            outcome.headers,
            outcome.bodyB64 ? Buffer.from(outcome.bodyB64, "base64") : undefined,
          );
        }
        return;
      }
      this.#cleanupSocket(entry);
      writeRawHttpResponse(
        socket,
        503,
        "Service Unavailable",
        [
          ["Content-Type", "text/plain; charset=utf-8"],
          ["Retry-After", "2"],
        ],
        Buffer.from("Service Unavailable"),
      );
      return;
    }

    const outcome = await openPromise;
    if ((entry.state as ManagedSocket["state"]) === "closed" || socket.destroyed) {
      this.#cleanupSocket(entry);
      return;
    }

    if (isRejectedOpenOutcome(outcome)) {
      this.#cleanupSocket(entry);
      writeRawHttpResponse(
        socket,
        outcome.status,
        outcome.statusText,
        outcome.headers,
        outcome.bodyB64 ? Buffer.from(outcome.bodyB64, "base64") : undefined,
      );
      return;
    }

    // Reject stale `ws.opened` if a newer Daemon took over while awaiting openPromise.
    if (outcome.leaseGen < this.#highestLeaseGen) {
      this.#cleanupSocket(entry);
      writeRawHttpResponse(
        socket,
        503,
        "Service Unavailable",
        [
          ["Content-Type", "text/plain; charset=utf-8"],
          ["Retry-After", "2"],
        ],
        Buffer.from("Service Unavailable"),
      );
      return;
    }

    entry.state = "upgrading";
    entry.leaseGen = outcome.leaseGen;
    const extraLines = formatExtraUpgradeHeaders(outcome.headers);
    if (extraLines.length > 0) {
      this.#extraUpgradeHeaders.set(req, extraLines);
    }

    try {
      this.#wss.handleUpgrade(req, socket, head, (ws) => {
        this.#onUpgraded(entry, ws);
      });
    } catch {
      this.#extraUpgradeHeaders.delete(req);
      this.#abortOpeningSocket(entry, "upgrade_failed");
      if (!socket.destroyed) {
        socket.destroy();
      }
    }
  }

  #abortOpeningSocket(entry: ManagedSocket, reason: string): void {
    entry.openAbort.abort();
    const shouldNotifyDaemon = entry.publishedOpen;
    const resolve = entry.resolveOpen;
    entry.resolveOpen = null;
    this.#cleanupSocket(entry);
    resolve?.({ ok: false, status: 499, headers: [] });
    if (shouldNotifyDaemon) {
      void this.#relay
        .publishIn({
          type: "ws.close",
          socketId: entry.socketId,
          gatewayId: this.gatewayId,
          code: 1006,
          reason,
          wasClean: false,
        })
        .catch(() => {});
    }
  }

  #onUpgraded(entry: ManagedSocket, ws: WsWebSocket): void {
    entry.rawSocket.off("close", entry.onRawSocketClosed);
    // Attach ws error listener before removing our pre-upgrade raw-socket error guard.
    ws.on("error", () => {
      // `ws` always emits `close` after `error`; ensure cleanup happens defensively.
      if (entry.state === "open" && ws.readyState === WsWebSocket.CLOSED) {
        this.#cleanupSocket(entry);
      }
    });
    entry.rawSocket.off("error", entry.onRawSocketError);

    if (entry.state === "closed" || this.#closed) {
      ws.terminate();
      return;
    }

    // If a newer Daemon started during the async `wss.handleUpgrade` handshake, rotate cleanly.
    if (entry.leaseGen < this.#highestLeaseGen) {
      entry.closedByFailover = true;
      entry.dropQueuedFrames = true;
      this.#cleanupSocket(entry);
      this.#closeAfterUpgradeFlush(
        ws,
        entry.rawSocket,
        1012,
        "Service Restart",
        true,
        this.#bufferedCloseDelayMs,
      );
      return;
    }

    entry.state = "open";
    entry.ws = ws;
    entry.upgradedAt = performance.now();

    this.#scheduleCutoffRotation(entry);

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (entry.state !== "open") return;
      const byteLength = rawDataByteLength(data);
      if (byteLength > entry.maxFrameBytes) {
        entry.closedByDaemon = true; // Prevent duplicate ws.close from ws.on("close").
        this.#closeWs(ws, entry.rawSocket, 1009, "Message too big", true);
        this.#enqueuePublish(entry, () =>
          this.#relay.publishIn({
            type: "ws.close",
            socketId: entry.socketId,
            gatewayId: this.gatewayId,
            code: 1009,
            reason: "Message too big",
            wasClean: true,
          }),
        );
        this.#cleanupSocket(entry);
        return;
      }

      if (!isBinary) {
        const text = rawDataToBuffer(data).toString("utf8");
        if (text === LOCAL_PING_PAYLOAD) {
          // Answer immediately at the edge (0 ms) and batch a lightweight liveness heartbeat
          // to the Daemon so `getWebSocketAutoResponseTimestamp()` stays fresh for presence/huddles.
          if (ws.readyState === WsWebSocket.OPEN) {
            if (ws.bufferedAmount + Buffer.byteLength(LOCAL_PONG_PAYLOAD) > this.#maxBufferedBytes) {
              this.#disconnectSlowConsumer(entry, "slow_consumer");
              return;
            }
            this.#pendingHeartbeats.add(entry.socketId);
            try {
              ws.send(LOCAL_PONG_PAYLOAD);
            } catch {
              // Ignore write failures; ws close/error will clean up.
            }
          }
          return;
        }
        const frameBytes = Buffer.byteLength(text, "utf8");
        this.#enqueueFramePublish(entry, frameBytes, () =>
          this.#relay.publishIn({
            type: "ws.frame",
            socketId: entry.socketId,
            gatewayId: this.gatewayId,
            encoding: "utf8",
            data: text,
          }),
        );
        return;
      }

      const b64 = rawDataToBuffer(data).toString("base64");
      this.#enqueueFramePublish(entry, b64.length, () =>
        this.#relay.publishIn({
          type: "ws.frame",
          socketId: entry.socketId,
          gatewayId: this.gatewayId,
          encoding: "base64",
          data: b64,
        }),
      );
    });

    ws.on("close", (code: number, reasonBuf: Buffer) => {
      const reason = reasonBuf.toString("utf8");
      const shouldNotifyDaemon = !entry.closedByDaemon && !entry.closedByFailover;
      this.#cleanupSocket(entry);
      if (shouldNotifyDaemon) {
        this.#enqueuePublish(entry, () =>
          this.#relay.publishIn({
            type: "ws.close",
            socketId: entry.socketId,
            gatewayId: this.gatewayId,
            code,
            reason,
            wasClean: code !== 1006,
          }),
        );
      }
    });

    // Replay any Daemon frames or `closedAtOnce` close buffered during `wss.handleUpgrade`.
    const queuedFrames = entry.bufferedFrames.splice(0);
    entry.bufferedBytes = 0;
    for (const frame of queuedFrames) {
      if (entry.state !== "open") break;
      this.#deliverFrameToWs(entry, frame.encoding, frame.data);
    }

    if (entry.state === "open" && entry.bufferedClose !== null) {
      const pendingClose = entry.bufferedClose;
      entry.bufferedClose = null;
      entry.closedByDaemon = true;
      entry.dropQueuedFrames = true;
      this.#cleanupSocket(entry);
      this.#closeAfterUpgradeFlush(
        ws,
        entry.rawSocket,
        pendingClose.code,
        pendingClose.reason,
        pendingClose.wasClean,
        this.#bufferedCloseDelayMs,
      );
    }
  }

  #closeWs(
    ws: WsWebSocket,
    rawSocket: Duplex,
    code: number,
    reason: string,
    wasClean: boolean,
  ): void {
    safeCloseWs(ws, code, reason, wasClean);
    if (
      ws.readyState !== WsWebSocket.CLOSING ||
      rawSocket.destroyed ||
      rawSocket.writableEnded
    ) {
      return;
    }
    const endHalfClosed = () => {
      if (rawSocket.destroyed || rawSocket.writableEnded || ws.readyState === WsWebSocket.CLOSED) {
        return;
      }
      if (ws.bufferedAmount === 0) {
        rawSocket.end();
      } else {
        rawSocket.once("drain", () => {
          if (
            !rawSocket.destroyed &&
            !rawSocket.writableEnded &&
            ws.readyState !== WsWebSocket.CLOSED
          ) {
            rawSocket.end();
          }
        });
      }
    };
    if (this.#serverCloseFinMs <= 0) {
      endHalfClosed();
      return;
    }
    const timer = setTimeout(() => {
      this.#deferredCloses.delete(timer);
      endHalfClosed();
    }, this.#serverCloseFinMs);
    timer.unref?.();
    this.#deferredCloses.set(timer, ws);
    ws.once("close", () => {
      if (this.#deferredCloses.delete(timer)) {
        clearTimeout(timer);
      }
    });
  }

  #closeAfterUpgradeFlush(
    ws: WsWebSocket,
    rawSocket: Duplex,
    code: number,
    reason: string,
    wasClean: boolean,
    delayMs: number,
  ): void {
    // Give the HTTP 101 Switching Protocols response a short tick to flush through
    // edge proxies (e.g. Vercel's WS proxy) before sending the Close frame; writing
    // 101 and Close in the same TCP segment can stall Close delivery.
    if (delayMs <= 0) {
      this.#closeWs(ws, rawSocket, code, reason, wasClean);
      return;
    }
    const timer = setTimeout(() => {
      this.#deferredCloses.delete(timer);
      this.#closeWs(ws, rawSocket, code, reason, wasClean);
    }, delayMs);
    timer.unref?.();
    this.#deferredCloses.set(timer, ws);
    ws.once("close", () => {
      if (this.#deferredCloses.delete(timer)) {
        clearTimeout(timer);
      }
    });
  }

  #scheduleCutoffRotation(entry: ManagedSocket): void {
    const span = this.#cutoffMaxMs - this.#cutoffMinMs;
    const delayMs = this.#cutoffMinMs + Math.floor(this.#random() * (span + 1));
    entry.cutoffTimer = setTimeout(() => {
      if (entry.state !== "open" || entry.ws === null) return;
      const ws = entry.ws;
      entry.closedByDaemon = true; // We send explicit gateway_cutoff close below.
      this.#cleanupSocket(entry);
      this.#closeWs(ws, entry.rawSocket, 1012, "Service Restart", true);
      this.#enqueuePublish(entry, () =>
        this.#relay.publishIn({
          type: "ws.close",
          socketId: entry.socketId,
          gatewayId: this.gatewayId,
          code: 1001,
          reason: "gateway_cutoff",
          wasClean: true,
        }),
      );
    }, delayMs);
    entry.cutoffTimer.unref?.();
  }

  #enqueuePublish(entry: ManagedSocket, fn: () => Promise<unknown>): void {
    entry.publishChain = entry.publishChain
      .then(async () => {
        await fn();
      })
      .catch(() => {});
  }

  #enqueueFramePublish(
    entry: ManagedSocket,
    frameBytes: number,
    fn: () => Promise<unknown>,
  ): void {
    const accountedBytes = Math.max(frameBytes, MIN_QUEUED_FRAME_OVERHEAD_BYTES);
    if (entry.pendingPublishBytes + accountedBytes > this.#maxInboundBufferedBytes) {
      this.#disconnectSlowConsumer(entry, "inbound_buffer_overflow");
      return;
    }
    entry.pendingPublishBytes += accountedBytes;
    entry.publishChain = entry.publishChain
      .then(async () => {
        if (entry.dropQueuedFrames) return;
        await fn();
      })
      .catch(() => {})
      .finally(() => {
        entry.pendingPublishBytes = Math.max(0, entry.pendingPublishBytes - accountedBytes);
      });
  }

  #disconnectSlowConsumer(entry: ManagedSocket, reason = "slow_consumer"): void {
    entry.openAbort.abort();
    entry.dropQueuedFrames = true;
    const resolve = entry.resolveOpen;
    entry.resolveOpen = null;
    const ws = entry.ws;
    entry.closedByDaemon = true;
    this.#cleanupSocket(entry);
    resolve?.({ ok: false, status: 499, headers: [] });
    if (ws) {
      try {
        ws.terminate();
      } catch {
        // Ignore teardown errors.
      }
    } else if (!entry.rawSocket.destroyed) {
      entry.rawSocket.destroy();
    }
    this.#enqueuePublish(entry, () =>
      this.#relay.publishIn({
        type: "ws.close",
        socketId: entry.socketId,
        gatewayId: this.gatewayId,
        code: 1008,
        reason,
        wasClean: false,
      }),
    );
  }

  #deliverFrameToWs(entry: ManagedSocket, encoding: "utf8" | "base64", data: string): void {
    const ws = entry.ws;
    if (!ws || ws.readyState !== WsWebSocket.OPEN) return;
    const payload = encoding === "utf8" ? data : Buffer.from(data, "base64");
    const payloadBytes = typeof payload === "string" ? Buffer.byteLength(payload, "utf8") : payload.byteLength;
    // Only disconnect for backpressure when unsent bytes are already queued; a single
    // valid server frame (e.g. a large ChatRoom opening-history welcome) on an idle socket
    // must never be falsely rejected as a slow consumer.
    if (ws.bufferedAmount > 0 && ws.bufferedAmount + payloadBytes > this.#maxBufferedBytes) {
      this.#disconnectSlowConsumer(entry);
      return;
    }
    try {
      if (typeof payload === "string") {
        ws.send(payload);
      } else {
        ws.send(payload, { binary: true });
      }
    } catch {
      // Transport errors are handled by ws's error/close lifecycle.
    }
  }

  #clearTimers(entry: ManagedSocket): void {
    if (entry.openTimer !== null) {
      clearTimeout(entry.openTimer);
      entry.openTimer = null;
    }
    if (entry.cutoffTimer !== null) {
      clearTimeout(entry.cutoffTimer);
      entry.cutoffTimer = null;
    }
    if (entry.failoverTimer !== null) {
      clearTimeout(entry.failoverTimer);
      entry.failoverTimer = null;
    }
  }

  #cleanupSocket(entry: ManagedSocket): void {
    if (entry.state === "closed") return;
    entry.state = "closed";
    entry.pendingPublishBytes = 0;
    this.#clearTimers(entry);
    entry.rawSocket.off("close", entry.onRawSocketClosed);
    this.#pendingHeartbeats.delete(entry.socketId);
    this.#sockets.delete(entry.socketId);
  }

  #onControl(msg: ControlEnvelope): void {
    if (msg.type !== "host.started") return;
    // Track handled handoffs separately from `#highestLeaseGen` so a newer `ws.opened`
    // or `ws.rejected` arriving before `host.started` never skips failover rotation.
    if (msg.leaseGen <= this.#lastHandledHostStartedGen) return;
    this.#lastHandledHostStartedGen = msg.leaseGen;
    if (msg.leaseGen > this.#highestLeaseGen) {
      this.#highestLeaseGen = msg.leaseGen;
    }

    const stale = [...this.#sockets.values()].filter(
      (s) => (s.state === "open" || s.state === "upgrading") && s.leaseGen < msg.leaseGen,
    );
    if (stale.length === 0) return;

    const maxDelay =
      stale.length >= LARGE_STAGGER_SOCKET_THRESHOLD
        ? this.#failoverStaggerLargeMaxMs
        : this.#failoverStaggerMaxMs;
    const minDelay = Math.min(this.#failoverStaggerMinMs, maxDelay);

    for (const entry of stale) {
      if (entry.failoverTimer !== null) continue;
      const delayMs = minDelay + Math.floor(this.#random() * (maxDelay - minDelay + 1));
      entry.failoverTimer = setTimeout(() => {
        if (entry.state === "closed") return;
        entry.closedByFailover = true;
        entry.dropQueuedFrames = true;
        const ws = entry.ws;
        this.#cleanupSocket(entry);
        if (ws) {
          this.#closeWs(ws, entry.rawSocket, 1012, "Service Restart", true);
        } else if (!entry.rawSocket.destroyed) {
          entry.rawSocket.destroy();
        }
      }, delayMs);
      entry.failoverTimer.unref?.();
    }
  }

  #onRelayOut(msg: RelayOutEnvelope): void {
    if (
      msg.type !== "ws.opened" &&
      msg.type !== "ws.rejected" &&
      msg.type !== "ws.frame" &&
      msg.type !== "ws.close"
    ) {
      return;
    }

    if (msg.leaseGen < this.#highestLeaseGen) {
      return;
    }
    if (msg.leaseGen > this.#highestLeaseGen) {
      this.#highestLeaseGen = msg.leaseGen;
    }

    const entry = this.#sockets.get(msg.socketId);
    if (!entry || entry.state === "closed") {
      return;
    }

    switch (msg.type) {
      case "ws.opened": {
        if (entry.state !== "opening") return;
        this.#clearTimers(entry);
        entry.leaseGen = msg.leaseGen;
        const resolve = entry.resolveOpen;
        entry.resolveOpen = null;
        resolve?.({
          ok: true,
          leaseGen: msg.leaseGen,
          headers: msg.headers ?? [],
        });
        return;
      }

      case "ws.rejected": {
        if (entry.state !== "opening") return;
        this.#clearTimers(entry);
        const resolve = entry.resolveOpen;
        entry.resolveOpen = null;
        resolve?.({
          ok: false,
          status: msg.status,
          statusText: msg.statusText,
          headers: msg.headers,
          bodyB64: msg.bodyB64,
        });
        return;
      }

      case "ws.frame": {
        if (msg.leaseGen < entry.leaseGen) return;
        if (entry.state === "opening" || entry.state === "upgrading") {
          const frameBytes =
            msg.encoding === "utf8"
              ? Buffer.byteLength(msg.data, "utf8")
              : Math.ceil((msg.data.length * 3) / 4);
          const accountedBytes = Math.max(frameBytes, MIN_QUEUED_FRAME_OVERHEAD_BYTES);
          // Allow an initial large opening-history frame on an empty buffer; enforce the
          // cap once additional frames pile up before upgrade completes.
          if (entry.bufferedBytes > 0 && entry.bufferedBytes + accountedBytes > this.#maxBufferedBytes) {
            this.#disconnectSlowConsumer(entry);
            return;
          }
          entry.bufferedBytes += accountedBytes;
          entry.bufferedFrames.push({ encoding: msg.encoding, data: msg.data });
          return;
        }
        if (entry.ws) {
          this.#deliverFrameToWs(entry, msg.encoding, msg.data);
        }
        return;
      }

      case "ws.close": {
        if (msg.leaseGen < entry.leaseGen) return;
        if (entry.state === "opening" || entry.state === "upgrading") {
          entry.bufferedClose = { code: msg.code, reason: msg.reason, wasClean: msg.wasClean };
          return;
        }
        entry.closedByDaemon = true;
        entry.dropQueuedFrames = true;
        const ws = entry.ws;
        const remainingDelayMs = Math.max(
          0,
          Math.ceil(this.#bufferedCloseDelayMs - (performance.now() - entry.upgradedAt)),
        );
        this.#cleanupSocket(entry);
        if (ws) {
          this.#closeAfterUpgradeFlush(
            ws,
            entry.rawSocket,
            msg.code,
            msg.reason,
            msg.wasClean,
            remainingDelayMs,
          );
        }
        return;
      }
    }
  }
}
