import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOM_PROTOCOL } from "@ember/protocol";
import { createClient } from "@libsql/client";
import { loadWorkerModule, type FileMultipartPart } from "@ember/node-host";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import type { BlobHeadInfo, BlobPutResult, VercelBlobBackend } from "../blob/file-store.ts";
import { EmberHttpGateway } from "../gateway/http-gateway.ts";
import { EmberWsGateway, LOCAL_PING_PAYLOAD, LOCAL_PONG_PAYLOAD } from "../gateway/ws-gateway.ts";
import { InMemoryRelay } from "../relay/redis-relay.ts";
import { StaleLeaseError, executeFencedBatch } from "../turso/lease.ts";
import { startDaemonProcess, type RunningDaemonProcess } from "./runtime.ts";

const SETUP_TOKEN = "a".repeat(64);
const SESSION_SECRET = "vercel-phase3-e2e-session-secret-0123456789";
const BLOB_TOKEN = "vercel_blob_rw_e2e_secret";

// Valid 1x1 PNG (67 bytes) so Marcel magic-byte sniffing detects `image/png`.
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);

interface MockBlobRecord {
  readonly pathname: string;
  readonly body: Buffer;
  readonly contentType: string;
  readonly uploadedAt: Date;
}

interface MockBlobServer {
  readonly origin: string;
  readonly backend: VercelBlobBackend;
  readonly getHits: Array<{ pathname: string; range?: string; authorized: boolean }>;
  close(): Promise<void>;
}

