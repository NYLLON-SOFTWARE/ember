// Checks the Mac app that `pnpm package` made in release/: that each chip's app has a signature that
// holds, and that the one for this Mac's chip starts and shows Add Site, as it would on a first start.
// With --signed, also that each, and the one in each disk image and zip, is signed with a Developer ID,
// with the hardened runtime, and notarized, its ticket stapled to it, so that macOS opens it as any app
// from the internet, and installs it as an update. The disk images themselves aren't signed, as
// electron-builder advises. With --feed and an address, also that each updates itself from there.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHIPS, feedOf } from "./mac-feed.ts";

const RELEASE = path.join(import.meta.dirname, "..", "release");
/** Each chip's app, by electron-builder's name for the chip. */
const APPS: Record<string, string> = Object.fromEntries(Object.entries(CHIPS).map(([arch, { app }]) => [arch, path.join(RELEASE, app)]));
/** Add Site's page, as add-site-window.ts opens it, with the title it has once it's loaded. */
const ADD_SITE = { url: "ember-app://pages/add-site.html", title: "Add a Server" };
/** How long the app may take to show Add Site: a first start waits on macOS checking the new app. */
const START_TIME = 90_000;

const signed = process.argv.includes("--signed");
const feed = process.argv.includes("--feed") ? process.argv[process.argv.indexOf("--feed") + 1] : undefined;
for (const app of Object.values(APPS)) {
  checkSignature(app, signed);
  if (feed !== undefined) checkFeed(app, feed);
}
if (signed) {
  for (const image of releaseFiles(".dmg")) checkDiskImage(image);
  for (const zip of releaseFiles(".zip")) checkZip(zip);
}
const ours = APPS[process.arch];
if (ours === undefined) throw new Error(`No Mac app is made for ${process.arch}`);
await checkStarts(ours);

/** Checks `app`'s signature holds, and with `developerId`, that it's a Developer ID's, with the hardened runtime, and notarized. */
function checkSignature(app: string, developerId: boolean): void {
  run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
  if (developerId) {
    const signature = run("codesign", ["--display", "--verbose=2", app]);
    expect(signature, /^Authority=Developer ID Application: /m, `${app} isn't signed with a Developer ID`);
    expect(signature, /flags=0x[0-9a-f]+\([^)]*\bruntime\b/, `${app} isn't signed with the hardened runtime`);
    expect(run("spctl", ["--assess", "--type", "execute", "--verbose=4", app]), /^source=Notarized Developer ID$/m, `${app} isn't notarized`);
    run("xcrun", ["stapler", "validate", app]);
    console.log(`${app} is signed with ${/^Authority=(.*)$/m.exec(signature)?.[1]}, notarized and stapled.`);
  } else {
    console.log(`${app}'s signature holds.`);
  }
}

/** Checks the app in the disk image at `image` is signed, notarized and stapled. */
function checkDiskImage(image: string): void {
  const mounted = fs.mkdtempSync(path.join(os.tmpdir(), "ember-dmg-"));
  run("hdiutil", ["attach", image, "-nobrowse", "-readonly", "-mountpoint", mounted]);
  try {
    checkSignature(path.join(mounted, "Ember.app"), true);
  } finally {
    run("hdiutil", ["detach", mounted]);
  }
}

/** Checks the app in the zip at `zip`, which is what an update installs, is signed, notarized and stapled. */
function checkZip(zip: string): void {
  const unzipped = fs.mkdtempSync(path.join(os.tmpdir(), "ember-zip-"));
  try {
    // As macOS's own Archive Utility does, ditto keeps what the signature covers, such as files' attributes.
    run("ditto", ["-x", "-k", zip, unzipped]);
    checkSignature(path.join(unzipped, "Ember.app"), true);
  } finally {
    fs.rmSync(unzipped, { recursive: true, force: true });
  }
}

/** Checks `app` updates itself from the feed at `feed`, as electron-builder writes it into the app. */
function checkFeed(app: string, feed: string): void {
  const config = fs.readFileSync(path.join(app, "Contents", "Resources", "app-update.yml"), "utf8");
  if (feedOf(config) !== feed) throw new Error(`${app} doesn't update itself from ${feed}:\n${config}`);
  console.log(`${app} updates itself from ${feed}.`);
}

/** Starts `app` with a folder of its own, as on a person's first start, and waits until it shows Add Site. */
async function checkStarts(app: string): Promise<void> {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "ember-desktop-"));
  // Its pages are listed by Chromium's remote debugging, on a free port that it writes in the app's
  // folder, so they can only be this app's. A mock keychain, as the runner's keychain may be locked,
  // which would ask for its password.
  const started = spawn(path.join(app, "Contents", "MacOS", "Ember"), ["--remote-debugging-port=0", "--use-mock-keychain"], {
    env: { ...process.env, EMBER_DESKTOP_USER_DATA: userData },
    stdio: ["ignore", "pipe", "pipe"],
    // A process group of its own, with its helpers, to stop together.
    detached: true,
  });
  let printed = "";
  started.stdout.on("data", (chunk) => (printed += chunk));
  started.stderr.on("data", (chunk) => (printed += chunk));
  const exited = new Promise<void>((resolve) => started.once("exit", () => resolve()));
  let running = true;
  void exited.then(() => (running = false));
  try {
    const deadline = Date.now() + START_TIME;
    while (!(await showsAddSite(userData))) {
      if (!running) throw new Error(`${app} quit as it started:\n${printed}`);
      if (Date.now() > deadline) throw new Error(`${app} didn't show Add Site within ${START_TIME / 1000} seconds:\n${printed}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    console.log(`${app} starts and shows Add Site.`);
  } finally {
    const stop = (signal: NodeJS.Signals) => {
      try {
        process.kill(-started.pid!, signal);
      } catch {
        // It's stopped already.
      }
    };
    stop("SIGTERM");
    const killing = setTimeout(() => stop("SIGKILL"), 10_000);
    await exited;
    clearTimeout(killing);
    started.stdout.destroy();
    started.stderr.destroy();
  }
}

/** Whether the app starting with its folder at `userData` shows Add Site yet, by the pages it lists, or not while it doesn't answer. */
async function showsAddSite(userData: string): Promise<boolean> {
  try {
    const [port] = fs.readFileSync(path.join(userData, "DevToolsActivePort"), "utf8").split("\n");
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5_000) });
    const pages = (await response.json()) as { type: string; url: string; title: string }[];
    return pages.some((page) => page.type === "page" && page.url === ADD_SITE.url && page.title === ADD_SITE.title);
  } catch {
    return false;
  }
}

/** The files in release/ whose names end with `ending`. */
function releaseFiles(ending: string): string[] {
  return fs
    .readdirSync(RELEASE)
    .filter((name) => name.endsWith(ending))
    .map((name) => path.join(RELEASE, name));
}

/** Runs `command`, returning what it printed, or failing with it. codesign and spctl print to stderr. */
function run(command: string, args: string[]): string {
  const result = spawnSync(command, args, { encoding: "utf8" });
  const printed = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.error?.message ?? printed}`);
  return printed;
}

function expect(printed: string, pattern: RegExp, problem: string): void {
  if (!pattern.test(printed)) throw new Error(`${problem}:\n${printed}`);
}
