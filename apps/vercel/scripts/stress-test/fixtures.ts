import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { THEME_NAMES, type ThemeName } from "@ember/protocol";

export interface GeneratedFile {
  readonly name: string;
  readonly type: string;
  readonly bytes: Uint8Array;
}

export interface FakeUserSpec {
  readonly index: number;
  readonly name: string;
  readonly username: string;
  readonly emailAddress: string;
  readonly password: string;
  readonly bio: string;
  readonly website: string;
  readonly theme: ThemeName;
  readonly avatar: GeneratedFile;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = Buffer.from(type, "ascii");
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out.set(typeBytes, 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

/**
 * Generates a valid RGB PNG of exact dimensions `width`x`height` with a subtle
 * deterministic color gradient so magic-byte sniffing and `imageSize()` read exact dimensions.
 */
export function createSolidPng(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 3;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 3;
      raw[px] = (r + x) & 0xff;
      raw[px + 1] = (g + y) & 0xff;
      raw[px + 2] = b & 0xff;
    }
  }

  const compressed = deflateSync(raw);
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrChunk = pngChunk("IHDR", ihdr);
  const idatChunk = pngChunk("IDAT", new Uint8Array(compressed));
  const iendChunk = pngChunk("IEND", new Uint8Array(0));

  const result = new Uint8Array(
    signature.length + ihdrChunk.length + idatChunk.length + iendChunk.length,
  );
  let offset = 0;
  for (const part of [signature, ihdrChunk, idatChunk, iendChunk]) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/** Generates a minimal syntactically valid PDF so Marcel detects `application/pdf`. */
export function createMinimalPdf(label: string): Uint8Array {
  const safe = label.replace(/[()\\]/g, "");
  const body = [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R >> endobj",
    `4 0 obj << /Length ${safe.length + 20} >> stream\nBT (${safe}) Tj ET\nendstream endobj`,
    "xref",
    "0 5",
    "0000000000 65535 f ",
    "trailer << /Size 5 /Root 1 0 R >>",
    "startxref",
    "0",
    "%%EOF",
    "",
  ].join("\n");
  return new Uint8Array(Buffer.from(body, "utf8"));
}

/**
 * Generates a deterministic pseudo-random binary payload of exact size `byteLength`
 * (e.g., 6 MiB to prove direct-to-Private-Blob uploads bypass Vercel's 4.5 MB Function limit).
 */
export function createPatternBuffer(byteLength: number, seed: number): Uint8Array {
  const out = new Uint8Array(byteLength);
  let state = (seed | 1) >>> 0;
  for (let i = 0; i < byteLength; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = state & 0xff;
  }
  return out;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const FIRST_NAMES = [
  "Aria",
  "Bodhi",
  "Clara",
  "Dante",
  "Elena",
  "Felix",
  "Gemma",
  "Hugo",
  "Iris",
  "Jonah",
  "Kira",
  "Leo",
  "Mina",
  "Nolan",
  "Olive",
  "Priya",
  "Quinn",
  "Rowan",
  "Soren",
  "Tessa",
  "Uma",
  "Victor",
  "Wren",
  "Xander",
  "Yuki",
  "Zara",
];

const LAST_NAMES = [
  "Chen",
  "Patel",
  "Morales",
  "Kim",
  "Okafor",
  "Lindqvist",
  "Bianchi",
  "Santos",
  "Vargas",
  "Nakamura",
  "Alvarez",
  "Brooks",
  "Kowalski",
  "Singh",
  "Mercer",
  "Vance",
];

const ROLES_BIO = [
  "Systems engineer testing Fluid Compute concurrency",
  "Product designer inspecting realtime presence and themes",
  "Database reliability lead watching Turso FTS5 latency",
  "Storage architect validating Private Blob Range 206",
  "Community moderator checking reports, blocks, and filters",
  "Release engineer stress-testing WebSocket resume flows",
];

/** Creates `count` realistic fake user specs tagged with `tag` so test users are cleanly identifiable. */
export function createFakeUserSpecs(count: number, tag: string, startIndex = 1): FakeUserSpec[] {
  const cleanTag = tag.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "st";
  const users: FakeUserSpec[] = [];
  for (let offset = 0; offset < count; offset++) {
    const idx = startIndex + offset;
    const i = idx - 1;
    const first = FIRST_NAMES[i % FIRST_NAMES.length]!;
    const last = LAST_NAMES[Math.floor(i / FIRST_NAMES.length) % LAST_NAMES.length]!;
    const num = String(idx).padStart(3, "0");
    const r = (53 + i * 37) % 210;
    const g = (89 + i * 61) % 210;
    const b = (127 + i * 83) % 210;
    users.push({
      index: idx,
      name: `${first} ${last} ${num}`,
      username: `${cleanTag}${num}`,
      emailAddress: `${cleanTag}.user${num}@stress.ember.test`,
      password: `EmberStress!${cleanTag}#${num}`,
      bio: `${ROLES_BIO[i % ROLES_BIO.length]!} (${cleanTag}-${num})`,
      website: `https://example.com/${cleanTag}/${num}`,
      theme: THEME_NAMES[i % THEME_NAMES.length]!,
      avatar: {
        name: `avatar-${num}.png`,
        type: "image/png",
        bytes: createSolidPng(64, 64, r, g, b),
      },
    });
  }
  return users;
}

export function paragraph(text: string): string {
  const escaped = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<p>${escaped}</p>`;
}

export function mentionMarkup(userId: string, name: string): string {
  const escaped = name
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<action-text-attachment content-type="application/vnd.campfire.mention" sgid="${userId}">@${escaped}</action-text-attachment>`;
}
