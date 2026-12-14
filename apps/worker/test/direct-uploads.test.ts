import { uploadCompletePath, uploadsPath, type Bootstrap, type HostInfo, type Upload } from "@ember/protocol";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { objectKey, previewKey } from "../src/files/blobs";
import { keptAs, type DirectUploadPlanner } from "../src/files/uploads";
import { storedPng } from "./png-files";
import { api, apiWith, builtPages, freshDeploy, freshRoom, signIn, type FileMessage } from "./support";

const files = (env as unknown as Env).FILES!;

/** Builds a minimal valid JPEG with `padding` bytes of leading APP1 metadata before its SOF0 frame header. */
function paddedJpeg(width: number, height: number, padding: number): Uint8Array {
  const chunks: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];
  let remaining = padding;
  while (remaining > 0) {
    const payload = Math.min(remaining, 60_000);
    const segment = new Uint8Array(4 + payload);
    segment[0] = 0xff;
    segment[1] = 0xe1;
    const length = payload + 2;
    segment[2] = (length >> 8) & 0xff;
    segment[3] = length & 0xff;
    chunks.push(segment);
    remaining -= payload;
  }
  const sof0 = new Uint8Array([0xff, 0xc0, 0x00, 0x0b, 0x08, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, 0x01, 0x01, 0x11, 0x00]);
  const sosAndEoi = new Uint8Array([0xff, 0xda, 0xff, 0xd9]);
  chunks.push(sof0, sosAndEoi);
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const rewriteMetadata: DirectUploadPlanner["finalize"] = async ({ objectKey: objKey, contentType, filename }) => {
  const existing = await files.get(objKey);
  if (existing) await files.put(objKey, await existing.arrayBuffer(), keptAs(contentType, filename));
};

beforeEach(freshDeploy);

describe("Bootstrap host descriptor", () => {
  it("omits host on default Cloudflare deployments and returns env.HOST when configured", async () => {
    const defaultBootstrap = (await (await api("/api/bootstrap")).json()) as Bootstrap;
    expect("host" in defaultBootstrap).toBe(false);

    const host: HostInfo = {
      name: "Example Host",
      secretsLocation: "in your project's Environment Variables settings",
      huddlesOnboarding: false,
      customDomainSteps: "generic",
      nativeEmail: false,
      dashboardUrl: "https://host.example.com/project",
    };
    const customBootstrap = (await (await apiWith({ HOST: host }, "/api/bootstrap")).json()) as Bootstrap;
    expect(customBootstrap.host).toEqual(host);
  });
});

