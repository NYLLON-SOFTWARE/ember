// Coordinates the page's favicon between the workspace's custom logo (`useAccountLogo`) and the
// unread red dot (`useUnreadFavicon`), keeping index.html's stock icon attributes to restore when
// neither is active.

import appIconSvg from "../../public/logos/app-icon.svg?raw";

/** The red dot painted over the favicon's top-right corner while unread messages are waiting. */
const DOT_COLOR = "#dc2626";
const DOT_X = 51;
const DOT_Y = 13;
const DOT_RADIUS = 11;
const DOT_RING_WIDTH = 3;

const ICON_SIZE = 64;

/** The stock Ember SVG icon with a red unread dot in its top-right corner, keeping its light/dark styles. */
const UNREAD_APP_ICON_DATA_URL = `data:image/svg+xml,${encodeURIComponent(
  appIconSvg
    .replace("</style>", ".u{stroke:#fff}@media (prefers-color-scheme:dark){.u{stroke:#171717}}</style>")
    .replace(
      "</svg>",
      `<circle class="u" cx="${DOT_X}" cy="${DOT_Y}" r="${DOT_RADIUS}" fill="${DOT_COLOR}" stroke-width="${DOT_RING_WIDTH}"/></svg>`,
    ),
)}`;

type StockAttributes = readonly (readonly ["href" | "type" | "sizes", string | null])[];

const stockIcons = new WeakMap<HTMLLinkElement, StockAttributes>();
const stockTouchIcons = new WeakMap<HTMLLinkElement, StockAttributes>();

let currentLogo: string | null = null;
let currentUnread = false;
let generation = 0;

/** Sets the workspace logo shown as the page's favicon and Apple touch icon, or null for Ember's own. */
export function setFaviconLogo(logo: string | null): void {
  currentLogo = logo;
  applyTouchIcon();
  applyIcons();
}

/** Shows or clears the red unread dot on the page's favicon. */
export function setFaviconUnread(unread: boolean): void {
  if (currentUnread === unread) return;
  currentUnread = unread;
  applyIcons();
}

function captureStock(link: HTMLLinkElement, store: WeakMap<HTMLLinkElement, StockAttributes>): StockAttributes {
  let stock = store.get(link);
  if (!stock) {
    stock = (["href", "type", "sizes"] as const).map((name) => [name, link.getAttribute(name)] as const);
    store.set(link, stock);
  }
  return stock;
}

function restoreLink(link: HTMLLinkElement, store: WeakMap<HTMLLinkElement, StockAttributes>): void {
  const stock = store.get(link);
  if (!stock) return;
  for (const [name, value] of stock) {
    if (value !== null) link.setAttribute(name, value);
    else link.removeAttribute(name);
  }
  store.delete(link);
}

function pointLink(link: HTMLLinkElement, store: WeakMap<HTMLLinkElement, StockAttributes>, href: string, type: string): void {
  captureStock(link, store);
  link.setAttribute("href", href);
  if (link.hasAttribute("type")) link.setAttribute("type", type);
  link.removeAttribute("sizes");
}

function applyTouchIcon(): void {
  const touchIcon = document.head.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]');
  if (!touchIcon) return;
  if (currentLogo) pointLink(touchIcon, stockTouchIcons, currentLogo, "image/png");
  else restoreLink(touchIcon, stockTouchIcons);
}

function stockAttr(stock: StockAttributes, name: "href" | "type" | "sizes"): string | null {
  return stock.find(([key]) => key === name)?.[1] ?? null;
}

function isSvgIcon(stock: StockAttributes): boolean {
  const type = stockAttr(stock, "type");
  if (type) return type === "image/svg+xml";
  const href = stockAttr(stock, "href");
  return href?.endsWith(".svg") ?? false;
}

function applyIcons(): void {
  const version = ++generation;
  const icons = [...document.head.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')];
  if (icons.length === 0) return;

  if (!currentUnread) {
    if (currentLogo) {
      for (const link of icons) pointLink(link, stockIcons, `${currentLogo}&size=small`, "image/png");
    } else {
      for (const link of icons) restoreLink(link, stockIcons);
    }
    return;
  }

  if (!currentLogo) {
    // Keep PNG fallbacks as badged PNGs for browsers without SVG favicon support (e.g. Safari 17/18),
    // while updating SVG icon links directly with the badged SVG data URL.
    const rasterByHref = new Map<string, HTMLLinkElement[]>();
    for (const link of icons) {
      const stock = captureStock(link, stockIcons);
      if (isSvgIcon(stock)) {
        pointLink(link, stockIcons, UNREAD_APP_ICON_DATA_URL, "image/svg+xml");
      } else {
        const stockHref = stockAttr(stock, "href");
        if (!stockHref) continue;
        pointLink(link, stockIcons, stockHref, stockAttr(stock, "type") ?? "image/png");
        const group = rasterByHref.get(stockHref) ?? [];
        group.push(link);
        rasterByHref.set(stockHref, group);
      }
    }
    for (const [stockHref, links] of rasterByHref) {
      void drawLogoWithDot(stockHref).then((dataUrl) => {
        if (!dataUrl || version !== generation) return;
        for (const link of links) {
          if (link.isConnected) pointLink(link, stockIcons, dataUrl, "image/png");
        }
      });
    }
    return;
  }

  const smallLogo = `${currentLogo}&size=small`;
  // Point at the workspace logo immediately while the badged canvas renders.
  for (const link of icons) pointLink(link, stockIcons, smallLogo, "image/png");
  void drawLogoWithDot(smallLogo).then((dataUrl) => {
    if (!dataUrl || version !== generation) return;
    const liveIcons = [...document.head.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')];
    for (const link of liveIcons) pointLink(link, stockIcons, dataUrl, "image/png");
  });
}

/** Draws `src` onto a 64x64 canvas with a red unread dot in the top-right corner, or null if drawing fails. */
function drawLogoWithDot(src: string): Promise<string | null> {
  if (typeof Image === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = ICON_SIZE;
        canvas.height = ICON_SIZE;
        const ctx = canvas.getContext("2d");
        if (!ctx) return resolve(null);
        ctx.drawImage(img, 0, 0, ICON_SIZE, ICON_SIZE);
        ctx.beginPath();
        ctx.arc(DOT_X, DOT_Y, DOT_RADIUS, 0, Math.PI * 2);
        ctx.fillStyle = DOT_COLOR;
        ctx.fill();
        ctx.lineWidth = DOT_RING_WIDTH;
        ctx.strokeStyle = document.documentElement.classList.contains("dark") ? "#171717" : "#ffffff";
        ctx.stroke();
        resolve(canvas.toDataURL("image/png"));
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}
