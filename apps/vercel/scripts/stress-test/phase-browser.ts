import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RoomId } from "@ember/protocol";
import type { Session } from "./client.ts";
import { createSolidPng } from "./fixtures.ts";
import { assert, type CheckRunner } from "./stats.ts";

interface PlaywrightModule {
  chromium: {
    launch(options?: { headless?: boolean }): Promise<PlaywrightBrowser>;
  };
}

interface PlaywrightBrowser {
  newContext(options?: { viewport?: { width: number; height: number } }): Promise<PlaywrightContext>;
  close(): Promise<void>;
}

interface PlaywrightContext {
  addCookies(cookies: Array<{ name: string; value: string; url: string; httpOnly?: boolean; secure?: boolean }>): Promise<void>;
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
}

interface PlaywrightPage {
  on(event: "console", listener: (msg: { type(): string; text(): string }) => void): void;
  on(event: "pageerror", listener: (err: Error) => void): void;
  goto(url: string, options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<unknown>;
  locator(selector: string): PlaywrightLocator;
  getByText(text: string | RegExp): PlaywrightLocator;
  waitForTimeout(ms: number): Promise<void>;
}

interface PlaywrightLocator {
  first(): PlaywrightLocator;
  waitFor(options?: { state?: "visible" | "attached"; timeout?: number }): Promise<void>;
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  press(key: string): Promise<void>;
  setInputFiles(files: { name: string; mimeType: string; buffer: Buffer }): Promise<void>;
}

async function loadPlaywright(): Promise<PlaywrightModule | null> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../../../e2e/package.json"),
    path.resolve(here, "../../package.json"),
  ];
  for (const pkgPath of candidates) {
    try {
      const req = createRequire(pkgPath);
      return req("playwright") as PlaywrightModule;
    } catch {
      // Try next resolution root
    }
  }
  return null;
}

function parseSessionCookie(cookieHeader: string): { name: string; value: string } {
  const eq = cookieHeader.indexOf("=");
  if (eq <= 0) throw new Error(`Invalid session cookie: ${cookieHeader}`);
  return { name: cookieHeader.slice(0, eq), value: cookieHeader.slice(eq + 1) };
}

/**
 * Optional Phase 4 real-browser verification against the live Vercel URL using Playwright.
 * Confirms SPA rendering, live two-browser WebSocket delivery, direct-to-Private-Blob upload
 * under real browser CSP `connect-src`, and zero console/page/CSP errors.
 */
export async function runBrowserPass(
  origin: string,
  runner: CheckRunner,
  options: {
    readonly roomId: RoomId;
    readonly userA: Session;
    readonly userB: Session;
    readonly tag: string;
  },
): Promise<void> {
  const pw = await loadPlaywright();
  if (!pw) {
    runner.skip(
      "Phase 4",
      "Browser (Playwright)",
      "Real Chromium UI, CSP connect-src Blob upload & two-tab live WS",
      "Playwright not installed (run `pnpm --filter @ember/e2e exec playwright install chromium`)",
    );
    return;
  }

  const browser = await pw.chromium.launch({ headless: true });
  try {
    await runner.check(
      "Phase 4",
      "Browser (Playwright)",
      "Two-browser live message delivery, browser direct-Blob upload under CSP, zero console/page errors",
      async () => {
        const errors: string[] = [];
        const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });

        try {
          const cookieA = parseSessionCookie(options.userA.cookie);
          const cookieB = parseSessionCookie(options.userB.cookie);
          const isHttps = origin.startsWith("https://");
          await ctxA.addCookies([{ ...cookieA, url: origin, httpOnly: true, secure: isHttps }]);
          await ctxB.addCookies([{ ...cookieB, url: origin, httpOnly: true, secure: isHttps }]);

          const pageA = await ctxA.newPage();
          const pageB = await ctxB.newPage();

          const attachListeners = (label: string, page: PlaywrightPage) => {
            page.on("pageerror", (err) => errors.push(`${label} pageerror: ${err.message}`));
            page.on("console", (msg) => {
              if (msg.type() === "error") {
                errors.push(`${label} console.error: ${msg.text()}`);
              }
            });
          };
          attachListeners("userA", pageA);
          attachListeners("userB", pageB);

          const roomUrl = `${origin}/rooms/${encodeURIComponent(options.roomId)}`;
          await Promise.all([
            pageA.goto(roomUrl, { waitUntil: "domcontentloaded", timeout: 30_000 }),
            pageB.goto(roomUrl, { waitUntil: "domcontentloaded", timeout: 30_000 }),
          ]);

          // Wait for composer to mount in both tabs
          const composerA = pageA.locator('[contenteditable="true"], textarea').first();
          await composerA.waitFor({ state: "visible", timeout: 25_000 });
          await pageB.locator('[contenteditable="true"], textarea').first().waitFor({ state: "visible", timeout: 25_000 });

          // Type & send live message from Browser A -> verify Browser B renders it live
          const liveText = `Playwright live WS check ${options.tag}`;
          await composerA.click();
          await composerA.fill(liveText);
          await composerA.press("Enter");
          await pageB.getByText(liveText).first().waitFor({ state: "visible", timeout: 20_000 });

          // Upload a real PNG through the browser file input (proves browser CSP connect-src allows direct Blob PUT!)
          const fileInput = pageA.locator('input[type="file"]').first();
          const pngBuf = Buffer.from(createSolidPng(120, 90, 240, 120, 40));
          const fileName = `browser-csp-${options.tag}.png`;
          await fileInput.setInputFiles({
            name: fileName,
            mimeType: "image/png",
            buffer: pngBuf,
          });
          // Wait for uploaded image message to appear in Browser B
          await pageB.locator(`img[alt*="${fileName}"], a:has-text("${fileName}")`).first().waitFor({
            state: "visible",
            timeout: 25_000,
          });

          await pageA.waitForTimeout(500);
          assert(errors.length === 0, `Browser errors observed: ${errors.join(" | ")}`);
          return "2-browser live WS + direct Blob PUT under real CSP passed with 0 errors";
        } finally {
          await ctxA.close();
          await ctxB.close();
        }
      },
    );
  } finally {
    await browser.close();
  }
}
