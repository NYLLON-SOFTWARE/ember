import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAccountLogo } from "./use-account-logo";
import { useUnreadFavicon } from "./use-unread-favicon";

const LOGO = "/account/logo?v=20261017120000";

beforeEach(() => {
  document.head.insertAdjacentHTML(
    "beforeend",
    '<link rel="icon" type="image/png" sizes="48x48" href="/logos/app-icon-48.png"><link rel="icon" type="image/svg+xml" href="/logos/app-icon.svg"><link rel="apple-touch-icon" href="/logos/apple-touch-icon.png">',
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const link of document.head.querySelectorAll("link")) link.remove();
});

const icons = () => [...document.head.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')];
const pngIcon = () => icons()[0]!;
const svgIcon = () => icons()[1]!;

function mockCanvasAndImage(dataUrl = "data:image/png;base64,BADGED") {
  const drawImage = vi.fn();
  const arc = vi.fn();
  const fill = vi.fn();
  const stroke = vi.fn();
  const beginPath = vi.fn();
  const loadedSrcs: string[] = [];
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage,
    beginPath,
    arc,
    fill,
    stroke,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 0,
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(dataUrl);

  class FakeImage {
    crossOrigin = "";
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(value: string) {
      loadedSrcs.push(value);
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal("Image", FakeImage);
  return { drawImage, arc, fill, stroke, loadedSrcs };
}

describe("Unread favicon dot", () => {
  it("adds a red dot to both the SVG and PNG fallback favicons while unread messages wait, and restores both when cleared", async () => {
    const { drawImage, arc, fill, loadedSrcs } = mockCanvasAndImage("data:image/png;base64,STOCK_BADGED");

    const { rerender, unmount } = renderHook(({ hasUnread }) => useUnreadFavicon(hasUnread), { initialProps: { hasUnread: false } });
    expect(pngIcon()).toHaveAttribute("href", "/logos/app-icon-48.png");
    expect(svgIcon()).toHaveAttribute("href", "/logos/app-icon.svg");

    rerender({ hasUnread: true });
    expect(svgIcon()).toHaveAttribute("type", "image/svg+xml");
    expect(svgIcon()).not.toHaveAttribute("sizes");
    const svgHref = svgIcon().getAttribute("href") ?? "";
    expect(svgHref.startsWith("data:image/svg+xml,")).toBe(true);
    const svg = decodeURIComponent(svgHref.slice("data:image/svg+xml,".length));
    expect(svg).toContain('fill="#dc2626"');

    // PNG fallback stays image/png and renders a badged PNG for Safari 17/18.
    expect(pngIcon()).toHaveAttribute("type", "image/png");
    await waitFor(() => expect(pngIcon()).toHaveAttribute("href", "data:image/png;base64,STOCK_BADGED"));
    expect(pngIcon()).toHaveAttribute("type", "image/png");
    expect(loadedSrcs).toEqual(["/logos/app-icon-48.png"]);
    expect(drawImage).toHaveBeenCalled();
    expect(arc).toHaveBeenCalled();
    expect(fill).toHaveBeenCalled();

    rerender({ hasUnread: false });
    expect(pngIcon()).toHaveAttribute("href", "/logos/app-icon-48.png");
    expect(pngIcon()).toHaveAttribute("type", "image/png");
    expect(pngIcon()).toHaveAttribute("sizes", "48x48");
    expect(svgIcon()).toHaveAttribute("href", "/logos/app-icon.svg");
    expect(svgIcon()).toHaveAttribute("type", "image/svg+xml");

    unmount();
  });

  it("restores the stock icons on unmount when unmounted while unread", () => {
    const { unmount } = renderHook(() => useUnreadFavicon(true));
    expect(svgIcon().getAttribute("href")?.startsWith("data:image/svg+xml,")).toBe(true);
    expect(pngIcon()).toHaveAttribute("type", "image/png");
    unmount();
    expect(pngIcon()).toHaveAttribute("href", "/logos/app-icon-48.png");
    expect(pngIcon()).toHaveAttribute("sizes", "48x48");
    expect(svgIcon()).toHaveAttribute("href", "/logos/app-icon.svg");
  });

  it("draws a red dot onto a custom workspace logo and restores the logo when unread clears", async () => {
    const { drawImage, arc, fill } = mockCanvasAndImage("data:image/png;base64,BADGED");

    const { rerender, unmount } = renderHook(
      ({ logo, hasUnread }) => {
        useAccountLogo(logo);
        useUnreadFavicon(hasUnread);
      },
      { initialProps: { logo: LOGO as string | null, hasUnread: false } },
    );

    expect(pngIcon()).toHaveAttribute("href", `${LOGO}&size=small`);

    rerender({ logo: LOGO, hasUnread: true });
    await waitFor(() => expect(pngIcon()).toHaveAttribute("href", "data:image/png;base64,BADGED"));
    expect(svgIcon()).toHaveAttribute("href", "data:image/png;base64,BADGED");
    expect(drawImage).toHaveBeenCalled();
    expect(arc).toHaveBeenCalled();
    expect(fill).toHaveBeenCalled();

    rerender({ logo: LOGO, hasUnread: false });
    expect(pngIcon()).toHaveAttribute("href", `${LOGO}&size=small`);
    expect(svgIcon()).toHaveAttribute("href", `${LOGO}&size=small`);

    unmount();
    expect(pngIcon()).toHaveAttribute("href", "/logos/app-icon-48.png");
    expect(svgIcon()).toHaveAttribute("href", "/logos/app-icon.svg");
  });
});
