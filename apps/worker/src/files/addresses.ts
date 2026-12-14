import type { RoomId, StoredFile } from "@ember/protocol";
import { botFileKeyOf } from "../bots/keys";
import { toBase64url } from "../encoding";
import { hmacKey } from "../hmac";
import { timingSafeEqual } from "../runtime";
import { escapePath } from "./filename";

// The addresses that show and download a room's files, /files/<room id>/<key>/<signature>/<name>: the
// signature says Ember made the address for a file of that room, so nobody can guess one or put a file
// under another room's address, and as Slack's files do, it opens only for someone signed in who's in
// the room (serving.ts), so a link taken elsewhere opens for nobody else. The name is there for whoever
// saves the file, but what it's saved as is the name Ember keeps. A file's preview is at
// /previews/<room id>/<key>/<signature>/<name>, under the same signature. A bot, which has no session,
// opens a file at the same address under its room's address for bots, with a key for that file alone
// in its key's place (`botFileUrl`).

const encoder = new TextEncoder();

/** How much of its HMAC a signature keeps, as avatar tokens keep. */
const SIGNATURE_BYTES = 16;

/** The addresses that show a file and download it, and show its preview if it has one. */
export type FileUrls = Pick<StoredFile, "url" | "downloadUrl" | "previewUrl">;

/**
 * The signature of room `roomId`'s file `key` under `hmac`: the first 16 bytes of its HMAC, as
 * base64url. Changing the secret changes them all, as changing Campfire's `SECRET_KEY_BASE` does.
 */
async function signature(hmac: CryptoKey, roomId: RoomId, key: string): Promise<string> {
  const signed = await crypto.subtle.sign("HMAC", hmac, encoder.encode(`file:${roomId}/${key}`));
  return toBase64url(new Uint8Array(signed, 0, SIGNATURE_BYTES));
}

/** Whether `given` is the signature of room `roomId`'s file `key` under `secret`. */
export async function isFileSignature(secret: string, roomId: RoomId, key: string, given: string): Promise<boolean> {
  const [a, b] = [encoder.encode(given), encoder.encode(await signature(await hmacKey(secret), roomId, key))];
  return timingSafeEqual(a, b);
}

/**
 * `name` as an address holds it, escaped as Active Storage's routes escape a path. A name a browser
 * would take out of the address, `.` or `..`, or no name at all, goes in as `-`, as sanitizing replaces
 * what a name can't hold.
 */
const addressName = (name: string) => (name === "" || name === "." || name === ".." ? "-" : escapePath(name));

/** Signs the addresses of room `roomId`'s file `key`, named `name`, and of its preview if `preview` says it has one. */
export type FileSigner = (roomId: RoomId, key: string, name: string, preview?: boolean) => Promise<FileUrls>;

/**
 * Signs files' addresses under `secret`, which it takes as a key once, however many files it signs: the
 * address that shows room `roomId`'s file `key`, named `name`, the one that downloads it, which asks for
 * it as an attachment, and the one that shows its preview, if it has one.
 */
export async function fileSigner(secret: string): Promise<FileSigner> {
  const hmac = await hmacKey(secret);
  return async (roomId, key, name, preview) => {
    const signed = `${roomId}/${key}/${await signature(hmac, roomId, key)}/${addressName(name)}`;
    const url = `/files/${signed}`;
    return { url, downloadUrl: `${url}?disposition=attachment`, ...(preview && { previewUrl: `/previews/${signed}` }) };
  };
}

/** A file's address: `/files/<room id>/<key>/`, then the rest. */
const FILE_URL = /^\/files\/([^/]+)\/([^/]+)\/(.+)$/s;

/**
 * Where the bot that reads a room with the key `key` opens the file at `url`, one of the room's file
 * addresses: the room's address for bots, with a key that opens that file alone in the bot's key's place
 * (`botFileKeyOf`), then `/files/` and the rest of the file's address, as
 * `/rooms/<room id>/<file's key for the bot>/files/<key>/<signature>/<name>` (bots/api.ts), so that a
 * file's address the bot passes on gives nobody its key.
 */
export async function botFileUrl(secret: string, url: string, key: string): Promise<string> {
  const [, roomId, fileKey, rest] = FILE_URL.exec(url)!;
  return `/rooms/${roomId}/${await botFileKeyOf(secret, roomId!, fileKey!, key)}/files/${fileKey}/${rest}`;
}
