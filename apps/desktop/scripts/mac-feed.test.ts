import { describe, expect, it } from "vitest";
import { feedOf, filesOf, filesOfVersion, isLater, uploadsOf, versionOf } from "./mac-feed.ts";

/** A feed as electron-builder writes it for the Mac app, made for both chips. */
const FEED = `version: 0.2.0
files:
  - url: Ember-0.2.0-mac-x64.zip
    sha512: eDY0emlw
    size: 120
  - url: Ember-0.2.0-mac-arm64.zip
    sha512: YXJtNjR6aXA=
    size: 115
  - url: Ember-0.2.0-mac-x64.dmg
    sha512: eDY0ZG1n
    size: 125
  - url: Ember-0.2.0-mac-arm64.dmg
    sha512: YXJtNjRkbWc=
    size: 121
path: Ember-0.2.0-mac-x64.zip
sha512: eDY0emlw
releaseDate: '2026-11-28T21:00:00.000Z'
`;

/** What `pnpm package` leaves in release/ on a Mac. */
const RELEASE = [
  "Ember-0.2.0-mac-arm64.dmg",
  "Ember-0.2.0-mac-arm64.dmg.blockmap",
  "Ember-0.2.0-mac-arm64.zip",
  "Ember-0.2.0-mac-arm64.zip.blockmap",
  "Ember-0.2.0-mac-x64.dmg",
  "Ember-0.2.0-mac-x64.dmg.blockmap",
  "Ember-0.2.0-mac-x64.zip",
  "Ember-0.2.0-mac-x64.zip.blockmap",
  "builder-debug.yml",
  "builder-effective-config.yaml",
  "latest-mac.yml",
  "mac",
  "mac-arm64",
];

describe("versionOf", () => {
  it("reads the version the feed offers", () => {
    expect(versionOf(FEED)).toBe("0.2.0");
  });

  it("reads one written in quotes", () => {
    expect(versionOf("version: '1.0.0'\nfiles: []\n")).toBe("1.0.0");
  });

  it("fails on a feed that names none", () => {
    expect(() => versionOf("files: []\n")).toThrow("The feed names no version");
  });
});

describe("filesOf", () => {
  it("lists the files the feed offers", () => {
    expect(filesOf(FEED)).toEqual(["Ember-0.2.0-mac-x64.zip", "Ember-0.2.0-mac-arm64.zip", "Ember-0.2.0-mac-x64.dmg", "Ember-0.2.0-mac-arm64.dmg"]);
  });
});

describe("filesOfVersion", () => {
  it("names each chip's zip and disk image of the version", () => {
    expect(filesOfVersion("0.2.0")).toEqual(["Ember-0.2.0-mac-arm64.zip", "Ember-0.2.0-mac-arm64.dmg", "Ember-0.2.0-mac-x64.zip", "Ember-0.2.0-mac-x64.dmg"]);
  });
});

describe("isLater", () => {
  it.each([
    ["0.2.0", "0.1.0", true],
    ["0.1.1", "0.1.0", true],
    ["1.0.0", "0.9.9", true],
    ["0.10.0", "0.9.0", true],
    ["0.1.0", "0.1.0", false],
    ["0.1.0", "0.2.0", false],
    ["0.9.9", "1.0.0", false],
  ])("says whether %s comes after %s", (version, published, later) => {
    expect(isLater(version, published)).toBe(later);
  });

  it("takes any version as later where none is published", () => {
    expect(isLater("0.1.0", null)).toBe(true);
  });

  it("takes only versions like 1.2.3", () => {
    expect(() => isLater("1.0.0-beta.1", null)).toThrow("1.0.0-beta.1 isn't a version like 1.2.3");
    expect(() => isLater("1.0.0", "v0.9.0")).toThrow("v0.9.0 isn't a version like 1.2.3");
  });
});

describe("feedOf", () => {
  it("reads where a packaged app updates itself from", () => {
    const config = "provider: generic\nurl: https://downloads.example.com/ember/mac\nupdaterCacheDirName: ember-desktop-updater\n";
    expect(feedOf(config)).toBe("https://downloads.example.com/ember/mac");
  });

  it("finds no feed in an app that updates itself from elsewhere", () => {
    expect(feedOf("owner: NYLLON-SOFTWARE\nrepo: ember-cloudflare\nprovider: github\n")).toBeUndefined();
  });
});

