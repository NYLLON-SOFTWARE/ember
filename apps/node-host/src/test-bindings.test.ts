import * as fs from "node:fs";
import * as path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createTestEmailSender, createTestImageTransformer } from "./test-bindings.ts";
import type { EmailMessage } from "./types.ts";

const FIXTURES_DIR = path.resolve(import.meta.dirname, "../../worker/test/fixtures/storage");

const PNG_SIG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ADAM7_PASSES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function pngChunk(type: string, data: Uint8Array, overrideCrc?: number): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i++) {
    chunk[4 + i] = type.charCodeAt(i);
  }
  chunk.set(data, 8);
  const checksum =
    overrideCrc !== undefined
      ? overrideCrc >>> 0
      : crc32(chunk.subarray(4, 8 + data.byteLength)) >>> 0;
  view.setUint32(8 + data.byteLength, checksum, false);
  return chunk;
}

function makeIhdrData(
  width: number,
  height: number,
  bitDepth = 8,
  colorType = 2,
  compression = 0,
  filter = 0,
  interlace = 0,
): Uint8Array {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width, false);
  view.setUint32(4, height, false);
  data[8] = bitDepth;
  data[9] = colorType;
  data[10] = compression;
  data[11] = filter;
  data[12] = interlace;
  return data;
}

function samplesForColorType(colorType: number): number {
  switch (colorType) {
    case 0:
    case 3:
      return 1;
    case 2:
      return 3;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      throw new Error(`Unexpected colorType ${colorType}`);
  }
}

function expectedRawPngLength(
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  interlace: number,
): number {
  const bpp = samplesForColorType(colorType) * bitDepth;
  if (interlace === 0) {
    return height * (1 + Math.floor((width * bpp + 7) / 8));
  }
  let total = 0;
  for (const [x0, y0, dx, dy] of ADAM7_PASSES) {
    const pw = width > x0 ? Math.floor((width - 1 - x0) / dx) + 1 : 0;
    const ph = height > y0 ? Math.floor((height - 1 - y0) / dy) + 1 : 0;
    if (pw > 0 && ph > 0) {
      total += ph * (1 + Math.floor((pw * bpp + 7) / 8));
    }
  }
  return total;
}

function createValidPng(
  width: number,
  height: number,
  options?: {
    bitDepth?: number;
    colorType?: number;
    interlace?: number;
    idatSplit?: number;
    filterByte?: number;
  },
): Uint8Array {
  const bitDepth = options?.bitDepth ?? 8;
  const colorType = options?.colorType ?? 2;
  const interlace = options?.interlace ?? 0;
  const rawLen = expectedRawPngLength(width, height, bitDepth, colorType, interlace);
  const raw = new Uint8Array(rawLen);
  if (options?.filterByte !== undefined && raw.byteLength > 0) {
    raw[0] = options.filterByte;
  }
  const compressed = new Uint8Array(deflateSync(raw));
  const chunks: Uint8Array[] = [
    PNG_SIG,
    pngChunk("IHDR", makeIhdrData(width, height, bitDepth, colorType, 0, 0, interlace)),
  ];
  if (colorType === 3) {
    chunks.push(pngChunk("PLTE", Uint8Array.from([0, 0, 0, 255, 255, 255])));
  }
  const split = options?.idatSplit ?? 1;
  if (split <= 1) {
    chunks.push(pngChunk("IDAT", compressed));
  } else {
    const step = Math.max(1, Math.ceil(compressed.byteLength / split));
    for (let i = 0; i < compressed.byteLength; i += step) {
      chunks.push(pngChunk("IDAT", compressed.subarray(i, Math.min(i + step, compressed.byteLength))));
    }
  }
  chunks.push(pngChunk("IEND", new Uint8Array(0)));
  return concatBytes(chunks);
}

