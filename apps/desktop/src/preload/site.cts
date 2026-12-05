// What a site's pages may ask of the app (site-bridge.ts): showing a notification, the count on the app's
// icon, and opening each notification the person clicks. The app takes them only from the site's own
// pages, not from a site a window passes through as someone signs in. And the server bar the app has it
// draw on the site's signed-out pages (server-bar.ts). Electron's sandbox runs preloads as CommonJS.
import electron = require("electron");
import type { SiteBridge } from "../site-bridge.ts";

// As in site-bridge.ts and server-bar.ts, which a sandboxed preload can't import.
const NOTIFY = "site:notify";
const SET_BADGE = "site:set-badge";
const OPEN = "site:open";
const SERVER_BAR = "site:server-bar";
const SHOW_ADD_SITE = "site:show-add-site";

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

/** Iconoir's server (7.12.1), as Ember's icons are Iconoir's. */
const SERVER_ICON = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
  <path d="M6 18.01L6.01 17.9989" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M6 6.01L6.01 5.99889" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M2 9.4V2.6C2 2.26863 2.26863 2 2.6 2H21.4C21.7314 2 22 2.26863 22 2.6V9.4C22 9.73137 21.7314 10 21.4 10H2.6C2.26863 10 2 9.73137 2 9.4Z"/>
  <path d="M2 21.4V14.6C2 14.2686 2.26863 14 2.6 14H21.4C21.7314 14 22 14.2686 22 14.6V21.4C22 21.7314 21.7314 22 21.4 22H2.6C2.26863 22 2 21.7314 2 21.4Z"/>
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
  root.innerHTML = `<style>${SERVER_BAR_STYLE}</style><div class="bar" role="region" aria-label="Ember server"><p><span class="signing-in">Signing in to </span><strong></strong></p><button type="button">${SERVER_ICON}Sign into a different server</button></div>`;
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
