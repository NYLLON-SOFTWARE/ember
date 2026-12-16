// What a site's pages may ask of the app (site-bridge.ts): showing a notification, the count on the app's
// icon, and opening each notification the person clicks. The app takes them only from the site's own
// pages, not from a site a window passes through as someone signs in. And the server bar the app has it
// draw on the site's signed-out pages (server-bar.ts), and the title bar on a page that doesn't draw its
// own (title-bar.ts). Electron's sandbox runs preloads as CommonJS.
import electron = require("electron");
import type { SiteBridge } from "../site-bridge.ts";
import type { TitleBar } from "../title-bar.ts";

// As in site-bridge.ts, server-bar.ts and title-bar.ts, which a sandboxed preload can't import.
const NOTIFY = "site:notify";
const SET_BADGE = "site:set-badge";
const OPEN = "site:open";
const SERVER_BAR = "site:server-bar";
const SHOW_ADD_SITE = "site:show-add-site";
const TITLE_BAR = "site:title-bar";

/** What the page opens a clicked notification's page with. */
const openers = new Set<(path: string) => void>();

electron.ipcRenderer.on(OPEN, (_event, path: string) => {
  // A page that isn't Ember's workspace, such as its sign-in, has nothing to open it with, so it goes there.
  if (openers.size === 0) return location.assign(path);
  for (const open of openers) open(path);
});

const bridge: SiteBridge = {
  notify: (notification) => electron.ipcRenderer.send(NOTIFY, notification),
  setBadge: (count) => electron.ipcRenderer.send(SET_BADGE, count),
  onOpen(open) {
    openers.add(open);
    return () => void openers.delete(open);
  },
};

electron.contextBridge.exposeInMainWorld("emberDesktop", bridge);

/** Iconoir's server connection (7.12.1), as Ember's icons are Iconoir's. */
const SERVER_CONNECTION_ICON = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
  <path d="M3 19H12M21 19H12M12 19V13M12 13H18V5H6V13H12Z" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M9 9.01L9.01 8.99889" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M12 9.01L12.01 8.99889" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

/**
 * The server bar, in the page's colors, as Ember's pages name them, and its font, and in Ember's own
 * colors on a page without them. In a narrow window it names the host alone, then keeps just its button.
 */
const SERVER_BAR_STYLE = `
:host {
  position: fixed;
  inset: auto 0 0;
  z-index: 2147483647;
  display: block;
}
.bar {
  box-sizing: border-box;
  height: 68px;
  padding: 0 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  border-top: 1px solid var(--border, #e5e5e5);
  background: color-mix(in srgb, var(--background, #ffffff) 78%, transparent);
  backdrop-filter: blur(14px);
  color: var(--muted-foreground, #737373);
  font-size: 14px;
  line-height: 20px;
}
p {
  margin: 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
strong {
  color: var(--foreground, #171717);
  font-weight: 700;
}
button {
  flex: none;
  box-sizing: border-box;
  height: 44px;
  padding: 0 18px 0 14px;
  display: flex;
  align-items: center;
  gap: 8px;
  border: 1.5px solid var(--primary, #171717);
  border-radius: 10px;
  background: var(--background, #ffffff);
  color: var(--primary, #171717);
  font: inherit;
  font-weight: 700;
  cursor: pointer;
}
button:hover {
  background: color-mix(in srgb, var(--primary, #171717) 8%, var(--background, #ffffff));
}
button:active {
  background: color-mix(in srgb, var(--primary, #171717) 14%, var(--background, #ffffff));
}
button:focus-visible {
  outline: 2px solid var(--ring, #737373);
  outline-offset: 2px;
}
@media (max-width: 560px) {
  .signing-in {
    display: none;
  }
}
@media (max-width: 440px) {
  .bar {
    justify-content: center;
  }
  p {
    display: none;
  }
}
@media print {
  :host {
    display: none;
  }
}`;

/**
 * Room for the server bar at the end of Ember's main content, where its pages scroll, so that a page
 * taller than the window scrolls its last line, Ember's version, clear of the bar. A shorter one has
 * room already, its main content filling the window at the least.
 */
const ROOM_FOR_SERVER_BAR = "main#main-content { padding-bottom: calc(68px + env(safe-area-inset-bottom, 0px)) !important; }";

/** The page's server bar while it shows one: the host it names, and a way to take it away. */
let serverBar: { host: string; remove(): void } | null = null;

electron.ipcRenderer.on(SERVER_BAR, (_event, host: string | null) => {
  // The app says again once the page is ready, and has a body to draw the bar in.
  if (document.readyState === "loading" || host === (serverBar?.host ?? null)) return;
  serverBar?.remove();
  serverBar = host === null ? null : drawServerBar(host);
});

