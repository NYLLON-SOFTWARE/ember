import type { HostInfo } from "@ember/protocol";
import {
  attachWebSocketBridge,
  type NodeHost,
  type NodeResponseLike,
  type NodeWebSocketLike,
  type WebSocketBridge,
  type WebSocketBridgeHandle,
} from "@ember/node-host";
import { getBlobStreamDescriptor } from "../blob/stream-descriptor.ts";
import {
  RELAY_CHUNK_BYTES,
  headersToPairs,
  isBodylessStatus,
  pairsToHeaders,
  type HeaderPair,
  type RelayInEnvelope,
} from "../relay/protocol.ts";
import type { EmberRelay } from "../relay/redis-relay.ts";
import { StaleLeaseError, type LeaseManager, type LeaseState } from "../turso/lease.ts";

const DEFAULT_DRAIN_TIMEOUT_MS = 20_000;
const SERVER_CLOSE_SWEEP_MS = 5_000;
/** Default per-socket outbound Redis publish queue cap on the Daemon (16 MiB), coordinated with EmberWsGateway. */
export const DEFAULT_MAX_DAEMON_WS_OUTBOUND_BYTES = 16 * 1024 * 1024;
/** Minimum per-frame memory accounting overhead so tiny frames cannot queue unbounded closures. */
const MIN_WS_OUTBOUND_FRAME_OVERHEAD_BYTES = 1_024;
const LOCAL_PING_PAYLOAD = '{"type":"ping"}';
const LOCAL_PONG_PAYLOAD = '{"type":"pong"}';

export function createVercelHostInfo(dashboardUrl?: string): HostInfo {
  const trimmed = dashboardUrl?.trim();
  return {
    name: "Vercel",
    secretsLocation: "in your Vercel project settings (Settings > Environment Variables)",
    huddlesOnboarding: false,
    customDomainSteps: "generic",
    nativeEmail: false,
    ...(trimmed ? { dashboardUrl: trimmed } : {}),
  };
}

export interface EmberVercelDaemonOptions {
  readonly host: NodeHost;
  readonly relay: EmberRelay;
  readonly leaseManager: LeaseManager;
  readonly deploymentId?: string;
  /** Maximum time to wait for in-flight HTTP/WS drains before finishing shutdown (default 20 s). */
  readonly drainTimeoutMs?: number;
  /** Maximum queued outbound WS bytes per socket bridge before terminating (default 4 MiB). */
  readonly maxWsOutboundBytes?: number;
}

interface ActiveHttpRequest {
  readonly reqId: string;
  readonly gatewayId: string;
  readonly abort: AbortController;
  bodyController: ReadableStreamDefaultController<Uint8Array> | null;
  bodyClosed: boolean;
  expectedReqSeq: number;
  headersSent: boolean;
  streamEnded: boolean;
  abortSent: boolean;
  leaseGen: number;
}

interface ActiveWsBridge {
  readonly socketId: string;
  readonly gatewayId: string;
  leaseGen: number;
  handle: WebSocketBridgeHandle | null;
  sendChain: Promise<void>;
  queuedSendBytes: number;
  dropQueuedSends: boolean;
  serverClosed: boolean;
  abortedBeforeOpen: boolean;
  pendingSyntheticPongs: number;
  sweepTimer: ReturnType<typeof setTimeout> | null;
}

const NOOP_BRIDGE: WebSocketBridge = {
  send() {},
  close() {},
  error() {},
};

function bufferToDetachedArrayBuffer(buf: Buffer): ArrayBuffer {
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return copy.buffer;
}

/**
 * Single-leader Ember Vercel Daemon runtime.
 * Consumes relayed HTTP and WebSocket envelopes from `ember:in`, dispatches them to
 * Ember's unmodified Worker and 7 Durable Objects through `@ember/node-host`, hands off
 * file downloads via zero-copy `http.res.blob` descriptors, and drains cleanly on shutdown.
 */
export class EmberVercelDaemon {
  readonly bootAt = Date.now();
  readonly #host: NodeHost;
  readonly #relay: EmberRelay;
  readonly #leaseManager: LeaseManager;
  readonly #deploymentId: string;
  readonly #drainTimeoutMs: number;
  readonly #maxWsOutboundBytes: number;

  readonly #consumeAbort = new AbortController();
  readonly #activeRequests = new Map<string, ActiveHttpRequest>();
  readonly #activeSockets = new Map<string, ActiveWsBridge>();
  readonly #inFlight = new Set<Promise<void>>();

