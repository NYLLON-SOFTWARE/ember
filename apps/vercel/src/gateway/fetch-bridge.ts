import { EventEmitter } from "node:events";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { isBodylessStatus } from "../relay/protocol.ts";
import type { EmberHttpGateway } from "./http-gateway.ts";

type HeaderValue = string | number | readonly string[];
type HeaderMap = Record<string, HeaderValue | undefined>;

const RESPONSE_STREAM_HIGH_WATER_MARK = 256 * 1024;

function toUint8Array(chunk: Uint8Array | string): Uint8Array {
  if (typeof chunk === "string") {
    return Buffer.from(chunk, "utf8");
  }
  return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice();
}

function requestToIncomingMessage(request: Request): IncomingMessage {
  const parsedUrl = new URL(request.url);
  const rawTarget = `${parsedUrl.pathname}${parsedUrl.search}`;

  const headers: IncomingHttpHeaders = {};
  const rawHeaders: string[] = [];

  for (const [name, value] of request.headers.entries()) {
    rawHeaders.push(name, value);
    const lower = name.toLowerCase();
    const existing = headers[lower];
    if (existing === undefined) {
      headers[lower] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      headers[lower] = [existing, value];
    }
  }

  if (headers["host"] === undefined && parsedUrl.host.length > 0) {
    headers["host"] = parsedUrl.host;
    rawHeaders.push("host", parsedUrl.host);
  }
  if (headers["x-forwarded-proto"] === undefined) {
    const proto = parsedUrl.protocol === "http:" ? "http" : "https";
    headers["x-forwarded-proto"] = proto;
    rawHeaders.push("x-forwarded-proto", proto);
  }

  const stream =
    request.body !== null
      ? Readable.fromWeb(request.body as unknown as NodeWebReadableStream<Uint8Array>)
      : Readable.from([]);

  const req = stream as unknown as IncomingMessage & {
    method: string;
    url: string;
    headers: IncomingHttpHeaders;
    rawHeaders: string[];
  };
  req.method = request.method;
  req.url = rawTarget;
  req.headers = headers;
  req.rawHeaders = rawHeaders;
  return req;
}

class FetchBridgeResponse extends EventEmitter {
  statusCode = 200;
  statusMessage = "";
  headersSent = false;
  writableEnded = false;
  destroyed = false;

  readonly #isHead: boolean;
  readonly #headers = new Headers();
  readonly #onCleanup: () => void;
  readonly #resolveResponse: (response: Response) => void;

  #responseResolved = false;
  #streamClosed = false;
  #controller: ReadableStreamDefaultController<Uint8Array> | null = null;

  constructor(
    isHead: boolean,
    resolveResponse: (response: Response) => void,
    onCleanup: () => void,
  ) {
    super();
    this.#isHead = isHead;
    this.#resolveResponse = resolveResponse;
    this.#onCleanup = onCleanup;
  }

  setHeader(name: string, value: HeaderValue): this {
    if (this.headersSent) return this;
    if (Array.isArray(value)) {
      this.#headers.delete(name);
      for (const item of value) {
        this.#headers.append(name, String(item));
      }
    } else {
      this.#headers.set(name, String(value));
    }
    return this;
  }

  writeHead(
    statusCode: number,
    statusMessageOrHeaders?: string | HeaderMap,
    maybeHeaders?: HeaderMap,
  ): this {
    if (this.headersSent) return this;
    this.statusCode = statusCode;
    let headerMap: HeaderMap | undefined;
    if (typeof statusMessageOrHeaders === "string") {
      this.statusMessage = statusMessageOrHeaders;
      headerMap = maybeHeaders;
    } else {
      headerMap = statusMessageOrHeaders;
    }
    if (headerMap) {
      for (const [name, value] of Object.entries(headerMap)) {
        if (value !== undefined) {
          this.setHeader(name, value);
        }
      }
    }
    this.headersSent = true;
    return this;
  }

  flushHeaders(): void {
    if (!this.headersSent) {
      this.headersSent = true;
    }
    this.#ensureStreamingResponse();
  }

