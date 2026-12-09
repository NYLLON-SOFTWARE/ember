import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createValidPng,
  E2E_UPLOAD_PART_SIZE,
  setupWorkspace,
  type E2eFileMessage,
} from "../helpers/ember-fixtures.ts";
import {
  loadBindingsApi,
  type DirectUploadPlan,
  type DirectUploadPlanner,
  type HostInfo,
} from "../helpers/node-host-api.ts";
import { createServerTracker } from "../helpers/server.ts";

describe("Tier 3 Pairwise 7: Env.HOST + DirectUploadPlanner + CSP connect-src Filtering + /api/bootstrap", () => {
  const tracker = createServerTracker();

  afterEach(async () => {
    await tracker.cleanupAll();
  });

  it("T3-7.1: Env.HOST absence vs presence on /api/bootstrap, /complete 404 when unset, and CSP connect-src allowlist filtering", async () => {
    // 1. Default server without HOST or DIRECT_UPLOADS.
    const defaultServer = await tracker.startServer({ withStaticAssets: true });
    const defaultClient = defaultServer.createClient();

    const defaultBoot = await defaultClient.json<Record<string, unknown>>("/api/bootstrap", {
      expectedStatus: 200,
    });
    expect("host" in defaultBoot.data).toBe(false);

    const defaultPage = await defaultClient.get("/");
    expect(defaultPage.status).toBe(200);
    const defaultCsp = defaultPage.headers.get("content-security-policy") ?? "";
    expect(defaultCsp).toContain(`connect-src 'self' ws://127.0.0.1:${defaultServer.port};`);
    await defaultPage.body?.cancel();

    const ada = await setupWorkspace(defaultServer);
    const started = await ada.client.json<{ id: string; direct?: unknown }>(
      `/api/rooms/${encodeURIComponent(ada.room.id)}/uploads`,
      {
        method: "POST",
        json: {
          name: "plain.txt",
          type: "text/plain",
          size: 5,
          clientMessageId: "no-direct-1",
        },
        expectedStatus: 201,
      },
    );
    expect(started.data.direct).toBeUndefined();

    const completeWithoutPlanner = await ada.client.post(
      `/api/rooms/${encodeURIComponent(ada.room.id)}/uploads/${encodeURIComponent(started.data.id)}/complete`,
      { json: {} },
    );
    expect(completeWithoutPlanner.status).toBe(404);
    await completeWithoutPlanner.body?.cancel();

    // 2. Configured server WITH HOST and DIRECT_UPLOADS carrying valid + invalid connectOrigins.
    const hostInfo: HostInfo = {
      name: "Node Host",
      secretsLocation: "in .env",
      huddlesOnboarding: false,
      customDomainSteps: "generic",
      nativeEmail: false,
      dashboardUrl: "https://host.example.com",
    };

    const cspPlanner: DirectUploadPlanner = {
      connectOrigins: [
        "https://cdn.example.com",
        "https://*.storage.example.com",
        "http://bad.example.com",
        "https://evil.test; default-src *",
      ],
      plan: async () => null,
      finalize: async () => {},
    };

    const customServer = await tracker.startServer({
      withStaticAssets: true,
      hostInfo,
      directUploads: cspPlanner,
    });
    const customClient = customServer.createClient();

    const customBoot = await customClient.json<{ host?: HostInfo }>("/api/bootstrap", {
      expectedStatus: 200,
    });
    expect(customBoot.data.host).toEqual(hostInfo);

    const customPage = await customClient.get("/");
    expect(customPage.status).toBe(200);
    const customCsp = customPage.headers.get("content-security-policy") ?? "";
    expect(customCsp).toContain(
      `connect-src 'self' ws://127.0.0.1:${customServer.port} https://cdn.example.com https://*.storage.example.com;`,
    );
    expect(customCsp).not.toContain("bad.example.com");
    expect(customCsp).not.toContain("evil.test");
    await customPage.body?.cancel();
  });

  it("T3-7.2: direct single-PUT sniffing + invalid preview cleanup, direct multipart assembly, size-mismatch orphan deletion, and null fallback", async () => {
    const bindings = await loadBindingsApi();
    const files = bindings.createMemoryFileStore();

    let planMode: "single" | "multipart" | "null" = "single";
    const multipartBody = new TextEncoder().encode("part-one--16bytepart-two--16byte");
    const completeMultipartSpy = vi.fn(
      async ({
        objectKey,
      }: {
        key: string;
        objectKey: string;
        multipartUploadId: string;
        parts: Array<{ partNumber: number; etag: string }>;
      }) => {
        await files.put(objectKey, multipartBody);
      },
    );
    const finalizeSpy = vi.fn(
      async ({
        objectKey,
        contentType,
        filename,
      }: {
        key: string;
        objectKey: string;
        contentType: string;
        filename: string;
        byteSize: number;
      }) => {
        const existing = await files.get(objectKey);
        if (existing) {
          await files.put(objectKey, await existing.arrayBuffer(), {
            httpMetadata: { contentType },
            customMetadata: { filename },
          });
        }
      },
    );

    const planner: DirectUploadPlanner = {
      connectOrigins: ["https://storage.example.com"],
      async plan({ objectKey, previewKey }): Promise<DirectUploadPlan | null> {
        if (planMode === "null") {
          return null;
        }
        if (planMode === "multipart") {
          return {
            partSize: 16,
            parts: 2,
            multipartUploadId: "mp-1",
            direct: {
              parts: [
                { url: `https://storage.example.com/${objectKey}?part=1` },
                { url: `https://storage.example.com/${objectKey}?part=2` },
              ],
            },
          };
        }
        return {
          direct: {
            target: {
              url: `https://storage.example.com/${objectKey}`,
              headers: { "x-upload-token": "t-e2e" },
            },
            preview: {
              url: `https://storage.example.com/${previewKey}`,
            },
          },
        };
      },
      completeMultipart: completeMultipartSpy,
      finalize: finalizeSpy,
    };

    const server = await tracker.startServer({
      fileStore: files,
      directUploads: planner,
    });
    const ada = await setupWorkspace(server);
    const roomId = ada.room.id;

    // 1. Single-PUT PNG falsely declared text/html + invalid preview cleanup + idempotent retry.
    const png = createValidPng(32, 24);
    const singleStart = await ada.client.json<{
      id: string;
      direct?: { target?: { url: string }; preview?: { url: string } };
    }>(`/api/rooms/${encodeURIComponent(roomId)}/uploads`, {
      method: "POST",
      json: {
        name: "photo.png",
        type: "text/html",
        size: png.byteLength,
        clientMessageId: "direct-single-1",
      },
      expectedStatus: 201,
    });
    const singleKey = singleStart.data.id;
    expect(singleStart.data.direct?.target?.url).toBe(
      `https://storage.example.com/files/${singleKey}`,
    );

    // Premature /complete before bytes land returns 409.
    const premature = await ada.client.post(
      `/api/rooms/${encodeURIComponent(roomId)}/uploads/${encodeURIComponent(singleKey)}/complete`,
      { json: {} },
    );
    expect(premature.status).toBe(409);
    await premature.body?.cancel();

    // Write PNG to objectKey and invalid non-image bytes to previewKey.
    await files.put(`files/${singleKey}`, png);
    await files.put(`previews/${singleKey}`, new TextEncoder().encode("<script>x</script>"));

    const singleDone = await ada.client.json<E2eFileMessage>(
      `/api/rooms/${encodeURIComponent(roomId)}/uploads/${encodeURIComponent(singleKey)}/complete`,
      { method: "POST", json: {}, expectedStatus: 201 },
    );
    expect(singleDone.data.attachment.contentType).toBe("image/png");
    expect(singleDone.data.attachment.width).toBe(32);
    expect(singleDone.data.attachment.height).toBe(24);
    expect(singleDone.data.attachment.previewUrl).toBeUndefined();
    expect(await files.head(`previews/${singleKey}`)).toBeNull();
    expect(finalizeSpy).toHaveBeenCalledWith({
      key: singleKey,
      objectKey: `files/${singleKey}`,
      contentType: "image/png",
      filename: "photo.png",
      byteSize: png.byteLength,
    });

    const servedPng = await server.createClient().get(singleDone.data.attachment.url);
    expect(servedPng.status).toBe(200);
    expect(servedPng.headers.get("content-type")).toBe("image/png");
    await servedPng.body?.cancel();

    // Idempotent repeat /complete returns 200 with the same message ID.
    const singleRepeat = await ada.client.json<E2eFileMessage>(
      `/api/rooms/${encodeURIComponent(roomId)}/uploads/${encodeURIComponent(singleKey)}/complete`,
      { method: "POST", json: {}, expectedStatus: 200 },
    );
    expect(singleRepeat.data.id).toBe(singleDone.data.id);

    // 2. Direct multipart upload with completeMultipart assembly.
    planMode = "multipart";
    const mpStart = await ada.client.json<{
      id: string;
      parts: number;
      partSize: number;
      direct?: { parts?: Array<{ url: string }> };
    }>(`/api/rooms/${encodeURIComponent(roomId)}/uploads`, {
      method: "POST",
      json: {
        name: "assembled.txt",
        type: "text/plain",
        size: multipartBody.byteLength,
        clientMessageId: "direct-mp-1",
      },
      expectedStatus: 201,
    });
    expect(mpStart.data.parts).toBe(2);
    expect(mpStart.data.partSize).toBe(16);
    expect(mpStart.data.direct?.parts).toHaveLength(2);

    // Missing parts receipt -> 409.
    const missingParts = await ada.client.post(
      `/api/rooms/${encodeURIComponent(roomId)}/uploads/${encodeURIComponent(mpStart.data.id)}/complete`,
      { json: {} },
    );
    expect(missingParts.status).toBe(409);
    await missingParts.body?.cancel();

    const receipts = [
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ];
    const mpDone = await ada.client.json<E2eFileMessage>(
      `/api/rooms/${encodeURIComponent(roomId)}/uploads/${encodeURIComponent(mpStart.data.id)}/complete`,
      { method: "POST", json: { parts: receipts }, expectedStatus: 201 },
    );
    expect(completeMultipartSpy).toHaveBeenCalledTimes(1);
    expect(completeMultipartSpy).toHaveBeenCalledWith({
      key: mpStart.data.id,
      objectKey: `files/${mpStart.data.id}`,
      multipartUploadId: "mp-1",
      parts: receipts,
    });
    expect(mpDone.data.attachment.byteSize).toBe(multipartBody.byteLength);
    const servedMp = await server.createClient().get(mpDone.data.attachment.url);
    expect(servedMp.status).toBe(200);
    expect(Buffer.compare(new Uint8Array(await servedMp.arrayBuffer()), multipartBody)).toBe(0);

    // 3. Size mismatch (too small -> 400, too large -> 413) deletes orphaned object from FileStore.
    planMode = "single";
    for (const [declared, actual, expectedStatus] of [
      [100, 50, 400],
      [100, 200, 413],
    ] as const) {
      const mismatchStart = await ada.client.json<{ id: string }>(
        `/api/rooms/${encodeURIComponent(roomId)}/uploads`,
        {
          method: "POST",
          json: {
            name: `mismatch-${actual}.bin`,
            type: "application/octet-stream",
            size: declared,
            clientMessageId: `mismatch-${declared}-${actual}`,
          },
          expectedStatus: 201,
        },
      );
      await files.put(`files/${mismatchStart.data.id}`, new Uint8Array(actual));

      const mismatchRes = await ada.client.post(
        `/api/rooms/${encodeURIComponent(roomId)}/uploads/${encodeURIComponent(mismatchStart.data.id)}/complete`,
        { json: {} },
      );
      expect(mismatchRes.status).toBe(expectedStatus);
      await mismatchRes.body?.cancel();
      expect(await files.head(`files/${mismatchStart.data.id}`)).toBeNull();
    }

    // 4. Planner returning null falls back cleanly to standard server-proxied Upload.
    planMode = "null";
    const fallbackStart = await ada.client.json<{
      id: string;
      partSize: number;
      parts: number;
      direct?: unknown;
    }>(`/api/rooms/${encodeURIComponent(roomId)}/uploads`, {
      method: "POST",
      json: {
        name: "fallback.txt",
        type: "text/plain",
        size: 128,
        clientMessageId: "direct-fallback-1",
      },
      expectedStatus: 201,
    });
    expect(fallbackStart.data.direct).toBeUndefined();
    expect(fallbackStart.data.partSize).toBe(E2E_UPLOAD_PART_SIZE);
    expect(fallbackStart.data.parts).toBe(1);
  });
});
