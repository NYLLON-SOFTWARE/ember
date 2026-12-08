import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RoomId } from "@ember/protocol";
import type { Session } from "./client.ts";
import { createSolidPng } from "./fixtures.ts";
import { assert, roundMs, summarizeLatency, type BrowserUnderLoadMetrics, type CheckRunner } from "./stats.ts";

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
  evaluate<R>(fn: string | (() => R)): Promise<R>;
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

export interface BrowserObserverOptions {
  readonly roomId: RoomId;
  readonly userA: Session;
  readonly userB: Session;
  readonly tag: string;
}

export interface LiveBrowserObserver {
  /** Sends a live composer message & uploads a PNG via `<input type="file">` while the room is active. */
  verifyLiveActions(): Promise<{ liveSendReceiveMs: number; browserDirectUploadMs: number }>;
  /** Confirms the burst tail rendered in Browser B, stops rAF monitoring, and asserts 0 browser errors. */
  finalizeAndVerify(expectedTailText?: string): Promise<BrowserUnderLoadMetrics>;
  close(): Promise<void>;
}

async function loadPlaywright(): Promise<PlaywrightModule | null> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../../../e2e/package.json"),
    path.resolve(here, "../../package.json"),
  ];
  const moduleNames = ["@playwright/test", "playwright"];
  for (const pkgPath of candidates) {
    let req: NodeRequire;
    try {
      req = createRequire(pkgPath);
    } catch {
      continue;
    }
    for (const modName of moduleNames) {
      try {
        return req(modName) as PlaywrightModule;
      } catch {
        // Try next module / resolution root
      }
    }
  }
  return null;
}

function parseSessionCookie(cookieHeader: string): { name: string; value: string } {
  const eq = cookieHeader.indexOf("=");
  if (eq <= 0) throw new Error(`Invalid session cookie: ${cookieHeader}`);
  return { name: cookieHeader.slice(0, eq), value: cookieHeader.slice(eq + 1) };
}

const START_RAF_MONITOR_SCRIPT = `(() => {
  const gaps = [];
  let active = true;
  let last = performance.now();
  function tick(now) {
    if (!active) return;
    gaps.push(now - last);
    last = now;
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
  window.__emberStressRaf = {
    stop() {
      active = false;
      return gaps;
    }
  };
})()`;

const STOP_RAF_MONITOR_SCRIPT = `(() => {
  return window.__emberStressRaf ? window.__emberStressRaf.stop() : [];
})()`;

/**
 * Launches two real headless Chromium tabs (`userA` and `userB`) inside `options.roomId` and starts a
 * `requestAnimationFrame` smoothness monitor in Browser B so it can run *concurrently* during Phase 3's
 * multi-user fanout storm. Returns `null` if Playwright is not installed.
 */