  #ready = false;
  #stopping = false;
  #shutdownPromise: Promise<{ drainMs: number }> | null = null;
  #processedFrames = 0;

  constructor(options: EmberVercelDaemonOptions) {
    this.#host = options.host;
    this.#relay = options.relay;
    this.#leaseManager = options.leaseManager;
    this.#deploymentId = options.deploymentId ?? "local";
    this.#drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    this.#maxWsOutboundBytes = Math.max(
      1_024,
      options.maxWsOutboundBytes ?? DEFAULT_MAX_DAEMON_WS_OUTBOUND_BYTES,
    );
  }

  get isHealthy(): boolean {
    return this.#ready && !this.#stopping && this.#leaseManager.isHealthy;
  }

  get currentLease(): LeaseState | null {
    return this.#leaseManager.currentLease;
  }

  get activeSocketCount(): number {
    return this.#activeSockets.size;
  }

  get processedFrames(): number {
    return this.#processedFrames;
  }

  /**
   * Starts consuming `ember:in` and publishes `host.started` on `ember:control`.
   * Requires `leaseManager` to hold an active single-writer lease first.
   */
  async start(): Promise<LeaseState> {
    if (this.#stopping) {
      throw new Error("EmberVercelDaemon is shutting down.");
    }
    const lease = this.#leaseManager.currentLease;
    if (lease === null || !this.#leaseManager.isHealthy) {
      throw new Error("LeaseManager must hold an active lease before starting EmberVercelDaemon.");
    }
    if (this.#ready) {
      return lease;
    }

    await new Promise<void>((resolve, reject) => {
      void this.#relay
        .consumeIn(this.#consumeAbort.signal, (msg) => this.#onRelayIn(msg), {
          onReady: resolve,
        })
        .then(resolve, reject);
    });

    if (this.#stopping) {
      throw new Error("EmberVercelDaemon stopped during startup.");
    }

    this.#ready = true;
    await this.#relay.publishControl({
      type: "host.started",
      holder: lease.holder,
      leaseGen: lease.generation,
      deploymentId: this.#deploymentId,
      startedAt: Date.now(),
    });
    return lease;
  }

  /**
   * Gracefully stops accepting new `ember:in` traffic, rotates active sockets with `1012`,
   * drains in-flight requests and DO background work, disposes `NodeHost` (flushing async
   * DO state writes while the lease is still held), and releases the Turso lease.
   */
  shutdown(_reason = "shutdown"): Promise<{ drainMs: number }> {
    if (this.#shutdownPromise !== null) {
      return this.#shutdownPromise;
    }

    const startedAt = Date.now();
    this.#stopping = true;
    this.#ready = false;
    this.#consumeAbort.abort();

    this.#shutdownPromise = (async () => {
      const leaseGen = this.#leaseManager.currentLease?.generation ?? 0;

      // Abort active HTTP request/SSE streams and close active incoming body streams.
      // Any response that already sent headers will publish a terminal `http.res.abort`
      // so gateways immediately close SSE/chunked downloads instead of hanging.
      const streamAbortPromises: Promise<void>[] = [];
      for (const req of this.#activeRequests.values()) {
        req.abort.abort();
        if (req.bodyController && !req.bodyClosed) {
          req.bodyClosed = true;
          try {
            req.bodyController.error(new Error("Daemon shutting down"));
          } catch {
            // Stream already closed.
          }
        }
        if (req.headersSent && !req.streamEnded && !req.abortSent) {
          const gen = req.leaseGen > 0 ? req.leaseGen : leaseGen;
          if (gen > 0) {
            req.abortSent = true;
            streamAbortPromises.push(
              this.#relay
                .publishOut(req.gatewayId, {
                  type: "http.res.abort",
                  reqId: req.reqId,
                  leaseGen: gen,
                  reason: "daemon_shutdown",
                })
                .then(() => {})
                .catch(() => {}),
            );
          }
        }
      }

      // Close active WebSockets cleanly: send 1012 to browsers and 1001 to DOs.
      const socketDrainPromises: Promise<void>[] = [];
      for (const entry of [...this.#activeSockets.values()]) {
        if (entry.sweepTimer !== null) {
          clearTimeout(entry.sweepTimer);
          entry.sweepTimer = null;
        }
        entry.dropQueuedSends = true;
        this.#activeSockets.delete(entry.socketId);
        if (!entry.serverClosed && leaseGen > 0) {
          entry.serverClosed = true;
          entry.sendChain = entry.sendChain
            .then(() =>
              this.#relay.publishOut(entry.gatewayId, {
                type: "ws.close",
                socketId: entry.socketId,
                leaseGen,
                code: 1012,
                reason: "Service Restart",
                wasClean: true,
              }),
            )
            .then(() => {})
            .catch(() => {});
        }
        try {
          entry.handle?.deliverClose(1001, "daemon_shutdown");
        } catch {
          // Ignore close teardown errors.
        }
        socketDrainPromises.push(entry.sendChain);
      }

      // Wait for in-flight HTTP/WS handlers, stream aborts, and socket send chains within drain budget.
      const pendingWork = Promise.allSettled([
        ...this.#inFlight,
        ...streamAbortPromises,
        ...socketDrainPromises,
      ]);
      await Promise.race([
        pendingWork,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.#drainTimeoutMs);
          timer.unref?.();
        }),
      ]);

      // Drain this NodeHost's actual Worker + Durable Object waitUntil tasks BEFORE disposing
      // NodeHost and releasing the Turso lease so final emails/webhooks/DO KV writes commit.
      await this.#host.drainWaitUntil({ timeoutMs: 5_000 }).catch(() => {});
      await this.#host.dispose().catch(() => {});
      await this.#leaseManager.shutdown().catch(() => {});

      return { drainMs: Date.now() - startedAt };
    })();

    return this.#shutdownPromise;
  }

  #trackTask(task: Promise<void>): void {
    const safeTask = task
      .catch((error) => {
        if (!this.#stopping) {
          console.error(
            "[ember:daemon] task error:",
            error instanceof Error ? error.message : String(error),
          );
        }
      })
      .finally(() => {
        this.#inFlight.delete(safeTask);
      });
    this.#inFlight.add(safeTask);
  }

  #onRelayIn(msg: RelayInEnvelope): void {
    if (this.#stopping) return;
    this.#processedFrames += 1;

    switch (msg.type) {
      case "http.req":
        this.#handleInlineHttpReq(msg);
        return;
      case "http.req.start":
        this.#handleChunkedHttpReqStart(msg);
        return;
      case "http.req.chunk":
        this.#handleChunkedHttpReqChunk(msg);
        return;
      case "http.req.end":
        this.#handleChunkedHttpReqEnd(msg);
        return;
      case "http.req.abort":
        this.#handleHttpReqAbort(msg.reqId);
        return;
      case "ws.open":
        this.#handleWsOpen(msg);
        return;
      case "ws.frame":
        this.#handleWsFrame(msg);
        return;
      case "ws.close":
        this.#handleWsClose(msg);
        return;
      case "ws.heartbeat":
        this.#handleWsHeartbeat(msg);
        return;
    }
  }

  #handleInlineHttpReq(msg: Extract<RelayInEnvelope, { type: "http.req" }>): void {
    const abort = new AbortController();
    const active: ActiveHttpRequest = {
      reqId: msg.reqId,
      gatewayId: msg.gatewayId,
      abort,
      bodyController: null,
      bodyClosed: true,
      expectedReqSeq: 0,
      headersSent: false,
      streamEnded: false,
      abortSent: false,
      leaseGen: 0,
    };
    this.#activeRequests.set(msg.reqId, active);

    const hasBody =
      msg.bodyB64 !== undefined &&
      msg.bodyB64.length > 0 &&
      msg.method !== "GET" &&
      msg.method !== "HEAD";

    this.#trackTask(
      this.#buildAndExecuteHttpRequest(active, {
        url: msg.url,
        method: msg.method,
        headers: msg.headers,
        ...(hasBody ? { body: Buffer.from(msg.bodyB64!, "base64") } : {}),
      }),
    );
  }

  #handleChunkedHttpReqStart(msg: Extract<RelayInEnvelope, { type: "http.req.start" }>): void {
    const abort = new AbortController();
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
    const bodyStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller;
      },
      cancel() {
        abort.abort();
      },
    });

    const active: ActiveHttpRequest = {
      reqId: msg.reqId,
      gatewayId: msg.gatewayId,
      abort,
      bodyController: controllerRef,
      bodyClosed: false,
      expectedReqSeq: 0,
      headersSent: false,
      streamEnded: false,
      abortSent: false,
      leaseGen: 0,
    };
    this.#activeRequests.set(msg.reqId, active);

    this.#trackTask(
      this.#buildAndExecuteHttpRequest(active, {
        url: msg.url,
        method: msg.method,
        headers: msg.headers,
        body: bodyStream,
        duplex: "half",
      }),
    );
  }

  #handleChunkedHttpReqChunk(msg: Extract<RelayInEnvelope, { type: "http.req.chunk" }>): void {
    const active = this.#activeRequests.get(msg.reqId);
    if (!active || active.bodyClosed || !active.bodyController) return;
    if (msg.seq !== active.expectedReqSeq) {
      active.bodyClosed = true;
      active.abort.abort();
      try {
        active.bodyController.error(new Error("Request chunk sequence gap"));
      } catch {
        // Stream already closed.
      }
      const leaseGen =
        active.leaseGen > 0 ? active.leaseGen : (this.#leaseManager.currentLease?.generation ?? 0);
      if (leaseGen > 0) {
        void this.#publishStreamAbort(active, leaseGen, "request_sequence_gap");
      }
      return;
    }
    active.expectedReqSeq = msg.seq + 1;
    try {
      const buf = Buffer.from(msg.dataB64, "base64");
      active.bodyController.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    } catch {
      active.bodyClosed = true;
    }
  }

  #handleChunkedHttpReqEnd(msg: Extract<RelayInEnvelope, { type: "http.req.end" }>): void {
    const active = this.#activeRequests.get(msg.reqId);
    if (!active || active.bodyClosed || !active.bodyController) return;
    active.bodyClosed = true;
    if (msg.seq !== active.expectedReqSeq) {
      active.abort.abort();
      try {
        active.bodyController.error(new Error("Request end sequence gap"));
      } catch {
        // Stream already closed.
      }
      const leaseGen =
        active.leaseGen > 0 ? active.leaseGen : (this.#leaseManager.currentLease?.generation ?? 0);
      if (leaseGen > 0) {
        void this.#publishStreamAbort(active, leaseGen, "request_sequence_gap");
      }
      return;
    }
    try {
      active.bodyController.close();
    } catch {
      // Stream already closed.
    }
  }

  #handleHttpReqAbort(reqId: string): void {
    const active = this.#activeRequests.get(reqId);
    if (!active) return;
    active.abort.abort();
    if (active.bodyController && !active.bodyClosed) {
      active.bodyClosed = true;
      try {
        active.bodyController.error(new Error("Request aborted by client"));
      } catch {
        // Ignore already-closed stream.
      }
    }
  }

  async #publishStreamAbort(active: ActiveHttpRequest, leaseGen: number, reason: string): Promise<void> {
    if (active.streamEnded || active.abortSent || leaseGen <= 0) return;
    active.abortSent = true;
    await this.#relay
      .publishOut(active.gatewayId, {
        type: "http.res.abort",
        reqId: active.reqId,
        leaseGen,
        reason,
      })
      .catch(() => {});
  }

  async #buildAndExecuteHttpRequest(
    active: ActiveHttpRequest,
    spec: {
      url: string;
      method: string;
      headers: readonly HeaderPair[];
      body?: Buffer | ReadableStream<Uint8Array>;
      duplex?: "half";
    },
  ): Promise<void> {
    let request: Request;
    try {
      const init: RequestInit & { duplex?: "half" } = {
        method: spec.method,
        headers: pairsToHeaders(spec.headers),
        ...(spec.body !== undefined ? { body: spec.body } : {}),
        ...(spec.duplex !== undefined ? { duplex: spec.duplex } : {}),
        signal: active.abort.signal,
      };
      request = new Request(spec.url, init);
    } catch (error) {
      if (active.bodyController && !active.bodyClosed) {
        active.bodyClosed = true;
        try {
          active.bodyController.error(error);
        } catch {
          // Ignore already-closed stream.
        }
      }
      this.#activeRequests.delete(active.reqId);
      const lease = this.#leaseManager.currentLease;
      if (lease !== null && this.#leaseManager.isHealthy && !active.abort.signal.aborted) {
        await this.#relay
          .publishOut(active.gatewayId, {
            type: "http.res",
            reqId: active.reqId,
            leaseGen: lease.generation,
            status: 405,
            statusText: "Method Not Allowed",
            headers: [["Content-Type", "text/plain; charset=utf-8"]],
            bodyB64: Buffer.from("Method Not Allowed").toString("base64"),
          })
          .catch(() => {});
      }
      return;
    }

    await this.#executeHttpRequest(active, request);
  }

  async #executeHttpRequest(active: ActiveHttpRequest, request: Request): Promise<void> {
    try {
      const lease = this.#leaseManager.currentLease;
      if (lease === null || !this.#leaseManager.isHealthy || active.abort.signal.aborted) {
        return;
      }

      const response = await this.#host.fetch(request);
      if (active.abort.signal.aborted || !this.#leaseManager.isHealthy) {
        await response.body?.cancel().catch(() => {});
        return;
      }

      const currentLease = this.#leaseManager.currentLease;
      if (currentLease === null) {
        await response.body?.cancel().catch(() => {});
        return;
      }
      const leaseGen = currentLease.generation;
      active.leaseGen = leaseGen;
      const responseHeaders = headersToPairs(response.headers);

      // 1. Zero-copy Private Vercel Blob handoff (0 file bytes through Redis or Daemon RAM).
      const blobDesc = getBlobStreamDescriptor(response.body);
      if (blobDesc !== null) {
        await this.#relay.publishOut(active.gatewayId, {
          type: "http.res.blob",
          reqId: active.reqId,
          leaseGen,
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders,
          blobUrl: blobDesc.url,
          ...(blobDesc.rangeHeader !== undefined ? { rangeHeader: blobDesc.rangeHeader } : {}),
          contentLength: blobDesc.contentLength,
        });
        return;
      }

      // 2. Bodyless / HEAD response.
      if (
        request.method === "HEAD" ||
        response.body === null ||
        isBodylessStatus(response.status)
      ) {
        await response.body?.cancel().catch(() => {});
        await this.#relay.publishOut(active.gatewayId, {
          type: "http.res",
          reqId: active.reqId,
          leaseGen,
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders,
        });
        return;
      }

      // 3. SSE / streaming response — flush headers and each chunk immediately.
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("text/event-stream")) {
        await this.#streamResponseChunks(
          active,
          leaseGen,
          response.status,
          response.statusText,
          responseHeaders,
          response.body,
        );
        return;
      }

      // 4. Buffered inline vs chunked response (<= 192 KiB fits in 1 Redis RTT).
      const reader = response.body.getReader();
      const onAbort = () => {
        void reader.cancel().catch(() => {});
      };
      active.abort.signal.addEventListener("abort", onAbort, { once: true });
      const buffered: Buffer[] = [];
      let bufferedLen = 0;
      let startedChunked = false;
      let nextSeq = 0;

      const emitSlices = async (data: Buffer): Promise<void> => {
        let offset = 0;
        while (offset < data.byteLength) {
          if (active.abort.signal.aborted) return;
          const end = Math.min(offset + RELAY_CHUNK_BYTES, data.byteLength);
          const slice = data.subarray(offset, end);
          offset = end;
          await this.#relay.publishOut(active.gatewayId, {
            type: "http.res.chunk",
            reqId: active.reqId,
            leaseGen,
            seq: nextSeq++,
            dataB64: slice.toString("base64"),
          });
        }
      };

      try {
        while (true) {
          if (active.abort.signal.aborted) {
            await reader.cancel().catch(() => {});
            if (startedChunked) {
              await this.#publishStreamAbort(active, leaseGen, "request_aborted");
            }
            return;
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          if (!startedChunked && bufferedLen + chunk.byteLength <= RELAY_CHUNK_BYTES) {
            buffered.push(chunk);
            bufferedLen += chunk.byteLength;
            continue;
          }

          if (!startedChunked) {
            startedChunked = true;
            active.headersSent = true;
            await this.#relay.publishOut(active.gatewayId, {
              type: "http.res.start",
              reqId: active.reqId,
              leaseGen,
              status: response.status,
              statusText: response.statusText,
              headers: responseHeaders,
            });
            const combined = buffered.length > 0 ? Buffer.concat([...buffered, chunk]) : chunk;
            buffered.length = 0;
            bufferedLen = 0;
            await emitSlices(combined);
          } else {
            await emitSlices(chunk);
          }
        }
      } finally {
        active.abort.signal.removeEventListener("abort", onAbort);
        reader.releaseLock();
      }

      if (active.abort.signal.aborted) {
        if (startedChunked) {
          await this.#publishStreamAbort(active, leaseGen, "request_aborted");
        }
        return;
      }

      if (!startedChunked) {
        const body = bufferedLen > 0 ? Buffer.concat(buffered, bufferedLen) : null;
        await this.#relay.publishOut(active.gatewayId, {
          type: "http.res",
          reqId: active.reqId,
          leaseGen,
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders,
          ...(body !== null && body.byteLength > 0 ? { bodyB64: body.toString("base64") } : {}),
        });
      } else {
        active.streamEnded = true;
        await this.#relay.publishOut(active.gatewayId, {
          type: "http.res.end",
          reqId: active.reqId,
          leaseGen,
          seq: nextSeq,
        });
      }
    } catch (error) {
      if (error instanceof StaleLeaseError) {
        return;
      }
      const lease = this.#leaseManager.currentLease;
      const gen = active.leaseGen > 0 ? active.leaseGen : (lease?.generation ?? 0);
      if (active.headersSent && !active.streamEnded && gen > 0) {
        await this.#publishStreamAbort(
          active,
          gen,
          active.abort.signal.aborted
            ? "request_aborted"
            : error instanceof Error
              ? error.message
              : "stream_error",
        );
        return;
      }
      if (active.abort.signal.aborted) {
        return;
      }
      if (lease !== null && this.#leaseManager.isHealthy) {
        await this.#publishStreamAbort(
          active,
          lease.generation,
          error instanceof Error ? error.message : "Internal error",
        );
      }
    } finally {
      this.#activeRequests.delete(active.reqId);
    }
  }

  async #streamResponseChunks(
    active: ActiveHttpRequest,
    leaseGen: number,
    status: number,
    statusText: string,
    headers: ReturnType<typeof headersToPairs>,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    active.headersSent = true;
    await this.#relay.publishOut(active.gatewayId, {
      type: "http.res.start",
      reqId: active.reqId,
      leaseGen,
      status,
      statusText,
      headers,
    });

    const reader = body.getReader();
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    active.abort.signal.addEventListener("abort", onAbort, { once: true });

    let nextSeq = 0;
    try {
      while (true) {
        if (active.abort.signal.aborted) {
          await reader.cancel().catch(() => {});
          await this.#publishStreamAbort(active, leaseGen, "stream_aborted");
          return;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        let offset = 0;
        while (offset < buf.byteLength) {
          if (active.abort.signal.aborted) {
            await reader.cancel().catch(() => {});
            await this.#publishStreamAbort(active, leaseGen, "stream_aborted");
            return;
          }
          const end = Math.min(offset + RELAY_CHUNK_BYTES, buf.byteLength);
          await this.#relay.publishOut(active.gatewayId, {
            type: "http.res.chunk",
            reqId: active.reqId,
            leaseGen,
            seq: nextSeq++,
            dataB64: buf.subarray(offset, end).toString("base64"),
          });
          offset = end;
        }
      }

      if (active.abort.signal.aborted) {
        await this.#publishStreamAbort(active, leaseGen, "stream_aborted");
        return;
      }

      active.streamEnded = true;
      await this.#relay.publishOut(active.gatewayId, {
        type: "http.res.end",
        reqId: active.reqId,
        leaseGen,
        seq: nextSeq,
      });
    } finally {
      active.abort.signal.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }
  }

  #handleWsOpen(msg: Extract<RelayInEnvelope, { type: "ws.open" }>): void {
    const task = (async () => {
      const lease = this.#leaseManager.currentLease;
      if (lease === null || !this.#leaseManager.isHealthy || this.#stopping) {
        return;
      }

      const entry: ActiveWsBridge = {
        socketId: msg.socketId,
        gatewayId: msg.gatewayId,
        leaseGen: lease.generation,
        handle: null,
        sendChain: Promise.resolve(),
        queuedSendBytes: 0,
        dropQueuedSends: false,
        serverClosed: false,
        abortedBeforeOpen: false,
        pendingSyntheticPongs: 0,
        sweepTimer: null,
      };
      this.#activeSockets.set(msg.socketId, entry);

      const headers = pairsToHeaders(msg.headers);
      if (headers.get("upgrade")?.toLowerCase() !== "websocket") {
        headers.set("Upgrade", "websocket");
      }

      const request = new Request(msg.url, {
        method: "GET",
        headers,
      });

      let response: Response;
      try {
        response = await this.#host.fetch(request);
      } catch (error) {
        this.#activeSockets.delete(msg.socketId);
        if (error instanceof StaleLeaseError || this.#stopping || entry.abortedBeforeOpen) return;
        const activeLease = this.#leaseManager.currentLease;
        if (activeLease) {
          await this.#relay
            .publishOut(msg.gatewayId, {
              type: "ws.rejected",
              socketId: msg.socketId,
              leaseGen: activeLease.generation,
              status: 500,
              headers: [["Content-Type", "text/plain; charset=utf-8"]],
              bodyB64: Buffer.from("Internal Server Error").toString("base64"),
            })
            .catch(() => {});
        }
        return;
      }

      const activeLease = this.#leaseManager.currentLease;
      const clientWs = (response as NodeResponseLike).webSocket as NodeWebSocketLike | undefined;

      if (
        entry.abortedBeforeOpen ||
        this.#stopping ||
        activeLease === null ||
        !this.#leaseManager.isHealthy
      ) {
        this.#activeSockets.delete(msg.socketId);
        if (clientWs) {
          try {
            attachWebSocketBridge(clientWs, NOOP_BRIDGE).terminate(
              1006,
              entry.abortedBeforeOpen ? "upgrade_aborted" : "daemon_stopping",
            );
          } catch {
            // Ignore teardown errors.
          }
        } else {
          await response.body?.cancel().catch(() => {});
        }
        return;
      }

      if (response.status !== 101 || !clientWs) {
        this.#activeSockets.delete(msg.socketId);
        let bodyB64: string | undefined;
        if (response.body !== null && !isBodylessStatus(response.status)) {
          const buf = Buffer.from(await response.arrayBuffer());
          if (buf.byteLength > 0) {
            bodyB64 = buf.toString("base64");
          }
        }
        await this.#relay
          .publishOut(msg.gatewayId, {
            type: "ws.rejected",
            socketId: msg.socketId,
            leaseGen: activeLease.generation,
            status: response.status,
            statusText: response.statusText,
            headers: headersToPairs(response.headers),
            ...(bodyB64 !== undefined ? { bodyB64 } : {}),
          })
          .catch(() => {});
        return;
      }

      // Seed sendChain with `ws.opened` BEFORE attaching the bridge so any pre-buffered
      // DO frames (`welcome`) or `closedAtOnce(4004)` close are strictly ordered AFTER `ws.opened`.
      const leaseGen = activeLease.generation;
      entry.leaseGen = leaseGen;
      const openedPromise = this.#relay
        .publishOut(msg.gatewayId, {
          type: "ws.opened",
          socketId: msg.socketId,
          leaseGen,
          headers: headersToPairs(response.headers),
        })
        .then(() => {})
        .catch(() => {});
      entry.sendChain = openedPromise;

      const bridge: WebSocketBridge = {
        send: (data: string | ArrayBuffer) => {
          if (entry.serverClosed || entry.dropQueuedSends || this.#stopping) return;
          const isString = typeof data === "string";
          if (isString && data === LOCAL_PONG_PAYLOAD && entry.pendingSyntheticPongs > 0) {
            entry.pendingSyntheticPongs -= 1;
            return;
          }
          const encoding = isString ? "utf8" : "base64";
          const payload = isString ? data : Buffer.from(data).toString("base64");
          const rawBytes = isString ? Buffer.byteLength(payload, "utf8") : payload.length;
          const accountedBytes = Math.max(rawBytes, MIN_WS_OUTBOUND_FRAME_OVERHEAD_BYTES);
          // Only terminate on real backlog; a single valid frame (e.g. a large ChatRoom
          // opening-history welcome) on an empty send queue must never be rejected.
          if (entry.queuedSendBytes > 0 && entry.queuedSendBytes + accountedBytes > this.#maxWsOutboundBytes) {
            entry.serverClosed = true;
            entry.dropQueuedSends = true;
            if (entry.sweepTimer !== null) {
              clearTimeout(entry.sweepTimer);
              entry.sweepTimer = null;
            }
            this.#activeSockets.delete(entry.socketId);
            try {
              entry.handle?.terminate(1008, "outbound_buffer_overflow");
            } catch {
              // Ignore teardown errors.
            }
            entry.sendChain = entry.sendChain
              .then(() =>
                this.#relay.publishOut(entry.gatewayId, {
                  type: "ws.close",
                  socketId: entry.socketId,
                  leaseGen: entry.leaseGen,
                  code: 1008,
                  reason: "outbound_buffer_overflow",
                  wasClean: false,
                }),
              )
              .then(() => {})
              .catch(() => {});
            return;
          }
          entry.queuedSendBytes += accountedBytes;
          entry.sendChain = entry.sendChain
            .then(() => {
              if (entry.dropQueuedSends) return;
              return this.#relay.publishOut(entry.gatewayId, {
                type: "ws.frame",
                socketId: entry.socketId,
                leaseGen: entry.leaseGen,
                encoding,
                data: payload,
              });
            })
            .then(() => {})
            .catch(() => {})
            .finally(() => {
              entry.queuedSendBytes = Math.max(0, entry.queuedSendBytes - accountedBytes);
            });
        },
        close: (code: number, reason: string, wasClean: boolean) => {
          if (entry.serverClosed) return;
          entry.serverClosed = true;
          entry.sendChain = entry.sendChain
            .then(() =>
              this.#relay.publishOut(entry.gatewayId, {
                type: "ws.close",
                socketId: entry.socketId,
                leaseGen: entry.leaseGen,
                code,
                reason,
                wasClean,
              }),
            )
            .then(() => {})
            .catch(() => {});
          // Auto-reciprocate DO close if the gateway disappears before echoing ws.close.
          entry.sweepTimer = setTimeout(() => {
            entry.sweepTimer = null;
            if (this.#activeSockets.delete(entry.socketId)) {
              entry.dropQueuedSends = true;
              try {
                entry.handle?.deliverClose(code, reason);
              } catch {
                // Ignore teardown errors.
              }
            }
          }, SERVER_CLOSE_SWEEP_MS);
          entry.sweepTimer.unref?.();
        },
        error: () => {
          if (entry.serverClosed) return;
          entry.serverClosed = true;
          entry.dropQueuedSends = true;
          if (entry.sweepTimer !== null) {
            clearTimeout(entry.sweepTimer);
            entry.sweepTimer = null;
          }
          this.#activeSockets.delete(entry.socketId);
          entry.sendChain = entry.sendChain
            .then(() =>
              this.#relay.publishOut(entry.gatewayId, {
                type: "ws.close",
                socketId: entry.socketId,
                leaseGen: entry.leaseGen,
                code: 1006,
                reason: "bridge_error",
                wasClean: false,
              }),
            )
            .then(() => {})
            .catch(() => {});
        },
      };

      entry.handle = attachWebSocketBridge(clientWs, bridge);
      if (entry.dropQueuedSends) {
        try {
          entry.handle.terminate(1008, "outbound_buffer_overflow");
        } catch {
          // Ignore teardown errors.
        }
      }
      await openedPromise;
    })();

    this.#trackTask(task);
  }

  #handleWsFrame(msg: Extract<RelayInEnvelope, { type: "ws.frame" }>): void {
    const entry = this.#activeSockets.get(msg.socketId);
    if (!entry || !entry.handle) return;
    try {
      if (msg.encoding === "utf8") {
        entry.handle.deliverMessage(msg.data);
      } else {
        entry.handle.deliverMessage(bufferToDetachedArrayBuffer(Buffer.from(msg.data, "base64")));
      }
    } catch {
      // Ignore frames arriving on a socket closing concurrently.
    }
  }

  #handleWsHeartbeat(msg: Extract<RelayInEnvelope, { type: "ws.heartbeat" }>): void {
    for (const socketId of msg.socketIds) {
      const entry = this.#activeSockets.get(socketId);
      if (!entry || !entry.handle || entry.serverClosed) continue;
      entry.pendingSyntheticPongs += 1;
      try {
        entry.handle.deliverMessage(LOCAL_PING_PAYLOAD);
      } catch {
        entry.pendingSyntheticPongs = Math.max(0, entry.pendingSyntheticPongs - 1);
      }
    }
  }

  #handleWsClose(msg: Extract<RelayInEnvelope, { type: "ws.close" }>): void {
    const entry = this.#activeSockets.get(msg.socketId);
    if (!entry) return;
    entry.dropQueuedSends = true;
    if (entry.sweepTimer !== null) {
      clearTimeout(entry.sweepTimer);
      entry.sweepTimer = null;
    }
    this.#activeSockets.delete(msg.socketId);
    if (!entry.handle) {
      entry.abortedBeforeOpen = true;
      return;
    }
    try {
      if (!msg.wasClean || msg.code === 1006) {
        entry.handle.terminate(msg.code, msg.reason);
      } else {
        entry.handle.deliverClose(msg.code, msg.reason);
      }
    } catch {
      // Ignore teardown errors.
    }
  }
}