// Stored-block uncompressed zlib PNG matching Ember's png-files.ts storedPng() builder.
function createStoredBlockPng(width: number, height: number): Uint8Array {
  const rawLen = height * (1 + width * 3);
  const maxBlock = 65535;
  const blockCount = Math.ceil(rawLen / maxBlock);
  const zlibOut = new Uint8Array(2 + blockCount * 5 + rawLen + 4);
  zlibOut[0] = 0x78;
  zlibOut[1] = 0x01;
  let pos = 2;
  let remaining = rawLen;
  let s1 = 1;
  let s2 = 0;
  const modAdler = 65521;

  while (remaining > 0) {
    const blockLen = Math.min(remaining, maxBlock);
    remaining -= blockLen;
    zlibOut[pos++] = remaining === 0 ? 0x01 : 0x00;
    zlibOut[pos++] = blockLen & 0xff;
    zlibOut[pos++] = (blockLen >>> 8) & 0xff;
    const nlen = ~blockLen & 0xffff;
    zlibOut[pos++] = nlen & 0xff;
    zlibOut[pos++] = (nlen >>> 8) & 0xff;
    // All-zero bytes keep s1 = 1 and advance s2 by blockLen * s1.
    s2 = (s2 + blockLen * s1) % modAdler;
    pos += blockLen;
  }

  const adler = ((s2 << 16) | s1) >>> 0;
  const view = new DataView(zlibOut.buffer);
  view.setUint32(pos, adler, false);

  return concatBytes([
    PNG_SIG,
    pngChunk("IHDR", makeIhdrData(width, height, 8, 2, 0, 0, 0)),
    pngChunk("IDAT", zlibOut),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

// Exact corrupt PNG shape from apps/worker/test/uploads.test.ts:118-126 & 616-620.
function createCorruptHeaderOnlyPng(width: number, height: number, totalSize: number): Uint8Array {
  const out = new Uint8Array(totalSize);
  for (let i = 0; i < totalSize; i++) {
    out[i] = i % 251;
  }
  out.set(PNG_SIG, 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, 13, false);
  out.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  out.set([8, 6, 0, 0, 0], 24);
  out.set([0, 0, 0, 0], 29); // Zeroed CRC
  return out;
}

function createMinimalValidGif(width: number, height: number): Uint8Array {
  return Uint8Array.from([
    0x47,
    0x49,
    0x46,
    0x38,
    0x39,
    0x61,
    width & 0xff,
    (width >>> 8) & 0xff,
    height & 0xff,
    (height >>> 8) & 0xff,
    0x00,
    0x00,
    0x00,
    0x2c,
    0x00,
    0x00,
    0x00,
    0x00,
    width & 0xff,
    (width >>> 8) & 0xff,
    height & 0xff,
    (height >>> 8) & 0xff,
    0x00,
    0x02,
    0x02,
    0x44,
    0x01,
    0x00,
    0x3b,
  ]);
}

/** An APP1 segment's EXIF: a TIFF structure whose first directory holds `orientation` as one SHORT. */
function exifWithOrientation(orientation: number, byteOrder: "II" | "MM"): Uint8Array {
  const little = byteOrder === "II";
  const tiff = new Uint8Array(26);
  const view = new DataView(tiff.buffer);
  tiff.set([byteOrder.charCodeAt(0), byteOrder.charCodeAt(1)], 0);
  view.setUint16(2, 42, little);
  view.setUint32(4, 8, little); // First directory right after the header
  view.setUint16(8, 1, little); // One entry
  view.setUint16(10, 0x0112, little); // Orientation
  view.setUint16(12, 3, little); // SHORT
  view.setUint32(14, 1, little);
  view.setUint16(18, orientation, little);
  view.setUint32(22, 0, little); // No next directory
  return concatBytes([Uint8Array.from([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]), tiff]); // "Exif\0\0"
}

/** A baseline JPEG's markers around a stand-in scan, with `exif` in an APP1 segment before its frame. */
function createJpeg(width: number, height: number, exif?: Uint8Array): Uint8Array {
  const segment = (marker: number, data: Uint8Array): Uint8Array =>
    concatBytes([Uint8Array.from([0xff, marker, (data.length + 2) >>> 8, (data.length + 2) & 0xff]), data]);
  return concatBytes([
    Uint8Array.from([0xff, 0xd8]),
    ...(exif ? [segment(0xe1, exif)] : []),
    segment(
      0xc0,
      Uint8Array.from([8, height >>> 8, height & 0xff, width >>> 8, width & 0xff, 1, 1, 0x11, 0]),
    ),
    segment(0xda, Uint8Array.from([1, 1, 0, 0, 63, 0])),
    Uint8Array.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd9]),
  ]);
}

function bytesToStream(bytes: Uint8Array, chunkSize = bytes.byteLength || 1): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const next = Math.min(offset + chunkSize, bytes.byteLength);
      controller.enqueue(bytes.subarray(offset, next));
      offset = next;
    },
  });
}

