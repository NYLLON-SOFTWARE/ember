import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket as WsClient } from "ws";
import { parseCliOptions, printSetupInstructions } from "./cli.ts";
import {
  DurableObject,
  WebSocketPair,
  clientIpOf,
  createAssetFetcher,
  createNodeHost,
  createNodeServer,
  loadWorkerModule,
  type NodeDurableObjectState,
  type NodeHost,
  type NodeServer,
  type WorkerModule,
} from "./index.ts";

const ROOM_PROTOCOL = 5;
const activeSockets = new Set<WsClient>();
const activeServers = new Set<NodeServer>();
const activeHosts = new Set<NodeHost>();
const activeTempDirs = new Set<string>();

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  activeTempDirs.add(dir);
  return dir;
}

function trackServer(server: NodeServer): NodeServer {
  activeServers.add(server);
  return server;
}

function trackHost(host: NodeHost): NodeHost {
  activeHosts.add(host);
  return host;
}

function extractSessionCookie(res: Response): string {
  for (const cookie of res.headers.getSetCookie()) {
    const pair = cookie.split(";")[0]?.trim();
    if (pair && (pair.startsWith("session_token=") || pair.startsWith("__Host-session_token="))) {
      return pair;
    }
  }
  throw new Error("Missing session cookie");
}

async function signInGuest(baseUrl: string, name = "ServerGuest"): Promise<string> {
  const res = await fetch(`${baseUrl}/api/session`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: baseUrl,
      "Sec-Fetch-Site": "same-origin",
    },
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  return extractSessionCookie(res);
}

