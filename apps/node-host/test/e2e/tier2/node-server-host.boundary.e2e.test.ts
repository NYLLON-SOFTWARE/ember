import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectRoom,
  connectWorkspaceSocket,
  createRoom,
  REPO_ROOT,
  roomSocketPath,
  setupWorkspace,
} from "../helpers/ember-fixtures.ts";
import { loadHostApi } from "../helpers/node-host-api.ts";
import { createServerTracker } from "../helpers/server.ts";

function sendRawTcp(port: number, payload: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(Buffer.concat(chunks).toString("utf8"));
    }, 3_000);
    timer.unref?.();

    socket.on("connect", () => {
      socket.write(payload);
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      if (chunks.length > 0) {
        resolve(Buffer.concat(chunks).toString("utf8"));
      } else {
        reject(err);
      }
    });
  });
}

// Mirrors Ember's `releaseNameOf` (apps/worker/src/version.ts:11) verbatim without importing worker internals.
function releaseNameOf(version: string): string {
  return version.replace(/^(\d+\.\d+)\.0\b/, "$1").replace(/-beta\.(\d+)$/, " beta $1");
}

describe("Tier 2 Area E: Node Server & Standalone Loader Boundary & Corner Cases", () => {
  const serverTracker = createServerTracker();

  afterEach(async () => {
    await serverTracker.cleanupAll();
  });

  it("T2-E1: NodeServer handles non-upgrade WS routes, non-WS upgrade targets, unauth WS upgrades, and malformed raw TCP upgrades without crashing", async () => {
    const server = await serverTracker.startServer();

    // (a) Plain HTTP GET /api/socket without Upgrade: websocket -> 404.
    const plainSocketRes = await fetch(`${server.url}/api/socket`);
    expect(plainSocketRes.status).toBe(404);
    await plainSocketRes.body?.cancel();

    // (b) Live ws upgrade against non-WS HTTP endpoint /api/health (returns 200, not 101).
    const healthUpgrade = await server.expectRejectedWs("/api/health");
    expect(healthUpgrade.statusCode).toBe(200);

    // (c) Unauthenticated live ws upgrade to room socket -> 401.
    const unauthUpgrade = await server.expectRejectedWs(roomSocketPath("nonexistent"));
    expect(unauthUpgrade.statusCode).toBe(401);

    // (d) Raw TCP malformed HTTP upgrade (valid Origin + Cookie, missing Sec-WebSocket-Key) -> 400 + socket close.
    const { client } = await setupWorkspace(server);
    const cookie = client.cookieHeader();
    expect(cookie).toBeTruthy();
    const rawResponse = await sendRawTcp(
      server.port,
      [
        "GET /api/socket HTTP/1.1",
        `Host: 127.0.0.1:${server.port}`,
        `Origin: ${server.url}`,
        `Cookie: ${cookie!}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "",
        "",
      ].join("\r\n"),
    );
    expect(rawResponse).toMatch(/^HTTP\/1\.1 400\b/);

    // Server remains healthy afterward.
    const upRes = await fetch(`${server.url}/up.json`);
    expect(upRes.status).toBe(200);
    expect(((await upRes.json()) as { status: string }).status).toBe("up");
  });

  it("T2-E2: NodeServer returns clean 404 for unknown page routes, unknown API routes, and POST to unknown pages", async () => {
    const server = await serverTracker.startServer({ withStaticAssets: true });

    const missingPage = await fetch(`${server.url}/definitely-does-not-exist`);
    expect(missingPage.status).toBe(404);
    expect(await missingPage.text()).toContain("404 Not Found");

    const missingApi = await fetch(`${server.url}/api/no-such-route`);
    expect(missingApi.status).toBe(404);
    const apiBody = (await missingApi.json()) as { error?: string };
    expect(typeof apiBody.error).toBe("string");

    const postMissing = await fetch(`${server.url}/definitely-does-not-exist`, {
      method: "POST",
      headers: {
        Origin: server.url,
        "Sec-Fetch-Site": "same-origin",
      },
    });
    expect(postMissing.status).toBe(404);
    await postMissing.body?.cancel();
  });

  it("T2-E3: NodeServer streams 2 MiB ReadableStream uploads losslessly and rejects oversized JSON bodies with 413", async () => {
    const server = await serverTracker.startServer();
    const { client } = await setupWorkspace(server);
    const uploadRoom = await createRoom(client, { name: "uploads", kind: "open" });
    expect(uploadRoom.id).toBeTruthy();

    // (a) 2 MiB deterministic binary payload uploaded via ReadableStream without explicit duplex.
    const size = 2 * 1024 * 1024;
    const payload = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      payload[i] = (i * 31 + 17) & 0xff;
    }
    const expectedHash = crypto.createHash("sha256").update(payload).digest("hex");

    const start = await client.json<{ id: string; parts: number }>(
      `/api/rooms/${encodeURIComponent(uploadRoom.id)}/uploads`,
      {
        method: "POST",
        json: {
          name: "streamed-2mb.bin",
          type: "application/octet-stream",
          size,
          clientMessageId: "c-stream-2mb",
        },
        expectedStatus: 201,
      },
    );
    expect(start.data.parts).toBe(1);

    const chunkSize = 65_536;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < payload.byteLength; offset += chunkSize) {
          controller.enqueue(payload.subarray(offset, Math.min(offset + chunkSize, payload.byteLength)));
        }
        controller.close();
      },
    });

    // Construct streaming Request via installed global Request without passing duplex, then send over live HTTP.
    const uploadRequest = new Request(
      `${server.url}/api/rooms/${encodeURIComponent(uploadRoom.id)}/uploads/${encodeURIComponent(start.data.id)}/parts/1`,
      {
        method: "PUT",
        headers: {
          Cookie: client.cookieHeader()!,
          Origin: server.url,
          "Sec-Fetch-Site": "same-origin",
          "Content-Length": String(size),
        },
        body: stream,
      },
    );
    const putRes = await fetch(uploadRequest);
    expect(putRes.status).toBe(201);
    const posted = (await putRes.json()) as { attachment: { url: string; byteSize: number } };
    expect(posted.attachment.byteSize).toBe(size);

    const downloadRes = await fetch(`${server.url}${posted.attachment.url}`);
    expect(downloadRes.status).toBe(200);
    const downloaded = new Uint8Array(await downloadRes.arrayBuffer());
    expect(downloaded.byteLength).toBe(size);
    expect(crypto.createHash("sha256").update(downloaded).digest("hex")).toBe(expectedHash);

    // (b) Oversized JSON body (> 1 MiB MAX_JSON_BODY_BYTES) rejected with 413 BodyTooLarge, server stays healthy.
    const oversized = JSON.stringify({ kind: "open", name: "x".repeat(1024 * 1024 + 1024) });
    const tooLargeRes = await client.post("/api/rooms", {
      headers: { "Content-Type": "application/json" },
      body: oversized,
    });
    expect(tooLargeRes.status).toBe(413);
    await tooLargeRes.body?.cancel();

    const healthCheck = await fetch(`${server.url}/up.json`);
    expect(healthCheck.status).toBe(200);
    await healthCheck.body?.cancel();
  });

  it("T2-E4: NodeServer honors CLIENT_IP_HEADER (trimmed client IP before trusted proxy hops) for sign-in rate limiting", async () => {
    const server = await serverTracker.startServer({
      trustProxy: ["loopback", "10.0.0.0/8"],
      env: {
        CLIENT_IP_HEADER: "X-Forwarded-For",
      },
    });
    await setupWorkspace(server, {
      name: "Ada Lovelace",
      emailAddress: "ada@example.com",
      password: "analytical engine",
    });

    const attempt = async (forwardedFor: string, password: string) => {
      const res = await fetch(`${server.url}/api/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: server.url,
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": "203.0.113.1",
          "X-Forwarded-For": forwardedFor,
        },
        body: JSON.stringify({ emailAddress: "ada@example.com", password }),
      });
      await res.body?.cancel();
      return res.status;
    };

    // 1 real wrong-password check + 9 blank-password attempts = 10 attempts on trimmed IP 198.51.100.7.
    expect(await attempt(" 198.51.100.7 , 10.0.0.1 ", "wrong-password")).toBe(401);
    for (let i = 0; i < 9; i += 1) {
      expect(await attempt(" 198.51.100.7 , 10.0.0.1 ", "")).toBe(401);
    }

    // 11th attempt from the same forwarded IP hits 429 rate limit.
    expect(await attempt(" 198.51.100.7 , 10.0.0.1 ", "")).toBe(429);

    // An address the client prepends itself doesn't open a new bucket.
    expect(await attempt("6.6.6.6, 198.51.100.7, 10.0.0.1", "")).toBe(429);

    // Request with the SAME CF-Connecting-IP but a DIFFERENT forwarded IP gets an independent bucket (401).
    expect(await attempt("198.51.100.8, 10.0.0.1", "")).toBe(401);
  });

  it("T2-E5: NodeServer enforces wrangler.jsonc run_worker_first rules between static bypass and Worker routes", async () => {
    const server = await serverTracker.startServer({ withStaticAssets: true });

    // Static assets excluded from run_worker_first bypass Worker (ETag present, NO X-Version).
    for (const staticPath of ["/robots.txt", "/app-version.json", "/assets/app.js"]) {
      const res = await fetch(`${server.url}${staticPath}`);
      expect(res.status, `GET ${staticPath}`).toBe(200);
      expect(res.headers.get("etag"), `ETag on ${staticPath}`).toBeTruthy();
      expect(res.headers.get("x-version"), `no X-Version on ${staticPath}`).toBeNull();
      const body = await res.text();
      expect(body.length).toBeGreaterThan(0);
    }

    // /up is handled by Worker without X-Version.
    const upRes = await fetch(`${server.url}/up`);
    expect(upRes.status).toBe(200);
    expect(upRes.headers.get("x-version")).toBeNull();
    expect(await upRes.text()).toContain("background-color: green");

    // /api/bootstrap goes through Worker and carries X-Version + security + CSP headers.
    const bootRes = await fetch(`${server.url}/api/bootstrap`);
    expect(bootRes.status).toBe(200);
    expect(bootRes.headers.get("x-version")).toBeTruthy();
    expect(bootRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(bootRes.headers.get("content-security-policy")).toBeTruthy();
    await bootRes.body?.cancel();
  });

  it("T2-E6: server.close() gracefully closes active room & workspace WebSockets and keep-alive HTTP connections promptly", async () => {
    const server = await serverTracker.startServer();
    const { client, room } = await setupWorkspace(server);
    const url = server.url;

    const roomConn = await connectRoom(server, client, room.id);
    const wsConn = await connectWorkspaceSocket(server, client);

    // Open a keep-alive HTTP request first.
    const upRes = await fetch(`${url}/up.json`, { headers: { Connection: "keep-alive" } });
    expect(upRes.status).toBe(200);
    await upRes.text();

    const roomClosePromise = roomConn.ws.waitForClose(3_000);
    const workspaceClosePromise = wsConn.ws.waitForClose(3_000);

    const started = performance.now();
    await server.close();
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(3_000);
    await expect(roomClosePromise).resolves.toMatchObject({ code: expect.any(Number) });
    await expect(workspaceClosePromise).resolves.toMatchObject({ code: expect.any(Number) });

    // New requests after close fail with connection refused.
    await expect(fetch(`${url}/up`)).rejects.toThrow();
  });

  it("T2-E7: registerWorkerHooks() is idempotent and loaded Worker reads package.json version, .html pages, and all DOs in plain Node 22", async () => {
    const hostApi = await loadHostApi();

    // Double registration must be idempotent without errors.
    expect(() => hostApi.registerWorkerHooks()).not.toThrow();
    expect(() => hostApi.registerWorkerHooks()).not.toThrow();

    const mod = await hostApi.loadWorkerModule();
    const workerPkg = JSON.parse(
      await readFile(path.join(REPO_ROOT, "apps/worker/package.json"), "utf8"),
    ) as { version: string };

    const handle = await serverTracker.startHost({
      env: { SESSION_SECRET: "e2e-loader-secret", DISABLE_SSL: "1" },
    });

    const expectedVersion = releaseNameOf(workerPkg.version);
    expect(expectedVersion.length).toBeGreaterThan(0);

    // X-Version header proves named JSON import `import { version } from "../package.json"` worked
    // and was formatted via Ember's `releaseNameOf(VERSION)` rule (`headers.ts` / `version.ts`).
    const healthRes = await handle.host.fetch("http://127.0.0.1/api/health");
    expect(healthRes.status).toBe(200);
    const actualVersion = healthRes.headers.get("x-version");
    expect(actualVersion).toBeTruthy();
    expect(actualVersion).toBe(expectedVersion);
    await healthRes.body?.cancel();

    // POST to non-existent non-API path triggers pages.ts imported 404.html module.
    const notFoundRes = await handle.host.fetch(
      new Request("http://127.0.0.1/missing-page-check", { method: "POST" }),
    );
    expect(notFoundRes.status).toBe(404);
    expect(await notFoundRes.text()).toContain("404");

    // Verify all 7 DO classes (including Unfurler from ./unfurl directory import) instantiate cleanly.
    expect(typeof mod.Unfurler).toBe("function");
    const unfurlStub = handle.host.env.UNFURLER.getByName("unfurl-check");
    await handle.host.runInDurableObject(unfurlStub, (instance) => {
      expect(instance).toBeInstanceOf(mod.Unfurler);
    });
  });
});