describe("Direct-to-storage uploads", () => {
  const simplePlanner = (opts?: {
    onFinalize?: DirectUploadPlanner["finalize"];
    withPreview?: boolean;
    connectOrigins?: readonly string[];
  }): DirectUploadPlanner => ({
    ...(opts?.connectOrigins && { connectOrigins: opts.connectOrigins }),
    plan: async ({ objectKey: objKey, previewKey: pKey }) => ({
      direct: {
        target: { url: `https://storage.test/${objKey}`, headers: { "x-upload-token": "t1" } },
        ...(opts?.withPreview && { preview: { url: `https://storage.test/${pKey}` } }),
      },
    }),
    finalize: opts?.onFinalize ?? rewriteMetadata,
  });

  it("adds valid DIRECT_UPLOADS.connectOrigins to Content-Security-Policy connect-src while leaving defaults unchanged", async () => {
    const defaultPage = await apiWith({ ASSETS: builtPages }, "/");
    const defaultCsp = defaultPage.headers.get("Content-Security-Policy") ?? "";
    expect(defaultCsp).toContain("connect-src 'self' wss://ember.test;");

    const planner = simplePlanner({
      connectOrigins: ["https://storage.example.com", "https://*.storage.example.com", "http://insecure.example.com", "https://evil.test; script-src *"],
    });
    const directPage = await apiWith({ ASSETS: builtPages, DIRECT_UPLOADS: planner }, "/");
    const directCsp = directPage.headers.get("Content-Security-Policy") ?? "";
    expect(directCsp).toContain("connect-src 'self' wss://ember.test https://storage.example.com https://*.storage.example.com;");
    expect(directCsp).not.toContain("insecure.example.com");
    expect(directCsp).not.toContain("evil.test");
  });

  it("answers 404 on /complete when DIRECT_UPLOADS is not configured", async () => {
    const room = await freshRoom("lobby");
    const ada = await signIn("Ada");
    const started = await api(uploadsPath(room), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "notes.txt", type: "text/plain", size: 5, clientMessageId: "c1" }),
    });
    expect(started.status).toBe(201);
    const upload = (await started.json()) as Upload;
    expect(upload.direct).toBeUndefined();

    const completed = await api(uploadCompletePath(room, upload.id), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(completed.status).toBe(404);
  });

  it("falls back to standard part uploads when the planner returns null", async () => {
    const room = await freshRoom("lobby");
    const ada = await signIn("Ada");
    const planner: DirectUploadPlanner = { plan: async () => null, finalize: rewriteMetadata };
    const started = await apiWith({ DIRECT_UPLOADS: planner }, uploadsPath(room), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "notes.txt", type: "text/plain", size: 5, clientMessageId: "c1" }),
    });
    expect(started.status).toBe(201);
    const upload = (await started.json()) as Upload;
    expect(upload.direct).toBeUndefined();
    expect(upload.parts).toBe(1);
  });

  it("verifies size, sniffs real magic bytes, finalizes metadata, and posts idempotently for single-PUT direct uploads", async () => {
    const room = await freshRoom("lobby");
    const ada = await signIn("Ada");
    const png = storedPng(16, 12);
    const finalized = vi.fn(rewriteMetadata);
    const planner = simplePlanner({ onFinalize: finalized });

    const started = await apiWith({ DIRECT_UPLOADS: planner }, uploadsPath(room), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      // Browser falsely claims text/html; server must identify real image/png from magic bytes.
      body: JSON.stringify({ name: "photo.png", type: "text/html", size: png.byteLength, clientMessageId: "c1" }),
    });
    expect(started.status).toBe(201);
    const upload = (await started.json()) as Upload;
    expect(upload.direct?.target?.url).toBe(`https://storage.test/${objectKey(upload.id)}`);

    // Completing before bytes land in storage returns 409.
    const tooEarly = await apiWith({ DIRECT_UPLOADS: planner }, uploadCompletePath(room, upload.id), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(tooEarly.status).toBe(409);

    // Simulate direct browser PUT straight into storage.
    await files.put(objectKey(upload.id), png);

    const completed = await apiWith({ DIRECT_UPLOADS: planner }, uploadCompletePath(room, upload.id), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(completed.status).toBe(201);
    const message = (await completed.json()) as FileMessage;
    expect(message.attachment.contentType).toBe("image/png");
    expect(message.attachment.width).toBe(16);
    expect(message.attachment.height).toBe(12);
    expect(finalized).toHaveBeenCalledExactlyOnceWith({
      key: upload.id,
      objectKey: objectKey(upload.id),
      contentType: "image/png",
      filename: "photo.png",
      byteSize: png.byteLength,
    });

    // Served file uses finalized verified content-type and filename.
    const served = await api(message.attachment.url, { headers: { Cookie: ada.cookie } });
    expect(served.status).toBe(200);
    expect(served.headers.get("Content-Type")).toBe("image/png");
    expect(served.headers.get("Content-Disposition")).toContain("photo.png");

    // Completing again is idempotent (200 with the same message).
    const retry = await apiWith({ DIRECT_UPLOADS: planner }, uploadCompletePath(room, upload.id), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as FileMessage).id).toBe(message.id);
  });

  it("reads beyond the initial 256 KiB sniff window to find dimensions of JPEGs with large leading metadata", async () => {
    const room = await freshRoom("lobby");
    const ada = await signIn("Ada");
    const planner = simplePlanner({ withPreview: true });
    const jpeg = paddedJpeg(640, 480, 300 * 1024);

    const started = await apiWith({ DIRECT_UPLOADS: planner }, uploadsPath(room), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "exif.jpg", type: "image/jpeg", size: jpeg.byteLength, clientMessageId: "c-exif" }),
    });
    const upload = (await started.json()) as Upload;
    await files.put(objectKey(upload.id), jpeg);
    await files.put(previewKey(upload.id), storedPng(320, 240));

    const completed = await apiWith({ DIRECT_UPLOADS: planner }, uploadCompletePath(room, upload.id), {
      method: "POST",
      headers: { Cookie: ada.cookie },
    });
    expect(completed.status).toBe(201);
    const message = (await completed.json()) as FileMessage;
    expect(message.attachment.contentType).toBe("image/jpeg");
    expect(message.attachment.width).toBe(640);
    expect(message.attachment.height).toBe(480);
    expect(message.attachment.previewUrl).toBeDefined();
  });

  it("rejects mismatched sizes and deletes the orphaned blob from storage", async () => {
    const room = await freshRoom("lobby");
    const ada = await signIn("Ada");
    const planner = simplePlanner();

    for (const [declared, actual, expectedStatus] of [
      [10, 5, 400],
      [10, 20, 413],
    ] as const) {
      const started = await apiWith({ DIRECT_UPLOADS: planner }, uploadsPath(room), {
        method: "POST",
        headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "doc.txt", type: "text/plain", size: declared, clientMessageId: `c-${declared}-${actual}` }),
      });
      const upload = (await started.json()) as Upload;
      await files.put(objectKey(upload.id), new Uint8Array(actual));

      const completed = await apiWith({ DIRECT_UPLOADS: planner }, uploadCompletePath(room, upload.id), {
        method: "POST",
        headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
        body: "{}",
      });
      expect(completed.status).toBe(expectedStatus);
      expect(await files.head(objectKey(upload.id))).toBeNull();
    }
  });

  it("validates direct previews and deletes invalid ones while still posting the file", async () => {
    const room = await freshRoom("lobby");
    const ada = await signIn("Ada");
    const planner = simplePlanner({ withPreview: true });
    const png = storedPng(120, 80);

    // Valid preview uploaded directly to previewKey.
    const validStart = await apiWith({ DIRECT_UPLOADS: planner }, uploadsPath(room), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "photo.png", type: "image/png", size: png.byteLength, clientMessageId: "c-valid" }),
    });
    const validUpload = (await validStart.json()) as Upload;
    await files.put(objectKey(validUpload.id), png);
    await files.put(previewKey(validUpload.id), storedPng(60, 40));

    const validDone = await apiWith({ DIRECT_UPLOADS: planner }, uploadCompletePath(room, validUpload.id), {
      method: "POST",
      headers: { Cookie: ada.cookie },
    });
    expect(validDone.status).toBe(201);
    const validMsg = (await validDone.json()) as FileMessage;
    expect(validMsg.attachment.previewUrl).toBeDefined();

    // Invalid (non-image) preview uploaded directly to previewKey is deleted and omitted.
    const badStart = await apiWith({ DIRECT_UPLOADS: planner }, uploadsPath(room), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "photo2.png", type: "image/png", size: png.byteLength, clientMessageId: "c-bad" }),
    });
    const badUpload = (await badStart.json()) as Upload;
    await files.put(objectKey(badUpload.id), png);
    await files.put(previewKey(badUpload.id), new TextEncoder().encode("<script>alert(1)</script>"));

    const badDone = await apiWith({ DIRECT_UPLOADS: planner }, uploadCompletePath(room, badUpload.id), {
      method: "POST",
      headers: { Cookie: ada.cookie },
    });
    expect(badDone.status).toBe(201);
    const badMsg = (await badDone.json()) as FileMessage;
    expect(badMsg.attachment.previewUrl).toBeUndefined();
    expect(await files.head(previewKey(badUpload.id))).toBeNull();
  });

  it("supports direct multipart uploads with completeMultipart assembly", async () => {
    const room = await freshRoom("lobby");
    const ada = await signIn("Ada");
    const body = new TextEncoder().encode("part-one--part-two!!");
    const assembled = vi.fn(async ({ objectKey: objKey }) => {
      await files.put(objKey, body);
    });
    const planner: DirectUploadPlanner = {
      plan: async ({ objectKey: objKey }) => ({
        partSize: 10,
        parts: 2,
        multipartUploadId: "mp-direct-1",
        direct: {
          parts: [
            { url: `https://storage.test/${objKey}?part=1` },
            { url: `https://storage.test/${objKey}?part=2` },
          ],
        },
      }),
      completeMultipart: assembled,
      finalize: rewriteMetadata,
    };

    const started = await apiWith({ DIRECT_UPLOADS: planner }, uploadsPath(room), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "notes.txt", type: "text/plain", size: body.byteLength, clientMessageId: "c-mp" }),
    });
    expect(started.status).toBe(201);
    const upload = (await started.json()) as Upload;
    expect(upload.parts).toBe(2);
    expect(upload.partSize).toBe(10);
    expect(upload.direct?.parts).toHaveLength(2);

    // Missing parts receipt returns 409.
    const missingParts = await apiWith({ DIRECT_UPLOADS: planner }, uploadCompletePath(room, upload.id), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(missingParts.status).toBe(409);

    const receipts = [
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ];
    const completed = await apiWith({ DIRECT_UPLOADS: planner }, uploadCompletePath(room, upload.id), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ parts: receipts }),
    });
    expect(completed.status).toBe(201);
    expect(assembled).toHaveBeenCalledExactlyOnceWith({
      key: upload.id,
      objectKey: objectKey(upload.id),
      multipartUploadId: "mp-direct-1",
      parts: receipts,
    });
    const message = (await completed.json()) as FileMessage;
    expect(message.attachment.contentType).toBe("text/plain");
    expect(message.attachment.byteSize).toBe(body.byteLength);
  });
});