async function createRoom(baseUrl: string, cookie: string, name: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/rooms`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: baseUrl,
      "Sec-Fetch-Site": "same-origin",
      Cookie: cookie,
    },
    body: JSON.stringify({ name, kind: "open" }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { room: { id: string } };
  return body.room.id;
}

interface RawTcpResponse {
  readonly statusLine: string;
  readonly raw: string;
}

function sendRawTcp(port: number, payload: string, host = "127.0.0.1"): Promise<RawTcpResponse> {
  return new Promise<RawTcpResponse>((resolve, reject) => {
    const socket = net.createConnection({ port, host });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Raw TCP request timed out"));
    }, 5_000);

    socket.on("connect", () => {
      socket.write(payload);
    });
    socket.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    socket.on("end", () => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const statusLine = raw.split("\r\n")[0] ?? "";
      resolve({ statusLine, raw });
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

interface LiveWsHandle {
  readonly ws: WsClient;
  nextMessage(timeoutMs?: number): Promise<{ data: Buffer | string; isBinary: boolean }>;
  nextJson(
    predicate?: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  waitForClose(timeoutMs?: number): Promise<{ code: number; reason: string }>;
}

function openLiveWs(
  url: string,
  headers: Record<string, string>,
): Promise<LiveWsHandle> {
  return new Promise<LiveWsHandle>((resolve, reject) => {
    const ws = new WsClient(url, { headers });
    activeSockets.add(ws);

    const queue: Array<{ data: Buffer | string; isBinary: boolean }> = [];
    const waiters: Array<(item: { data: Buffer | string; isBinary: boolean }) => void> = [];
    let closedInfo: { code: number; reason: string } | null = null;
    const closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

    ws.on("message", (data, isBinary) => {
      const payload = isBinary
        ? Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data)
        : Buffer.isBuffer(data)
          ? data.toString("utf8")
          : String(data);
      const item = { data: payload, isBinary };
      const waiter = waiters.shift();
      if (waiter !== undefined) {
        waiter(item);
      } else {
        queue.push(item);
      }
    });

    ws.on("close", (code, reasonBuf) => {
      activeSockets.delete(ws);
      closedInfo = { code, reason: reasonBuf.toString("utf8") };
      for (const w of closeWaiters.splice(0)) {
        w(closedInfo);
      }
    });

    const handle: LiveWsHandle = {
      ws,
      nextMessage(timeoutMs = 5_000) {
        const queued = queue.shift();
        if (queued !== undefined) {
          return Promise.resolve(queued);
        }
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(onMsg);
            if (idx >= 0) {
              waiters.splice(idx, 1);
            }
            rej(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
          }, timeoutMs);
          const onMsg = (item: { data: Buffer | string; isBinary: boolean }): void => {
            clearTimeout(timer);
            res(item);
          };
          waiters.push(onMsg);
        });
      },
      async nextJson(predicate, timeoutMs = 5_000) {
        const deadline = Date.now() + timeoutMs;
        while (true) {
          const item = await handle.nextMessage(Math.max(50, deadline - Date.now()));
          const parsed = JSON.parse(String(item.data)) as Record<string, unknown>;
          if (!predicate || predicate(parsed)) {
            return parsed;
          }
        }
      },
      waitForClose(timeoutMs = 5_000) {
        if (closedInfo !== null) {
          return Promise.resolve(closedInfo);
        }
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            rej(new Error(`Timed out waiting for WS close after ${timeoutMs}ms`));
          }, timeoutMs);
          closeWaiters.push((info) => {
            clearTimeout(timer);
            res(info);
          });
        });
      },
    };

    ws.once("open", () => {
      resolve(handle);
    });
    ws.once("unexpected-response", (_req, res) => {
      activeSockets.delete(ws);
      reject(new Error(`Unexpected HTTP ${res.statusCode} on WS upgrade`));
    });
    ws.once("error", (err) => {
      activeSockets.delete(ws);
      reject(err);
    });
  });
}

function expectRejectedWs(
  url: string,
  headers: Record<string, string>,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WsClient(url, { headers });
    activeSockets.add(ws);
    let settled = false;

    ws.once("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on("end", () => {
        settled = true;
        activeSockets.delete(ws);
        ws.terminate();
        resolve({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });

    ws.once("open", () => {
      settled = true;
      activeSockets.delete(ws);
      ws.terminate();
      reject(new Error("Expected WebSocket upgrade rejection, but it opened"));
    });

    ws.once("error", (err) => {
      if (!settled) {
        settled = true;
        activeSockets.delete(ws);
        reject(err);
      }
    });
  });
}

async function createAssetsFixture(): Promise<string> {
  const dir = await createTempDir("ember-server-assets-");
  await mkdir(path.join(dir, "assets"), { recursive: true });
  await mkdir(path.join(dir, "logos"), { recursive: true });
  await writeFile(
    path.join(dir, "index.html"),
    '<!doctype html><html><head><title>Ember</title><script>window.__BOOT__=1;</script></head><body><div id="root"></div></body></html>',
    "utf8",
  );
  await writeFile(path.join(dir, "404.html"), "<!doctype html><h1>Custom 404</h1>", "utf8");
  await writeFile(path.join(dir, "assets", "app.js"), "console.log('ember');\n", "utf8");
  await writeFile(path.join(dir, "app-version.json"), '{"version":"0.8.0-beta.2"}\n', "utf8");
  await writeFile(path.join(dir, "robots.txt"), "User-agent: *\nDisallow:\n", "utf8");
  await writeFile(path.join(dir, "logos", "icon.png"), Buffer.from([137, 80, 78, 71]), "utf8");
  return dir;
}

beforeAll(async () => {
  await loadWorkerModule();
}, 25_000);

afterEach(async () => {
  for (const ws of [...activeSockets]) {
    activeSockets.delete(ws);
    try {
      ws.terminate();
    } catch {
      // Ignore already-closed sockets.
    }
  }
  for (const server of [...activeServers]) {
    activeServers.delete(server);
    await server.close();
  }
  for (const host of [...activeHosts]) {
    activeHosts.delete(host);
    await host.dispose();
  }
  for (const dir of [...activeTempDirs]) {
    activeTempDirs.delete(dir);
    await rm(dir, { recursive: true, force: true });
  }
});

describe("createNodeServer", () => {
  it("keeps first-run setup closed without an installer credential on loopback", async () => {
    const server = trackServer(await createNodeServer({ port: 0 }));
    const bootstrap = await fetch(`${server.url}/api/bootstrap`);
    expect(await bootstrap.json()).toMatchObject({ setup: "pending", setupAccess: "closed" });

    for (const endpoint of ["/api/first_run/check", "/api/first_run"]) {
      const res = await fetch(`${server.url}${endpoint}`, { method: "POST" });
      expect(res.status).toBe(403);
      expect(res.headers.get("Set-Cookie")).toBeNull();
      await res.json();
    }
  });

  it("binds ephemeral port 0, serves HTTP routes, preserves multi-Set-Cookie, blocks // host hijack, and supports IPv6", async () => {
    const server = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: {
          vars: { DISABLE_SSL: "1", EMBER_GUEST_SIGN_IN: "true" },
        },
      }),
    );

    expect(server.port).toBeGreaterThan(0);
    expect(server.url).toBe(`http://127.0.0.1:${server.port}`);

    const up = await fetch(`${server.url}/up`);
    expect(up.status).toBe(200);
    expect(up.headers.get("X-Version")).toBeNull();
    await up.text();

    const upJson = await fetch(`${server.url}/up.json`);
    expect(upJson.status).toBe(200);
    expect(await upJson.json()).toMatchObject({ status: "up" });

    const health = await fetch(`${server.url}/api/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get("X-Version")).toBeTruthy();
    expect(health.headers.get("X-Frame-Options")).toBeTruthy();
    expect(health.headers.get("X-Content-Type-Options")).toBe("nosniff");
    await health.text();

    // Protocol-relative `//evil.example/up.json` must not hijack request origin.
    const rawHijack = await sendRawTcp(
      server.port,
      `GET //evil.example/up.json HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(rawHijack.statusLine).toMatch(/^HTTP\/1\.1 (404|400)/);
    expect(rawHijack.raw).not.toContain("Location: https://evil.example");

    // Multi-Set-Cookie preservation via custom worker module.
    class DummyDo extends DurableObject {}
    const multiCookieMod: WorkerModule = {
      default: {
        fetch() {
          const headers = new Headers({ "Content-Type": "text/plain" });
          headers.append("Set-Cookie", "a=1; Path=/");
          headers.append("Set-Cookie", "b=2; Path=/");
          return new Response("ok", { status: 200, headers });
        },
      },
      ChatRoom: DummyDo,
      Workspace: DummyDo,
      SearchIndex: DummyDo,
      PasswordHasher: DummyDo,
      Unfurler: DummyDo,
      AppConnector: DummyDo,
      OutsideAi: DummyDo,
    };
    const cookieServer = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: { workerModule: multiCookieMod, autoMigrate: false },
      }),
    );
    const cookieRes = await fetch(`${cookieServer.url}/`);
    expect(cookieRes.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    await cookieRes.text();

    // IPv6 loopback formatting check (skipped cleanly if host kernel lacks ::1).
    try {
      const v6Server = trackServer(
        await createNodeServer({
          hostname: "::1",
          port: 0,
          hostOptions: { vars: { DISABLE_SSL: "1" } },
        }),
      );
      expect(v6Server.url).toBe(`http://[::1]:${v6Server.port}`);
      const v6Res = await fetch(`${v6Server.url}/up.json`);
      expect(v6Res.status).toBe(200);
      expect(await v6Res.json()).toMatchObject({ status: "up" });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "EADDRNOTAVAIL" && code !== "EAFNOSUPPORT") {
        throw error;
      }
    }
  }, 20_000);

  it("enforces wrangler.jsonc run_worker_first routing and blocks raw and encoded path traversal", async () => {
    const assetsDir = await createAssetsFixture();
    const server = trackServer(
      await createNodeServer({
        port: 0,
        assetsDir,
        hostOptions: { vars: { DISABLE_SSL: "1" } },
      }),
    );

    // Static-bypassed routes: served straight from ASSETS with ETag and NO Worker headers.
    const jsRes = await fetch(`${server.url}/assets/app.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("X-Version")).toBeNull();
    expect(jsRes.headers.get("Content-Security-Policy")).toBeNull();
    const etag = jsRes.headers.get("ETag");
    expect(etag).toBeTruthy();
    expect(await jsRes.text()).toContain("console.log('ember')");

    const notModified = await fetch(`${server.url}/assets/app.js`, {
      headers: { "If-None-Match": etag! },
    });
    expect(notModified.status).toBe(304);

    const headRobots = await fetch(`${server.url}/robots.txt`, { method: "HEAD" });
    expect(headRobots.status).toBe(200);
    expect(await headRobots.text()).toBe("");

    const postRobots = await fetch(`${server.url}/robots.txt`, { method: "POST" });
    expect(postRobots.status).toBe(405);
    expect(postRobots.headers.get("Allow")).toBe("GET, HEAD");
    await postRobots.text();

    const missingStatic = await fetch(`${server.url}/assets/does-not-exist.js`);
    expect(missingStatic.status).toBe(404);
    expect(missingStatic.headers.get("X-Version")).toBeNull();
    await missingStatic.text();

    // Worker-first routes: SPA index gets Worker security headers + CSP + X-Version.
    const indexRes = await fetch(`${server.url}/`);
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get("X-Version")).toBeTruthy();
    expect(indexRes.headers.get("Content-Security-Policy")).toContain("sha256-");
    await indexRes.text();

    const missingPage = await fetch(`${server.url}/definitely-does-not-exist`);
    expect(missingPage.status).toBe(404);
    expect(missingPage.headers.get("X-Version")).toBeTruthy();
    await missingPage.text();

    // Raw un-normalized `..` AND percent-encoded `%2e%2e` traversal sent over raw TCP
    // (bypassing client-side WHATWG URL normalization in fetch) are rejected with 400.
    const rawTraversal = await sendRawTcp(
      server.port,
      `GET /assets/../../package.json HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(rawTraversal.statusLine).toMatch(/^HTTP\/1\.1 400/);
    expect(rawTraversal.raw).not.toContain("@ember/");

    const encodedTraversal = await sendRawTcp(
      server.port,
      `GET /assets/%2e%2e/%2e%2e/package.json HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(encodedTraversal.statusLine).toMatch(/^HTTP\/1\.1 400/);
    expect(encodedTraversal.raw).not.toContain("@ember/");

    const rootEncodedTraversal = await sendRawTcp(
      server.port,
      `GET /%2e%2e/wrangler.jsonc HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(rootEncodedTraversal.statusLine).toMatch(/^HTTP\/1\.1 (400|403|404)/);
    expect(rootEncodedTraversal.raw).not.toContain("run_worker_first");
  }, 20_000);

  it("streams 2 MiB uploads, serves 206 single/multi-range + 304, and handles early 413/411 without poisoning keep-alive", async () => {
    const server = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: {
          vars: { DISABLE_SSL: "1", EMBER_GUEST_SIGN_IN: "true" },
        },
      }),
    );

    const cookie = await signInGuest(server.url, "Uploader");
    const roomId = await createRoom(server.url, cookie, "FilesRoom");

    // 1. Oversized JSON (> 1 MiB) triggers early 413 without hanging or breaking keep-alive.
    const hugeBody = JSON.stringify({ name: "x".repeat(1_200_000), kind: "open" });
    const tooLarge = await fetch(`${server.url}/api/rooms`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: server.url,
        "Sec-Fetch-Site": "same-origin",
        Cookie: cookie,
      },
      body: hugeBody,
    });
    expect(tooLarge.status).toBe(413);
    await tooLarge.text();

    // Immediately verify subsequent keep-alive request works cleanly.
    const healthy = await fetch(`${server.url}/up.json`);
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toMatchObject({ status: "up" });

    // 2. Stream a 2 MiB upload and verify byte-identical download + 206 ranges + 304.
    const payload = new Uint8Array(2 * 1024 * 1024);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = (i * 31) & 0xff;
    }

    const startRes = await fetch(`${server.url}/api/rooms/${roomId}/uploads`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: server.url,
        "Sec-Fetch-Site": "same-origin",
        Cookie: cookie,
      },
      body: JSON.stringify({
        name: "blob.bin",
        type: "application/octet-stream",
        size: payload.byteLength,
        clientMessageId: "upload-2m",
      }),
    });
    expect(startRes.status).toBe(201);
    const upload = (await startRes.json()) as { id: string };

    // Missing Content-Length on chunked PUT triggers 411 cleanly.
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
        controller.close();
      },
    });
    const missingCl = await fetch(
      `${server.url}/api/rooms/${roomId}/uploads/${upload.id}/parts/1`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          Origin: server.url,
          "Sec-Fetch-Site": "same-origin",
          Cookie: cookie,
        },
        body: chunkedStream,
        duplex: "half",
      } as RequestInit,
    );
    expect(missingCl.status).toBe(411);
    await missingCl.text();

    // Stream full 2 MiB body in 64 KiB chunks with exact Content-Length.
    const uploadStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunkSize = 64 * 1024;
        for (let offset = 0; offset < payload.byteLength; offset += chunkSize) {
          controller.enqueue(payload.subarray(offset, offset + chunkSize));
        }
        controller.close();
      },
    });

    const putRes = await fetch(
      `${server.url}/api/rooms/${roomId}/uploads/${upload.id}/parts/1`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(payload.byteLength),
          Origin: server.url,
          "Sec-Fetch-Site": "same-origin",
          Cookie: cookie,
        },
        body: uploadStream,
        duplex: "half",
      } as RequestInit,
    );
    expect(putRes.status).toBe(201);
    const uploaded = (await putRes.json()) as {
      attachment: { url: string };
    };
    const fileUrl = uploaded.attachment.url;

    const fullRes = await fetch(`${server.url}${fileUrl}`, { headers: { Cookie: cookie } });
    expect(fullRes.status).toBe(200);
    const lastModified = fullRes.headers.get("Last-Modified");
    expect(lastModified).toBeTruthy();
    const downloaded = new Uint8Array(await fullRes.arrayBuffer());
    expect(downloaded.byteLength).toBe(payload.byteLength);
    expect(Buffer.compare(downloaded, payload)).toBe(0);

    // Conditional Last-Modified -> 304.
    const notMod = await fetch(`${server.url}${fileUrl}`, {
      headers: { Cookie: cookie, "If-Modified-Since": lastModified! },
    });
    expect(notMod.status).toBe(304);

    // Single Range -> 206.
    const singleRange = await fetch(`${server.url}${fileUrl}`, {
      headers: { Cookie: cookie, Range: "bytes=100-199" },
    });
    expect(singleRange.status).toBe(206);
    expect(singleRange.headers.get("Content-Range")).toBe(`bytes 100-199/${payload.byteLength}`);
    const singleSlice = new Uint8Array(await singleRange.arrayBuffer());
    expect(Buffer.compare(singleSlice, payload.subarray(100, 200))).toBe(0);

    // Multi-range -> 206 multipart/byteranges (exercises FixedLengthStream + streaming body).
    const multiRange = await fetch(`${server.url}${fileUrl}`, {
      headers: { Cookie: cookie, Range: "bytes=0-15, 1024-1039" },
    });
    expect(multiRange.status).toBe(206);
    expect(multiRange.headers.get("Content-Type")).toMatch(/^multipart\/byteranges; boundary=/);
    const multiText = await multiRange.text();
    expect(multiText).toContain(`bytes 0-15/${payload.byteLength}`);
    expect(multiText).toContain(`bytes 1024-1039/${payload.byteLength}`);
  }, 20_000);

  it("handles live ws upgrades, malformed raw upgrades, non-101 rejections, closedAtOnce(4004), hibernation ping, 1009, and binary framing", async () => {
    const server = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: {
          vars: { DISABLE_SSL: "1", EMBER_GUEST_SIGN_IN: "true" },
        },
      }),
    );

    const wsBase = server.url.replace("http://", "ws://");

    // 1. Malformed raw TCP upgrade missing Sec-WebSocket-Key -> raw HTTP 400 before Worker.
    const missingKey = await sendRawTcp(
      server.port,
      `GET /api/socket HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    expect(missingKey.statusLine).toMatch(/^HTTP\/1\.1 400/);

    const badVersion = await sendRawTcp(
      server.port,
      `GET /api/socket HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 99\r\n\r\n`,
    );
    expect(badVersion.statusLine).toMatch(/^HTTP\/1\.1 400/);

    // 2. Non-101 Worker responses on valid WS upgrade (200, 404 bad Origin, 401 unauth).
    const onHealth = await expectRejectedWs(`${wsBase}/api/health`, { Origin: server.url });
    expect(onHealth.statusCode).toBe(200);

    const badOrigin = await expectRejectedWs(`${wsBase}/api/socket`, {
      Origin: "http://evil.example",
    });
    expect(badOrigin.statusCode).toBe(404);

    const unauth = await expectRejectedWs(`${wsBase}/api/socket`, { Origin: server.url });
    expect(unauth.statusCode).toBe(401);

    // 3. closedAtOnce(4004) on non-existent room.
    const cookie = await signInGuest(server.url, "WsUser");
    const missingRoomWs = await openLiveWs(
      `${wsBase}/api/rooms/999999/socket?visible=1&protocol=${ROOM_PROTOCOL}`,
      { Origin: server.url, Cookie: cookie },
    );
    const closed4004 = await missingRoomWs.waitForClose();
    expect(closed4004.code).toBe(4004);

    // 4. Live room socket: welcome, ping/pong across eviction, message.create, and 1009 frame too big.
    const roomId = await createRoom(server.url, cookie, "LiveWsRoom");
    const roomWs = await openLiveWs(
      `${wsBase}/api/rooms/${roomId}/socket?visible=1&protocol=${ROOM_PROTOCOL}`,
      { Origin: server.url, Cookie: cookie },
    );
    const welcome = await roomWs.nextJson((m) => m["type"] === "welcome");
    expect(welcome["type"]).toBe("welcome");

    await server.host.evictDurableObject(server.host.env.CHAT_ROOM.getByName(roomId));
    roomWs.ws.send('{"type":"ping"}');
    const pong = await roomWs.nextMessage();
    expect(pong.data).toBe('{"type":"pong"}');

    roomWs.ws.send(
      JSON.stringify({
        type: "message.create",
        clientMessageId: "live-1",
        body: "<p>Live over TCP ws</p>",
      }),
    );
    const created = await roomWs.nextJson((m) => m["type"] === "message.created");
    expect(created["type"]).toBe("message.created");

    // Exceed Ember's 1 MiB room frame limit (while staying below ws's 16 MiB cap).
    roomWs.ws.send("x".repeat(1_048_576 + 1024));
    const closed1009 = await roomWs.waitForClose();
    expect(closed1009.code).toBe(1009);

    // 5. Detached ArrayBuffer binary echo test via minimal custom WorkerModule.
    class DummyDo extends DurableObject {}
    const echoMod: WorkerModule = {
      default: {
        fetch() {
          const pair = new WebSocketPair();
          const client = pair[0];
          const serverSide = pair[1];
          serverSide.accept();
          serverSide.addEventListener("message", (ev) => {
            const ab = ev.data as ArrayBuffer;
            const view = new Uint8Array(ab);
            const doubled = new Uint8Array(view.length);
            for (let i = 0; i < view.length; i += 1) {
              doubled[i] = (view[i]! * 2) & 0xff;
            }
            serverSide.send(doubled.buffer);
          });
          return new Response(null, { status: 101, webSocket: client } as ResponseInit);
        },
      },
      ChatRoom: DummyDo,
      Workspace: DummyDo,
      SearchIndex: DummyDo,
      PasswordHasher: DummyDo,
      Unfurler: DummyDo,
      AppConnector: DummyDo,
      OutsideAi: DummyDo,
    };
    const echoServer = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: { workerModule: echoMod, autoMigrate: false },
      }),
    );
    const echoWs = await openLiveWs(echoServer.url.replace("http://", "ws://"), {});
    echoWs.ws.send(Buffer.from([1, 2, 3, 4, 5]));
    const reply = await echoWs.nextMessage();
    expect(reply.isBinary).toBe(true);
    expect(Array.from(reply.data as Buffer)).toEqual([2, 4, 6, 8, 10]);
    echoWs.ws.close(1000, "bye");
    await echoWs.waitForClose();
  }, 20_000);

  it("closes gracefully under active keep-alive and WebSocket clients and honors host ownership", async () => {
    // 1. Owned host is disposed on server.close(), and close completes quickly with open WS.
    const ownedServer = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: { vars: { DISABLE_SSL: "1", EMBER_GUEST_SIGN_IN: "true" } },
      }),
    );
    const cookie = await signInGuest(ownedServer.url, "CloseUser");
    const roomId = await createRoom(ownedServer.url, cookie, "CloseRoom");
    const wsBase = ownedServer.url.replace("http://", "ws://");

    const ws = await openLiveWs(
      `${wsBase}/api/rooms/${roomId}/socket?visible=1&protocol=${ROOM_PROTOCOL}`,
      { Origin: ownedServer.url, Cookie: cookie },
    );
    await ws.nextJson((m) => m["type"] === "welcome");

    const closeWait = ws.waitForClose();
    const start = Date.now();
    activeServers.delete(ownedServer);
    await Promise.all([ownedServer.close(), ownedServer.close()]);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(2_000);

    const closeEvent = await closeWait;
    expect([1001, 1006]).toContain(closeEvent.code);
    await expect(ownedServer.host.fetch("http://127.0.0.1/up.json")).rejects.toThrow(/disposed/i);

    // 2. Borrowed host is NOT disposed when server.close() completes.
    const borrowedHost = trackHost(
      await createNodeHost({ vars: { DISABLE_SSL: "1" } }),
    );
    const borrowedServer = trackServer(
      await createNodeServer({ host: borrowedHost, port: 0 }),
    );
    activeServers.delete(borrowedServer);
    await borrowedServer.close();

    const stillAlive = await borrowedHost.fetch("http://127.0.0.1/up.json");
    expect(stillAlive.status).toBe(200);
  }, 20_000);

  it("persists state across server close and cold reboot on file: DBs and DiskFileStore", async () => {
    const dir = await createTempDir("ember-server-persist-");
    const dbUrl = pathToFileURL(path.join(dir, "main.db")).href;
    const searchUrl = pathToFileURL(path.join(dir, "search.db")).href;
    const filesDir = path.join(dir, "files");

    const server1 = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: {
          databaseUrl: dbUrl,
          searchDatabaseUrl: searchUrl,
          filesDir,
          vars: {
            SESSION_SECRET: "server-restart-secret",
            DISABLE_SSL: "1",
            EMBER_GUEST_SIGN_IN: "true",
          },
        },
      }),
    );

    const cookie = await signInGuest(server1.url, "RestartUser");
    const roomId = await createRoom(server1.url, cookie, "RestartRoom");
    const ws1 = await openLiveWs(
      `${server1.url.replace("http://", "ws://")}/api/rooms/${roomId}/socket?visible=1&protocol=${ROOM_PROTOCOL}`,
      { Origin: server1.url, Cookie: cookie },
    );
    await ws1.nextJson((m) => m["type"] === "welcome");
    ws1.ws.send(
      JSON.stringify({
        type: "message.create",
        clientMessageId: "r1",
        body: "<p>Survived cold server restart</p>",
      }),
    );
    await ws1.nextJson((m) => m["type"] === "message.created");
    ws1.ws.close(1000, "done");
    await ws1.waitForClose();

    activeServers.delete(server1);
    await server1.close();

    const server2 = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: {
          databaseUrl: dbUrl,
          searchDatabaseUrl: searchUrl,
          filesDir,
          vars: {
            SESSION_SECRET: "server-restart-secret",
            DISABLE_SSL: "1",
            EMBER_GUEST_SIGN_IN: "true",
          },
        },
      }),
    );

    const boot = await fetch(`${server2.url}/api/bootstrap`, { headers: { Cookie: cookie } });
    expect(boot.status).toBe(200);
    const bootJson = (await boot.json()) as { user: { name: string } };
    expect(bootJson.user.name).toBe("RestartUser");

    const ws2 = await openLiveWs(
      `${server2.url.replace("http://", "ws://")}/api/rooms/${roomId}/socket?visible=1&protocol=${ROOM_PROTOCOL}`,
      { Origin: server2.url, Cookie: cookie },
    );
    const welcome2 = await ws2.nextJson((m) => m["type"] === "welcome");
    const messages = (welcome2["messages"] as Array<{ body: string }>) ?? [];
    expect(messages.some((m) => m.body.includes("Survived cold server restart"))).toBe(true);
    ws2.ws.close(1000, "done");
    await ws2.waitForClose();
  }, 20_000);

  it("rejects Upgrade: websocket without Connection: Upgrade before Worker and aborts rogue 101 responses", async () => {
    // 1. Against real Ember ChatRoom DO: missing Connection: Upgrade (both omitted and
    // Connection: close) returns 400 with Connection: close and leaks 0 DO WebSockets.
    const server = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: {
          vars: { DISABLE_SSL: "1", EMBER_GUEST_SIGN_IN: "true" },
        },
      }),
    );

    const cookie = await signInGuest(server.url, "UpgradeGuardUser");
    const roomId = await createRoom(server.url, cookie, "UpgradeGuardRoom");

    const withClose = await sendRawTcp(
      server.port,
      `GET /api/rooms/${roomId}/socket?visible=1&protocol=${ROOM_PROTOCOL} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${server.port}\r\nOrigin: ${server.url}\r\nCookie: ${cookie}\r\n` +
        `Upgrade: websocket\r\nConnection: close\r\n\r\n`,
    );
    expect(withClose.statusLine).toMatch(/^HTTP\/1\.1 400/);
    expect(withClose.raw.toLowerCase()).toContain("connection: close");

    const withoutConnection = await sendRawTcp(
      server.port,
      `GET /api/rooms/${roomId}/socket?visible=1&protocol=${ROOM_PROTOCOL} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${server.port}\r\nOrigin: ${server.url}\r\nCookie: ${cookie}\r\n` +
        `Upgrade: websocket\r\n\r\n`,
    );
    expect(withoutConnection.statusLine).toMatch(/^HTTP\/1\.1 400/);
    expect(withoutConnection.raw.toLowerCase()).toContain("connection: close");

    const roomStub = server.host.env.CHAT_ROOM.getByName(roomId);
    const leakedCount = await server.host.runInDurableObject(
      roomStub,
      (_inst, state) => state.getWebSockets().length,
    );
    expect(leakedCount).toBe(0);

    // 2. Spy Worker confirms workerFetchCount === 0 on malformed Upgrade header AND
    // defense-in-depth aborts rogue 101 { webSocket } responses on plain HTTP requests.
    let workerFetchCount = 0;
    let rogueServerWsClosed = false;
    let acceptedClientWs: WebSocketPair[0] | null = null;
    let acceptedServerWs: WebSocketPair[1] | null = null;
    let acceptedServerClose: { code: number; reason: string; wasClean: boolean } | null = null;
    class DummyDo extends DurableObject {}
    const spyMod: WorkerModule = {
      default: {
        fetch(req) {
          workerFetchCount += 1;
          const pathname = new URL(req.url).pathname;
          if (pathname === "/rogue-101") {
            const pair = new WebSocketPair();
            const client = pair[0];
            const serverSide = pair[1];
            serverSide.accept();
            serverSide.addEventListener("close", () => {
              rogueServerWsClosed = true;
            });
            return new Response(null, { status: 101, webSocket: client } as ResponseInit);
          }
          if (pathname === "/rogue-101-accepted") {
            const pair = new WebSocketPair();
            const client = pair[0];
            const serverSide = pair[1];
            acceptedClientWs = client;
            acceptedServerWs = serverSide;
            client.accept();
            serverSide.accept();
            serverSide.addEventListener("close", (ev) => {
              const closeEv = ev as CloseEvent;
              acceptedServerClose = {
                code: closeEv.code,
                reason: closeEv.reason,
                wasClean: closeEv.wasClean,
              };
            });
            return new Response(null, { status: 101, webSocket: client } as ResponseInit);
          }
          return new Response("ok");
        },
      },
      ChatRoom: DummyDo,
      Workspace: DummyDo,
      SearchIndex: DummyDo,
      PasswordHasher: DummyDo,
      Unfurler: DummyDo,
      AppConnector: DummyDo,
      OutsideAi: DummyDo,
    };

    const spyServer = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: { workerModule: spyMod, autoMigrate: false },
      }),
    );

    const rejectedBeforeWorker = await sendRawTcp(
      spyServer.port,
      `GET /socket HTTP/1.1\r\nHost: 127.0.0.1:${spyServer.port}\r\nUpgrade: websocket\r\n\r\n`,
    );
    expect(rejectedBeforeWorker.statusLine).toMatch(/^HTTP\/1\.1 400/);
    expect(workerFetchCount).toBe(0);

    const rogueRes = await fetch(`${spyServer.url}/rogue-101`);
    expect(rogueRes.status).toBe(400);
    expect(await rogueRes.text()).toBe("Bad Request");
    expect(workerFetchCount).toBe(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(rogueServerWsClosed).toBe(true);

    // C2-3: already-accepted clientWs returned in rogue 101 must close BOTH ends with 1006.
    const acceptedRogueRes = await fetch(`${spyServer.url}/rogue-101-accepted`);
    expect(acceptedRogueRes.status).toBe(400);
    expect(await acceptedRogueRes.text()).toBe("Bad Request");
    await new Promise((r) => setTimeout(r, 20));
    expect(acceptedClientWs!.readyState).toBe(3);
    expect(acceptedServerWs!.readyState).toBe(3);
    expect(acceptedServerClose).toEqual({
      code: 1006,
      reason: "Upgrade aborted",
      wasClean: false,
    });
  }, 20_000);

  it("clears staged headers on pre-header stream errors and sanitizes CRLF statusText without unhandledRejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      class DummyDo extends DurableObject {}
      const faultyMod: WorkerModule = {
        default: {
          fetch(req) {
            const pathname = new URL(req.url).pathname;
            if (pathname === "/pre-header-throw") {
              return new Response(
                new ReadableStream<Uint8Array>({
                  pull() {
                    throw new Error("boom before first chunk");
                  },
                }),
                {
                  status: 200,
                  headers: {
                    "Content-Length": "99999",
                    "Set-Cookie": "leaked=1; Path=/",
                  },
                },
              );
            }
            if (pathname === "/crlf-status") {
              const res = new Response("ok", { status: 200 });
              Object.defineProperty(res, "statusText", { value: "OK\r\nX-Injected: pwn" });
              return res;
            }
            return new Response("ok");
          },
        },
        ChatRoom: DummyDo,
        Workspace: DummyDo,
        SearchIndex: DummyDo,
        PasswordHasher: DummyDo,
        Unfurler: DummyDo,
        AppConnector: DummyDo,
        OutsideAi: DummyDo,
      };

      const server = trackServer(
        await createNodeServer({
          port: 0,
          hostOptions: { workerModule: faultyMod, autoMigrate: false },
        }),
      );

      // Pre-header throw must strip stale Content-Length and Set-Cookie so fetch() reads clean 500.
      const errRes = await fetch(`${server.url}/pre-header-throw`);
      expect(errRes.status).toBe(500);
      expect(errRes.headers.get("content-length")).toBe("21");
      expect(errRes.headers.getSetCookie()).toEqual([]);
      expect(await errRes.text()).toBe("Internal Server Error");

      // CRLF in statusText must be sanitized cleanly with zero header injection and no hang.
      const crlfRes = await sendRawTcp(
        server.port,
        `GET /crlf-status HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(crlfRes.statusLine).toMatch(/^HTTP\/1\.1 200 /);
      expect(crlfRes.raw).not.toContain("\r\nX-Injected:");

      const crlfFetch = await fetch(`${server.url}/crlf-status`);
      expect(crlfFetch.status).toBe(200);
      expect(crlfFetch.headers.get("x-injected")).toBeNull();
      expect(await crlfFetch.text()).toBe("ok");

      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("closes within grace period during an in-flight 3000 ms WebSocket upgrade with 0 leaked DO WebSockets", async () => {
    const slowControl: { release: (() => void) | null } = { release: null };
    let upgradeStartedResolve: (() => void) | null = null;
    const upgradeStarted = new Promise<void>((resolve) => {
      upgradeStartedResolve = resolve;
    });
    let doWebSocketCloseCalls = 0;

    class SlowUpgradeDo extends DurableObject {
      async fetch(): Promise<Response> {
        upgradeStartedResolve?.();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3_000);
          timer.unref();
          slowControl.release = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        const pair = new WebSocketPair();
        const client = pair[0];
        const serverSide = pair[1];
        (this.ctx as unknown as NodeDurableObjectState).acceptWebSocket(serverSide);
        return new Response(null, { status: 101, webSocket: client } as ResponseInit);
      }

      webSocketClose(): void {
        doWebSocketCloseCalls += 1;
      }
    }

    class DummyDo extends DurableObject {}
    const slowMod: WorkerModule = {
      default: {
        fetch(req, env) {
          const ns = (env as { CHAT_ROOM: { getByName(name: string): { fetch(r: Request): Promise<Response> } } }).CHAT_ROOM;
          return ns.getByName("slow-room").fetch(req);
        },
      },
      ChatRoom: SlowUpgradeDo,
      Workspace: DummyDo,
      SearchIndex: DummyDo,
      PasswordHasher: DummyDo,
      Unfurler: DummyDo,
      AppConnector: DummyDo,
      OutsideAi: DummyDo,
    };

    // Borrow host so we can inspect DO WebSocket state after server.close().
    const borrowedHost = trackHost(
      await createNodeHost({ workerModule: slowMod, autoMigrate: false }),
    );
    const server = trackServer(
      await createNodeServer({ host: borrowedHost, port: 0 }),
    );

    const sock = net.createConnection({ port: server.port, host: "127.0.0.1" });
    sock.on("error", () => {});
    try {
      await new Promise<void>((resolve) => sock.once("connect", resolve));
      sock.write(
        `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n` +
          `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
      await upgradeStarted;

      const t0 = Date.now();
      activeServers.delete(server);
      await server.close();
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(1_500);

      // Release the delayed DO fetch and verify orphaned WS is immediately aborted (0 leaks).
      slowControl.release?.();
      await new Promise((r) => setTimeout(r, 50));

      const stub = borrowedHost.env.CHAT_ROOM.getByName("slow-room");
      const openWs = await borrowedHost.runInDurableObject(
        stub,
        (_inst, state) => state.getWebSockets().length,
      );
      expect(openWs).toBe(0);
      expect(doWebSocketCloseCalls).toBe(1);
    } finally {
      slowControl.release?.();
      sock.destroy();
    }
  });

  it("cancels unlocked webRequest.body before draining req on early 413 responses", async () => {
    let capturedBody: ReadableStream<Uint8Array> | null = null;
    class DummyDo extends DurableObject {}
    const early413Mod: WorkerModule = {
      default: {
        fetch(req) {
          capturedBody = req.body;
          return new Response("Payload Too Large", { status: 413 });
        },
      },
      ChatRoom: DummyDo,
      Workspace: DummyDo,
      SearchIndex: DummyDo,
      PasswordHasher: DummyDo,
      Unfurler: DummyDo,
      AppConnector: DummyDo,
      OutsideAi: DummyDo,
    };

    const server = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: { workerModule: early413Mod, autoMigrate: false },
      }),
    );

    // Send a 256 KiB multi-chunk POST body that the Worker rejects immediately without reading.
    const chunk = Buffer.alloc(16 * 1024, 0x61);
    const totalChunks = 16;
    const totalLength = chunk.byteLength * totalChunks;

    const rawRes = await new Promise<RawTcpResponse>((resolve, reject) => {
      const sock = net.createConnection({ port: server.port, host: "127.0.0.1" });
      const chunks: Buffer[] = [];
      let settled = false;
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error("Early 413 drain test timed out"));
      }, 5_000);

      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve({ statusLine: raw.split("\r\n")[0] ?? "", raw });
      };

      sock.on("connect", () => {
        sock.write(
          `POST /early-413 HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n` +
            `Content-Length: ${totalLength}\r\n\r\n`,
        );
        // Trickle chunks asynchronously so !req.complete is guaranteed when 413 returns.
        let sent = 0;
        const sendNext = (): void => {
          if (sock.destroyed || !sock.writable || sent >= totalChunks) {
            return;
          }
          sent += 1;
          sock.write(chunk, () => {
            if (sent < totalChunks) {
              setTimeout(sendNext, 2);
            }
          });
        };
        sendNext();
      });

      sock.on("data", (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
      sock.on("end", finish);
      sock.on("close", finish);
      sock.on("error", () => finish());
    });

    expect(rawRes.statusLine).toMatch(/^HTTP\/1\.1 413/);
    expect(rawRes.raw.toLowerCase()).toContain("connection: close");
    expect(capturedBody).not.toBeNull();

    // Verify webRequest.body was cancelled (not left buffering unread chunks).
    const reader = capturedBody!.getReader();
    const readResult = await reader.read();
    expect(readResult.done).toBe(true);
    reader.releaseLock();
  });

  it("rejects plaintext https:// targets, absolute backslash traversal, and POST static traversal, and unifies owned assetsDir", async () => {
    const dirA = await createTempDir("ember-assets-a-");
    const dirB = await createTempDir("ember-assets-b-");
    await writeFile(path.join(dirA, "robots.txt"), "from-assets-dir\n", "utf8");
    await writeFile(path.join(dirB, "robots.txt"), "from-host-options\n", "utf8");

    // Owned server with both options.assetsDir and options.hostOptions.assets must use
    // one unified AssetFetcher for both static bypass and host.env.ASSETS.
    const server = trackServer(
      await createNodeServer({
        port: 0,
        assetsDir: dirA,
        hostOptions: {
          assets: createAssetFetcher({ dir: dirB }),
          vars: { DISABLE_SSL: "1" },
        },
      }),
    );

    const httpRobots = await fetch(`${server.url}/robots.txt`);
    expect(httpRobots.status).toBe(200);
    expect(await httpRobots.text()).toBe("from-assets-dir\n");

    const envRobots = await server.host.env.ASSETS.fetch("http://127.0.0.1/robots.txt");
    expect(envRobots.status).toBe(200);
    expect(await envRobots.text()).toBe("from-assets-dir\n");

    // Borrowed host with options.assetsDir keeps borrowed host.env.ASSETS intact.
    const borrowedHost = trackHost(
      await createNodeHost({
        assets: createAssetFetcher({ dir: dirB }),
        vars: { DISABLE_SSL: "1" },
      }),
    );
    const borrowedServer = trackServer(
      await createNodeServer({
        port: 0,
        host: borrowedHost,
        assetsDir: dirA,
      }),
    );
    const borrowedHttpRobots = await fetch(`${borrowedServer.url}/robots.txt`);
    expect(await borrowedHttpRobots.text()).toBe("from-assets-dir\n");
    const borrowedEnvRobots = await borrowedHost.env.ASSETS.fetch("http://127.0.0.1/robots.txt");
    expect(await borrowedEnvRobots.text()).toBe("from-host-options\n");

    // Plaintext HTTP server must reject https:// absolute-form targets with 400.
    const httpsSpoof = await sendRawTcp(
      server.port,
      `GET https://ember.example/api/health HTTP/1.1\r\nHost: ember.example\r\nConnection: close\r\n\r\n`,
    );
    expect(httpsSpoof.statusLine).toMatch(/^HTTP\/1\.1 400/);

    // Absolute-form URL with backslash traversal must be rejected with 400.
    const absBackslash = await sendRawTcp(
      server.port,
      `GET http://127.0.0.1:${server.port}\\foo\\..\\robots.txt HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(absBackslash.statusLine).toMatch(/^HTTP\/1\.1 400/);

    // POST static traversal must be rejected with 400 before reaching staticAssets.fetch,
    // while valid POST /robots.txt still returns 405.
    const postTraversal = await sendRawTcp(
      server.port,
      `POST /assets/../../package.json HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
    );
    expect(postTraversal.statusLine).toMatch(/^HTTP\/1\.1 400/);

    const postRobots = await fetch(`${server.url}/robots.txt`, { method: "POST" });
    expect(postRobots.status).toBe(405);
    await postRobots.text();
  }, 20_000);

  it("rejects TRACE, credentialed HTTP/WS absolute URLs, and empty-authority static bypasses without unhandledRejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const assetsDir = await createTempDir("ember-empty-auth-assets-");
      await writeFile(path.join(assetsDir, "index.html"), "<!doctype html>EMBER_INDEX", "utf8");
      await writeFile(path.join(assetsDir, "robots.txt"), "User-agent: *\n", "utf8");
      await writeFile(path.join(assetsDir, "secret.html"), "SECRET_NON_STATIC_FILE", "utf8");

      let workerFetchCount = 0;
      class DummyDo extends DurableObject {}
      const spyMod: WorkerModule = {
        default: {
          fetch(req) {
            workerFetchCount += 1;
            if (new URL(req.url).pathname === "/up.json") {
              return Response.json({ status: "up" });
            }
            return new Response("worker-handled", { status: 200 });
          },
        },
        ChatRoom: DummyDo,
        Workspace: DummyDo,
        SearchIndex: DummyDo,
        PasswordHasher: DummyDo,
        Unfurler: DummyDo,
        AppConnector: DummyDo,
        OutsideAi: DummyDo,
      };

      const server = trackServer(
        await createNodeServer({
          port: 0,
          assetsDir,
          hostOptions: { workerModule: spyMod, autoMigrate: false },
        }),
      );

      // 1. TRACE must return 405 Method Not Allowed without crashing or reaching Worker.
      const traceRes = await sendRawTcp(
        server.port,
        `TRACE / HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(traceRes.statusLine).toMatch(/^HTTP\/1\.1 405/);
      expect(traceRes.raw.toLowerCase()).toContain("connection: close");
      expect(traceRes.raw.toLowerCase()).toContain("content-length: 18");
      expect(traceRes.raw).toContain("Method Not Allowed");
      expect(workerFetchCount).toBe(0);

      // 2. Credentialed absolute-form HTTP request -> 400 Bad Request, zero unhandledRejection.
      const credHttp = await sendRawTcp(
        server.port,
        `GET http://user:pass@127.0.0.1:${server.port}/up.json HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(credHttp.statusLine).toMatch(/^HTTP\/1\.1 400/);
      expect(credHttp.raw.toLowerCase()).toContain("connection: close");
      expect(workerFetchCount).toBe(0);

      // 3. Credentialed absolute-form WS upgrade -> 400 Bad Request, zero unhandledRejection.
      const credWs = await sendRawTcp(
        server.port,
        `GET http://user:pass@127.0.0.1:${server.port}/api/socket HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${server.port}\r\n` +
          `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
      expect(credWs.statusLine).toMatch(/^HTTP\/1\.1 400/);
      expect(credWs.raw.toLowerCase()).toContain("connection: close");
      expect(workerFetchCount).toBe(0);

      // 4. Empty-authority absolute-form targets must return 400 without bypassing Worker to ASSETS.
      const emptyAuthRobots = await sendRawTcp(
        server.port,
        `GET http:///robots.txt HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(emptyAuthRobots.statusLine).toMatch(/^HTTP\/1\.1 400/);
      expect(emptyAuthRobots.raw.toLowerCase()).toContain("connection: close");
      expect(emptyAuthRobots.raw).not.toContain("EMBER_INDEX");
      expect(emptyAuthRobots.raw).not.toContain("User-agent");
      expect(workerFetchCount).toBe(0);

      const emptyAuthSecret = await sendRawTcp(
        server.port,
        `GET http:///assets/secret.html HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(emptyAuthSecret.statusLine).toMatch(/^HTTP\/1\.1 400/);
      expect(emptyAuthSecret.raw.toLowerCase()).toContain("connection: close");
      expect(emptyAuthSecret.raw).not.toContain("SECRET_NON_STATIC_FILE");
      expect(workerFetchCount).toBe(0);

      // 5. Server stays alive and serves subsequent GET /up.json cleanly.
      const healthy = await fetch(`${server.url}/up.json`);
      expect(healthy.status).toBe(200);
      expect(await healthy.json()).toEqual({ status: "up" });
      expect(workerFetchCount).toBe(1);

      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("settles top-level await server.close() and runs host.dispose() cleanly after mid-upgrade client disconnect", async () => {
    const workDir = await createTempDir("ember-mid-upgrade-close-");
    const childTmpDir = path.join(workDir, "tmp");
    await mkdir(childTmpDir, { recursive: true });

    const indexUrl = pathToFileURL(path.resolve(import.meta.dirname, "index.ts")).href;
    const childScriptPath = path.join(workDir, "child.mjs");
    await writeFile(
      childScriptPath,
      [
        `import { createNodeServer, DurableObject } from ${JSON.stringify(indexUrl)};`,
        "class DummyDo extends DurableObject {}",
        "const mod = {",
        "  default: {",
        "    fetch() {",
        '      console.log("UPGRADE_IN_FLIGHT");',
        "      return new Promise(() => {});",
        "    },",
        "  },",
        "  ChatRoom: DummyDo, Workspace: DummyDo, SearchIndex: DummyDo,",
        "  PasswordHasher: DummyDo, Unfurler: DummyDo, AppConnector: DummyDo, OutsideAi: DummyDo,",
        "};",
        "const server = await createNodeServer({",
        "  port: 0,",
        "  hostOptions: {",
        "    workerModule: mod,",
        "    autoMigrate: false,",
        "    syncSearchSqlBridge: true,",
        "  },",
        "});",
        "let disposed = false;",
        "const origDispose = server.host.dispose.bind(server.host);",
        "server.host.dispose = async () => {",
        "  await origDispose();",
        "  disposed = true;",
        "};",
        'console.log("PORT=" + server.port);',
        'await new Promise((resolve) => process.once("SIGTERM", resolve));',
        "await server.close();",
        'const fetchRejected = await server.host.fetch("http://127.0.0.1/").then(() => false, () => true);',
        'console.log("AFTER_CLOSE");',
        'console.log("DISPOSED=" + String(disposed && fetchRejected));',
        "",
      ].join("\n"),
      "utf8",
    );

    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", childScriptPath],
      {
        env: { ...process.env, TMPDIR: childTmpDir },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const waitForStdout = (pattern: RegExp, timeoutMs = 10_000): Promise<RegExpMatchArray> =>
      new Promise((resolve, reject) => {
        const existing = stdout.match(pattern);
        if (existing) {
          resolve(existing);
          return;
        }
        const timer = setTimeout(() => {
          child.stdout.off("data", onData);
          child.off("exit", onExit);
          reject(
            new Error(
              `Timed out waiting for ${pattern}.\nstdout: ${stdout}\nstderr: ${stderr}`,
            ),
          );
        }, timeoutMs);
        const onData = (): void => {
          const match = stdout.match(pattern);
          if (match) {
            clearTimeout(timer);
            child.stdout.off("data", onData);
            child.off("exit", onExit);
            resolve(match);
          }
        };
        const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
          clearTimeout(timer);
          child.stdout.off("data", onData);
          reject(
            new Error(
              `Child exited early (code=${code}, signal=${signal}).\nstdout: ${stdout}\nstderr: ${stderr}`,
            ),
          );
        };
        child.stdout.on("data", onData);
        child.once("exit", onExit);
      });

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    let sock: net.Socket | null = null;
    try {
      const portMatch = await waitForStdout(/PORT=(\d+)/);
      const port = Number(portMatch[1]);

      sock = net.createConnection({ host: "127.0.0.1", port });
      sock.on("error", () => {});
      await new Promise<void>((resolve) => sock!.once("connect", resolve));
      sock.write(
        `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
          `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );

      await waitForStdout(/UPGRADE_IN_FLIGHT/);

      // Drop TCP client BEFORE triggering server.close() via SIGTERM.
      sock.destroy();
      await new Promise((r) => setTimeout(r, 80));

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(
            new Error(`Child did not exit within 5s.\nstdout: ${stdout}\nstderr: ${stderr}`),
          );
        }, 5_000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        child.kill("SIGTERM");
      });

      expect(exitCode).toBe(0);
      expect(stdout).toContain("AFTER_CLOSE");
      expect(stdout).toContain("DISPOSED=true");
      expect(stderr).not.toContain("unsettled top-level await");

      const remainingTmp = (await readdir(childTmpDir)).filter((name) =>
        name.startsWith("ember-node-host-"),
      );
      expect(remainingTmp).toEqual([]);
    } finally {
      sock?.destroy();
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGKILL");
      }
    }
  }, 20_000);

  it("handleSignals: true detaches listeners on manual close() and survives duplicate SIGTERM mid-shutdown without WAL sidecars (C2-2)", async () => {
    // 1. Manual close() cleanly detaches both SIGTERM and SIGINT listeners.
    const termBefore = process.listenerCount("SIGTERM");
    const intBefore = process.listenerCount("SIGINT");
    const server = trackServer(
      await createNodeServer({
        port: 0,
        handleSignals: true,
        hostOptions: {
          autoMigrate: false,
          vars: { DISABLE_SSL: "1" },
        },
      }),
    );
    expect(process.listenerCount("SIGTERM")).toBe(termBefore + 1);
    expect(process.listenerCount("SIGINT")).toBe(intBefore + 1);

    activeServers.delete(server);
    await server.close();
    expect(process.listenerCount("SIGTERM")).toBe(termBefore);
    expect(process.listenerCount("SIGINT")).toBe(intBefore);

    // 2. Subprocess with handleSignals: true + file: DB + stalling WS survives duplicate SIGTERM 40ms apart.
    const dir = await createTempDir("ember-server-double-sigterm-");
    const dbPath = path.join(dir, "main.db");
    const searchDbPath = path.join(dir, "search.db");
    const indexPath = pathToFileURL(path.resolve(import.meta.dirname, "index.ts")).href;
    const childScript = path.join(dir, "run.mjs");

    await writeFile(
      childScript,
      `
import { createNodeServer } from ${JSON.stringify(indexPath)};

const server = await createNodeServer({
  port: 0,
  handleSignals: true,
  hostOptions: {
    databaseUrl: ${JSON.stringify(pathToFileURL(dbPath).href)},
    searchDatabaseUrl: ${JSON.stringify(pathToFileURL(searchDbPath).href)},
    vars: {
      SESSION_SECRET: "double-sigterm-secret",
      DISABLE_SSL: "1",
      EMBER_GUEST_SIGN_IN: "true",
    },
  },
});

const origDispose = server.host.dispose.bind(server.host);
server.host.dispose = async () => {
  await origDispose();
  process.stdout.write("HOST_DISPOSED=true\\n");
};

process.stdout.write("READY=" + server.url + "\\n");
`,
      "utf8",
    );

    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", childScript], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    let rawWsSock: net.Socket | null = null;
    try {
      const serverUrl = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Subprocess did not start.\nstdout: ${stdout}\nstderr: ${stderr}`));
        }, 15_000);
        const onData = (chunk: Buffer): void => {
          stdout += chunk.toString("utf8");
          const m = /READY=(http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
          if (m?.[1]) {
            clearTimeout(timer);
            child.stdout.off("data", onData);
            child.off("exit", onExit);
            resolve(m[1]);
          }
        };
        const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
          clearTimeout(timer);
          child.stdout.off("data", onData);
          reject(new Error(`Subprocess exited early code=${code} signal=${signal}\nstderr: ${stderr}`));
        };
        child.stdout.on("data", onData);
        child.once("exit", onExit);
      });
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });

      const cookie = await signInGuest(serverUrl, "SigUser");
      const roomId = await createRoom(serverUrl, cookie, "SigRoom");
      const port = Number(new URL(serverUrl).port);

      // Open a raw TCP WebSocket that never replies to Close frames, keeping close() in its 500ms grace window.
      rawWsSock = net.createConnection({ host: "127.0.0.1", port });
      rawWsSock.on("error", () => {});
      await new Promise<void>((resolve, reject) => {
        let buf = "";
        rawWsSock!.once("connect", () => {
          rawWsSock!.write(
            `GET /api/rooms/${roomId}/socket?visible=1&protocol=${ROOM_PROTOCOL} HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${port}\r\nOrigin: ${serverUrl}\r\nCookie: ${cookie}\r\n` +
              `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
              `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        const onData = (chunk: Buffer): void => {
          buf += chunk.toString("latin1");
          if (buf.includes("\r\n\r\n")) {
            rawWsSock!.off("data", onData);
            if (!buf.startsWith("HTTP/1.1 101")) {
              reject(new Error(`Expected 101 upgrade, got: ${buf.slice(0, 120)}`));
              return;
            }
            resolve();
          }
        };
        rawWsSock!.on("data", onData);
      });

      const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`Subprocess did not exit within 5s.\nstdout: ${stdout}\nstderr: ${stderr}`));
          }, 5_000);
          child.once("exit", (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
          });
          child.kill("SIGTERM");
          setTimeout(() => {
            if (child.exitCode === null) {
              child.kill("SIGTERM");
            }
          }, 40);
        },
      );

      expect(exitResult).toEqual({ code: 0, signal: null });
      expect(stdout).toContain("HOST_DISPOSED=true");

      const files = await readdir(dir);
      const sidecars = files.filter((f) => f.endsWith("-wal") || f.endsWith("-shm"));
      expect(sidecars).toEqual([]);
    } finally {
      rawWsSock?.destroy();
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGKILL");
      }
    }
  }, 25_000);
});