async function createLoopbackPrivateBlobServer(token: string): Promise<MockBlobServer> {
  const store = new Map<string, MockBlobRecord>();
  const presignedTokens = new Map<string, { pathname: string; maxBytes: number }>();
  const getHits: Array<{ pathname: string; range?: string; authorized: boolean }> = [];

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");

    // Browser direct presigned PUT endpoint.
    if (req.method === "PUT" && parsed.pathname.startsWith("/presign/")) {
      const presignId = parsed.pathname.slice("/presign/".length);
      const spec = presignedTokens.get(presignId);
      if (!spec) {
        res.writeHead(403);
        res.end("Invalid presigned URL");
        return;
      }
      if (store.has(spec.pathname)) {
        res.writeHead(412);
        res.end("Already exists");
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      const body = Buffer.concat(chunks);
      if (body.byteLength > spec.maxBytes) {
        res.writeHead(413);
        res.end("Too large");
        return;
      }
      store.set(spec.pathname, {
        pathname: spec.pathname,
        body,
        contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
        uploadedAt: new Date(),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ url: `${origin}/blob/${encodeURIComponent(spec.pathname)}` }));
      return;
    }

    // Authenticated Private Blob GET endpoint supporting Range 206.
    if (req.method === "GET" && parsed.pathname.startsWith("/blob/")) {
      const pathname = decodeURIComponent(parsed.pathname.slice("/blob/".length));
      const authorized = req.headers.authorization === `Bearer ${token}`;
      const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
      getHits.push({ pathname, ...(rangeHeader ? { range: rangeHeader } : {}), authorized });

      if (!authorized) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      const record = store.get(pathname);
      if (!record) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      if (rangeHeader) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        if (!match) {
          res.writeHead(416);
          res.end();
          return;
        }
        const start = Number(match[1]);
        const end = Math.min(record.body.byteLength - 1, Number(match[2]));
        const slice = record.body.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Type": record.contentType,
          "Content-Range": `bytes ${start}-${end}/${record.body.byteLength}`,
          "Content-Length": String(slice.byteLength),
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        "Content-Type": record.contentType,
        "Content-Length": String(record.body.byteLength),
      });
      res.end(record.body);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  const urlFor = (pathname: string) => `${origin}/blob/${encodeURIComponent(pathname)}`;

  const backend: VercelBlobBackend = {
    // Use valid https origin for Ember CSP validation alongside loopback test uploads.
    connectOrigins: ["https://vercel.com", "https://*.blob.vercel-storage.com"],
    async put(pathname, body, options): Promise<BlobPutResult> {
      if (!options.allowOverwrite && store.has(pathname)) {
        const err = new Error("Blob already exists");
        err.name = "BlobPreconditionFailedError";
        throw err;
      }
      const contentType = options.contentType ?? "application/octet-stream";
      store.set(pathname, {
        pathname,
        body: Buffer.from(body),
        contentType,
        uploadedAt: new Date(),
      });
      return { url: urlFor(pathname), pathname, contentType };
    },
    async head(urlOrPathname): Promise<BlobHeadInfo | null> {
      const pathname = urlOrPathname.startsWith(`${origin}/blob/`)
        ? decodeURIComponent(urlOrPathname.slice(`${origin}/blob/`.length))
        : urlOrPathname;
      const rec = store.get(pathname);
      if (!rec) return null;
      return {
        url: urlFor(pathname),
        pathname: rec.pathname,
        size: rec.body.byteLength,
        contentType: rec.contentType,
        uploadedAt: rec.uploadedAt,
      };
    },
    async openStream(url, rangeHeader) {
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          ...(rangeHeader ? { Range: rangeHeader } : {}),
        },
      });
      if (!response.ok || !response.body) {
        throw new Error(`Blob fetch failed: ${response.status}`);
      }
      return response.body;
    },
    async del(urlsOrPathnames) {
      for (const item of urlsOrPathnames) {
        const pathname = item.startsWith(`${origin}/blob/`)
          ? decodeURIComponent(item.slice(`${origin}/blob/`.length))
          : item;
        store.delete(pathname);
      }
    },
    async list(options) {
      const prefix = options?.prefix ?? "";
      const blobs = [...store.values()]
        .filter((r) => r.pathname.startsWith(prefix))
        .map((r) => ({ pathname: r.pathname, url: urlFor(r.pathname) }));
      return { blobs, hasMore: false };
    },
    async createMultipartUpload(pathname) {
      return { uploadId: randomUUID(), key: pathname };
    },
    async uploadPart(): Promise<FileMultipartPart> {
      return { partNumber: 1, etag: '"mock"' };
    },
    async completeMultipartUpload(pathname, _parts, options): Promise<BlobPutResult> {
      return {
        url: urlFor(pathname),
        pathname,
        contentType: options.contentType ?? "application/octet-stream",
      };
    },
    async presignPut(options) {
      const id = randomUUID();
      presignedTokens.set(id, {
        pathname: options.pathname,
        maxBytes: options.maximumSizeInBytes,
      });
      return { presignedUrl: `${origin}/presign/${id}` };
    },
  };

  return {
    origin,
    backend,
    getHits,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

class WsClient {
  readonly ws: WebSocket;
  readonly #messages: Array<Record<string, unknown>> = [];
  readonly #waiters: Array<(msg: Record<string, unknown>) => void> = [];
  closed: { code: number; reason: string } | null = null;
  readonly #closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

  constructor(url: string, headers: Record<string, string>) {
    this.ws = new WebSocket(url, { headers });
    this.ws.on("message", (raw) => {
      const text = raw.toString("utf8");
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const waiter = this.#waiters.shift();
      if (waiter) {
        waiter(parsed);
      } else {
        this.#messages.push(parsed);
      }
    });
    this.ws.on("close", (code, reasonBuf) => {
      this.closed = { code, reason: reasonBuf.toString("utf8") };
      while (this.#closeWaiters.length > 0) {
        this.#closeWaiters.shift()!(this.closed);
      }
    });
  }

  open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
  }

  sendJson(payload: unknown): void {
    this.ws.send(JSON.stringify(payload));
  }

  async nextWhere(
    predicate: (msg: Record<string, unknown>) => boolean,
    label = "frame",
    timeoutMs = 5_000,
  ): Promise<Record<string, unknown>> {
    const seen: unknown[] = [];
    for (let i = 0; i < this.#messages.length; i += 1) {
      if (predicate(this.#messages[i]!)) {
        return this.#messages.splice(i, 1)[0]!;
      }
      seen.push(this.#messages[i]);
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now());
      const msg = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = this.#waiters.indexOf(onMsg);
          if (idx !== -1) this.#waiters.splice(idx, 1);
          reject(
            new Error(
              `Timed out waiting for WS ${label} after ${timeoutMs}ms (seen=${JSON.stringify(seen)}, closed=${JSON.stringify(this.closed)})`,
            ),
          );
        }, remaining);
        const onMsg = (m: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(m);
        };
        this.#waiters.push(onMsg);
      });
      if (predicate(msg)) return msg;
      seen.push(msg);
    }
    throw new Error(
      `Timed out waiting for WS ${label} after ${timeoutMs}ms (seen=${JSON.stringify(seen)}, closed=${JSON.stringify(this.closed)})`,
    );
  }

  waitClose(timeoutMs = 5_000): Promise<{ code: number; reason: string }> {
    if (this.closed) return Promise.resolve(this.closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WS close")), timeoutMs);
      this.#closeWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close(1000, "done");
    }
  }
}

