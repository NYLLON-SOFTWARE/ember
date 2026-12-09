/** The one ink a logo is drawn in on transparency: near black, or near white. */
export type LogoInk = "dark" | "light";

/** How wide and tall a logo is read at, which is enough to tell its ink. */
const SAMPLE = 32;
/** The alpha under which a pixel shows the page behind it rather than the logo. */
const CLEAR = 32;
/** How much of a logo has to be clear for the page's color to be its background. */
const CLEAR_SHARE = 0.1;
/** The luma (of 255) under which a pixel is dark ink, and over which it's light ink. */
const DARK = 64;
const LIGHT = 208;
/** How much of what a logo draws, by alpha, has to be the one ink. */
const INK_SHARE = 0.97;

/**
 * The ink of the logo whose pixels are `rgba`, four bytes each, when it's drawn in a single dark or
 * light ink on transparency, which disappears into a theme of the same shade. Null for any other
 * picture: one that fills its square, or that has colors or both shades in it.
 */
export function inkOfPixels(rgba: Uint8ClampedArray): LogoInk | null {
  let clear = 0;
  let drawn = 0;
  let dark = 0;
  let light = 0;
  for (let at = 0; at < rgba.length; at += 4) {
    const [red = 0, green = 0, blue = 0, alpha = 0] = rgba.subarray(at, at + 4);
    if (alpha < CLEAR) {
      clear += 1;
      continue;
    }
    const luma = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    drawn += alpha;
    if (luma < DARK) dark += alpha;
    else if (luma > LIGHT) light += alpha;
  }
  if (drawn === 0 || clear < (rgba.length / 4) * CLEAR_SHARE) return null;
  if (dark >= drawn * INK_SHARE) return "dark";
  if (light >= drawn * INK_SHARE) return "light";
  return null;
}

/** The ink of the logo `image` has loaded (`inkOfPixels`), or null where its pixels can't be read. */
export function inkOfImage(image: HTMLImageElement): LogoInk | null {
  if (!image.naturalWidth) return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = SAMPLE;
    canvas.height = SAMPLE;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(image, 0, 0, SAMPLE, SAMPLE);
    return inkOfPixels(context.getImageData(0, 0, SAMPLE, SAMPLE).data);
  } catch {
    return null;
  }
}
