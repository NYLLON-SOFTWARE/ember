import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createClient, type Client } from "@libsql/client";
import { createNodeHost, loadWorkerModule } from "@ember/node-host";
import { afterEach, describe, expect, it } from "vitest";
import { TursoDbDriver } from "../turso/db-driver.ts";
import { TursoDoStateStore } from "../turso/do-state-store.ts";
import { LeaseManager, StaleLeaseError, acquireLease } from "../turso/lease.ts";
import { applyVercelMigrations } from "../turso/migrations.ts";
import { VercelBlobDirectUploadPlanner } from "./direct-uploads.ts";
import {
  VercelBlobFileStore,
  createSdkBlobBackend,
  isReservedSystemKey,
  type BlobHeadInfo,
  type VercelBlobBackend,
} from "./file-store.ts";
import {
  createLazyBlobStream,
  formatRangeHeader,
  getBlobStreamDescriptor,
} from "./stream-descriptor.ts";

interface StoredEntry {
  bytes: Uint8Array;
  contentType: string;
  uploadedAt: Date;
  etag: string;
}

interface PresignGrant {
  pathname: string;
  validUntil: number;
  maximumSizeInBytes: number;
}

/**
 * Local loopback HTTP server emulating Private Vercel Blob:
 * - Bare GET without `Authorization: Bearer <token>` returns 403.
 * - Authenticated GET supports full 200 and `Range` 206.
 * - Presigned PUT validates expiry, max size, and `allowOverwrite: false`.
 */
