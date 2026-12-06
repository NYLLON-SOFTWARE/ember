import { afterEach, describe, expect, it } from "vitest";
import {
  connectRoom,
  createRoom,
  createValidPng,
  E2E_MAX_PREVIEW_SIZE,
  E2E_UPLOAD_PART_SIZE,
  parseWebpDimensions,
  setupWorkspace,
  uploadFile,
  type E2eFileMessage,
} from "../helpers/ember-fixtures.ts";
import { pollUntil } from "../helpers/poll.ts";
import { createServerTracker } from "../helpers/server.ts";

interface ByteRangePart {
  readonly contentRange: string;
  readonly body: Uint8Array;
}

function parseMultipartByteranges(contentType: string, rawBytes: Uint8Array): ByteRangePart[] {
  const match = /boundary=([^\s;]+)/i.exec(contentType);
  if (!match?.[1]) {
    throw new Error(`Missing boundary in Content-Type: ${contentType}`);
  }
  const boundary = match[1].replace(/^"|"$/g, "");
  const buf = Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from("\r\n\r\n");

  const parts: ByteRangePart[] = [];
  let cursor = buf.indexOf(delimiter, 0);
  while (cursor !== -1) {
    const afterDelimiter = cursor + delimiter.length;
    if (buf[afterDelimiter] === 0x2d && buf[afterDelimiter + 1] === 0x2d) {
      break;
    }
    const headerStart =
      buf[afterDelimiter] === 0x0d && buf[afterDelimiter + 1] === 0x0a
        ? afterDelimiter + 2
        : afterDelimiter;
    const sepIdx = buf.indexOf(headerSep, headerStart);
    if (sepIdx === -1) {
      throw new Error("Malformed multipart/byteranges headers");
    }
    const headerText = buf.subarray(headerStart, sepIdx).toString("utf8");
    const bodyStart = sepIdx + headerSep.length;
    const nextDelimiter = buf.indexOf(delimiter, bodyStart);
    if (nextDelimiter === -1) {
      throw new Error("Malformed multipart/byteranges closing boundary");
    }
    const bodyEnd =
      nextDelimiter >= 2 && buf[nextDelimiter - 2] === 0x0d && buf[nextDelimiter - 1] === 0x0a
        ? nextDelimiter - 2
        : nextDelimiter;

    let contentRange = "";
    for (const line of headerText.split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === "content-range") {
        contentRange = line.slice(colon + 1).trim();
      }
    }

    parts.push({
      contentRange,
      body: new Uint8Array(buf.subarray(bodyStart, bodyEnd)),
    });
    cursor = nextDelimiter;
  }

  return parts;
}

