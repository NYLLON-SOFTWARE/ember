// What publishing the Mac app puts in Ember's downloads, from what `pnpm package` made in release/, and in
// what order: each of the version's files, then its disk images again under names that don't change, for
// a download page to link to, then the feed, latest-mac.yml, which each copy of the app reads to update
// itself, so that none is offered the version before its files are there.
import type { ServedAs } from "./r2.ts";

/** The feed, as electron-builder writes it and electron-updater reads it. */
export const FEED = "latest-mac.yml";

/** The chips the Mac app is made for, by electron-builder's names for them, and where `pnpm package` puts each one's app. */
export const CHIPS = {
  arm64: { name: "Apple silicon", app: "mac-arm64/Ember.app" },
  x64: { name: "Intel", app: "mac/Ember.app" },
} as const;
const ARCHES = Object.keys(CHIPS);

/** A file from release/ to put in the bucket at `key`, served with `servedAs`. */
export interface Upload {
  file: string;
  key: string;
  servedAs: ServedAs;
}

/** A version's files never change, so caches keep them; the rest are checked each time they're asked for. */
const KEPT = "public, max-age=31536000, immutable";
const CHECKED = "no-cache";

const TYPES: Record<string, string> = {
  zip: "application/zip",
  dmg: "application/x-apple-diskimage",
  blockmap: "application/octet-stream",
  yml: "text/yaml; charset=utf-8",
};

/** The version the feed offers. */
export function versionOf(feed: string): string {
  const version = /^version: '?([^'\s]+)'?$/m.exec(feed)?.[1];
  if (version === undefined) throw new Error(`The feed names no version:\n${feed}`);
  return version;
}

/** The files the feed offers, by name. */
export function filesOf(feed: string): string[] {
  return [...feed.matchAll(/^\s*- url: (\S+)$/gm)].map((match) => match[1]!);
}

/** The files of `version` for each chip: its zip, which an update installs, and its disk image. */
export function filesOfVersion(version: string): string[] {
  return ARCHES.flatMap((arch) => ["zip", "dmg"].map((kind) => `Ember-${version}-mac-${arch}.${kind}`));
}

/** Whether `version` comes after `published`, each like 1.2.3, as any does where none is published. */
export function isLater(version: string, published: string | null): boolean {
  const ours = numbersOf(version);
  if (published === null) return true;
  const theirs = numbersOf(published);
  const differing = ours.findIndex((number, index) => number !== theirs[index]);
  return differing !== -1 && ours[differing]! > theirs[differing]!;
}

/** Where a packaged app updates itself from, as electron-builder writes it in the app's app-update.yml. */
export function feedOf(appUpdateConfig: string): string | undefined {
  const lines = appUpdateConfig.split("\n");
  if (!lines.includes("provider: generic")) return undefined;
  return lines.find((line) => line.startsWith("url: "))?.slice("url: ".length);
}

/** The disk image of the version published last, for Macs with `arch`'s chip, under a name that doesn't change. */
export function latestDiskImageOf(arch: string): string {
  return `Ember-mac-${arch}.dmg`;
}

/**
 * What publishing the feed's version puts in the bucket, in order, out of `names`, the files in release/:
 * each chip's zip, which an update installs, and disk image, each with its block map where it has one,
 * which lets an update download only what's changed, then the disk images under names that don't change,
 * then the feed.
 */
export function uploadsOf(feed: string, names: readonly string[]): Upload[] {
  const version = versionOf(feed);
  const offered = filesOf(feed);
  const versioned = filesOfVersion(version);
  for (const name of versioned) if (!names.includes(name)) throw new Error(`release/ has no ${name}`);
  for (const name of offered) if (!versioned.includes(name)) throw new Error(`The feed offers ${name}, which isn't published`);
  for (const [arch, { name }] of Object.entries(CHIPS)) {
    const zip = `Ember-${version}-mac-${arch}.zip`;
    if (!offered.includes(zip)) throw new Error(`The feed doesn't offer ${zip}, which ${name} Macs update from`);
  }
  const blockMaps = versioned.map((name) => `${name}.blockmap`).filter((name) => names.includes(name));
  return [
    ...[...versioned, ...blockMaps].map((name) => upload(name, name, KEPT)),
    ...ARCHES.map((arch) => upload(`Ember-${version}-mac-${arch}.dmg`, latestDiskImageOf(arch), CHECKED)),
    upload(FEED, FEED, CHECKED),
  ];
}

function upload(file: string, key: string, cacheControl: string): Upload {
  return { file, key, servedAs: { "cache-control": cacheControl, "content-type": TYPES[file.split(".").at(-1)!]! } };
}

function numbersOf(version: string): number[] {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${version} isn't a version like 1.2.3`);
  return version.split(".").map(Number);
}
