// Puts files in an R2 bucket, and reads them back, through R2's S3 API, with an R2 API token's keys. Each
// request is signed with AWS's Signature Version 4, as R2 asks of S3 clients, so that publishing needs no
// SDK nor command-line tool beside Node.
import { createHash, createHmac } from "node:crypto";

/** A bucket, and the keys of an R2 API token that may read and write its objects. */
export interface BucketAccess {
  /** The account's S3 address, as R2 shows it with the token: https://<account id>.r2.cloudflarestorage.com. */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** The headers an object is served with. */
export interface ServedAs {
  "cache-control": string;
  "content-type": string;
}

/** A key as the app's files are named: nothing a URL would encode, and no folder named . or .. in it. */
const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/** How many times a request is sent, should the network or R2 fail it, and how long it waits more each time before the next. */
const TRIES = 3;
const PAUSE = 5_000;

export class Bucket {
  readonly #access: BucketAccess;

  constructor(access: BucketAccess) {
    this.#access = access;
  }

  /** Puts `body` in the bucket at `key`, to be served with `servedAs`. */
  async put(key: string, body: Uint8Array<ArrayBuffer>, servedAs: ServedAs): Promise<void> {
    const response = await this.#send("PUT", key, body, { ...servedAs });
    if (!response.ok) throw new Error(`Putting ${key} in ${this.#access.bucket} failed: ${response.status} ${await response.text()}`);
  }

  /** Whether the bucket has an object at `key`. */
  async has(key: string): Promise<boolean> {
    const response = await this.#send("HEAD", key, new Uint8Array(), {});
    if (response.status === 404) return false;
    if (!response.ok) throw new Error(`Looking for ${key} in ${this.#access.bucket} failed: ${response.status}`);
    return true;
  }

  /** The object at `key`, as text, or null where there's none. */
  async get(key: string): Promise<string | null> {
    const response = await this.#send("GET", key, new Uint8Array(), {});
    const text = await response.text();
    // A bucket that isn't there is a 404 too, but a mistake.
    if (response.status === 404 && text.includes("<Code>NoSuchKey</Code>")) return null;
    if (!response.ok) throw new Error(`Reading ${key} from ${this.#access.bucket} failed: ${response.status} ${text}`);
    return text;
  }

  /** Sends the request, and again should the network or R2 fail it, or R2 ask it to slow down. */
  async #send(method: "GET" | "HEAD" | "PUT", key: string, body: Uint8Array<ArrayBuffer>, headers: Record<string, string>): Promise<Response> {
    if (!KEY.test(key)) throw new Error(`${key} isn't named as the app's files are`);
    // The bucket in the path, as R2 takes it.
    const url = new URL(`${this.#access.endpoint}/${this.#access.bucket}/${key}`);
    for (let tried = 1; ; tried++) {
      try {
        // Signed anew each time, since a signature holds only minutes from its date.
        const signed = signedHeaders({ method, url, headers, body, region: "auto", access: this.#access, at: new Date() });
        const response = await fetch(url, { method, headers: signed, body: method === "PUT" ? body : undefined });
        if ((response.status !== 429 && response.status < 500) || tried === TRIES) return response;
        await response.body?.cancel();
      } catch (error) {
        if (tried === TRIES) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, PAUSE * tried));
    }
  }
}

/** A request to sign. */
export interface Unsigned {
  method: string;
  url: URL;
  /** Its headers beside Host, which fetch adds, each of which is signed. */
  headers: Record<string, string>;
  body: Uint8Array;
  /** R2's is `auto`. */
  region: string;
  access: Pick<BucketAccess, "accessKeyId" | "secretAccessKey">;
  at: Date;
}

/**
 * `request`'s headers with the date, the hash of its body and the Authorization that signs them all, and
 * its Host, with Signature Version 4 for S3
 * (https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html).
 */
export function signedHeaders({ method, url, headers, body, region, access, at }: Unsigned): Record<string, string> {
  const time = at.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = time.slice(0, 8);
  const payload = sha256(body);
  const sent: Record<string, string> = { ...lowerCased(headers), "x-amz-content-sha256": payload, "x-amz-date": time };
  const signing: Record<string, string> = { ...sent, host: url.host };
  const names = Object.keys(signing).sort();
  const canonical = [
    method,
    canonicalPathOf(url),
    canonicalQueryOf(url),
    ...names.map((name) => `${name}:${signing[name]!.trim().replace(/\s+/g, " ")}`),
    "",
    names.join(";"),
    payload,
  ].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", time, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${access.secretAccessKey}`, day), region), "s3"), "aws4_request");
  const signature = hmac(key, toSign).toString("hex");
  return { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${access.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

/** The path, each segment encoded once, as S3 signs it. */
function canonicalPathOf(url: URL): string {
  return url.pathname
    .split("/")
    .map((segment) => encode(decodeURIComponent(segment)))
    .join("/");
}

/** The query, its parameters sorted, each name and value encoded. */
function canonicalQueryOf(url: URL): string {
  return [...url.searchParams]
    .map(([name, value]) => `${encode(name)}=${encode(value)}`)
    .sort()
    .join("&");
}

/** Encodes all but the letters, digits and -._~, as Signature Version 4 does. */
function encode(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function lowerCased(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
}

function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}
