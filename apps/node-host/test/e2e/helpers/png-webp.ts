// Self-contained pure-TypeScript PNG generator and RIFF/WEBP dimension parser.
// Zero imports from apps/worker/src or apps/worker/test so E2E tests stay strictly isolated.

const textEncoder = new TextEncoder();

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE: readonly number[] = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]!) % 65_521;
    b = (b + a) % 65_521;
  }
  return ((b << 16) | a) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out.set(textEncoder.encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function zlibStoredStream(data: Uint8Array): Uint8Array {
  const maxBlock = 65_535;
  const blockCount = Math.max(1, Math.ceil(data.length / maxBlock));
  const out = new Uint8Array(2 + 5 * blockCount + data.length + 4);
  const view = new DataView(out.buffer);
  // Zlib header: CMF=0x78 (deflate, 32K window), FLG=0x01 (check bits valid, no preset dict).
  out[0] = 0x78;
  out[1] = 0x01;

  let offset = 2;
  for (let i = 0; i < blockCount; i += 1) {
    const block = data.subarray(i * maxBlock, (i + 1) * maxBlock);
    const isFinal = i === blockCount - 1 ? 1 : 0;
    view.setUint8(offset, isFinal);
    view.setUint16(offset + 1, block.length, true);
    view.setUint16(offset + 3, ~block.length & 0xffff, true);
    out.set(block, offset + 5);
    offset += 5 + block.length;
  }

  view.setUint32(offset, adler32(data), false);
  return out;
}

function makeIhdrChunk(width: number, height: number): Uint8Array {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`PNG dimensions must be positive integers, got ${width}x${height}`);
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width, false);
  view.setUint32(4, height, false);
  // Bit depth 8, color type 2 (truecolor RGB), compression 0, filter 0, interlace 0.
  ihdr.set([8, 2, 0, 0, 0], 8);
  return makePngChunk("IHDR", ihdr);
}

/**
 * Creates a standards-compliant uncompressed RGB PNG (valid signature, `IHDR`, stored-zlib `IDAT`,
 * and `IEND` with CRC-32 + Adler-32 checksums).
 * A `1600x1200` image is ~5.76 MiB (> Ember's 5 MiB preview threshold).
 */
export function createValidPng(width: number, height: number): Uint8Array {
  const rowLength = 1 + 3 * width;
  const pixels = new Uint8Array(rowLength * height);
  const denom = Math.max(1, height - 1);
  for (let y = 0; y < height; y += 1) {
    const shade = Math.floor((255 * y) / denom);
    const start = y * rowLength;
    pixels[start] = 0; // filter type: None
    pixels.fill(shade, start + 1, start + rowLength);
  }

  const ihdr = makeIhdrChunk(width, height);
  const idat = makePngChunk("IDAT", zlibStoredStream(pixels));
  const iend = makePngChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(PNG_SIGNATURE.length + ihdr.length + idat.length + iend.length);
  let offset = 0;
  out.set(PNG_SIGNATURE, offset);
  offset += PNG_SIGNATURE.length;
  out.set(ihdr, offset);
  offset += ihdr.length;
  out.set(idat, offset);
  offset += idat.length;
  out.set(iend, offset);
  return out;
}

/**
 * Creates a corrupt PNG consisting of a valid 8-byte signature and valid 25-byte `IHDR` chunk
 * followed by zero bytes (no valid `IDAT` or `IEND` chunk).
 */
export function createCorruptPng(byteLength: number, width = 1600, height = 1200): Uint8Array {
  const ihdr = makeIhdrChunk(width, height);
  const minLength = PNG_SIGNATURE.length + ihdr.length;
  const out = new Uint8Array(Math.max(minLength, byteLength));
  out.set(PNG_SIGNATURE, 0);
  out.set(ihdr, PNG_SIGNATURE.length);
  return out;
}

/**
 * Creates a truncated PNG that has valid signature, `IHDR`, and `IDAT` chunks, but omits `IEND`.
 */
export function createTruncatedPng(width: number, height: number): Uint8Array {
  const full = createValidPng(width, height);
  // IEND chunk is always 12 bytes (4 len + 4 type + 0 data + 4 crc).
  return full.slice(0, full.length - 12);
}

export interface WebpDimensions {
  readonly width: number;
  readonly height: number;
  readonly format: "VP8 " | "VP8L" | "VP8X";
}

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(bytes[start + i] ?? 0);
  }
  return out;
}

/**
 * Parses a RIFF/WEBP image's canvas dimensions from `VP8 `, `VP8L`, or `VP8X` headers.
 * Returns `null` if the bytes do not form a recognizable WebP header.
 */
export function parseWebpDimensions(bytes: Uint8Array): WebpDimensions | null {
  if (bytes.byteLength < 25) {
    return null;
  }
  if (readAscii(bytes, 0, 4) !== "RIFF" || readAscii(bytes, 8, 4) !== "WEBP") {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffSize = view.getUint32(4, true);
  if (riffSize < 12) {
    return null;
  }

  const chunkType = readAscii(bytes, 12, 4);
  if (chunkType === "VP8 ") {
    if (bytes.byteLength < 30) {
      return null;
    }
    // VP8 keyframe start code: 0x9d 0x01 0x2a at bytes 23..25.
    if (view.getUint16(23, false) !== 0x9d01 || bytes[25] !== 0x2a) {
      return null;
    }
    const width = view.getUint16(26, true) & 0x3fff;
    const height = view.getUint16(28, true) & 0x3fff;
    if (width <= 0 || height <= 0) {
      return null;
    }
    return { width, height, format: "VP8 " };
  }

  if (chunkType === "VP8L") {
    if (bytes.byteLength < 25 || bytes[20] !== 0x2f) {
      return null;
    }
    const bits = view.getUint32(21, true);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    if (width <= 0 || height <= 0) {
      return null;
    }
    return { width, height, format: "VP8L" };
  }

  if (chunkType === "VP8X") {
    if (bytes.byteLength < 30) {
      return null;
    }
    const width = (view.getUint32(24, true) & 0xffffff) + 1;
    const height = (view.getUint32(26, true) >>> 8) + 1;
    if (width <= 0 || height <= 0) {
      return null;
    }
    return { width, height, format: "VP8X" };
  }

  return null;
}
