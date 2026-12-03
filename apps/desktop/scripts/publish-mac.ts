// Publishes the Mac app that `pnpm package` signed and notarized in release/, with the feed it updates
// itself from, to Ember's downloads: the R2 bucket that NYLLON LLC serves at DESKTOP_DOWNLOADS_URL, under
// ember/mac/ (README.md#publishing-the-mac-app). The Desktop workflow runs it, with the bucket's R2 API
// token. It publishes the version in package.json, and only one later than the version published
// already. With --check, it only checks that before the app is packaged, which takes a while.
import fs from "node:fs";
import path from "node:path";
import { CHIPS, FEED, feedOf, filesOfVersion, isLater, latestDiskImageOf, uploadsOf, versionOf } from "./mac-feed.ts";
import { Bucket } from "./r2.ts";

const DESKTOP = path.join(import.meta.dirname, "..");
const RELEASE = path.join(DESKTOP, "release");
/** Where the Mac app's files are in the bucket, and so at the downloads' address. */
const FOLDER = "ember/mac";

const downloads = setting("DESKTOP_DOWNLOADS_URL");
const bucket = new Bucket({
  endpoint: setting("R2_ENDPOINT"),
  bucket: setting("R2_BUCKET"),
  accessKeyId: setting("R2_ACCESS_KEY_ID"),
  secretAccessKey: setting("R2_SECRET_ACCESS_KEY"),
});

const version = (JSON.parse(fs.readFileSync(path.join(DESKTOP, "package.json"), "utf8")) as { version: string }).version;
const published = await bucket.get(`${FOLDER}/${FEED}`);
const publishedVersion = published === null ? null : versionOf(published);
if (!isLater(version, publishedVersion)) {
  throw new Error(`Ember ${publishedVersion} is published already: raise version in apps/desktop/package.json past it to publish another.`);
}
// Caches keep a version's files as they first were, so none is replaced, as publishing again after a
// publish that didn't finish would: a later version finishes it.
const left = await inBucket(filesOfVersion(version).flatMap((name) => [name, `${name}.blockmap`]));
if (left.length > 0) {
  throw new Error(`The bucket has ${left.join(", ")} already, from a publish of Ember ${version} that didn't finish: raise version in apps/desktop/package.json past ${version} to publish another.`);
}
if (process.argv.includes("--check")) console.log(`Ember's downloads can take Ember ${version} for Mac, after ${publishedVersion ?? "none"}.`);
else await publish();

async function publish(): Promise<void> {
  const feed = fs.readFileSync(path.join(RELEASE, FEED), "utf8");
  if (versionOf(feed) !== version) throw new Error(`release/${FEED} offers Ember ${versionOf(feed)}, but package.json says ${version}`);
  // The Desktop workflow packages it with this feed, which no copy could update from were it elsewhere.
  const served = `${downloads}/${FOLDER}`;
  for (const { app } of Object.values(CHIPS)) {
    const updatesFrom = feedOf(fs.readFileSync(path.join(RELEASE, app, "Contents", "Resources", "app-update.yml"), "utf8"));
    if (updatesFrom !== served) throw new Error(`release/${app} updates itself from ${updatesFrom ?? "nowhere"}, not ${served}, where it's published`);
  }

  for (const { file, key, servedAs } of uploadsOf(feed, fs.readdirSync(RELEASE))) {
    await bucket.put(`${FOLDER}/${key}`, fs.readFileSync(path.join(RELEASE, file)), servedAs);
    console.log(`Published ${FOLDER}/${key}`);
  }

  // As each copy of the app asks for the feed: with a query of its own, which no cache has kept.
  const answer = await answerOf(`${served}/${FEED}?published=${Date.now()}`);
  if (answer !== feed) {
    throw new Error(
      `Ember ${version} is in the bucket, but ${served}/${FEED} doesn't serve its feed, so no copy is offered it until the bucket is connected to ${downloads}. It answered: ${answer.slice(0, 200)}`,
    );
  }

  const images = Object.entries(CHIPS).map(([arch, { name }]) => ({ name, url: `${served}/${latestDiskImageOf(arch)}` }));
  console.log(`Published Ember ${version} for Mac, and offered it to every copy. Its disk images: ${images.map(({ name, url }) => `${name}, ${url}`).join("; ")}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const links = images.map(({ name, url }) => `[${name}](${url})`).join(" and ");
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Published Ember ${version} for Mac, for ${links} Macs, and offered it to every copy of the app as an update.\n`);
  }
}

/** Which of `names` the bucket has in the Mac app's folder. */
async function inBucket(names: string[]): Promise<string[]> {
  const found = await Promise.all(names.map((name) => bucket.has(`${FOLDER}/${name}`)));
  return names.filter((_name, index) => found[index]);
}

/** What `url` serves, or why it doesn't. */
async function answerOf(url: string): Promise<string> {
  try {
    const response = await fetch(url);
    return response.ok ? await response.text() : `${response.status} ${response.statusText}`;
  } catch (error) {
    // Such as an address that no DNS record names yet.
    return String(error instanceof Error && error.cause !== undefined ? error.cause : error);
  }
}

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} isn't set`);
  return value;
}
