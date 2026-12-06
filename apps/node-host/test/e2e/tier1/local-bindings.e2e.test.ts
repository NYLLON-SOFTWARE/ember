import { mkdir, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { loadBindingsApi } from "../helpers/node-host-api.ts";
import { createValidPng, parseWebpDimensions } from "../helpers/png-webp.ts";
import { createTempTracker } from "../helpers/temp.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToStream(bytes: Uint8Array, chunkSize = 16_384): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
        controller.enqueue(bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength)));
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

describe("Tier 1 Area D: Local Bindings (Memory/Disk FileStore, AssetFetcher, ImageTransformer, EmailSender)", () => {
  const tempTracker = createTempTracker();

  afterEach(async () => {
    await tempTracker.cleanupAll();
  });

  it("T1-D1: createMemoryFileStore supports put, head, get, list({ prefix }), and delete", async () => {
    const bindings = await loadBindingsApi();
    const store = bindings.createMemoryFileStore();

    const stored = await store.put("files/a.txt", encoder.encode("hello"), {
      httpMetadata: { contentType: "text/plain" },
      customMetadata: { filename: "a.txt" },
    });
    expect(stored).not.toBeNull();
    expect(stored!.size).toBe(5);

    const head = await store.head("files/a.txt");
    expect(head).not.toBeNull();
    expect(head!.key).toBe("files/a.txt");
    expect(head!.size).toBe(5);
    expect(head!.uploaded).toBeInstanceOf(Date);
    expect(head!.httpMetadata).toEqual({ contentType: "text/plain" });
    expect(head!.customMetadata).toEqual({ filename: "a.txt" });

    const got = await store.get("files/a.txt");
    expect(got).not.toBeNull();
    expect(decoder.decode(await got!.arrayBuffer())).toBe("hello");

    const listed = await store.list({ prefix: "files/" });
    expect(listed.objects).toEqual([{ key: "files/a.txt" }]);

    await store.delete("files/a.txt");
    expect(await store.head("files/a.txt")).toBeNull();
    expect(await store.get("files/a.txt")).toBeNull();
  });

  it("T1-D2: createMemoryFileStore supports multipart upload, resumeMultipartUpload, ReadableStream part, and complete", async () => {
    const bindings = await loadBindingsApi();
    const store = bindings.createMemoryFileStore();

    const upload = await store.createMultipartUpload("files/big.bin", {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: { filename: "big.bin" },
    });

    const p1 = await upload.uploadPart(1, encoder.encode("AAAA"));
    const resumed = store.resumeMultipartUpload("files/big.bin", upload.uploadId);
    const p2 = await resumed.uploadPart(2, bytesToStream(encoder.encode("BBBBBB")));

    const completed = await resumed.complete([p1, p2]);
    expect(completed.key).toBe("files/big.bin");
    expect(completed.size).toBe(10);
    expect(completed.httpMetadata).toEqual({ contentType: "application/octet-stream" });
    expect(completed.customMetadata).toEqual({ filename: "big.bin" });

    const fetched = await store.get("files/big.bin");
    expect(fetched).not.toBeNull();
    expect(decoder.decode(await fetched!.arrayBuffer())).toBe("AAAABBBBBB");
  });

  it("T1-D3: createDiskFileStore persists bytes and metadata across instances and supports clear()", async () => {
    const bindings = await loadBindingsApi();
    const dir = await tempTracker.createDir("disk-store");

    const disk1 = bindings.createDiskFileStore(dir.dir);
    const payload = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]);
    await disk1.put("avatars/u1.webp", payload, {
      httpMetadata: { contentType: "image/webp" },
      customMetadata: { owner: "u1" },
    });

    const disk2 = bindings.createDiskFileStore(dir.dir);
    const head = await disk2.head("avatars/u1.webp");
    expect(head).not.toBeNull();
    expect(head!.size).toBe(payload.byteLength);
    expect(head!.uploaded).toBeInstanceOf(Date);
    expect(head!.httpMetadata).toEqual({ contentType: "image/webp" });
    expect(head!.customMetadata).toEqual({ owner: "u1" });

    const got = await disk2.get("avatars/u1.webp");
    expect(got).not.toBeNull();
    expect(new Uint8Array(await got!.arrayBuffer())).toEqual(payload);

    expect((await disk2.list({ prefix: "avatars/" })).objects).toEqual([
      { key: "avatars/u1.webp" },
    ]);

    await disk2.clear();
    expect((await disk2.list()).objects).toEqual([]);
    expect(await disk2.head("avatars/u1.webp")).toBeNull();
  });

  it("T1-D4: FileStore.put accurately stores Uint8Array, ArrayBuffer, DataView, string, Blob, ReadableStream, and null", async () => {
    const bindings = await loadBindingsApi();
    const store = bindings.createMemoryFileStore();

    const buf = new ArrayBuffer(6);
    new Uint8Array(buf).set(encoder.encode("buf123"));
    const backing = encoder.encode("__view__");
    const dataView = new DataView(backing.buffer, 2, 4); // "view"

    await store.put("t/u8", encoder.encode("uint8"));
    await store.put("t/ab", buf);
    await store.put("t/dv", dataView);
    await store.put("t/str", "plain-string");
    await store.put("t/blob", new Blob(["blob-data"]));
    await store.put("t/stream", bytesToStream(encoder.encode("stream-data"), 3));
    await store.put("t/null", null);

    const expectText = async (key: string, expected: string) => {
      const obj = await store.get(key);
      expect(obj).not.toBeNull();
      expect(obj!.size).toBe(encoder.encode(expected).byteLength);
      expect(decoder.decode(await obj!.arrayBuffer())).toBe(expected);
    };

    await expectText("t/u8", "uint8");
    await expectText("t/ab", "buf123");
    await expectText("t/dv", "view");
    await expectText("t/str", "plain-string");
    await expectText("t/blob", "blob-data");
    await expectText("t/stream", "stream-data");
    await expectText("t/null", "");
  });

  it("T1-D5: createAssetFetcher({ dir }) serves /, JS, CSS, and SVG with proper MIME types and ETag", async () => {
    const bindings = await loadBindingsApi();
    const dir = await tempTracker.createDir("assets-happy");
    await mkdir(dir.path("assets"), { recursive: true });
    await mkdir(dir.path("styles"), { recursive: true });
    await writeFile(dir.path("index.html"), "<!doctype html><html><body>Index</body></html>", "utf8");
    await writeFile(dir.path("assets", "app.js"), "export const x = 1;\n", "utf8");
    await writeFile(dir.path("styles", "site.css"), "body { margin: 0; }\n", "utf8");
    await writeFile(dir.path("assistant-avatar.svg"), "<svg></svg>", "utf8");
    await writeFile(dir.path("404.html"), "<h1>Missing</h1>", "utf8");

    const assets = bindings.createAssetFetcher({ dir: dir.dir });

    const rootRes = await assets.fetch("/");
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toContain("text/html");
    expect(rootRes.headers.get("etag")).toBeTruthy();
    expect(await rootRes.text()).toContain("<body>Index</body>");

    const jsRes = await assets.fetch(new URL("https://ember.test/assets/app.js"));
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toMatch(/javascript/i);
    expect(await jsRes.text()).toBe("export const x = 1;\n");

    const cssRes = await assets.fetch(new URL("https://ember.test/styles/site.css"));
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");
    expect(await cssRes.text()).toBe("body { margin: 0; }\n");

    const svgRes = await assets.fetch(new Request("https://ember.test/assistant-avatar.svg"));
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toContain("image/svg+xml");
    expect(await svgRes.text()).toBe("<svg></svg>");
  });

  it("T1-D6: createTestImageTransformer transforms valid 1600x1200 PNG into 1067x800 WebP", async () => {
    const bindings = await loadBindingsApi();
    const images = bindings.createTestImageTransformer();
    const png = createValidPng(1600, 1200);

    const output = await images
      .input(bytesToStream(png, 65_536))
      .transform({ width: 1200, height: 800, fit: "scale-down" })
      .output({ format: "image/webp", anim: false });

    expect(output.contentType()).toBe("image/webp");
    const webpBytes = await readStreamBytes(output.image());
    const dims = parseWebpDimensions(webpBytes);
    expect(dims).not.toBeNull();
    expect(dims?.width).toBe(1067);
    expect(dims?.height).toBe(800);
  });

  it("T1-D7: createTestEmailSender records sent messages and supports clear()", async () => {
    const bindings = await loadBindingsApi();
    const email = bindings.createTestEmailSender();

    const msg = {
      from: { name: "Ember", email: "noreply@ember.test" },
      to: "ada@example.com",
      subject: "Welcome",
      text: "Hi",
      html: "<p>Hi</p>",
    };

    await email.send(msg);
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]).toEqual(msg);

    email.clear();
    expect(email.sent).toEqual([]);
  });
});
