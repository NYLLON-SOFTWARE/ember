import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Electron's app, as far as error reports go: its events, and the package.json it was packaged with. */
const electron = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  const app = Object.assign(new EventEmitter(), { isPackaged: true, getVersion: () => "0.1.0", getAppPath: (): string => "" });
  return { app };
});

vi.mock("electron", () => ({ app: electron.app, dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) } }));

const { ErrorReports, errorReportsKey, exceptionOf, framesOf, scrubbed } = await import("./error-reports.ts");

const KEY = "phc_test";
let folder: string;
let file: string;
let sent: Array<{ url: string; body: Record<string, any> }>;
const send = async (url: string, init: RequestInit) => {
  sent.push({ url, body: JSON.parse(init.body as string) });
};

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "ember-error-reports-"));
  file = path.join(folder, "error-reports.json");
  sent = [];
});

afterEach(() => {
  fs.rmSync(folder, { recursive: true, force: true });
  electron.app.removeAllListeners();
  vi.useRealTimers();
});

describe("errorReportsKey", () => {
  it("is the key the app was packaged with, and none for a build without one", () => {
    electron.app.getAppPath = () => folder;
    fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "ember-desktop", posthogKey: KEY }));
    expect(errorReportsKey()).toBe(KEY);
    fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "ember-desktop" }));
    expect(errorReportsKey()).toBeNull();
  });
});

describe("ErrorReports", () => {
  it("sends an anonymous $exception to PostHog's US cloud, from the copy's own id", () => {
    const reports = new ErrorReports(file, KEY, send);
    reports.report(new TypeError("Cannot read properties of undefined"), "main process", false);
    expect(sent).toHaveLength(1);
    const [{ url, body }] = sent as [(typeof sent)[number]];
    expect(url).toBe("https://us.i.posthog.com/i/v0/e/");
    expect(body).toMatchObject({
      api_key: KEY,
      event: "$exception",
      distinct_id: JSON.parse(fs.readFileSync(file, "utf8")).id,
      properties: {
        $process_person_profile: false,
        $exception_level: "error",
        source: "main process",
        app_version: "0.1.0",
        $exception_list: [{ type: "TypeError", value: "Cannot read properties of undefined", mechanism: { handled: false, synthetic: false } }],
      },
    });
  });

  it("keeps the copy's id from one run to the next", () => {
    new ErrorReports(file, KEY, send).report(new Error("one"), "update");
    new ErrorReports(file, KEY, send).report(new Error("two"), "update");
    expect(sent[0]!.body.distinct_id).toBe(sent[1]!.body.distinct_id);
  });

  it("sends nothing once turned off, which it keeps for the next run, and sends again once turned on", () => {
    const reports = new ErrorReports(file, KEY, send);
    const changed = vi.fn();
    reports.onChange(changed);
    reports.turn(false);
    expect(changed).toHaveBeenCalledOnce();
    expect(reports.menuItem()).toMatchObject({ label: "Send Error Reports", type: "checkbox", checked: false });
    reports.report(new Error("off"), "update");
    const again = new ErrorReports(file, KEY, send);
    expect(again.on).toBe(false);
    again.report(new Error("still off"), "update");
    expect(sent).toEqual([]);
    again.turn(true);
    again.report(new Error("on"), "update");
    expect(sent).toHaveLength(1);
  });

  it("warns that turning them off won't last where the setting can't be saved", async () => {
    const { dialog } = await import("electron");
    const reports = new ErrorReports(file, KEY, send);
    fs.rmSync(folder, { recursive: true, force: true });
    fs.writeFileSync(folder, "");
    reports.turn(false);
    expect(reports.on).toBe(false);
    expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ type: "warning", message: "Ember couldn't save this setting" }));
    fs.rmSync(folder);
  });

  it("sends the same failure once an hour, and no more than 25 in a run", () => {
    vi.useFakeTimers();
    const reports = new ErrorReports(file, KEY, send);
    reports.report(new Error("again"), "update");
    reports.report(new Error("again"), "update");
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(60 * 60_000);
    reports.report(new Error("again"), "update");
    expect(sent).toHaveLength(2);
    for (let index = 0; index < 30; index++) reports.report(new Error(`failure ${index}`), "update");
    expect(sent).toHaveLength(25);
  });

  it("reports a page that doesn't load by Chromium's code, without its address, and not one another load stopped", () => {
    const reports = new ErrorReports(file, KEY, send);
    reports.listen();
    const contents = new EventEmitter();
    electron.app.emit("web-contents-created", {}, contents);
    contents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://chat.example.com/", true);
    contents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://chat.example.com/", false);
    contents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://chat.example.com/", true);
    expect(sent.map(({ body }) => body.properties.$exception_list[0])).toEqual([
      { type: "PageLoadFailed", value: "ERR_NAME_NOT_RESOLVED (-105)", mechanism: { handled: true, synthetic: false } },
    ]);
    expect(JSON.stringify(sent)).not.toContain("chat.example.com");
  });

  it("reports a renderer that crashes, and not one that ended as it should", () => {
    new ErrorReports(file, KEY, send).listen();
    electron.app.emit("render-process-gone", {}, {}, { reason: "clean-exit", exitCode: 0 });
    electron.app.emit("render-process-gone", {}, {}, { reason: "oom", exitCode: -1 });
    expect(sent.map(({ body }) => [body.properties.source, body.properties.$exception_list[0].value])).toEqual([["renderer", "The renderer process ended: oom (exit code -1)"]]);
  });
});

