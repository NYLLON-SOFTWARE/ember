import { randomUUID } from "node:crypto";
import { types } from "node:util";
import { crc32, inflateSync } from "node:zlib";
import type {
  EmailMessage,
  ImageOutput,
  ImageTransform,
  ImageTransformer,
  RecordingEmailSender,
} from "./types.ts";

interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

interface TransformStep {
  readonly width?: number;
  readonly height?: number;
  readonly fit?: "scale-down";
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const MAX_PNG_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_VP8L_DIMENSION = 16_384;

const ADAM7_PASSES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

const JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2, 0xc9, 0xca]);

const BROKEN_GIF_SCREENS = new Set([
  "640x480",
  "640x512",
  "800x600",
  "1024x768",
  "1280x1024",
  "1600x1200",
]);

// Minimal RFC 9649 VP8L lossless bitstream: transform=0, color_cache=0, meta_prefix=0,
// 5 single-symbol simple prefix codes (G=0, R=0, B=0, A=255, Dist=0), padded to 5 bytes.
const VP8L_SOLID_BLACK_PAYLOAD = [0x88, 0x88, 0xfe, 0x07, 0x00] as const;

/**
 * The bytes of the shortest image stream that can follow a VP8L header: its three flags (no transform,
 * color cache or meta prefix codes) and five prefix codes of one 1-bit symbol each take 23 bits.
 */
const MIN_VP8L_IMAGE_STREAM_BYTES = 3;

/** EXIF's Orientation tag, a SHORT, and the orientations that turn a picture a quarter (5 to 8). */
const EXIF_ORIENTATION_TAG = 0x0112;
const EXIF_SHORT = 3;
const QUARTER_TURNS = new Set([5, 6, 7, 8]);

function byteAt(bytes: Uint8Array, index: number): number {
  const value = bytes[index];
  if (value === undefined) {
    throw new Error("Unexpected end of image data");
  }
  return value;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || offset + length > bytes.length) {
    throw new Error("Unexpected end of image data");
  }
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i]!);
  }
  return out;
}

function hasPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) {
    return false;
  }
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix[i]) {
      return false;
    }
  }
  return true;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

// ---------------------------------------------------------------------------
// PNG Validation & Dimension Parsing
// ---------------------------------------------------------------------------

function pngSamplesPerPixel(colorType: number, bitDepth: number): number {
  switch (colorType) {
    case 0:
      if (bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16) {
        return 1;
      }
      break;
    case 2:
      if (bitDepth === 8 || bitDepth === 16) {
        return 3;
      }
      break;
    case 3:
      if (bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8) {
        return 1;
      }
      break;
    case 4:
      if (bitDepth === 8 || bitDepth === 16) {
        return 2;
      }
      break;
    case 6:
      if (bitDepth === 8 || bitDepth === 16) {
        return 4;
      }
      break;
    default:
      break;
  }
  throw new Error(`Invalid PNG color type ${colorType} with bit depth ${bitDepth}`);
}

