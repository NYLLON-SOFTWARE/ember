import { app, dialog, type MenuItemConstructorOptions, type WebContents } from "electron";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Error reports go to NYLLON LLC's PostHog, from the copies of the app built with its project's key, as
// the Mac app published to Ember's downloads is (README.md#error-reports). They say what went wrong in
// the app, never where: no server's address, page, email address or message goes with them, and each
// copy is known only by a random id of its own. Anyone can turn them off from Help.

/** PostHog's US cloud, which takes events at /i/v0/e/ (posthog.com/docs/api/capture). */
const POSTHOG = "https://us.i.posthog.com/i/v0/e/";
/** How many reports a copy sends while it runs, so that a failure that repeats can't flood the project. */
const MOST_REPORTS = 25;
/** How long the same failure goes unreported again once it's been sent. */
const QUIET_FOR = 60 * 60_000;
/** Chromium's code for a load that something else stopped, such as another load, which is no failure. */
const ABORTED = -3;

/** What a copy keeps of error reports: its id, and whether they're off. */
interface Kept {
  id: string;
  off?: boolean;
}

/** Where a failure came from, which its report says. */
export type FailureSource = "main process" | "unhandled rejection" | "renderer" | "child process" | "page load" | "update";

/** A frame of a stack, as PostHog's error tracking takes it (posthog.com/docs/error-tracking/installation/manual). */
interface Frame {
  platform: "custom";
  lang: "javascript";
  function: string;
  filename?: string;
  lineno?: number;
  colno?: number;
  in_app: boolean;
}

/** What sending a report takes: fetch, or a stand-in in tests. */
export type Send = (url: string, init: RequestInit) => Promise<unknown>;

/**
 * The PostHog project key the app was packaged with, which the Desktop workflow gives the Mac app it
 * signs as `posthogKey` in its package.json, or null for every other build, which sends no reports.
 */
export function errorReportsKey(): string | null {
  if (!app.isPackaged) return null;
  try {
    const { posthogKey } = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), "package.json"), "utf8")) as { posthogKey?: unknown };
    return typeof posthogKey === "string" && posthogKey.startsWith("phc_") ? posthogKey : null;
  } catch {
    return null;
  }
}

/**
 * Reports what goes wrong in the app to PostHog as `$exception` events, while they're on: errors the
 * main process doesn't catch, renderers and other processes that crash, pages that don't load, and
 * updates that fail. What's kept, the copy's id and whether reports are off, is in `file`.
 */
export class ErrorReports {
  readonly #file: string;
  readonly #key: string;
  readonly #send: Send;
  #kept: Kept;
  #sent = 0;
  /** When each failure was last sent, by its fingerprint. */
  readonly #lastSent = new Map<string, number>();
  readonly #listeners = new Set<() => void>();

  constructor(file: string, key: string, send: Send = fetch) {
    this.#file = file;
    this.#key = key;
    this.#send = send;
    this.#kept = readKept(file);
  }

  get on(): boolean {
    return !this.#kept.off;
  }

  /** Turns reports on or off, as the item in Help does, keeping it for the next time the app opens. */
  turn(on: boolean): void {
    if (on === this.on) return;
    const kept = this.#keep({ id: this.#kept.id, ...(on ? {} : { off: true }) });
    for (const listener of this.#listeners) listener();
    if (!kept) {
      void dialog.showMessageBox({
        type: "warning",
        message: "Ember couldn't save this setting",
        detail: `Error reports are ${on ? "on" : "off"} until Ember quits, but go back to how they were when it next opens.`,
        buttons: ["OK"],
      });
    }
  }

  /** Calls `listener` whenever reports are turned on or off. */
  onChange(listener: () => void): void {
    this.#listeners.add(listener);
  }

  /** The item in Help that turns reports on and off. */
  menuItem(): MenuItemConstructorOptions {
    return { label: "Send Error Reports", type: "checkbox", checked: this.on, click: () => this.turn(!this.on) };
  }

  /** Listens for what goes wrong anywhere in the app, to report it. */
  listen(): void {
    // The monitor leaves Electron's own handler, which shows the error in a message box, as it is.
    process.on("uncaughtExceptionMonitor", (error, origin) => this.report(error, origin === "unhandledRejection" ? "unhandled rejection" : "main process", false));
    // Electron only warns of them, as this does too, so listening keeps the app running as it did.
    process.on("unhandledRejection", (reason) => {
      console.warn("Unhandled rejection:", reason);
      this.report(reason, "unhandled rejection", false);
    });
    app.on("render-process-gone", (_event, _contents, { reason, exitCode }) => {
      if (reason !== "clean-exit") this.report(failure("RendererGone", `The renderer process ended: ${reason} (exit code ${exitCode})`), "renderer", false);
    });
    app.on("child-process-gone", (_event, { type, reason, exitCode, name }) => {
      if (reason !== "clean-exit") this.report(failure("ChildProcessGone", `The ${name ?? type} process ended: ${reason} (exit code ${exitCode})`), "child process", false);
    });
    app.on("web-contents-created", (_event, contents) => this.#watchLoads(contents));
  }

  /** Reports `error`, where it came from, and whether the app caught it, unless reports are off, or it was reported lately, or too many have been. */
  report(error: unknown, source: FailureSource, handled = true): void {
    if (!this.on || this.#sent >= MOST_REPORTS) return;
    const exception = exceptionOf(error, handled);
    const fingerprint = `${source}:${exception.type}:${exception.value}`;
    const now = Date.now();
    if (now - (this.#lastSent.get(fingerprint) ?? -Infinity) < QUIET_FOR) return;
    this.#lastSent.set(fingerprint, now);
    this.#sent++;
    const body = {
      api_key: this.#key,
      event: "$exception",
      distinct_id: this.#kept.id,
      timestamp: new Date(now).toISOString(),
      properties: {
        $process_person_profile: false,
        $exception_list: [exception],
        $exception_level: "error",
        source,
        app_version: app.getVersion(),
        electron_version: process.versions.electron,
        $os: platformName(),
        os_version: os.release(),
        arch: process.arch,
      },
    };
    // A report that can't be sent is dropped: the app goes on without it.
    void this.#send(POSTHOG, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
  }

  /** Reports a page in `contents`, a window's, that doesn't load, by Chromium's code alone. */
  #watchLoads(contents: WebContents): void {
    contents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
      if (isMainFrame && code !== ABORTED) this.report(failure("PageLoadFailed", `${description} (${code})`), "page load");
    });
  }

  /** Keeps `kept`, for this run, and in the file for the next, answering whether the file has it. */
  #keep(kept: Kept): boolean {
    this.#kept = kept;
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      fs.writeFileSync(`${this.#file}.tmp`, JSON.stringify(kept));
      fs.renameSync(`${this.#file}.tmp`, this.#file);
      return true;
    } catch (error) {
      console.error("Could not keep the error reports' setting", error);
      return false;
    }
  }
}

/** What's kept in `file`, or a new id with reports on, kept, where there's nothing yet. */
function readKept(file: string): Kept {
  try {
    const kept = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Kept>;
    if (typeof kept.id === "string") return { id: kept.id, ...(kept.off === true ? { off: true } : {}) };
  } catch {
    // Nothing kept yet, or something unreadable, which a new id replaces.
  }
  const kept = { id: randomUUID() };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(kept));
  } catch {
    // Kept for this run alone.
  }
  return kept;
}

