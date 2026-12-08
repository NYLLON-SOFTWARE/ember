import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { initVercelSpeedInsights } from "./client.ts";
import {
  isLocalhostHostname,
  sanitizeSpeedInsightsEvent,
  speedInsightsRoute,
} from "./route.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_ENTRY = path.join(HERE, "client.ts");
const BUILD_DAEMON_URL = pathToFileURL(path.resolve(HERE, "../../scripts/build-daemon.mjs")).href;

describe("Vercel Speed Insights", () => {
  it("normalizes dynamic Ember routes to low-cardinality templates", () => {
    expect(speedInsightsRoute("/")).toBe("/");
    expect(speedInsightsRoute("/rooms")).toBe("/rooms");
    expect(speedInsightsRoute("/rooms/00mxf8mzheuth0ay")).toBe("/rooms/[roomId]");
    expect(speedInsightsRoute("/rooms/00mxf8mzheuth0ay/@msg123")).toBe("/rooms/[roomId]/@[messageId]");
    expect(speedInsightsRoute("/rooms/00mxf8mzheuth0ay/messages/msg123")).toBe(
      "/rooms/[roomId]/messages/[messageId]",
    );
    expect(speedInsightsRoute("/rooms/00mxf8mzheuth0ay/threads/t1")).toBe(
      "/rooms/[roomId]/threads/[threadId]",
    );
    expect(speedInsightsRoute("/rooms/00mxf8mzheuth0ay/threads/t1/@r2")).toBe(
      "/rooms/[roomId]/threads/[threadId]/@[replyId]",
    );
    expect(speedInsightsRoute("/rooms/00mxf8mzheuth0ay/hang")).toBe("/rooms/[roomId]/hang");
    expect(speedInsightsRoute("/rooms/00mxf8mzheuth0ay/huddle")).toBe("/rooms/[roomId]/hang");
    expect(speedInsightsRoute("/rooms/opens/r1/edit")).toBe("/rooms/[access]/[roomId]/edit");
    expect(speedInsightsRoute("/rooms/directs/d1/edit")).toBe("/rooms/directs/[roomId]/edit");
    expect(speedInsightsRoute("/account/edit")).toBe("/account/edit");
    expect(speedInsightsRoute("/account/bots/b1/edit")).toBe("/account/bots/[userId]/edit");
    expect(speedInsightsRoute("/account/agents/a1/edit")).toBe("/account/agents/[agentId]/edit");
    expect(speedInsightsRoute("/account/apps/app1/edit")).toBe("/account/apps/[appId]/edit");
    expect(speedInsightsRoute("/users/me/profile")).toBe("/users/[userId]/profile");
    expect(speedInsightsRoute("/users/u42")).toBe("/users/[userId]");
    expect(speedInsightsRoute("/searches")).toBe("/searches");
    expect(speedInsightsRoute("/hangs")).toBe("/hangs");
    expect(speedInsightsRoute("/threads")).toBe("/threads");
    expect(speedInsightsRoute("/session/new")).toBe("/session/new");
    expect(speedInsightsRoute("/join/secret-join-code")).toBe("/join/[code]");
    expect(speedInsightsRoute("/join/invitation")).toBe("/join/invitation");
    expect(speedInsightsRoute("/join/email")).toBe("/join/email");
    expect(speedInsightsRoute("/session/transfers/secret-token")).toBe("/session/transfers/[token]");
    expect(speedInsightsRoute("/password_reset/secret-reset")).toBe("/password_reset/[token]");
  });

  it("redacts query strings, hashes, and secret path tokens in beforeSend", () => {
    expect(
      sanitizeSpeedInsightsEvent({
        type: "vital",
        url: "https://chat.example.com/searches?q=confidential+salary#top",
      }),
    ).toEqual({
      type: "vital",
      url: "https://chat.example.com/searches",
      route: "/searches",
    });

    expect(
      sanitizeSpeedInsightsEvent({
        type: "vital",
        url: "https://chat.example.com/oauth/authorize?client_id=1&state=secret",
      }),
    ).toEqual({
      type: "vital",
      url: "https://chat.example.com/oauth/authorize",
      route: "/oauth/authorize",
    });

    expect(
      sanitizeSpeedInsightsEvent({
        type: "vital",
        url: "https://chat.example.com/join/abc-secret-code?ref=email",
      }),
    ).toEqual({
      type: "vital",
      url: "https://chat.example.com/join/[code]",
      route: "/join/[code]",
    });

    expect(
      sanitizeSpeedInsightsEvent({
        type: "vital",
        url: "https://chat.example.com/join/email?token=abc",
      }),
    ).toEqual({
      type: "vital",
      url: "https://chat.example.com/join/email",
      route: "/join/email",
    });
  });

  it("skips localhost and loopback hostnames", () => {
    expect(isLocalhostHostname("localhost")).toBe(true);
    expect(isLocalhostHostname("127.0.0.1")).toBe(true);
    expect(isLocalhostHostname("::1")).toBe(true);
    expect(isLocalhostHostname("[::1]")).toBe(true);
    expect(isLocalhostHostname("app.localhost")).toBe(true);
    expect(isLocalhostHostname("ember-delete.vercel.app")).toBe(false);
    expect(isLocalhostHostname("chat.example.com")).toBe(false);
  });

  it("injects module script tag idempotently before </body> via build-daemon.mjs without affecting inline scripts", async () => {
    const mod = (await import(/* @vite-ignore */ BUILD_DAEMON_URL)) as {
      injectSpeedInsightsTag: (html: string, scriptPath: string) => string;
    };
    const html = `<!doctype html><html><head><script>console.log(1)</script></head><body><div id="root"></div></body></html>`;
    const once = mod.injectSpeedInsightsTag(html, "/assets/vercel-speed-insights-a1b2c3d4.js");
    expect(once).toContain(
      '<script type="module" src="/assets/vercel-speed-insights-a1b2c3d4.js"></script>\n  </body>',
    );
    expect(mod.injectSpeedInsightsTag(once, "/assets/vercel-speed-insights-a1b2c3d4.js")).toBe(once);
  });

  it("initializes Speed Insights on production hosts, forwards Resilient Intake config, and tracks History API routes", () => {
    const localInjectCalls: unknown[] = [];
    expect(
      initVercelSpeedInsights({
        browserGlobal: {
          location: { hostname: "127.0.0.1", pathname: "/rooms/r1" },
        },
        inject: (...args) => {
          localInjectCalls.push(args);
          return { setRoute: () => {} };
        },
      }),
    ).toBe(false);
    expect(localInjectCalls).toHaveLength(0);

    const routeUpdates: Array<string | null> = [];
    const listeners = new Map<string, Array<() => void>>();
    const location = { hostname: "ember-delete.vercel.app", pathname: "/rooms/r123" };
    const history = {
      pushState(_data: unknown, _unused: string, url?: string | URL | null) {
        if (typeof url === "string") location.pathname = new URL(url, "https://ember-delete.vercel.app").pathname;
      },
      replaceState(_data: unknown, _unused: string, url?: string | URL | null) {
        if (typeof url === "string") location.pathname = new URL(url, "https://ember-delete.vercel.app").pathname;
      },
    };
    const browserGlobal = {
      location,
      history,
      addEventListener(type: string, fn: () => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    };

    const seenInit: Array<{ props: unknown; conf: string | undefined }> = [];
    const conf = JSON.stringify({
      speedInsights: { scriptSrc: "/_si-abc/script.js", endpoint: "/_si-abc/vitals" },
    });

    const installed = initVercelSpeedInsights({
      browserGlobal,
      observabilityConfig: conf,
      inject: (props, confString) => {
        seenInit.push({ props, conf: confString });
        return {
          setRoute: (route) => {
            routeUpdates.push(route);
          },
        };
      },
    });
    expect(installed).toBe(true);
    // Second call on the same window is a no-op (prevents double-wrapping history).
    expect(initVercelSpeedInsights({ browserGlobal })).toBe(false);

    expect(seenInit).toHaveLength(1);
    expect(seenInit[0]?.conf).toBe(conf);
    expect(seenInit[0]?.props).toMatchObject({
      framework: "vite",
      route: "/rooms/[roomId]",
    });

    history.pushState(null, "", "/rooms/r999/threads/m456");
    history.replaceState(null, "", "/searches?q=secret");
    location.pathname = "/users/u77";
    for (const fn of listeners.get("popstate") ?? []) fn();

    expect(routeUpdates).toEqual(["/rooms/[roomId]/threads/[threadId]", "/searches", "/users/[userId]"]);
  });

  it("bundles cleanly for browser production and injects same-origin script with Resilient Intake support", async () => {
    const runBundle = async (observabilityConfig: string) => {
      const result = await build({
        entryPoints: [CLIENT_ENTRY],
        bundle: true,
        platform: "browser",
        target: "es2022",
        format: "iife",
        minify: true,
        write: false,
        define: {
          "process.env.NODE_ENV": '"production"',
          __VERCEL_OBSERVABILITY_CLIENT_CONFIG__: JSON.stringify(observabilityConfig),
        },
      });
      const code = Buffer.from(result.outputFiles[0]!.contents).toString("utf8");
      const appended: Array<{ src: string; defer: boolean; dataset: Record<string, string | undefined> }> = [];
      const location = { hostname: "ember-delete.vercel.app", pathname: "/rooms/r42" };
      const fakeGlobal: Record<string, unknown> = {
        URL,
        location,
        history: {
          pushState(_d: unknown, _u: string, url?: string) {
            if (url) location.pathname = new URL(url, "https://ember-delete.vercel.app").pathname;
          },
          replaceState(_d: unknown, _u: string, url?: string) {
            if (url) location.pathname = new URL(url, "https://ember-delete.vercel.app").pathname;
          },
        },
        addEventListener() {},
        document: {
          head: {
            querySelector: () => null,
            appendChild: (el: { src: string; defer: boolean; dataset: Record<string, string | undefined> }) => {
              appended.push(el);
            },
          },
          createElement: () => ({ src: "", defer: false, dataset: {} }),
        },
      };
      fakeGlobal["window"] = fakeGlobal;
      const fn = new Function(
        "window",
        "document",
        "location",
        "history",
        "globalThis",
        code,
      );
      fn(fakeGlobal, fakeGlobal["document"], location, fakeGlobal["history"], fakeGlobal);
      return { appended, location, history: fakeGlobal["history"] as { pushState: (d: unknown, u: string, url: string) => void } };
    };

    // Default Vercel deployment (no Resilient Intake override) -> same-origin /_vercel/speed-insights/script.js
    const defaultRun = await runBundle("");
    expect(defaultRun.appended).toHaveLength(1);
    expect(defaultRun.appended[0]?.src).toBe("/_vercel/speed-insights/script.js");
    expect(defaultRun.appended[0]?.defer).toBe(true);
    expect(defaultRun.appended[0]?.dataset["route"]).toBe("/rooms/[roomId]");
    expect(defaultRun.appended[0]?.src).not.toContain("va.vercel-scripts.com");

    defaultRun.history.pushState(null, "", "/rooms/r42/threads/m99");
    expect(defaultRun.appended[0]?.dataset["route"]).toBe("/rooms/[roomId]/threads/[threadId]");

    // With Vercel build-time Resilient Intake config -> same-origin custom intake path
    const conf = JSON.stringify({
      speedInsights: { scriptSrc: "/_intake/script.js", endpoint: "/_intake/vitals" },
    });
    const intakeRun = await runBundle(conf);
    expect(intakeRun.appended).toHaveLength(1);
    expect(intakeRun.appended[0]?.src).toBe("/_intake/script.js");
    expect(intakeRun.appended[0]?.dataset["endpoint"]).toBe("/_intake/vitals");
  });
});