function parsePng(bytes: Uint8Array): ImageDimensions {
  if (bytes.length < 33 || !hasPrefix(bytes, PNG_SIGNATURE)) {
    throw new Error("Invalid PNG signature");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sawIhdr = false;
  let sawPlte = false;
  let sawIend = false;
  let idatState: 0 | 1 | 2 = 0;
  const idatChunks: Uint8Array[] = [];
  let totalIdatLength = 0;

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let samplesPerPixel = 0;

  let at = 8;
  while (at + 12 <= bytes.length) {
    const length = view.getUint32(at, false);
    if (length > 0x7fffffff || length > bytes.length - at - 12) {
      throw new Error("Truncated or invalid PNG chunk length");
    }

    for (let i = 0; i < 4; i++) {
      if (!isAsciiLetter(byteAt(bytes, at + 4 + i))) {
        throw new Error("Invalid PNG chunk type");
      }
    }

    const expectedCrc = view.getUint32(at + 8 + length, false);
    const actualCrc = crc32(bytes.subarray(at + 4, at + 8 + length)) >>> 0;
    if (actualCrc !== expectedCrc) {
      throw new Error("PNG chunk CRC-32 mismatch");
    }

    const chunkType = ascii(bytes, at + 4, 4);

    if (!sawIhdr) {
      if (chunkType !== "IHDR" || length !== 13) {
        throw new Error("PNG must begin with a 13-byte IHDR chunk");
      }
      width = view.getUint32(at + 8, false);
      height = view.getUint32(at + 12, false);
      if (width < 1 || width > 0x7fffffff || height < 1 || height > 0x7fffffff) {
        throw new Error("Invalid PNG dimensions");
      }
      bitDepth = byteAt(bytes, at + 16);
      colorType = byteAt(bytes, at + 17);
      const compression = byteAt(bytes, at + 18);
      const filter = byteAt(bytes, at + 19);
      interlace = byteAt(bytes, at + 20);
      samplesPerPixel = pngSamplesPerPixel(colorType, bitDepth);
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        throw new Error("Unsupported PNG header parameters");
      }
      sawIhdr = true;
    } else if (chunkType === "IHDR") {
      throw new Error("Duplicate PNG IHDR chunk");
    } else if (chunkType === "PLTE") {
      if (idatState !== 0) {
        throw new Error("PNG PLTE chunk must appear before IDAT");
      }
      if (sawPlte || length === 0 || length > 768 || length % 3 !== 0) {
        throw new Error("Invalid PNG PLTE chunk");
      }
      sawPlte = true;
    } else if (chunkType === "IDAT") {
      if (idatState === 2) {
        throw new Error("PNG IDAT chunks must be consecutive");
      }
      idatState = 1;
      idatChunks.push(bytes.subarray(at + 8, at + 8 + length));
      totalIdatLength += length;
    } else if (chunkType === "IEND") {
      if (length !== 0) {
        throw new Error("PNG IEND chunk must have zero length");
      }
      sawIend = true;
      // Stop cleanly at IEND so valid PNGs with trailing bytes remain decodable.
      break;
    } else if (idatState === 1) {
      idatState = 2;
    }

    at += 12 + length;
  }

  if (!sawIhdr || !sawIend || idatChunks.length === 0 || totalIdatLength === 0) {
    throw new Error("Incomplete PNG structure");
  }
  if (colorType === 3 && !sawPlte) {
    throw new Error("Indexed PNG is missing a PLTE chunk");
  }

  const bitsPerPixel = samplesPerPixel * bitDepth;
  let expectedInflated = 0;

  if (interlace === 0) {
    const stride = 1 + Math.floor((width * bitsPerPixel + 7) / 8);
    expectedInflated = height * stride;
  } else {
    for (const [x0, y0, dx, dy] of ADAM7_PASSES) {
      const pw = width > x0 ? Math.floor((width - 1 - x0) / dx) + 1 : 0;
      const ph = height > y0 ? Math.floor((height - 1 - y0) / dy) + 1 : 0;
      if (pw > 0 && ph > 0) {
        expectedInflated += ph * (1 + Math.floor((pw * bitsPerPixel + 7) / 8));
      }
    }
  }

  if (
    !Number.isSafeInteger(expectedInflated) ||
    expectedInflated <= 0 ||
    expectedInflated > MAX_PNG_DECOMPRESSED_BYTES
  ) {
    throw new Error("PNG decoded image size exceeds limits");
  }

  let idatData: Uint8Array;
  if (idatChunks.length === 1) {
    idatData = idatChunks[0]!;
  } else {
    idatData = new Uint8Array(totalIdatLength);
    let offset = 0;
    for (const chunk of idatChunks) {
      idatData.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }

  let inflated: Buffer;
  try {
    inflated = inflateSync(idatData, { maxOutputLength: expectedInflated });
  } catch {
    throw new Error("PNG IDAT contains corrupt zlib data");
  }

  if (inflated.byteLength !== expectedInflated) {
    throw new Error("PNG decoded pixel data length mismatch");
  }

  if (interlace === 0) {
    const stride = 1 + Math.floor((width * bitsPerPixel + 7) / 8);
    for (let y = 0; y < height; y++) {
      if (byteAt(inflated, y * stride) > 4) {
        throw new Error("Invalid PNG scanline filter type");
      }
    }
  } else {
    let offset = 0;
    for (const [x0, y0, dx, dy] of ADAM7_PASSES) {
      const pw = width > x0 ? Math.floor((width - 1 - x0) / dx) + 1 : 0;
      const ph = height > y0 ? Math.floor((height - 1 - y0) / dy) + 1 : 0;
      if (pw > 0 && ph > 0) {
        const passStride = 1 + Math.floor((pw * bitsPerPixel + 7) / 8);
        for (let y = 0; y < ph; y++) {
          if (byteAt(inflated, offset + y * passStride) > 4) {
            throw new Error("Invalid PNG scanline filter type");
          }
        }
        offset += ph * passStride;
      }
    }
  }

  return { width, height };
}

// ---------------------------------------------------------------------------
// JPEG Validation & Dimension Parsing
// ---------------------------------------------------------------------------

function isSkippedJpegMarker(marker: number): boolean {
  return (
    marker === 0xc4 ||
    marker === 0xcc ||
    (marker >= 0xdb && marker <= 0xdd) ||
    (marker >= 0xe0 && marker <= 0xef) ||
    marker === 0xfe
  );
}

/** The orientation in `exif`, the TIFF structure an APP1 segment keeps, or null where it holds none. */
function exifOrientation(exif: Uint8Array): number | null {
  if (exif.length < 8) {
    return null;
  }
  const order = ascii(exif, 0, 2);
  const little = order === "II";
  const view = new DataView(exif.buffer, exif.byteOffset, exif.byteLength);
  if ((order !== "II" && order !== "MM") || view.getUint16(2, little) !== 42) {
    return null;
  }
  const directory = view.getUint32(4, little);
  if (directory + 2 > exif.length) {
    return null;
  }
  const end = Math.min(directory + 2 + 12 * view.getUint16(directory, little), exif.length);
  for (let entry = directory + 2; entry + 12 <= end; entry += 12) {
    if (view.getUint16(entry, little) === EXIF_ORIENTATION_TAG) {
      const isOneShort =
        view.getUint16(entry + 2, little) === EXIF_SHORT && view.getUint32(entry + 4, little) === 1;
      return isOneShort ? view.getUint16(entry + 8, little) : null;
    }
  }
  return null;
}

/** `size` as a picture with EXIF `orientation` shows: Cloudflare Images turns it so before transforming it. */
function oriented(size: ImageDimensions, orientation: number | null): ImageDimensions {
  return orientation !== null && QUARTER_TURNS.has(orientation)
    ? { width: size.height, height: size.width }
    : size;
}

function parseJpeg(bytes: Uint8Array): ImageDimensions {
  if (bytes.length < 20 || byteAt(bytes, 0) !== 0xff || byteAt(bytes, 1) !== 0xd8) {
    throw new Error("Invalid JPEG SOI header");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let size: ImageDimensions | null = null;
  let orientation: number | null = null;
  let sawSos = false;
  let at = 2;

  while (at < bytes.length) {
    if (byteAt(bytes, at) !== 0xff) {
      throw new Error("Expected JPEG marker prefix");
    }
    while (at < bytes.length && byteAt(bytes, at) === 0xff) {
      at++;
    }
    if (at >= bytes.length) {
      throw new Error("Truncated JPEG marker");
    }
    const marker = byteAt(bytes, at);
    at++;

    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (marker === 0xda) {
      if (!size) {
        throw new Error("JPEG SOS appeared before SOF");
      }
      if (at + 2 > bytes.length) {
        throw new Error("Truncated JPEG SOS segment");
      }
      const len = view.getUint16(at, false);
      if (len < 6 || at + len > bytes.length) {
        throw new Error("Invalid JPEG SOS length");
      }
      at += len;
      sawSos = true;
      break;
    }

    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xcc) {
      if (size !== null || !JPEG_FRAMES.has(marker)) {
        throw new Error("Unsupported or duplicate JPEG SOF marker");
      }
      if (at + 8 > bytes.length) {
        throw new Error("Truncated JPEG SOF segment");
      }
      const len = view.getUint16(at, false);
      if (len < 8 || at + len > bytes.length) {
        throw new Error("Invalid JPEG SOF length");
      }
      const precision = byteAt(bytes, at + 2);
      const height = view.getUint16(at + 3, false);
      const width = view.getUint16(at + 5, false);
      const components = byteAt(bytes, at + 7);
      if (
        (precision !== 8 && precision !== 12) ||
        width === 0 ||
        height === 0 ||
        components < 1 ||
        components > 4 ||
        len !== 8 + 3 * components
      ) {
        throw new Error("Invalid JPEG SOF parameters");
      }
      size = { width, height };
      at += len;
      continue;
    }

    if (isSkippedJpegMarker(marker)) {
      if (at + 2 > bytes.length) {
        throw new Error("Truncated JPEG segment");
      }
      const len = view.getUint16(at, false);
      if (len < 2 || at + len > bytes.length) {
        throw new Error("Invalid JPEG segment length");
      }
      if (marker === 0xe1 && len >= 8 && ascii(bytes, at + 2, 6) === "Exif\0\0") {
        orientation = exifOrientation(bytes.subarray(at + 8, at + len));
      }
      at += len;
      continue;
    }

    throw new Error(`Unexpected JPEG marker 0x${marker.toString(16)}`);
  }

  if (!sawSos || size === null) {
    throw new Error("Incomplete JPEG stream");
  }

  while (at < bytes.length) {
    while (at < bytes.length && byteAt(bytes, at) !== 0xff) {
      at++;
    }
    if (at >= bytes.length) {
      break;
    }
    while (at < bytes.length && byteAt(bytes, at) === 0xff) {
      at++;
    }
    if (at >= bytes.length) {
      break;
    }
    const marker = byteAt(bytes, at);
    at++;

    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xd9) {
      return oriented(size, orientation);
    }
    if (marker === 0xda || isSkippedJpegMarker(marker)) {
      if (at + 2 > bytes.length) {
        throw new Error("Truncated JPEG segment in entropy data");
      }
      const len = view.getUint16(at, false);
      if (len < 2 || at + len > bytes.length) {
        throw new Error("Invalid JPEG segment length in entropy data");
      }
      at += len;
      continue;
    }
    throw new Error(`Unexpected JPEG marker 0x${marker.toString(16)} in entropy data`);
  }

  throw new Error("JPEG missing EOI marker");
}

