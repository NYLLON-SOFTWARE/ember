import { afterEach, describe, expect, it } from "vitest";
import {
  createRoom,
  createValidPng,
  E2E_UPLOAD_PART_SIZE,
  parseWebpDimensions,
  setupWorkspace,
  signInGuest,
  uploadFile,
  type E2eFileMessage,
} from "../helpers/ember-fixtures.ts";
import { createServerTracker } from "../helpers/server.ts";

interface ByteRangePart {
  readonly contentRange: string;
  readonly contentType: string;
  readonly body: Uint8Array;
}

/**
 * Parses a binary `multipart/byteranges` response without UTF-8 decoding the payload chunks,
 * preserving exact byte fidelity for arbitrary 0x00..0xff data.
 */
function parseMultipartByteranges(contentType: string, rawBytes: Uint8Array): ByteRangePart[] {
  const match = /boundary=([^\s;]+)/i.exec(contentType);
  if (!match?.[1]) {
    throw new Error(`Missing multipart boundary in Content-Type: ${contentType}`);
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
      // Closing `--boundary--`.
      break;
    }
    // Skip CRLF immediately following `--boundary`.
    const headerStart =
      buf[afterDelimiter] === 0x0d && buf[afterDelimiter + 1] === 0x0a
        ? afterDelimiter + 2
        : afterDelimiter;
    const sepIdx = buf.indexOf(headerSep, headerStart);
    if (sepIdx === -1) {
      throw new Error("Malformed multipart/byteranges part: missing CRLFCRLF header terminator");
    }
    const headerText = buf.subarray(headerStart, sepIdx).toString("utf8");
    const bodyStart = sepIdx + headerSep.length;

    const nextDelimiter = buf.indexOf(delimiter, bodyStart);
    if (nextDelimiter === -1) {
      throw new Error("Malformed multipart/byteranges body: missing closing boundary");
    }
    // Trim the CRLF preceding the next `--boundary`.
    const bodyEnd =
      nextDelimiter >= 2 && buf[nextDelimiter - 2] === 0x0d && buf[nextDelimiter - 1] === 0x0a
        ? nextDelimiter - 2
        : nextDelimiter;

    let partType = "";
    let partRange = "";
    for (const line of headerText.split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon <= 0) {
        continue;
      }
      const key = line.slice(0, colon).trim().toLowerCase();
      const val = line.slice(colon + 1).trim();
      if (key === "content-type") {
        partType = val;
      } else if (key === "content-range") {
        partRange = val;
      }
    }

    parts.push({
      contentType: partType,
      contentRange: partRange,
      body: new Uint8Array(buf.subarray(bodyStart, bodyEnd)),
    });
    cursor = nextDelimiter;
  }

  return parts;
}

function deterministicBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    bytes[i] = (i * 31 + 17) & 0xff;
  }
  return bytes;
}

