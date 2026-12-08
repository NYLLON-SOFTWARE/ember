import { afterEach, describe, expect, it } from "vitest";
import type { RelayInEnvelope } from "../relay/protocol.ts";
import { InMemoryRelay } from "../relay/redis-relay.ts";
import { handleFetchRequest } from "./fetch-bridge.ts";
import { EmberHttpGateway } from "./http-gateway.ts";

describe("handleFetchRequest", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("bridges GET requests and preserves multiple Set-Cookie headers", async () => {
    const relay = new InMemoryRelay();
    const gateway = new EmberHttpGateway({ relay });
    cleanups.push(() => gateway.close());

    const stopDaemon = new AbortController();
    cleanups.push(() => stopDaemon.abort());

    void relay.consumeIn(stopDaemon.signal, async (env) => {
      if (env.type !== "http.req") return;
      expect(env.method).toBe("GET");
      expect(env.url).toBe("https://chat.example.com/setup?step=1");
      expect(env.headers.find(([k]) => k.toLowerCase() === "x-ember-client-ip")?.[1]).toBe(
        "203.0.113.7",
      );
      expect(env.headers.find(([k]) => k.toLowerCase() === "x-vercel-oidc-token")).toBeUndefined();
      await relay.publishOut(env.gatewayId, {
        type: "http.res",
        reqId: env.reqId,
        leaseGen: 1,
        status: 200,
        statusText: "OK",
        headers: [
          ["Content-Type", "text/html; charset=utf-8"],
          ["Set-Cookie", "__Host-session=abc; Path=/; HttpOnly; Secure"],
          ["Set-Cookie", "theme=dark; Path=/"],
        ],
        bodyB64: Buffer.from("<h1>Setup</h1>").toString("base64"),
      });
    });

    const req = new Request("https://chat.example.com/setup?step=1", {
      method: "GET",
      headers: {
        "x-vercel-forwarded-for": "203.0.113.7",
        "x-vercel-oidc-token": "secret-oidc-jwt",
      },
    });

    const res = await handleFetchRequest(gateway, req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.getSetCookie()).toEqual([
      "__Host-session=abc; Path=/; HttpOnly; Secure",
      "theme=dark; Path=/",
    ]);
    expect(await res.text()).toBe("<h1>Setup</h1>");
  });

  it("streams raw POST JSON and chunked (>256 KiB) request bodies verbatim", async () => {
    const relay = new InMemoryRelay();
    const gateway = new EmberHttpGateway({ relay });
    cleanups.push(() => gateway.close());

    const stopDaemon = new AbortController();
    cleanups.push(() => stopDaemon.abort());

    const receivedBodies = new Map<string, Buffer[]>();
    const receivedMeta = new Map<string, { gatewayId: string }>();

    void relay.consumeIn(stopDaemon.signal, async (env) => {
      if (env.type === "http.req") {
        const decoded = env.bodyB64 ? Buffer.from(env.bodyB64, "base64").toString("utf8") : "";
        await relay.publishOut(env.gatewayId, {
          type: "http.res",
          reqId: env.reqId,
          leaseGen: 1,
          status: 201,
          headers: [["Content-Type", "application/json"]],
          bodyB64: Buffer.from(JSON.stringify({ echo: decoded })).toString("base64"),
        });
        return;
      }
      if (env.type === "http.req.start") {
        receivedBodies.set(env.reqId, []);
        receivedMeta.set(env.reqId, { gatewayId: env.gatewayId });
        return;
      }
      if (env.type === "http.req.chunk") {
        receivedBodies.get(env.reqId)?.push(Buffer.from(env.dataB64, "base64"));
        return;
      }
      if (env.type === "http.req.end") {
        const full = Buffer.concat(receivedBodies.get(env.reqId) ?? []);
        const meta = receivedMeta.get(env.reqId)!;
        await relay.publishOut(meta.gatewayId, {
          type: "http.res",
          reqId: env.reqId,
          leaseGen: 1,
          status: 200,
          headers: [["Content-Type", "application/json"]],
          bodyB64: Buffer.from(JSON.stringify({ bytes: full.byteLength })).toString("base64"),
        });
      }
    });

    const smallPayload = JSON.stringify({ password: "secret", workspace: "Ember" });
    const smallRes = await handleFetchRequest(
      gateway,
      new Request("https://chat.example.com/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: smallPayload,
      }),
    );
    expect(smallRes.status).toBe(201);
    expect(await smallRes.json()).toEqual({ echo: smallPayload });

    const largePayload = Buffer.alloc(600 * 1024, 0x61);
    const largeRes = await handleFetchRequest(
      gateway,
      new Request("https://chat.example.com/api/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: largePayload,
      }),
    );
    expect(largeRes.status).toBe(200);
    expect(await largeRes.json()).toEqual({ bytes: largePayload.byteLength });
  });

  it("handles 204 No Content and HEAD bodyless responses without throwing", async () => {
    const relay = new InMemoryRelay();
    const gateway = new EmberHttpGateway({ relay });
    cleanups.push(() => gateway.close());

    const stopDaemon = new AbortController();
    cleanups.push(() => stopDaemon.abort());

    void relay.consumeIn(stopDaemon.signal, async (env) => {
      if (env.type !== "http.req") return;
      await relay.publishOut(env.gatewayId, {
        type: "http.res",
        reqId: env.reqId,
        leaseGen: 1,
        status: env.method === "HEAD" ? 200 : 204,
        headers: [["X-Ok", "1"]],
      });
    });

    const noContent = await handleFetchRequest(
      gateway,
      new Request("https://chat.example.com/api/logout", { method: "POST" }),
    );
    expect(noContent.status).toBe(204);
    expect(noContent.body).toBeNull();
    expect(noContent.headers.get("x-ok")).toBe("1");

    const headRes = await handleFetchRequest(
      gateway,
      new Request("https://chat.example.com/api/health", { method: "HEAD" }),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.body).toBeNull();
  });

  it("streams chunked SSE responses incrementally", async () => {
    const relay = new InMemoryRelay();
    const gateway = new EmberHttpGateway({ relay });
    cleanups.push(() => gateway.close());

    const stopDaemon = new AbortController();
    cleanups.push(() => stopDaemon.abort());

    const aborts: RelayInEnvelope[] = [];
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    void relay.consumeIn(stopDaemon.signal, async (env) => {
      if (env.type === "http.req.abort") {
        aborts.push(env);
        return;
      }
      if (env.type !== "http.req") return;
      await relay.publishOut(env.gatewayId, {
        type: "http.res.start",
        reqId: env.reqId,
        leaseGen: 1,
        status: 200,
        headers: [["Content-Type", "text/event-stream"]],
      });
      await relay.publishOut(env.gatewayId, {
        type: "http.res.chunk",
        reqId: env.reqId,
        leaseGen: 1,
        seq: 0,
        dataB64: Buffer.from("data: first\n\n").toString("base64"),
      });
      void secondChunkGate.then(async () => {
        await relay.publishOut(env.gatewayId, {
          type: "http.res.chunk",
          reqId: env.reqId,
          leaseGen: 1,
          seq: 1,
          dataB64: Buffer.from("data: second\n\n").toString("base64"),
        });
        await relay.publishOut(env.gatewayId, {
          type: "http.res.end",
          reqId: env.reqId,
          leaseGen: 1,
          seq: 2,
        });
      });
    });

    const res = await handleFetchRequest(
      gateway,
      new Request("https://chat.example.com/api/events"),
    );
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(Buffer.from(first.value!).toString("utf8")).toBe("data: first\n\n");

    releaseSecondChunk();
    const second = await reader.read();
    expect(Buffer.from(second.value!).toString("utf8")).toBe("data: second\n\n");
    const end = await reader.read();
    expect(end.done).toBe(true);
    expect(aborts).toHaveLength(0);
  });

  it("streams zero-copy Private Vercel Blob Range responses through Web Response", async () => {
    const relay = new InMemoryRelay();
    const payload = Buffer.from("0123456789abcdef");
    const gateway = new EmberHttpGateway({
      relay,
      blobToken: "vercel_blob_rw_test",
      fetchBlob: async (_url, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe("Bearer vercel_blob_rw_test");
        expect(headers.get("range")).toBe("bytes=4-9");
        return new Response(payload.subarray(4, 10), {
          status: 206,
          headers: { "Content-Range": "bytes 4-9/16" },
        });
      },
    });
    cleanups.push(() => gateway.close());

    const stopDaemon = new AbortController();
    cleanups.push(() => stopDaemon.abort());

    void relay.consumeIn(stopDaemon.signal, async (env) => {
      if (env.type !== "http.req") return;
      await relay.publishOut(env.gatewayId, {
        type: "http.res.blob",
        reqId: env.reqId,
        leaseGen: 1,
        status: 206,
        headers: [
          ["Content-Type", "application/octet-stream"],
          ["Content-Range", "bytes 4-9/16"],
        ],
        blobUrl: "https://store1.private.blob.vercel-storage.com/files/a.bin",
        rangeHeader: "bytes=4-9",
        contentLength: 6,
      });
    });

    const res = await handleFetchRequest(
      gateway,
      new Request("https://chat.example.com/api/files/a.bin", {
        headers: { Range: "bytes=4-9" },
      }),
    );
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 4-9/16");
    expect(await res.text()).toBe("456789");
  });

  it("propagates stream reader.cancel() to Daemon as http.req.abort", async () => {
    const relay = new InMemoryRelay();
    const gateway = new EmberHttpGateway({ relay });
    cleanups.push(() => gateway.close());

    const stopDaemon = new AbortController();
    cleanups.push(() => stopDaemon.abort());

    let resolveAbort!: (env: RelayInEnvelope) => void;
    const abortReceived = new Promise<RelayInEnvelope>((resolve) => {
      resolveAbort = resolve;
    });

    void relay.consumeIn(stopDaemon.signal, async (env) => {
      if (env.type === "http.req.abort") {
        resolveAbort(env);
        return;
      }
      if (env.type !== "http.req") return;
      await relay.publishOut(env.gatewayId, {
        type: "http.res.start",
        reqId: env.reqId,
        leaseGen: 1,
        status: 200,
        headers: [["Content-Type", "text/event-stream"]],
      });
      await relay.publishOut(env.gatewayId, {
        type: "http.res.chunk",
        reqId: env.reqId,
        leaseGen: 1,
        seq: 0,
        dataB64: Buffer.from("data: open\n\n").toString("base64"),
      });
    });

    const res = await handleFetchRequest(
      gateway,
      new Request("https://chat.example.com/api/events"),
    );
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(Buffer.from(first.value!).toString("utf8")).toBe("data: open\n\n");
    await reader.cancel();

    const abortEnv = await abortReceived;
    expect(abortEnv.type).toBe("http.req.abort");
  });

  it("handles request.body errors during gateway startup without unhandled error events", async () => {
    const relay = new InMemoryRelay();
    let releaseStart!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const gatedRelay = {
      publishIn: (msg: Parameters<InMemoryRelay["publishIn"]>[0]) => relay.publishIn(msg),
      publishOut: (gw: string, msg: Parameters<InMemoryRelay["publishOut"]>[1]) =>
        relay.publishOut(gw, msg),
      publishControl: (msg: Parameters<InMemoryRelay["publishControl"]>[0]) =>
        relay.publishControl(msg),
      consumeIn: (...args: Parameters<InMemoryRelay["consumeIn"]>) => relay.consumeIn(...args),
      consumeOut: async (...args: Parameters<InMemoryRelay["consumeOut"]>) => {
        await gate;
        return relay.consumeOut(...args);
      },
      subscribeControl: async (...args: Parameters<InMemoryRelay["subscribeControl"]>) => {
        await gate;
        return relay.subscribeControl(...args);
      },
      close: () => relay.close(),
    };

    const gateway = new EmberHttpGateway({ relay: gatedRelay });
    cleanups.push(async () => {
      releaseStart();
      await gateway.close();
    });

    const failingBody = new ReadableStream<Uint8Array>({
      start(controller) {
        queueMicrotask(() => controller.error(new Error("client stream reset")));
      },
    });
    const req = new Request("https://chat.example.com/api/setup", {
      method: "POST",
      body: failingBody,
      duplex: "half",
    } as RequestInit);

    const res = await handleFetchRequest(gateway, req);
    expect(res.status).toBe(502);
  });

  it("enforces maxBodyBytes and rejects oversized POST requests with 413", async () => {
    const relay = new InMemoryRelay();
    const gateway = new EmberHttpGateway({ relay, maxBodyBytes: 64 });
    cleanups.push(() => gateway.close());

    const res = await handleFetchRequest(
      gateway,
      new Request("https://chat.example.com/api/setup", {
        method: "POST",
        body: "x".repeat(200),
      }),
    );
    expect(res.status).toBe(413);
  });

  it("synthesizes Content-Length on buffered PUT/POST without one while preserving explicit values", async () => {
    const relay = new InMemoryRelay();
    const gateway = new EmberHttpGateway({ relay });
    cleanups.push(() => gateway.close());

    const stopDaemon = new AbortController();
    cleanups.push(() => stopDaemon.abort());

    const seenContentLengths: Array<{ method: string; path: string; contentLength: string | null }> =
      [];

    void relay.consumeIn(stopDaemon.signal, async (env) => {
      if (env.type !== "http.req") return;
      const cl = env.headers.find(([k]) => k.toLowerCase() === "content-length")?.[1] ?? null;
      seenContentLengths.push({
        method: env.method,
        path: new URL(env.url).pathname,
        contentLength: cl,
      });
      await relay.publishOut(env.gatewayId, {
        type: "http.res",
        reqId: env.reqId,
        leaseGen: 1,
        status: 204,
        headers: [],
      });
    });

    // 1. Bodyless PUT (e.g. 0-byte upload part via Web Fetch on Vercel Fluid Compute) -> "0"
    const emptyPut = await handleFetchRequest(
      gateway,
      new Request("https://chat.example.com/api/rooms/r1/uploads/k1/parts/1", {
        method: "PUT",
      }),
    );
    expect(emptyPut.status).toBe(204);

    // 2. Small POST with no explicit Content-Length header -> exact byte length ("5")
    const smallPost = await handleFetchRequest(
      gateway,
      new Request("https://chat.example.com/api/rooms/r1/messages", {
        method: "POST",
        body: "hello",
      }),
    );
    expect(smallPost.status).toBe(204);

    // 3. Explicit Content-Length header is preserved untouched
    const explicitPut = await handleFetchRequest(
      gateway,
      new Request("https://chat.example.com/api/rooms/r1/uploads/k2/parts/1", {
        method: "PUT",
        headers: { "Content-Length": "4" },
        body: "test",
      }),
    );
    expect(explicitPut.status).toBe(204);

    // 4. Bodyless DELETE does not get a synthesized Content-Length
    const emptyDelete = await handleFetchRequest(
      gateway,
      new Request("https://chat.example.com/api/rooms/r1/messages/m1", {
        method: "DELETE",
      }),
    );
    expect(emptyDelete.status).toBe(204);

    expect(seenContentLengths).toEqual([
      { method: "PUT", path: "/api/rooms/r1/uploads/k1/parts/1", contentLength: "0" },
      { method: "POST", path: "/api/rooms/r1/messages", contentLength: "5" },
      { method: "PUT", path: "/api/rooms/r1/uploads/k2/parts/1", contentLength: "4" },
      { method: "DELETE", path: "/api/rooms/r1/messages/m1", contentLength: null },
    ]);
  });
});