  write(chunk: Uint8Array | string): boolean {
    if (this.destroyed || this.writableEnded) {
      return false;
    }
    if (!this.headersSent) {
      this.headersSent = true;
    }
    if (this.#isBodyless()) {
      this.#resolveBodylessResponse();
      return true;
    }

    this.#ensureStreamingResponse();
    const bytes = toUint8Array(chunk);
    if (bytes.byteLength === 0 || this.#controller === null || this.#streamClosed) {
      return !this.destroyed && !this.writableEnded;
    }

    try {
      this.#controller.enqueue(bytes);
    } catch {
      this.#streamClosed = true;
      this.#controller = null;
      return false;
    }
    return (this.#controller.desiredSize ?? 1) > 0;
  }

  end(chunk?: Uint8Array | string): this {
    if (this.writableEnded) return this;
    this.writableEnded = true;
    if (!this.headersSent) {
      this.headersSent = true;
    }

    if (!this.#responseResolved) {
      this.#responseResolved = true;
      if (this.#isBodyless()) {
        this.#resolveResponse(
          new Response(null, {
            status: this.statusCode,
            statusText: this.statusMessage,
            headers: this.#headers,
          }),
        );
      } else {
        const bytes = chunk !== undefined ? toUint8Array(chunk) : null;
        const body =
          bytes !== null && bytes.byteLength > 0 ? new Uint8Array(bytes) : null;
        this.#resolveResponse(
          new Response(body, {
            status: this.statusCode,
            statusText: this.statusMessage,
            headers: this.#headers,
          }),
        );
      }
    } else if (!this.#streamClosed && this.#controller !== null) {
      if (chunk !== undefined && !this.#isBodyless()) {
        const bytes = toUint8Array(chunk);
        if (bytes.byteLength > 0) {
          try {
            this.#controller.enqueue(bytes);
          } catch {
            // Stream was already cancelled by the client.
          }
        }
      }
      this.#streamClosed = true;
      try {
        this.#controller.close();
      } catch {
        // Ignore if stream was already closed or errored.
      }
      this.#controller = null;
    }

    this.#onCleanup();
    this.emit("finish");
    this.emit("close");
    return this;
  }

  destroy(error?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;

    if (!this.#responseResolved) {
      this.#responseResolved = true;
      this.#resolveResponse(
        new Response("Bad Gateway", {
          status: 502,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          },
        }),
      );
    } else if (!this.#streamClosed && this.#controller !== null) {
      this.#streamClosed = true;
      try {
        this.#controller.error(error ?? new Error("Response stream aborted."));
      } catch {
        // Ignore if stream was already closed or errored.
      }
      this.#controller = null;
    }

    this.#onCleanup();
    this.emit("close");
    return this;
  }

  #isBodyless(): boolean {
    return this.#isHead || isBodylessStatus(this.statusCode);
  }

  #resolveBodylessResponse(): void {
    if (this.#responseResolved) return;
    this.#responseResolved = true;
    this.#resolveResponse(
      new Response(null, {
        status: this.statusCode,
        statusText: this.statusMessage,
        headers: this.#headers,
      }),
    );
  }

  #ensureStreamingResponse(): void {
    if (this.#responseResolved) return;
    if (this.#isBodyless()) {
      this.#resolveBodylessResponse();
      return;
    }

    this.#responseResolved = true;
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.#controller = controller;
        },
        pull: () => {
          if (!this.destroyed && !this.writableEnded) {
            this.emit("drain");
          }
        },
        cancel: () => {
          this.#streamClosed = true;
          this.#controller = null;
          if (!this.destroyed && !this.writableEnded) {
            this.destroyed = true;
            this.#onCleanup();
            this.emit("close");
          }
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: RESPONSE_STREAM_HIGH_WATER_MARK }),
    );

    this.#resolveResponse(
      new Response(stream, {
        status: this.statusCode,
        statusText: this.statusMessage,
        headers: this.#headers,
      }),
    );
  }
}

/**
 * Bridges a Web Standard `Request` / `Response` Vercel Function invocation to
 * `EmberHttpGateway.handleRequest`, bypassing `@vercel/node`'s legacy `req.body`
 * helpers so raw `POST`/`PUT`/`PATCH` streams are never pre-consumed and streaming
 * responses (SSE and zero-copy Private Blob downloads) flush with backpressure.
 */
export function handleFetchRequest(
  gateway: EmberHttpGateway,
  request: Request,
): Promise<Response> {
  if (request.signal?.aborted) {
    return Promise.resolve(
      new Response("Request Aborted", {
        status: 499,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }),
    );
  }

  const req = requestToIncomingMessage(request);
  const isHead = request.method.toUpperCase() === "HEAD";

  let resolveResponse!: (response: Response) => void;
  const responsePromise = new Promise<Response>((resolve) => {
    resolveResponse = resolve;
  });

  const onSignalAbort = () => {
    if (!res.destroyed && !res.writableEnded) {
      res.destroy(new Error("Client request aborted."));
    }
  };

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    request.signal?.removeEventListener("abort", onSignalAbort);
    if (!req.readableEnded && !req.destroyed) {
      req.on("error", () => {});
      req.destroy();
    }
  };

  const res = new FetchBridgeResponse(isHead, resolveResponse, cleanup);
  req.on("error", (error: Error) => {
    // Yield to EmberHttpGateway's own error listener once body streaming begins.
    if (req.listenerCount("error") > 1) return;
    if (!res.destroyed && !res.writableEnded) {
      res.destroy(error);
    }
  });
  request.signal?.addEventListener("abort", onSignalAbort, { once: true });

  void gateway
    .handleRequest(req, res as unknown as ServerResponse)
    .then(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    })
    .catch((error) => {
      console.error(
        "[ember:http-gateway] unhandled error:",
        error instanceof Error ? error.message : String(error),
      );
      if (!res.destroyed && !res.writableEnded) {
        if (!res.headersSent) {
          res.writeHead(500, {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end("Internal Server Error");
        } else {
          res.destroy(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });

  return responsePromise;
}