async function readOutputBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function decodeWebpVp8lDimensions(bytes: Uint8Array): { width: number; height: number } {
  const ascii = (offset: number, len: number): string =>
    String.fromCharCode(...bytes.subarray(offset, offset + len));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(bytes.byteLength).toBe(30);
  expect(ascii(0, 4)).toBe("RIFF");
  expect(view.getUint32(4, true)).toBe(22);
  expect(ascii(8, 4)).toBe("WEBP");
  expect(ascii(12, 4)).toBe("VP8L");
  expect(view.getUint32(16, true)).toBe(10);
  expect(bytes[20]).toBe(0x2f);
  const bits = view.getUint32(21, true);
  expect((bits >>> 28) & 1).toBe(0); // alpha_is_used = 0
  expect((bits >>> 29) & 7).toBe(0); // version = 0
  expect(Array.from(bytes.subarray(25, 30))).toEqual([0x88, 0x88, 0xfe, 0x07, 0x00]);
  return {
    width: (bits & 0x3fff) + 1,
    height: ((bits >>> 14) & 0x3fff) + 1,
  };
}

describe("createTestImageTransformer", () => {
  describe("Group A: valid PNG scaling, chaining & formats", () => {
    it("scales 1600x1200 -> 1067x800 for both deflate and stored-block uncompressed PNGs", async () => {
      const images = createTestImageTransformer();

      for (const png of [createValidPng(1600, 1200), createStoredBlockPng(1600, 1200)]) {
        const out = await images
          .input(bytesToStream(png))
          .transform({ width: 1200, height: 800, fit: "scale-down" })
          .output({ format: "image/webp", anim: false });
        expect(out.contentType()).toBe("image/webp");
        const webp = await readOutputBytes(out.image());
        expect(decodeWebpVp8lDimensions(webp)).toEqual({ width: 1067, height: 800 });
      }
    });

    it("scales 2400x1600 -> 1200x800 across multi-chunk streams, multi-IDAT PNGs, and detached input()", async () => {
      const { input } = createTestImageTransformer();
      const png = createValidPng(2400, 1600, { idatSplit: 5 });

      const out = await input(bytesToStream(png, 64 * 1024))
        .transform({ width: 1200, height: 800, fit: "scale-down" })
        .output({ format: "image/webp" });

      expect(decodeWebpVp8lDimensions(await readOutputBytes(out.image()))).toEqual({
        width: 1200,
        height: 800,
      });
    });

    it("does not upscale small images and handles no-transform, single-axis, and extreme aspect ratios", async () => {
      const images = createTestImageTransformer();

      const small = await images
        .input(bytesToStream(createValidPng(400, 300)))
        .transform({ width: 1200, height: 800, fit: "scale-down" })
        .output({ format: "image/webp" });
      expect(decodeWebpVp8lDimensions(await readOutputBytes(small.image()))).toEqual({
        width: 400,
        height: 300,
      });

      const noTransform = await images
        .input(bytesToStream(createValidPng(640, 480)))
        .output({ format: "image/webp" });
      expect(decodeWebpVp8lDimensions(await readOutputBytes(noTransform.image()))).toEqual({
        width: 640,
        height: 480,
      });

      const widthOnly = await images
        .input(bytesToStream(createValidPng(1600, 1200)))
        .transform({ width: 800 })
        .output({ format: "image/webp" });
      expect(decodeWebpVp8lDimensions(await readOutputBytes(widthOnly.image()))).toEqual({
        width: 800,
        height: 600,
      });

      const heightOnly = await images
        .input(bytesToStream(createValidPng(1600, 1200)))
        .transform({ height: 600 })
        .output({ format: "image/webp" });
      expect(decodeWebpVp8lDimensions(await readOutputBytes(heightOnly.image()))).toEqual({
        width: 800,
        height: 600,
      });

      const extreme = await images
        .input(bytesToStream(createValidPng(4000, 2)))
        .transform({ width: 100, height: 100 })
        .output({ format: "image/webp" });
      expect(decodeWebpVp8lDimensions(await readOutputBytes(extreme.image()))).toEqual({
        width: 100,
        height: 1,
      });
    });

    it("supports chained transforms without mutating prior pipelines or options objects", async () => {
      const images = createTestImageTransformer();
      const opts: { width?: number; height?: number; fit?: "scale-down" } = { width: 1200 };

      const chained = images
        .input(bytesToStream(createValidPng(1600, 1200)))
        .transform(opts)
        .transform({ height: 800 });
      opts.width = 50; // Mutating caller object after transform() must have zero effect

      const out = await chained.output({ format: "image/webp" });
      expect(decodeWebpVp8lDimensions(await readOutputBytes(out.image()))).toEqual({
        width: 1067,
        height: 800,
      });

      // Branching from base does not mutate base
      const base = images.input(bytesToStream(createValidPng(640, 480)));
      base.transform({ width: 100 });
      const baseOut = await base.output({ format: "image/webp" });
      expect(decodeWebpVp8lDimensions(await readOutputBytes(baseOut.image()))).toEqual({
        width: 640,
        height: 480,
      });
    });

    it("validates all PNG color types, bit depths, Adam7 interlacing, and trailing bytes after IEND", async () => {
      const images = createTestImageTransformer();
      const variants = [
        { bitDepth: 1, colorType: 0 },
        { bitDepth: 8, colorType: 0 },
        { bitDepth: 8, colorType: 2 },
        { bitDepth: 16, colorType: 2 },
        { bitDepth: 8, colorType: 3 },
        { bitDepth: 8, colorType: 4 },
        { bitDepth: 8, colorType: 6 },
        { bitDepth: 8, colorType: 6, interlace: 1 },
      ];

      for (const variant of variants) {
        const png = createValidPng(37, 29, variant);
        const out = await images
          .input(bytesToStream(png))
          .transform({ width: 20, height: 20 })
          .output({ format: "image/webp" });
        expect(decodeWebpVp8lDimensions(await readOutputBytes(out.image()))).toEqual({
          width: 20,
          height: 16,
        });
      }

      // Trailing bytes after IEND (uploads.test.ts:380 pattern) must succeed
      const validWithTrailing = concatBytes([
        createValidPng(640, 800),
        Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 1, 2, 3, 4, 5]),
      ]);
      const trailingOut = await images
        .input(bytesToStream(validWithTrailing))
        .transform({ width: 400, height: 400 })
        .output({ format: "image/webp" });
      expect(decodeWebpVp8lDimensions(await readOutputBytes(trailingOut.image()))).toEqual({
        width: 320,
        height: 400,
      });
    });
  });

  describe("Group B: exact 30-byte WebP VP8L output, fresh streams, round-trip & bounds", () => {
    it("returns fresh isolated streams from image(), round-trips WebP, and enforces 16384 VP8L limit", async () => {
      const images = createTestImageTransformer();

      const out = await images
        .input(bytesToStream(createValidPng(800, 600)))
        .output({ format: "image/webp" });

      const first = await readOutputBytes(out.image());
      expect(decodeWebpVp8lDimensions(first)).toEqual({ width: 800, height: 600 });
      first.fill(0);

      const second = await readOutputBytes(out.image());
      expect(decodeWebpVp8lDimensions(second)).toEqual({ width: 800, height: 600 });

      // Round-trip WebP back through transformer
      const roundTripped = await images
        .input(out.image())
        .transform({ width: 400, height: 400, fit: "scale-down" })
        .output({ format: "image/webp" });
      expect(decodeWebpVp8lDimensions(await readOutputBytes(roundTripped.image()))).toEqual({
        width: 400,
        height: 300,
      });

      // Output dimension > 16384 rejects with RangeError; scaling it down succeeds
      const oversizePng = createValidPng(16_385, 1);
      await expect(
        images.input(bytesToStream(oversizePng)).output({ format: "image/webp" }),
      ).rejects.toThrow(RangeError);

      const scaledOversize = await images
        .input(bytesToStream(oversizePng))
        .transform({ width: 1200 })
        .output({ format: "image/webp" });
      expect(decodeWebpVp8lDimensions(await readOutputBytes(scaledOversize.image()))).toEqual({
        width: 1200,
        height: 1,
      });
    });
  });

  describe("Group C: corrupt & invalid image rejection", () => {
    it("rejects the exact uploads.test.ts:616 corrupt header-only PNG", async () => {
      const images = createTestImageTransformer();
      const corrupt = createCorruptHeaderOnlyPng(1600, 1200, 64 * 1024);

      await expect(
        images
          .input(bytesToStream(corrupt))
          .transform({ width: 1200, height: 800, fit: "scale-down" })
          .output({ format: "image/webp", anim: false }),
      ).rejects.toThrow(Error);
    });

    it("rejects every PNG structural, CRC, zlib, length, filter, IHDR, and PLTE corruption", async () => {
      const images = createTestImageTransformer();
      const valid = createValidPng(16, 16);

      // Bad IHDR CRC (1 bit flipped)
      const badIhdrCrc = valid.slice();
      badIhdrCrc[32] = (badIhdrCrc[32]! ^ 1) & 0xff;

      // Bad IDAT CRC (1 bit flipped in IDAT payload)
      const badIdatCrc = valid.slice();
      badIdatCrc[42] = (badIdatCrc[42]! ^ 1) & 0xff;

      // Bad IEND CRC
      const badIendCrc = valid.slice();
      badIendCrc[badIendCrc.length - 1] = (badIendCrc[badIendCrc.length - 1]! ^ 1) & 0xff;

      // Non-zero IEND length
      const nonEmptyIend = concatBytes([
        PNG_SIG,
        pngChunk("IHDR", makeIhdrData(4, 4)),
        pngChunk("IDAT", new Uint8Array(deflateSync(new Uint8Array(4 * (1 + 4 * 3))))),
        pngChunk("IEND", Uint8Array.from([0])),
      ]);

      // Missing IDAT
      const missingIdat = concatBytes([
        PNG_SIG,
        pngChunk("IHDR", makeIhdrData(4, 4)),
        pngChunk("IEND", new Uint8Array(0)),
      ]);

      // Missing IEND
      const missingIend = concatBytes([
        PNG_SIG,
        pngChunk("IHDR", makeIhdrData(4, 4)),
        pngChunk("IDAT", new Uint8Array(deflateSync(new Uint8Array(4 * (1 + 4 * 3))))),
      ]);

      // Non-consecutive IDAT chunks
      const idatBytes = new Uint8Array(deflateSync(new Uint8Array(4 * (1 + 4 * 3))));
      const splitNonConsecutive = concatBytes([
        PNG_SIG,
        pngChunk("IHDR", makeIhdrData(4, 4)),
        pngChunk("IDAT", idatBytes.subarray(0, 4)),
        pngChunk("tEXt", new TextEncoder().encode("k\0v")),
        pngChunk("IDAT", idatBytes.subarray(4)),
        pngChunk("IEND", new Uint8Array(0)),
      ]);

      // Corrupt zlib inside valid-CRC IDAT
      const corruptZlib = concatBytes([
        PNG_SIG,
        pngChunk("IHDR", makeIhdrData(4, 4)),
        pngChunk("IDAT", Uint8Array.from([0x78, 0x9c, 0xff, 0xff, 0x00, 0x00])),
        pngChunk("IEND", new Uint8Array(0)),
      ]);

      // Wrong decompressed length inside valid-CRC IDAT (too short & too long)
      const tooShortInflated = concatBytes([
        PNG_SIG,
        pngChunk("IHDR", makeIhdrData(4, 4)),
        pngChunk("IDAT", new Uint8Array(deflateSync(new Uint8Array(10)))),
        pngChunk("IEND", new Uint8Array(0)),
      ]);
      const tooLongInflated = concatBytes([
        PNG_SIG,
        pngChunk("IHDR", makeIhdrData(4, 4)),
        pngChunk("IDAT", new Uint8Array(deflateSync(new Uint8Array(4 * (1 + 4 * 3) + 5)))),
        pngChunk("IEND", new Uint8Array(0)),
      ]);

      // Invalid scanline filter byte (>= 5)
      const invalidFilter = createValidPng(4, 4, { filterByte: 5 });

      // Invalid IHDR fields
      const zeroWidth = concatBytes([
        PNG_SIG,
        pngChunk("IHDR", makeIhdrData(0, 4)),
        pngChunk("IDAT", idatBytes),
        pngChunk("IEND", new Uint8Array(0)),
      ]);
      const badColorDepth = concatBytes([
        PNG_SIG,
        pngChunk("IHDR", makeIhdrData(4, 4, 4, 2)),
        pngChunk("IDAT", idatBytes),
        pngChunk("IEND", new Uint8Array(0)),
      ]);
      const badCompression = concatBytes([
        PNG_SIG,
        pngChunk("IHDR", makeIhdrData(4, 4, 8, 2, 1, 0, 0)),
        pngChunk("IDAT", idatBytes),
        pngChunk("IEND", new Uint8Array(0)),
      ]);
      const badFilterMethod = concatBytes([
        PNG_SIG,
        pngChunk("IHDR", makeIhdrData(4, 4, 8, 2, 0, 1, 0)),
        pngChunk("IDAT", idatBytes),
        pngChunk("IEND", new Uint8Array(0)),
      ]);
      const badInterlace = concatBytes([
        PNG_SIG,
        pngChunk("IHDR", makeIhdrData(4, 4, 8, 2, 0, 0, 2)),
        pngChunk("IDAT", idatBytes),
        pngChunk("IEND", new Uint8Array(0)),
      ]);

      // Indexed PNG missing PLTE
      const indexedNoPlte = concatBytes([
        PNG_SIG,
        pngChunk("IHDR", makeIhdrData(4, 4, 8, 3)),
        pngChunk("IDAT", new Uint8Array(deflateSync(new Uint8Array(4 * (1 + 4))))),
        pngChunk("IEND", new Uint8Array(0)),
      ]);

      const corruptCases: ReadonlyArray<readonly [string, Uint8Array]> = [
        ["signature only", PNG_SIG],
        ["truncated mid-IHDR", valid.subarray(0, 20)],
        ["truncated mid-IDAT", valid.subarray(0, valid.length - 15)],
        ["bad IHDR CRC", badIhdrCrc],
        ["bad IDAT CRC", badIdatCrc],
        ["bad IEND CRC", badIendCrc],
        ["non-empty IEND", nonEmptyIend],
        ["missing IDAT", missingIdat],
        ["missing IEND", missingIend],
        ["non-consecutive IDAT", splitNonConsecutive],
        ["corrupt zlib", corruptZlib],
        ["too-short inflated", tooShortInflated],
        ["too-long inflated", tooLongInflated],
        ["invalid filter byte", invalidFilter],
        ["zero width", zeroWidth],
        ["bad color/depth pair", badColorDepth],
        ["bad compression", badCompression],
        ["bad filter method", badFilterMethod],
        ["bad interlace", badInterlace],
        ["indexed missing PLTE", indexedNoPlte],
      ];

      for (const [label, payload] of corruptCases) {
        await expect(
          images.input(bytesToStream(payload)).output({ format: "image/webp" }),
          label,
        ).rejects.toThrow();
      }
    });

    it("rejects non-images, empty streams, stream errors, invalid transform options, and unsupported formats", async () => {
      const images = createTestImageTransformer();
      const heifHeader = new Uint8Array([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
        0x00, 0x00, 0x00, 0x00, 0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63,
      ]);

      for (const bad of [
        new TextEncoder().encode("hello world"),
        new Uint8Array(0),
        Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]),
        heifHeader,
      ]) {
        await expect(
          images.input(bytesToStream(bad)).output({ format: "image/webp" }),
        ).rejects.toThrow();
      }

      const errorStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("stream-failed"));
        },
      });
      await expect(
        images.input(errorStream).output({ format: "image/webp" }),
      ).rejects.toThrow("stream-failed");

      const validPng = createValidPng(64, 64);
      for (const badOpts of [
        { width: 0 },
        { width: -10 },
        { height: Number.NaN },
        { height: Number.POSITIVE_INFINITY },
      ]) {
        await expect(
          images.input(bytesToStream(validPng)).transform(badOpts).output({ format: "image/webp" }),
        ).rejects.toThrow(RangeError);
      }

      await expect(
        images
          .input(bytesToStream(validPng))
          .output({ format: "image/png" as unknown as "image/webp" }),
      ).rejects.toThrow(RangeError);
    });
  });

  describe("Group D: JPEG, WebP, GIF & all 11 committed worker storage fixtures", () => {
    it("transforms all 11 real PNG, JPEG, and WebP fixtures cleanly with exact dimensions", async () => {
      const images = createTestImageTransformer();

      const fixtureExpectations: ReadonlyArray<
        readonly [string, { width: number; height: number }, { width: number; height: number }]
      > = [
        ["black_hole-logo-large.png", { width: 256, height: 256 }, { width: 256, height: 144 }],
        ["black_hole-logo-small.png", { width: 100, height: 100 }, { width: 100, height: 56 }],
        ["earth-thumb.png", { width: 400, height: 400 }, { width: 320, height: 400 }],
        ["alpha-centuri-preview_image.jpg", { width: 160, height: 160 }, { width: 160, height: 90 }],
        ["black_hole-thumb.jpg", { width: 600, height: 600 }, { width: 600, height: 338 }],
        ["moon-thumb.jpg", { width: 320, height: 320 }, { width: 320, height: 320 }],
        ["alpha-centuri-poster-from-key.webp", { width: 160, height: 160 }, { width: 160, height: 90 }],
        ["alpha-centuri-poster.webp", { width: 160, height: 160 }, { width: 160, height: 90 }],
        ["alpha-centuri-preview-webp.webp", { width: 160, height: 160 }, { width: 160, height: 90 }],
        ["earth-avatar.webp", { width: 256, height: 256 }, { width: 205, height: 256 }],
        ["moon-avatar.webp", { width: 256, height: 256 }, { width: 256, height: 256 }],
      ];

      for (const [filename, box, expected] of fixtureExpectations) {
        const bytes = new Uint8Array(fs.readFileSync(path.join(FIXTURES_DIR, filename)));
        const out = await images
          .input(bytesToStream(bytes))
          .transform({ width: box.width, height: box.height, fit: "scale-down" })
          .output({ format: "image/webp" });
        expect(decodeWebpVp8lDimensions(await readOutputBytes(out.image())), filename).toEqual(
          expected,
        );
      }
    });

    it("validates GIF and rejects corrupt JPEG, WebP, and GIF inputs", async () => {
      const images = createTestImageTransformer();

      // Valid minimal GIF89a (100x50 -> 50x25)
      const validGif = createMinimalValidGif(100, 50);
      const gifOut = await images
        .input(bytesToStream(validGif))
        .transform({ width: 50, height: 50, fit: "scale-down" })
        .output({ format: "image/webp" });
      expect(decodeWebpVp8lDimensions(await readOutputBytes(gifOut.image()))).toEqual({
        width: 50,
        height: 25,
      });

      // Corrupt GIF: missing 0x3b trailer & missing 0x2c descriptor
      await expect(
        images
          .input(bytesToStream(validGif.subarray(0, validGif.length - 1)))
          .output({ format: "image/webp" }),
      ).rejects.toThrow();
      await expect(
        images
          .input(
            bytesToStream(
              Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 10, 0, 10, 0, 0, 0, 0, 0x3b]),
            ),
          )
          .output({ format: "image/webp" }),
      ).rejects.toThrow();

      // Corrupt JPEG: truncated, missing EOI, and SOI+SOF0+EOI (missing SOS)
      const realJpg = new Uint8Array(fs.readFileSync(path.join(FIXTURES_DIR, "moon-thumb.jpg")));
      await expect(
        images.input(bytesToStream(realJpg.subarray(0, 100))).output({ format: "image/webp" }),
      ).rejects.toThrow();
      await expect(
        images
          .input(bytesToStream(realJpg.subarray(0, realJpg.length - 2)))
          .output({ format: "image/webp" }),
      ).rejects.toThrow();
      const jpgNoSos = Uint8Array.from([
        0xff, 0xd8, // SOI
        0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00, // SOF0
        0xff, 0xd9, // EOI without SOS
      ]);
      await expect(
        images.input(bytesToStream(jpgNoSos)).output({ format: "image/webp" }),
      ).rejects.toThrow();

      // Corrupt WebP: truncated, bad VP8L signature byte, and VP8X with no image chunk
      const realWebp = new Uint8Array(
        fs.readFileSync(path.join(FIXTURES_DIR, "moon-avatar.webp")),
      );
      await expect(
        images.input(bytesToStream(realWebp.subarray(0, 24))).output({ format: "image/webp" }),
      ).rejects.toThrow();

      const validVp8l = await readOutputBytes(gifOut.image());
      const badVp8lSig = validVp8l.slice();
      badVp8lSig[20] = 0x00;
      await expect(
        images.input(bytesToStream(badVp8lSig)).output({ format: "image/webp" }),
      ).rejects.toThrow();

      const vp8xNoImage = Uint8Array.from([
        0x52, 0x49, 0x46, 0x46, // RIFF
        22, 0, 0, 0, // riffSize = 22
        0x57, 0x45, 0x42, 0x50, // WEBP
        0x56, 0x50, 0x38, 0x58, // VP8X
        10, 0, 0, 0, // chunkSize = 10
        0, 0, 0, 0, // flags + reserved
        9, 0, 0, // width - 1 = 9
        9, 0, 0, // height - 1 = 9
      ]);
      await expect(
        images.input(bytesToStream(vp8xNoImage)).output({ format: "image/webp" }),
      ).rejects.toThrow();
    });

    it("turns a JPEG as its EXIF orientation says before scaling it, as Cloudflare Images does", async () => {
      const images = createTestImageTransformer();
      const previewOf = async (jpeg: Uint8Array) => {
        const out = await images
          .input(bytesToStream(jpeg))
          .transform({ width: 1200, height: 800, fit: "scale-down" })
          .output({ format: "image/webp" });
        return decodeWebpVp8lDimensions(await readOutputBytes(out.image()));
      };

      // A phone's 4000x3000 photo, taken upright, shows 3000 wide and 4000 tall.
      for (const orientation of [5, 6, 7, 8]) {
        for (const byteOrder of ["II", "MM"] as const) {
          const photo = createJpeg(4000, 3000, exifWithOrientation(orientation, byteOrder));
          expect(await previewOf(photo), `orientation ${orientation} (${byteOrder})`).toEqual({
            width: 600,
            height: 800,
          });
        }
      }
      // Orientations 1 to 4 mirror it or turn it half round, which keeps its shape.
      for (const orientation of [1, 2, 3, 4]) {
        const photo = createJpeg(4000, 3000, exifWithOrientation(orientation, "MM"));
        expect(await previewOf(photo), `orientation ${orientation}`).toEqual({
          width: 1067,
          height: 800,
        });
      }
      expect(await previewOf(createJpeg(4000, 3000))).toEqual({ width: 1067, height: 800 });
    });

    it("rejects a lossless WebP whose header has no image stream after it", async () => {
      const images = createTestImageTransformer();
      const made = await images
        .input(bytesToStream(createMinimalValidGif(10, 10)))
        .output({ format: "image/webp" });
      const valid = await readOutputBytes(made.image());
      const withStream = (stream: Uint8Array): Uint8Array => {
        const padding = (5 + stream.length) % 2 === 1 ? Uint8Array.of(0) : new Uint8Array(0);
        const webp = concatBytes([valid.subarray(0, 25), stream, padding]);
        const view = new DataView(webp.buffer);
        view.setUint32(4, webp.length - 8, true);
        view.setUint32(16, 5 + stream.length, true);
        return webp;
      };

      // The encoder's own stream still reads, and the same file without it, or with too little of it, doesn't.
      const whole = await images
        .input(bytesToStream(withStream(valid.subarray(25))))
        .output({ format: "image/webp" });
      expect(decodeWebpVp8lDimensions(await readOutputBytes(whole.image()))).toEqual({
        width: 10,
        height: 10,
      });
      for (const stream of [new Uint8Array(0), Uint8Array.of(0x88), Uint8Array.of(0x88, 0x88)]) {
        await expect(
          images.input(bytesToStream(withStream(stream))).output({ format: "image/webp" }),
          `${stream.length} bytes of image stream`,
        ).rejects.toThrow(/image stream/);
      }
    });
  });
});

