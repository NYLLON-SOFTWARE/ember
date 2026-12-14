import { DurableObject, waitUntil } from "cloudflare:workers";
import type { Env } from "./env";

// The host runtime boundary: Workers primitives and minimal structural interfaces for optional bindings.
// On Cloudflare these pass straight through to `cloudflare:workers`, R2, Images and Email Service; another
// host can alias this module or pass compatible implementations through `Env`.

export { DurableObject, waitUntil };

/**
 * The client's IP address as the host's trusted proxy reports it: `CF-Connecting-IP` by default, or the
 * first address in the header named by `env.CLIENT_IP_HEADER` when set.
 */
export function clientIpOf(request: Request, env?: Pick<Env, "CLIENT_IP_HEADER">): string | null {
  const header = env?.CLIENT_IP_HEADER?.trim();
  if (!header) return request.headers.get("CF-Connecting-IP");
  const raw = request.headers.get(header);
  if (raw === null) return null;
  const first = raw.split(",")[0]?.trim();
  return first || null;
}

/** Constant-time byte comparison: `crypto.subtle.timingSafeEqual` on Workers, XOR loop elsewhere. */
export function timingSafeEqual(a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView): boolean {
  const left = a instanceof ArrayBuffer ? new Uint8Array(a) : new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const right = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  if (left.byteLength !== right.byteLength) return false;
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean };
  if (typeof subtle.timingSafeEqual === "function") return subtle.timingSafeEqual(left, right);
  let diff = 0;
  for (let i = 0; i < left.byteLength; i++) diff |= left[i]! ^ right[i]!;
  return diff === 0;
}

/** A pass-through byte stream of known `length`: `FixedLengthStream` on Workers, `TransformStream` elsewhere. */
export function byteStream(length: number): ReadableWritablePair<Uint8Array, Uint8Array> {
  return typeof FixedLengthStream === "function" ? new FixedLengthStream(length) : new TransformStream<Uint8Array, Uint8Array>();
}

/** Static asset fetcher (`ASSETS`). Compatible with Cloudflare's `Fetcher`. */
export interface AssetFetcher {
  fetch(input: Request | URL | string): Promise<Response>;
}

/** Metadata of an object stored in `FILES`. Compatible with Cloudflare's `R2Object`. */
export interface StoredObject {
  readonly key: string;
  readonly size: number;
  readonly uploaded: Date;
  readonly httpMetadata?: { contentType?: string };
  readonly customMetadata?: Record<string, string>;
}

/** A stored object with its readable body. Compatible with Cloudflare's `R2ObjectBody`. */
export interface StoredObjectBody extends StoredObject {
  readonly body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface FilePutOptions {
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
  onlyIf?: Headers;
}

export interface FileGetOptions {
  range?: { offset: number; length: number };
}

export interface FileMultipartPart {
  partNumber: number;
  etag: string;
}

export interface FileMultipartUpload {
  readonly key: string;
  readonly uploadId: string;
  uploadPart(partNumber: number, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob): Promise<FileMultipartPart>;
  complete(uploadedParts: FileMultipartPart[]): Promise<StoredObject>;
  abort(): Promise<void>;
}

/** Object storage for room files, previews, avatars and logos (`FILES`). Compatible with Cloudflare's `R2Bucket`. */
export interface FileStore {
  get(key: string, options?: FileGetOptions): Promise<StoredObjectBody | null>;
  head(key: string): Promise<StoredObject | null>;
  put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null, options?: FilePutOptions): Promise<StoredObject | null>;
  delete(keys: string | string[]): Promise<void>;
  createMultipartUpload(key: string, options?: FilePutOptions): Promise<FileMultipartUpload>;
  resumeMultipartUpload(key: string, uploadId: string): FileMultipartUpload;
  list(options?: { prefix?: string }): Promise<{ objects: Array<{ key: string }> }>;
}

export interface ImageOutput {
  image(): ReadableStream<Uint8Array>;
  contentType(): string;
}

export interface ImageTransform {
  transform(options: { width?: number; height?: number; fit?: "scale-down" }): ImageTransform;
  output(options: { format: "image/webp"; anim?: boolean }): Promise<ImageOutput>;
}

/** Optional server-side image preview transformer (`IMAGES`). Compatible with Cloudflare's `ImagesBinding`. */
export interface ImageTransformer {
  input(stream: ReadableStream<Uint8Array>): ImageTransform;
}

/** Optional native email binding (`EMAIL`). Compatible with Cloudflare's `SendEmail`. */
export interface EmailSender {
  send(message: {
    from: string | { name: string; email: string };
    to: string;
    subject: string;
    text: string;
    html: string;
    headers?: Record<string, string>;
  }): Promise<unknown>;
}
