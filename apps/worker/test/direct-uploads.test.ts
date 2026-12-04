import { uploadCompletePath, uploadsPath, type Bootstrap, type HostInfo, type Upload } from "@ember/protocol";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { objectKey, previewKey } from "../src/files/blobs";
import { keptAs, type DirectUploadPlanner } from "../src/files/uploads";
import { storedPng } from "./png-files";
import { api, apiWith, freshDeploy, freshRoom, signIn, type FileMessage } from "./support";

const files = (env as unknown as Env).FILES!;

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
  const simplePlanner = (opts?: { onFinalize?: DirectUploadPlanner["finalize"]; withPreview?: boolean }): DirectUploadPlanner => ({
    plan: async ({ objectKey: objKey, previewKey: pKey }) => ({
      direct: {
        target: { url: `https://storage.test/${objKey}`, headers: { "x-upload-token": "t1" } },
        ...(opts?.withPreview && { preview: { url: `https://storage.test/${pKey}` } }),
      },
    }),
    ...(opts?.onFinalize && { finalize: opts.onFinalize }),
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
    const planner: DirectUploadPlanner = { plan: async () => null };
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
    const finalized = vi.fn(async ({ objectKey: objKey, contentType, filename }) => {
      const existing = await files.get(objKey);
      if (existing) await files.put(objKey, await existing.arrayBuffer(), keptAs(contentType, filename));
    });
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

    // Completing again is idempotent (200 with the same message).
    const retry = await apiWith({ DIRECT_UPLOADS: planner }, uploadCompletePath(room, upload.id), {
      method: "POST",
      headers: { Cookie: ada.cookie, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as FileMessage).id).toBe(message.id);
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