describe("scrubbed", () => {
  it("leaves out addresses, email addresses, hosts, IP addresses and the home folder", () => {
    expect(scrubbed(`fetch https://chat.example.com/api/session?x=1 failed`)).toBe("fetch <address> failed");
    expect(scrubbed("getaddrinfo ENOTFOUND chat.example.com")).toBe("getaddrinfo ENOTFOUND <host>");
    expect(scrubbed("connect ECONNREFUSED 203.0.113.7:443")).toBe("connect ECONNREFUSED <ip address>");
    expect(scrubbed("no account for ada@example.com")).toBe("no account for <email address>");
    expect(scrubbed(`ENOENT: ${path.join(os.homedir(), "Library", "x.json")}`)).toBe(`ENOENT: ${path.join("~", "Library", "x.json")}`);
  });

  it("leaves out IPv6 addresses, bracketed with a port or not, but not times", () => {
    expect(scrubbed("connect ECONNREFUSED 2001:db8::1")).toBe("connect ECONNREFUSED <ip address>");
    expect(scrubbed("connect ECONNREFUSED ::1:443")).toBe("connect ECONNREFUSED <ip address>");
    expect(scrubbed("connect ECONNREFUSED [2001:db8::1]:443")).toBe("connect ECONNREFUSED <ip address>");
    expect(scrubbed("at fe80:0:0:0:200:f8ff:fe21:67cf")).toBe("at <ip address>");
    expect(scrubbed("timed out at 10:30:00")).toBe("timed out at 10:30:00");
  });

  it("keeps only the first line, without the headers electron-updater lists after it, and redacts credentials", () => {
    const message = 'HttpError: 403 Forbidden\n"method: GET url: https://update.nyllon.com/ember/mac/latest-mac.yml"\nHeaders: {\n  "set-cookie": "session=SECRET"\n}';
    expect(scrubbed(message)).toBe("HttpError: 403 Forbidden");
    expect(scrubbed("refused: Authorization: Bearer abc123, token=xyz")).toBe("refused: Authorization: <redacted>, token=<redacted>");
  });

  it("keeps the app's own file names", () => {
    expect(scrubbed("Cannot find module main.js or sites.json")).toBe("Cannot find module main.js or sites.json");
  });
});

describe("framesOf", () => {
  it("lists a stack's frames outermost first, naming files within the app alone", () => {
    const stack = [
      "TypeError: nope",
      "    at Sites.add (/Applications/Ember.app/Contents/Resources/app.asar/dist/main.js:12:34)",
      "    at /Users/someone/elsewhere/thing.js:1:2",
      "    at node:internal/process/task_queues:95:5",
    ].join("\n");
    expect(framesOf(stack)).toEqual([
      { platform: "custom", lang: "javascript", function: "<anonymous>", filename: "node:internal/process/task_queues", lineno: 95, colno: 5, in_app: false },
      { platform: "custom", lang: "javascript", function: "<anonymous>", filename: "thing.js", lineno: 1, colno: 2, in_app: false },
      { platform: "custom", lang: "javascript", function: "Sites.add", filename: "dist/main.js", lineno: 12, colno: 34, in_app: true },
    ]);
  });

  it("goes with an exception, whose message is scrubbed", () => {
    const error = new Error("down: https://chat.example.com/");
    expect(exceptionOf(error, true)).toMatchObject({ type: "Error", value: "down: <address>", stacktrace: { type: "raw" } });
    expect(exceptionOf("a string", true)).toEqual({ type: "string", value: "a string", mechanism: { handled: true, synthetic: true } });
  });
});