describe("uploadsOf", () => {
  it("puts the version's files first, then its disk images under names that don't change, then the feed", () => {
    expect(uploadsOf(FEED, RELEASE).map(({ file, key }) => (file === key ? file : `${file} as ${key}`))).toEqual([
      "Ember-0.2.0-mac-arm64.zip",
      "Ember-0.2.0-mac-arm64.dmg",
      "Ember-0.2.0-mac-x64.zip",
      "Ember-0.2.0-mac-x64.dmg",
      "Ember-0.2.0-mac-arm64.zip.blockmap",
      "Ember-0.2.0-mac-arm64.dmg.blockmap",
      "Ember-0.2.0-mac-x64.zip.blockmap",
      "Ember-0.2.0-mac-x64.dmg.blockmap",
      "Ember-0.2.0-mac-arm64.dmg as Ember-mac-arm64.dmg",
      "Ember-0.2.0-mac-x64.dmg as Ember-mac-x64.dmg",
      "latest-mac.yml",
    ]);
  });

  it("lets caches keep the version's files, and has the rest checked each time", () => {
    const cached = Object.fromEntries(uploadsOf(FEED, RELEASE).map(({ key, servedAs }) => [key, servedAs["cache-control"]]));
    expect(cached["Ember-0.2.0-mac-arm64.zip"]).toBe("public, max-age=31536000, immutable");
    expect(cached["Ember-0.2.0-mac-x64.dmg.blockmap"]).toBe("public, max-age=31536000, immutable");
    expect(cached["Ember-mac-arm64.dmg"]).toBe("no-cache");
    expect(cached["latest-mac.yml"]).toBe("no-cache");
  });

  it("serves each kind of file as what it is", () => {
    const types = Object.fromEntries(uploadsOf(FEED, RELEASE).map(({ key, servedAs }) => [key, servedAs["content-type"]]));
    expect(types["Ember-0.2.0-mac-x64.zip"]).toBe("application/zip");
    expect(types["Ember-mac-x64.dmg"]).toBe("application/x-apple-diskimage");
    expect(types["Ember-0.2.0-mac-x64.zip.blockmap"]).toBe("application/octet-stream");
    expect(types["latest-mac.yml"]).toBe("text/yaml; charset=utf-8");
  });

  it("publishes the version's files without block maps where release/ has none", () => {
    const keys = uploadsOf(
      FEED,
      RELEASE.filter((name) => !name.endsWith(".blockmap")),
    ).map(({ key }) => key);
    expect(keys).toEqual([
      "Ember-0.2.0-mac-arm64.zip",
      "Ember-0.2.0-mac-arm64.dmg",
      "Ember-0.2.0-mac-x64.zip",
      "Ember-0.2.0-mac-x64.dmg",
      "Ember-mac-arm64.dmg",
      "Ember-mac-x64.dmg",
      "latest-mac.yml",
    ]);
  });

  it("fails where release/ lacks one of the version's files", () => {
    expect(() => uploadsOf(FEED, RELEASE.filter((name) => name !== "Ember-0.2.0-mac-x64.dmg"))).toThrow("release/ has no Ember-0.2.0-mac-x64.dmg");
  });

  it("fails where the feed offers a file that isn't published", () => {
    const feed = FEED.replace("  - url: Ember-0.2.0-mac-x64.dmg", "  - url: Ember-0.2.0-mac-universal.dmg");
    expect(() => uploadsOf(feed, RELEASE)).toThrow("The feed offers Ember-0.2.0-mac-universal.dmg, which isn't published");
  });

  it("fails where the feed doesn't offer a chip's zip, which its Macs update from", () => {
    const feed = FEED.replace(/ {2}- url: Ember-0\.2\.0-mac-arm64\.zip\n.*\n.*\n/, "");
    expect(() => uploadsOf(feed, RELEASE)).toThrow("The feed doesn't offer Ember-0.2.0-mac-arm64.zip, which Apple silicon Macs update from");
  });
});
