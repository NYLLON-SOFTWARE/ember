import http, {
  STATUS_CODES,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket as WsWebSocket, WebSocketServer, type RawData } from "ws";
import { createAssetFetcher } from "./asset-fetcher.ts";
import { createNodeHost } from "./host.ts";
import type {
  AssetFetcher,
  NodeHost,
  NodeHostOptions,
  NodeResponseLike,
  NodeServer,
  NodeServerOptions,
  NodeWebSocketLike,
  WebSocketBridge,
} from "./types.ts";
import {
  attachWebSocketBridge,
  disposeWebSocket,
  getNodeWebSocketAcceptMode,
  isNodeWebSocket,
  simulateWebSocketAbnormalClose,
} from "./websockets.ts";

// ---------------------------------------------------------------------------
// wrangler.jsonc `run_worker_first` static-asset exclusion rules
// ---------------------------------------------------------------------------

// Negative rules from wrangler.jsonc (`"!/..."`) evaluated BEFORE `"/*"`.
// Matching paths are served directly from ASSETS without invoking the Worker.
const STATIC_ASSET_PATTERNS = [
  "/assets/*",
  "/app-version.json",
  "/browsers/*",
  "/globe.svg",
  "/logos/*",
  "/lucide/*",
  "/iconoir/*",
  "/emojibase/*",
  "/screenshots/*",
  "/shortcuts/*",
  "/ember-icon.png",
  "/assistant-avatar.svg",
  "/robots.txt",
] as const;

