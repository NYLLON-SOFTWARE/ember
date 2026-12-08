import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { get as getVercelBlob } from "@vercel/blob";
import {
  MAX_GATEWAY_BODY_BYTES,
  RELAY_CHUNK_BYTES,
  isBodylessStatus,
  writeHeaderPairsToResponse,
  type ControlEnvelope,
  type HeaderPair,
  type RelayOutEnvelope,
} from "../relay/protocol.ts";
import type { EmberRelay } from "../relay/redis-relay.ts";
import { buildForwardHeaders, reconstructRequestUrl } from "./client-ip.ts";

const DEFAULT_REQUEST_TIMEOUT_MS = 25_000;
/** Default per-request cap on queued unread relay response chunks (4 MiB). */
export const DEFAULT_MAX_HTTP_QUEUED_BYTES = 4 * 1024 * 1024;
/** Minimum per-chunk memory accounting overhead so tiny chunks cannot queue unbounded closures. */
const MIN_QUEUED_CHUNK_OVERHEAD_BYTES = 1_024;
const DEFAULT_ALLOWED_BLOB_ORIGINS: readonly string[] = [
  "https://*.blob.vercel-storage.com",
  "https://vercel.com",
];

export interface EmberHttpGatewayOptions {
  readonly relay: EmberRelay;
  readonly gatewayId?: string;
  /** Private Vercel Blob token used for zero-copy `http.res.blob` streaming. */
  readonly blobToken?: string;
  /** Injectable `fetch` implementation for zero-copy Blob downloads (defaults to `globalThis.fetch`). */
  readonly fetchBlob?: typeof fetch;
  /** Allowed Blob origin patterns (defaults to `https://*.blob.vercel-storage.com` and `https://vercel.com`). */
  readonly allowedBlobOrigins?: readonly string[];
  /** Timeout waiting for initial response headers from Daemon (default 25,000 ms). */
  readonly requestTimeoutMs?: number;
  /** Maximum HTTP request body size accepted by the gateway (default 4.5 MB). */
  readonly maxBodyBytes?: number;
  /** Maximum unread response bytes queued per slow HTTP reader before aborting (default 4 MiB). */
  readonly maxQueuedResponseBytes?: number;
  /** Default URL scheme when `x-forwarded-proto` is absent (default `"https"`). */
  readonly defaultProto?: "http" | "https";
  /** Fall back to socket remoteAddress for client IP when `x-vercel-forwarded-for` is absent (tests only). */
  readonly trustSocketRemoteAddress?: boolean;
}

const VERCEL_REQUEST_CONTEXT_SYMBOL = Symbol.for("@vercel/request-context");

function extractRequestOidcToken(req: IncomingMessage): string | undefined {
  const reqCtx = (
    globalThis as Record<
      symbol,
      { get?: () => { headers?: Record<string, string | undefined> } } | undefined
    >
  )[VERCEL_REQUEST_CONTEXT_SYMBOL]?.get?.();
  const fromContext = reqCtx?.headers?.["x-vercel-oidc-token"];
  if (typeof fromContext === "string" && fromContext.trim().length > 0) {
    return fromContext.trim();
  }
  const fromHeader = req.headers["x-vercel-oidc-token"];
  if (typeof fromHeader === "string" && fromHeader.trim().length > 0) {
    return fromHeader.trim();
  }
  if (Array.isArray(fromHeader) && fromHeader[0]?.trim()) {
    return fromHeader[0].trim();
  }
  return undefined;
}

interface PendingHttpRequest {
  reqId: string;
  readonly method: string;
  readonly url: string;
  readonly headers: readonly HeaderPair[];
  readonly oidcToken: string | undefined;
  readonly res: ServerResponse;
  readonly canRetryOnFailover: boolean;
  readonly requestAbort: AbortController;
  retried: boolean;
  sentAtLeaseGen: number;
  boundLeaseGen: number | null;
  headersSent: boolean;
  relayStreaming: boolean;
  expectedResSeq: number;
  queuedWriteBytes: number;
  settled: boolean;
  aborted: boolean;
  publishedToRelay: boolean;
  timeout: ReturnType<typeof setTimeout> | null;
  writeChain: Promise<void>;
  blobAbort: AbortController | null;
  readonly onClientClose: () => void;
  readonly resolveDone: () => void;
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new RequestAbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new RequestAbortedError());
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