describe.each(["memory", "disk"] as const)(
  "Tier 3 Pairwise 2 (%s FileStore): Multipart (>10 MiB) + 206 Ranges + byteStream + onlyIf + Auto-Preview",
  (storeKind) => {
    const tracker = createServerTracker();

    afterEach(async () => {
      await tracker.cleanupAll();
    });

    it("T3-2.1: 2-part >10 MiB multipart streaming upload, single & multi-range 206, 416, and Last-Modified 304", async () => {
      const server = await tracker.startServer({
        fileStore: storeKind,
        persistent: false,
      });
      const ada = await setupWorkspace(server);
      const guest = await signInGuest(server, "Uploader Guest");
      const room = await createRoom(ada.client, { name: `mp-${storeKind}`, kind: "open" });

      const extraBytes = 2048;
      const totalSize = E2E_UPLOAD_PART_SIZE + extraBytes;
      const payload = deterministicBytes(totalSize);

      // Start multipart upload (> 10 MiB => 2 parts).
      const started = await guest.client.json<{ id: string; partSize: number; parts: number }>(
        `/api/rooms/${encodeURIComponent(room.id)}/uploads`,
        {
          method: "POST",
          json: {
            name: "archive.bin",
            type: "application/octet-stream",
            size: totalSize,
            clientMessageId: `mp-${storeKind}-1`,
          },
          expectedStatus: 201,
        },
      );
      expect(started.data.parts).toBe(2);
      expect(started.data.partSize).toBe(E2E_UPLOAD_PART_SIZE);

      const uploadKey = started.data.id;
      const part1Path = `/api/rooms/${encodeURIComponent(room.id)}/uploads/${encodeURIComponent(uploadKey)}/parts/1`;
      const part2Path = `/api/rooms/${encodeURIComponent(room.id)}/uploads/${encodeURIComponent(uploadKey)}/parts/2`;

      // Part 2 before Part 1 must be refused with 409.
      const outOfOrder = await guest.client.putBytes(
        part2Path,
        payload.subarray(E2E_UPLOAD_PART_SIZE),
      );
      expect(outOfOrder.status).toBe(409);
      await outOfOrder.body?.cancel();

      // Missing Content-Length on a streaming chunked part must be refused with 411.
      const noLengthStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4]));
          controller.close();
        },
      });
      const missingLength = await guest.client.put(part1Path, {
        body: noLengthStream,
        headers: { "Content-Length": undefined },
      });
      expect(missingLength.status).toBe(411);
      await missingLength.body?.cancel();

      // Upload Part 1 (exact 10 MiB) -> 204.
      const part1Res = await guest.client.putBytes(
        part1Path,
        payload.subarray(0, E2E_UPLOAD_PART_SIZE),
      );
      expect(part1Res.status).toBe(204);
      await part1Res.body?.cancel();

      // Upload Part 2 as a streaming ReadableStream with explicit Content-Length -> 201 Message.
      const part2Bytes = payload.subarray(E2E_UPLOAD_PART_SIZE);
      const part2Stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(part2Bytes.subarray(0, 1024));
          controller.enqueue(part2Bytes.subarray(1024));
          controller.close();
        },
      });
      const part2Res = await guest.client.put(part2Path, {
        body: part2Stream,
        headers: { "Content-Length": String(part2Bytes.byteLength) },
      });
      expect(part2Res.status).toBe(201);
      const posted = (await part2Res.json()) as E2eFileMessage;
      expect(posted.attachment.byteSize).toBe(totalSize);
      expect(posted.attachment.name).toBe("archive.bin");

      const anon = server.createClient();

      // HEAD: 200, exact Content-Length, Last-Modified present, NO ETag/X-Version/CSP.
      const headRes = await anon.head(posted.attachment.url);
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("content-length")).toBe(String(totalSize));
      const lastModified = headRes.headers.get("last-modified");
      expect(lastModified).toBeTruthy();
      expect(headRes.headers.get("etag")).toBeNull();
      expect(headRes.headers.get("x-version")).toBeNull();
      expect(headRes.headers.get("content-security-policy")).toBeNull();
      expect((await headRes.arrayBuffer()).byteLength).toBe(0);

      // Single Range at start of file (Part 1).
      const startRangeRes = await anon.getRange(posted.attachment.url, "bytes=0-63");
      expect(startRangeRes.status).toBe(206);
      expect(startRangeRes.headers.get("content-range")).toBe(`bytes 0-63/${totalSize}`);
      const startRangeBytes = new Uint8Array(await startRangeRes.arrayBuffer());
      expect(Buffer.compare(startRangeBytes, payload.subarray(0, 64))).toBe(0);

      // Single Range straddling the 10 MiB boundary between Part 1 and Part 2.
      const straddleStart = E2E_UPLOAD_PART_SIZE - 10;
      const straddleEnd = totalSize - 1;
      const straddleRes = await anon.getRange(
        posted.attachment.url,
        `bytes=${straddleStart}-${straddleEnd}`,
      );
      expect(straddleRes.status).toBe(206);
      expect(straddleRes.headers.get("content-range")).toBe(
        `bytes ${straddleStart}-${straddleEnd}/${totalSize}`,
      );
      const straddleBytes = new Uint8Array(await straddleRes.arrayBuffer());
      expect(straddleBytes.byteLength).toBe(extraBytes + 10);
      expect(Buffer.compare(straddleBytes, payload.subarray(straddleStart, totalSize))).toBe(0);

      // Multi-range 206 -> multipart/byteranges streamed through byteStream(length).
      const multiRangeRes = await anon.getRange(
        posted.attachment.url,
        `bytes=0-15, ${E2E_UPLOAD_PART_SIZE}-${E2E_UPLOAD_PART_SIZE + 15}`,
      );
      expect(multiRangeRes.status).toBe(206);
      const multiContentType = multiRangeRes.headers.get("content-type") ?? "";
      expect(multiContentType.startsWith("multipart/byteranges; boundary=")).toBe(true);
      const multiRaw = new Uint8Array(await multiRangeRes.arrayBuffer());
      const parsedParts = parseMultipartByteranges(multiContentType, multiRaw);
      expect(parsedParts).toHaveLength(2);
      expect(parsedParts[0]!.contentRange).toBe(`bytes 0-15/${totalSize}`);
      expect(Buffer.compare(parsedParts[0]!.body, payload.subarray(0, 16))).toBe(0);
      expect(parsedParts[1]!.contentRange).toBe(
        `bytes ${E2E_UPLOAD_PART_SIZE}-${E2E_UPLOAD_PART_SIZE + 15}/${totalSize}`,
      );
      expect(
        Buffer.compare(
          parsedParts[1]!.body,
          payload.subarray(E2E_UPLOAD_PART_SIZE, E2E_UPLOAD_PART_SIZE + 16),
        ),
      ).toBe(0);

      // Unsatisfiable Range -> 416.
      const unsatRes = await anon.getRange(posted.attachment.url, "bytes=20000000-20000010");
      expect(unsatRes.status).toBe(416);
      expect(unsatRes.headers.get("content-range")).toBe(`bytes */${totalSize}`);
      expect(await unsatRes.text()).toBe("Byte range unsatisfiable\n");

      // Conditional Last-Modified / If-Modified-Since -> 304 Not Modified.
      const notModRes = await anon.get(posted.attachment.url, {
        headers: { "If-Modified-Since": lastModified! },
      });
      expect(notModRes.status).toBe(304);
      expect((await notModRes.arrayBuffer()).byteLength).toBe(0);
    });

    it("T3-2.2: single-part onlyIf If-None-Match='*' dedup/idempotency and >5 MiB PNG auto-preview via TestImageTransformer", async () => {
      const server = await tracker.startServer({
        fileStore: storeKind,
        persistent: false,
      });
      const ada = await setupWorkspace(server);
      const room = await createRoom(ada.client, { name: `dedup-${storeKind}`, kind: "open" });

      // Concurrent single-part PUTs with different bytes of the same length prove onlyIf dedup.
      const bytesA = new Uint8Array(4096).fill(0xaa);
      const bytesB = new Uint8Array(4096).fill(0xbb);
      const started = await ada.client.json<{ id: string; parts: number }>(
        `/api/rooms/${encodeURIComponent(room.id)}/uploads`,
        {
          method: "POST",
          json: {
            name: "race.bin",
            type: "application/octet-stream",
            size: bytesA.byteLength,
            clientMessageId: `race-${storeKind}`,
          },
          expectedStatus: 201,
        },
      );
      expect(started.data.parts).toBe(1);

      const partPath = `/api/rooms/${encodeURIComponent(room.id)}/uploads/${encodeURIComponent(started.data.id)}/parts/1`;
      const [resA, resB] = await Promise.all([
        ada.client.putBytes(partPath, bytesA),
        ada.client.putBytes(partPath, bytesB),
      ]);

      expect([200, 201]).toContain(resA.status);
      expect([200, 201]).toContain(resB.status);
      expect(resA.status === 201 || resB.status === 201).toBe(true);

      const msgA = (await resA.json()) as E2eFileMessage;
      const msgB = (await resB.json()) as E2eFileMessage;
      expect(msgA.id).toBe(msgB.id);

      const servedRes = await server.createClient().get(msgA.attachment.url);
      expect(servedRes.status).toBe(200);
      const storedBytes = new Uint8Array(await servedRes.arrayBuffer());
      expect(storedBytes.byteLength).toBe(4096);
      const matchesA = Buffer.compare(storedBytes, bytesA) === 0;
      const matchesB = Buffer.compare(storedBytes, bytesB) === 0;
      expect(matchesA || matchesB).toBe(true);

      // Oversized valid PNG (> 5 MiB) uploaded WITHOUT client preview triggers server auto-preview.
      const bigPng = createValidPng(1600, 1200);
      expect(bigPng.byteLength).toBeGreaterThan(5 * 1024 * 1024);

      const previewedMsg = await uploadFile(ada.client, room.id, {
        name: "large-photo.png",
        type: "image/png",
        bytes: bigPng,
        clientMessageId: `autopreview-${storeKind}`,
      });
      expect(previewedMsg.attachment.contentType).toBe("image/png");
      expect(previewedMsg.attachment.width).toBe(1600);
      expect(previewedMsg.attachment.height).toBe(1200);
      expect(previewedMsg.attachment.previewUrl).toBeTruthy();

      const previewRes = await server.createClient().get(previewedMsg.attachment.previewUrl!);
      expect(previewRes.status).toBe(200);
      expect(previewRes.headers.get("content-type")).toBe("image/webp");
      const webpBytes = new Uint8Array(await previewRes.arrayBuffer());
      const dims = parseWebpDimensions(webpBytes);
      expect(dims).not.toBeNull();
      expect(dims!.width).toBe(1067);
      expect(dims!.height).toBe(800);
    });
  },
);