describe("cli", () => {
  it("parses environment variables accurately without leaking HOST into Worker vars", () => {
    const defaults = parseCliOptions({});
    expect(defaults.port).toBe(8787);
    expect(defaults.hostname).toBe("127.0.0.1");
    expect(defaults.hostOptions.databaseUrl).toBe(":memory:");
    expect(defaults.hostOptions.storageBackend).toBe("d1");
    expect(defaults.ephemeralSessionSecret).toBe(true);
    expect(defaults.hostOptions.vars?.["HOST"]).toBeUndefined();

    const custom = parseCliOptions({
      PORT: "0",
      HOST: "127.0.0.1",
      DB_URL: "file:/tmp/main.db",
      SEARCH_DB_URL: "file:/tmp/search.db",
      FILES_DIR: "/tmp/files",
      ASSETS_DIR: "/tmp/dist",
      SESSION_SECRET: "my-secret",
      CLIENT_IP_HEADER: "X-Real-IP",
      DISABLE_SSL: "1",
      EMBER_MODELS_URL: "",
      PUBLIC_ORIGIN: "https://chat.example.com/",
      TRUST_PROXY: "loopback, 10.0.0.0/8",
      DO_STATE_PATH: "/tmp/do-state.db",
    });
    expect(custom.port).toBe(0);
    expect(custom.hostname).toBe("127.0.0.1");
    expect(custom.assetsDir).toBe("/tmp/dist");
    expect(custom.ephemeralSessionSecret).toBe(false);
    expect(custom.publicOrigin).toBe("https://chat.example.com");
    expect(custom.trustProxy).toEqual(["loopback", "10.0.0.0/8"]);
    expect(custom.hostOptions.doStatePath).toBe("/tmp/do-state.db");
    expect(custom.hostOptions.databaseUrl).toBe("file:/tmp/main.db");
    expect(custom.hostOptions.searchDatabaseUrl).toBe("file:/tmp/search.db");
    expect(custom.hostOptions.filesDir).toBe("/tmp/files");
    expect(custom.hostOptions.vars?.["SESSION_SECRET"]).toBe("my-secret");
    expect(custom.hostOptions.vars?.["CLIENT_IP_HEADER"]).toBe("X-Real-IP");
    expect(custom.hostOptions.vars?.["DISABLE_SSL"]).toBe("1");
    expect(custom.hostOptions.vars?.["EMBER_MODELS_URL"]).toBe("");
    expect(custom.hostOptions.vars?.["HOST"]).toBeUndefined();

    expect(parseCliOptions({ TRUST_PROXY: "true" }).trustProxy).toBe(true);
    expect(parseCliOptions({ TRUST_PROXY: "false" }).trustProxy).toBe(false);
    expect(parseCliOptions({ TRUST_PROXY: "loopback" }).trustProxy).toBe("loopback");
    expect(parseCliOptions({ DO_STATE_PATH: "off" }).hostOptions.doStatePath).toBeNull();

    expect(() => parseCliOptions({ PORT: "not-a-port" })).toThrow(/Invalid PORT/i);
    expect(() => parseCliOptions({ PORT: "70000" })).toThrow(/Invalid PORT/i);
    expect(() => parseCliOptions({ STORAGE_BACKEND: "postgres" })).toThrow(/STORAGE_BACKEND/i);
    expect(() => parseCliOptions({ PUBLIC_ORIGIN: "https://chat.example.com/subpath" })).toThrow(
      /publicOrigin/i,
    );
    expect(() => parseCliOptions({ TRUST_PROXY: "not-a-cidr" })).toThrow(/trustProxy/i);
  });

  it("prints a setup link that sets Ember up once, and nothing after, leaving where Ember is deployed as it was", async () => {
    const token = "0123456789abcdef".repeat(4);
    const server = trackServer(
      await createNodeServer({ port: 0, hostOptions: { vars: { EMBER_SETUP_TOKEN: token } } }),
    );
    const printed = async (): Promise<string> => {
      const chunks: string[] = [];
      const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        chunks.push(String(chunk));
        return true;
      });
      try {
        await printSetupInstructions(server, token);
      } finally {
        write.mockRestore();
      }
      return chunks.join("");
    };

    const link = new URL(/Set up Ember at (\S+)/.exec(await printed())?.[1] ?? "");
    expect(link.hash).toBe(`#token=${token}`);
    const setUp = (): Promise<Response> =>
      fetch(new URL("/api/first_run", link), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ name: "Ada Lovelace", emailAddress: "ada@example.com", password: "12345678" }),
      });
    const created = await setUp();
    expect(created.status).toBe(201);
    expect((await setUp()).status).toBe(409);

    // A page at the server's own address tells Ember it's deployed there, which printing again, as a
    // restart does, leaves as it is: `/api/bootstrap` would have saved "localhost" in its place.
    await (await fetch(`${server.url}/api/bootstrap`)).json();
    expect(await printed()).toBe("");
    const cookie = created.headers.getSetCookie()[0]?.split(";")[0] ?? "";
    const settings = await fetch(`${server.url}/api/account`, { headers: { Cookie: cookie } });
    expect(await settings.json()).toMatchObject({ addresses: { deployed: new URL(server.url).host } });
  });

  it("spawns cli.ts subprocess, serves /up.json, and exits 0 cleanly on SIGTERM", async () => {
    const dir = await createTempDir("ember-cli-test-");
    const cliPath = path.resolve(import.meta.dirname, "cli.ts");
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath],
      {
        env: {
          ...process.env,
          PORT: "0",
          HOST: "127.0.0.1",
          DB_URL: pathToFileURL(path.join(dir, "main.db")).href,
          SEARCH_DB_URL: pathToFileURL(path.join(dir, "search.db")).href,
          SESSION_SECRET: "cli-test-secret",
          DISABLE_SSL: "1",
          EMBER_SETUP_TOKEN: "",
          EMBER_SETUP_PASSWORD: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    try {
      const listeningUrl = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`CLI failed to start within 15s.\nstdout: ${stdout}\nstderr: ${stderr}`));
        }, 15_000);

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+/);
          if (match) {
            clearTimeout(timer);
            resolve(match[0]);
          }
        });

        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          reject(
            new Error(
              `CLI exited prematurely (code=${code}, signal=${signal}).\nstdout: ${stdout}\nstderr: ${stderr}`,
            ),
          );
        });
      });

      const res = await fetch(`${listeningUrl}/up.json`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: "up" });

      const bootstrap = await fetch(`${listeningUrl}/api/bootstrap`);
      expect(await bootstrap.json()).toMatchObject({
        setup: "pending",
        setupAccess: "closed",
        host: { secretsLocation: "in the Node server's environment" },
      });
      expect(stdout).not.toContain("#token=");

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("CLI did not exit within 5s after SIGTERM"));
        }, 5_000);

        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });

        child.kill("SIGTERM");
      });

      expect(exitCode).toBe(0);
    } finally {
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGKILL");
      }
    }
  }, 25_000);

  it("rejects forged 101 upgrade responses with HTTP 500 and aborts orphaned NodeWebSockets on non-101 upgrade responses (R3-C2-4)", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    let unacceptedClientWs: InstanceType<typeof WebSocketPair>[0] | null = null;
    let unacceptedServerWs: InstanceType<typeof WebSocketPair>[1] | null = null;
    let unacceptedClose: { code: number; reason: string; wasClean: boolean } | null = null;

    let acceptedClientWs: InstanceType<typeof WebSocketPair>[0] | null = null;
    let acceptedServerWs: InstanceType<typeof WebSocketPair>[1] | null = null;
    let acceptedClose: { code: number; reason: string; wasClean: boolean } | null = null;

    class DummyDo extends DurableObject {}
    const mod: WorkerModule = {
      default: {
        fetch(req: Request): Response {
          const pathname = new URL(req.url).pathname;
          if (pathname === "/forged-101") {
            return new Response(null, {
              status: 101,
              webSocket: {} as unknown as WebSocket,
            } as ResponseInit);
          }
          if (pathname === "/bare-101") {
            const res = new Response("should-cancel", { status: 200 });
            Object.defineProperty(res, "status", { value: 101, configurable: true });
            return res;
          }
          if (pathname === "/non-101-unaccepted-ws") {
            const pair = new WebSocketPair();
            unacceptedClientWs = pair[0];
            unacceptedServerWs = pair[1];
            pair[1].accept();
            pair[1].addEventListener("close", (ev) => {
              const ce = ev as CloseEvent;
              unacceptedClose = { code: ce.code, reason: ce.reason, wasClean: ce.wasClean };
            });
            const res = new Response("forbidden-ws", { status: 403 });
            Object.defineProperty(res, "webSocket", { value: pair[0], configurable: true });
            return res;
          }
          if (pathname === "/non-101-accepted-ws") {
            const pair = new WebSocketPair();
            acceptedClientWs = pair[0];
            acceptedServerWs = pair[1];
            pair[0].accept();
            pair[1].accept();
            pair[1].addEventListener("close", (ev) => {
              const ce = ev as CloseEvent;
              acceptedClose = { code: ce.code, reason: ce.reason, wasClean: ce.wasClean };
            });
            const res = new Response("ok-with-ws", { status: 200 });
            Object.defineProperty(res, "webSocket", { value: pair[0], configurable: true });
            return res;
          }
          return new Response("healthy");
        },
      },
      ChatRoom: DummyDo,
      Workspace: DummyDo,
      SearchIndex: DummyDo,
      PasswordHasher: DummyDo,
      Unfurler: DummyDo,
      AppConnector: DummyDo,
      OutsideAi: DummyDo,
    };

    try {
      const server = trackServer(
        await createNodeServer({
          port: 0,
          hostOptions: {
            workerModule: mod,
            autoMigrate: false,
            syncSearchSqlBridge: false,
          },
        }),
      );

      const sendRawUpgrade = (targetPath: string): Promise<{ statusLine: string; raw: string }> =>
        new Promise((resolve, reject) => {
          const sock = net.createConnection({ host: "127.0.0.1", port: server.port });
          const chunks: Buffer[] = [];
          const timer = setTimeout(() => {
            sock.destroy();
            reject(new Error(`Raw upgrade timed out for ${targetPath}`));
          }, 4_000);
          sock.on("data", (chunk: Buffer) => chunks.push(chunk));
          sock.once("close", () => {
            clearTimeout(timer);
            const raw = Buffer.concat(chunks).toString("utf8");
            const firstLine = raw.split("\r\n", 1)[0] ?? "";
            resolve({ statusLine: firstLine, raw });
          });
          sock.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          sock.once("connect", () => {
            sock.write(
              `GET ${targetPath} HTTP/1.1\r\n` +
                `Host: 127.0.0.1:${server.port}\r\n` +
                `Upgrade: websocket\r\n` +
                `Connection: Upgrade\r\n` +
                `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
                `Sec-WebSocket-Version: 13\r\n\r\n`,
            );
          });
        });

      // 1. Forged 101 with plain {} webSocket must return 500, never raw HTTP/1.1 101.
      const forged = await sendRawUpgrade("/forged-101");
      expect(forged.statusLine).toBe("HTTP/1.1 500 Internal Server Error");
      expect(forged.raw).not.toContain("101 Switching Protocols");

      // 2. Bare 101 without webSocket must also return 500, never raw HTTP/1.1 101.
      const bare = await sendRawUpgrade("/bare-101");
      expect(bare.statusLine).toBe("HTTP/1.1 500 Internal Server Error");
      expect(bare.raw).not.toContain("101 Switching Protocols");

      // 3. Non-101 upgrade response with real unaccepted NodeWebSocket delivers 403 and aborts both ends.
      const non101Unaccepted = await sendRawUpgrade("/non-101-unaccepted-ws");
      expect(non101Unaccepted.statusLine).toBe("HTTP/1.1 403 Forbidden");
      expect(non101Unaccepted.raw).toContain("forbidden-ws");
      await new Promise((r) => setTimeout(r, 30));
      expect(unacceptedClientWs!.readyState).toBe(3);
      expect(unacceptedServerWs!.readyState).toBe(3);
      expect(unacceptedClose).toEqual({
        code: 1006,
        reason: "Upgrade aborted",
        wasClean: false,
      });

      // 4. Non-101 upgrade response with already-accepted NodeWebSocket delivers 200 and aborts both ends.
      const non101Accepted = await sendRawUpgrade("/non-101-accepted-ws");
      expect(non101Accepted.statusLine).toBe("HTTP/1.1 200 OK");
      expect(non101Accepted.raw).toContain("ok-with-ws");
      await new Promise((r) => setTimeout(r, 30));
      expect(acceptedClientWs!.readyState).toBe(3);
      expect(acceptedServerWs!.readyState).toBe(3);
      expect(acceptedClose).toEqual({
        code: 1006,
        reason: "Upgrade aborted",
        wasClean: false,
      });

      // 5. Server stays healthy for normal HTTP requests.
      const okRes = await fetch(`${server.url}/health`);
      expect(okRes.status).toBe(200);
      expect(await okRes.text()).toBe("healthy");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("answers an upgrade with the subprotocol the Worker picked, and none the client didn't offer", async () => {
    class DummyDo extends DurableObject {}
    const mod: WorkerModule = {
      default: {
        fetch(req: Request): Response {
          const pair = new WebSocketPair();
          pair[1].accept();
          const picked = new URL(req.url).searchParams.get("pick");
          return new Response(null, {
            status: 101,
            webSocket: pair[0],
            headers: picked === null ? {} : { "Sec-WebSocket-Protocol": picked },
          } as ResponseInit);
        },
      },
      ChatRoom: DummyDo,
      Workspace: DummyDo,
      SearchIndex: DummyDo,
      PasswordHasher: DummyDo,
      Unfurler: DummyDo,
      AppConnector: DummyDo,
      OutsideAi: DummyDo,
    };
    const server = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: { workerModule: mod, autoMigrate: false, syncSearchSqlBridge: false },
      }),
    );

    // The Worker picks the second protocol offered, which the client is told.
    const ws = new WsClient(`ws://127.0.0.1:${server.port}/socket?pick=v2`, ["v1", "v2"]);
    activeSockets.add(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    expect(ws.protocol).toBe("v2");

    // One it picks from outside the offer isn't sent, and with none picked, none is.
    const upgradeHead = (target: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port: server.port });
        let raw = "";
        sock.on("data", (chunk: Buffer) => {
          raw += chunk.toString("latin1");
          if (raw.includes("\r\n\r\n")) {
            sock.destroy();
            resolve(raw.slice(0, raw.indexOf("\r\n\r\n")));
          }
        });
        sock.once("error", reject);
        sock.once("connect", () => {
          sock.write(
            `GET ${target} HTTP/1.1\r\n` +
              `Host: 127.0.0.1:${server.port}\r\n` +
              `Upgrade: websocket\r\n` +
              `Connection: Upgrade\r\n` +
              `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
              `Sec-WebSocket-Version: 13\r\n` +
              `Sec-WebSocket-Protocol: v1, v2\r\n\r\n`,
          );
        });
      });
    for (const target of ["/socket?pick=v9", "/socket"]) {
      const head = await upgradeHead(target);
      expect(head).toMatch(/^HTTP\/1\.1 101 /);
      expect(head.toLowerCase()).not.toContain("sec-websocket-protocol");
    }
  });

  it("rejects already-accepted, hibernated, or bridged clientWs with HTTP 500 prior to handleUpgrade without uncaught ws errors or killing active peers, aborts unaccepted sockets when upgrade headers throw, and preserves closedAtOnce(4004) (R5-C2-1)", async () => {
    const uncaught: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUncaught = (err: unknown): void => {
      uncaught.push(err);
    };
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUnhandled);

    const acceptedPairs: Array<{
      client: InstanceType<typeof WebSocketPair>[0];
      server: InstanceType<typeof WebSocketPair>[1];
      close: { code: number; reason: string; wasClean: boolean } | null;
    }> = [];
    let hibernatedClient: InstanceType<typeof WebSocketPair>[0] | null = null;
    let hibernatedServer: InstanceType<typeof WebSocketPair>[1] | null = null;
    let sharedBridgedClient: InstanceType<typeof WebSocketPair>[0] | null = null;
    let headerThrowClient: InstanceType<typeof WebSocketPair>[0] | null = null;
    let headerThrowServer: InstanceType<typeof WebSocketPair>[1] | null = null;
    let headerThrowClose: { code: number; reason: string; wasClean: boolean } | null = null;

    class HibernatingUpgradeDo extends DurableObject {
      override fetch(): Response {
        const pair = new WebSocketPair();
        hibernatedClient = pair[0];
        hibernatedServer = pair[1];
        pair[1].accept();
        this.ctx.acceptWebSocket(pair[0], ["hibernated-client"]);
        return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
      }
    }

    const mod: WorkerModule = {
      default: {
        fetch(req: Request, env): Response | Promise<Response> {
          const pathname = new URL(req.url).pathname;
          if (pathname === "/already-accepted") {
            const pair = new WebSocketPair();
            const record: {
              client: InstanceType<typeof WebSocketPair>[0];
              server: InstanceType<typeof WebSocketPair>[1];
              close: { code: number; reason: string; wasClean: boolean } | null;
            } = { client: pair[0], server: pair[1], close: null };
            acceptedPairs.push(record);
            pair[0].accept();
            pair[1].accept();
            pair[1].addEventListener("close", (ev) => {
              const ce = ev as CloseEvent;
              record.close = { code: ce.code, reason: ce.reason, wasClean: ce.wasClean };
            });
            return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
          }
          if (pathname === "/already-hibernated") {
            return env.WORKSPACE.getByName("r5-c2-1-hib").fetch(req);
          }
          if (pathname === "/reuse-first") {
            const pair = new WebSocketPair();
            sharedBridgedClient = pair[0];
            pair[1].accept();
            pair[1].addEventListener("message", (ev) => {
              pair[1].send(`client1-echo:${String(ev.data)}`);
            });
            return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
          }
          if (pathname === "/reuse-second") {
            return new Response(null, {
              status: 101,
              webSocket: sharedBridgedClient!,
            } as ResponseInit);
          }
          if (pathname === "/headers-throw") {
            const pair = new WebSocketPair();
            headerThrowClient = pair[0];
            headerThrowServer = pair[1];
            pair[1].accept();
            pair[1].addEventListener("close", (ev) => {
              const ce = ev as CloseEvent;
              headerThrowClose = { code: ce.code, reason: ce.reason, wasClean: ce.wasClean };
            });
            const res = new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
            Object.defineProperty(res, "headers", {
              get() {
                throw new Error("boom-upgrade-headers");
              },
              configurable: true,
            });
            return res;
          }
          if (pathname === "/closed-at-once") {
            const pair = new WebSocketPair();
            pair[1].accept();
            pair[1].close(4004, "closed-at-once");
            return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
          }
          return new Response("healthy");
        },
      },
      ChatRoom: HibernatingUpgradeDo,
      Workspace: HibernatingUpgradeDo,
      SearchIndex: HibernatingUpgradeDo,
      PasswordHasher: HibernatingUpgradeDo,
      Unfurler: HibernatingUpgradeDo,
      AppConnector: HibernatingUpgradeDo,
      OutsideAi: HibernatingUpgradeDo,
    };

    try {
      const server = trackServer(
        await createNodeServer({
          port: 0,
          hostOptions: {
            workerModule: mod,
            autoMigrate: false,
            syncSearchSqlBridge: false,
          },
        }),
      );

      // Unmasked client WS text frame ("hello") triggers WS_ERR_EXPECTED_MASK if fed to ws._receiver.
      const unmaskedFrame = Buffer.from([0x81, 0x05, ...Buffer.from("hello", "utf8")]);

      const sendRawUpgrade = (
        targetPath: string,
        headBytes?: Buffer,
      ): Promise<{ statusLine: string; raw: string }> =>
        new Promise((resolve, reject) => {
          const sock = net.createConnection({ host: "127.0.0.1", port: server.port });
          const chunks: Buffer[] = [];
          const timer = setTimeout(() => {
            sock.destroy();
            reject(new Error(`Raw upgrade timed out for ${targetPath}`));
          }, 4_000);
          sock.on("data", (chunk: Buffer) => chunks.push(chunk));
          sock.once("close", () => {
            clearTimeout(timer);
            const raw = Buffer.concat(chunks).toString("utf8");
            const firstLine = raw.split("\r\n", 1)[0] ?? "";
            resolve({ statusLine: firstLine, raw });
          });
          sock.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          sock.once("connect", () => {
            const reqHead = Buffer.from(
              `GET ${targetPath} HTTP/1.1\r\n` +
                `Host: 127.0.0.1:${server.port}\r\n` +
                `Upgrade: websocket\r\n` +
                `Connection: Upgrade\r\n` +
                `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
                `Sec-WebSocket-Version: 13\r\n\r\n`,
              "utf8",
            );
            sock.write(headBytes ? Buffer.concat([reqHead, headBytes]) : reqHead);
          });
        });

      // 1. Already-accepted clientWs (empty head & malformed unmasked WS frame in head) -> 500, never 101, 0 uncaught.
      const acceptedNoHead = await sendRawUpgrade("/already-accepted");
      expect(acceptedNoHead.statusLine).toBe("HTTP/1.1 500 Internal Server Error");
      expect(acceptedNoHead.raw).not.toContain("101 Switching Protocols");

      const acceptedBadHead = await sendRawUpgrade("/already-accepted", unmaskedFrame);
      expect(acceptedBadHead.statusLine).toBe("HTTP/1.1 500 Internal Server Error");
      expect(acceptedBadHead.raw).not.toContain("101 Switching Protocols");

      await new Promise((r) => setTimeout(r, 30));
      expect(acceptedPairs).toHaveLength(2);
      for (const pair of acceptedPairs) {
        expect(pair.client.readyState).toBe(3);
        expect(pair.server.readyState).toBe(3);
        expect(pair.close).toEqual({ code: 1006, reason: "Upgrade aborted", wasClean: false });
      }

      // 2. Already-hibernated clientWs with malformed TCP head -> 500, never 101, 0 uncaught, orphaned pair aborted.
      const hibBadHead = await sendRawUpgrade("/already-hibernated", unmaskedFrame);
      expect(hibBadHead.statusLine).toBe("HTTP/1.1 500 Internal Server Error");
      expect(hibBadHead.raw).not.toContain("101 Switching Protocols");
      await new Promise((r) => setTimeout(r, 30));
      expect(hibernatedClient!.readyState).toBe(3);
      expect(hibernatedServer!.readyState).toBe(3);

      // 3. Already-bridged clientWs reuse -> 500, never 101, 0 uncaught, AND Client 1 remains alive & echoing.
      const client1 = new WsClient(`${server.url.replace("http://", "ws://")}/reuse-first`);
      activeSockets.add(client1);
      let client1Closed = false;
      client1.on("close", () => {
        client1Closed = true;
      });
      await new Promise<void>((resolve, reject) => {
        client1.once("open", () => resolve());
        client1.once("error", reject);
      });

      const echoBefore = await new Promise<string>((resolve, reject) => {
        client1.once("message", (data) => resolve(data.toString()));
        client1.once("error", reject);
        client1.send("before-reuse");
      });
      expect(echoBefore).toBe("client1-echo:before-reuse");

      const reuseNoHead = await sendRawUpgrade("/reuse-second");
      expect(reuseNoHead.statusLine).toBe("HTTP/1.1 500 Internal Server Error");
      expect(reuseNoHead.raw).not.toContain("101 Switching Protocols");

      const reuseBadHead = await sendRawUpgrade("/reuse-second", unmaskedFrame);
      expect(reuseBadHead.statusLine).toBe("HTTP/1.1 500 Internal Server Error");
      expect(reuseBadHead.raw).not.toContain("101 Switching Protocols");

      // Plain HTTP returning already-bridged clientWs must also return 400 without killing Client 1.
      const plainReuseRes = await fetch(`${server.url}/reuse-second`);
      expect(plainReuseRes.status).toBe(400);

      await new Promise((r) => setTimeout(r, 30));
      expect(client1Closed).toBe(false);
      expect(client1.readyState).toBe(WsClient.OPEN);

      const echoAfter = await new Promise<string>((resolve, reject) => {
        client1.once("message", (data) => resolve(data.toString()));
        client1.once("error", reject);
        client1.send("after-reuse");
      });
      expect(echoAfter).toBe("client1-echo:after-reuse");
      client1.close(1000, "done");

      // 4. extractExtraUpgradeHeaders throw aborts unaccepted clientWs cleanly and responds with 500.
      const headerThrowRes = await sendRawUpgrade("/headers-throw");
      expect(headerThrowRes.statusLine).toBe("HTTP/1.1 500 Internal Server Error");
      expect(headerThrowRes.raw).not.toContain("101 Switching Protocols");
      await new Promise((r) => setTimeout(r, 30));
      expect(headerThrowClient!.readyState).toBe(3);
      expect(headerThrowServer!.readyState).toBe(3);
      expect(headerThrowClose).toEqual({ code: 1006, reason: "Upgrade aborted", wasClean: false });

      // 5. SEAM-1 closedAtOnce(4004) continues to upgrade cleanly and deliver close code 4004.
      const closedAtOnce = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
        const ws = new WsClient(`${server.url.replace("http://", "ws://")}/closed-at-once`);
        activeSockets.add(ws);
        ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
        ws.once("error", reject);
      });
      expect(closedAtOnce).toEqual({ code: 4004, reason: "closed-at-once" });

      await new Promise((r) => setTimeout(r, 30));
      expect(uncaught).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("reverse proxy HTTPS origin & client IP trust", () => {
  it("validates publicOrigin and trustProxy eagerly in createNodeServer", async () => {
    await expect(
      createNodeServer({ port: 0, publicOrigin: "ftp://chat.example.com" }),
    ).rejects.toThrow(/publicOrigin/i);
    await expect(
      createNodeServer({ port: 0, publicOrigin: "https://chat.example.com/subpath" }),
    ).rejects.toThrow(/publicOrigin/i);
    await expect(
      createNodeServer({ port: 0, publicOrigin: "https://user:pass@chat.example.com" }),
    ).rejects.toThrow(/publicOrigin/i);
    await expect(
      createNodeServer({ port: 0, trustProxy: ["not-an-ip"] }),
    ).rejects.toThrow(/trustProxy/i);
    await expect(
      createNodeServer({ port: 0, trustProxy: ["10.0.0.0/33"] }),
    ).rejects.toThrow(/trustProxy/i);
  });

  it("answers only at localhost without a public origin, whatever host a request names", async () => {
    // Without publicOrigin, Ember's address is the host a request names: what its emailed links point
    // to, and, at localhost, where it counts itself on this computer. The page's policy shows it.
    const assetsDir = await createAssetsFixture();
    const server = trackServer(
      await createNodeServer({ port: 0, assetsDir, hostOptions: { vars: { DISABLE_SSL: "1" } } }),
    );
    const requestAt = (host: string, target = "/") =>
      sendRawTcp(server.port, `GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);

    for (const host of [`localhost:${server.port}`, `127.0.0.1:${server.port}`, `[::1]:${server.port}`, `ember.localhost:${server.port}`]) {
      const atLocalhost = await requestAt(host);
      expect(atLocalhost.statusLine).toMatch(/^HTTP\/1\.1 200 /);
      expect(atLocalhost.raw).toContain(`ws://${host}`);
    }

    const misdirected = [
      await requestAt("attacker.example"),
      await requestAt(`attacker.example:${server.port}`),
      await requestAt("127.0.0.1.attacker.example"),
      await requestAt(`127.0.0.1:${server.port}`, "http://attacker.example/"),
      await sendRawTcp(
        server.port,
        "GET /api/socket HTTP/1.1\r\nHost: attacker.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      ),
    ];
    for (const answer of misdirected) {
      expect(answer.statusLine).toMatch(/^HTTP\/1\.1 421 /);
      expect(answer.raw).toContain("PUBLIC_ORIGIN");
    }

    // Nor can a trusted proxy name another host for it.
    const proxied = trackServer(
      await createNodeServer({ port: 0, assetsDir, trustProxy: "loopback", hostOptions: { vars: { DISABLE_SSL: "1" } } }),
    );
    for (const headers of [{ "X-Forwarded-Host": "attacker.example" }, { Forwarded: 'host="attacker.example"' }]) {
      const forwarded = await fetch(`${proxied.url}/`, { headers });
      expect(forwarded.status).toBe(421);
      await forwarded.body?.cancel();
    }
  });

  it("needs a public origin to listen anywhere but loopback, and then answers at it whatever host a request names", async () => {
    for (const hostname of ["0.0.0.0", "::", "192.0.2.1"]) {
      await expect(createNodeServer({ port: 0, hostname })).rejects.toThrow(/PUBLIC_ORIGIN/);
    }
    trackServer(await createNodeServer({ port: 0, hostname: "localhost" }));

    const assetsDir = await createAssetsFixture();
    const server = trackServer(
      await createNodeServer({ port: 0, hostname: "0.0.0.0", assetsDir, publicOrigin: "https://chat.example.com" }),
    );
    const forged = await sendRawTcp(
      server.port,
      "GET / HTTP/1.1\r\nHost: attacker.example\r\nConnection: close\r\n\r\n",
    );
    expect(forged.statusLine).toMatch(/^HTTP\/1\.1 200 /);
    expect(forged.raw).toContain("wss://chat.example.com");
    expect(forged.raw).not.toContain("attacker.example");
  });

  it("serves Ember over HTTP and WebSockets behind a TLS reverse proxy via publicOrigin without DISABLE_SSL", async () => {
    const assetsDir = await createAssetsFixture();
    const server = trackServer(
      await createNodeServer({
        port: 0,
        assetsDir,
        publicOrigin: "https://chat.example.com",
        hostOptions: {
          vars: { EMBER_GUEST_SIGN_IN: "true" },
        },
      }),
    );

    // 1. Root page returns 200 (NO redirect loop), sets HSTS, and builds wss://chat.example.com CSP.
    const rootRes = await fetch(`${server.url}/`, { redirect: "manual" });
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("strict-transport-security")).toContain("max-age=");
    expect(rootRes.headers.get("content-security-policy") ?? "").toContain(
      "wss://chat.example.com",
    );
    await rootRes.text();

    // 2. Mutation with Origin: https://chat.example.com succeeds and issues a Secure __Host- cookie.
    const signInRes = await fetch(`${server.url}/api/session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://chat.example.com",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ name: "ProxyGuest" }),
    });
    expect(signInRes.status).toBe(201);
    const setCookie = signInRes.headers.getSetCookie().join("; ");
    expect(setCookie).toContain("__Host-session_token=");
    expect(setCookie).toContain("Secure");
    const cookie = extractSessionCookie(signInRes);

    // Cross-origin POST is rejected with Ember's 422 CSRF status.
    const badOriginPost = await fetch(`${server.url}/api/rooms`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://chat.example.com",
        Cookie: cookie,
      },
      body: JSON.stringify({ name: "blocked", kind: "open" }),
    });
    expect(badOriginPost.status).toBe(422);
    await badOriginPost.body?.cancel();

    const roomRes = await fetch(`${server.url}/api/rooms`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://chat.example.com",
        "Sec-Fetch-Site": "same-origin",
        Cookie: cookie,
      },
      body: JSON.stringify({ name: "tls-room", kind: "open" }),
    });
    expect(roomRes.status).toBe(201);
    const { room } = (await roomRes.json()) as { room: { id: string } };

    // 3. WebSocket upgrade succeeds with Origin: https://chat.example.com and rejects http:// mismatch.
    const rejectedWs = await expectRejectedWs(
      `ws://127.0.0.1:${server.port}/api/rooms/${room.id}/socket?visible=1&protocol=${ROOM_PROTOCOL}`,
      {
        Origin: "http://chat.example.com",
        Cookie: cookie,
      },
    );
    expect(rejectedWs.statusCode).toBe(404);

    const liveWs = await openLiveWs(
      `ws://127.0.0.1:${server.port}/api/rooms/${room.id}/socket?visible=1&protocol=${ROOM_PROTOCOL}`,
      {
        Origin: "https://chat.example.com",
        Cookie: cookie,
      },
    );
    const welcome = await liveWs.nextJson((m) => m["type"] === "welcome");
    expect(welcome["type"]).toBe("welcome");
    liveWs.ws.close(1000, "done");
  });

  it("honors X-Forwarded-Proto/Host and RFC 7239 Forwarded only from trusted proxies (HTTP and WebSockets) and rejects invalid forwarded values", async () => {
    const assetsDir = await createAssetsFixture();

    // 1. Default trustProxy (false): an untrusted direct client's X-Forwarded-Proto and X-Forwarded-Host
    //    change nothing, so Ember stays at the host the request names, over plain HTTP.
    const untrustedServer = trackServer(
      await createNodeServer({
        port: 0,
        assetsDir,
      }),
    );
    const rawDirect = await sendRawTcp(
      untrustedServer.port,
      [
        "GET / HTTP/1.1",
        `Host: localhost:${untrustedServer.port}`,
        "X-Forwarded-Proto: https",
        "X-Forwarded-Host: chat.example.com",
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
    expect(rawDirect.statusLine).toMatch(/^HTTP\/1\.1 200 /);
    expect(rawDirect.raw).toContain(`ws://localhost:${untrustedServer.port}`);
    expect(rawDirect.raw).not.toContain("chat.example.com");

    // 2. Trusted loopback proxy without DISABLE_SSL: X-Forwarded-Proto + X-Forwarded-Host and RFC 7239 Forwarded
    //    drive https:// URLs for both HTTP and WebSocket upgrades, at a host Ember answers at without a
    //    public origin (any other is refused, as the test above shows).
    const proxyServer = trackServer(
      await createNodeServer({
        port: 0,
        assetsDir,
        trustProxy: "loopback",
        hostOptions: {
          vars: { EMBER_GUEST_SIGN_IN: "true" },
        },
      }),
    );

    const xfpRes = await fetch(`${proxyServer.url}/`, {
      redirect: "manual",
      headers: {
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "ember.localhost",
      },
    });
    expect(xfpRes.status).toBe(200);
    expect(xfpRes.headers.get("content-security-policy") ?? "").toContain(
      "wss://ember.localhost",
    );
    await xfpRes.text();

    const rfcRes = await fetch(`${proxyServer.url}/`, {
      redirect: "manual",
      headers: {
        Forwarded: 'for=203.0.113.42;proto=https;host="rfc.localhost"',
      },
    });
    expect(rfcRes.status).toBe(200);
    expect(rfcRes.headers.get("content-security-policy") ?? "").toContain(
      "wss://rfc.localhost",
    );
    await rfcRes.text();

    // Invalid X-Forwarded-Proto from trusted proxy returns 400 Bad Request.
    const invalidProto = await fetch(`${proxyServer.url}/`, {
      headers: { "X-Forwarded-Proto": "javascript" },
    });
    expect(invalidProto.status).toBe(400);
    await invalidProto.body?.cancel();

    // Sign in and open a WebSocket via Forwarded headers without DISABLE_SSL.
    const signIn = await fetch(`${proxyServer.url}/api/session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://ember.localhost",
        "Sec-Fetch-Site": "same-origin",
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "ember.localhost",
      },
      body: JSON.stringify({ name: "XfpGuest" }),
    });
    expect(signIn.status).toBe(201);
    const cookie = extractSessionCookie(signIn);

    const roomRes = await fetch(`${proxyServer.url}/api/rooms`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://ember.localhost",
        "Sec-Fetch-Site": "same-origin",
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "ember.localhost",
        Cookie: cookie,
      },
      body: JSON.stringify({ name: "xfp-room", kind: "open" }),
    });
    expect(roomRes.status).toBe(201);
    const { room } = (await roomRes.json()) as { room: { id: string } };

    const ws = await openLiveWs(
      `ws://127.0.0.1:${proxyServer.port}/api/rooms/${room.id}/socket?visible=1&protocol=${ROOM_PROTOCOL}`,
      {
        Origin: "https://ember.localhost",
        Cookie: cookie,
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "ember.localhost",
      },
    );
    const welcome = await ws.nextJson((m) => m["type"] === "welcome");
    expect(welcome["type"]).toBe("welcome");
    ws.ws.close(1000, "done");
  });

  it("blocks direct-client IP spoofing by default, populates peer remoteAddress instead of unknown, and walks trusted proxy hops right-to-left", async () => {
    // 1. Real Ember sign-in rate limit: with default trustProxy: false, rotating CF-Connecting-IP
    //    and X-Forwarded-For CANNOT bypass the 10-attempt sign-in limit (buckets by socket peer 127.0.0.1).
    const setupToken = "c".repeat(64);
    const rateLimitServer = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: {
          vars: { DISABLE_SSL: "1", EMBER_SETUP_TOKEN: setupToken },
        },
      }),
    );

    const setupRes = await fetch(`${rateLimitServer.url}/api/first_run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: rateLimitServer.url,
        "Sec-Fetch-Site": "same-origin",
        Authorization: `Bearer ${setupToken}`,
      },
      body: JSON.stringify({
        name: "Ada",
        emailAddress: "ada@example.com",
        password: "correct horse battery staple",
      }),
    });
    expect(setupRes.status).toBe(201);
    await setupRes.body?.cancel();

    for (let i = 0; i < 10; i += 1) {
      const res = await fetch(`${rateLimitServer.url}/api/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: rateLimitServer.url,
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": `198.51.100.${i + 1}`,
          "X-Forwarded-For": `203.0.113.${i + 1}`,
        },
        body: JSON.stringify({
          emailAddress: "ada@example.com",
          password: i === 0 ? "wrong-password" : "",
        }),
      });
      expect(res.status, `attempt ${i + 1}`).toBe(401);
      await res.body?.cancel();
    }

    const eleventh = await fetch(`${rateLimitServer.url}/api/session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: rateLimitServer.url,
        "Sec-Fetch-Site": "same-origin",
        "CF-Connecting-IP": "198.51.100.250",
        "X-Forwarded-For": "203.0.113.250",
      },
      body: JSON.stringify({ emailAddress: "ada@example.com", password: "" }),
    });
    expect(eleventh.status).toBe(429);
    await eleventh.body?.cancel();

    // 2. Echo worker tests exact header sanitization, peer IP population, CIDR matching,
    //    and right-to-left hop resolution (defeating both XFF prepending and forged CF-Connecting-IP).
    class EchoDo extends DurableObject {}
    const echoWorker: WorkerModule = {
      default: {
        fetch(request) {
          return Response.json({
            url: request.url,
            cfConnectingIp: request.headers.get("cf-connecting-ip"),
            xff: request.headers.get("x-forwarded-for"),
            xfp: request.headers.get("x-forwarded-proto"),
            xfh: request.headers.get("x-forwarded-host"),
            forwarded: request.headers.get("forwarded"),
            customIp: request.headers.get("x-real-ip"),
          });
        },
      },
      ChatRoom: EchoDo,
      Workspace: EchoDo,
      SearchIndex: EchoDo,
      PasswordHasher: EchoDo,
      Unfurler: EchoDo,
      AppConnector: EchoDo,
      OutsideAi: EchoDo,
    };

    // 2a. Untrusted direct client (trustProxy: false + CLIENT_IP_HEADER: "X-Real-IP"):
    //     strips all forwarded headers and populates X-Real-IP with socket peer 127.0.0.1.
    const untrustedEcho = trackServer(
      await createNodeServer({
        port: 0,
        hostOptions: {
          workerModule: echoWorker,
          autoMigrate: false,
          syncSearchSqlBridge: false,
          vars: { CLIENT_IP_HEADER: "X-Real-IP" },
        },
      }),
    );
    const untrustedBody = (await (
      await fetch(`${untrustedEcho.url}/echo`, {
        headers: {
          "CF-Connecting-IP": "1.2.3.4",
          "X-Forwarded-For": "5.6.7.8",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-Host": "evil.example",
          Forwarded: "for=9.9.9.9;proto=https",
          "X-Real-IP": "8.8.8.8",
        },
      })
    ).json()) as Record<string, string | null>;
    expect(untrustedBody).toEqual({
      url: `${untrustedEcho.url}/echo`,
      cfConnectingIp: null,
      xff: null,
      xfp: null,
      xfh: null,
      forwarded: null,
      customIp: "127.0.0.1",
    });

    // 2b. Non-matching CIDR trustProxy treats 127.0.0.1 as untrusted and overwrites CF-Connecting-IP with 127.0.0.1.
    const nonMatchingCidr = trackServer(
      await createNodeServer({
        port: 0,
        trustProxy: ["10.0.0.0/8"],
        hostOptions: {
          workerModule: echoWorker,
          autoMigrate: false,
          syncSearchSqlBridge: false,
        },
      }),
    );
    const nonMatchBody = (await (
      await fetch(`${nonMatchingCidr.url}/echo`, {
        headers: { "CF-Connecting-IP": "1.2.3.4", "X-Forwarded-For": "203.0.113.5" },
      })
    ).json()) as Record<string, string | null>;
    expect(nonMatchBody["cfConnectingIp"]).toBe("127.0.0.1");
    expect(nonMatchBody["xff"]).toBeNull();

    // 2c. Trusted CIDR chain ["127.0.0.0/8", "10.0.0.0/8"]:
    //     walks X-Forwarded-For right-to-left, skips trusted hops 127.0.0.1 & 10.0.0.5,
    //     selects real client 203.0.113.9, and overrides spoofed CF-Connecting-IP: 9.9.9.9!
    //     The forwarded hosts below are localhost names, the only ones Ember answers at without a public origin.
    const trustedCidr = trackServer(
      await createNodeServer({
        port: 0,
        trustProxy: ["127.0.0.0/8", "10.0.0.0/8"],
        hostOptions: {
          workerModule: echoWorker,
          autoMigrate: false,
          syncSearchSqlBridge: false,
        },
      }),
    );

    const xffWalk = (await (
      await fetch(`${trustedCidr.url}/echo`, {
        headers: {
          "CF-Connecting-IP": "9.9.9.9",
          "X-Forwarded-For": "6.6.6.6, 203.0.113.9, 10.0.0.5, 127.0.0.1",
        },
      })
    ).json()) as Record<string, string | null>;
    expect(xffWalk["cfConnectingIp"]).toBe("203.0.113.9");

    // RFC 7239 Forwarded with bracketed IPv6 + port also walks right-to-left.
    const fwdWalk = (await (
      await fetch(`${trustedCidr.url}/echo`, {
        headers: {
          Forwarded: 'for=6.6.6.6, for="[2001:db8::42]:443", for=10.0.0.9, for=127.0.0.1',
        },
      })
    ).json()) as Record<string, string | null>;
    expect(fwdWalk["cfConnectingIp"]).toBe("2001:db8::42");

    // Trusted proxy sending no forwarded IP headers falls back to socket peer 127.0.0.1 (never null/"unknown").
    const noFwd = (await (await fetch(`${trustedCidr.url}/echo`)).json()) as Record<
      string,
      string | null
    >;
    expect(noFwd["cfConnectingIp"]).toBe("127.0.0.1");

    // Fail closed when any hop before reaching an untrusted client IP cannot be parsed (`for=unknown`,
    // malformed XFF, or trailing Forwarded element missing `for`) — never cross into client-prepended
    // entries or fall back to client-forged CF-Connecting-IP.
    const unknownHop = (await (
      await fetch(`${trustedCidr.url}/echo`, {
        headers: {
          "CF-Connecting-IP": "9.9.9.9",
          Forwarded: "for=198.51.100.7, for=unknown",
        },
      })
    ).json()) as Record<string, string | null>;
    expect(unknownHop["cfConnectingIp"]).toBe("127.0.0.1");

    const missingTrailingFor = (await (
      await fetch(`${trustedCidr.url}/echo`, {
        headers: {
          "CF-Connecting-IP": "9.9.9.9",
          Forwarded: "for=198.51.100.7, proto=https;host=chat.localhost",
        },
      })
    ).json()) as Record<string, string | null>;
    expect(missingTrailingFor["cfConnectingIp"]).toBe("127.0.0.1");

    const invalidXffHop = (await (
      await fetch(`${trustedCidr.url}/echo`, {
        headers: {
          "CF-Connecting-IP": "9.9.9.9",
          "X-Forwarded-For": "198.51.100.7, not-an-ip",
        },
      })
    ).json()) as Record<string, string | null>;
    expect(invalidXffHop["cfConnectingIp"]).toBe("127.0.0.1");

    // Multi-element Forwarded where proto & host appear on a later trusted element (not element 0)
    // still resolves the https:// origin accurately.
    const laterForwardedElem = (await (
      await fetch(`${trustedCidr.url}/echo`, {
        headers: {
          Forwarded: "for=203.0.113.9, for=10.0.0.5;proto=https;host=chat.localhost",
        },
      })
    ).json()) as Record<string, string | null>;
    expect(laterForwardedElem["url"]).toBe("https://chat.localhost/echo");
    expect(laterForwardedElem["cfConnectingIp"]).toBe("203.0.113.9");

    // 2-hop trusted chain ["127.0.0.0/8", "10.0.0.0/8"]:
    // - RFC 7239 Forwarded binds `for` to `proto`/`host` per hop, so the verified outer edge element
    //   resolves https://edge.localhost while ignoring any client-prepended 3rd element.
    const twoHopForwarded = (await (
      await fetch(`${trustedCidr.url}/echo`, {
        headers: {
          Forwarded:
            "proto=http;host=evil.localhost, for=203.0.113.9;proto=https;host=edge.localhost, for=10.0.0.5;proto=http;host=internal.localhost",
        },
      })
    ).json()) as Record<string, string | null>;
    expect(twoHopForwarded["url"]).toBe("https://edge.localhost/echo");
    expect(twoHopForwarded["cfConnectingIp"]).toBe("203.0.113.9");

    // - X-Forwarded-Proto/Host do NOT infer provenance from X-Forwarded-For hop count; even with
    //   2 XFF hops, a client-prepended X-Forwarded-Host cannot be selected over the direct peer's entry.
    const twoHopXForwarded = (await (
      await fetch(`${trustedCidr.url}/echo`, {
        headers: {
          "X-Forwarded-For": "203.0.113.9, 10.0.0.5",
          "X-Forwarded-Proto": "https, http",
          "X-Forwarded-Host": "evil.localhost, chat.localhost",
        },
      })
    ).json()) as Record<string, string | null>;
    expect(twoHopXForwarded["url"]).toBe("http://chat.localhost/echo");
    expect(twoHopXForwarded["cfConnectingIp"]).toBe("203.0.113.9");

    // Single trusted loopback proxy appending forwarded values: client-prepended proto/host
    // cannot spoof https:// or hijack the host origin.
    const loopbackOnlyEcho = trackServer(
      await createNodeServer({
        port: 0,
        trustProxy: "loopback",
        hostOptions: {
          workerModule: echoWorker,
          autoMigrate: false,
          syncSearchSqlBridge: false,
        },
      }),
    );
    const spoofedXForwarded = (await (
      await fetch(`${loopbackOnlyEcho.url}/echo`, {
        headers: {
          "X-Forwarded-For": "203.0.113.9",
          "X-Forwarded-Proto": "https, http",
          "X-Forwarded-Host": "evil.localhost, chat.localhost",
        },
      })
    ).json()) as Record<string, string | null>;
    expect(spoofedXForwarded["url"]).toBe("http://chat.localhost/echo");

    const spoofedRfcForwarded = (await (
      await fetch(`${loopbackOnlyEcho.url}/echo`, {
        headers: {
          Forwarded: "proto=https;host=evil.localhost, for=203.0.113.9;proto=http;host=chat.localhost",
        },
      })
    ).json()) as Record<string, string | null>;
    expect(spoofedRfcForwarded["url"]).toBe("http://chat.localhost/echo");

    const loopbackLaterElem = (await (
      await fetch(`${loopbackOnlyEcho.url}/echo`, {
        headers: {
          Forwarded: "for=203.0.113.9, for=10.0.0.5;proto=https;host=chat.localhost",
        },
      })
    ).json()) as Record<string, string | null>;
    expect(loopbackLaterElem["url"]).toBe("https://chat.localhost/echo");

    // Unterminated quote in client-supplied Forwarded prefix is rejected with 400 (never merges
    // proxy-appended element into client's forged host/proto/for).
    const unbalancedQuote = await fetch(`${loopbackOnlyEcho.url}/echo`, {
      headers: {
        Forwarded:
          'for=198.51.100.7;proto=https;host=evil.localhost;x=", for=203.0.113.9;proto=http;host=chat.localhost',
      },
    });
    expect(unbalancedQuote.status).toBe(400);
    await unbalancedQuote.body?.cancel();

    // Conflicting Forwarded and X-Forwarded-Proto/Host headers are rejected with 400 in both
    // directions, while matching headers succeed cleanly.
    const conflictXOverFwd = await fetch(`${loopbackOnlyEcho.url}/echo`, {
      headers: {
        Forwarded: "for=203.0.113.9;proto=https;host=chat.localhost",
        "X-Forwarded-Proto": "http",
        "X-Forwarded-Host": "evil.localhost",
      },
    });
    expect(conflictXOverFwd.status).toBe(400);
    await conflictXOverFwd.body?.cancel();

    const conflictFwdOverX = await fetch(`${loopbackOnlyEcho.url}/echo`, {
      headers: {
        Forwarded: "for=203.0.113.9;host=evil.localhost",
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "chat.localhost",
      },
    });
    expect(conflictFwdOverX.status).toBe(400);
    await conflictFwdOverX.body?.cancel();

    const matchingBothFamilies = (await (
      await fetch(`${loopbackOnlyEcho.url}/echo`, {
        headers: {
          Forwarded: "for=203.0.113.9;proto=https;host=chat.localhost",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-Host": "chat.localhost",
          "X-Forwarded-For": "203.0.113.9",
        },
      })
    ).json()) as Record<string, string | null>;
    expect(matchingBothFamilies["url"]).toBe("https://chat.localhost/echo");
    expect(matchingBothFamilies["cfConnectingIp"]).toBe("203.0.113.9");

    // Equivalent IPv6 spellings across X-Forwarded-For and Forwarded canonicalize and agree.
    const equivalentIpv6 = (await (
      await fetch(`${loopbackOnlyEcho.url}/echo`, {
        headers: {
          Forwarded: 'for="[2001:db8::42]:443"',
          "X-Forwarded-For": "2001:0DB8:0000:0000:0000:0000:0000:0042",
        },
      })
    ).json()) as Record<string, string | null>;
    expect(equivalentIpv6["cfConnectingIp"]).toBe("2001:db8::42");

    // Conflicting X-Forwarded-For and Forwarded `for` are rejected with 400 (never fall back
    // to the proxy's peer IP, which would let a banned client bypass IP bans).
    const conflictIpFamilies = await fetch(`${loopbackOnlyEcho.url}/echo`, {
      headers: {
        Forwarded: "for=203.0.113.9",
        "X-Forwarded-For": "198.51.100.7",
      },
    });
    expect(conflictIpFamilies.status).toBe(400);
    await conflictIpFamilies.body?.cancel();

    // Even when publicOrigin is set (bypassing Forwarded origin parsing), conflicting or malformed
    // forwarded IP headers are still rejected with 400 instead of falling back to peerIp.
    const publicOriginProxyEcho = trackServer(
      await createNodeServer({
        port: 0,
        publicOrigin: "https://chat.example.com",
        trustProxy: "loopback",
        hostOptions: {
          workerModule: echoWorker,
          autoMigrate: false,
          syncSearchSqlBridge: false,
        },
      }),
    );
    const conflictWithPublicOrigin = await fetch(`${publicOriginProxyEcho.url}/echo`, {
      headers: {
        Forwarded: "for=198.51.100.7",
        "X-Forwarded-For": "203.0.113.9",
      },
    });
    expect(conflictWithPublicOrigin.status).toBe(400);
    await conflictWithPublicOrigin.body?.cancel();

    const malformedWithPublicOrigin = await fetch(`${publicOriginProxyEcho.url}/echo`, {
      headers: {
        Forwarded: 'for=198.51.100.7;x="',
      },
    });
    expect(malformedWithPublicOrigin.status).toBe(400);
    await malformedWithPublicOrigin.body?.cancel();

    const rejectedWsConflict = await expectRejectedWs(
      `ws://127.0.0.1:${publicOriginProxyEcho.port}/echo`,
      {
        Forwarded: "for=198.51.100.7",
        "X-Forwarded-For": "203.0.113.9",
      },
    );
    expect(rejectedWsConflict.statusCode).toBe(400);
  });

  it("reads CLIENT_IP_HEADER from the right past trusted proxies, and passes on only the client's address", async () => {
    // Proxies append the address they saw to X-Forwarded-For after whatever the client sent, and
    // the Worker reads the header's first address, so it must not get the client's own.
    class EchoDo extends DurableObject {}
    const echoWorker: WorkerModule = {
      default: {
        fetch(request, env) {
          return Response.json({
            clientIp: clientIpOf(request, env),
            header: request.headers.get(env.CLIENT_IP_HEADER ?? ""),
          });
        },
      },
      ChatRoom: EchoDo,
      Workspace: EchoDo,
      SearchIndex: EchoDo,
      PasswordHasher: EchoDo,
      Unfurler: EchoDo,
      AppConnector: EchoDo,
      OutsideAi: EchoDo,
    };
    // With a public origin Ember doesn't read its own address from Forwarded, so what refuses a
    // malformed one below is reading the client's.
    const behindProxies = async (clientIpHeader: string): Promise<NodeServer> =>
      trackServer(
        await createNodeServer({
          port: 0,
          publicOrigin: "https://chat.example.com",
          trustProxy: ["127.0.0.0/8", "10.0.0.0/8"],
          hostOptions: {
            workerModule: echoWorker,
            autoMigrate: false,
            syncSearchSqlBridge: false,
            vars: { CLIENT_IP_HEADER: clientIpHeader },
          },
        }),
      );
    const echo = async (server: NodeServer, headers: Record<string, string> = {}) => {
      const res = await fetch(`${server.url}/echo`, { headers });
      return (await res.json()) as Record<string, string | null>;
    };

    const xff = await behindProxies("X-Forwarded-For");
    expect(await echo(xff, { "X-Forwarded-For": "6.6.6.6, 203.0.113.9, 10.0.0.5" })).toEqual({
      clientIp: "203.0.113.9",
      header: "203.0.113.9",
    });
    expect(await echo(xff)).toEqual({ clientIp: "127.0.0.1", header: "127.0.0.1" });
    // As without CLIENT_IP_HEADER, a hop that isn't an address stops the walk at the proxy.
    expect(await echo(xff, { "X-Forwarded-For": "198.51.100.7, not-an-ip" })).toEqual({
      clientIp: "127.0.0.1",
      header: "127.0.0.1",
    });

    // A header the proxy sets whole reads as before, and Forwarded by its `for` nodes.
    const realIp = await behindProxies("X-Real-IP");
    expect((await echo(realIp, { "X-Real-IP": "203.0.113.9" }))["clientIp"]).toBe("203.0.113.9");
    const forwarded = await behindProxies("Forwarded");
    const fwdWalk = await echo(forwarded, {
      Forwarded: 'for=6.6.6.6, for="[2001:db8::42]:443", for=10.0.0.9',
    });
    expect(fwdWalk["clientIp"]).toBe("2001:db8::42");
    // An unbalanced quote of the client's, swallowing what the proxy appends, is refused rather
    // than read as the proxy's own address.
    const malformed = await fetch(`${forwarded.url}/echo`, {
      headers: { Forwarded: 'for=198.51.100.7;x=", for=203.0.113.9' },
    });
    expect(malformed.status).toBe(400);
    await malformed.body?.cancel();

    // So a client making up an address for each attempt still meets Ember's limit on signing in.
    const setupToken = "d".repeat(64);
    const ember = trackServer(
      await createNodeServer({
        port: 0,
        trustProxy: "loopback",
        hostOptions: {
          vars: {
            DISABLE_SSL: "1",
            EMBER_SETUP_TOKEN: setupToken,
            CLIENT_IP_HEADER: "X-Forwarded-For",
          },
        },
      }),
    );
    const sameOrigin = {
      "Content-Type": "application/json",
      Origin: ember.url,
      "Sec-Fetch-Site": "same-origin",
    };
    const setupRes = await fetch(`${ember.url}/api/first_run`, {
      method: "POST",
      headers: { ...sameOrigin, Authorization: `Bearer ${setupToken}` },
      body: JSON.stringify({
        name: "Ada",
        emailAddress: "ada@example.com",
        password: "correct horse battery staple",
      }),
    });
    expect(setupRes.status).toBe(201);
    await setupRes.body?.cancel();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      const res = await fetch(`${ember.url}/api/session`, {
        method: "POST",
        headers: { ...sameOrigin, "X-Forwarded-For": `198.51.100.${i + 1}, 203.0.113.9` },
        body: JSON.stringify({ emailAddress: "ada@example.com", password: "" }),
      });
      statuses.push(res.status);
      await res.body?.cancel();
    }
    expect(statuses).toEqual([...Array<number>(10).fill(401), 429]);
  });
});
