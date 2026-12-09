import { mkdir, readFile, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadBindingsApi,
  type FileStore,
  type StoredObjectBody,
} from "../helpers/node-host-api.ts";
import {
  createCorruptPng,
  createTruncatedPng,
  createValidPng,
  parseWebpDimensions,
} from "../helpers/png-webp.ts";
import { createTempTracker } from "../helpers/temp.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) {
        controller.enqueue(bytes);
      }
      controller.close();
    },
  });
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

describe("Tier 2 Area D: Local Bindings Boundary & Corner Cases", () => {
  const tempTracker = createTempTracker();

  afterEach(async () => {
    await tempTracker.cleanupAll();
  });

  async function withBothStores(fn: (store: FileStore, kind: "memory" | "disk") => Promise<void>) {
    const bindings = await loadBindingsApi();
    await fn(bindings.createMemoryFileStore(), "memory");
    const dir = await tempTracker.createDir("disk-boundary");
    await fn(bindings.createDiskFileStore(dir.dir), "disk");
  }

  it("T2-D1: FileStore head() omits 'body' key while get() includes it, and missing keys return null (memory & disk)", async () => {
    await withBothStores(async (store) => {
      await store.put("k1", encoder.encode("hello"));

      const h = await store.head("k1");
      const g = await store.get("k1");
      expect(h).not.toBeNull();
      expect(g).not.toBeNull();
      expect("body" in h!).toBe(false);
      expect("body" in g!).toBe(true);
      expect(h!.uploaded).toBeInstanceOf(Date);
      await g!.body.cancel();

      expect(await store.head("nope")).toBeNull();
      expect(await store.get("nope")).toBeNull();
    });
  });

  it("T2-D2: FileStore put() honors onlyIf If-None-Match '*' returning null on conflict without overwriting (memory & disk)", async () => {
    await withBothStores(async (store) => {
      const first = await store.put("files/once", encoder.encode("first"), {
        onlyIf: new Headers({ "If-None-Match": "*" }),
      });
      expect(first).not.toBeNull();

      const conflict = await store.put("files/once", encoder.encode("second"), {
        onlyIf: new Headers({ "If-None-Match": "*" }),
      });
      expect(conflict).toBeNull();

      const stillFirst = await store.get("files/once");
      expect(decoder.decode(await stillFirst!.arrayBuffer())).toBe("first");

      const overwritten = await store.put("files/once", encoder.encode("third"));
      expect(overwritten).not.toBeNull();
      const nowThird = await store.get("files/once");
      expect(decoder.decode(await nowThird!.arrayBuffer())).toBe("third");
    });
  });

  it("T2-D3: FileStore get(key, { range }) slices start, mid, beyond-EOF, zero-length, and past-EOF while preserving full size", async () => {
    await withBothStores(async (store) => {
      await store.put("range.txt", encoder.encode("0123456789"));

      const cases: Array<{ offset: number; length: number; expected: string }> = [
        { offset: 0, length: 4, expected: "0123" },
        { offset: 3, length: 5, expected: "34567" },
        { offset: 8, length: 100, expected: "89" },
        { offset: 2, length: 0, expected: "" },
        { offset: 50, length: 5, expected: "" },
      ];

      for (const c of cases) {
        const obj = await store.get("range.txt", {
          range: { offset: c.offset, length: c.length },
        });
        expect(obj).not.toBeNull();
        expect(obj!.size).toBe(10);
        expect(decoder.decode(await obj!.arrayBuffer())).toBe(c.expected);
      }
    });
  });

  it("T2-D4: FileStore yields fresh ReadableStream per get(), sorts list({ prefix }), and supports idempotent delete(string | string[])", async () => {
    await withBothStores(async (store) => {
      await store.put("a/2", "two");
      await store.put("a/1", "one");
      await store.put("b/1", "bee");

      const g1 = await store.get("a/1");
      const g2 = await store.get("a/1");
      expect(g1).not.toBeNull();
      expect(g2).not.toBeNull();

      expect(decoder.decode(await readStreamBytes(g1!.body))).toBe("one");
      expect(decoder.decode(await readStreamBytes(g2!.body))).toBe("one");

      const listed = await store.list({ prefix: "a/" });
      expect(listed.objects).toEqual([{ key: "a/1" }, { key: "a/2" }]);

      await store.delete("missing");
      await store.delete(["a/1", "missing", "b/1"]);
      await store.delete([]);

      const remaining = await store.list();
      expect(remaining.objects).toEqual([{ key: "a/2" }]);
    });
  });

  it("T2-D5: FileStore multipart enforces ascending part assembly and rejects double complete, post-complete, post-abort, and unknown uploadId", async () => {
    await withBothStores(async (store) => {
      // (a) Out-of-order parts assemble in ascending partNumber order.
      const up = await store.createMultipartUpload("mp/ordered");
      const p2 = await up.uploadPart(2, "BBB");
      const p1 = await up.uploadPart(1, "AAA");
      const done = await up.complete([p2, p1]);
      expect(done.size).toBe(6);
      const assembled = await store.get("mp/ordered");
      expect(decoder.decode(await assembled!.arrayBuffer())).toBe("AAABBB");

      // (b) Double complete rejects.
      await expect(up.complete([p1, p2])).rejects.toThrow();

      // (c) uploadPart after complete rejects.
      await expect(up.uploadPart(3, "CCC")).rejects.toThrow();

      // (d) abort prevents subsequent uploadPart and complete.
      const aborted = await store.createMultipartUpload("mp/aborted");
      const ap1 = await aborted.uploadPart(1, "X");
      await aborted.abort();
      await expect(aborted.uploadPart(2, "Y")).rejects.toThrow();
      await expect(aborted.complete([ap1])).rejects.toThrow();
      expect(await store.head("mp/aborted")).toBeNull();

      // (e) Unknown uploadId via resumeMultipartUpload rejects on uploadPart & complete.
      const ghost = store.resumeMultipartUpload("mp/ghost", "nonexistent-upload-id");
      await expect(ghost.uploadPart(1, "X")).rejects.toThrow();
      await expect(ghost.complete([])).rejects.toThrow();
    });
  });

  it("T2-D6: DiskFileStore handles nested keys and never reads or overwrites files outside rootDir", async () => {
    const bindings = await loadBindingsApi();
    const parent = await tempTracker.createDir("disk-escape");
    const outsidePath = parent.path("outside-secret.txt");
    const rootDir = parent.path("store");
    await mkdir(rootDir, { recursive: true });
    await writeFile(outsidePath, "DO_NOT_TOUCH", "utf8");

    const disk = bindings.createDiskFileStore(rootDir);

    // Valid nested keys work cleanly.
    await disk.put("files/2026/key_1.png", encoder.encode("png-data"));
    await disk.put("previews/abc.webp", encoder.encode("webp-data"));
    expect((await disk.list({ prefix: "files/" })).objects).toEqual([
      { key: "files/2026/key_1.png" },
    ]);

    // Attempting traversal read must never leak outside file contents.
    let escapedRead: StoredObjectBody | null = null;
    try {
      escapedRead = await disk.get("../outside-secret.txt");
    } catch {
      // Rejection is also safe and acceptable.
    }
    if (escapedRead) {
      expect(decoder.decode(await escapedRead.arrayBuffer())).not.toBe("DO_NOT_TOUCH");
    }

    // Attempting traversal write must never modify outside-secret.txt.
    try {
      await disk.put("../outside-secret.txt", encoder.encode("PWNED"));
    } catch {
      // Rejection is also safe and acceptable.
    }

    expect(await readFile(outsidePath, "utf8")).toBe("DO_NOT_TOUCH");
  });

  it("T2-D7: AssetFetcher blocks ../, encoded %2e%2e, nested traversal, null bytes, and backslash escapes", async () => {
    const bindings = await loadBindingsApi();
    const parent = await tempTracker.createDir("asset-traversal");
    const publicDir = parent.path("public");
    await mkdir(publicDir, { recursive: true });
    await writeFile(parent.path("secret.txt"), "TOP_SECRET", "utf8");
    await writeFile(parent.path("public", "index.html"), "<h1>OK</h1>", "utf8");

    const assets = bindings.createAssetFetcher({ dir: publicDir });
    const attacks = [
      "https://ember.test/../secret.txt",
      "https://ember.test/%2e%2e/secret.txt",
      "https://ember.test/assets/../../secret.txt",
      "https://ember.test/index.html%00.png",
      "https://ember.test/%2e%2e%5csecret.txt",
    ];

    for (const url of attacks) {
      const res = await assets.fetch(url);
      expect([400, 403, 404]).toContain(res.status);
      const body = await res.text();
      expect(body).not.toContain("TOP_SECRET");
    }
  });

  it("T2-D8: AssetFetcher handles ETag 304, HEAD, 404.html with status 404, and no-dir fallback 404", async () => {
    const bindings = await loadBindingsApi();
    const dir = await tempTracker.createDir("asset-edge");
    await writeFile(dir.path("index.html"), "<h1>Home</h1>", "utf8");
    await writeFile(dir.path("404.html"), "<h1>Not Found</h1>", "utf8");
    await writeFile(dir.path("logo.png"), createValidPng(16, 16));

    const assets = bindings.createAssetFetcher({ dir: dir.dir });

    // (a) GET + conditional If-None-Match -> 304 with empty body.
    const first = await assets.fetch("https://ember.test/logo.png");
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    await first.arrayBuffer();

    const notModified = await assets.fetch(
      new Request("https://ember.test/logo.png", {
        headers: { "If-None-Match": etag! },
      }),
    );
    expect(notModified.status).toBe(304);
    expect((await notModified.arrayBuffer()).byteLength).toBe(0);

    // (b) HEAD returns 200, matching Content-Type & ETag, empty body.
    const head = await assets.fetch(
      new Request("https://ember.test/logo.png", { method: "HEAD" }),
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toContain("image/png");
    expect(head.headers.get("etag")).toBe(etag);
    expect((await head.arrayBuffer()).byteLength).toBe(0);

    // (c) Missing path returns status 404 with 404.html contents.
    const missing = await assets.fetch("https://ember.test/does-not-exist");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("<h1>Not Found</h1>");

    // (d) Fallback no-dir fetcher always returns 404.
    const fallback = bindings.createAssetFetcher();
    const fbRes = await fallback.fetch("https://ember.test/anything");
    expect(fbRes.status).toBe(404);
    await fbRes.body?.cancel();
  });

  it("T2-D9: createTestImageTransformer rejects corrupt PNG, truncated PNG, non-image bytes, and empty stream", async () => {
    const bindings = await loadBindingsApi();
    const images = bindings.createTestImageTransformer();

    const invalidInputs: Array<{ label: string; bytes: Uint8Array }> = [
      { label: "zero-padded IHDR without IDAT/IEND", bytes: createCorruptPng(1024, 1600, 1200) },
      { label: "truncated PNG missing IEND", bytes: createTruncatedPng(64, 64) },
      { label: "non-image text bytes", bytes: encoder.encode("not a png") },
      { label: "empty 0-byte stream", bytes: new Uint8Array(0) },
    ];

    for (const input of invalidInputs) {
      await expect(
        images
          .input(bytesToStream(input.bytes))
          .transform({ width: 1200, height: 800, fit: "scale-down" })
          .output({ format: "image/webp", anim: false }),
        `Expected rejection for ${input.label}`,
      ).rejects.toThrow();
    }
  });

  it("T2-D10: createTestImageTransformer computes exact scale-down geometry (1067x800, 1200x800, and no upscale 400x300)", async () => {
    const bindings = await loadBindingsApi();
    const images = bindings.createTestImageTransformer();

    const cases = [
      { inW: 1600, inH: 1200, outW: 1067, outH: 800 },
      { inW: 2400, inH: 1600, outW: 1200, outH: 800 },
      { inW: 400, inH: 300, outW: 400, outH: 300 },
    ];

    for (const c of cases) {
      const png = createValidPng(c.inW, c.inH);
      const output = await images
        .input(bytesToStream(png))
        .transform({ width: 1200, height: 800, fit: "scale-down" })
        .output({ format: "image/webp", anim: false });

      expect(output.contentType()).toBe("image/webp");
      const bytes = await readStreamBytes(output.image());
      const dims = parseWebpDimensions(bytes);
      expect(dims).not.toBeNull();
      expect({ width: dims!.width, height: dims!.height }).toEqual({
        width: c.outW,
        height: c.outH,
      });
    }
  });
});