function withKnownContentLength(
  method: string,
  headers: readonly HeaderPair[],
  bodyLen: number,
): readonly HeaderPair[] {
  if (bodyLen === 0 && method !== "PUT" && method !== "POST" && method !== "PATCH") {
    return headers;
  }
  for (const [name] of headers) {
    if (name.toLowerCase() === "content-length") {
      return headers;
    }
  }
  return [...headers, ["content-length", String(bodyLen)]];
}

/**
 * Validates that a zero-copy `blobUrl` matches one of the configured allowed origins
 * before attaching `Authorization: Bearer $BLOB_READ_WRITE_TOKEN`.
 */
export function isAllowedBlobUrl(rawUrl: string, allowedOrigins: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }

  for (const pattern of allowedOrigins) {
    const trimmed = pattern.trim();
    if (!trimmed) continue;
    const wildcardIdx = trimmed.indexOf("://*.");
    if (wildcardIdx !== -1) {
      const scheme = `${trimmed.slice(0, wildcardIdx).toLowerCase()}:`;
      const rest = trimmed.slice(wildcardIdx + 5).toLowerCase();
      // Split optional :port on wildcard pattern
      const colonIdx = rest.indexOf(":");
      const suffix = colonIdx === -1 ? rest : rest.slice(0, colonIdx);
      const port = colonIdx === -1 ? "" : rest.slice(colonIdx + 1);
      if (parsed.protocol !== scheme) continue;
      if (port !== parsed.port) continue;
      const host = parsed.hostname.toLowerCase();
      if (host.endsWith(`.${suffix}`) && host.length > suffix.length + 1) {
        return true;
      }
      continue;
    }

    try {
      const exact = new URL(trimmed);
      if (parsed.origin === exact.origin) {
        return true;
      }
    } catch {
      // Ignore malformed pattern entry.
    }
  }
  return false;
}

