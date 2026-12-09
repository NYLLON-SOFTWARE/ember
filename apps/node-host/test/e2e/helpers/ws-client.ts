import type { IncomingMessage } from "node:http";
import WebSocket, { type RawData } from "ws";
import type { HttpClient } from "./http-client.ts";

export interface WsConnectOptions {
  cookie?: string;
  /** When provided, automatically sends `client.cookieHeader()`. */
  client?: HttpClient;
  /** Defaults to `new URL(baseUrl).origin` (`http://127.0.0.1:<port>`). Pass `null` to omit `Origin`. */
  origin?: string | null;
  headers?: Record<string, string>;
  connectTimeoutMs?: number;
}

export interface WsCloseResult {
  readonly code: number;
  readonly reason: string;
}

export interface WsRejectedUpgrade {
  readonly statusCode: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

export interface WsTestClient {
  readonly ws: WebSocket;
  readonly url: string;
  readonly readyState: number;
  readonly receivedRaw: ReadonlyArray<string | Uint8Array>;
  readonly receivedJson: ReadonlyArray<unknown>;

  sendJson(frame: unknown): void;
  sendRaw(data: string | Uint8Array | ArrayBuffer): void;

  /**
   * Returns the first unread JSON object matching `predicate` (default: any JSON object),
   * waiting up to `timeoutMs` (default 5_000). Non-matching unread frames remain buffered
   * so out-of-band presence/typing frames are never dropped.
   */
  nextJson<T = Record<string, unknown>>(
    predicate?: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<T>;

  /** Convenience wrapper over `nextJson` matching `msg.type`. */
  nextType<T = Record<string, unknown>>(
    types: string | readonly string[],
    timeoutMs?: number,
  ): Promise<T>;

  /** Returns the next unread raw frame (text string or binary Uint8Array). */
  nextRaw(timeoutMs?: number): Promise<string | Uint8Array>;

  /** Resolves immediately if already closed, else waits up to `timeoutMs` (default 5_000). */
  waitForClose(timeoutMs?: number): Promise<WsCloseResult>;

  /** Sends close frame (default 1000) and waits up to `timeoutMs` (default 2_000) before calling `terminate()`. */
  close(code?: number, reason?: string, timeoutMs?: number): Promise<WsCloseResult>;

  /** Immediate idempotent `ws.terminate()`. */
  terminate(): void;
}

export interface WsTracker {
  connect(baseUrl: string, path: string, options?: WsConnectOptions): Promise<WsTestClient>;
  expectRejectedUpgrade(
    baseUrl: string,
    path: string,
    options?: WsConnectOptions,
  ): Promise<WsRejectedUpgrade>;
  closeAll(): Promise<void>;
  readonly openCount: number;
}

function toWsUrl(baseUrl: string, pathOrUrl: string): { wsUrl: string; httpOrigin: string } {
  const httpUrl = /^https?:\/\//i.test(pathOrUrl)
    ? new URL(pathOrUrl)
    : new URL(pathOrUrl, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const httpOrigin = httpUrl.origin;
  const wsUrl = new URL(httpUrl.toString());
  wsUrl.protocol = httpUrl.protocol === "https:" ? "wss:" : "ws:";
  return { wsUrl: wsUrl.toString(), httpOrigin };
}

function buildUpgradeHeaders(
  httpOrigin: string,
  options?: WsConnectOptions,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (options?.origin === undefined) {
    headers["Origin"] = httpOrigin;
  } else if (options.origin !== null) {
    headers["Origin"] = options.origin;
  }

  const cookie = options?.cookie ?? options?.client?.cookieHeader();
  if (cookie) {
    headers["Cookie"] = cookie;
  }

  if (options?.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      headers[k] = v;
    }
  }
  return headers;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return Buffer.from(data);
}

function readIncomingBody(res: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    res.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    res.on("error", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

interface JsonWaiter {
  predicate: (msg: Record<string, unknown>) => boolean;
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface RawWaiter {
  resolve: (frame: string | Uint8Array) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CloseWaiter {
  resolve: (result: WsCloseResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function createWsTracker(): WsTracker {
  const tracked = new Set<WsTestClient>();
  const rawSockets = new Set<WebSocket>();

  function connect(
    baseUrl: string,
    path: string,
    options?: WsConnectOptions,
  ): Promise<WsTestClient> {
    const { wsUrl, httpOrigin } = toWsUrl(baseUrl, path);
    const headers = buildUpgradeHeaders(httpOrigin, options);
    const connectTimeoutMs = options?.connectTimeoutMs ?? 5_000;

    return new Promise<WsTestClient>((resolveConnect, rejectConnect) => {
      const ws = new WebSocket(wsUrl, { headers });
      rawSockets.add(ws);

      const receivedRaw: Array<string | Uint8Array> = [];
      const receivedJson: Array<unknown> = [];
      const unreadRaw: Array<string | Uint8Array> = [];
      const unreadJson: Array<Record<string, unknown>> = [];

      const jsonWaiters: JsonWaiter[] = [];
      const rawWaiters: RawWaiter[] = [];
      const closeWaiters: CloseWaiter[] = [];

      let settledConnect = false;
      let closeResult: WsCloseResult | null = null;
      let lastError: Error | null = null;

      function formatRecentFrames(): string {
        const recent = receivedRaw.slice(-8).map((item) =>
          typeof item === "string" ? item : `<binary ${item.byteLength}B>`,
        );
        return recent.length > 0 ? JSON.stringify(recent) : "[]";
      }

      function rejectPendingFrameWaiters(reason: string): void {
        while (jsonWaiters.length > 0) {
          const waiter = jsonWaiters.shift()!;
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`${reason}. Recent frames: ${formatRecentFrames()}`));
        }
        while (rawWaiters.length > 0) {
          const waiter = rawWaiters.shift()!;
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`${reason}. Recent frames: ${formatRecentFrames()}`));
        }
      }

      function settleOpen(client: WsTestClient): void {
        if (settledConnect) {
          return;
        }
        settledConnect = true;
        clearTimeout(connectTimer);
        resolveConnect(client);
      }

      function failConnect(error: Error): void {
        if (settledConnect) {
          return;
        }
        settledConnect = true;
        clearTimeout(connectTimer);
        rawSockets.delete(ws);
        ws.terminate();
        rejectConnect(error);
      }

      const connectTimer = setTimeout(() => {
        failConnect(new Error(`Timed out after ${connectTimeoutMs}ms connecting WebSocket to ${wsUrl}`));
      }, connectTimeoutMs);
      connectTimer.unref?.();

      // Attach ALL listeners synchronously BEFORE "open" so immediate `welcome` or
      // `closedAtOnce(4004)` frames are never missed.
      ws.on("message", (data: RawData, isBinary: boolean) => {
        const buf = rawDataToBuffer(data);
        const frame: string | Uint8Array = isBinary
          ? new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
          : buf.toString("utf8");

        receivedRaw.push(frame);

        if (rawWaiters.length > 0) {
          const waiter = rawWaiters.shift()!;
          clearTimeout(waiter.timer);
          waiter.resolve(frame);
        } else {
          unreadRaw.push(frame);
        }

        if (typeof frame === "string") {
          try {
            const parsed: unknown = JSON.parse(frame);
            receivedJson.push(parsed);
            if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
              const obj = parsed as Record<string, unknown>;
              const waiterIndex = jsonWaiters.findIndex((w) => w.predicate(obj));
              if (waiterIndex >= 0) {
                const waiter = jsonWaiters.splice(waiterIndex, 1)[0]!;
                clearTimeout(waiter.timer);
                waiter.resolve(obj);
              } else {
                unreadJson.push(obj);
              }
            }
          } catch {
            // Non-JSON text frame; remains available via nextRaw()/receivedRaw.
          }
        }
      });

      ws.on("unexpected-response", (_req, res) => {
        void readIncomingBody(res).then((body) => {
          failConnect(
            new Error(
              `WebSocket upgrade to ${wsUrl} rejected with HTTP ${res.statusCode ?? 0}: ${body}`,
            ),
          );
        });
      });

      ws.on("error", (err) => {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (!settledConnect) {
          failConnect(lastError);
        }
      });

      ws.on("close", (code: number, reasonBuf: Buffer) => {
        const result: WsCloseResult = { code, reason: reasonBuf.toString("utf8") };
        closeResult = result;
        rawSockets.delete(ws);

        if (!settledConnect) {
          failConnect(
            lastError ??
              new Error(
                `WebSocket to ${wsUrl} closed before opening (code=${result.code}, reason=${JSON.stringify(result.reason)})`,
              ),
          );
        }

        rejectPendingFrameWaiters(
          `WebSocket closed while waiting for frame (code=${result.code}, reason=${JSON.stringify(result.reason)})`,
        );

        while (closeWaiters.length > 0) {
          const waiter = closeWaiters.shift()!;
          clearTimeout(waiter.timer);
          waiter.resolve(result);
        }
      });

      const client: WsTestClient = {
        ws,
        url: wsUrl,
        get readyState(): number {
          return ws.readyState;
        },
        receivedRaw,
        receivedJson,

        sendJson(frame: unknown): void {
          ws.send(JSON.stringify(frame));
        },

        sendRaw(data: string | Uint8Array | ArrayBuffer): void {
          if (typeof data === "string") {
            ws.send(data);
          } else if (data instanceof ArrayBuffer) {
            ws.send(Buffer.from(data));
          } else {
            ws.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
          }
        },

        nextJson<T = Record<string, unknown>>(
          predicate: (msg: Record<string, unknown>) => boolean = () => true,
          timeoutMs = 5_000,
        ): Promise<T> {
          const idx = unreadJson.findIndex((msg) => predicate(msg));
          if (idx >= 0) {
            return Promise.resolve(unreadJson.splice(idx, 1)[0] as T);
          }
          if (closeResult !== null) {
            return Promise.reject(
              new Error(
                `WebSocket already closed (code=${closeResult.code}, reason=${JSON.stringify(closeResult.reason)}). Recent frames: ${formatRecentFrames()}`,
              ),
            );
          }
          return new Promise<T>((resolve, reject) => {
            const waiter: JsonWaiter = {
              predicate,
              resolve: (msg) => resolve(msg as T),
              reject,
              timer: setTimeout(() => {
                const pos = jsonWaiters.indexOf(waiter);
                if (pos >= 0) {
                  jsonWaiters.splice(pos, 1);
                }
                reject(
                  new Error(
                    `Timed out after ${timeoutMs}ms waiting for matching WebSocket JSON frame on ${wsUrl}. Recent frames: ${formatRecentFrames()}`,
                  ),
                );
              }, timeoutMs),
            };
            waiter.timer.unref?.();
            jsonWaiters.push(waiter);
          });
        },

        nextType<T = Record<string, unknown>>(
          types: string | readonly string[],
          timeoutMs = 5_000,
        ): Promise<T> {
          const allowed = typeof types === "string" ? [types] : types;
          return client.nextJson<T>(
            (msg) => typeof msg["type"] === "string" && allowed.includes(msg["type"]),
            timeoutMs,
          );
        },

        nextRaw(timeoutMs = 5_000): Promise<string | Uint8Array> {
          if (unreadRaw.length > 0) {
            return Promise.resolve(unreadRaw.shift()!);
          }
          if (closeResult !== null) {
            return Promise.reject(
              new Error(
                `WebSocket already closed (code=${closeResult.code}, reason=${JSON.stringify(closeResult.reason)}). Recent frames: ${formatRecentFrames()}`,
              ),
            );
          }
          return new Promise<string | Uint8Array>((resolve, reject) => {
            const waiter: RawWaiter = {
              resolve,
              reject,
              timer: setTimeout(() => {
                const pos = rawWaiters.indexOf(waiter);
                if (pos >= 0) {
                  rawWaiters.splice(pos, 1);
                }
                reject(
                  new Error(
                    `Timed out after ${timeoutMs}ms waiting for raw WebSocket frame on ${wsUrl}. Recent frames: ${formatRecentFrames()}`,
                  ),
                );
              }, timeoutMs),
            };
            waiter.timer.unref?.();
            rawWaiters.push(waiter);
          });
        },

        waitForClose(timeoutMs = 5_000): Promise<WsCloseResult> {
          if (closeResult !== null) {
            return Promise.resolve(closeResult);
          }
          return new Promise<WsCloseResult>((resolve, reject) => {
            const waiter: CloseWaiter = {
              resolve,
              reject,
              timer: setTimeout(() => {
                const pos = closeWaiters.indexOf(waiter);
                if (pos >= 0) {
                  closeWaiters.splice(pos, 1);
                }
                reject(
                  new Error(
                    `Timed out after ${timeoutMs}ms waiting for WebSocket close on ${wsUrl}. Recent frames: ${formatRecentFrames()}`,
                  ),
                );
              }, timeoutMs),
            };
            waiter.timer.unref?.();
            closeWaiters.push(waiter);
          });
        },

        async close(code = 1000, reason = "", timeoutMs = 2_000): Promise<WsCloseResult> {
          if (closeResult !== null) {
            return closeResult;
          }
          if (ws.readyState === WebSocket.OPEN) {
            ws.close(code, reason);
          } else if (ws.readyState === WebSocket.CONNECTING) {
            ws.terminate();
          }
          try {
            return await client.waitForClose(timeoutMs);
          } catch {
            ws.terminate();
            return closeResult ?? { code: 1006, reason: "" };
          }
        },

        terminate(): void {
          rawSockets.delete(ws);
          if (ws.readyState !== WebSocket.CLOSED) {
            ws.terminate();
          }
        },
      };

      ws.on("open", () => {
        tracked.add(client);
        settleOpen(client);
      });
    });
  }

  function expectRejectedUpgrade(
    baseUrl: string,
    path: string,
    options?: WsConnectOptions,
  ): Promise<WsRejectedUpgrade> {
    const { wsUrl, httpOrigin } = toWsUrl(baseUrl, path);
    const headers = buildUpgradeHeaders(httpOrigin, options);
    const timeoutMs = options?.connectTimeoutMs ?? 5_000;

    return new Promise<WsRejectedUpgrade>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers });
      rawSockets.add(ws);
      let done = false;

      function finish(fn: () => void): void {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        rawSockets.delete(ws);
        fn();
      }

      const timer = setTimeout(() => {
        finish(() => {
          ws.terminate();
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for rejected WS upgrade on ${wsUrl}`));
        });
      }, timeoutMs);
      timer.unref?.();

      ws.on("unexpected-response", (_req, res) => {
        void readIncomingBody(res).then((body) => {
          finish(() => {
            ws.terminate();
            resolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers,
              body,
            });
          });
        });
      });

      ws.on("open", () => {
        finish(() => {
          ws.terminate();
          reject(new Error(`Expected WebSocket upgrade to ${wsUrl} to be rejected, but it opened.`));
        });
      });

      ws.on("error", (err) => {
        if (!done) {
          finish(() => {
            ws.terminate();
            reject(
              err instanceof Error
                ? err
                : new Error(`WebSocket upgrade error on ${wsUrl}: ${String(err)}`),
            );
          });
        }
      });
    });
  }

  async function closeAll(): Promise<void> {
    const clients = Array.from(tracked);
    tracked.clear();
    await Promise.allSettled(
      clients.map(async (client) => {
        try {
          await client.close(1000, "", 500);
        } finally {
          client.terminate();
        }
      }),
    );

    for (const sock of Array.from(rawSockets)) {
      rawSockets.delete(sock);
      if (sock.readyState !== WebSocket.CLOSED) {
        sock.terminate();
      }
    }
  }

  return {
    connect,
    expectRejectedUpgrade,
    closeAll,
    get openCount(): number {
      let count = 0;
      for (const sock of rawSockets) {
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
          count += 1;
        }
      }
      return count;
    },
  };
}