async function startMockPrivateBlobServer(): Promise<{
  backend: VercelBlobBackend;
  token: string;
  baseUrl: string;
  readFetches: number;
  resetReadCounter(): void;
  close(): Promise<void>;
}> {
  const token = `vercel_blob_rw_test_${randomUUID().replaceAll("-", "")}`;
  const blobs = new Map<string, StoredEntry>();
  const grants = new Map<string, PresignGrant>();
  const multiparts = new Map<
    string,
    { pathname: string; contentType: string; parts: Map<number, { bytes: Uint8Array; etag: string }> }
  >();
  let readFetches = 0;

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "PUT" && parsed.pathname === "/presign-put") {
      const grantId = parsed.searchParams.get("grant") ?? "";
      const grant = grants.get(grantId);
      if (!grant) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Invalid presigned URL");
        return;
      }
      if (Date.now() > grant.validUntil) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Presigned URL expired");
        return;
      }
      if (blobs.has(grant.pathname)) {
        res.writeHead(409, { "Content-Type": "text/plain" });
        res.end("Blob already exists (allowOverwrite: false)");
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        total += buf.byteLength;
        if (total > grant.maximumSizeInBytes) {
          res.writeHead(413, { "Content-Type": "text/plain" });
          res.end("Payload exceeds maximumSizeInBytes");
          return;
        }
        chunks.push(buf);
      }
      const bytes = new Uint8Array(Buffer.concat(chunks));
      const etag = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      blobs.set(grant.pathname, {
        bytes,
        contentType: req.headers["content-type"] ?? "application/octet-stream",
        uploadedAt: new Date(),
        etag,
      });
      res.writeHead(200, { "Content-Type": "application/json", ETag: `"${etag}"` });
      res.end(JSON.stringify({ pathname: grant.pathname, url: `${baseUrl}/objects/${grant.pathname}` }));
      return;
    }

    if (req.method === "GET" && parsed.pathname.startsWith("/objects/")) {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${token}`) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden: private blob");
        return;
      }
      const pathname = decodeURIComponent(parsed.pathname.slice("/objects/".length));
      const entry = blobs.get(pathname);
      if (!entry) {
        res.writeHead(404);
        res.end();
        return;
      }
      readFetches += 1;
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        if (!match) {
          res.writeHead(416);
          res.end();
          return;
        }
        const start = Number(match[1]);
        const end = Math.min(entry.bytes.byteLength - 1, Number(match[2]));
        const slice = entry.bytes.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Type": entry.contentType,
          "Content-Length": String(slice.byteLength),
          "Content-Range": `bytes ${start}-${end}/${entry.bytes.byteLength}`,
        });
        res.end(Buffer.from(slice));
        return;
      }
      res.writeHead(200, {
        "Content-Type": entry.contentType,
        "Content-Length": String(entry.bytes.byteLength),
      });
      res.end(Buffer.from(entry.bytes));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const urlFor = (pathname: string) => `${baseUrl}/objects/${encodeURIComponent(pathname)}`;
  const pathnameFrom = (urlOrPathname: string): string => {
    const prefix = `${baseUrl}/objects/`;
    if (urlOrPathname.startsWith(prefix)) {
      return decodeURIComponent(urlOrPathname.slice(prefix.length));
    }
    return urlOrPathname;
  };

  const backend: VercelBlobBackend = {
    connectOrigins: ["https://vercel.com", "https://*.blob.vercel-storage.com"],

    async put(pathname, body, opts) {
      if (!opts.allowOverwrite && blobs.has(pathname)) {
        throw new Error("Vercel Blob: This blob already exists.");
      }
      const copy = new Uint8Array(body);
      const etag = createHash("sha256").update(copy).digest("hex").slice(0, 16);
      const contentType = opts.contentType ?? "application/octet-stream";
      blobs.set(pathname, { bytes: copy, contentType, uploadedAt: new Date(), etag });
      return { url: urlFor(pathname), pathname, contentType };
    },

    async head(urlOrPathname): Promise<BlobHeadInfo | null> {
      const pathname = pathnameFrom(urlOrPathname);
      const entry = blobs.get(pathname);
      if (!entry) return null;
      return {
        url: urlFor(pathname),
        pathname,
        size: entry.bytes.byteLength,
        contentType: entry.contentType,
        uploadedAt: entry.uploadedAt,
        etag: entry.etag,
      };
    },

    async openStream(url, rangeHeader) {
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      if (rangeHeader) headers["Range"] = rangeHeader;
      const response = await fetch(url, { headers });
      if (!response.ok || response.body === null) {
        throw new Error(`Private blob fetch failed (${response.status})`);
      }
      return response.body;
    },

    async del(urlsOrPathnames) {
      for (const item of urlsOrPathnames) {
        blobs.delete(pathnameFrom(item));
      }
    },

    async list(opts) {
      const prefix = opts?.prefix ?? "";
      const out = [];
      for (const pathname of blobs.keys()) {
        if (!prefix || pathname.startsWith(prefix)) {
          out.push({ pathname, url: urlFor(pathname) });
        }
      }
      return { blobs: out, hasMore: false };
    },

    async createMultipartUpload(pathname, opts) {
      const uploadId = `mpu-${randomUUID()}`;
      multiparts.set(uploadId, {
        pathname,
        contentType: opts.contentType ?? "application/octet-stream",
        parts: new Map(),
      });
      return { uploadId, key: pathname };
    },

    async uploadPart(_pathname, body, opts) {
      const mpu = multiparts.get(opts.uploadId);
      if (!mpu) throw new Error("Unknown multipart upload");
      const copy = new Uint8Array(body);
      const etag = createHash("sha256").update(copy).digest("hex").slice(0, 16);
      mpu.parts.set(opts.partNumber, { bytes: copy, etag });
      return { partNumber: opts.partNumber, etag };
    },

    async completeMultipartUpload(pathname, parts, opts) {
      const mpu = multiparts.get(opts.uploadId);
      if (!mpu) throw new Error("Unknown multipart upload");
      const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
      const buffers = sorted.map((p) => {
        const stored = mpu.parts.get(p.partNumber);
        if (!stored || stored.etag !== p.etag) throw new Error(`Missing part ${p.partNumber}`);
        return Buffer.from(stored.bytes);
      });
      const merged = new Uint8Array(Buffer.concat(buffers));
      const etag = createHash("sha256").update(merged).digest("hex").slice(0, 16);
      const contentType = opts.contentType ?? mpu.contentType;
      blobs.set(pathname, { bytes: merged, contentType, uploadedAt: new Date(), etag });
      multiparts.delete(opts.uploadId);
      return { url: urlFor(pathname), pathname, contentType };
    },

    async abortMultipartUpload(_pathname, opts) {
      multiparts.delete(opts.uploadId);
    },

    async presignPut({ pathname, validUntil, maximumSizeInBytes }) {
      const grantId = randomUUID();
      grants.set(grantId, { pathname, validUntil, maximumSizeInBytes });
      return { presignedUrl: `${baseUrl}/presign-put?grant=${grantId}` };
    },
  };

  return {
    backend,
    token,
    baseUrl,
    get readFetches() {
      return readFetches;
    },
    resetReadCounter() {
      readFetches = 0;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

// Valid 1x1 PNG (67 bytes) for magic-byte sniffing and preview verification.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const cleanupDirs: string[] = [];
const openClients: Client[] = [];
const closeCallbacks: Array<() => Promise<void>> = [];

async function openTestStore() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ember-vercel-blob-"));
  cleanupDirs.push(dir);
  const url = pathToFileURL(path.join(dir, "blob.db")).href;
  const client = createClient({ url });
  openClients.push(client);

  const leaseManager = new LeaseManager({
    client,
    holder: "daemon-blob-test",
    renewIntervalMs: 60_000,
  });
  await leaseManager.start();
  await applyVercelMigrations({
    mainClient: client,
    leaseManager,
    migrations: [],
    searchMigrations: [],
  });

  const mock = await startMockPrivateBlobServer();
  closeCallbacks.push(async () => {
    await leaseManager.shutdown();
    await mock.close();
  });

  const fileStore = new VercelBlobFileStore({
    backend: mock.backend,
    client,
    leaseManager,
  });
  const planner = new VercelBlobDirectUploadPlanner({ fileStore });

  return { client, leaseManager, mock, fileStore, planner };
}

afterEach(async () => {
  while (closeCallbacks.length > 0) {
    await closeCallbacks.pop()!();
  }
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("VercelBlobFileStore & VercelBlobDirectUploadPlanner", () => {
  it("supports put, onlyIf (If-None-Match: *), lazy zero-copy Range streams, multipart, list, and delete", async () => {
    const { fileStore, mock } = await openTestStore();

    expect(formatRangeHeader({ offset: 10, length: 5 }, 100)).toEqual({
      rangeHeader: "bytes=10-14",
      contentLength: 5,
      empty: false,
    });
    expect(formatRangeHeader({ offset: 100, length: 5 }, 100).empty).toBe(true);

    // 1. Put with onlyIf If-None-Match: * succeeds once, then returns null on conflict.
    const data = new TextEncoder().encode("0123456789abcdefghij");
    const first = await fileStore.put("files/k1", data, {
      httpMetadata: { contentType: "text/plain" },
      customMetadata: { filename: "hello.txt" },
      onlyIf: new Headers({ "If-None-Match": "*" }),
    });
    expect(first?.size).toBe(20);
    expect(first?.httpMetadata?.contentType).toBe("text/plain");
    expect(first?.customMetadata?.filename).toBe("hello.txt");

    const duplicate = await fileStore.put("files/k1", "overwrite", {
      onlyIf: new Headers({ "If-None-Match": "*" }),
    });
    expect(duplicate).toBeNull();

    // 2. Bare unauthenticated fetch to private Blob URL returns 403.
    const obj = await fileStore.get("files/k1", { range: { offset: 5, length: 6 } });
    expect(obj).not.toBeNull();
    const desc = getBlobStreamDescriptor(obj!.body);
    expect(desc).toEqual({
      url: expect.stringContaining("/objects/files%2Fk1"),
      rangeHeader: "bytes=5-10",
      contentLength: 6,
    });
    // Opening the lazy stream has NOT performed any upstream GET yet!
    expect(mock.readFetches).toBe(0);

    const bare = await fetch(desc!.url);
    expect(bare.status).toBe(403);

    // Reading the body fetches the exact 6-byte Range with Bearer auth.
    const sliceText = new TextDecoder().decode(await obj!.arrayBuffer());
    expect(sliceText).toBe("56789a");
    expect(mock.readFetches).toBe(1);

    // 3. Multipart upload + resumeMultipartUpload round-trip.
    const mpu = await fileStore.createMultipartUpload("files/k2", {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: { filename: "big.bin" },
    });
    const p1 = await mpu.uploadPart(1, "hello ");
    const resumed = fileStore.resumeMultipartUpload("files/k2", mpu.uploadId);
    const p2 = await resumed.uploadPart(2, "world!");
    const completed = await resumed.complete([p1, p2]);
    expect(completed.size).toBe(12);
    expect(completed.customMetadata?.filename).toBe("big.bin");

    const whole = await fileStore.get("files/k2");
    expect(new TextDecoder().decode(await whole!.arrayBuffer())).toBe("hello world!");

    // 4. list() & delete()
    expect((await fileStore.list({ prefix: "files/" })).objects.map((o) => o.key)).toEqual([
      "files/k1",
      "files/k2",
    ]);
    await fileStore.delete(["files/k1", "files/k2"]);
    expect(await fileStore.head("files/k1")).toBeNull();
    expect((await fileStore.list()).objects).toEqual([]);
  });

  it("runs Ember's full direct-to-Blob upload, Range 206 download, CSP connectOrigins, and preview tombstone invariant", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ember-vercel-upload-e2e-"));
    cleanupDirs.push(dir);
    const dbUrl = pathToFileURL(path.join(dir, "ember.db")).href;
    const client = createClient({ url: dbUrl });
    openClients.push(client);

    const leaseManager = new LeaseManager({
      client,
      holder: "daemon-upload-e2e",
      renewIntervalMs: 60_000,
    });
    await leaseManager.start();
    await applyVercelMigrations({ mainClient: client, leaseManager });

    const mock = await startMockPrivateBlobServer();
    const fileStore = new VercelBlobFileStore({ backend: mock.backend, client, leaseManager });
    const directUploads = new VercelBlobDirectUploadPlanner({ fileStore });
    const doStateStore = new TursoDoStateStore(client, leaseManager);
    await doStateStore.preload();

    const workerModule = await loadWorkerModule();
    const setupToken = "e".repeat(64);
    const host = await createNodeHost({
      workerModule,
      dbDriver: new TursoDbDriver({ mainClient: client, leaseManager }),
      doStateStore,
      files: fileStore,
      directUploads,
      vars: {
        SESSION_SECRET: "f".repeat(64),
        EMBER_SETUP_TOKEN: setupToken,
        CLIENT_IP_HEADER: "x-ember-client-ip",
      },
    });

    closeCallbacks.push(async () => {
      await host.dispose();
      doStateStore.close();
      await leaseManager.shutdown();
      await mock.close();
    });

    // 1. Setup workspace and confirm CSP connect-src includes Vercel Blob origins.
    const firstRun = await host.fetch("https://ember.example.test/api/first_run", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${setupToken}`,
        Origin: "https://ember.example.test",
        "Sec-Fetch-Site": "same-origin",
        "x-ember-client-ip": "198.51.100.20",
      },
      body: JSON.stringify({
        accountName: "Blob Test",
        name: "Grace",
        emailAddress: "grace@example.test",
        password: "correct horse battery staple",
      }),
    });
    expect(firstRun.status).toBe(201);
    const csp = firstRun.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("https://vercel.com");
    expect(csp).toContain("https://*.blob.vercel-storage.com");
    const cookie = firstRun.headers.get("Set-Cookie")!.split(";")[0]!;

    const sidebarRes = await host.fetch("https://ember.example.test/api/sidebar", {
      headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" },
    });
    const sidebar = (await sidebarRes.json()) as { rooms: Array<{ id: string }> };
    const roomId = sidebar.rooms[0]!.id;

    // 2. Start direct upload of a PNG (claiming misleading text/plain so server magic sniff must override it).
    const startRes = await host.fetch(`https://ember.example.test/api/rooms/${roomId}/uploads`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        Origin: "https://ember.example.test",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({
        name: "photo.png",
        type: "text/plain",
        size: TINY_PNG.byteLength,
        clientMessageId: "cm-1",
      }),
    });
    expect(startRes.status).toBe(201);
    const upload = (await startRes.json()) as {
      id: string;
      direct?: { target?: { url: string }; preview?: { url: string } };
    };
    expect(upload.direct?.target?.url).toBeTruthy();
    expect(upload.direct?.preview?.url).toBeTruthy();

    // 3. Browser PUTs file bytes straight to Private Blob (skipping preview intentionally).
    const putFile = await fetch(upload.direct!.target!.url, {
      method: "PUT",
      body: TINY_PNG,
    });
    expect(putFile.status).toBe(200);

    // Second PUT to same presigned target is rejected (allowOverwrite: false).
    const replayPut = await fetch(upload.direct!.target!.url, {
      method: "PUT",
      body: TINY_PNG,
    });
    expect(replayPut.status).toBe(409);

    // 4. Complete upload: Ember sniffs PNG magic bytes and finalizes metadata + preview tombstone.
    const completeRes = await host.fetch(
      `https://ember.example.test/api/rooms/${roomId}/uploads/${upload.id}/complete`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: "https://ember.example.test",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({}),
      },
    );
    expect(completeRes.status).toBe(201);
    const message = (await completeRes.json()) as {
      attachment?: { url: string; contentType: string; name: string };
    };
    expect(message.attachment?.contentType).toBe("image/png");
    expect(message.attachment?.name).toBe("photo.png");

    // 5. Security invariant: even if the client PUTs to the un-expired preview presigned URL
    //    AFTER `/complete`, the preview tombstone guarantees `fileStore.head/get` return null!
    const latePreviewPut = await fetch(upload.direct!.preview!.url, {
      method: "PUT",
      body: TINY_PNG,
    });
    expect(latePreviewPut.status).toBe(200);
    expect(await fileStore.head(`previews/${upload.id}`)).toBeNull();
    expect(await fileStore.get(`previews/${upload.id}`)).toBeNull();

    // 6. Serve the file with a Range request: response carries verified headers AND a lazy
    //    zero-copy BlobStreamDescriptor without touching Private Blob bytes on the Daemon!
    mock.resetReadCounter();
    const serveRes = await host.fetch(`https://ember.example.test${message.attachment!.url}`, {
      headers: { Range: "bytes=0-7" },
    });
    expect(serveRes.status).toBe(206);
    expect(serveRes.headers.get("Content-Type")).toBe("image/png");
    expect(serveRes.headers.get("Content-Range")).toBe(`bytes 0-7/${TINY_PNG.byteLength}`);
    expect(serveRes.headers.get("Content-Disposition")).toContain('filename="photo.png"');

    const streamDesc = getBlobStreamDescriptor(serveRes.body);
    expect(streamDesc).toEqual({
      url: expect.stringContaining("/objects/"),
      rangeHeader: "bytes=0-7",
      contentLength: 8,
    });
    expect(mock.readFetches).toBe(0);

    // Consuming the response body streams the exact 8-byte PNG header!
    const headBytes = new Uint8Array(await serveRes.arrayBuffer());
    expect(Buffer.from(headBytes).equals(TINY_PNG.subarray(0, 8))).toBe(true);
    expect(mock.readFetches).toBe(1);

    // 7. Valid direct preview uploaded BEFORE `/complete` IS preserved (not tombstoned) and servable.
    const start2 = await host.fetch(`https://ember.example.test/api/rooms/${roomId}/uploads`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        Origin: "https://ember.example.test",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({
        name: "clip.mp4",
        type: "video/mp4",
        size: 16,
        clientMessageId: "cm-2",
      }),
    });
    expect(start2.status).toBe(201);
    const upload2 = (await start2.json()) as {
      id: string;
      direct?: { target?: { url: string }; preview?: { url: string } };
    };
    const mp4Header = new Uint8Array([
      0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00,
    ]);
    expect((await fetch(upload2.direct!.target!.url, { method: "PUT", body: mp4Header })).status).toBe(200);
    expect((await fetch(upload2.direct!.preview!.url, { method: "PUT", body: TINY_PNG })).status).toBe(200);

    const complete2 = await host.fetch(
      `https://ember.example.test/api/rooms/${roomId}/uploads/${upload2.id}/complete`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: "https://ember.example.test",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({}),
      },
    );
    expect(complete2.status).toBe(201);
    const msg2 = (await complete2.json()) as {
      attachment?: { previewUrl?: string };
    };
    expect(msg2.attachment?.previewUrl).toBeTruthy();

    mock.resetReadCounter();
    const previewRes = await host.fetch(`https://ember.example.test${msg2.attachment!.previewUrl!}`);
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("Content-Type")).toBe("image/png");
    expect(getBlobStreamDescriptor(previewRes.body)).not.toBeNull();
    expect(mock.readFetches).toBe(0);
    const previewBytes = new Uint8Array(await previewRes.arrayBuffer());
    expect(Buffer.from(previewBytes).equals(TINY_PNG)).toBe(true);

    // 8. 0-byte files cleanly fall back to `null` (server-proxied path).
    expect(
      await directUploads.plan({
        key: "empty1",
        objectKey: "files/empty1",
        previewKey: "previews/empty1",
        filename: "empty.txt",
        contentType: "text/plain",
        byteSize: 0,
      }),
    ).toBeNull();
  });

  it("keeps untouched lazy streams unpulled after event-loop turns and cancels upstream bodies when cancelled mid-open", async () => {
    let openCalls = 0;
    const untouched = createLazyBlobStream(
      { url: "https://example.test/blob", rangeHeader: undefined, contentLength: 16 },
      async () => {
        openCalls += 1;
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(16));
            controller.close();
          },
        });
      },
    );

    // Wait across multiple event-loop turns: highWaterMark: 0 guarantees openStream() stays uncalled.
    await new Promise((r) => setTimeout(r, 25));
    expect(openCalls).toBe(0);
    await untouched.cancel("handoff");
    expect(openCalls).toBe(0);

    // Cancelling while openStream() is still pending MUST immediately cancel the resolved upstream stream.
    let resolveOpen!: (stream: ReadableStream<Uint8Array>) => void;
    let upstreamCancelledReason: unknown = null;
    const upstream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {});
      },
      cancel(reason) {
        upstreamCancelledReason = reason;
      },
    });
    const slowLazy = createLazyBlobStream(
      { url: "https://example.test/slow", rangeHeader: undefined, contentLength: 100 },
      () =>
        new Promise<ReadableStream<Uint8Array>>((resolve) => {
          resolveOpen = resolve;
        }),
    );

    const reader = slowLazy.getReader();
    const readPromise = reader.read();
    await new Promise((r) => setTimeout(r, 10));
    const cancelPromise = reader.cancel("client_gone");
    resolveOpen(upstream);
    await Promise.all([readPromise, cancelPromise]);
    await new Promise((r) => setTimeout(r, 10));
    expect(upstreamCancelledReason).toBe("client_gone");
  });

  it("retains preview tombstones across delete(), preserves multipart metadata across restarts, and blocks stale Daemons before mutating Blob", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ember-vercel-blob-hardening-"));
    cleanupDirs.push(dir);
    const dbUrl = pathToFileURL(path.join(dir, "ember.db")).href;
    const client = createClient({ url: dbUrl });
    openClients.push(client);

    const leaseManager = new LeaseManager({
      client,
      holder: "daemon-1",
      renewIntervalMs: 60_000,
    });
    await leaseManager.start();
    await applyVercelMigrations({ mainClient: client, leaseManager });

    const mock = await startMockPrivateBlobServer();
    closeCallbacks.push(async () => {
      await leaseManager.shutdown();
      await mock.close();
    });

    const fileStore1 = new VercelBlobFileStore({ backend: mock.backend, client, leaseManager });
    const planner = new VercelBlobDirectUploadPlanner({ fileStore: fileStore1 });

    // 1. Tombstoned preview stays unreadable even after delete() purges late uploaded Blob bytes.
    const planned = await planner.plan({
      key: "tomb1",
      objectKey: "files/tomb1",
      previewKey: "previews/tomb1",
      filename: "doc.pdf",
      contentType: "application/pdf",
      byteSize: 10,
    });
    expect(planned).not.toBeNull();
    expect((await fetch(planned!.direct!.target!.url, { method: "PUT", body: new Uint8Array(10) })).status).toBe(200);
    await planner.finalize({
      key: "tomb1",
      objectKey: "files/tomb1",
      contentType: "application/pdf",
      filename: "doc.pdf",
      byteSize: 10,
    });
    // Late unchecked upload hits the still-valid presigned preview URL.
    expect((await fetch(planned!.direct!.preview!.url, { method: "PUT", body: TINY_PNG })).status).toBe(200);
    expect(await mock.backend.head("previews/tomb1")).not.toBeNull();
    expect(await fileStore1.head("previews/tomb1")).toBeNull();

    // Deleting the file + preview purges the Blob bytes AND tombstones BOTH preview AND file!
    await fileStore1.delete(["files/tomb1", "previews/tomb1"]);
    expect(await mock.backend.head("files/tomb1")).toBeNull();
    expect(await mock.backend.head("previews/tomb1")).toBeNull();
    expect(await fileStore1.head("files/tomb1")).toBeNull();
    expect(await fileStore1.head("previews/tomb1")).toBeNull();
    // Even if an attacker uploads to the presigned file OR preview URL AGAIN after delete(), both stay blocked!
    expect((await fetch(planned!.direct!.target!.url, { method: "PUT", body: new Uint8Array(10) })).status).toBe(200);
    expect((await fetch(planned!.direct!.preview!.url, { method: "PUT", body: TINY_PNG })).status).toBe(200);
    expect(await mock.backend.head("files/tomb1")).not.toBeNull();
    expect(await fileStore1.head("files/tomb1")).toBeNull();
    expect(await fileStore1.get("files/tomb1")).toBeNull();
    expect(await fileStore1.head("previews/tomb1")).toBeNull();
    expect(await fileStore1.get("previews/tomb1")).toBeNull();
    // Tombstones remain invisible to list().
    const listedAfterDelete = await fileStore1.list();
    expect(listedAfterDelete.objects.map((o) => o.key)).not.toContain("files/tomb1");
    expect(listedAfterDelete.objects.map((o) => o.key)).not.toContain("previews/tomb1");

    // 2. Resuming a multipart upload on a fresh VercelBlobFileStore (simulating Daemon restart)
    //    preserves verified contentType and filename.
    const mpu = await fileStore1.createMultipartUpload("files/restarted", {
      httpMetadata: { contentType: "image/png" },
      customMetadata: { filename: "diagram.png" },
    });
    const part1 = await mpu.uploadPart(1, TINY_PNG.subarray(0, 32));

    const fileStoreRestarted = new VercelBlobFileStore({ backend: mock.backend, client, leaseManager });
    const resumed = fileStoreRestarted.resumeMultipartUpload("files/restarted", mpu.uploadId);
    const part2 = await resumed.uploadPart(2, TINY_PNG.subarray(32));
    const completed = await resumed.complete([part1, part2]);
    expect(completed.httpMetadata?.contentType).toBe("image/png");
    expect(completed.customMetadata?.filename).toBe("diagram.png");
    const fetched = await fileStoreRestarted.head("files/restarted");
    expect(fetched?.httpMetadata?.contentType).toBe("image/png");
    expect(fetched?.customMetadata?.filename).toBe("diagram.png");

    // 2b. Aborting a multipart upload cancels backend upload AND durably prevents completion
    //     from both the original handle and a resumed handle after restart.
    const abortedMpu = await fileStore1.createMultipartUpload("files/aborted-mpu", {
      httpMetadata: { contentType: "text/plain" },
      customMetadata: { filename: "cancel.txt" },
    });
    // Resuming with a mismatched object key must throw immediately before any operation.
    expect(() =>
      fileStoreRestarted.resumeMultipartUpload("files/other-key", abortedMpu.uploadId),
    ).toThrow(/does not match/i);

    const abortedPart = await abortedMpu.uploadPart(1, "partial-data");
    await abortedMpu.abort();
    await expect(abortedMpu.uploadPart(2, "late-part")).rejects.toThrow(/aborted/i);
    await expect(abortedMpu.complete([abortedPart])).rejects.toThrow(/aborted/i);
    const resumedAfterAbort = fileStoreRestarted.resumeMultipartUpload(
      "files/aborted-mpu",
      abortedMpu.uploadId,
    );
    await expect(resumedAfterAbort.uploadPart(2, "late-part")).rejects.toThrow(/aborted/i);
    await expect(resumedAfterAbort.complete([abortedPart])).rejects.toThrow(/aborted/i);
    expect(await mock.backend.head("files/aborted-mpu")).toBeNull();
    expect(await fileStore1.head("files/aborted-mpu")).toBeNull();
    // Abort tombstone stays hidden from list().
    const listedAfterAbort = await fileStore1.list();
    expect(listedAfterAbort.objects.some((o) => o.key.includes("__mpu_aborted__"))).toBe(false);

    // 2c. If abort() commits while a resumed complete() is awaiting backend.head(), the atomic
    //     SQLite abort guard rejects publication AND purges the completed blob.
    const raceMpu = await fileStore1.createMultipartUpload("files/race-abort-mpu", {
      httpMetadata: { contentType: "text/plain" },
      customMetadata: { filename: "race.txt" },
    });
    const racePart = await raceMpu.uploadPart(1, "race-bytes");
    let releaseRaceHead!: () => void;
    const raceHeadGate = new Promise<void>((r) => {
      releaseRaceHead = r;
    });
    let raceHeadEntered!: () => void;
    const raceHeadEnteredP = new Promise<void>((r) => {
      raceHeadEntered = r;
    });
    const raceBackend: VercelBlobBackend = {
      ...mock.backend,
      async head(urlOrPathname, opts) {
        if (urlOrPathname.includes("race-abort-mpu")) {
          raceHeadEntered();
          await raceHeadGate;
        }
        return await mock.backend.head(urlOrPathname, opts);
      },
    };
    const raceStore = new VercelBlobFileStore({ backend: raceBackend, client, leaseManager });
    const resumedRace = raceStore.resumeMultipartUpload("files/race-abort-mpu", raceMpu.uploadId);
    const completing = resumedRace.complete([racePart]);
    await raceHeadEnteredP;
    await raceMpu.abort();
    releaseRaceHead();
    await expect(completing).rejects.toThrow(/aborted/i);
    expect(await mock.backend.head("files/race-abort-mpu")).toBeNull();
    expect(await fileStore1.head("files/race-abort-mpu")).toBeNull();

    // 3. Deposed/stale Daemon MUST fail with StaleLeaseError BEFORE mutating external Blob storage,
    //    even if lease loss happens while reading a streaming put() body or planning a direct upload.
    await fileStore1.put("files/protected", "keep-me", {
      httpMetadata: { contentType: "text/plain" },
      customMetadata: { filename: "keep.txt" },
    });
    const mpuBeforeLoss = await fileStore1.createMultipartUpload("files/mpu-stale", {
      httpMetadata: { contentType: "text/plain" },
      customMetadata: { filename: "stale.txt" },
    });

    // Simulate a slow streaming put() whose lease is stolen BEFORE the stream finishes.
    let finishSlowStream!: () => void;
    const slowStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("chunk-1"));
        finishSlowStream = () => {
          controller.enqueue(new TextEncoder().encode("chunk-2"));
          controller.close();
        };
      },
    });
    const slowPut = fileStore1.put("files/slow-put-after-takeover", slowStream, {
      httpMetadata: { contentType: "text/plain" },
    });

    // Force lease takeover by a new Daemon (generation 2) while slowStream is still open.
    await acquireLease(client, "daemon-2", 60_000, { force: true });
    finishSlowStream();
    await expect(slowPut).rejects.toBeInstanceOf(StaleLeaseError);
    expect(await mock.backend.head("files/slow-put-after-takeover")).toBeNull();
    expect(leaseManager.signal.aborted).toBe(true);

    await expect(fileStore1.delete("files/protected")).rejects.toBeInstanceOf(StaleLeaseError);
    // Underlying Blob object AND metadata row must still exist untouched!
    expect(await mock.backend.head("files/protected")).not.toBeNull();

    await expect(
      fileStore1.put("files/rogue", "bad-bytes", { httpMetadata: { contentType: "text/plain" } }),
    ).rejects.toBeInstanceOf(StaleLeaseError);
    expect(await mock.backend.head("files/rogue")).toBeNull();

    await expect(fileStore1.createMultipartUpload("files/rogue-mpu")).rejects.toBeInstanceOf(
      StaleLeaseError,
    );
    await expect(mpuBeforeLoss.uploadPart(1, "part")).rejects.toBeInstanceOf(StaleLeaseError);
    await expect(mpuBeforeLoss.complete([])).rejects.toBeInstanceOf(StaleLeaseError);
    await expect(
      planner.plan({
        key: "rogue-plan",
        objectKey: "files/rogue-plan",
        previewKey: "previews/rogue-plan",
        filename: "rogue.txt",
        contentType: "text/plain",
        byteSize: 16,
      }),
    ).rejects.toBeInstanceOf(StaleLeaseError);
  });

  it("authenticates private blob openStream() with Vercel OIDC credentials when BLOB_READ_WRITE_TOKEN is absent", async () => {
    const prevToken = process.env.BLOB_READ_WRITE_TOKEN;
    const prevStoreId = process.env.BLOB_STORE_ID;
    const prevOidc = process.env.VERCEL_OIDC_TOKEN;

    let capturedAuth: string | null = null;
    let capturedRange: string | null = null;
    let capturedUrl: string | null = null;

    delete process.env.BLOB_READ_WRITE_TOKEN;
    process.env.BLOB_STORE_ID = "store_test123456";
    const jwtHeader = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const jwtPayload = Buffer.from(
      JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sub: "test-oidc" }),
    ).toString("base64url");
    const fakeOidcJwt = `${jwtHeader}.${jwtPayload}.signature`;
    process.env.VERCEL_OIDC_TOKEN = fakeOidcJwt;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const hdrs = new Headers(init?.headers);
      capturedAuth = hdrs.get("authorization");
      capturedRange = hdrs.get("range");
      return new Response("hello-oidc", {
        status: 206,
        headers: {
          "content-type": "text/plain",
          "content-length": "10",
          "content-range": "bytes 0-9/10",
        },
      });
    }) as typeof fetch;

    try {
      const sdk = createSdkBlobBackend({ fetchImpl: fakeFetch });
      const stream = await sdk.openStream(
        "https://store_test123456.private.blob.vercel-storage.com/files/sample.txt",
        "bytes=0-9",
      );
      const text = await new Response(stream).text();
      expect(text).toBe("hello-oidc");
      expect(capturedUrl).toBe(
        "https://store_test123456.private.blob.vercel-storage.com/files/sample.txt",
      );
      expect(capturedAuth).toBe(`Bearer ${fakeOidcJwt}`);
      expect(capturedRange).toBe("bytes=0-9");
    } finally {
      if (prevToken === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
      else process.env.BLOB_READ_WRITE_TOKEN = prevToken;
      if (prevStoreId === undefined) delete process.env.BLOB_STORE_ID;
      else process.env.BLOB_STORE_ID = prevStoreId;
      if (prevOidc === undefined) delete process.env.VERCEL_OIDC_TOKEN;
      else process.env.VERCEL_OIDC_TOKEN = prevOidc;
    }
  });

  it("isolates reserved __system/* keys from user-facing FileStore and DirectUploadPlanner operations", async () => {
    expect(isReservedSystemKey("__system/session-secret")).toBe(true);
    expect(isReservedSystemKey("/__system/session-secret")).toBe(true);
    expect(isReservedSystemKey("../__system/session-secret")).toBe(true);
    expect(isReservedSystemKey("files/../__system/session-secret")).toBe(true);
    expect(isReservedSystemKey("files/../../__system/session-secret")).toBe(true);
    expect(isReservedSystemKey("\\__system\\session-secret")).toBe(true);
    expect(isReservedSystemKey("__mpu_aborted__/upload-1")).toBe(true);
    expect(isReservedSystemKey("files/normal.txt")).toBe(false);

    const { fileStore, planner, mock } = await openTestStore();
    await mock.backend.put(
      "__system/session-secret",
      new TextEncoder().encode("s".repeat(64)),
      { contentType: "text/plain", allowOverwrite: false },
    );

    expect(await fileStore.head("__system/session-secret")).toBeNull();
    expect(await fileStore.head("/__system/session-secret")).toBeNull();
    expect(await fileStore.get("__system/session-secret")).toBeNull();
    expect(await fileStore.get("files/../__system/session-secret")).toBeNull();
    expect((await fileStore.list({ prefix: "__system/" })).objects).toEqual([]);

    await expect(fileStore.put("__system/session-secret", "overwrite")).rejects.toThrow(
      /reserved system blob key/i,
    );
    await expect(fileStore.delete("__system/session-secret")).rejects.toThrow(
      /reserved system blob key/i,
    );
    await expect(fileStore.createMultipartUpload("/__system/session-secret")).rejects.toThrow(
      /reserved system blob key/i,
    );
    await expect(
      planner.plan({
        key: "k1",
        objectKey: "__system/session-secret",
        previewKey: "previews/k1",
        filename: "secret.txt",
        contentType: "text/plain",
        byteSize: 64,
      }),
    ).rejects.toThrow(/reserved system blob key/i);
    await expect(
      planner.finalize({
        key: "k1",
        objectKey: "/__system/session-secret",
        contentType: "text/plain",
        filename: "secret.txt",
        byteSize: 64,
      }),
    ).rejects.toThrow(/reserved system blob key/i);

    // Underlying secret remains intact in Private Blob.
    expect(await mock.backend.head("__system/session-secret")).not.toBeNull();
  });
});