function waitForDrain(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    if (res.destroyed || res.writableEnded) {
      resolve();
      return;
    }
    const done = () => {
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

async function writeChunkWithBackpressure(res: ServerResponse, chunk: Uint8Array): Promise<boolean> {
  if (res.destroyed || res.writableEnded || chunk.byteLength === 0) {
    return !res.destroyed && !res.writableEnded;
  }
  const ok = res.write(chunk);
  if (!ok) {
    await waitForDrain(res);
  }
  return !res.destroyed && !res.writableEnded;
}

function sendGatewayError(
  res: ServerResponse,
  status: number,
  message: string,
  extraHeaders?: Record<string, string>,
): void {
  if (res.destroyed || res.writableEnded) return;
  if (!res.headersSent) {
    res.writeHead(status, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    });
  }
  res.end(message);
}

/**
 * Fluid Compute HTTP gateway that tunnels HTTP requests and streaming/SSE responses over
 * `EmberRelay`, handles zero-copy Private Vercel Blob `Range` streaming on `http.res.blob`,
 * enforces `leaseGen` fencing, and retries idempotent `GET`/`HEAD` requests once on Daemon handoff.
 */
export class EmberHttpGateway {
  readonly gatewayId: string;
  readonly #relay: EmberRelay;
  readonly #blobToken: string | undefined;
  readonly #fetchBlob: typeof fetch;
  readonly #hasCustomFetchBlob: boolean;
  readonly #allowedBlobOrigins: readonly string[];
  readonly #requestTimeoutMs: number;
  readonly #maxBodyBytes: number;
  readonly #maxQueuedResponseBytes: number;
  readonly #defaultProto: "http" | "https";
  readonly #trustSocketRemoteAddress: boolean;

  readonly #abort = new AbortController();
  readonly #pending = new Map<string, PendingHttpRequest>();
  #startPromise: Promise<void> | null = null;
  #closed = false;
  #highestLeaseGen = 0;
  #lastHandledHostStartedGen = 0;

  constructor(options: EmberHttpGatewayOptions) {
    this.#relay = options.relay;
    this.gatewayId = options.gatewayId ?? `gw-http-${randomUUID()}`;
    this.#blobToken = options.blobToken?.trim() || undefined;
    this.#hasCustomFetchBlob = options.fetchBlob !== undefined;
    this.#fetchBlob = options.fetchBlob ?? globalThis.fetch;
    this.#allowedBlobOrigins = options.allowedBlobOrigins ?? DEFAULT_ALLOWED_BLOB_ORIGINS;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#maxBodyBytes = options.maxBodyBytes ?? MAX_GATEWAY_BODY_BYTES;
    this.#maxQueuedResponseBytes = Math.max(
      1024,
      options.maxQueuedResponseBytes ?? DEFAULT_MAX_HTTP_QUEUED_BYTES,
    );
    this.#defaultProto = options.defaultProto ?? "https";
    this.#trustSocketRemoteAddress = options.trustSocketRemoteAddress ?? false;
  }

  get highestLeaseGen(): number {
    return this.#highestLeaseGen;
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  start(): Promise<void> {
    if (this.#closed) {
      return Promise.reject(new Error("EmberHttpGateway has been closed."));
    }
    if (this.#startPromise !== null) {
      return this.#startPromise;
    }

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

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#abort.abort();
    for (const pending of [...this.#pending.values()]) {
      pending.aborted = true;
      pending.requestAbort.abort();
      pending.blobAbort?.abort();
      this.#finishPending(pending);
      if (!pending.res.destroyed && !pending.res.writableEnded) {
        if (pending.headersSent || pending.res.headersSent) {
          pending.res.destroy();
        } else {
          sendGatewayError(pending.res, 503, "Service Unavailable", { "Retry-After": "2" });
        }
      }
    }
    this.#pending.clear();
  }

  async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.#closed) {
      sendGatewayError(res, 503, "Service Unavailable", { "Retry-After": "2" });
      return;
    }

    const parsedUrl = reconstructRequestUrl(req, { defaultProto: this.#defaultProto });
    if (parsedUrl === null) {
      sendGatewayError(res, 400, "Bad Request");
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const contentLengthHeader = req.headers["content-length"];
    if (typeof contentLengthHeader === "string") {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > this.#maxBodyBytes) {
        sendGatewayError(res, 413, "Payload Too Large", { Connection: "close" });
        return;
      }
    }

    const headers = buildForwardHeaders(req, {
      defaultProto: this.#defaultProto,
      trustSocketRemoteAddress: this.#trustSocketRemoteAddress,
      isWebSocket: false,
    });

    const reqId = randomUUID();
    const canRetryOnFailover = method === "GET" || method === "HEAD";
    const requestAbort = new AbortController();

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const pending: PendingHttpRequest = {
      reqId,
      method,
      url: parsedUrl.href,
      headers,
      oidcToken: extractRequestOidcToken(req),
      res,
      canRetryOnFailover,
      requestAbort,
      retried: false,
      sentAtLeaseGen: this.#highestLeaseGen,
      boundLeaseGen: null,
      headersSent: false,
      relayStreaming: false,
      expectedResSeq: 0,
      queuedWriteBytes: 0,
      settled: false,
      aborted: false,
      publishedToRelay: false,
      timeout: null,
      writeChain: Promise.resolve(),
      blobAbort: null,
      onClientClose: () => {
        if (pending.settled || res.writableEnded) return;
        pending.aborted = true;
        pending.requestAbort.abort();
        pending.blobAbort?.abort();
        const shouldNotifyDaemon = pending.publishedToRelay;
        const activeReqId = pending.reqId;
        this.#finishPending(pending);
        if (shouldNotifyDaemon) {
          void this.#relay
            .publishIn({
              type: "http.req.abort",
              reqId: activeReqId,
              gatewayId: this.gatewayId,
              reason: "client_closed",
            })
            .catch(() => {});
        }
      },
      resolveDone,
    };

    res.on("close", pending.onClientClose);
    this.#pending.set(reqId, pending);
    this.#armHeaderTimeout(pending);

    try {
      // Bound both Redis subscription startup and publishIn by the request deadline & client disconnect.
      await raceWithAbort(this.start(), pending.requestAbort.signal);
      if (!pending.settled && !pending.aborted) {
        await this.#sendRequestToRelay(req, pending);
      }
    } catch (error) {
      if (!pending.settled) {
        this.#finishPending(pending);
        if (error instanceof PayloadTooLargeError) {
          sendGatewayError(res, 413, "Payload Too Large", { Connection: "close" });
        } else if (error instanceof RequestAbortedError) {
          // Timeout, client close, or gateway shutdown already settled the response.
        } else if (!pending.aborted) {
          sendGatewayError(res, 503, "Service Unavailable", { "Retry-After": "2" });
        }
      }
    }

    await donePromise;
  }

  #armHeaderTimeout(pending: PendingHttpRequest): void {
    if (pending.timeout !== null) {
      clearTimeout(pending.timeout);
    }
    pending.timeout = setTimeout(() => {
      if (pending.settled || pending.headersSent) return;
      const activeReqId = pending.reqId;
      const shouldAbort = pending.publishedToRelay;
      pending.aborted = true;
      pending.requestAbort.abort();
      this.#finishPending(pending);
      if (shouldAbort) {
        void this.#relay
          .publishIn({
            type: "http.req.abort",
            reqId: activeReqId,
            gatewayId: this.gatewayId,
            reason: "gateway_timeout",
          })
          .catch(() => {});
      }
      sendGatewayError(pending.res, 503, "Service Unavailable", { "Retry-After": "2" });
    }, this.#requestTimeoutMs);
    pending.timeout.unref?.();
  }

  #clearHeaderTimeout(pending: PendingHttpRequest): void {
    if (pending.timeout !== null) {
      clearTimeout(pending.timeout);
      pending.timeout = null;
    }
  }

  #finishPending(pending: PendingHttpRequest): void {
    if (pending.settled) return;
    pending.settled = true;
    // Wake any in-flight chunked upload reader immediately if the Daemon replied early.
    if (!pending.requestAbort.signal.aborted) {
      pending.requestAbort.abort();
    }
    this.#clearHeaderTimeout(pending);
    pending.res.off("close", pending.onClientClose);
    this.#pending.delete(pending.reqId);
    pending.resolveDone();
  }

  #abortResponseStream(
    pending: PendingHttpRequest,
    reason: string,
    notifyDaemon: boolean,
  ): void {
    if (pending.settled) return;
    const shouldNotify = notifyDaemon && pending.publishedToRelay;
    const activeReqId = pending.reqId;
    pending.aborted = true;
    this.#finishPending(pending);
    if (!pending.res.destroyed && !pending.res.writableEnded) {
      if (!pending.res.headersSent) {
        sendGatewayError(pending.res, 502, "Bad Gateway");
      } else {
        pending.res.destroy();
      }
    }
    if (shouldNotify) {
      void this.#relay
        .publishIn({
          type: "http.req.abort",
          reqId: activeReqId,
          gatewayId: this.gatewayId,
          reason,
        })
        .catch(() => {});
    }
  }

  #abortSupersededRelayStreams(newLeaseGen: number): void {
    for (const pending of [...this.#pending.values()]) {
      if (
        pending.settled ||
        !pending.relayStreaming ||
        pending.boundLeaseGen === null ||
        pending.boundLeaseGen >= newLeaseGen
      ) {
        continue;
      }
      pending.aborted = true;
      pending.requestAbort.abort();
      this.#finishPending(pending);
      if (!pending.res.destroyed && !pending.res.writableEnded) {
        pending.res.destroy();
      }
    }
  }

  async #publishInBounded(
    pending: PendingHttpRequest,
    envelope: Parameters<EmberRelay["publishIn"]>[0],
  ): Promise<void> {
    await raceWithAbort(this.#relay.publishIn(envelope), pending.requestAbort.signal);
  }

  async #sendRequestToRelay(req: IncomingMessage, pending: PendingHttpRequest): Promise<void> {
    if (pending.method === "GET" || pending.method === "HEAD") {
      pending.publishedToRelay = true;
      await this.#publishInBounded(pending, {
        type: "http.req",
        reqId: pending.reqId,
        gatewayId: this.gatewayId,
        method: pending.method,
        url: pending.url,
        headers: pending.headers,
        sentAt: Date.now(),
      });
      return;
    }

    const buffered: Buffer[] = [];
    let bufferedLen = 0;
    let totalLen = 0;
    let chunked = false;
    let oversized = false;
    let nextSeq = 0;

    const flushChunks = async (data: Buffer): Promise<void> => {
      let offset = 0;
      while (offset < data.byteLength) {
        if (pending.aborted || pending.settled) return;
        const end = Math.min(offset + RELAY_CHUNK_BYTES, data.byteLength);
        const slice = data.subarray(offset, end);
        offset = end;
        await this.#publishInBounded(pending, {
          type: "http.req.chunk",
          reqId: pending.reqId,
          gatewayId: this.gatewayId,
          seq: nextSeq++,
          dataB64: slice.toString("base64"),
        });
      }
    };

    // Read body with explicit listeners (instead of throwing out of `for await`, which
    // destroys the IncomingMessage socket before Node can flush a clean HTTP 413 response).
    await new Promise<void>((resolve, reject) => {
      let chain: Promise<void> = Promise.resolve();
      let failed = false;

      const drainSilently = () => {
        if (!req.readableEnded && !req.destroyed) {
          req.on("error", () => {});
          req.resume();
        }
      };

      const cleanup = () => {
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onError);
        pending.requestAbort.signal.removeEventListener("abort", onAbort);
      };

      const fail = (error: unknown) => {
        if (failed) return;
        failed = true;
        cleanup();
        reject(error);
      };

      const onAbort = () => {
        if (failed) return;
        failed = true;
        cleanup();
        drainSilently();
        reject(new RequestAbortedError());
      };

      const onData = (rawChunk: Buffer | string) => {
        if (failed || pending.aborted || pending.settled) return;
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        totalLen += chunk.byteLength;
        if (totalLen > this.#maxBodyBytes) {
          oversized = true;
          buffered.length = 0;
          bufferedLen = 0;
          if (chunked) {
            void this.#relay
              .publishIn({
                type: "http.req.abort",
                reqId: pending.reqId,
                gatewayId: this.gatewayId,
                reason: "payload_too_large",
              })
              .catch(() => {});
          }
          fail(new PayloadTooLargeError());
          drainSilently();
          return;
        }

        req.pause();
        chain = chain
          .then(async () => {
            if (failed || oversized || pending.aborted || pending.settled) return;
            if (!chunked && bufferedLen + chunk.byteLength <= RELAY_CHUNK_BYTES) {
              buffered.push(chunk);
              bufferedLen += chunk.byteLength;
              return;
            }
            if (!chunked) {
              chunked = true;
              pending.publishedToRelay = true;
              await this.#publishInBounded(pending, {
                type: "http.req.start",
                reqId: pending.reqId,
                gatewayId: this.gatewayId,
                method: pending.method,
                url: pending.url,
                headers: pending.headers,
                sentAt: Date.now(),
              });
              const combined = buffered.length > 0 ? Buffer.concat([...buffered, chunk]) : chunk;
              buffered.length = 0;
              bufferedLen = 0;
              await flushChunks(combined);
            } else {
              await flushChunks(chunk);
            }
          })
          .then(() => {
            if (!failed && !pending.aborted && !pending.settled) {
              req.resume();
            }
          })
          .catch((error) => {
            fail(error);
          });
      };

      const onEnd = () => {
        if (failed) return;
        cleanup();
        chain
          .then(() => {
            if (oversized) {
              reject(new PayloadTooLargeError());
            } else {
              resolve();
            }
          })
          .catch((error) => reject(error));
      };

      const onError = (error: Error) => {
        fail(error);
      };

      if (pending.requestAbort.signal.aborted) {
        onAbort();
        return;
      }
      pending.requestAbort.signal.addEventListener("abort", onAbort, { once: true });
      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
    });

    if (pending.aborted || pending.settled) {
      return;
    }

    if (!chunked) {
      pending.publishedToRelay = true;
      const body = bufferedLen > 0 ? Buffer.concat(buffered, bufferedLen) : null;
      const headers = withKnownContentLength(pending.method, pending.headers, bufferedLen);
      await this.#publishInBounded(pending, {
        type: "http.req",
        reqId: pending.reqId,
        gatewayId: this.gatewayId,
        method: pending.method,
        url: pending.url,
        headers,
        ...(body !== null && body.byteLength > 0 ? { bodyB64: body.toString("base64") } : {}),
        sentAt: Date.now(),
      });
      return;
    }

    await this.#publishInBounded(pending, {
      type: "http.req.end",
      reqId: pending.reqId,
      gatewayId: this.gatewayId,
      seq: nextSeq,
    });
  }

  #onControl(msg: ControlEnvelope): void {
    if (msg.type !== "host.started") return;
    // Track handled handoffs independently from `#highestLeaseGen` so an early reply from
    // the new Daemon arriving before `host.started` never hides failover handling.
    if (msg.leaseGen <= this.#lastHandledHostStartedGen) return;
    this.#lastHandledHostStartedGen = msg.leaseGen;
    if (msg.leaseGen > this.#highestLeaseGen) {
      this.#highestLeaseGen = msg.leaseGen;
    }

    this.#abortSupersededRelayStreams(msg.leaseGen);

    // Fast-retry idempotent GET/HEAD requests that haven't received headers yet against the new Daemon.
    for (const pending of [...this.#pending.values()]) {
      if (
        pending.settled ||
        pending.aborted ||
        pending.headersSent ||
        !pending.canRetryOnFailover ||
        pending.retried ||
        !pending.publishedToRelay ||
        pending.sentAtLeaseGen >= msg.leaseGen
      ) {
        continue;
      }
      this.#pending.delete(pending.reqId);
      const nextReqId = randomUUID();
      pending.reqId = nextReqId;
      pending.retried = true;
      pending.sentAtLeaseGen = msg.leaseGen;
      this.#pending.set(nextReqId, pending);
      this.#armHeaderTimeout(pending);
      void this.#relay
        .publishIn({
          type: "http.req",
          reqId: nextReqId,
          gatewayId: this.gatewayId,
          method: pending.method,
          url: pending.url,
          headers: pending.headers,
          sentAt: Date.now(),
        })
        .catch(() => {});
    }
  }

  #onRelayOut(msg: RelayOutEnvelope): void {
    if (
      msg.type !== "http.res" &&
      msg.type !== "http.res.blob" &&
      msg.type !== "http.res.start" &&
      msg.type !== "http.res.chunk" &&
      msg.type !== "http.res.end" &&
      msg.type !== "http.res.abort"
    ) {
      return;
    }

    // Fence stale-lease replies from a deposed Daemon.
    if (msg.leaseGen < this.#highestLeaseGen) {
      return;
    }
    if (msg.leaseGen > this.#highestLeaseGen) {
      this.#highestLeaseGen = msg.leaseGen;
      this.#abortSupersededRelayStreams(msg.leaseGen);
    }

    const pending = this.#pending.get(msg.reqId);
    if (!pending || pending.settled || pending.aborted) {
      return;
    }
    if (pending.boundLeaseGen !== null && msg.leaseGen !== pending.boundLeaseGen) {
      return;
    }

    switch (msg.type) {
      case "http.res": {
        if (pending.headersSent) return;
        pending.boundLeaseGen = msg.leaseGen;
        pending.headersSent = true;
        this.#clearHeaderTimeout(pending);
        const { res } = pending;
        if (!res.destroyed && !res.writableEnded) {
          writeHeaderPairsToResponse(res, msg.status, msg.statusText, msg.headers);
          if (pending.method === "HEAD" || isBodylessStatus(msg.status) || !msg.bodyB64) {
            res.end();
          } else {
            res.end(Buffer.from(msg.bodyB64, "base64"));
          }
        }
        this.#finishPending(pending);
        return;
      }

      case "http.res.blob": {
        if (pending.headersSent) return;
        pending.boundLeaseGen = msg.leaseGen;
        pending.headersSent = true;
        this.#clearHeaderTimeout(pending);
        void this.#streamBlobResponse(pending, msg);
        return;
      }

      case "http.res.start": {
        if (pending.headersSent) return;
        pending.boundLeaseGen = msg.leaseGen;
        pending.headersSent = true;
        pending.relayStreaming = true;
        this.#clearHeaderTimeout(pending);
        pending.writeChain = pending.writeChain
          .then(() => {
            if (pending.aborted || pending.res.destroyed || pending.res.writableEnded) return;
            writeHeaderPairsToResponse(pending.res, msg.status, msg.statusText, msg.headers);
            pending.res.flushHeaders?.();
          })
          .catch(() => {});
        return;
      }

      case "http.res.chunk": {
        if (!pending.headersSent) return;
        if (msg.seq !== pending.expectedResSeq) {
          this.#abortResponseStream(pending, "sequence_gap", true);
          return;
        }
        pending.expectedResSeq = msg.seq + 1;
        const buf = Buffer.from(msg.dataB64, "base64");
        const accountedBytes = Math.max(buf.byteLength, MIN_QUEUED_CHUNK_OVERHEAD_BYTES);
        pending.queuedWriteBytes += accountedBytes;
        if (pending.queuedWriteBytes > this.#maxQueuedResponseBytes) {
          this.#abortResponseStream(pending, "slow_reader", true);
          return;
        }
        pending.writeChain = pending.writeChain
          .then(async () => {
            if (pending.aborted || pending.res.destroyed || pending.res.writableEnded) return;
            await writeChunkWithBackpressure(pending.res, buf);
          })
          .catch(() => {})
          .finally(() => {
            pending.queuedWriteBytes = Math.max(0, pending.queuedWriteBytes - accountedBytes);
          });
        return;
      }

      case "http.res.end": {
        if (!pending.headersSent) return;
        if (msg.seq !== pending.expectedResSeq) {
          this.#abortResponseStream(pending, "sequence_gap", false);
          return;
        }
        pending.writeChain = pending.writeChain
          .then(() => {
            if (!pending.aborted && !pending.res.destroyed && !pending.res.writableEnded) {
              pending.res.end();
            }
          })
          .catch(() => {})
          .finally(() => {
            this.#finishPending(pending);
          });
        return;
      }

      case "http.res.abort": {
        // Destroy and settle immediately outside writeChain so an abort never stalls behind a slow client's drain.
        this.#abortResponseStream(pending, msg.reason ?? "daemon_abort", false);
        return;
      }
    }
  }

  async #streamBlobResponse(
    pending: PendingHttpRequest,
    msg: Extract<RelayOutEnvelope, { type: "http.res.blob" }>,
  ): Promise<void> {
    const { res } = pending;
    try {
      if (
        pending.method === "HEAD" ||
        isBodylessStatus(msg.status) ||
        msg.contentLength <= 0
      ) {
        if (!res.destroyed && !res.writableEnded) {
          writeHeaderPairsToResponse(res, msg.status, msg.statusText, msg.headers);
          res.end();
        }
        return;
      }

      if (!isAllowedBlobUrl(msg.blobUrl, this.#allowedBlobOrigins)) {
        sendGatewayError(res, 502, "Bad Gateway");
        return;
      }

      const abort = new AbortController();
      pending.blobAbort = abort;
      if (pending.aborted) {
        abort.abort();
        return;
      }

      let upstreamBody: ReadableStream<Uint8Array>;
      if (!this.#blobToken && !this.#hasCustomFetchBlob) {
        const sdkResult = await getVercelBlob(msg.blobUrl, {
          access: "private",
          ...(msg.rangeHeader ? { headers: { Range: msg.rangeHeader } } : {}),
          ...(pending.oidcToken ? { oidcToken: pending.oidcToken } : {}),
          abortSignal: abort.signal,
        });
        if (sdkResult === null) {
          sendGatewayError(res, 404, "Not Found");
          return;
        }
        if (
          sdkResult.statusCode !== 200 ||
          sdkResult.stream === null ||
          (msg.rangeHeader !== undefined && !sdkResult.headers.get("content-range"))
        ) {
          await sdkResult.stream?.cancel().catch(() => {});
          sendGatewayError(res, 502, "Bad Gateway");
          return;
        }
        upstreamBody = sdkResult.stream;
      } else {
        const upstreamHeaders: Record<string, string> = {};
        const bearer =
          this.#blobToken ?? pending.oidcToken ?? process.env.VERCEL_OIDC_TOKEN?.trim();
        if (bearer) {
          upstreamHeaders["Authorization"] = `Bearer ${bearer}`;
        }
        if (msg.rangeHeader) {
          upstreamHeaders["Range"] = msg.rangeHeader;
        }

        const upstream = await this.#fetchBlob(msg.blobUrl, {
          method: "GET",
          headers: upstreamHeaders,
          signal: abort.signal,
        });

        if (
          !upstream.ok ||
          !upstream.body ||
          (msg.rangeHeader !== undefined && upstream.status !== 206)
        ) {
          await upstream.body?.cancel().catch(() => {});
          const status = upstream.status === 404 ? 404 : 502;
          sendGatewayError(res, status, status === 404 ? "Not Found" : "Bad Gateway");
          return;
        }
        upstreamBody = upstream.body;
      }

      if (pending.aborted || res.destroyed || res.writableEnded) {
        await upstreamBody.cancel().catch(() => {});
        return;
      }

      writeHeaderPairsToResponse(res, msg.status, msg.statusText, msg.headers);
      res.flushHeaders?.();

      const reader = upstreamBody.getReader();
      try {
        while (true) {
          if (pending.aborted || res.destroyed || res.writableEnded) {
            await reader.cancel().catch(() => {});
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            const keepGoing = await writeChunkWithBackpressure(res, value);
            if (!keepGoing) {
              await reader.cancel().catch(() => {});
              break;
            }
          }
        }
      } finally {
        reader.releaseLock();
      }

      if (!pending.aborted && !res.destroyed && !res.writableEnded) {
        res.end();
      }
    } catch {
      if (!pending.aborted && !res.destroyed && !res.writableEnded) {
        if (!res.headersSent) {
          sendGatewayError(res, 502, "Bad Gateway");
        } else {
          res.destroy();
        }
      }
    } finally {
      pending.blobAbort = null;
      this.#finishPending(pending);
    }
  }
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeded maximum allowed size.");
    this.name = "PayloadTooLargeError";
  }
}

class RequestAbortedError extends Error {
  constructor() {
    super("Request aborted.");
    this.name = "RequestAbortedError";
  }
}