describe("createTestEmailSender", () => {
  it("records string-from and object-from messages in order with messageId", async () => {
    const email = createTestEmailSender();

    const r1 = await email.send({
      from: "noreply@ember.test",
      to: "alice@example.com",
      subject: "Welcome",
      text: "Hello",
      html: "<p>Hello</p>",
    });
    const r2 = await email.send({
      from: { name: "Ember", email: "team@ember.test" },
      to: "bob@example.com",
      subject: "Reset",
      text: "Reset link",
      html: "<p>Reset link</p>",
    });

    expect(r1).toEqual({ messageId: expect.any(String) });
    expect(r2).toEqual({ messageId: expect.any(String) });
    expect((r1 as { messageId: string }).messageId).not.toBe(
      (r2 as { messageId: string }).messageId,
    );

    expect(email.sent).toEqual([
      {
        from: "noreply@ember.test",
        to: "alice@example.com",
        subject: "Welcome",
        text: "Hello",
        html: "<p>Hello</p>",
      },
      {
        from: { name: "Ember", email: "team@ember.test" },
        to: "bob@example.com",
        subject: "Reset",
        text: "Reset link",
        html: "<p>Reset link</p>",
      },
    ]);
  });

  it("deep-clones recorded messages, clears sent in place, and supports detached method calls", async () => {
    const email = createTestEmailSender();
    const { send, clear, sent } = email;

    const fromObj = { name: "Ember", email: "hello@ember.test" };
    const headersObj: Record<string, string> = { "Auto-Submitted": "auto-generated", "X-Entity-Ref-ID": "ref-1" };
    const message: EmailMessage = {
      from: fromObj,
      to: "carol@example.com",
      subject: "Original Subject",
      text: "Original text",
      html: "<p>Original</p>",
      headers: headersObj,
    };

    await send(message);

    // Mutate caller message & nested objects
    message.subject = "Mutated";
    message.to = "mutated@example.com";
    fromObj.name = "Mutated Name";
    fromObj.email = "mutated@ember.test";
    headersObj["X-Entity-Ref-ID"] = "mutated";

    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      from: { name: "Ember", email: "hello@ember.test" },
      to: "carol@example.com",
      subject: "Original Subject",
      text: "Original text",
      html: "<p>Original</p>",
      headers: { "Auto-Submitted": "auto-generated", "X-Entity-Ref-ID": "ref-1" },
    });

    // clear() mutates sent array in place so previously captured references stay synchronized
    clear();
    expect(sent).toHaveLength(0);
    expect(email.sent).toBe(sent);

    await send({
      from: "after-clear@ember.test",
      to: "dave@example.com",
      subject: "Fresh",
      text: "Fresh",
      html: "<p>Fresh</p>",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe("Fresh");
  });
});
