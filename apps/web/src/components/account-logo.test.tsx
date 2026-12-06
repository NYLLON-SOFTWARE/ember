import { readFileSync } from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { STOCK_LOGO } from "./account-logo";

/** Decodes an 8-bit RGBA PNG into `{ width, height, pixels }` (4 bytes per pixel). */
function decodeRgbaPng(png: Buffer): { width: number; height: number; pixels: Uint8Array } {
  expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const bitDepth = png[24];
  const colorType = png[25];
  expect(bitDepth).toBe(8);
  expect(colorType).toBe(6);

  const idat: Buffer[] = [];
  for (let offset = 8; offset < png.length; ) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString("latin1");
    if (type === "IDAT") idat.push(png.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const pixels = new Uint8Array(height * stride);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? pixels[dst + i - 4]! : 0;
      const b = y > 0 ? pixels[dst - stride + i]! : 0;
      const c = i >= 4 && y > 0 ? pixels[dst - stride + i - 4]! : 0;
      const x = raw[src + i]!;
      pixels[dst + i] =
        (x + (filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c))) & 0xff;
    }
  }
  return { width, height, pixels };
}

describe("STOCK_LOGO", () => {
  it("is a transparent PNG of the flame alone, with no box behind it", () => {
    const png = readFileSync(path.resolve(import.meta.dirname, "../../public", STOCK_LOGO.slice(1)));
    const { width, height, pixels } = decodeRgbaPng(png);
    const alphaAt = (x: number, y: number) => pixels[(y * width + x) * 4 + 3];

    // Points 10% in from each edge lie inside app-icon.png's rounded-square box, so they must stay transparent here.
    const margin = Math.floor(width * 0.1);
    const mid = Math.floor(width / 2);
    expect(alphaAt(0, 0)).toBe(0);
    expect(alphaAt(mid, margin)).toBe(0);
    expect(alphaAt(mid, height - 1 - margin)).toBe(0);
    expect(alphaAt(margin, mid)).toBe(0);
    expect(alphaAt(width - 1 - margin, mid)).toBe(0);

    // The flame itself is opaque in the middle.
    expect(alphaAt(mid, Math.floor(height * 0.4))).toBe(255);
  });
});
