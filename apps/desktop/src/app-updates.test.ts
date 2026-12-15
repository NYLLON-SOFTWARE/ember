import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Updater } from "./app-updates.ts";

/** Electron's app, message boxes and notifications, as far as updates go. */
const electron = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  class FakeNotification extends EventEmitter {
    static isSupported = () => true;
    readonly options: { title: string; body: string };
    shown = false;
    constructor(options: { title: string; body: string }) {
      super();
      this.options = options;
      electron.notifications.push(this);
    }
    show() {
      this.shown = true;
    }
  }
  const electron = {
    FakeNotification,
    notifications: [] as InstanceType<typeof FakeNotification>[],
    app: { isPackaged: true, getVersion: () => "0.2.0" },
    /** The message boxes shown, and the button the person picks in each. */
    boxes: [] as { type: string; message: string; detail: string; buttons: string[] }[],
    picked: 0,
  };
  return electron;
});

vi.mock("electron", () => ({
  app: electron.app,
  Notification: electron.FakeNotification,
  dialog: {
    showMessageBox: async (options: (typeof electron.boxes)[number]) => {
      electron.boxes.push(options);
      return { response: electron.picked };
    },
  },
}));

const { AppUpdates, updatesItself } = await import("./app-updates.ts");

/** electron-updater's updater, which says what it finds as it's told to here. */
function fakeUpdater() {
  return Object.assign(new EventEmitter(), {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    checkForUpdates: vi.fn(async () => null),
    quitAndInstall: vi.fn(),
  });
}

let updater: ReturnType<typeof fakeUpdater>;
let updates: InstanceType<typeof AppUpdates>;

beforeEach(() => {
  electron.notifications.length = 0;
  electron.boxes.length = 0;
  electron.picked = 0;
  updater = fakeUpdater();
  updates = new AppUpdates(updater as unknown as Updater);
});

afterEach(() => {
  vi.useRealTimers();
});

/** What the item in the app's menu says, and whether it can be clicked. */
const item = () => ({ label: updates.menuItem().label, enabled: updates.menuItem().enabled ?? true });

