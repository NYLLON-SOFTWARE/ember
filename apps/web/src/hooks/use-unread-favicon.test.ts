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

describe("Unread favicon dot", () => {
  it("adds a red dot to the stock favicon while unread messages wait, and restores the stock icons when cleared", () => {
    const { rerender, unmount } = renderHook(({ hasUnread }) => useUnreadFavicon(hasUnread), { initialProps: { hasUnread: false } });
    expect(pngIcon()).toHaveAttribute("href", "/logos/app-icon-48.png");
    expect(svgIcon()).toHaveAttribute("href", "/logos/app-icon.svg");

    rerender({ hasUnread: true });
    for (const icon of icons()) {
      expect(icon).toHaveAttribute("type", "image/svg+xml");
      expect(icon).not.toHaveAttribute("sizes");
      const href = icon.getAttribute("href") ?? "";
      expect(href.startsWith("data:image/svg+xml,")).toBe(true);
      const svg = decodeURIComponent(href.slice("data:image/svg+xml,".length));
      expect(svg).toContain('fill="#dc2626"');
    }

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
    expect(pngIcon().getAttribute("href")?.startsWith("data:image/svg+xml,")).toBe(true);
    unmount();
    expect(pngIcon()).toHaveAttribute("href", "/logos/app-icon-48.png");
    expect(svgIcon()).toHaveAttribute("href", "/logos/app-icon.svg");
  });

  it("draws a red dot onto a custom workspace logo and restores the logo when unread clears", async () => {
    const drawImage = vi.fn();
    const arc = vi.fn();
    const fill = vi.fn();
    const stroke = vi.fn();
    const beginPath = vi.fn();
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
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,BADGED");

    class FakeImage {
      crossOrigin = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);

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