describe("Phase 3 Vercel runtime end-to-end", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("runs setup, HTTPS __Host- session, bootstrap, live 2-client WS chat, local ping, FTS5 search, direct Blob upload + Range 206, 1012 cutoff catch-up, Daemon restart alarm survival, and stale-lease fencing", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-e2e-"));
    const dbUrl = pathToFileURL(path.join(tmpDir, "ember.db")).href;
    const webDistDir = path.join(tmpDir, "web-dist");
    mkdirAndSeedWebDist(webDistDir);

    const blobServer = await createLoopbackPrivateBlobServer(BLOB_TOKEN);
    const relay = new InMemoryRelay();
    const workerModule = await loadWorkerModule();

    const daemonEnv: NodeJS.ProcessEnv = {
      TURSO_DATABASE_URL: dbUrl,
      REDIS_URL: "redis://unused-in-memory",
      SESSION_SECRET,
      EMBER_SETUP_TOKEN: SETUP_TOKEN,
      BLOB_READ_WRITE_TOKEN: BLOB_TOKEN,
      VERCEL_DEPLOYMENT_ID: "dpl-e2e-1",
      LEASE_RENEW_MS: "2000",
      LEASE_TTL_MS: "10000",
    };

    const relayViewForDaemon = () => ({
      publishIn: relay.publishIn.bind(relay),
      publishOut: relay.publishOut.bind(relay),
      publishControl: relay.publishControl.bind(relay),
      consumeIn: relay.consumeIn.bind(relay),
      consumeOut: relay.consumeOut.bind(relay),
      subscribeControl: relay.subscribeControl.bind(relay),
      close: async () => {},
    });

    const startDaemon = (deploymentId: string): Promise<RunningDaemonProcess> =>
      startDaemonProcess({
        workerModule,
        env: { ...daemonEnv, VERCEL_DEPLOYMENT_ID: deploymentId },
        healthPort: 0,
        webDistDir,
        createDbClient: (cfg) => createClient(cfg),
        createRelay: () => relayViewForDaemon(),
        createBlobBackend: () => blobServer.backend,
        attachSignalHandlers: false,
      });

    let activeDaemon = await startDaemon("dpl-e2e-1");

    const httpGw = new EmberHttpGateway({
      relay,
      blobToken: BLOB_TOKEN,
      allowedBlobOrigins: [blobServer.origin],
      defaultProto: "https",
      trustSocketRemoteAddress: true,
    });
    const wsGw = new EmberWsGateway({
      relay,
      cutoffMinMs: 60_000,
      cutoffMaxMs: 60_000,
      failoverStaggerMinMs: 20,
      failoverStaggerMaxMs: 40,
      defaultProto: "https",
      trustSocketRemoteAddress: true,
    });

    const edgeServer = http.createServer((req, res) => void httpGw.handleRequest(req, res));
    wsGw.attachToServer(edgeServer);
    await new Promise<void>((resolve) => edgeServer.listen(0, "127.0.0.1", resolve));
    const edgePort = (edgeServer.address() as { port: number }).port;
    const edgeAuthority = `127.0.0.1:${edgePort}`;
    const publicHost = "chat.ember.test";
    const originHeader = `https://${publicHost}`;

    cleanups.push(async () => {
      await httpGw.close();
      await wsGw.close();
      await new Promise<void>((resolve) => {
        edgeServer.closeAllConnections?.();
        edgeServer.close(() => resolve());
      });
      await activeDaemon.shutdown("test_cleanup");
      await blobServer.close();
      await relay.close();
      rmSync(tmpDir, { recursive: true, force: true });
    });

    const edgeFetch = (pathname: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("X-Forwarded-Proto", "https");
      headers.set("X-Forwarded-Host", publicHost);
      headers.set("X-Vercel-Forwarded-For", "203.0.113.10");
      if (init.method && init.method !== "GET" && init.method !== "HEAD") {
        headers.set("Origin", originHeader);
        headers.set("Sec-Fetch-Site", "same-origin");
      }
      return fetch(`http://${edgeAuthority}${pathname}`, { ...init, headers });
    };

    // 1. Daemon /health probe returns 200 OK with lease generation 1.
    const healthRes = await fetch(`http://127.0.0.1:${activeDaemon.healthPort}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; generation: number };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.generation).toBe(1);

    // 2. First-run setup over HTTPS issues __Host-session_token cookie.
    const setupRes = await edgeFetch("/api/first_run", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${SETUP_TOKEN}`,
      },
      body: JSON.stringify({
        accountName: "Vercel Ember HQ",
        name: "Alice Admin",
        emailAddress: "alice@example.com",
        password: "correct-horse-battery-staple",
      }),
    });
    expect(setupRes.status).toBe(201);
    const aliceSetCookie = setupRes.headers.getSetCookie().find((c) => c.startsWith("__Host-session_token="));
    expect(aliceSetCookie).toBeDefined();
    expect(aliceSetCookie).toContain("Secure");
    expect(aliceSetCookie).toContain("HttpOnly");
    const aliceCookie = aliceSetCookie!.split(";")[0]!;

    // 3. Bootstrap surfaces Vercel HostInfo + CSP connect-src + SPA HTML on `/`.
    const bootstrapRes = await edgeFetch("/api/bootstrap", {
      headers: { Cookie: aliceCookie },
    });
    expect(bootstrapRes.status).toBe(200);
    expect(bootstrapRes.headers.get("content-security-policy")).toContain("https://vercel.com");
    expect(bootstrapRes.headers.get("content-security-policy")).toContain(
      "https://*.blob.vercel-storage.com",
    );
    expect(bootstrapRes.headers.get("strict-transport-security")).toContain("max-age=");
    const bootstrap = (await bootstrapRes.json()) as {
      host?: { name: string; huddlesOnboarding: boolean; nativeEmail: boolean };
      account?: { name: string; joinCode?: string };
      rooms?: Array<{ id: string }>;
    };
    expect(bootstrap.host?.name).toBe("Vercel");
    expect(bootstrap.host?.huddlesOnboarding).toBe(false);
    expect(bootstrap.host?.nativeEmail).toBe(false);

    const htmlRes = await edgeFetch("/", { headers: { Cookie: aliceCookie } });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("content-security-policy")).toContain("sha256-");

    // Fetch the initial open room from /api/sidebar and join Bob as a second live user.
    const sidebarRes = await edgeFetch("/api/sidebar", { headers: { Cookie: aliceCookie } });
    expect(sidebarRes.status).toBe(200);
    const sidebarJson = (await sidebarRes.json()) as { rooms: Array<{ id: string }> };
    const roomId = sidebarJson.rooms[0]!.id;

    const accountRes = await edgeFetch("/api/account", { headers: { Cookie: aliceCookie } });
    const accountJson = (await accountRes.json()) as { joinCode: string };
    const bobJoinRes = await edgeFetch(`/api/join/${accountJson.joinCode}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Bob Builder",
        emailAddress: "bob@example.com",
        password: "another-strong-password-123",
      }),
    });
    expect(bobJoinRes.status).toBe(201);
    const bobCookie = bobJoinRes.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-session_token="))!
      .split(";")[0]!;

    // 4. Live two-client WebSockets: welcome, local ping/pong (0 relay frames), chat, closedAtOnce(4004).
    const wsHeaders = (cookie: string) => ({
      Cookie: cookie,
      Origin: originHeader,
      "X-Forwarded-Proto": "https",
      "X-Forwarded-Host": publicHost,
      "X-Vercel-Forwarded-For": "203.0.113.10",
    });

    const aliceWs = new WsClient(
      `ws://${edgeAuthority}/api/rooms/${roomId}/socket?protocol=${ROOM_PROTOCOL}`,
      wsHeaders(aliceCookie),
    );
    const bobWs = new WsClient(
      `ws://${edgeAuthority}/api/rooms/${roomId}/socket?protocol=${ROOM_PROTOCOL}`,
      wsHeaders(bobCookie),
    );
    await Promise.all([aliceWs.open(), bobWs.open()]);

    const [aliceWelcome, bobWelcome] = await Promise.all([
      aliceWs.nextWhere((m) => m.type === "welcome", "alice welcome"),
      bobWs.nextWhere((m) => m.type === "welcome", "bob welcome"),
    ]);
    expect(aliceWelcome.type).toBe("welcome");
    expect(bobWelcome.type).toBe("welcome");

    // Local ping/pong must NOT touch relay.
    const framesBeforePing = relay.publishedIn.filter((m) => m.type === "ws.frame").length;
    aliceWs.ws.send(LOCAL_PING_PAYLOAD);
    const pong = await aliceWs.nextWhere((m) => m.type === "pong", "pong");
    expect(JSON.stringify(pong)).toBe(LOCAL_PONG_PAYLOAD);
    expect(relay.publishedIn.filter((m) => m.type === "ws.frame").length).toBe(framesBeforePing);

    // Alice sends a real-time message over WS; Bob receives it live!
    const uniquePhrase = "velvet-photon-quartz";
    const clientMsgId = randomUUID();
    aliceWs.sendJson({
      type: "message.create",
      clientMessageId: clientMsgId,
      body: `<p>Hello Bob ${uniquePhrase}</p>`,
    });
    const bobReceived = (await bobWs.nextWhere(
      (m) => m.type === "message.created",
      "bob message.created",
    )) as { type: "message.created"; message: { body: string }; seq: number };
    expect(bobReceived.message.body).toContain(uniquePhrase);

    // Nonexistent room triggers `closedAtOnce(4004)` cleanly through Gateway upgrade buffer.
    const missingWs = new WsClient(
      `ws://${edgeAuthority}/api/rooms/99999999/socket?protocol=${ROOM_PROTOCOL}`,
      wsHeaders(aliceCookie),
    );
    const missingClose = await missingWs.waitClose();
    expect(missingClose.code).toBe(4004);
    expect(missingClose.reason).toBe("NotFound");

    // 5. FTS5 Search finds Alice's message through Turso SearchIndex.
    let searchFound = false;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const searchRes = await edgeFetch(
        `/api/searches?q=${encodeURIComponent(uniquePhrase)}`,
        { headers: { Cookie: aliceCookie } },
      );
      expect(searchRes.status).toBe(200);
      const searchJson = (await searchRes.json()) as {
        matches: Array<{ message: { body: string } }>;
      };
      if (searchJson.matches.some((m) => m.message.body.includes(uniquePhrase))) {
        searchFound = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(searchFound).toBe(true);

    // 6. Direct-to-Private-Blob upload + zero-copy Range 206 download (0 file bytes on relay).
    const uploadStart = await edgeFetch(`/api/rooms/${roomId}/uploads`, {
      method: "POST",
      headers: { Cookie: aliceCookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "pixel.png",
        type: "image/png",
        size: TINY_PNG.byteLength,
        clientMessageId: randomUUID(),
      }),
    });
    expect(uploadStart.status).toBe(201);
    const plan = (await uploadStart.json()) as {
      id: string;
      direct: { target: { url: string; method: string } };
    };

    const directPut = await fetch(plan.direct.target.url, {
      method: plan.direct.target.method,
      headers: { "Content-Type": "image/png" },
      body: TINY_PNG,
    });
    expect(directPut.status).toBe(200);

    const completeRes = await edgeFetch(`/api/rooms/${roomId}/uploads/${plan.id}/complete`, {
      method: "POST",
      headers: { Cookie: aliceCookie, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(completeRes.status).toBe(201);
    const completed = (await completeRes.json()) as {
      attachment?: { url: string };
    };
    const filePath = new URL(completed.attachment!.url, originHeader).pathname;

    const outCountBeforeDownload = relay.publishedOut.length;
    const rangeRes = await edgeFetch(filePath, {
      headers: { Cookie: aliceCookie, Range: "bytes=0-15" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-type")).toBe("image/png");
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-15/${TINY_PNG.byteLength}`);
    const rangeBytes = Buffer.from(await rangeRes.arrayBuffer());
    expect(rangeBytes.equals(TINY_PNG.subarray(0, 16))).toBe(true);

    // Verify zero-copy: relay carried `http.res.blob` (~400 bytes), never raw file chunks!
    const downloadOutEnvelopes = relay.publishedOut.slice(outCountBeforeDownload).map((e) => e.msg);
    expect(downloadOutEnvelopes.some((m) => m.type === "http.res.blob")).toBe(true);
    expect(downloadOutEnvelopes.some((m) => m.type === "http.res.chunk")).toBe(false);
    expect(blobServer.getHits.some((h) => h.authorized && h.range === "bytes=0-15")).toBe(true);

    // 7. Proactive 1012 cutoff rotation + `?since=` replay loses 0 messages.
    const rotatingGw = new EmberWsGateway({
      relay,
      cutoffMinMs: 250,
      cutoffMaxMs: 250,
      defaultProto: "https",
      trustSocketRemoteAddress: true,
    });
    const rotatingServer = http.createServer((_req, res) => {
      res.writeHead(426);
      res.end();
    });
    rotatingGw.attachToServer(rotatingServer);
    await new Promise<void>((resolve) => rotatingServer.listen(0, "127.0.0.1", resolve));
    const rotatingPort = (rotatingServer.address() as { port: number }).port;
    cleanups.push(async () => {
      await rotatingGw.close();
      await new Promise<void>((resolve) => {
        rotatingServer.closeAllConnections?.();
        rotatingServer.close(() => resolve());
      });
    });

    const rotWs1 = new WsClient(
      `ws://127.0.0.1:${rotatingPort}/api/rooms/${roomId}/socket?protocol=${ROOM_PROTOCOL}`,
      wsHeaders(bobCookie),
    );
    await rotWs1.open();
    const rotWelcome = (await rotWs1.nextWhere((m) => m.type === "welcome", "rotWs1 welcome")) as {
      seq?: number;
      lastSeq?: number;
    };
    const cutoffClose = await rotWs1.waitClose();
    expect(cutoffClose.code).toBe(1012);

    // Post a message while rotating client is disconnected.
    const duringRotationId = randomUUID();
    aliceWs.sendJson({
      type: "message.create",
      clientMessageId: duringRotationId,
      body: "<p>sent-during-1012-rotation</p>",
    });
    const createdDuringRot = (await aliceWs.nextWhere(
      (m) =>
        m.type === "message.created" &&
        (m.message as { clientMessageId?: string }).clientMessageId === duringRotationId,
      "alice duringRotation created",
    )) as { seq: number };
    const sinceSeq = rotWelcome.seq ?? rotWelcome.lastSeq ?? createdDuringRot.seq - 1;

    // Reconnect with `?since=` and verify Ember's `resumed` catch-up delivers the missed message!
    const rotWs2 = new WsClient(
      `ws://127.0.0.1:${rotatingPort}/api/rooms/${roomId}/socket?protocol=${ROOM_PROTOCOL}&since=${sinceSeq}`,
      wsHeaders(bobCookie),
    );
    await rotWs2.open();
    const resumed = (await rotWs2.nextWhere((m) => m.type === "resumed", "rotWs2 resumed")) as {
      type: "resumed";
      messages: Array<{ clientMessageId?: string; body: string }>;
    };
    const matched = resumed.messages.filter((m) => m.clientMessageId === duringRotationId);
    expect(matched).toHaveLength(1);
    expect(matched[0]?.body).toContain("sent-during-1012-rotation");
    rotWs2.close();

    // 8. Schedule a future message (DO alarm) -> Daemon #1 graceful SIGTERM -> Daemon #2 boot -> alarm fires + stale lease fenced!
    const oldLease = activeDaemon.daemon.currentLease!;
    const scheduledClientId = randomUUID();
    const sendAt = new Date(Date.now() + 900).toISOString();
    aliceWs.sendJson({
      type: "message.schedule",
      clientMessageId: scheduledClientId,
      body: "<p>survived-daemon-restart</p>",
      sendAt,
    });
    await aliceWs.nextWhere((m) => m.type === "scheduled", "scheduled");

    // Shut down Daemon #1 cleanly: active WS clients get 1012 and Turso lease releases immediately.
    const aliceClosePromise = aliceWs.waitClose();
    const bobClosePromise = bobWs.waitClose();
    await activeDaemon.shutdown("SIGTERM");
    expect((await aliceClosePromise).code).toBe(1012);
    expect((await bobClosePromise).code).toBe(1012);

    // Boot Daemon #2 against the SAME file-backed libSQL DB!
    activeDaemon = await startDaemon("dpl-e2e-2");
    expect(activeDaemon.daemon.currentLease?.generation).toBe(2);

    // Simulated split-brain stale write from Daemon #1 (gen 1) is 100% rejected by Turso NOT NULL fence.
    const staleClient = createClient({ url: dbUrl });
    try {
      await expect(
        executeFencedBatch(staleClient, oldLease, [
          { sql: "UPDATE accounts SET name = ? WHERE id = 1", args: ["HIJACKED"] },
        ]),
      ).rejects.toBeInstanceOf(StaleLeaseError);
    } finally {
      staleClient.close();
    }

    // Reconnect Alice on Daemon #2 and verify the restored DO alarm fires and delivers the scheduled message!
    const aliceWs2 = new WsClient(
      `ws://${edgeAuthority}/api/rooms/${roomId}/socket?protocol=${ROOM_PROTOCOL}`,
      wsHeaders(aliceCookie),
    );
    await aliceWs2.open();
    const alice2Welcome = (await aliceWs2.nextWhere(
      (m) => m.type === "welcome",
      "alice2 welcome",
    )) as { messages: Array<{ body: string; clientMessageId?: string }> };

    let scheduledDelivered = alice2Welcome.messages.some((m) =>
      m.body.includes("survived-daemon-restart"),
    );
    if (!scheduledDelivered) {
      const created = (await aliceWs2.nextWhere(
        (m) =>
          m.type === "message.created" &&
          String((m.message as { body?: string }).body ?? "").includes("survived-daemon-restart"),
        "scheduled message.created on Daemon #2",
        5_000,
      )) as { message: { body: string } };
      scheduledDelivered = created.message.body.includes("survived-daemon-restart");
    }
    expect(scheduledDelivered).toBe(true);
    aliceWs2.close();
  }, 30_000);
});

function mkdirAndSeedWebDist(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // Create a minimal Ember index.html with an inline script so pages.ts CSP hash computation runs.
  writeFileSync(
    path.join(dir, "index.html"),
    '<!doctype html><html><head><script>window.__emberTheme="light";</script></head><body><div id="root"></div></body></html>',
  );
}