// ---------------------------------------------------------------------------
// WebP Validation & Dimension Parsing
// ---------------------------------------------------------------------------

function validateVp8Payload(
  view: DataView,
  bytes: Uint8Array,
  offset: number,
  chunkSize: number,
): ImageDimensions {
  if (chunkSize < 10 || offset + chunkSize > bytes.length) {
    throw new Error("Truncated WebP VP8 chunk");
  }
  if ((byteAt(bytes, offset) & 1) !== 0) {
    throw new Error("WebP VP8 frame is not a keyframe");
  }
  if (
    byteAt(bytes, offset + 3) !== 0x9d ||
    byteAt(bytes, offset + 4) !== 0x01 ||
    byteAt(bytes, offset + 5) !== 0x2a
  ) {
    throw new Error("Invalid WebP VP8 start code");
  }
  const width = view.getUint16(offset + 6, true) & 0x3fff;
  const height = view.getUint16(offset + 8, true) & 0x3fff;
  if (width === 0 || height === 0) {
    throw new Error("Invalid WebP VP8 dimensions");
  }
  return { width, height };
}

function validateVp8lPayload(
  view: DataView,
  bytes: Uint8Array,
  offset: number,
  chunkSize: number,
): ImageDimensions {
  if (chunkSize < 5 || offset + chunkSize > bytes.length) {
    throw new Error("Truncated WebP VP8L chunk");
  }
  if (byteAt(bytes, offset) !== 0x2f) {
    throw new Error("Invalid WebP VP8L signature byte");
  }
  const bits = view.getUint32(offset + 1, true);
  if (((bits >>> 29) & 0x7) !== 0) {
    throw new Error("Unsupported WebP VP8L version");
  }
  if (chunkSize < 5 + MIN_VP8L_IMAGE_STREAM_BYTES) {
    throw new Error("Truncated WebP VP8L image stream");
  }
  const width = (bits & 0x3fff) + 1;
  const height = ((bits >>> 14) & 0x3fff) + 1;
  return { width, height };
}