/**
 * Draws the server bar naming `host` at the end of the page, in a shadow root of its own, which the
 * page's styles leave alone, and makes room for it. Its button asks the app to show Add Site only as
 * someone clicks it, not as the page's own scripts do.
 */
function drawServerBar(host: string): { host: string; remove(): void } {
  const bar = document.createElement("ember-server-bar");
  const root = bar.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${SERVER_BAR_STYLE}</style><div class="bar" role="region" aria-label="Ember server"><p><span class="signing-in">Signing in to </span><strong></strong></p><button type="button">${SERVER_CONNECTION_ICON}Sign into a different server</button></div>`;
  root.querySelector("strong")!.textContent = host;
  root.querySelector("button")!.addEventListener("click", (event) => {
    if (event.isTrusted) electron.ipcRenderer.send(SHOW_ADD_SITE);
  });
  const room = document.createElement("style");
  room.textContent = ROOM_FOR_SERVER_BAR;
  document.head.append(room);
  document.body.append(bar);
  return {
    host,
    remove() {
      bar.remove();
      room.remove();
    },
  };
}

/** What a page that draws its own title bar says, as Ember's do (apps/web/index.html). */
const DRAWS_TITLE_BAR = 'meta[name="desktop-title-bar"][content="page"]';

/**
 * Where an older Ember server's workspace leaves out its top bar (`no-top-bar:` in apps/web's
 * index.css), putting its drawer's button in the window's top corner, under a handle there.
 */
const NARROW = "(width < 56.3125rem)";

/**
 * The title bar the preload draws, as tall as the window leaves its title bar to the page, which is
 * nothing but on a Mac, and in full screen there: a handle beside the window's buttons, or a bar across
 * the window's top in the system's colors for a title bar, as the handle becomes in a narrow window.
 */
const TITLE_BAR_STYLE = `
:host {
  position: fixed;
  inset: 0 0 auto;
  z-index: 2147483647;
  display: block;
  box-sizing: border-box;
  height: env(titlebar-area-height, 0px);
  app-region: drag;
  /* A line drawn inside the bar, which a bar of no height, as in full screen, leaves out. */
  box-shadow: inset 0 -1px #d6d6d6;
  background: #ececec;
}
@media (prefers-color-scheme: dark) {
  :host {
    box-shadow: inset 0 -1px #000000;
    background: #2c2c2c;
  }
}
@media not ${NARROW} {
  :host([data-title-bar="handle"]) {
    right: auto;
    width: env(titlebar-area-x, 0px);
    box-shadow: none;
    background: none;
  }
}
@media print {
  :host {
    display: none;
  }
}`;

/** Room for the bar across the window's top, which moves the page down below it. */
const ROOM_FOR_TITLE_BAR = "html { box-sizing: border-box !important; padding-top: env(titlebar-area-height, 0px) !important; }";

/**
 * Room for the handle where it's a bar, below which an older Ember's page fits: the body, the window's
 * height less the bar's, holds its drawer, dialogs and notices and the server bar, fixed to it, as a
 * transform makes them, while its app scrolls within it.
 */
const ROOM_FOR_HANDLE = `@media ${NARROW} {
  ${ROOM_FOR_TITLE_BAR}
  body { height: calc(100dvh - env(titlebar-area-height, 0px)) !important; overflow: hidden !important; transform: translate(0) !important; }
  #root { height: 100% !important; overflow: auto !important; }
  [data-frame] { height: 100% !important; }
}`;

electron.ipcRenderer.on(TITLE_BAR, (_event, titleBar: TitleBar) => {
  if (document.querySelector(DRAWS_TITLE_BAR) === null) drawTitleBar(titleBar);
});

/**
 * Draws `titleBar` over the page, in a shadow root of its own, which the page's styles leave alone, and
 * makes room for a bar, with style sheets made in script, which a page's Content Security Policy, as the
 * app's own pages and a sign-in's have, lets through where it would stop a `<style>`.
 */
function drawTitleBar(titleBar: TitleBar): void {
  const drawn = document.createElement("ember-title-bar");
  drawn.dataset.titleBar = titleBar;
  drawn.attachShadow({ mode: "open" }).adoptedStyleSheets = [styleSheetOf(TITLE_BAR_STYLE)];
  const room = titleBar === "bar" ? ROOM_FOR_TITLE_BAR : ROOM_FOR_HANDLE;
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, styleSheetOf(room)];
  // Beside the body, so that the body's transform leaves it fixed to the window.
  document.documentElement.append(drawn);
}

function styleSheetOf(css: string): CSSStyleSheet {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  return sheet;
}