/** Lets what the app does once an answer comes, such as a message box's, happen. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const VERSION = { version: "0.3.0" };

describe("AppUpdates", () => {
  it("downloads and installs versions itself, as the app quits", () => {
    expect(updater.autoDownload).toBe(true);
    expect(updater.autoInstallOnAppQuit).toBe(true);
  });

  it("looks for a new version a little after the app starts, then every few hours", async () => {
    vi.useFakeTimers();
    updates.start();
    expect(updater.checkForUpdates).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
    updater.emit("checking-for-update");
    updater.emit("update-not-available", { version: "0.2.0" });
    await vi.advanceTimersByTimeAsync(4 * 60 * 60_000);
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it("doesn't look again while it's downloading a version, nor once one's ready", async () => {
    vi.useFakeTimers();
    updates.start();
    await vi.advanceTimersByTimeAsync(30_000);
    updater.emit("checking-for-update");
    updater.emit("update-available", VERSION);
    await vi.advanceTimersByTimeAsync(4 * 60 * 60_000);
    updater.emit("update-downloaded", VERSION);
    await vi.advanceTimersByTimeAsync(4 * 60 * 60_000);
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("shows in the app's menu where it is, and says in a notification once a version's ready", () => {
    expect(item()).toEqual({ label: "Check for Updates…", enabled: true });
    updater.emit("checking-for-update");
    expect(item()).toEqual({ label: "Checking for Updates…", enabled: false });
    updater.emit("update-available", VERSION);
    expect(item()).toEqual({ label: "Downloading Update…", enabled: false });
    updater.emit("update-downloaded", VERSION);
    expect(item()).toEqual({ label: "Restart to Update", enabled: true });
    expect(electron.notifications.map(({ options, shown }) => ({ title: options.title, shown }))).toEqual([{ title: "Ember 0.3.0 beta is ready to install", shown: true }]);
    expect(electron.boxes).toEqual([]);
  });

  it("restarts to install, from the notification or the menu", () => {
    updater.emit("update-downloaded", VERSION);
    electron.notifications[0]!.emit("click");
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
    updates.menuItem().click?.({} as never, undefined, {} as never);
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(2);
  });

  it("calls its listeners as what the menu shows changes", () => {
    const changes: string[] = [];
    updates.onChange(() => changes.push(item().label!));
    updater.emit("checking-for-update");
    updater.emit("checking-for-update");
    updater.emit("update-not-available", { version: "0.2.0" });
    expect(changes).toEqual(["Checking for Updates…", "Check for Updates…"]);
  });

  it("tells the person they're up to date when they look by hand", () => {
    updates.menuItem().click?.({} as never, undefined, {} as never);
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
    updater.emit("checking-for-update");
    updater.emit("update-not-available", { version: "0.2.0" });
    expect(electron.boxes).toMatchObject([{ message: "Ember is up to date", detail: "You have Ember 0.2.0 beta, the latest version." }]);
    // Told once: a look the app takes itself later says nothing.
    updater.emit("update-not-available", { version: "0.2.0" });
    expect(electron.boxes).toHaveLength(1);
  });

  it("tells the person what it's downloading when they look by hand, then asks to restart instead of notifying", async () => {
    updates.lookByHand();
    updater.emit("checking-for-update");
    updater.emit("update-available", VERSION);
    updater.emit("update-downloaded", VERSION);
    await settle();
    expect(electron.boxes).toMatchObject([
      { message: "Ember 0.3.0 beta is downloading", buttons: ["OK"] },
      { message: "Ember 0.3.0 beta is ready to install", buttons: ["Restart Now", "Later"] },
    ]);
    expect(electron.notifications).toEqual([]);
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it("leaves the version to install as the app quits when the person says later", async () => {
    electron.picked = 1;
    updates.lookByHand();
    updater.emit("update-available", VERSION);
    updater.emit("update-downloaded", VERSION);
    await settle();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(item().label).toBe("Restart to Update");
  });

  it("says what went wrong when the person looked by hand, with the first line of the error", () => {
    updates.lookByHand();
    updater.emit("checking-for-update");
    updater.emit("error", new Error("net::ERR_INTERNET_DISCONNECTED\nheaders: …"));
    expect(electron.boxes).toMatchObject([{ type: "warning", message: "Ember couldn't check for updates", detail: "Try again later. net::ERR_INTERNET_DISCONNECTED" }]);
    expect(item()).toEqual({ label: "Check for Updates…", enabled: true });

    updates.lookByHand();
    updater.emit("update-available", VERSION);
    updater.emit("error", new Error("sha512 checksum mismatch"));
    expect(electron.boxes.at(-1)).toMatchObject({ message: "Ember couldn't download the new version", detail: "Try again later. sha512 checksum mismatch" });
  });

  it("says nothing of an error from a look it took itself", () => {
    updater.emit("checking-for-update");
    updater.emit("error", new Error("offline"));
    expect(electron.boxes).toEqual([]);
    expect(item().label).toBe("Check for Updates…");
  });

  it("looks again where a version it's downloaded can't be installed, as when Squirrel can't take it on a Mac", async () => {
    vi.useFakeTimers();
    updates.start();
    await vi.advanceTimersByTimeAsync(30_000);
    updater.emit("checking-for-update");
    updater.emit("update-available", VERSION);
    updater.emit("update-downloaded", VERSION);
    updater.emit("error", new Error("Could not get code signature for running application"));
    expect(electron.boxes).toEqual([]);
    expect(item()).toEqual({ label: "Check for Updates…", enabled: true });
    await vi.advanceTimersByTimeAsync(4 * 60 * 60_000);
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it("leaves no failed look or download unhandled, as the error event tells of each", async () => {
    updater.checkForUpdates.mockImplementationOnce(async () => ({ downloadPromise: Promise.reject(new Error("offline")) }) as never);
    updater.checkForUpdates.mockImplementationOnce(() => Promise.reject(new Error("offline")));
    updates.lookByHand();
    await settle();
    updates.lookByHand();
    await settle();
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(2);
  });
});

describe("updatesItself", () => {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), "ember-resources-"));
  const original = (process as { resourcesPath?: string }).resourcesPath;

  beforeEach(() => {
    (process as { resourcesPath?: string }).resourcesPath = resources;
    electron.app.isPackaged = true;
  });

  afterEach(() => {
    (process as { resourcesPath?: string }).resourcesPath = original;
    electron.app.isPackaged = true;
    fs.rmSync(path.join(resources, "app-update.yml"), { force: true });
  });

  it("is true of a packaged app with a feed to update from", () => {
    fs.writeFileSync(path.join(resources, "app-update.yml"), "provider: generic\nurl: https://downloads.example.com/ember/mac\n");
    expect(updatesItself()).toBe(true);
  });

  it("isn't of a package without one, as builds to try a change are", () => {
    expect(updatesItself()).toBe(false);
  });

  it("isn't of the app as it runs from its folder", () => {
    fs.writeFileSync(path.join(resources, "app-update.yml"), "provider: generic\n");
    electron.app.isPackaged = false;
    expect(updatesItself()).toBe(false);
  });
});
