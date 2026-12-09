import { describe, expect, it } from "vitest";
import { inkOfPixels } from "./logo-ink";

type Pixel = [number, number, number, number];

const CLEAR: Pixel = [0, 0, 0, 0];
const BLACK: Pixel = [0, 0, 0, 255];
const WHITE: Pixel = [255, 255, 255, 255];
const RED: Pixel = [220, 30, 30, 255];

/** A picture of `counts` of each pixel. */
function picture(...counts: [Pixel, number][]): Uint8ClampedArray {
  return new Uint8ClampedArray(counts.flatMap(([pixel, count]) => Array.from({ length: count }, () => pixel).flat()));
}

describe("inkOfPixels", () => {
  it("reads black lines on transparency as dark ink", () => {
    expect(inkOfPixels(picture([CLEAR, 80], [BLACK, 20]))).toBe("dark");
  });

  it("reads white lines on transparency as light ink", () => {
    expect(inkOfPixels(picture([CLEAR, 80], [WHITE, 20]))).toBe("light");
  });

  it("counts a line's soft edge by how much of it shows", () => {
    expect(inkOfPixels(picture([CLEAR, 80], [BLACK, 15], [[20, 20, 20, 90], 5]))).toBe("dark");
  });

  it("leaves a picture that fills its square alone", () => {
    expect(inkOfPixels(picture([BLACK, 98], [CLEAR, 2]))).toBeNull();
  });

  it("leaves a logo with color in it alone", () => {
    expect(inkOfPixels(picture([CLEAR, 80], [BLACK, 15], [RED, 5]))).toBeNull();
  });

  it("leaves a logo in both shades alone", () => {
    expect(inkOfPixels(picture([CLEAR, 80], [BLACK, 10], [WHITE, 10]))).toBeNull();
  });

  it("leaves a wholly clear picture alone", () => {
    expect(inkOfPixels(picture([CLEAR, 100]))).toBeNull();
  });
});