/** A failure that's no Error, such as a crash, named `type`. */
function failure(type: string, message: string): Error {
  const error = new Error(message);
  error.name = type;
  error.stack = undefined;
  return error;
}

/** `error` as an entry of PostHog's `$exception_list`, with nothing in it that says where. */
export function exceptionOf(error: unknown, handled: boolean) {
  const known = error instanceof Error;
  const frames = known && error.stack ? framesOf(error.stack) : [];
  return {
    type: known ? error.name : typeof error,
    value: scrubbed(known ? error.message : String(error)).slice(0, 1000),
    mechanism: { handled, synthetic: !known },
    ...(frames.length > 0 ? { stacktrace: { type: "raw" as const, frames } } : {}),
  };
}

/** A V8 stack's frames, the outermost first, as PostHog shows them, each file named within the app alone. */
export function framesOf(stack: string): Frame[] {
  const frames: Frame[] = [];
  for (const line of stack.split("\n")) {
    const match = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line);
    if (!match) continue;
    const [, name, file, line_, column] = match;
    const inApp = file!.includes("app.asar") || file!.includes(`${path.sep}dist${path.sep}`);
    frames.push({ platform: "custom", lang: "javascript", function: name ?? "<anonymous>", filename: fileNameOf(file!), lineno: Number(line_), colno: Number(column), in_app: inApp });
  }
  return frames.reverse();
}

/** `file` within the app's own files, or else its name alone, so that no path says whose computer it was. */
function fileNameOf(file: string): string {
  const withinApp = /app\.asar[/\\](.+)$/.exec(file);
  if (withinApp) return withinApp[1]!.replaceAll("\\", "/");
  return file.startsWith("node:") ? file : path.basename(file.replace(/^file:\/\//, ""));
}

/** `message` without what could say where it happened or whom to: addresses, email addresses, hosts, IP addresses and the home folder. */
export function scrubbed(message: string): string {
  // Only the first line: electron-updater's go on to list a response's headers, its cookies among them.
  const [firstLine = ""] = message.split("\n", 1);
  return firstLine
    .replaceAll(os.homedir(), "~")
    .replace(/\b(cookie|set-cookie|authorization|token|secret|password|api[_-]?key)(\s*[:=]\s*)(?:(?:bearer|basic)\s+)?[^\s,;]+/gi, "$1$2<redacted>")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>)]+/gi, "<address>")
    .replace(/[^\s'"<>@]+@[^\s'"<>@]+/g, "<email address>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "<ip address>")
    .replace(IPV6, (found) => (found.includes("::") || found.split(":").length >= 8 ? "<ip address>" : found))
    .replace(/\b(?:[a-z0-9-]+\.)+(?:[a-z]{2,63})(?::\d+)?\b/gi, (host) => (/\.(?:[cm]?[jt]sx?|json|html|css|node|asar)$/i.test(host) ? host : "<host>"));
}

/**
 * What might be an IPv6 address, bracketed with a port or not: hex groups and colons, at least three, which
 * `scrubbed` takes for one where it has `::` or all eight groups, rather than a time such as 10:30:00.
 */
const IPV6 = /(?<![\w:])\[?(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?:%\w+)?\]?(?::\d+)?(?![\w:])/gi;

/** The system's name as PostHog names it. */
function platformName(): string {
  return { darwin: "Mac OS X", win32: "Windows", linux: "Linux" }[process.platform as string] ?? process.platform;
}