const GLOB_ESCAPE_RE = /[-/\\^$*+?.()|[\]{}]/g;
const DOUBLE_ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00)/i;
const ABSOLUTE_HTTP_RE = /^http:\/\//i;
const INVALID_HOST_HEADER_RE = /[\s/\\@?#\x00-\x1f\x7f]/;
const INVALID_ABSOLUTE_AUTHORITY_RE = /[@\s\x00-\x1f\x7f]/;
const WS_KEY_RE = /^[+/0-9A-Za-z]{22}==$/;
const CRLF_RE = /[\r\n]/g;
const INVALID_STATUS_MESSAGE_RE = /[^\t \x21-\x7e\x80-\xff]/g;

// Ember's own frame limits are 1 MiB (room) and 1 KiB (workspace). Setting ws's
// maxPayload to 16 MiB lets oversized frames (e.g., 1 MiB + 1 B) reach Ember's
// DO handler (`1009 "Message too big"`) while still capping unbounded frames.
const WS_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const CLOSE_GRACE_MS = 500;

function compileAssetGlob(pattern: string): RegExp {
  const body = pattern
    .split("*")
    .map((part) => part.replace(GLOB_ESCAPE_RE, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}$`);
}

const STATIC_ASSET_REGEXES: readonly RegExp[] = STATIC_ASSET_PATTERNS.map(compileAssetGlob);

function isStaticAssetPath(pathname: string): boolean {
  for (const regex of STATIC_ASSET_REGEXES) {
    if (regex.test(pathname)) {
      return true;
    }
  }
  return false;
}

function hasRawTraversalOrInvalidEncoding(rawPathname: string): boolean {
  if (rawPathname.includes("\\") || rawPathname.includes("\0")) {
    return true;
  }

  const rawParts = rawPathname.split("/");
  for (const rawSeg of rawParts) {
    if (rawSeg === "") {
      continue;
    }
    if (rawSeg === "..") {
      return true;
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return true;
    }

    if (
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0") ||
      (decoded.includes("%") && DOUBLE_ENCODED_TRAVERSAL_RE.test(decoded))
    ) {
      return true;
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// URL, Header & Body Conversion Helpers
// ---------------------------------------------------------------------------

interface NodeRequestInitWithDuplex extends RequestInit {
  duplex?: "half";
}

function formatHostForUrl(hostname: string): string {
  if (hostname.includes(":") && !hostname.startsWith("[")) {
    return `[${hostname}]`;
  }
  return hostname;
}

type ParsedRequestUrl =
  | { readonly ok: true; readonly url: URL; readonly rawPathname: string }
  | { readonly ok: false };

function extractRawPathnameFromAbsoluteUrl(rawTarget: string): string {
  const schemeEnd = rawTarget.indexOf("://");
  if (schemeEnd === -1) {
    return "/";
  }
  const authorityStart = schemeEnd + 3;
  let pathStart = -1;
  for (let i = authorityStart; i < rawTarget.length; i += 1) {
    const ch = rawTarget[i];
    if (ch === "/" || ch === "\\" || ch === "?" || ch === "#") {
      pathStart = i;
      break;
    }
  }
  if (pathStart === -1 || (rawTarget[pathStart] !== "/" && rawTarget[pathStart] !== "\\")) {
    return "/";
  }
  const rest = rawTarget.slice(pathStart);
  const cut = rest.search(/[?#]/);
  return cut === -1 ? rest : rest.slice(0, cut);
}

function parseIncomingRequestUrl(
  req: IncomingMessage,
  defaultAuthority: string,
): ParsedRequestUrl {
  const rawTarget = req.url ?? "/";
  if (rawTarget === "" || rawTarget === "*") {
    return { ok: false };
  }

  if (ABSOLUTE_HTTP_RE.test(rawTarget)) {
    // Reject empty, credentialed, or control/whitespace authorities before
    // WHATWG `new URL()` can collapse extra slashes (e.g. `http:///robots.txt`).
    if (rawTarget.length <= 7) {
      return { ok: false };
    }
    let authorityEnd = rawTarget.length;
    for (let i = 7; i < rawTarget.length; i += 1) {
      const ch = rawTarget[i];
      if (ch === "/" || ch === "\\" || ch === "?" || ch === "#") {
        authorityEnd = i;
        break;
      }
    }
    if (authorityEnd === 7) {
      return { ok: false };
    }
    const rawAuthority = rawTarget.slice(7, authorityEnd);
    if (INVALID_ABSOLUTE_AUTHORITY_RE.test(rawAuthority)) {
      return { ok: false };
    }

    try {
      const url = new URL(rawTarget);
      if (
        url.protocol !== "http:" ||
        url.username !== "" ||
        url.password !== "" ||
        url.hostname === ""
      ) {
        return { ok: false };
      }
      return {
        ok: true,
        url,
        rawPathname: extractRawPathnameFromAbsoluteUrl(rawTarget),
      };
    } catch {
      return { ok: false };
    }
  }

  // On a plaintext HTTP/1.1 server, non-`http://` absolute-form targets (e.g.,
  // `https://...`) and malformed non-origin-form targets must be rejected.
  if (!rawTarget.startsWith("/")) {
    return { ok: false };
  }

  const rawHost = req.headers.host;
  let authority = defaultAuthority;
  if (typeof rawHost === "string" && rawHost.length > 0) {
    const trimmedHost = rawHost.trim();
    if (trimmedHost.length === 0 || INVALID_HOST_HEADER_RE.test(trimmedHost)) {
      return { ok: false };
    }
    authority = trimmedHost;
  }

  // Concatenate with explicit origin rather than `new URL(rawTarget, origin)` so
  // protocol-relative targets like `GET //evil.example/foo` can never hijack origin.
  const queryCut = rawTarget.search(/[?#]/);
  const rawPathname = queryCut === -1 ? rawTarget : rawTarget.slice(0, queryCut);

  try {
    const url = new URL(`http://${authority}${rawTarget}`);
    if (
      url.protocol !== "http:" ||
      url.username !== "" ||
      url.password !== "" ||
      url.hostname === ""
    ) {
      return { ok: false };
    }
    return { ok: true, url, rawPathname };
  } catch {
    return { ok: false };
  }
}

function buildHeadersFromIncoming(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || name.startsWith(":")) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(name, item);
      }
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

function requestHasBody(method: string, req: IncomingMessage): boolean {
  if (method === "GET" || method === "HEAD") {
    return false;
  }
  if (req.headers["transfer-encoding"] !== undefined) {
    return true;
  }
  const contentLength = req.headers["content-length"];
  if (typeof contentLength === "string") {
    const trimmed = contentLength.trim();
    return trimmed.length > 0 && trimmed !== "0";
  }
  return false;
}

/**
 * Custom pull-based `ReadableStream` wrapping `IncomingMessage`.
 * Unlike `Readable.toWeb(req)`, `cancel()` detaches listeners and pauses `req`
 * without calling `req.destroy()`, so early responses like `413` or `411` flush
 * cleanly over TCP without resetting the socket prematurely.
 */
function createIncomingBodyStream(req: IncomingMessage): ReadableStream<Uint8Array> {
  let closed = false;
  let cancelled = false;
  let onData: ((chunk: Buffer | string) => void) | null = null;
  let onEnd: (() => void) | null = null;
  let onError: ((err: Error) => void) | null = null;
  let onClose: (() => void) | null = null;

  const detach = (): void => {
    if (onData !== null) {
      req.off("data", onData);
      onData = null;
    }
    if (onEnd !== null) {
      req.off("end", onEnd);
      onEnd = null;
    }
    if (onError !== null) {
      req.off("error", onError);
      onError = null;
    }
    if (onClose !== null) {
      req.off("close", onClose);
      onClose = null;
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      req.pause();

      onData = (chunk: Buffer | string) => {
        if (closed || cancelled) {
          return;
        }
        const bytes =
          typeof chunk === "string"
            ? Buffer.from(chunk, "utf8")
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        controller.enqueue(bytes);
        if ((controller.desiredSize ?? 0) <= 0) {
          req.pause();
        }
      };

      onEnd = () => {
        if (closed || cancelled) {
          return;
        }
        closed = true;
        detach();
        controller.close();
      };

      onError = (err: Error) => {
        if (closed || cancelled) {
          return;
        }
        closed = true;
        detach();
        controller.error(err);
      };

      onClose = () => {
        if (closed || cancelled || req.complete) {
          return;
        }
        closed = true;
        detach();
        controller.error(new Error("Client request aborted"));
      };

      req.on("data", onData);
      req.once("end", onEnd);
      req.once("error", onError);
      req.once("close", onClose);
    },

    pull() {
      if (!closed && !cancelled) {
        req.resume();
      }
    },

    cancel() {
      cancelled = true;
      detach();
      req.pause();
    },
  });
}

function getSetCookies(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single !== null ? [single] : [];
}

function isBodylessStatus(status: number): boolean {
  return (status >= 100 && status < 200) || status === 204 || status === 304;
}

function waitForDrainOrClose(res: ServerResponse): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      res.off("drain", done);
      res.off("close", done);
      res.off("error", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
    res.once("error", done);
  });
}