export async function openLiveBrowserObserver(
  origin: string,
  options: BrowserObserverOptions,
): Promise<LiveBrowserObserver | null> {
  const pw = await loadPlaywright();
  if (!pw) return null;

  const browser = await pw.chromium.launch({ headless: true });
  let ctxA: PlaywrightContext | null = null;
  let ctxB: PlaywrightContext | null = null;

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let liveSendReceiveMs = 0;
  let browserDirectUploadMs = 0;

  try {
    ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });

    const cookieA = parseSessionCookie(options.userA.cookie);
    const cookieB = parseSessionCookie(options.userB.cookie);
    const isHttps = origin.startsWith("https://");
    await ctxA.addCookies([{ ...cookieA, url: origin, httpOnly: true, secure: isHttps }]);
    await ctxB.addCookies([{ ...cookieB, url: origin, httpOnly: true, secure: isHttps }]);

    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    const attachListeners = (label: string, page: PlaywrightPage) => {
      page.on("pageerror", (err) => pageErrors.push(`${label} pageerror: ${err.message}`));
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          consoleErrors.push(`${label} console.error: ${msg.text()}`);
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

    const composerSelector = '[data-lexical-editor][contenteditable="true"]';
    const composerA = pageA.locator(composerSelector).first();
    await Promise.all([
      pageA.locator('[role="log"]:not([aria-busy])').first().waitFor({ state: "visible", timeout: 25_000 }),
      pageB.locator('[role="log"]:not([aria-busy])').first().waitFor({ state: "visible", timeout: 25_000 }),
      composerA.waitFor({ state: "visible", timeout: 25_000 }),
      pageB.locator(composerSelector).first().waitFor({ state: "visible", timeout: 25_000 }),
    ]);

    // Start measuring real UI main-thread frame smoothness in Browser B while load hits the room
    await pageB.evaluate(START_RAF_MONITOR_SCRIPT);

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await ctxA?.close().catch(() => {});
      await ctxB?.close().catch(() => {});
      await browser.close().catch(() => {});
    };

    return {
      async verifyLiveActions() {
        // 1. Live composer message from Browser A -> rendered in Browser B under load
        const liveText = `Playwright live WS under load ${options.tag}`;
        const sendStart = performance.now();
        await composerA.fill(liveText);
        await composerA.press("Enter");
        await pageB.getByText(liveText).first().waitFor({ state: "visible", timeout: 25_000 });
        liveSendReceiveMs = roundMs(performance.now() - sendStart);

        // 2. Real browser file upload (proves CSP connect-src allows direct Blob PUT under load)
        const fileInput = pageA.locator('form.composer input[type="file"]').first();
        const pngBuf = Buffer.from(createSolidPng(120, 90, 240, 120, 40));
        const fileName = `browser-csp-${options.tag}.png`;
        const upStart = performance.now();
        await fileInput.setInputFiles({
          name: fileName,
          mimeType: "image/png",
          buffer: pngBuf,
        });
        // Wait for file chip to stage, then click Send Message to trigger direct Blob upload.
        await pageA.locator(`button[aria-label="Remove ${fileName}"]`).first().waitFor({
          state: "visible",
          timeout: 10_000,
        });
        await pageA.locator('form.composer button[type="submit"]').first().click();
        await pageB
          .locator(`a[aria-label="Download ${fileName}"], img[alt*="${fileName}"]`)
          .first()
          .waitFor({
            state: "visible",
            timeout: 30_000,
          });
        browserDirectUploadMs = roundMs(performance.now() - upStart);

        return { liveSendReceiveMs, browserDirectUploadMs };
      },

      async finalizeAndVerify(expectedTailText?: string): Promise<BrowserUnderLoadMetrics> {
        let burstTailRendered = true;
        if (expectedTailText) {
          try {
            await pageB.getByText(expectedTailText).first().waitFor({ state: "visible", timeout: 25_000 });
          } catch {
            burstTailRendered = false;
          }
        }
        await pageA.waitForTimeout(400);

        const gaps = (await pageB.evaluate<number[]>(STOP_RAF_MONITOR_SCRIPT)) ?? [];
        const rafSummary = summarizeLatency(gaps);

        const metrics: BrowserUnderLoadMetrics = {
          consoleErrors: consoleErrors.length,
          pageErrors: pageErrors.length,
          maxFrameGapMs: rafSummary?.maxMs ?? 0,
          p95FrameGapMs: rafSummary?.p95Ms ?? 0,
          frameSamples: gaps.length,
          liveSendReceiveMs,
          browserDirectUploadMs,
          burstTailRendered,
        };

        assert(
          burstTailRendered,
          `Browser B did not render fanout burst tail marker "${expectedTailText ?? ""}"`,
        );
        assert(
          consoleErrors.length === 0 && pageErrors.length === 0,
          `Browser errors observed: ${[...consoleErrors, ...pageErrors].join(" | ")}`,
        );
        return metrics;
      },

      close,
    };
  } catch (err) {
    await ctxA?.close().catch(() => {});
    await ctxB?.close().catch(() => {});
    await browser.close().catch(() => {});
    throw err;
  }
}

/**
 * Standalone Phase 4 real-browser check (used when `--browser` is combined with `--skip-load`).
 */
export async function runBrowserPass(
  origin: string,
  runner: CheckRunner,
  options: BrowserObserverOptions,
): Promise<void> {
  const observer = await openLiveBrowserObserver(origin, options);
  if (!observer) {
    runner.skip(
      "Phase 4",
      "Browser (Playwright)",
      "Real Chromium UI, CSP connect-src Blob upload & two-tab live WS",
      "Playwright not installed (run `pnpm --filter @ember/e2e exec playwright install chromium`)",
    );
    return;
  }

  try {
    await runner.check(
      "Phase 4",
      "Browser (Playwright)",
      "Two-browser live message delivery, browser direct-Blob upload under CSP, zero console/page errors",
      async () => {
        await observer.verifyLiveActions();
        const metrics = await observer.finalizeAndVerify();
        return `send->render=${metrics.liveSendReceiveMs}ms, directBlobPUT=${metrics.browserDirectUploadMs}ms, rAF p95=${metrics.p95FrameGapMs}ms, 0 errors`;
      },
    );
  } finally {
    await observer.close();
  }
}
