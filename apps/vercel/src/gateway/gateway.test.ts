import http, { type IncomingMessage } from "node:http";
import net from "node:net";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  INTERNAL_CLIENT_IP_HEADER,
  buildForwardHeaders,
  normalizeIpAddress,
  reconstructRequestUrl,
} from "./client-ip.ts";
import { EmberHttpGateway, isAllowedBlobUrl } from "./http-gateway.ts";
import {
  EmberWsGateway,
  LOCAL_PING_PAYLOAD,
  LOCAL_PONG_PAYLOAD,
  MAX_WORKSPACE_FRAME_BYTES,
  classifyWsPath,
} from "./ws-gateway.ts";
import { InMemoryRelay, type EmberRelay } from "../relay/redis-relay.ts";
import { RELAY_CHUNK_BYTES, type RelayInEnvelope } from "../relay/protocol.ts";

interface RunningServer {
  readonly server: http.Server;
  readonly port: number;
  close(): Promise<void>;
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<RunningServer> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    server,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe("gateway/client-ip", () => {
  it("strips spoofed client-IP headers and extracts trusted x-vercel-forwarded-for", () => {
    const req = {
      url: "/api/bootstrap",
      headers: {
        host: "chat.example.com",
        "x-forwarded-proto": "https",
        "x-vercel-forwarded-for": "::ffff:203.0.113.42, 198.51.100.1",
        "x-ember-client-ip": "1.2.3.4",
        "cf-connecting-ip": "5.6.7.8",
        "x-vercel-oidc-token": "secret-oidc-jwt",
        connection: "keep-alive, x-hop-secret",
        "x-hop-secret": "should-drop",
        cookie: "__Host-session_token=abc",
      },
      rawHeaders: [
        "Host",
        "chat.example.com",
        "X-Forwarded-Proto",
        "https",
        "X-Vercel-Forwarded-For",
        "::ffff:203.0.113.42, 198.51.100.1",
        "X-Ember-Client-IP",
        "1.2.3.4",
        "CF-Connecting-IP",
        "5.6.7.8",
        "X-Vercel-OIDC-Token",
        "secret-oidc-jwt",
        "Connection",
        "keep-alive, x-hop-secret",
        "X-Hop-Secret",
        "should-drop",
        "Cookie",
        "__Host-session_token=abc",
      ],
    } as unknown as IncomingMessage;

    const url = reconstructRequestUrl(req);
    expect(url?.href).toBe("https://chat.example.com/api/bootstrap");

    const headers = buildForwardHeaders(req);
    const map = new Map(headers.map(([k, v]) => [k.toLowerCase(), v]));
    expect(map.get(INTERNAL_CLIENT_IP_HEADER)).toBe("203.0.113.42");
    expect(map.has("cf-connecting-ip")).toBe(false);
    expect(map.has("x-vercel-oidc-token")).toBe(false);
    expect(map.has("x-hop-secret")).toBe(false);
    expect(map.get("cookie")).toBe("__Host-session_token=abc");
    expect(headers.filter(([k]) => k.toLowerCase() === INTERNAL_CLIENT_IP_HEADER)).toHaveLength(1);
  });

  it("prevents protocol-relative host hijack while preserving double-slash paths", () => {
    const req = {
      url: "//rooms/general?x=1",
      headers: { host: "app.vercel.app", "x-forwarded-proto": "https" },
    } as unknown as IncomingMessage;
    const url = reconstructRequestUrl(req);
    expect(url?.origin).toBe("https://app.vercel.app");
    expect(url?.pathname).toBe("//rooms/general");
    expect(url?.search).toBe("?x=1");

    const badHostReq = {
      url: "/api/me",
      headers: { host: "evil.com@good.com" },
    } as unknown as IncomingMessage;
    expect(reconstructRequestUrl(badHostReq)).toBeNull();
    expect(normalizeIpAddress("not-an-ip")).toBeNull();
    expect(normalizeIpAddress("[2001:db8::1]")).toBe("2001:db8::1");
  });

  it("enforces Blob origin allowlist before attaching bearer token", () => {
    const allowed = ["https://*.blob.vercel-storage.com", "https://vercel.com"];
    expect(isAllowedBlobUrl("https://abc.private.blob.vercel-storage.com/files/1", allowed)).toBe(true);
    expect(isAllowedBlobUrl("https://vercel.com/api/blob/files/1", allowed)).toBe(true);
    expect(isAllowedBlobUrl("https://evil.example.com/files/1", allowed)).toBe(false);
    expect(isAllowedBlobUrl("http://abc.private.blob.vercel-storage.com/files/1", allowed)).toBe(false);
    expect(isAllowedBlobUrl("https://user:pass@vercel.com/files/1", allowed)).toBe(false);
  });

  it("captures per-request x-vercel-oidc-token for private blob downloads without forwarding it to Redis", async () => {
    const relay = new InMemoryRelay();
    const daemonAbort = new AbortController();
    const forwardedHeaders: Array<readonly [string, string]> = [];
    const seenAuthHeaders: string[] = [];

    const gateway = new EmberHttpGateway({
      relay,
      allowedBlobOrigins: ["https://*.blob.vercel-storage.com"],
      fetchBlob: (async (_url, init) => {
        const hdrs = new Headers(init?.headers);
        seenAuthHeaders.push(hdrs.get("authorization") ?? "");
        return new Response("private-bytes", {
          status: 200,
          headers: { "content-type": "text/plain", "content-length": "13" },
        });
      }) as typeof fetch,
      defaultProto: "http",
      trustSocketRemoteAddress: true,
    });

    await new Promise<void>((resolve) => {
      void relay.consumeIn(
        daemonAbort.signal,
        (msg) => {
          if (msg.type === "http.req") {
            forwardedHeaders.push(...msg.headers);
            void relay.publishOut(msg.gatewayId, {
              type: "http.res.blob",
              reqId: msg.reqId,
              leaseGen: 1,
              status: 200,
              statusText: "OK",
              headers: [["content-type", "text/plain"]],
              blobUrl: "https://store_abc.private.blob.vercel-storage.com/files/doc.txt",
              contentLength: 13,
            });
          }
        },
        { onReady: resolve },
      );
    });
    await gateway.start();

    const srv = await startServer((req, res) => {
      void gateway.handleRequest(req, res);
    });

    try {
      const res1 = await fetch(`http://127.0.0.1:${srv.port}/api/files/doc.txt`, {
        headers: { "x-vercel-oidc-token": "req-oidc-token-1" },
      });
      expect(res1.status).toBe(200);
      expect(await res1.text()).toBe("private-bytes");

      const res2 = await fetch(`http://127.0.0.1:${srv.port}/api/files/doc.txt`, {
        headers: { "x-vercel-oidc-token": "req-oidc-token-2" },
      });
      expect(res2.status).toBe(200);
      expect(await res2.text()).toBe("private-bytes");

      expect(seenAuthHeaders).toEqual(["Bearer req-oidc-token-1", "Bearer req-oidc-token-2"]);
      expect(forwardedHeaders.some(([k]) => k.toLowerCase() === "x-vercel-oidc-token")).toBe(false);
    } finally {
      daemonAbort.abort();
      await gateway.close();
      await srv.close();
      await relay.close();
    }
  });
});

describe("gateway/EmberHttpGateway", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("proxies inline + chunked HTTP requests, preserves Set-Cookie, and enforces 413 cap", async () => {
    const relay = new InMemoryRelay();
    const abort = new AbortController();
    const assembledBodies = new Map<string, Buffer[]>();

    const daemonReady = new Promise<void>((resolve) => {
      void relay.consumeIn(
        abort.signal,
        async (msg) => {
          if (msg.type === "http.req") {
            const received = msg.bodyB64 ? Buffer.from(msg.bodyB64, "base64") : Buffer.alloc(0);
            await relay.publishOut(msg.gatewayId, {
              type: "http.res",
              reqId: msg.reqId,
              leaseGen: 3,
              status: 201,
              headers: [
                ["Content-Type", "application/json"],
                ["Set-Cookie", "a=1; Path=/"],
                ["Set-Cookie", "b=2; Path=/"],
              ],
              bodyB64: Buffer.from(JSON.stringify({ len: received.byteLength, url: msg.url })).toString("base64"),
            });
          } else if (msg.type === "http.req.start") {
            assembledBodies.set(msg.reqId, []);
          } else if (msg.type === "http.req.chunk") {
            assembledBodies.get(msg.reqId)?.push(Buffer.from(msg.dataB64, "base64"));
          } else if (msg.type === "http.req.end") {
            const parts = assembledBodies.get(msg.reqId) ?? [];
            assembledBodies.delete(msg.reqId);
            const full = Buffer.concat(parts);
            await relay.publishOut(msg.gatewayId, {
              type: "http.res",
              reqId: msg.reqId,
              leaseGen: 3,
              status: 200,
              headers: [["Content-Type", "application/json"]],
              bodyB64: Buffer.from(JSON.stringify({ chunkedBytes: full.byteLength })).toString("base64"),
            });
          }
        },
        { onReady: resolve },
      );
    });
    await daemonReady;

    const gw = new EmberHttpGateway({
      relay,
      maxBodyBytes: RELAY_CHUNK_BYTES * 2 + 1024,
      defaultProto: "http",
    });
    const srv = await startServer((req, res) => void gw.handleRequest(req, res));
    cleanups.push(async () => {
      abort.abort();
      await gw.close();
      await srv.close();
      await relay.close();
    });

    // 1. Small inline POST preserving multiple Set-Cookie headers.
    const smallRes = await fetch(`http://127.0.0.1:${srv.port}/api/test`, {
      method: "POST",
      body: "hello",
    });
    expect(smallRes.status).toBe(201);
    expect(smallRes.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    expect(await smallRes.json()).toEqual({
      len: 5,
      url: `http://127.0.0.1:${srv.port}/api/test`,
    });

    // 2. Chunked POST (> 192 KiB) streams through http.req.start/chunk/end.
    const largePayload = Buffer.alloc(RELAY_CHUNK_BYTES + 2048, 0x61);
    const largeRes = await fetch(`http://127.0.0.1:${srv.port}/api/upload`, {
      method: "POST",
      body: largePayload,
    });
    expect(largeRes.status).toBe(200);
    expect(await largeRes.json()).toEqual({ chunkedBytes: largePayload.byteLength });
    expect(relay.publishedIn.some((m) => m.type === "http.req.start")).toBe(true);

    // 3. Oversized body (> maxBodyBytes) returns 413.
    const tooBig = Buffer.alloc(RELAY_CHUNK_BYTES * 2 + 4096, 0x62);
    const tooBigRes = await fetch(`http://127.0.0.1:${srv.port}/api/too-big`, {
      method: "POST",
      body: tooBig,
    });
    expect(tooBigRes.status).toBe(413);
  });

  it("streams http.res.blob directly from Private Blob with Range 206 and Bearer token", async () => {
    const fileBytes = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
    let sawAuth = "";
    let sawRange = "";

    const blobSrv = await startServer((req, res) => {
      sawAuth = String(req.headers.authorization ?? "");
      sawRange = String(req.headers.range ?? "");
      const match = /^bytes=(\d+)-(\d+)$/.exec(sawRange);
      if (match) {
        const start = Number(match[1]);
        const end = Number(match[2]);
        const slice = fileBytes.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${fileBytes.byteLength}`,
          "Content-Length": String(slice.byteLength),
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, { "Content-Length": String(fileBytes.byteLength) });
      res.end(fileBytes);
    });

    const relay = new InMemoryRelay();
    const abort = new AbortController();
    const blobOrigin = `http://127.0.0.1:${blobSrv.port}`;

    await new Promise<void>((resolve) => {
      void relay.consumeIn(
        abort.signal,
        async (msg) => {
          if (msg.type !== "http.req") return;
          if (msg.url.endsWith("/evil")) {
            await relay.publishOut(msg.gatewayId, {
              type: "http.res.blob",
              reqId: msg.reqId,
              leaseGen: 1,
              status: 200,
              headers: [["Content-Type", "application/octet-stream"]],
              blobUrl: "https://attacker.example.com/secret",
              contentLength: 10,
            });
            return;
          }
          await relay.publishOut(msg.gatewayId, {
            type: "http.res.blob",
            reqId: msg.reqId,
            leaseGen: 1,
            status: 206,
            headers: [
              ["Content-Type", "video/mp4"],
              ["Content-Range", `bytes 10-19/${fileBytes.byteLength}`],
              ["Content-Length", "10"],
            ],
            blobUrl: `${blobOrigin}/files/video.mp4`,
            rangeHeader: "bytes=10-19",
            contentLength: 10,
          });
        },
        { onReady: resolve },
      );
    });

    const gw = new EmberHttpGateway({
      relay,
      blobToken: "vercel_blob_rw_secret_token",
      allowedBlobOrigins: [blobOrigin],
      defaultProto: "http",
    });
    const srv = await startServer((req, res) => void gw.handleRequest(req, res));
    cleanups.push(async () => {
      abort.abort();
      await gw.close();
      await srv.close();
      await blobSrv.close();
      await relay.close();
    });

    const rangeRes = await fetch(`http://127.0.0.1:${srv.port}/files/abc/sig/video.mp4`, {
      headers: { Range: "bytes=10-19" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-type")).toBe("video/mp4");
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 10-19/${fileBytes.byteLength}`);
    expect(await rangeRes.text()).toBe("abcdefghij");
    expect(sawAuth).toBe("Bearer vercel_blob_rw_secret_token");
    expect(sawRange).toBe("bytes=10-19");

    // Disallowed blob origin is rejected without leaking Bearer token.
    const evilRes = await fetch(`http://127.0.0.1:${srv.port}/evil`);
    expect(evilRes.status).toBe(502);
  });

  it("streams SSE chunks, forwards client aborts, fences stale leaseGen, and retries GET on host.started", async () => {
    const relay = new InMemoryRelay();
    const abort = new AbortController();
    const seenReqs: RelayInEnvelope[] = [];
    let getAttempt = 0;

    await new Promise<void>((resolve) => {
      void relay.consumeIn(
        abort.signal,
        async (msg) => {
          seenReqs.push(msg);
          if (msg.type === "http.req" && msg.url.endsWith("/sse")) {
            await relay.publishOut(msg.gatewayId, {
              type: "http.res.start",
              reqId: msg.reqId,
              leaseGen: 2,
              status: 200,
              headers: [["Content-Type", "text/event-stream"]],
            });
            await relay.publishOut(msg.gatewayId, {
              type: "http.res.chunk",
              reqId: msg.reqId,
              leaseGen: 2,
              seq: 0,
              dataB64: Buffer.from("data: hello\n\n").toString("base64"),
            });
            await relay.publishOut(msg.gatewayId, {
              type: "http.res.end",
              reqId: msg.reqId,
              leaseGen: 2,
              seq: 1,
            });
          } else if (msg.type === "http.req" && msg.url.endsWith("/failover")) {
            getAttempt += 1;
            if (getAttempt === 1) {
              // Simulate old daemon losing lease and sending a stale reply after host.started.
              const oldReqId = msg.reqId;
              const gwId = msg.gatewayId;
              await relay.publishControl({
                type: "host.started",
                holder: "daemon-new",
                leaseGen: 5,
                deploymentId: "dpl-new",
                startedAt: Date.now(),
              });
              await relay.publishOut(gwId, {
                type: "http.res",
                reqId: oldReqId,
                leaseGen: 2,
                status: 500,
                headers: [],
                bodyB64: Buffer.from("stale").toString("base64"),
              });
            } else {
              await relay.publishOut(msg.gatewayId, {
                type: "http.res",
                reqId: msg.reqId,
                leaseGen: 5,
                status: 200,
                headers: [["Content-Type", "text/plain"]],
                bodyB64: Buffer.from("recovered").toString("base64"),
              });
            }
          }
        },
        { onReady: resolve },
      );
    });

    const gw = new EmberHttpGateway({
      relay,
      requestTimeoutMs: 250,
      defaultProto: "http",
    });
    const srv = await startServer((req, res) => void gw.handleRequest(req, res));
    cleanups.push(async () => {
      abort.abort();
      await gw.close();
      await srv.close();
      await relay.close();
    });

    const sseRes = await fetch(`http://127.0.0.1:${srv.port}/sse`);
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toBe("text/event-stream");
    expect(await sseRes.text()).toBe("data: hello\n\n");

    const failoverRes = await fetch(`http://127.0.0.1:${srv.port}/failover`);
    expect(failoverRes.status).toBe(200);
    expect(await failoverRes.text()).toBe("recovered");
    expect(getAttempt).toBe(2);

    // Timeout returns 503 with Retry-After: 2 and sends http.req.abort.
    const timeoutRes = await fetch(`http://127.0.0.1:${srv.port}/hang`);
    expect(timeoutRes.status).toBe(503);
    expect(timeoutRes.headers.get("retry-after")).toBe("2");
    await new Promise((r) => setTimeout(r, 20));
    expect(seenReqs.some((m) => m.type === "http.req.abort")).toBe(true);
  });
});

describe("gateway/EmberWsGateway", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("classifies allowed Ember WebSocket routes and frame limits", () => {
    expect(classifyWsPath("/api/socket")).toEqual({
      kind: "workspace",
      maxFrameBytes: MAX_WORKSPACE_FRAME_BYTES,
    });
    expect(classifyWsPath("/api/rooms/general/socket")).toEqual({
      kind: "room",
      maxFrameBytes: 1 << 20,
    });
    expect(classifyWsPath("/api/rooms/general/huddle")).toEqual({
      kind: "huddle",
      maxFrameBytes: 1 << 20,
    });
    expect(classifyWsPath("/api/other")).toBeNull();
  });

  it("handles ws.rejected, closedAtOnce(4004), local ping/pong, 1009 guard, 1012 cutoff, and failover rotation", async () => {
    const relay = new InMemoryRelay();
    const abort = new AbortController();
    const daemonFrames: Array<{ socketId: string; data: string }> = [];
    const daemonCloses: Array<{ socketId: string; code: number; reason: string }> = [];

    await new Promise<void>((resolve) => {
      void relay.consumeIn(
        abort.signal,
        async (msg) => {
          if (msg.type === "ws.open") {
            const url = new URL(msg.url);
            if (url.searchParams.get("mode") === "reject") {
              await relay.publishOut(msg.gatewayId, {
                type: "ws.rejected",
                socketId: msg.socketId,
                leaseGen: 1,
                status: 401,
                headers: [["Content-Type", "application/json"]],
                bodyB64: Buffer.from('{"error":"Not signed in"}').toString("base64"),
              });
              return;
            }
            if (url.searchParams.get("mode") === "closedAtOnce") {
              await relay.publishOut(msg.gatewayId, {
                type: "ws.opened",
                socketId: msg.socketId,
                leaseGen: 1,
              });
              await relay.publishOut(msg.gatewayId, {
                type: "ws.close",
                socketId: msg.socketId,
                leaseGen: 1,
                code: 4004,
                reason: "NotFound",
                wasClean: true,
              });
              return;
            }
            await relay.publishOut(msg.gatewayId, {
              type: "ws.opened",
              socketId: msg.socketId,
              leaseGen: 1,
            });
            await relay.publishOut(msg.gatewayId, {
              type: "ws.frame",
              socketId: msg.socketId,
              leaseGen: 1,
              encoding: "utf8",
              data: '{"type":"welcome"}',
            });
          } else if (msg.type === "ws.frame") {
            daemonFrames.push({ socketId: msg.socketId, data: msg.data });
            await relay.publishOut(msg.gatewayId, {
              type: "ws.frame",
              socketId: msg.socketId,
              leaseGen: 1,
              encoding: msg.encoding,
              data: `echo:${msg.data}`,
            });
          } else if (msg.type === "ws.close") {
            daemonCloses.push({ socketId: msg.socketId, code: msg.code, reason: msg.reason });
          }
        },
        { onReady: resolve },
      );
    });

    const gw = new EmberWsGateway({
      relay,
      cutoffMinMs: 220,
      cutoffMaxMs: 220,
      failoverStaggerMinMs: 20,
      failoverStaggerMaxMs: 30,
      defaultProto: "http",
      random: () => 0,
    });
    const srv = await startServer((_req, res) => {
      res.writeHead(426);
      res.end();
    });
    gw.attachToServer(srv.server);

    cleanups.push(async () => {
      abort.abort();
      await gw.close();
      await srv.close();
      await relay.close();
    });

    // 1. Rejected upgrade returns HTTP 401 without upgrading.
    const rejectedStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/socket?mode=reject`);
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("error", () => {});
    });
    expect(rejectedStatus).toBe(401);

    // 2. closedAtOnce delivers exact 4004 "NotFound" despite arriving right after ws.opened.
    const closedAtOnceResult = await new Promise<{ code: number; reason: string }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/rooms/deleted/socket?mode=closedAtOnce`);
      ws.on("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
    });
    expect(closedAtOnceResult).toEqual({ code: 4004, reason: "NotFound" });

    // 3. Local ping/pong + normal frame + proactive 1012 cutoff rotation.
    const cutoffResult = await new Promise<{
      messages: string[];
      closeCode: number;
      closeReason: string;
    }>((resolve) => {
      const messages: string[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/rooms/general/socket`);
      ws.on("message", (data) => {
        const text = data.toString("utf8");
        messages.push(text);
        if (text === '{"type":"welcome"}') {
          ws.send(LOCAL_PING_PAYLOAD);
        } else if (text === LOCAL_PONG_PAYLOAD) {
          ws.send('{"type":"typing"}');
        }
      });
      ws.on("close", (code, reason) => {
        resolve({ messages, closeCode: code, closeReason: reason.toString("utf8") });
      });
    });

    expect(cutoffResult.messages).toEqual([
      '{"type":"welcome"}',
      LOCAL_PONG_PAYLOAD,
      'echo:{"type":"typing"}',
    ]);
    expect(cutoffResult.closeCode).toBe(1012);
    expect(cutoffResult.closeReason).toBe("Service Restart");
    // Ping MUST NOT have been forwarded to Daemon!
    expect(daemonFrames.map((f) => f.data)).toEqual(['{"type":"typing"}']);
    await new Promise((r) => setTimeout(r, 20));
    expect(daemonCloses.some((c) => c.code === 1001 && c.reason === "gateway_cutoff")).toBe(true);

    // 4. Oversized workspace frame (> 1 KiB) triggers local 1009 and is never sent to Daemon.
    const frameCountBefore = daemonFrames.length;
    const tooLargeResult = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/socket`);
      ws.on("open", () => {
        ws.send("x".repeat(MAX_WORKSPACE_FRAME_BYTES + 10));
      });
      ws.on("close", (code) => resolve(code));
    });
    expect(tooLargeResult).toBe(1009);
    expect(daemonFrames.length).toBe(frameCountBefore);

    // 5. Failover `host.started` triggers staggered 1012 close for stale leaseGen sockets.
    const failoverClosed = await new Promise<{ code: number; reason: string }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/rooms/general/socket`);
      ws.on("open", () => {
        void relay.publishControl({
          type: "host.started",
          holder: "daemon-2",
          leaseGen: 2,
          deploymentId: "dpl-2",
          startedAt: Date.now(),
        });
      });
      ws.on("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
    });
    expect(failoverClosed).toEqual({ code: 1012, reason: "Service Restart" });
  });

  it("handles HTTP Redis outage timeouts, clean chunked 413, early-reply handoff ordering, superseded stream teardown, and close() cleanup", async () => {
    // 1. Cold-start Redis outage (consumeOut/subscribeControl never call onReady) returns 503 within requestTimeoutMs.
    const hungRelay: EmberRelay = {
      publishIn: () => new Promise<string>(() => {}),
      publishOut: () => new Promise<string>(() => {}),
      publishControl: () => new Promise<void>(() => {}),
      consumeIn: () => new Promise<void>(() => {}),
      consumeOut: () => new Promise<void>(() => {}),
      subscribeControl: () => new Promise<void>(() => {}),
      close: async () => {},
    };
    const hungGw = new EmberHttpGateway({
      relay: hungRelay,
      requestTimeoutMs: 60,
      defaultProto: "http",
    });
    const hungSrv = await startServer((req, res) => void hungGw.handleRequest(req, res));
    cleanups.push(async () => {
      await hungGw.close();
      await hungSrv.close();
    });

    const outageRes = await fetch(`http://127.0.0.1:${hungSrv.port}/api/health`);
    expect(outageRes.status).toBe(503);
    expect(outageRes.headers.get("retry-after")).toBe("2");
    expect(hungGw.pendingCount).toBe(0);

    // 2. Oversized chunked POST (no Content-Length) returns clean HTTP 413 without ECONNRESET.
    const relay = new InMemoryRelay();
    const abort = new AbortController();
    const seenGets: Array<{ reqId: string; url: string; gatewayId: string }> = [];
    await new Promise<void>((resolve) => {
      void relay.consumeIn(
        abort.signal,
        async (msg) => {
          if (msg.type === "http.req") {
            seenGets.push({ reqId: msg.reqId, url: msg.url, gatewayId: msg.gatewayId });
            if (msg.url.includes("/early-new-daemon")) {
              // Reply from leaseGen 2 BEFORE host.started(2) arrives!
              await relay.publishOut(msg.gatewayId, {
                type: "http.res",
                reqId: msg.reqId,
                leaseGen: 2,
                status: 200,
                headers: [["Content-Type", "text/plain"]],
                bodyB64: Buffer.from("from-gen-2").toString("base64"),
              });
            } else if (msg.url.includes("/slow-stream-gen1")) {
              await relay.publishOut(msg.gatewayId, {
                type: "http.res.start",
                reqId: msg.reqId,
                leaseGen: 1,
                status: 200,
                headers: [["Content-Type", "text/event-stream"]],
              });
              await relay.publishOut(msg.gatewayId, {
                type: "http.res.chunk",
                reqId: msg.reqId,
                leaseGen: 1,
                seq: 0,
                dataB64: Buffer.from("data: first\n\n").toString("base64"),
              });
            } else if (msg.url.includes("/retry-me")) {
              // First attempt (gen 1) is dropped; retry after host.started(2) succeeds!
              const attempts = seenGets.filter((g) => g.url.includes("/retry-me"));
              if (attempts.length >= 2) {
                await relay.publishOut(msg.gatewayId, {
                  type: "http.res",
                  reqId: msg.reqId,
                  leaseGen: 2,
                  status: 200,
                  headers: [["Content-Type", "text/plain"]],
                  bodyB64: Buffer.from("retried-ok").toString("base64"),
                });
              }
            } else if (msg.url.includes("/blob-close")) {
              await relay.publishOut(msg.gatewayId, {
                type: "http.res.blob",
                reqId: msg.reqId,
                leaseGen: 2,
                status: 200,
                headers: [["Content-Type", "application/octet-stream"]],
                blobUrl: "https://store.blob.vercel-storage.com/slow.bin",
                contentLength: 100,
              });
            }
          }
        },
        { onReady: resolve },
      );
    });

    let blobSignalAborted = false;
    let blobFetchStarted!: () => void;
    const blobFetchStartedP = new Promise<void>((r) => {
      blobFetchStarted = r;
    });
    const gw = new EmberHttpGateway({
      relay,
      maxBodyBytes: 1024,
      requestTimeoutMs: 2_000,
      defaultProto: "http",
      fetchBlob: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          blobFetchStarted();
          init?.signal?.addEventListener("abort", () => {
            blobSignalAborted = true;
            reject(new Error("aborted"));
          });
        }),
    });
    const srv = await startServer((req, res) => void gw.handleRequest(req, res));
    cleanups.push(async () => {
      abort.abort();
      await gw.close();
      await srv.close();
      await relay.close();
    });

    const chunked413Status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: srv.port,
          method: "POST",
          path: "/upload",
          headers: { "Transfer-Encoding": "chunked" },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.write(Buffer.alloc(600, 0x61));
      req.write(Buffer.alloc(600, 0x62));
      req.end();
    });
    expect(chunked413Status).toBe(413);

    // 3. Start an SSE stream on gen 1 AND a pending GET on gen 1; then a reply from gen 2 arrives
    //    BEFORE host.started(2): the gen-1 stream must be torn down AND host.started(2) must STILL
    //    fast-retry the pending GET!
    let sseEnded = false;
    const ssePromise = new Promise<string>((resolve) => {
      const req = http.get(`http://127.0.0.1:${srv.port}/slow-stream-gen1`, (res) => {
        let data = "";
        res.on("data", (chunk: Buffer) => {
          data += chunk.toString("utf8");
        });
        res.on("close", () => {
          sseEnded = true;
          resolve(data);
        });
        res.on("error", () => {
          sseEnded = true;
          resolve(data);
        });
      });
      req.on("error", () => {
        sseEnded = true;
        resolve("");
      });
    });

    const retryReqPromise = fetch(`http://127.0.0.1:${srv.port}/retry-me`);
    await new Promise((r) => setTimeout(r, 30));

    // New daemon replies to a different request with leaseGen=2 BEFORE host.started(2) arrives!
    const earlyGen2 = await fetch(`http://127.0.0.1:${srv.port}/early-new-daemon`);
    expect(earlyGen2.status).toBe(200);
    expect(await earlyGen2.text()).toBe("from-gen-2");

    // The gen-1 SSE stream is torn down promptly (not left hanging).
    const sseData = await ssePromise;
    expect(sseEnded).toBe(true);
    expect(sseData).toContain("data: first");

    // Now host.started(2) arrives — it MUST NOT be skipped even though highestLeaseGen is already 2!
    await relay.publishControl({
      type: "host.started",
      holder: "daemon-2",
      leaseGen: 2,
      deploymentId: "dpl-2",
      startedAt: Date.now(),
    });
    const retriedRes = await retryReqPromise;
    expect(retriedRes.status).toBe(200);
    expect(await retriedRes.text()).toBe("retried-ok");

    // 4. close() aborts in-flight blobAbort cleanly.
    const blobReq = fetch(`http://127.0.0.1:${srv.port}/blob-close`).catch(() => null);
    await blobFetchStartedP;
    await gw.close();
    await blobReq;
    expect(blobSignalAborted).toBe(true);
  });

  it("handles WS Redis outage timeout, pre-upgrade socket ECONNRESET, early-reply handoff ordering, stale ws.opened rejection, slow-consumer disconnect, and batched ws.heartbeat", async () => {
    // 1. Cold-start Redis outage returns 503 within openTimeoutMs.
    const hungRelay: EmberRelay = {
      publishIn: () => new Promise<string>(() => {}),
      publishOut: () => new Promise<string>(() => {}),
      publishControl: () => new Promise<void>(() => {}),
      consumeIn: () => new Promise<void>(() => {}),
      consumeOut: () => new Promise<void>(() => {}),
      subscribeControl: () => new Promise<void>(() => {}),
      close: async () => {},
    };
    const hungWsGw = new EmberWsGateway({
      relay: hungRelay,
      openTimeoutMs: 60,
      defaultProto: "http",
    });
    const hungSrv = await startServer((_req, res) => {
      res.writeHead(426);
      res.end();
    });
    hungWsGw.attachToServer(hungSrv.server);
    cleanups.push(async () => {
      await hungWsGw.close();
      await hungSrv.close();
    });

    const wsOutageStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hungSrv.port}/api/socket`);
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("error", () => {});
    });
    expect(wsOutageStatus).toBe(503);

    // 2. Raw TCP socket RST mid-upgrade does not throw an uncaught error.
    await new Promise<void>((resolve) => {
      const raw = net.connect(hungSrv.port, "127.0.0.1", () => {
        raw.write(
          "GET /api/socket HTTP/1.1\r\n" +
            "Host: 127.0.0.1\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
            "Sec-WebSocket-Version: 13\r\n\r\n",
        );
        setTimeout(() => {
          raw.resetAndDestroy();
          resolve();
        }, 15);
      });
      raw.on("error", () => resolve());
    });
    await new Promise((r) => setTimeout(r, 30));

    // 3. Full WS hardening checks on live InMemoryRelay.
    const relay = new InMemoryRelay();
    const abort = new AbortController();
    const heartbeats: string[][] = [];
    const daemonCloses: Array<{ socketId: string; code: number; reason: string }> = [];
    const openedSocketIds: string[] = [];

    await new Promise<void>((resolve) => {
      void relay.consumeIn(
        abort.signal,
        async (msg) => {
          if (msg.type === "ws.open") {
            openedSocketIds.push(msg.socketId);
            if (msg.url.includes("mode=gen2-early")) {
              await relay.publishOut(msg.gatewayId, {
                type: "ws.opened",
                socketId: msg.socketId,
                leaseGen: 2,
              });
            } else if (msg.url.includes("mode=stale-open")) {
              // Wait briefly until lease advances to 2, then send stale ws.opened with leaseGen=1.
              setTimeout(() => {
                void relay.publishOut(msg.gatewayId, {
                  type: "ws.opened",
                  socketId: msg.socketId,
                  leaseGen: 1,
                });
              }, 30);
            } else if (msg.url.includes("mode=large-welcome")) {
              await relay.publishOut(msg.gatewayId, {
                type: "ws.opened",
                socketId: msg.socketId,
                leaseGen: 2,
              });
              // Single large opening-history frame (> maxBufferedBytes 2048) on empty buffer MUST deliver.
              await relay.publishOut(msg.gatewayId, {
                type: "ws.frame",
                socketId: msg.socketId,
                leaseGen: 2,
                encoding: "utf8",
                data: "w".repeat(3_500),
              });
            } else if (msg.url.includes("mode=slow")) {
              // Multiple queued frames while opening exceed maxBufferedBytes (2048) and trigger slow_consumer.
              void relay.publishOut(msg.gatewayId, {
                type: "ws.frame",
                socketId: msg.socketId,
                leaseGen: 2,
                encoding: "utf8",
                data: "z".repeat(1_500),
              });
              void relay.publishOut(msg.gatewayId, {
                type: "ws.frame",
                socketId: msg.socketId,
                leaseGen: 2,
                encoding: "utf8",
                data: "z".repeat(1_500),
              });
            } else {
              await relay.publishOut(msg.gatewayId, {
                type: "ws.opened",
                socketId: msg.socketId,
                leaseGen: 1,
              });
            }
          } else if (msg.type === "ws.heartbeat") {
            heartbeats.push([...msg.socketIds]);
          } else if (msg.type === "ws.close") {
            daemonCloses.push({ socketId: msg.socketId, code: msg.code, reason: msg.reason });
          }
        },
        { onReady: resolve },
      );
    });

    const gw = new EmberWsGateway({
      relay,
      cutoffMinMs: 60_000,
      cutoffMaxMs: 60_000,
      failoverStaggerMinMs: 10,
      failoverStaggerMaxMs: 20,
      maxBufferedBytes: 2_048,
      heartbeatFlushMs: 50,
      openTimeoutMs: 150,
      defaultProto: "http",
      random: () => 0,
    });
    const srv = await startServer((_req, res) => {
      res.writeHead(426);
      res.end();
    });
    gw.attachToServer(srv.server);
    cleanups.push(async () => {
      abort.abort();
      await gw.close();
      await srv.close();
      await relay.close();
    });

    // 3a. Open gen-1 socket, send local ping -> immediate pong + batched ws.heartbeat flushed!
    const gen1Ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/rooms/r1/socket`);
    const gen1Closed = new Promise<{ code: number; reason: string }>((resolve) => {
      gen1Ws.on("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
    });
    const pongReceived = new Promise<string>((resolve) => {
      gen1Ws.on("message", (d) => resolve(d.toString("utf8")));
    });
    await new Promise<void>((resolve) => gen1Ws.once("open", resolve));
    gen1Ws.send(LOCAL_PING_PAYLOAD);
    expect(await pongReceived).toBe(LOCAL_PONG_PAYLOAD);
    await new Promise((r) => setTimeout(r, 90));
    expect(heartbeats.flat()).toContain(openedSocketIds[0]);

    // 3b. A new socket opens on leaseGen=2 BEFORE host.started(2) arrives; then host.started(2)
    //     arrives and MUST STILL rotate the existing leaseGen=1 socket with 1012!
    const gen2Ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/rooms/r1/socket?mode=gen2-early`);
    await new Promise<void>((resolve) => gen2Ws.once("open", resolve));
    expect(gw.highestLeaseGen).toBe(2);

    await relay.publishControl({
      type: "host.started",
      holder: "daemon-2",
      leaseGen: 2,
      deploymentId: "dpl-2",
      startedAt: Date.now(),
    });
    expect(await gen1Closed).toEqual({ code: 1012, reason: "Service Restart" });
    expect(gen2Ws.readyState).toBe(WebSocket.OPEN);
    gen2Ws.close();

    // 3c. Stale ws.opened(leaseGen=1) arriving when highestLeaseGen is already 2 is rejected (503).
    const staleStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/socket?mode=stale-open`);
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("error", () => {});
    });
    expect(staleStatus).toBe(503);

    // 3d. A single large opening-history frame (> maxBufferedBytes 2048) on an empty queue MUST deliver.
    const largeWelcomeWs = new WebSocket(
      `ws://127.0.0.1:${srv.port}/api/rooms/r1/socket?mode=large-welcome`,
    );
    const largeWelcomePayload = await new Promise<string>((resolve, reject) => {
      largeWelcomeWs.on("message", (d) => resolve(d.toString("utf8")));
      largeWelcomeWs.on("close", () => reject(new Error("Large welcome socket closed prematurely")));
      largeWelcomeWs.on("error", reject);
    });
    expect(largeWelcomePayload.length).toBe(3_500);
    largeWelcomeWs.close();

    // 3e. Queued backlog exceeding maxBufferedBytes disconnects the slow consumer and reports slow_consumer to Daemon.
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/rooms/r1/socket?mode=slow`);
      ws.on("close", () => resolve());
      ws.on("error", () => resolve());
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(daemonCloses.some((c) => c.reason === "slow_consumer")).toBe(true);
  });

  it("bounds slow HTTP readers, rejects seq gaps, aborts immediately outside writeChain, returns immediate 413 on open oversized uploads, and unblocks paused uploads on early replies", async () => {
    const relay = new InMemoryRelay();
    const abort = new AbortController();
    const daemonAborts: Array<{ reqId: string; reason: string }> = [];

    await new Promise<void>((resolve) => {
      void relay.consumeIn(
        abort.signal,
        async (msg) => {
          if (msg.type === "http.req.abort") {
            daemonAborts.push({ reqId: msg.reqId, reason: msg.reason ?? "" });
            return;
          }
          if (msg.type === "http.req.start" && msg.url.includes("/early-401")) {
            // Reply immediately before upload finishes!
            await relay.publishOut(msg.gatewayId, {
              type: "http.res",
              reqId: msg.reqId,
              leaseGen: 1,
              status: 401,
              headers: [["Content-Type", "text/plain"]],
              bodyB64: Buffer.from("Unauthorized").toString("base64"),
            });
            return;
          }
          if (msg.type !== "http.req") return;

          if (msg.url.includes("/slow-reader")) {
            await relay.publishOut(msg.gatewayId, {
              type: "http.res.start",
              reqId: msg.reqId,
              leaseGen: 1,
              status: 200,
              headers: [["Content-Type", "application/octet-stream"]],
            });
            // Flood chunks past maxQueuedResponseBytes (2048) before writeChain drains.
            for (let seq = 0; seq < 6; seq += 1) {
              await relay.publishOut(msg.gatewayId, {
                type: "http.res.chunk",
                reqId: msg.reqId,
                leaseGen: 1,
                seq,
                dataB64: Buffer.alloc(1024, 65).toString("base64"),
              });
            }
          } else if (msg.url.includes("/seq-gap")) {
            await relay.publishOut(msg.gatewayId, {
              type: "http.res.start",
              reqId: msg.reqId,
              leaseGen: 1,
              status: 200,
              headers: [["Content-Type", "text/plain"]],
            });
            await relay.publishOut(msg.gatewayId, {
              type: "http.res.chunk",
              reqId: msg.reqId,
              leaseGen: 1,
              seq: 0,
              dataB64: Buffer.from("first").toString("base64"),
            });
            // Skip seq 1 -> gateway must abort instead of returning truncated data!
            await relay.publishOut(msg.gatewayId, {
              type: "http.res.chunk",
              reqId: msg.reqId,
              leaseGen: 1,
              seq: 2,
              dataB64: Buffer.from("third").toString("base64"),
            });
          } else if (msg.url.includes("/immediate-abort")) {
            await relay.publishOut(msg.gatewayId, {
              type: "http.res.start",
              reqId: msg.reqId,
              leaseGen: 1,
              status: 200,
              headers: [["Content-Type", "text/event-stream"]],
            });
            await relay.publishOut(msg.gatewayId, {
              type: "http.res.abort",
              reqId: msg.reqId,
              leaseGen: 1,
              reason: "daemon_shutdown",
            });
          }
        },
        { onReady: resolve },
      );
    });

    const gw = new EmberHttpGateway({
      relay,
      maxBodyBytes: 256 * 1024,
      maxQueuedResponseBytes: 2_048,
      requestTimeoutMs: 2_000,
      defaultProto: "http",
    });

    let lastHandlerPromise: Promise<void> | null = null;
    const srv = await startServer((req, res) => {
      const p = gw.handleRequest(req, res);
      lastHandlerPromise = p;
      void p;
    });
    cleanups.push(async () => {
      abort.abort();
      await gw.close();
      await srv.close();
      await relay.close();
    });

    // 1. Slow-reader byte cap aborts overloaded stream and notifies Daemon with slow_reader.
    await expect(
      fetch(`http://127.0.0.1:${srv.port}/slow-reader`).then((r) => r.text()),
    ).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 30));
    expect(daemonAborts.some((a) => a.reason === "slow_reader")).toBe(true);
    expect(gw.pendingCount).toBe(0);

    // 2. Sequence gap on chunked response destroys stream instead of delivering truncated body.
    await expect(
      fetch(`http://127.0.0.1:${srv.port}/seq-gap`).then((r) => r.text()),
    ).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 30));
    expect(daemonAborts.some((a) => a.reason === "sequence_gap")).toBe(true);
    expect(gw.pendingCount).toBe(0);

    // 3. http.res.abort destroys an already-started SSE stream and settles immediately without hanging.
    const abortRes = await fetch(`http://127.0.0.1:${srv.port}/immediate-abort`);
    expect(abortRes.status).toBe(200);
    await expect(abortRes.text()).rejects.toThrow();
    expect(gw.pendingCount).toBe(0);

    // 4. Open oversized chunked upload gets immediate 413 WITHOUT waiting for req end or timeout.
    const openOversizedStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: srv.port,
          path: "/open-oversized",
          method: "POST",
          headers: { "Transfer-Encoding": "chunked" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
          req.destroy();
        },
      );
      req.on("error", () => {});
      // Write 300 KiB (> 256 KiB cap) and intentionally do NOT call req.end().
      req.write(Buffer.alloc(300 * 1024, 120));
      setTimeout(() => reject(new Error("Timed out waiting for immediate 413")), 800);
    });
    expect(openOversizedStatus).toBe(413);

    // 5. Early Daemon reply (401) during chunked upload unblocks handleRequest() immediately.
    const earlyResult = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: srv.port,
          path: "/early-401",
          method: "POST",
          headers: { "Transfer-Encoding": "chunked" },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
            req.end();
          });
        },
      );
      req.on("error", () => {});
      // Send > 192 KiB so gateway enters chunked http.req.start mode, without calling req.end() yet!
      req.write(Buffer.alloc(200 * 1024, 97));
      setTimeout(() => reject(new Error("Timed out waiting for early 401")), 1_000);
    });
    expect(earlyResult).toEqual({ status: 401, body: "Unauthorized" });
    // handleRequest() MUST resolve cleanly right away (not hang waiting on paused req).
    await expect(
      Promise.race([
        lastHandlerPromise!,
        new Promise((_, reject) => setTimeout(() => reject(new Error("handleRequest hung")), 500)),
      ]),
    ).resolves.toBeUndefined();
    expect(gw.pendingCount).toBe(0);
  });

  it("bounds client-to-Redis WS publishChain bytes and disconnects flooding senders", async () => {
    const relay = new InMemoryRelay();
    const abort = new AbortController();
    const daemonCloses: Array<{ code: number; reason: string }> = [];

    let blockFrames = false;
    let releaseBlocked!: () => void;
    const blockedGate = new Promise<void>((r) => {
      releaseBlocked = r;
    });
    const origPublishIn = relay.publishIn.bind(relay);
    relay.publishIn = async (msg) => {
      if (msg.type === "ws.frame" && blockFrames) {
        await blockedGate;
      }
      return await origPublishIn(msg);
    };

    await new Promise<void>((resolve) => {
      void relay.consumeIn(
        abort.signal,
        async (msg) => {
          if (msg.type === "ws.open") {
            await relay.publishOut(msg.gatewayId, {
              type: "ws.opened",
              socketId: msg.socketId,
              leaseGen: 1,
            });
          } else if (msg.type === "ws.close") {
            daemonCloses.push({ code: msg.code, reason: msg.reason });
          }
        },
        { onReady: resolve },
      );
    });

    const gw = new EmberWsGateway({
      relay,
      maxInboundBufferedBytes: 2_048,
      cutoffMinMs: 60_000,
      cutoffMaxMs: 60_000,
      defaultProto: "http",
    });
    const srv = await startServer((_req, res) => {
      res.writeHead(426);
      res.end();
    });
    gw.attachToServer(srv.server);
    cleanups.push(async () => {
      releaseBlocked();
      abort.abort();
      await gw.close();
      await srv.close();
      await relay.close();
    });

    // 1. Orderly client close while publishIn is delayed MUST still deliver accepted frames ahead of ws.close.
    const seenOrder: string[] = [];
    const origPublishIn2 = relay.publishIn.bind(relay);
    let delayOrderly = false;
    let releaseOrderly!: () => void;
    const orderlyGate = new Promise<void>((r) => {
      releaseOrderly = r;
    });
    relay.publishIn = async (msg) => {
      if (msg.type === "ws.frame" && msg.data === "final-action" && delayOrderly) {
        await orderlyGate;
      }
      if (msg.type === "ws.frame" && msg.data === "final-action") {
        seenOrder.push("frame");
      } else if (msg.type === "ws.close" && msg.reason === "bye") {
        seenOrder.push("close");
      }
      return await origPublishIn2(msg);
    };

    const orderlyWs = new WebSocket(`ws://127.0.0.1:${srv.port}/api/rooms/r1/socket`);
    const orderlyClosedP = new Promise<void>((resolve) => {
      orderlyWs.on("close", () => resolve());
    });
    await new Promise<void>((resolve) => orderlyWs.once("open", resolve));
    delayOrderly = true;
    orderlyWs.send("final-action");
    orderlyWs.close(1000, "bye");
    await orderlyClosedP;
    releaseOrderly();
    await new Promise((r) => setTimeout(r, 30));
    expect(seenOrder).toEqual(["frame", "close"]);

    // 2. Flooding tiny 1-byte frames while publishIn stalls hits the 1 KiB per-frame floor and disconnects.
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/rooms/r1/socket`);
    const closedP = new Promise<void>((resolve) => {
      ws.on("close", () => resolve());
      ws.on("error", () => resolve());
    });
    await new Promise<void>((resolve) => ws.once("open", resolve));

    blockFrames = true;
    // 4 x 1-byte frames -> 4 x 1024B accounted (> 2048 inbound cap).
    for (let i = 0; i < 4; i += 1) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send("x");
      }
    }
    await closedP;
    releaseBlocked();
    await new Promise((r) => setTimeout(r, 30));
    expect(daemonCloses.some((c) => c.reason === "inbound_buffer_overflow")).toBe(true);
    expect(gw.activeSockets).toBe(0);
  });

  it("defers buffered closedAtOnce(4004) after 101 flush, drops interim frames, and tears down cleanly", async () => {
    const relay = new InMemoryRelay();
    const abort = new AbortController();
    const receivedFrames: string[] = [];
    const daemonCloses: Array<{ code: number; reason: string }> = [];

    await new Promise<void>((resolve) => {
      void relay.consumeIn(
        abort.signal,
        async (msg) => {
          if (msg.type === "ws.open") {
            // Simulate cold-start / same-batch delivery where ws.opened and ws.close(4004)
            // arrive back-to-back before wss.handleUpgrade finishes.
            await relay.publishOut(msg.gatewayId, {
              type: "ws.opened",
              socketId: msg.socketId,
              leaseGen: 1,
            });
            await relay.publishOut(msg.gatewayId, {
              type: "ws.close",
              socketId: msg.socketId,
              leaseGen: 1,
              code: 4004,
              reason: "NotFound",
              wasClean: true,
            });
          } else if (msg.type === "ws.frame") {
            receivedFrames.push(msg.data);
          } else if (msg.type === "ws.close") {
            daemonCloses.push({ code: msg.code, reason: msg.reason });
          }
        },
        { onReady: resolve },
      );
    });

    const gw = new EmberWsGateway({
      relay,
      bufferedCloseDelayMs: 60,
      cutoffMinMs: 60_000,
      cutoffMaxMs: 60_000,
      defaultProto: "http",
    });
    const srv = await startServer((_req, res) => {
      res.writeHead(426);
      res.end();
    });
    gw.attachToServer(srv.server);
    cleanups.push(async () => {
      abort.abort();
      await gw.close();
      await srv.close();
      await relay.close();
    });

    const openedAtRef = { value: 0 };
    const closeInfo = await new Promise<{ code: number; reason: string; elapsedMs: number }>(
      (resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/rooms/missing/socket`);
        ws.on("open", () => {
          openedAtRef.value = performance.now();
          // Client sends a frame during the deferred-close window; gateway must drop it.
          ws.send(JSON.stringify({ type: "hello" }));
        });
        ws.on("close", (code, reasonBuf) => {
          resolve({
            code,
            reason: reasonBuf.toString("utf8"),
            elapsedMs: openedAtRef.value > 0 ? performance.now() - openedAtRef.value : 0,
          });
        });
        ws.on("error", reject);
      },
    );

    expect(closeInfo.code).toBe(4004);
    expect(closeInfo.reason).toBe("NotFound");
    // Close frame must be separated from HTTP 101 by the configured flush window.
    expect(closeInfo.elapsedMs).toBeGreaterThanOrEqual(40);
    await new Promise((r) => setTimeout(r, 30));
    expect(receivedFrames).toEqual([]);
    expect(daemonCloses).toEqual([]);
    expect(gw.activeSockets).toBe(0);

    // Gateway shutdown while a deferred close timer is still pending must resolve immediately.
    const pendingWs = new WebSocket(`ws://127.0.0.1:${srv.port}/api/rooms/missing2/socket`);
    const pendingClosedP = new Promise<void>((resolve) => {
      pendingWs.on("close", () => resolve());
      pendingWs.on("error", () => resolve());
    });
    await new Promise<void>((resolve) => pendingWs.once("open", resolve));
    const closeStart = performance.now();
    await gw.close();
    await pendingClosedP;
    expect(performance.now() - closeStart).toBeLessThan(1_000);
  });

  it("flushes TCP FIN after server-initiated WS Close even when an edge proxy does not relay client Close echo", async () => {
    const relay = new InMemoryRelay();
    const abort = new AbortController();

    await new Promise<void>((resolve) => {
      void relay.consumeIn(
        abort.signal,
        async (msg) => {
          if (msg.type === "ws.open") {
            await relay.publishOut(msg.gatewayId, {
              type: "ws.opened",
              socketId: msg.socketId,
              leaseGen: 1,
            });
            await relay.publishOut(msg.gatewayId, {
              type: "ws.close",
              socketId: msg.socketId,
              leaseGen: 1,
              code: 4004,
              reason: "NotFound",
              wasClean: true,
            });
          }
        },
        { onReady: resolve },
      );
    });

    const gw = new EmberWsGateway({
      relay,
      bufferedCloseDelayMs: 10,
      serverCloseFinMs: 30,
      cutoffMinMs: 60_000,
      cutoffMaxMs: 60_000,
      defaultProto: "http",
    });
    const srv = await startServer((_req, res) => {
      res.writeHead(426);
      res.end();
    });
    gw.attachToServer(srv.server);
    cleanups.push(async () => {
      abort.abort();
      await gw.close();
      await srv.close();
      await relay.close();
    });

    // Perform raw HTTP Upgrade and intentionally NEVER echo a WebSocket Close frame back
    // (reproducing Vercel Edge WS proxy behavior that previously caused 2s browser / 30s Node stalls).
    const rawResult = await new Promise<{ code: number; reason: string; finElapsedMs: number }>(
      (resolve, reject) => {
        const started = performance.now();
        const req = http.request({
          host: "127.0.0.1",
          port: srv.port,
          path: "/api/rooms/missing/socket",
          headers: {
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          },
        });
        req.on("upgrade", (_res, socket, head) => {
          const chunks: Buffer[] = head.length > 0 ? [head] : [];
          socket.on("data", (chunk: Buffer) => chunks.push(chunk));
          socket.on("end", () => {
            const payload = Buffer.concat(chunks);
            // Unmasked server Close frame: 0x88, len, 2-byte big-endian code, UTF-8 reason
            const opcode = payload[0]! & 0x0f;
            const len = payload[1]! & 0x7f;
            const code = payload.readUInt16BE(2);
            const reason = payload.subarray(4, 2 + len).toString("utf8");
            socket.end();
            if (opcode !== 0x08) {
              reject(new Error(`Expected Close opcode 0x08, got 0x${opcode.toString(16)}`));
              return;
            }
            resolve({ code, reason, finElapsedMs: performance.now() - started });
          });
          socket.on("error", reject);
        });
        req.on("error", reject);
        req.end();
        setTimeout(() => reject(new Error("Timed out waiting for server TCP FIN after Close frame")), 1_500);
      },
    );

    expect(rawResult.code).toBe(4004);
    expect(rawResult.reason).toBe("NotFound");
    expect(rawResult.finElapsedMs).toBeLessThan(1_000);
  });
});