describe("Tier 4 Scenario 2: File Uploads, Multipart Streaming, Byte-Range Serving & Purge Across Restart", () => {
  const tracker = createServerTracker();

  afterEach(async () => {
    await tracker.cleanupAll();
  });

  it("T4-2: small PNG + client preview, >10 MiB multipart, >5 MiB server auto-preview, 206/304/416 serving, cold restart & deletion purge", async () => {
    const server = await tracker.startServer({
      persistent: true,
      fileStore: "disk",
    });

    const ada = await setupWorkspace(server);
    const mediaRoom = await createRoom(ada.client, { name: "media", kind: "open" });
    const roomConn = await connectRoom(server, ada.client, mediaRoom.id);

    // 1. Upload 1 — Small PNG + explicit client preview (verifying live WS message.created broadcast).
    const png1 = createValidPng(160, 120);
    const thumb1 = createValidPng(80, 60);
    const m1 = await uploadFile(ada.client, mediaRoom.id, {
      name: "diagram.png",
      type: "application/octet-stream",
      bytes: png1,
      previewBytes: thumb1,
      previewType: "image/png",
      clientMessageId: "scenario2-f1",
    });
    expect(m1.attachment.contentType).toBe("image/png");
    expect(m1.attachment.width).toBe(160);
    expect(m1.attachment.height).toBe(120);
    expect(m1.attachment.previewUrl).toBeTruthy();

    const wsSawM1 = await roomConn.ws.nextJson<{ type: "message.created"; message: E2eFileMessage }>(
      (m) =>
        m["type"] === "message.created" &&
        (m["message"] as Record<string, unknown> | undefined)?.["id"] === m1.id,
    );
    expect(wsSawM1.message.attachment.name).toBe("diagram.png");

    // 2. Upload 2 — Multi-chunk server-proxied multipart (>10 MiB = 10_489_856 bytes).
    const bigSize = E2E_UPLOAD_PART_SIZE + 4096;
    const big = new Uint8Array(bigSize);
    for (let i = 0; i < bigSize; i += 1) {
      big[i] = ((i * 19 + 7) & 0xff) || 1;
    }

    const startBig = await ada.client.json<{ id: string; partSize: number; parts: number }>(
      `/api/rooms/${encodeURIComponent(mediaRoom.id)}/uploads`,
      {
        method: "POST",
        json: {
          name: "bundle.bin",
          type: "application/octet-stream",
          size: bigSize,
          clientMessageId: "scenario2-f2",
        },
        expectedStatus: 201,
      },
    );
    expect(startBig.data.parts).toBe(2);
    expect(startBig.data.partSize).toBe(E2E_UPLOAD_PART_SIZE);

    const p1 = await ada.client.putBytes(
      `/api/rooms/${encodeURIComponent(mediaRoom.id)}/uploads/${encodeURIComponent(startBig.data.id)}/parts/1`,
      big.subarray(0, E2E_UPLOAD_PART_SIZE),
    );
    expect(p1.status).toBe(204);
    await p1.body?.cancel();

    const p2 = await ada.client.putBytes(
      `/api/rooms/${encodeURIComponent(mediaRoom.id)}/uploads/${encodeURIComponent(startBig.data.id)}/parts/2`,
      big.subarray(E2E_UPLOAD_PART_SIZE),
    );
    expect(p2.status).toBe(201);
    const m2 = (await p2.json()) as E2eFileMessage;
    expect(m2.attachment.byteSize).toBe(bigSize);

    // 3. Upload 3 — Oversized PNG (>5 MiB) triggering server auto-preview via IMAGES binding.
    const largePng = createValidPng(1600, 1200);
    expect(largePng.byteLength).toBeGreaterThan(E2E_MAX_PREVIEW_SIZE);

    const m3 = await uploadFile(ada.client, mediaRoom.id, {
      name: "panorama.png",
      type: "image/png",
      bytes: largePng,
      clientMessageId: "scenario2-f3",
    });
    expect(m3.attachment.previewUrl).toBeTruthy();

    const anon = server.createClient();
    const autoPreviewRes = await anon.get(m3.attachment.previewUrl!);
    expect(autoPreviewRes.status).toBe(200);
    expect(autoPreviewRes.headers.get("content-type")).toBe("image/webp");
    const autoPreviewBytes = new Uint8Array(await autoPreviewRes.arrayBuffer());
    const webpDims = parseWebpDimensions(autoPreviewBytes);
    expect(webpDims).not.toBeNull();
    expect(webpDims!.width).toBe(1067);
    expect(webpDims!.height).toBe(800);

    // 4. HTTP serving, ranges, caching & header hygiene checks.
    const headM2 = await anon.head(m2.attachment.url);
    expect(headM2.status).toBe(200);
    expect(headM2.headers.get("content-length")).toBe(String(bigSize));
    const lastModified = headM2.headers.get("last-modified");
    expect(lastModified).toBeTruthy();
    expect(headM2.headers.get("content-security-policy")).toBeNull();
    expect(headM2.headers.get("x-version")).toBeNull();
    expect((await headM2.arrayBuffer()).byteLength).toBe(0);

    const fullM2 = await anon.get(m2.attachment.url);
    expect(fullM2.status).toBe(200);
    const fullM2Bytes = new Uint8Array(await fullM2.arrayBuffer());
    expect(Buffer.compare(fullM2Bytes, big)).toBe(0);

    const downloadM2 = await anon.get(m2.attachment.downloadUrl);
    expect(downloadM2.status).toBe(200);
    expect(downloadM2.headers.get("content-disposition") ?? "").toMatch(/^attachment/i);
    await downloadM2.body?.cancel();

    // Single Range crossing the 10 MiB part boundary.
    const boundaryRange = await anon.getRange(m2.attachment.url, "bytes=10485750-10485779");
    expect(boundaryRange.status).toBe(206);
    expect(boundaryRange.headers.get("content-range")).toBe(`bytes 10485750-10485779/${bigSize}`);
    expect(
      Buffer.compare(new Uint8Array(await boundaryRange.arrayBuffer()), big.subarray(10485750, 10485780)),
    ).toBe(0);

    // Multi-range multipart/byteranges.
    const multiRes = await anon.getRange(m2.attachment.url, "bytes=0-9, 10485760-10485769");
    expect(multiRes.status).toBe(206);
    const multiCt = multiRes.headers.get("content-type") ?? "";
    expect(multiCt.startsWith("multipart/byteranges; boundary=")).toBe(true);
    const multiParts = parseMultipartByteranges(multiCt, new Uint8Array(await multiRes.arrayBuffer()));
    expect(multiParts).toHaveLength(2);
    expect(Buffer.compare(multiParts[0]!.body, big.subarray(0, 10))).toBe(0);
    expect(Buffer.compare(multiParts[1]!.body, big.subarray(10485760, 10485770))).toBe(0);

    // Conditional Last-Modified / If-Modified-Since -> 304.
    const condRes = await anon.get(m2.attachment.url, {
      headers: { "If-Modified-Since": lastModified! },
    });
    expect(condRes.status).toBe(304);
    expect((await condRes.arrayBuffer()).byteLength).toBe(0);

    // Unsatisfiable range -> 416.
    const unsatRes = await anon.getRange(m2.attachment.url, "bytes=99999999-");
    expect(unsatRes.status).toBe(416);
    await unsatRes.body?.cancel();

    // Tampered HMAC signature -> 404.
    const m1KeySegment = m1.attachment.url.split("/")[2] ?? "invalid";
    const tampered = await anon.get(
      `/files/${encodeURIComponent(m1KeySegment)}/badsignature0000000000/diagram.png`,
    );
    expect(tampered.status).toBe(404);
    await tampered.body?.cancel();

    // 5. Cold restart against the SAME file: DBs & DiskFileStore directory.
    await server.restart();

    const m1After = await anon.get(m1.attachment.url);
    expect(m1After.status).toBe(200);
    expect(Buffer.compare(new Uint8Array(await m1After.arrayBuffer()), png1)).toBe(0);

    const m1PrevAfter = await anon.get(m1.attachment.previewUrl!);
    expect(m1PrevAfter.status).toBe(200);
    expect(Buffer.compare(new Uint8Array(await m1PrevAfter.arrayBuffer()), thumb1)).toBe(0);

    const m2RangeAfter = await anon.getRange(m2.attachment.url, "bytes=10485750-10485779");
    expect(m2RangeAfter.status).toBe(206);
    expect(
      Buffer.compare(
        new Uint8Array(await m2RangeAfter.arrayBuffer()),
        big.subarray(10485750, 10485780),
      ),
    ).toBe(0);

    const m3PrevAfter = await anon.get(m3.attachment.previewUrl!);
    expect(m3PrevAfter.status).toBe(200);
    expect(m3PrevAfter.headers.get("content-type")).toBe("image/webp");
    expect(Buffer.compare(new Uint8Array(await m3PrevAfter.arrayBuffer()), autoPreviewBytes)).toBe(0);

    // 6. Message deletion & room deletion purge DiskFileStore via patient files courier.
    const roomAfter = await connectRoom(server, ada.client, mediaRoom.id);
    roomAfter.ws.sendJson({ type: "message.delete", messageId: m1.id });
    await roomAfter.ws.nextJson(
      (m) => m["type"] === "message.deleted" && m["messageId"] === m1.id,
    );

    await pollUntil(
      async () => {
        const [fRes, pRes] = await Promise.all([
          anon.get(m1.attachment.url),
          anon.get(m1.attachment.previewUrl!),
        ]);
        await fRes.body?.cancel();
        await pRes.body?.cancel();
        return fRes.status === 404 && pRes.status === 404 ? true : false;
      },
      { intervalMs: 50, timeoutMs: 5_000, message: "Deleted file message blobs did not purge to 404" },
    );

    const delRoom = await ada.client.delete(`/api/rooms/${encodeURIComponent(mediaRoom.id)}`);
    expect(delRoom.status).toBe(204);
    await delRoom.body?.cancel();

    await pollUntil(
      async () => {
        const [r2, r3, p3] = await Promise.all([
          anon.get(m2.attachment.url),
          anon.get(m3.attachment.url),
          anon.get(m3.attachment.previewUrl!),
        ]);
        await r2.body?.cancel();
        await r3.body?.cancel();
        await p3.body?.cancel();
        if (r2.status !== 404 || r3.status !== 404 || p3.status !== 404) {
          return false;
        }
        const listing = await server.host.env.FILES!.list();
        return listing.objects.length === 0 ? true : false;
      },
      {
        intervalMs: 50,
        timeoutMs: 5_000,
        message: "Deleted room blobs did not fully purge from DiskFileStore",
      },
    );

    expect((await server.host.env.FILES!.list()).objects).toEqual([]);
  });
});
