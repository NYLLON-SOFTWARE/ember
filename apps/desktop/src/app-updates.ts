import { app, dialog, Notification, type MenuItemConstructorOptions } from "electron";
import type { AppUpdater } from "electron-updater";
import fs from "node:fs";
import path from "node:path";

/** How long after the app starts it first looks for a new version, so as not to slow its start. */
const FIRST_LOOK = 30_000;
/** How often it looks again while it runs. */
const LOOK_EVERY = 4 * 60 * 60_000;

/** What the app uses of electron-updater's updater. */
export type Updater = Pick<AppUpdater, "autoDownload" | "autoInstallOnAppQuit" | "checkForUpdates" | "quitAndInstall" | "on">;

/** Where the app is in updating itself: looking for a new version, downloading one, or holding one to install. */
type UpdateState = "idle" | "looking" | "downloading" | "ready";

/**
 * Whether the app updates itself: whether it was packaged with the feed it updates from, app-update.yml,
 * as the Mac app published to Ember's downloads is (README.md#publishing-the-mac-app). Builds made to try
 * a change aren't.
 */
export function updatesItself(): boolean {
  return app.isPackaged && fs.existsSync(path.join(process.resourcesPath, "app-update.yml"));
}

/**
 * Keeps the app up to date from its feed. It looks for a new version a little after the app starts and every
 * few hours while it runs, downloads any it finds, and installs it as the app quits, or as soon as the
 * person restarts the app from the notification that says it's ready, or from the app's menu, whose item
 * also looks for one by hand.
 */
export class AppUpdates {
  readonly #updater: Updater;
  readonly #beforeRestart: () => void;
  readonly #listeners = new Set<() => void>();
  #state: UpdateState = "idle";
  /** Whether the person asked to look, so that what's found is told in a message box rather than a notification. */
  #asked = false;
  /** The notification that a version is ready, kept from the garbage collector, which would take its click with it. */
  #notification: Notification | null = null;

  /** `beforeRestart` lets the app's windows close, as a quit does, ahead of a restart to install. */
  constructor(updater: Updater, beforeRestart: () => void) {
    this.#updater = updater;
    this.#beforeRestart = beforeRestart;
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    updater.on("checking-for-update", () => this.#set("looking"));
    updater.on("update-not-available", () => {
      this.#set("idle");
      if (this.#answered()) void tell("Ember is up to date", `You have Ember ${app.getVersion()}, the latest version.`);
    });
    updater.on("update-available", ({ version }) => {
      this.#set("downloading");
      if (this.#asked) void tell(`Ember ${version} is downloading`, "Ember asks to restart once it's downloaded.");
    });
    updater.on("update-downloaded", ({ version }) => {
      this.#set("ready");
      if (this.#answered()) void this.#askToRestart(version);
      else this.#notifyReady(version);
    });
    updater.on("error", (error) => {
      const downloading = this.#state === "downloading";
      // Should looking again go wrong, the version downloaded already is still there to install.
      if (this.#state !== "ready") this.#set("idle");
      if (this.#answered()) void tell(downloading ? "Ember couldn't download the new version" : "Ember couldn't check for updates", `Try again later. ${firstLineOf(error)}`, "warning");
    });
  }

  /** Looks for a new version a little after now, then every few hours. */
  start(): void {
    setTimeout(() => {
      this.#look();
      setInterval(() => this.#look(), LOOK_EVERY);
    }, FIRST_LOOK);
  }

  /** The item in the app's menu: it looks for a new version by hand, or restarts the app to install the one downloaded. */
  menuItem(): MenuItemConstructorOptions {
    switch (this.#state) {
      case "idle":
        return { label: "Check for Updates…", click: () => this.lookByHand() };
      case "looking":
        return { label: "Checking for Updates…", enabled: false };
      case "downloading":
        return { label: "Downloading Update…", enabled: false };
      case "ready":
        return { label: "Restart to Update", click: () => this.restart() };
    }
  }

  /** Looks for a new version, as the person asked, to tell them what's found. */
  lookByHand(): void {
    if (this.#state !== "idle") return;
    this.#asked = true;
    this.#look();
  }

  /** Quits the app, installs the version downloaded, and opens the app again. */
  restart(): void {
    this.#beforeRestart();
    this.#updater.quitAndInstall();
  }

  /** Calls `listener` whenever what the app's menu shows of updates changes. */
  onChange(listener: () => void): void {
    this.#listeners.add(listener);
  }

  #look(): void {
    if (this.#state !== "idle") return;
    // What goes wrong, looking or downloading, comes as an error event too.
    this.#updater.checkForUpdates().then(
      (result) => result?.downloadPromise?.catch(() => {}),
      () => {},
    );
  }

  /** Whether the person asked to look, as they did until they're told what was found. */
  #answered(): boolean {
    const asked = this.#asked;
    this.#asked = false;
    return asked;
  }

  async #askToRestart(version: string): Promise<void> {
    const { response } = await dialog.showMessageBox({
      type: "info",
      message: `Ember ${version} is ready to install`,
      detail: "Restart Ember to install it now, or it installs as Ember next quits.",
      buttons: ["Restart Now", "Later"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) this.restart();
  }

  #notifyReady(version: string): void {
    if (!Notification.isSupported()) return;
    this.#notification = new Notification({ title: `Ember ${version} is ready to install`, body: "Click to restart Ember and install it, or it installs as Ember next quits." });
    this.#notification.on("click", () => this.restart());
    this.#notification.show();
  }

  #set(state: UpdateState): void {
    if (state === this.#state) return;
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
}

async function tell(message: string, detail: string, type: "info" | "warning" = "info"): Promise<void> {
  await dialog.showMessageBox({ type, message, detail, buttons: ["OK"] });
}

/** The first line of an error's message, as electron-updater's can go on to list a response's headers. */
function firstLineOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n", 1)[0]!.slice(0, 200);
}