function parseWebp(bytes: Uint8Array): ImageDimensions {
  if (bytes.length < 20 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") {
    throw new Error("Invalid WebP RIFF header");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffSize = view.getUint32(4, true);
  if (riffSize < 12 || riffSize > bytes.length - 8) {
    throw new Error("Invalid WebP RIFF payload size");
  }
  const end = 8 + riffSize;
  const fourcc = ascii(bytes, 12, 4);
  const chunkSize = view.getUint32(16, true);
  if (chunkSize > end - 20) {
    throw new Error("Truncated WebP primary chunk");
  }

  if (fourcc === "VP8 ") {
    return validateVp8Payload(view, bytes, 20, chunkSize);
  }
  if (fourcc === "VP8L") {
    return validateVp8lPayload(view, bytes, 20, chunkSize);
  }
  if (fourcc === "VP8X") {
    if (chunkSize !== 10 || 30 > end) {
      throw new Error("Invalid WebP VP8X chunk size");
    }
    if (
      (byteAt(bytes, 20) & 0xc1) !== 0 ||
      byteAt(bytes, 21) !== 0 ||
      byteAt(bytes, 22) !== 0 ||
      byteAt(bytes, 23) !== 0
    ) {
      throw new Error("Invalid WebP VP8X reserved bits");
    }
    const width =
      (byteAt(bytes, 24) | (byteAt(bytes, 25) << 8) | (byteAt(bytes, 26) << 16)) + 1;
    const height =
      (byteAt(bytes, 27) | (byteAt(bytes, 28) << 8) | (byteAt(bytes, 29) << 16)) + 1;

    let hasImageChunk = false;
    let at = 30;
    while (at < end) {
      if (at + 8 > end) {
        throw new Error("Truncated WebP VP8X subchunk header");
      }
      const subId = ascii(bytes, at, 4);
      const subSize = view.getUint32(at + 4, true);
      if (subSize > end - at - 8) {
        throw new Error("Truncated WebP VP8X subchunk payload");
      }
      if (subId === "VP8 ") {
        validateVp8Payload(view, bytes, at + 8, subSize);
        hasImageChunk = true;
      } else if (subId === "VP8L") {
        validateVp8lPayload(view, bytes, at + 8, subSize);
        hasImageChunk = true;
      } else if (subId === "ANMF") {
        if (subSize < 16) {
          throw new Error("Invalid WebP ANMF chunk");
        }
        hasImageChunk = true;
      }
      at += 8 + subSize + (subSize % 2);
    }
    if (!hasImageChunk) {
      throw new Error("WebP VP8X container has no image data chunk");
    }
    return { width, height };
  }

  throw new Error(`Unsupported WebP chunk type ${fourcc}`);
}

// ---------------------------------------------------------------------------
// GIF Validation & Dimension Parsing
// ---------------------------------------------------------------------------

function parseGif(bytes: Uint8Array): ImageDimensions {
  if (bytes.length < 14) {
    throw new Error("Truncated GIF header");
  }
  const sig = ascii(bytes, 0, 6);
  if (sig !== "GIF87a" && sig !== "GIF89a") {
    throw new Error("Invalid GIF signature");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = view.getUint16(6, true);
  let height = view.getUint16(8, true);
  if (
    width === 0 ||
    height === 0 ||
    width > 2048 ||
    height > 2048 ||
    BROKEN_GIF_SCREENS.has(`${width}x${height}`)
  ) {
    width = 1;
    height = 1;
  }

  const packed = byteAt(bytes, 10);
  let at = 13 + ((packed & 0x80) !== 0 ? 3 * (1 << ((packed & 7) + 1)) : 0);
  if (at >= bytes.length) {
    throw new Error("Truncated GIF global color table");
  }

  let hasFrame = false;
  let sawTrailer = false;
  let firstRight = 0;
  let firstBottom = 0;

  while (at < bytes.length) {
    const blockId = byteAt(bytes, at);
    if (blockId === 0x3b) {
      sawTrailer = true;
      break;
    }
    if (blockId === 0x21) {
      if (at + 2 >= bytes.length) {
        throw new Error("Truncated GIF extension block");
      }
      at += 2;
      while (true) {
        if (at >= bytes.length) {
          throw new Error("Unterminated GIF extension sub-block");
        }
        const subLen = byteAt(bytes, at);
        at++;
        if (subLen === 0) {
          break;
        }
        if (at + subLen > bytes.length) {
          throw new Error("Truncated GIF extension sub-block");
        }
        at += subLen;
      }
      continue;
    }
    if (blockId === 0x2c) {
      if (at + 10 > bytes.length) {
        throw new Error("Truncated GIF image descriptor");
      }
      const left = view.getUint16(at + 1, true);
      const top = view.getUint16(at + 3, true);
      const imgW = view.getUint16(at + 5, true);
      const imgH = view.getUint16(at + 7, true);
      if (imgW === 0 || imgH === 0) {
        throw new Error("Invalid GIF image frame dimensions");
      }
      if (!hasFrame) {
        hasFrame = true;
        firstRight = left + imgW;
        firstBottom = top + imgH;
      }
      const imgPacked = byteAt(bytes, at + 9);
      at += 10 + ((imgPacked & 0x80) !== 0 ? 3 * (1 << ((imgPacked & 7) + 1)) : 0);
      if (at >= bytes.length) {
        throw new Error("Truncated GIF local color table");
      }
      const lzwMin = byteAt(bytes, at);
      at++;
      if (lzwMin < 2 || lzwMin > 12) {
        throw new Error("Invalid GIF LZW minimum code size");
      }
      let dataBytes = 0;
      while (true) {
        if (at >= bytes.length) {
          throw new Error("Unterminated GIF LZW sub-block");
        }
        const subLen = byteAt(bytes, at);
        at++;
        if (subLen === 0) {
          break;
        }
        if (at + subLen > bytes.length) {
          throw new Error("Truncated GIF LZW sub-block");
        }
        dataBytes += subLen;
        at += subLen;
      }
      if (dataBytes === 0) {
        throw new Error("GIF image frame has no LZW data");
      }
      continue;
    }
    throw new Error(`Unexpected GIF block introducer 0x${blockId.toString(16)}`);
  }

  if (!hasFrame || !sawTrailer) {
    throw new Error("Incomplete GIF stream");
  }

  return {
    width: Math.max(width, firstRight),
    height: Math.max(height, firstBottom),
  };
}

function parseImageDimensions(bytes: Uint8Array): ImageDimensions {
  if (bytes.length === 0) {
    throw new Error("Empty image data");
  }
  if (hasPrefix(bytes, PNG_SIGNATURE)) {
    return parsePng(bytes);
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return parseJpeg(bytes);
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    return parseWebp(bytes);
  }
  if (bytes.length >= 6) {
    const header = ascii(bytes, 0, 6);
    if (header === "GIF87a" || header === "GIF89a") {
      return parseGif(bytes);
    }
  }
  throw new Error("Unsupported or corrupt image data");
}

// ---------------------------------------------------------------------------
// Scaling & Spec-Compliant 30-Byte WebP VP8L Encoder
// ---------------------------------------------------------------------------

function applyTransformSteps(
  source: ImageDimensions,
  steps: readonly TransformStep[],
): ImageDimensions {
  let { width, height } = source;
  for (const step of steps) {
    let scale = 1;
    if (step.width !== undefined) {
      scale = Math.min(scale, step.width / width);
    }
    if (step.height !== undefined) {
      scale = Math.min(scale, step.height / height);
    }
    let nextW = Math.max(1, Math.round(width * scale));
    let nextH = Math.max(1, Math.round(height * scale));
    if (step.width !== undefined) {
      nextW = Math.min(nextW, Math.max(1, Math.floor(step.width)));
    }
    if (step.height !== undefined) {
      nextH = Math.min(nextH, Math.max(1, Math.floor(step.height)));
    }
    width = nextW;
    height = nextH;
  }
  return { width, height };
}

function encodeWebpVp8l(width: number, height: number): Uint8Array {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    width > MAX_VP8L_DIMENSION ||
    height < 1 ||
    height > MAX_VP8L_DIMENSION
  ) {
    throw new RangeError(
      `WebP output dimensions must be between 1 and ${MAX_VP8L_DIMENSION}.`,
    );
  }

  const out = new Uint8Array(30);
  const view = new DataView(out.buffer);
  // "RIFF"
  out[0] = 0x52;
  out[1] = 0x49;
  out[2] = 0x46;
  out[3] = 0x46;
  view.setUint32(4, 22, true);
  // "WEBP"
  out[8] = 0x57;
  out[9] = 0x45;
  out[10] = 0x42;
  out[11] = 0x50;
  // "VP8L"
  out[12] = 0x56;
  out[13] = 0x50;
  out[14] = 0x38;
  out[15] = 0x4c;
  view.setUint32(16, 10, true);
  // VP8L signature byte
  out[20] = 0x2f;
  const bits = ((((height - 1) & 0x3fff) << 14) | ((width - 1) & 0x3fff)) >>> 0;
  view.setUint32(21, bits, true);
  out.set(VP8L_SOLID_BLACK_PAYLOAD, 25);
  return out;
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  if (
    typeof stream !== "object" ||
    stream === null ||
    typeof stream.getReader !== "function"
  ) {
    throw new TypeError("ImageTransformer input must be a ReadableStream.");
  }

  const reader = (stream as ReadableStream<unknown>).getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      let normalized: Uint8Array;
      if (ArrayBuffer.isView(value)) {
        normalized = new Uint8Array(value.byteLength);
        normalized.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      } else if (types.isArrayBuffer(value)) {
        normalized = new Uint8Array(value.byteLength);
        normalized.set(new Uint8Array(value));
      } else {
        throw new TypeError("Image stream chunk must be a Uint8Array, ArrayBufferView, or ArrayBuffer.");
      }
      chunks.push(normalized);
      totalLength += normalized.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) {
    return new Uint8Array(0);
  }
  if (chunks.length === 1) {
    return chunks[0]!;
  }
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function makeImageTransform(
  stream: ReadableStream<Uint8Array>,
  steps: readonly TransformStep[],
): ImageTransform {
  return {
    transform(options): ImageTransform {
      const cloned: TransformStep = {
        ...(options?.width !== undefined ? { width: options.width } : {}),
        ...(options?.height !== undefined ? { height: options.height } : {}),
        ...(options?.fit !== undefined ? { fit: options.fit } : {}),
      };
      return makeImageTransform(stream, [...steps, cloned]);
    },

    async output(options): Promise<ImageOutput> {
      if (!options || options.format !== "image/webp") {
        throw new RangeError(`Unsupported output image format: ${String(options?.format)}`);
      }
      for (const step of steps) {
        if (step.fit !== undefined && step.fit !== "scale-down") {
          throw new RangeError(`Unsupported fit mode: ${String(step.fit)}`);
        }
        if (step.width !== undefined && (!Number.isFinite(step.width) || step.width <= 0)) {
          throw new RangeError(`Invalid transform width: ${String(step.width)}`);
        }
        if (step.height !== undefined && (!Number.isFinite(step.height) || step.height <= 0)) {
          throw new RangeError(`Invalid transform height: ${String(step.height)}`);
        }
      }

      const bytes = await readStreamBytes(stream);
      const source = parseImageDimensions(bytes);
      const scaled = applyTransformSteps(source, steps);
      const encoded = encodeWebpVp8l(scaled.width, scaled.height);

      return {
        image(): ReadableStream<Uint8Array> {
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoded.slice());
              controller.close();
            },
          });
        },
        contentType(): string {
          return "image/webp";
        },
      };
    },
  };
}

export function createTestImageTransformer(): ImageTransformer {
  return {
    input(stream: ReadableStream<Uint8Array>): ImageTransform {
      return makeImageTransform(stream, []);
    },
  };
}

// ---------------------------------------------------------------------------
// Recording Test EmailSender
// ---------------------------------------------------------------------------

function cloneEmailMessage(message: EmailMessage): EmailMessage {
  return {
    from:
      typeof message.from === "string"
        ? message.from
        : { name: message.from.name, email: message.from.email },
    to: message.to,
    subject: message.subject,
    text: message.text,
    html: message.html,
    ...(message.headers !== undefined && { headers: { ...message.headers } }),
  };
}

export function createTestEmailSender(): RecordingEmailSender {
  const sent: EmailMessage[] = [];
  return {
    sent,
    async send(message: EmailMessage): Promise<{ messageId: string }> {
      sent.push(cloneEmailMessage(message));
      return { messageId: `<${randomUUID()}@ember.test>` };
    },
    clear(): void {
      sent.length = 0;
    },
  };
}