function sanitizeStatusMessage(text: string): string {
  return text.replace(INVALID_STATUS_MESSAGE_RE, "");
}

function writeInternalServerError(res: ServerResponse, method: string): void {
  if (!res.headersSent && !res.destroyed) {
    try {
      for (const name of res.getHeaderNames()) {
        res.removeHeader(name);
      }
      res.statusCode = 500;
      res.statusMessage = "Internal Server Error";
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.setHeader("content-length", "21");
      res.setHeader("connection", "close");
      res.end(method === "HEAD" ? undefined : "Internal Server Error");
    } catch {
      if (!res.destroyed) {
        res.destroy();
      }
    }
  } else if (!res.destroyed) {
    res.destroy();
  }
}

async function writeWebResponseToServerResponse(
  response: Response,
  method: string,
  res: ServerResponse,
  forceCloseConnection: boolean,
): Promise<void> {
  // Defense-in-depth: never emit a 101 Switching Protocols response or leak an
  // accepted DO WebSocket over a plain HTTP response stream.
  const orphanWs = (response as NodeResponseLike).webSocket;
  let responseStatus: number;
  try {
    responseStatus = response.status;
  } catch (error) {
    if (isNodeWebSocket(orphanWs) && getNodeWebSocketAcceptMode(orphanWs) !== "bridge") {
      abortOrphanedNodeWebSocket(orphanWs);
    }
    throw error;
  }
  if (responseStatus === 101 || isNodeWebSocket(orphanWs)) {
    if (isNodeWebSocket(orphanWs) && getNodeWebSocketAcceptMode(orphanWs) !== "bridge") {
      abortOrphanedNodeWebSocket(orphanWs);
    }
    await response.body?.cancel().catch(() => {});
    if (!res.headersSent && !res.destroyed) {
      try {
        for (const name of res.getHeaderNames()) {
          res.removeHeader(name);
        }
        res.statusCode = 400;
        res.statusMessage = "Bad Request";
        res.setHeader("content-type", "text/plain; charset=utf-8");
        res.setHeader("content-length", "11");
        res.setHeader("connection", "close");
        res.end(method === "HEAD" ? undefined : "Bad Request");
      } catch {
        if (!res.destroyed) {
          res.destroy();
        }
      }
    } else if (!res.destroyed) {
      res.destroy();
    }
    return;
  }

  if (res.destroyed || res.writableEnded) {
    await response.body?.cancel().catch(() => {});
    return;
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let disconnected = false;
  const onDisconnect = (): void => {
    if (!res.writableEnded) {
      disconnected = true;
      if (reader !== null) {
        void reader.cancel().catch(() => {});
      }
    }
  };

  try {
    res.statusCode = response.status;
    if (response.statusText) {
      const sanitized = sanitizeStatusMessage(response.statusText);
      if (sanitized.length > 0) {
        res.statusMessage = sanitized;
      }
    }

    const setCookies = getSetCookies(response.headers);
    for (const [name, value] of response.headers.entries()) {
      const lower = name.toLowerCase();
      if (lower === "set-cookie" || lower === "transfer-encoding") {
        continue;
      }
      if (forceCloseConnection && lower === "connection") {
        continue;
      }
      res.setHeader(name, value);
    }
    if (setCookies.length > 0) {
      res.setHeader("set-cookie", setCookies);
    }
    if (forceCloseConnection) {
      res.setHeader("connection", "close");
    }

    if (method === "HEAD" || isBodylessStatus(response.status) || response.body === null) {
      await response.body?.cancel().catch(() => {});
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
      return;
    }

    reader = response.body.getReader();
    res.once("close", onDisconnect);

    while (!disconnected && !res.destroyed) {
      const { done, value } = await reader.read();
      if (done || disconnected || res.destroyed) {
        break;
      }
      if (value !== undefined && value.byteLength > 0) {
        const canContinue = res.write(value);
        if (!canContinue && !disconnected && !res.destroyed) {
          await waitForDrainOrClose(res);
        }
      }
    }

    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  } catch {
    if (reader === null) {
      await response.body?.cancel().catch(() => {});
    }
    writeInternalServerError(res, method);
  } finally {
    if (reader !== null) {
      res.off("close", onDisconnect);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

// ---------------------------------------------------------------------------
// WebSocket Upgrade & Bridge Helpers
// ---------------------------------------------------------------------------

function isWebSocketUpgradeHeader(header: string | string[] | undefined): boolean {
  if (header === undefined) {
    return false;
  }
  const values = Array.isArray(header) ? header : [header];
  for (const value of values) {
    for (const token of value.split(",")) {
      if (token.trim().toLowerCase() === "websocket") {
        return true;
      }
    }
  }
  return false;
}

function isValidWebSocketUpgradeRequest(req: IncomingMessage): boolean {
  if ((req.method ?? "").toUpperCase() !== "GET") {
    return false;
  }

  const upgrade = req.headers.upgrade;
  if (typeof upgrade !== "string" || upgrade.trim().toLowerCase() !== "websocket") {
    return false;
  }

  const connection = req.headers.connection;
  if (typeof connection !== "string") {
    return false;
  }
  const hasUpgradeToken = connection
    .split(",")
    .some((token) => token.trim().toLowerCase() === "upgrade");
  if (!hasUpgradeToken) {
    return false;
  }

  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || !WS_KEY_RE.test(key)) {
    return false;
  }

  const version = req.headers["sec-websocket-version"];
  if (typeof version !== "string" || version.trim() !== "13") {
    return false;
  }

  return true;
}

function writeRawStatusToSocket(socket: Duplex, status: number, bodyText: string): void {
  if (socket.destroyed || !socket.writable) {
    socket.destroy();
    return;
  }
  const statusText = STATUS_CODES[status] ?? "Error";
  const body = Buffer.from(bodyText, "utf8");
  const head =
    `HTTP/1.1 ${status} ${statusText}\r\n` +
    `Content-Type: text/plain; charset=utf-8\r\n` +
    `Content-Length: ${body.byteLength}\r\n` +
    `Connection: close\r\n\r\n`;
  socket.once("finish", () => {
    socket.destroy();
  });
  socket.write(head);
  socket.end(body);
}

async function writeRawHttpResponseToSocket(socket: Duplex, response: Response): Promise<void> {
  let bodyBuf: Buffer;
  try {
    bodyBuf =
      response.body !== null && !isBodylessStatus(response.status)
        ? Buffer.from(await response.arrayBuffer())
        : Buffer.alloc(0);
  } catch {
    bodyBuf = Buffer.alloc(0);
  }

  if (socket.destroyed || !socket.writable) {
    socket.destroy();
    return;
  }

  const status = response.status;
  const statusText = sanitizeStatusMessage(response.statusText || STATUS_CODES[status] || "");
  const lines: string[] = [`HTTP/1.1 ${status} ${statusText}`];

  for (const [name, value] of response.headers.entries()) {
    const lower = name.toLowerCase();
    if (
      lower === "set-cookie" ||
      lower === "connection" ||
      lower === "transfer-encoding" ||
      lower === "content-length"
    ) {
      continue;
    }
    const cleanName = name.replace(CRLF_RE, "");
    const cleanValue = value.replace(CRLF_RE, "");
    lines.push(`${cleanName}: ${cleanValue}`);
  }

  for (const cookie of getSetCookies(response.headers)) {
    lines.push(`Set-Cookie: ${cookie.replace(CRLF_RE, "")}`);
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

function extractExtraUpgradeHeaders(response: Response): string[] {
  const lines: string[] = [];
  for (const [name, value] of response.headers.entries()) {
    const lower = name.toLowerCase();
    if (
      lower === "upgrade" ||
      lower === "connection" ||
      lower === "sec-websocket-accept" ||
      lower === "sec-websocket-extensions" ||
      lower === "sec-websocket-protocol" ||
      lower === "set-cookie" ||
      lower === "content-length" ||
      lower === "transfer-encoding"
    ) {
      continue;
    }
    lines.push(`${name.replace(CRLF_RE, "")}: ${value.replace(CRLF_RE, "")}`);
  }
  for (const cookie of getSetCookies(response.headers)) {
    lines.push(`Set-Cookie: ${cookie.replace(CRLF_RE, "")}`);
  }
  return lines;
}

const NOOP_BRIDGE: WebSocketBridge = {
  send() {},
  close() {},
  error() {},
};

function abortOrphanedNodeWebSocket(clientWs: NodeWebSocketLike): void {
  try {
    const handle = attachWebSocketBridge(clientWs, NOOP_BRIDGE);
    handle.terminate(1006, "Upgrade aborted");
  } catch {
    try {
      simulateWebSocketAbnormalClose(clientWs, 1006, "Upgrade aborted");
    } catch {
      try {
        disposeWebSocket(clientWs);
      } catch {
        // Ignore secondary teardown errors.
      }
    }
  }
}

function isValidWireCloseCode(code: number): boolean {
  return (
    Number.isInteger(code) &&
    ((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
      (code >= 3000 && code <= 4999))
  );
}

function truncateCloseReason(reason: string): string {
  if (Buffer.byteLength(reason, "utf8") <= 123) {
    return reason;
  }
  let out = "";
  let byteLen = 0;
  for (const ch of reason) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (byteLen + chBytes > 123) {
      break;
    }
    out += ch;
    byteLen += chBytes;
  }
  return out;
}

function rawDataToUtf8(data: RawData): string {
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

function rawDataToDetachedArrayBuffer(data: RawData): ArrayBuffer {
  if (Buffer.isBuffer(data)) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    return copy.buffer;
  }
  if (Array.isArray(data)) {
    let total = 0;
    for (const part of data) {
      total += part.byteLength;
    }
    const copy = new Uint8Array(total);
    let offset = 0;
    for (const part of data) {
      copy.set(part, offset);
      offset += part.byteLength;
    }
    return copy.buffer;
  }
  const view = new Uint8Array(data);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

function wireLiveWebSocketBridge(ws: WsWebSocket, clientWs: NodeWebSocketLike): void {
  let bridgedClosed = false;

  const bridge: WebSocketBridge = {
    send(data: string | ArrayBuffer): void {
      if (bridgedClosed || ws.readyState !== WsWebSocket.OPEN) {
        return;
      }
      try {
        if (typeof data === "string") {
          ws.send(data);
        } else {
          ws.send(new Uint8Array(data), { binary: true });
        }
      } catch {
        // Transport errors are handled by ws's error/close lifecycle.
      }
    },

    close(code: number, reason: string, wasClean: boolean): void {
      if (
        bridgedClosed ||
        ws.readyState === WsWebSocket.CLOSED ||
        ws.readyState === WsWebSocket.CLOSING
      ) {
        return;
      }
      bridgedClosed = true;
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
          // Ignore secondary close errors.
        }
      }
    },

    error(): void {
      if (!bridgedClosed && ws.readyState !== WsWebSocket.CLOSED) {
        bridgedClosed = true;
        try {
          ws.terminate();
        } catch {
          // Ignore secondary terminate errors.
        }
      }
    },
  };

  // Attach bridge (which schedules microtask drain for pre-buffered frames such as
  // `welcome` or `closedAtOnce(4004)`), then synchronously attach ws listeners before
  // that microtask runs.
  const handle = attachWebSocketBridge(clientWs, bridge);

  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (isBinary) {
      handle.deliverMessage(rawDataToDetachedArrayBuffer(data));
    } else {
      handle.deliverMessage(rawDataToUtf8(data));
    }
  });

  ws.on("close", (code: number, reasonBuf: Buffer) => {
    bridgedClosed = true;
    const reason = reasonBuf.toString("utf8");
    if (code === 1006) {
      handle.terminate(1006, reason);
    } else {
      handle.deliverClose(code, reason);
    }
  });

  ws.on("error", (err: Error) => {
    handle.deliverError(err);
  });
}

// ---------------------------------------------------------------------------
// createNodeServer
// ---------------------------------------------------------------------------

export async function createNodeServer(options?: NodeServerOptions): Promise<NodeServer> {
  const hostname = options?.hostname ?? "127.0.0.1";
  const requestedPort = options?.port ?? 8787;
  const ownsHost = options?.host === undefined;

  const assetsDir = options?.assetsDir;
  const overrideAssets =
    assetsDir !== undefined ? createAssetFetcher({ dir: assetsDir }) : undefined;

  const host: NodeHost =
    options?.host ??
    (await createNodeHost({
      ...options?.hostOptions,
      ...(overrideAssets !== undefined ? { assets: overrideAssets, assetsDir } : {}),
    } satisfies NodeHostOptions));

  const staticAssets: AssetFetcher = ownsHost
    ? host.env.ASSETS
    : (overrideAssets ?? host.env.ASSETS);

  let closing = false;
  let boundPort = requestedPort;
  let defaultAuthority = `${formatHostForUrl(hostname)}:${requestedPort}`;

  const pendingUpgradeSockets = new Set<Duplex>();
  const upgradeExtraHeaders = new WeakMap<IncomingMessage, string[]>();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    perMessageDeflate: false,
  });

  wss.on("headers", (headers: string[], upgradeReq: IncomingMessage) => {
    const extra = upgradeExtraHeaders.get(upgradeReq);
    if (extra !== undefined) {
      upgradeExtraHeaders.delete(upgradeReq);
      for (const line of extra) {
        headers.push(line);
      }
    }
  });

  async function dispatchRequest(
    request: Request,
    rawPathname: string,
    parsedPathname: string,
    method: string,
  ): Promise<Response> {
    if (isStaticAssetPath(rawPathname) || isStaticAssetPath(parsedPathname)) {
      if (hasRawTraversalOrInvalidEncoding(rawPathname)) {
        return new Response(method === "HEAD" ? null : "Bad Request", {
          status: 400,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Length": "11",
          },
        });
      }
      return await staticAssets.fetch(request);
    }
    return await host.fetch(request);
  }

  const httpServer = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    // Always attach a safe error listener so premature client TCP resets never
    // become uncaught exceptions.
    req.on("error", () => {});

    void (async () => {
      const method = (req.method ?? "GET").toUpperCase();
      let body: ReadableStream<Uint8Array> | null = null;
      let onResClose: (() => void) | null = null;

      try {
        if (closing) {
          res.statusCode = 503;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.setHeader("content-length", "19");
          res.setHeader("connection", "close");
          res.end(method === "HEAD" ? undefined : "Service Unavailable");
          return;
        }

        // Node's HTTP parser routes `Upgrade: websocket` without `Connection: Upgrade`
        // here instead of `"upgrade"`. Reject immediately before invoking the Worker so
        // DOs never accept an orphaned WebSocketPair over a plain HTTP request.
        if (isWebSocketUpgradeHeader(req.headers.upgrade)) {
          res.statusCode = 400;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.setHeader("content-length", "11");
          res.setHeader("connection", "close");
          res.end(method === "HEAD" ? undefined : "Bad Request");
          return;
        }

        // Fetch forbids TRACE, TRACK, and CONNECT in `new Request()`. Reject them
        // cleanly before constructing a request body stream or Web Request.
        if (method === "TRACE" || method === "TRACK" || method === "CONNECT") {
          res.statusCode = 405;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.setHeader("content-length", "18");
          res.setHeader("connection", "close");
          res.end("Method Not Allowed");
          return;
        }

        const parsed = parseIncomingRequestUrl(req, defaultAuthority);
        if (!parsed.ok) {
          res.statusCode = 400;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.setHeader("content-length", "11");
          res.setHeader("connection", "close");
          res.end(method === "HEAD" ? undefined : "Bad Request");
          return;
        }

        const headers = buildHeadersFromIncoming(req);
        const abortController = new AbortController();
        onResClose = (): void => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        };
        res.on("close", onResClose);

        body = requestHasBody(method, req) ? createIncomingBodyStream(req) : null;
        const requestInit: NodeRequestInitWithDuplex = {
          method,
          headers,
          signal: abortController.signal,
          ...(body !== null ? { body, duplex: "half" as const } : {}),
        };

        const webRequest = new Request(parsed.url.href, requestInit);

        const response = await dispatchRequest(
          webRequest,
          parsed.rawPathname,
          parsed.url.pathname,
          method,
        );

        // If the Worker/asset handler returned early before the client finished
        // streaming its request body (e.g., 413 BodyTooLarge or 411 Length Required),
        // cancel the unlocked Web stream (detaching its backpressure listener) before
        // draining `req` and forcing `Connection: close` so the TCP socket never
        // deadlocks or desyncs subsequent keep-alive requests.
        let forceCloseConnection = false;
        if (!req.complete && !req.readableEnded) {
          forceCloseConnection = true;
          if (!webRequest.body?.locked) {
            await webRequest.body?.cancel().catch(() => {});
            if (!req.readableEnded && !req.destroyed) {
              req.on("data", () => {});
              req.resume();
            }
          }
        }

        await writeWebResponseToServerResponse(response, method, res, forceCloseConnection);
      } catch {
        if (body !== null && !body.locked) {
          await body.cancel().catch(() => {});
        }
        writeInternalServerError(res, method);
      } finally {
        if (onResClose !== null) {
          res.off("close", onResClose);
        }
      }
    })();
  });

  httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const onSocketError = (): void => {
      socket.destroy();
    };
    socket.on("error", onSocketError);

    pendingUpgradeSockets.add(socket);
    const untrackUpgrade = (): void => {
      pendingUpgradeSockets.delete(socket);
    };
    socket.once("close", untrackUpgrade);

    void (async () => {
      try {
        if (closing) {
          writeRawStatusToSocket(socket, 503, "Service Unavailable");
          return;
        }

        if (!isValidWebSocketUpgradeRequest(req)) {
          writeRawStatusToSocket(socket, 400, "Bad Request");
          return;
        }

        const parsed = parseIncomingRequestUrl(req, defaultAuthority);
        if (!parsed.ok) {
          writeRawStatusToSocket(socket, 400, "Bad Request");
          return;
        }

        const headers = buildHeadersFromIncoming(req);
        // Normalize Upgrade header casing because Ember checks `Upgrade === "websocket"`.
        headers.set("upgrade", "websocket");

        const webRequest = new Request(parsed.url.href, {
          method: "GET",
          headers,
        });

        let response: Response;
        try {
          response = await dispatchRequest(
            webRequest,
            parsed.rawPathname,
            parsed.url.pathname,
            "GET",
          );
        } catch {
          writeRawStatusToSocket(socket, 500, "Internal Server Error");
          return;
        }

        const clientWs = (response as NodeResponseLike).webSocket;
        let responseStatus: number;
        try {
          responseStatus = response.status;
        } catch (error) {
          if (isNodeWebSocket(clientWs) && getNodeWebSocketAcceptMode(clientWs) !== "bridge") {
            abortOrphanedNodeWebSocket(clientWs);
          }
          throw error;
        }
        if (responseStatus !== 101 || !isNodeWebSocket(clientWs)) {
          if (isNodeWebSocket(clientWs) && getNodeWebSocketAcceptMode(clientWs) !== "bridge") {
            abortOrphanedNodeWebSocket(clientWs);
          }
          if (responseStatus === 101) {
            await response.body?.cancel().catch(() => {});
            writeRawStatusToSocket(socket, 500, "Internal Server Error");
            return;
          }
          await writeRawHttpResponseToSocket(socket, response);
          return;
        }

        const acceptMode = getNodeWebSocketAcceptMode(clientWs);
        if (acceptMode !== "none") {
          await response.body?.cancel().catch(() => {});
          if (acceptMode === "local" || acceptMode === "hibernation") {
            abortOrphanedNodeWebSocket(clientWs);
          }
          writeRawStatusToSocket(socket, 500, "Internal Server Error");
          return;
        }

        if (closing || socket.destroyed || !socket.readable || !socket.writable) {
          abortOrphanedNodeWebSocket(clientWs);
          socket.destroy();
          return;
        }

        let extraLines: string[];
        try {
          extraLines = extractExtraUpgradeHeaders(response);
        } catch {
          if (getNodeWebSocketAcceptMode(clientWs) !== "bridge") {
            abortOrphanedNodeWebSocket(clientWs);
          }
          await response.body?.cancel().catch(() => {});
          writeRawStatusToSocket(socket, 500, "Internal Server Error");
          return;
        }

        const postHeadersAcceptMode = getNodeWebSocketAcceptMode(clientWs);
        if (postHeadersAcceptMode !== "none") {
          await response.body?.cancel().catch(() => {});
          if (postHeadersAcceptMode === "local" || postHeadersAcceptMode === "hibernation") {
            abortOrphanedNodeWebSocket(clientWs);
          }
          writeRawStatusToSocket(socket, 500, "Internal Server Error");
          return;
        }

        if (closing || socket.destroyed || !socket.readable || !socket.writable) {
          abortOrphanedNodeWebSocket(clientWs);
          socket.destroy();
          return;
        }

        if (extraLines.length > 0) {
          upgradeExtraHeaders.set(req, extraLines);
        }

        pendingUpgradeSockets.delete(socket);
        socket.off("close", untrackUpgrade);

        let upgraded = false;
        try {
          wss.handleUpgrade(req, socket, head, (ws: WsWebSocket) => {
            upgraded = true;
            socket.off("error", onSocketError);
            const fallbackError = (): void => {};
            ws.on("error", fallbackError);
            try {
              wireLiveWebSocketBridge(ws, clientWs);
              ws.off("error", fallbackError);
            } catch (error) {
              try {
                ws.terminate();
              } catch {
                // Ignore secondary terminate errors.
              }
              throw error;
            }
          });
        } catch {
          upgradeExtraHeaders.delete(req);
          if (getNodeWebSocketAcceptMode(clientWs) !== "bridge") {
            abortOrphanedNodeWebSocket(clientWs);
          }
          socket.destroy();
          return;
        }

        if (!upgraded) {
          upgradeExtraHeaders.delete(req);
          if (getNodeWebSocketAcceptMode(clientWs) !== "bridge") {
            abortOrphanedNodeWebSocket(clientWs);
          }
        }
      } catch {
        pendingUpgradeSockets.delete(socket);
        socket.off("close", untrackUpgrade);
        if (!socket.destroyed) {
          try {
            writeRawStatusToSocket(socket, 500, "Internal Server Error");
          } catch {
            socket.destroy();
          }
        }
      }
    })();
  });

  // Bind TCP listener; clean up owned host if listen fails.
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        httpServer.off("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        httpServer.off("error", onError);
        resolve();
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(requestedPort, hostname);
    });
  } catch (error) {
    wss.close();
    if (ownsHost) {
      await host.dispose().catch(() => {});
    }
    throw error;
  }

  const address = httpServer.address();
  if (address !== null && typeof address === "object") {
    boundPort = (address as AddressInfo).port;
  }
  defaultAuthority = `${formatHostForUrl(hostname)}:${boundPort}`;
  const url = `http://${defaultAuthority}`;

  let closePromise: Promise<void> | null = null;

  const onSignal = (): void => {
    void close().catch(() => {});
  };

  if (options?.handleSignals === true) {
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  }

  function close(): Promise<void> {
    if (closePromise !== null) {
      return closePromise;
    }

    closing = true;

    closePromise = (async () => {
      const errors: unknown[] = [];

      try {
        const httpClosePromise = new Promise<void>((resolve, reject) => {
          httpServer.close((err?: Error) => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        });

        const wssClosePromise = new Promise<void>((resolve, reject) => {
          wss.close((err?: Error) => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        });

        // Immediately close idle HTTP/1.1 keep-alive connections so close() never
        // stalls for Node's 5-second keepAliveTimeout.
        httpServer.closeIdleConnections();

        // Pre-upgrade HTTP sockets have no RFC 6455 1001 close handshake to await;
        // destroying them immediately prevents paused peer-disconnected upgrade
        // sockets from stalling httpServer.close().
        for (const socket of pendingUpgradeSockets) {
          if (!socket.destroyed) {
            socket.destroy();
          }
        }
        pendingUpgradeSockets.clear();

        // Send clean RFC 6455 1001 shutdown close to all active WebSocket peers.
        for (const ws of wss.clients) {
          if (ws.readyState === WsWebSocket.OPEN) {
            try {
              ws.close(1001, "Server shutting down");
            } catch {
              ws.terminate();
            }
          } else if (ws.readyState === WsWebSocket.CONNECTING) {
            ws.terminate();
          }
        }

        // Keep forceTimer ref'd during active close() so Node cannot exit early
        // and skip host.dispose(); the finally block clears it as soon as shutdown settles.
        const forceTimer = setTimeout(() => {
          for (const ws of wss.clients) {
            try {
              ws.terminate();
            } catch {
              // Ignore secondary terminate errors.
            }
          }
          for (const socket of pendingUpgradeSockets) {
            if (!socket.destroyed) {
              socket.destroy();
            }
          }
          pendingUpgradeSockets.clear();
          httpServer.closeAllConnections();
        }, CLOSE_GRACE_MS);

        try {
          for (const result of await Promise.allSettled([wssClosePromise, httpClosePromise])) {
            if (result.status === "rejected") {
              errors.push(result.reason);
            }
          }
        } finally {
          clearTimeout(forceTimer);
        }

        if (ownsHost) {
          try {
            await host.dispose();
          } catch (error) {
            errors.push(error);
          }
        }
      } finally {
        if (options?.handleSignals === true) {
          process.off("SIGTERM", onSignal);
          process.off("SIGINT", onSignal);
        }
      }

      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, "Errors occurred while closing NodeServer.");
      }
    })();

    return closePromise;
  }

  return {
    url,
    port: boundPort,
    hostname,
    host,
    close,
  };
}
