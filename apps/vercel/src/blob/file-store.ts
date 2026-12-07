import path from "node:path";
import type { Client, InStatement } from "@libsql/client";
import {
  BlobNotFoundError,
  BlobPreconditionFailedError,
  completeMultipartUpload,
  createMultipartUpload,
  del,
  get,
  head,
  issueSignedToken,
  list,
  presignUrl,
  put,
  uploadPart,
  type Part,
} from "@vercel/blob";
import type {
  FileGetOptions,
  FileMultipartPart,
  FileMultipartUpload,
  FilePutOptions,
  FileStore,
  StoredObject,
  StoredObjectBody,
} from "@ember/node-host";
import { StaleLeaseError, type LeaseManager } from "../turso/lease.ts";
import { BLOB_META_TABLE } from "../turso/migrations.ts";
import {
  createLazyBlobStream,
  formatRangeHeader,
  type BlobStreamDescriptor,
} from "./stream-descriptor.ts";

const DEFAULT_BLOB_API_URL = "https://vercel.com/api/blob";
const DEFAULT_BLOB_STORE_WILDCARD = "https://*.blob.vercel-storage.com";
const BINARY_CONTENT_TYPE = "application/octet-stream";
const DELETE_CHUNK_SIZE = 50;
const ABORTED_MPU_PREFIX = "__mpu_aborted__/";
export const SYSTEM_BLOB_PREFIX = "__system/";

/**
 * Returns true if `key` targets an internal reserved Blob namespace (`__system/*`
 * or `__mpu_aborted__/*`), after normalizing leading slashes, backslashes, and `..` segments.
 */
export function isReservedSystemKey(key: string): boolean {
  const normalized = path.posix.normalize(`/${key.replace(/\\/g, "/")}`).replace(/^\/+/, "");
  return (
    normalized === "__system" ||
    normalized.startsWith(SYSTEM_BLOB_PREFIX) ||
    normalized === "__mpu_aborted__" ||
    normalized.startsWith(ABORTED_MPU_PREFIX)
  );
}

function assertNotReservedSystemKey(key: string): void {
  if (isReservedSystemKey(key)) {
    throw new Error("Access to reserved system blob key is forbidden.");
  }
}

function isPresignableKey(key: string): boolean {
  return key.startsWith("files/") || key.startsWith("previews/");
}

function abortedMultipartMetaKey(sdkUploadId: string): string {
  return `${ABORTED_MPU_PREFIX}${sdkUploadId}`;
}

export interface BlobHeadInfo {
  readonly url: string;
  readonly pathname: string;
  readonly size: number;
  readonly contentType: string;
  readonly uploadedAt: Date;
  readonly etag?: string;
}

export interface BlobPutResult {
  readonly url: string;
  readonly pathname: string;
  readonly contentType: string;
}

/**
 * Low-level transport contract over Private Vercel Blob.
 * Production uses `createSdkBlobBackend()` (`@vercel/blob` with `access: "private"`);
 * local unit and E2E tests inject a deterministic in-memory or loopback HTTP backend.
 */
export interface VercelBlobBackend {
  readonly connectOrigins: readonly string[];
  put(
    pathname: string,
    body: Uint8Array,
    options: { contentType?: string; allowOverwrite: boolean; abortSignal?: AbortSignal },
  ): Promise<BlobPutResult>;
  head(urlOrPathname: string, options?: { abortSignal?: AbortSignal }): Promise<BlobHeadInfo | null>;
  openStream(
    url: string,
    rangeHeader?: string,
    abortSignal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>>;
  del(urlsOrPathnames: readonly string[], options?: { abortSignal?: AbortSignal }): Promise<void>;
  list(options?: {
    prefix?: string;
    cursor?: string;
  }): Promise<{ blobs: readonly { pathname: string; url: string }[]; cursor?: string; hasMore: boolean }>;
  createMultipartUpload(
    pathname: string,
    options: { contentType?: string; allowOverwrite: boolean; abortSignal?: AbortSignal },
  ): Promise<{ uploadId: string; key: string }>;
  uploadPart(
    pathname: string,
    body: Uint8Array,
    options: {
      uploadId: string;
      key: string;
      partNumber: number;
      contentType?: string;
      abortSignal?: AbortSignal;
    },
  ): Promise<FileMultipartPart>;
  completeMultipartUpload(
    pathname: string,
    parts: readonly FileMultipartPart[],
    options: { uploadId: string; key: string; contentType?: string; abortSignal?: AbortSignal },
  ): Promise<BlobPutResult>;
  abortMultipartUpload?(
    pathname: string,
    options: { uploadId: string; key: string; abortSignal?: AbortSignal },
  ): Promise<void>;
  presignPut(options: {
    pathname: string;
    validUntil: number;
    maximumSizeInBytes: number;
  }): Promise<{ presignedUrl: string }>;
}

export interface SdkBlobBackendOptions {
  readonly token?: string;
  readonly oidcToken?: string;
  /** Optional dynamic OIDC token supplier (e.g. reading a rotating `VERCEL_OIDC_TOKEN_FILE`). */
  readonly getOidcToken?: () => string | undefined;
  readonly storeId?: string;
  readonly apiUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

function resolveBlobConnectOrigins(apiUrl?: string): string[] {
  const effectiveApiUrl =
    apiUrl ??
    process.env.VERCEL_BLOB_API_URL ??
    process.env.NEXT_PUBLIC_VERCEL_BLOB_API_URL ??
    DEFAULT_BLOB_API_URL;
  const origins = new Set<string>();
  try {
    const parsed = new URL(effectiveApiUrl);
    if (parsed.protocol === "https:") {
      origins.add(parsed.origin);
    }
  } catch {
    origins.add("https://vercel.com");
  }
  origins.add(DEFAULT_BLOB_STORE_WILDCARD);
  return [...origins];
}

export function isBlobAlreadyExistsError(error: unknown): boolean {
  if (error instanceof BlobPreconditionFailedError) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /already exists|precondition failed|412/i.test(msg);
}

function isBlobNotFoundError(error: unknown): boolean {
  if (error instanceof BlobNotFoundError) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /does not exist|not found|404/i.test(msg);
}

/** Creates the production Private Vercel Blob backend backed by `@vercel/blob`. */
export function createSdkBlobBackend(options: SdkBlobBackendOptions = {}): VercelBlobBackend {
  const token = options.token?.trim() || process.env.BLOB_READ_WRITE_TOKEN?.trim() || undefined;
  const staticOidcToken = options.oidcToken?.trim() || undefined;
  const getOidcToken = options.getOidcToken;
  const storeId = options.storeId?.trim() || undefined;
  const customFetch = options.fetchImpl;
  const connectOrigins = resolveBlobConnectOrigins(options.apiUrl);

  const resolveOidcToken = (): string | undefined =>
    getOidcToken?.()?.trim() || staticOidcToken;

  const resolveAuthOpts = () => {
    const liveOidc = resolveOidcToken();
    return {
      ...(token ? { token } : {}),
      ...(liveOidc ? { oidcToken: liveOidc } : {}),
      ...(storeId ? { storeId } : {}),
    };
  };

  return {
    connectOrigins,

    async put(pathname, body, opts) {
      const result = await put(pathname, Buffer.from(body), {
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: opts.allowOverwrite,
        ...(opts.contentType ? { contentType: opts.contentType } : {}),
        ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
        ...resolveAuthOpts(),
      });
      return {
        url: result.url,
        pathname: result.pathname,
        contentType: result.contentType,
      };
    },

    async head(urlOrPathname, opts) {
      try {
        const info = await head(urlOrPathname, {
          ...(opts?.abortSignal ? { abortSignal: opts.abortSignal } : {}),
          ...resolveAuthOpts(),
        });
        return {
          url: info.url,
          pathname: info.pathname,
          size: info.size,
          contentType: info.contentType,
          uploadedAt: info.uploadedAt,
          etag: info.etag,
        };
      } catch (error) {
        if (isBlobNotFoundError(error)) return null;
        throw error;
      }
    },

    async openStream(url, rangeHeader, abortSignal) {
      if (customFetch) {
        const headers = new Headers();
        const bearer = token ?? resolveOidcToken() ?? process.env.VERCEL_OIDC_TOKEN?.trim();
        if (bearer) headers.set("Authorization", `Bearer ${bearer}`);
        if (rangeHeader) headers.set("Range", rangeHeader);
        const response = await customFetch(url, {
          headers,
          ...(abortSignal ? { signal: abortSignal } : {}),
        });
        if (!response.ok || response.body === null) {
          await response.body?.cancel().catch(() => {});
          throw new Error(`Private blob fetch failed (${response.status})`);
        }
        return response.body;
      }

      // Use `@vercel/blob`'s authenticated `get()` path so both static `BLOB_READ_WRITE_TOKEN`
      // and `BLOB_STORE_ID` + Vercel OIDC credentials resolve identically to every other SDK call.
      const result = await get(url, {
        access: "private",
        ...(rangeHeader ? { headers: { Range: rangeHeader } } : {}),
        ...(abortSignal ? { abortSignal } : {}),
        ...resolveAuthOpts(),
      });
      if (result === null || result.statusCode !== 200 || result.stream === null) {
        throw new Error("Private blob fetch failed (404)");
      }
      return result.stream;
    },

    async del(urlsOrPathnames, opts) {
      if (urlsOrPathnames.length === 0) return;
      await del([...urlsOrPathnames], {
        ...(opts?.abortSignal ? { abortSignal: opts.abortSignal } : {}),
        ...resolveAuthOpts(),
      });
    },

    async list(opts) {
      const result = await list({
        ...(opts?.prefix !== undefined ? { prefix: opts.prefix } : {}),
        ...(opts?.cursor !== undefined ? { cursor: opts.cursor } : {}),
        ...resolveAuthOpts(),
      });
      return {
        blobs: result.blobs.map((b) => ({ pathname: b.pathname, url: b.url })),
        ...(result.cursor !== undefined ? { cursor: result.cursor } : {}),
        hasMore: result.hasMore,
      };
    },

    async createMultipartUpload(pathname, opts) {
      const created = await createMultipartUpload(pathname, {
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: opts.allowOverwrite,
        ...(opts.contentType ? { contentType: opts.contentType } : {}),
        ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
        ...resolveAuthOpts(),
      });
      return { uploadId: created.uploadId, key: created.key };
    },

    async uploadPart(pathname, body, opts) {
      const uploaded = await uploadPart(pathname, Buffer.from(body), {
        access: "private",
        uploadId: opts.uploadId,
        key: opts.key,
        partNumber: opts.partNumber,
        ...(opts.contentType ? { contentType: opts.contentType } : {}),
        ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
        ...resolveAuthOpts(),
      });
      return { partNumber: uploaded.partNumber, etag: uploaded.etag };
    },

    async completeMultipartUpload(pathname, parts, opts) {
      const sdkParts: Part[] = parts.map((p) => ({
        partNumber: p.partNumber,
        etag: p.etag,
      }));
      const completed = await completeMultipartUpload(pathname, sdkParts, {
        access: "private",
        uploadId: opts.uploadId,
        key: opts.key,
        ...(opts.contentType ? { contentType: opts.contentType } : {}),
        ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
        ...resolveAuthOpts(),
      });
      return {
        url: completed.url,
        pathname: completed.pathname,
        contentType: completed.contentType,
      };
    },

    async presignPut({ pathname, validUntil, maximumSizeInBytes }) {
      const signedToken = await issueSignedToken({
        pathname,
        operations: ["put"],
        validUntil,
        maximumSizeInBytes,
        ...resolveAuthOpts(),
      });
      const signed = await presignUrl(signedToken, {
        operation: "put",
        pathname,
        access: "private",
        validUntil,
        addRandomSuffix: false,
        allowOverwrite: false,
        maximumSizeInBytes,
      });
      return { presignedUrl: signed.presignedUrl };
    },
  };
}

interface BlobMetaRow {
  readonly key: string;
  readonly url: string;
  readonly contentType: string;
  readonly filename: string;
  readonly size: number;
  readonly uploadedAt: number;
  readonly locked: number;
}

interface CompositeMultipartId {
  readonly o: string;
  readonly k: string;
  readonly u: string;
  readonly c?: string;
  readonly f?: string;
}

function encodeMultipartId(
  objectKey: string,
  blobKey: string,
  uploadId: string,
  contentType: string,
  filename: string,
): string {
  return JSON.stringify({
    o: objectKey,
    k: blobKey,
    u: uploadId,
    c: contentType,
    f: filename,
  } satisfies CompositeMultipartId);
}

function decodeMultipartId(composite: string): CompositeMultipartId {
  try {
    const parsed = JSON.parse(composite) as Partial<CompositeMultipartId>;
    if (
      typeof parsed.o === "string" &&
      typeof parsed.k === "string" &&
      typeof parsed.u === "string"
    ) {
      return {
        o: parsed.o,
        k: parsed.k,
        u: parsed.u,
        ...(typeof parsed.c === "string" ? { c: parsed.c } : {}),
        ...(typeof parsed.f === "string" ? { f: parsed.f } : {}),
      };
    }
  } catch {
    // Fall through to throw below.
  }
  throw new Error("Invalid multipart upload identifier.");
}

async function toUint8Array(
  value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
): Promise<Uint8Array> {
  if (value === null) return new Uint8Array(0);
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof Blob) {
    return new Uint8Array(await value.arrayBuffer());
  }
  // ReadableStream
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = value.getReader();
  try {
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      const bytes =
        chunk instanceof Uint8Array
          ? chunk
          : ArrayBuffer.isView(chunk)
            ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : new Uint8Array(chunk as ArrayBuffer);
      chunks.push(bytes);
      total += bytes.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function isIfNoneMatchStar(onlyIf?: Headers): boolean {
  if (!onlyIf) return false;
  const value = onlyIf.get("If-None-Match");
  return value !== null && value.trim() === "*";
}

function toStoredObject(
  key: string,
  size: number,
  uploadedAtMs: number,
  contentType: string,
  filename: string | undefined,
): StoredObject {
  return {
    key,
    size,
    uploaded: new Date(uploadedAtMs),
    httpMetadata: { contentType },
    ...(filename !== undefined && filename.length > 0 ? { customMetadata: { filename } } : {}),
  };
}

export interface VercelBlobFileStoreOptions {
  readonly backend: VercelBlobBackend;
  readonly client: Client;
  readonly leaseManager: LeaseManager;
  readonly now?: () => number;
}

export interface FinalizeDirectUploadInput {
  readonly objectKey: string;
  readonly previewKey: string;
  readonly url: string;
  readonly contentType: string;
  readonly filename: string;
  readonly size: number;
  readonly uploadedAt: Date;
}

/**
 * Ember `FileStore` backed by Private Vercel Blob + fenced `ember_vercel_blob_meta`
 * metadata in Turso.
 *
 * - Preserves verified `httpMetadata.contentType` and `customMetadata.filename`.
 * - Enforces `onlyIf: If-None-Match: *` atomically via `allowOverwrite: false`.
 * - Honors `locked = 1` preview tombstones written at direct-upload `finalize()` so
 *   un-expired presigned preview URLs cannot smuggle unchecked previews after completion.
 * - Returns lazy `ReadableStream` bodies tagged with `BlobStreamDescriptor` for
 *   zero-copy Range `206` streaming from the Fluid Compute HTTP Gateway.
 */
export class VercelBlobFileStore implements FileStore {
  readonly #backend: VercelBlobBackend;
  readonly #client: Client;
  readonly #leaseManager: LeaseManager;
  readonly #now: () => number;
  readonly #multipartMeta = new Map<
    string,
    { contentType: string; filename: string; partSizes: Map<number, number> }
  >();
  readonly #abortedUploads = new Set<string>();

  constructor(options: VercelBlobFileStoreOptions) {
    this.#backend = options.backend;
    this.#client = options.client;
    this.#leaseManager = options.leaseManager;
    this.#now = options.now ?? (() => Date.now());
  }

  get backend(): VercelBlobBackend {
    return this.#backend;
  }

  /** Verifies single-writer lease ownership against SQLite before external Blob side effects. */
  async assertWritable(): Promise<void> {
    await this.#leaseManager.assertLeaseHeld(this.#client);
  }

  async head(key: string): Promise<StoredObject | null> {
    if (isReservedSystemKey(key)) return null;
    const resolved = await this.#resolveObject(key);
    if (!resolved) return null;
    return toStoredObject(
      key,
      resolved.size,
      resolved.uploadedAt,
      resolved.contentType,
      resolved.filename,
    );
  }

  async get(key: string, options?: FileGetOptions): Promise<StoredObjectBody | null> {
    if (isReservedSystemKey(key)) return null;
    const resolved = await this.#resolveObject(key);
    if (!resolved) return null;

    const { rangeHeader, contentLength, empty } = formatRangeHeader(options?.range, resolved.size);
    const descriptor: BlobStreamDescriptor = {
      url: resolved.url,
      rangeHeader,
      contentLength,
    };

    const body = createLazyBlobStream(descriptor, async () => {
      if (empty) {
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
      }
      return await this.#backend.openStream(resolved.url, rangeHeader);
    });

    const base = toStoredObject(
      key,
      resolved.size,
      resolved.uploadedAt,
      resolved.contentType,
      resolved.filename,
    );

    return {
      ...base,
      body,
      async arrayBuffer(): Promise<ArrayBuffer> {
        const bytes = await toUint8Array(body);
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      },
    };
  }

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: FilePutOptions,
  ): Promise<StoredObject | null> {
    assertNotReservedSystemKey(key);
    const conditionalCreate = isIfNoneMatchStar(options?.onlyIf);
    // Buffer caller stream BEFORE verifying lease ownership so slow stream reads cannot
    // outlive the lease check right before mutating Private Vercel Blob.
    const bytes = await toUint8Array(value);
    await this.#leaseManager.assertLeaseHeld(this.#client);

    if (conditionalCreate) {
      const existing = await this.#readMeta(key);
      if (existing && existing.locked === 0) {
        return null;
      }
    }

    const contentType = options?.httpMetadata?.contentType ?? BINARY_CONTENT_TYPE;
    const filename = options?.customMetadata?.filename ?? "";

    let uploaded: BlobPutResult;
    try {
      uploaded = await this.#backend.put(key, bytes, {
        contentType,
        allowOverwrite: !conditionalCreate,
        abortSignal: this.#leaseManager.signal,
      });
    } catch (error) {
      if (this.#leaseManager.signal.aborted) {
        throw new StaleLeaseError("Lease lost during blob put");
      }
      if (conditionalCreate && isBlobAlreadyExistsError(error)) {
        return null;
      }
      throw error;
    }

    const uploadedAt = this.#now();
    await this.#upsertMeta({
      key,
      url: uploaded.url,
      contentType,
      filename,
      size: bytes.byteLength,
      uploadedAt,
      locked: 0,
    });

    return toStoredObject(key, bytes.byteLength, uploadedAt, contentType, filename || undefined);
  }

  async delete(keys: string | string[]): Promise<void> {
    const listKeys = (Array.isArray(keys) ? keys : [keys]).filter((k) => k.length > 0);
    if (listKeys.length === 0) return;

    const uniqueKeys = [...new Set(listKeys)];
    for (const k of uniqueKeys) {
      assertNotReservedSystemKey(k);
    }
    const deleteTargets = new Set<string>();
    const nonPresignableKeys: string[] = [];
    const tombstoneKeys: string[] = [];

    for (const k of uniqueKeys) {
      if (isPresignableKey(k)) {
        tombstoneKeys.push(k);
      } else {
        nonPresignableKeys.push(k);
      }
    }

    // Read known canonical URLs in bounded chunks (< 100 SQLite bind limit).
    for (let i = 0; i < uniqueKeys.length; i += DELETE_CHUNK_SIZE) {
      const chunk = uniqueKeys.slice(i, i + DELETE_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rs = await this.#client.execute({
        sql: `SELECT key, url, locked FROM ${BLOB_META_TABLE} WHERE key IN (${placeholders})`,
        args: chunk,
      });
      const found = new Set<string>();
      for (const row of rs.rows) {
        const k = String(row[0] ?? "");
        const url = String(row[1] ?? "");
        const locked = Number(row[2] ?? 0);
        found.add(k);
        if (locked === 0 && url.length > 0) {
          deleteTargets.add(url);
        } else {
          // Locked tombstone rows still need the underlying Blob pathname purged in case
          // a client uploaded late unchecked bytes using an un-expired presigned URL.
          deleteTargets.add(k);
        }
      }
      // Also delete unfinalized pathnames directly (e.g. direct uploads rejected for size mismatch).
      for (const k of chunk) {
        if (!found.has(k)) {
          deleteTargets.add(k);
        }
      }
    }

    // Commit metadata updates under the atomic single-writer lease fence BEFORE deleting from
    // Private Vercel Blob so a deposed/stale Daemon throws StaleLeaseError and deletes 0 blobs.
    // Tombstone BOTH `files/*` and `previews/*` keys (`locked = 1`) so late uploads via
    // un-expired presigned PUT URLs can never become readable again through the head() fallback.
    const stmts: InStatement[] = [];
    for (let i = 0; i < nonPresignableKeys.length; i += DELETE_CHUNK_SIZE) {
      const chunk = nonPresignableKeys.slice(i, i + DELETE_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      stmts.push({
        sql: `DELETE FROM ${BLOB_META_TABLE} WHERE locked = 0 AND key IN (${placeholders})`,
        args: chunk,
      });
    }
    const now = this.#now();
    for (const keyToBlock of tombstoneKeys) {
      stmts.push({
        sql: `INSERT INTO ${BLOB_META_TABLE} (key, url, content_type, filename, size, uploaded_at, locked)
              VALUES (?1, '', '', '', 0, ?2, 1)
              ON CONFLICT (key) DO UPDATE SET
                url = '',
                content_type = '',
                filename = '',
                size = 0,
                uploaded_at = excluded.uploaded_at,
                locked = 1`,
        args: [keyToBlock, now],
      });
    }

    if (stmts.length > 0) {
      await this.#leaseManager.executeFencedBatch(stmts, this.#client);
    } else {
      await this.#leaseManager.assertLeaseHeld(this.#client);
    }

    if (deleteTargets.size > 0) {
      if (this.#leaseManager.signal.aborted) {
        throw new StaleLeaseError("Lease lost before blob delete");
      }
      try {
        await this.#backend.del([...deleteTargets], {
          abortSignal: this.#leaseManager.signal,
        });
      } catch (error) {
        if (this.#leaseManager.signal.aborted) {
          throw new StaleLeaseError("Lease lost during blob delete");
        }
        if (!isBlobNotFoundError(error)) {
          throw error;
        }
      }
    }
  }

  async createMultipartUpload(
    key: string,
    options?: FilePutOptions,
  ): Promise<FileMultipartUpload> {
    assertNotReservedSystemKey(key);
    await this.#leaseManager.assertLeaseHeld(this.#client);

    const contentType = options?.httpMetadata?.contentType ?? BINARY_CONTENT_TYPE;
    const filename = options?.customMetadata?.filename ?? "";
    let created: { uploadId: string; key: string };
    try {
      created = await this.#backend.createMultipartUpload(key, {
        contentType,
        allowOverwrite: !isIfNoneMatchStar(options?.onlyIf),
        abortSignal: this.#leaseManager.signal,
      });
    } catch (error) {
      if (this.#leaseManager.signal.aborted) {
        throw new StaleLeaseError("Lease lost during multipart creation");
      }
      throw error;
    }
    const compositeId = encodeMultipartId(key, created.key, created.uploadId, contentType, filename);
    this.#multipartMeta.set(compositeId, {
      contentType,
      filename,
      partSizes: new Map(),
    });
    return this.#buildMultipartHandle(
      key,
      compositeId,
      created.key,
      created.uploadId,
      contentType,
      filename,
    );
  }

  resumeMultipartUpload(key: string, uploadId: string): FileMultipartUpload {
    assertNotReservedSystemKey(key);
    const { o, k, u, c, f } = decodeMultipartId(uploadId);
    if (o !== key) {
      throw new Error("Multipart upload identifier does not match object key.");
    }
    const tracked = this.#multipartMeta.get(uploadId);
    const contentType = tracked?.contentType ?? c ?? BINARY_CONTENT_TYPE;
    const filename = tracked?.filename ?? f ?? "";
    return this.#buildMultipartHandle(key, uploadId, k, u, contentType, filename);
  }

  async list(options?: { prefix?: string }): Promise<{ objects: Array<{ key: string }> }> {
    const prefix = options?.prefix ?? "";
    const rs =
      prefix.length > 0
        ? await this.#client.execute({
            sql: `SELECT key FROM ${BLOB_META_TABLE} WHERE locked = 0 AND key >= ?1 AND key < ?2 ORDER BY key`,
            args: [prefix, `${prefix}\uffff`],
          })
        : await this.#client.execute({
            sql: `SELECT key FROM ${BLOB_META_TABLE} WHERE locked = 0 ORDER BY key`,
            args: [],
          });

    return {
      objects: rs.rows
        .map((row) => String(row[0] ?? ""))
        .filter((key) => !isReservedSystemKey(key))
        .map((key) => ({ key })),
    };
  }

  /**
   * Atomically records server-verified metadata for a completed direct upload and
   * tombstones `previewKey` if no validated preview was persisted prior to finalization.
   */
  async finalizeDirectUpload(input: FinalizeDirectUploadInput): Promise<void> {
    assertNotReservedSystemKey(input.objectKey);
    assertNotReservedSystemKey(input.previewKey);
    const uploadedAtMs = input.uploadedAt.getTime();
    const now = this.#now();

    await this.#leaseManager.executeFencedBatch(
      [
        {
          sql: `INSERT INTO ${BLOB_META_TABLE} (key, url, content_type, filename, size, uploaded_at, locked)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)
                ON CONFLICT (key) DO UPDATE SET
                  url = excluded.url,
                  content_type = excluded.content_type,
                  filename = excluded.filename,
                  size = excluded.size,
                  uploaded_at = excluded.uploaded_at,
                  locked = 0`,
          args: [
            input.objectKey,
            input.url,
            input.contentType,
            input.filename,
            input.size,
            uploadedAtMs,
          ],
        },
        // If `validateDirectPreview` persisted a verified preview via `keepPreview`, its
        // `locked = 0` row already exists so `INSERT OR IGNORE` preserves it; otherwise this
        // tombstone permanently blocks serving anything uploaded later to the presigned URL.
        {
          sql: `INSERT OR IGNORE INTO ${BLOB_META_TABLE} (key, url, content_type, filename, size, uploaded_at, locked)
                VALUES (?1, '', '', '', 0, ?2, 1)`,
          args: [input.previewKey, now],
        },
      ],
      this.#client,
    );
  }

  async #isMultipartAborted(sdkUploadId: string): Promise<boolean> {
    if (this.#abortedUploads.has(sdkUploadId)) {
      return true;
    }
    const row = await this.#readMeta(abortedMultipartMetaKey(sdkUploadId));
    if (row !== null && row.locked !== 0) {
      this.#abortedUploads.add(sdkUploadId);
      return true;
    }
    return false;
  }

  async #assertMultipartNotAborted(sdkUploadId: string): Promise<void> {
    if (await this.#isMultipartAborted(sdkUploadId)) {
      throw new Error("Multipart upload has been aborted.");
    }
  }

  #buildMultipartHandle(
    key: string,
    compositeId: string,
    blobKey: string,
    sdkUploadId: string,
    fallbackContentType: string,
    fallbackFilename: string,
  ): FileMultipartUpload {
    const self = this;
    return {
      key,
      uploadId: compositeId,
      async uploadPart(partNumber, value) {
        const bytes = await toUint8Array(value);
        await self.#assertMultipartNotAborted(sdkUploadId);
        await self.#leaseManager.assertLeaseHeld(self.#client);
        const tracked = self.#multipartMeta.get(compositeId);
        const contentType = tracked?.contentType ?? fallbackContentType;
        let result: FileMultipartPart;
        try {
          result = await self.#backend.uploadPart(key, bytes, {
            uploadId: sdkUploadId,
            key: blobKey,
            partNumber,
            ...(contentType ? { contentType } : {}),
            abortSignal: self.#leaseManager.signal,
          });
        } catch (error) {
          if (self.#leaseManager.signal.aborted) {
            throw new StaleLeaseError("Lease lost during multipart part upload");
          }
          throw error;
        }
        tracked?.partSizes.set(partNumber, bytes.byteLength);
        return result;
      },
      async complete(uploadedParts) {
        await self.#assertMultipartNotAborted(sdkUploadId);
        await self.#leaseManager.assertLeaseHeld(self.#client);
        const tracked = self.#multipartMeta.get(compositeId);
        const contentType = tracked?.contentType ?? fallbackContentType;
        const filename = tracked?.filename ?? fallbackFilename;
        let completed: BlobPutResult;
        try {
          completed = await self.#backend.completeMultipartUpload(key, uploadedParts, {
            uploadId: sdkUploadId,
            key: blobKey,
            contentType,
            abortSignal: self.#leaseManager.signal,
          });
        } catch (error) {
          if (self.#leaseManager.signal.aborted) {
            throw new StaleLeaseError("Lease lost during multipart completion");
          }
          throw error;
        }
        self.#multipartMeta.delete(compositeId);

        let size: number;
        let uploadedAtMs: number;
        if (
          tracked !== undefined &&
          uploadedParts.every((p) => tracked.partSizes.has(p.partNumber))
        ) {
          size = uploadedParts.reduce(
            (sum, p) => sum + (tracked.partSizes.get(p.partNumber) ?? 0),
            0,
          );
          uploadedAtMs = self.#now();
        } else {
          const info = await self.#backend.head(completed.url, {
            abortSignal: self.#leaseManager.signal,
          });
          size = info?.size ?? 0;
          uploadedAtMs = info?.uploadedAt.getTime() ?? self.#now();
        }

        // Atomically guard publication against a concurrent `abort()` tombstone inside the
        // same lease-fenced batch: if `__mpu_aborted__/<sdkUploadId>` exists (`locked = 1`),
        // `SET locked = NULL` violates the NOT NULL constraint and rolls back metadata publish.
        try {
          await self.#leaseManager.executeFencedBatch(
            [
              {
                sql: `UPDATE ${BLOB_META_TABLE}
                      SET locked = NULL
                      WHERE key = ?1 AND locked = 1`,
                args: [abortedMultipartMetaKey(sdkUploadId)],
              },
              {
                sql: `INSERT INTO ${BLOB_META_TABLE} (key, url, content_type, filename, size, uploaded_at, locked)
                      VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)
                      ON CONFLICT (key) DO UPDATE SET
                        url = excluded.url,
                        content_type = excluded.content_type,
                        filename = excluded.filename,
                        size = excluded.size,
                        uploaded_at = excluded.uploaded_at,
                        locked = 0`,
                args: [key, completed.url, contentType, filename, size, uploadedAtMs],
              },
            ],
            self.#client,
          );
        } catch (error) {
          if (!(error instanceof StaleLeaseError) && (await self.#isMultipartAborted(sdkUploadId))) {
            if (!self.#leaseManager.signal.aborted) {
              await self.#backend
                .del([completed.url], { abortSignal: self.#leaseManager.signal })
                .catch(() => {});
            }
            throw new Error("Multipart upload has been aborted.");
          }
          throw error;
        }

        return toStoredObject(key, size, uploadedAtMs, contentType, filename || undefined);
      },
      async abort() {
        const now = self.#now();
        // Record durable abort tombstone under the lease fence so neither this handle nor
        // any resumed handle across Daemon restarts can later complete this upload.
        await self.#leaseManager.executeFencedBatch(
          [
            {
              sql: `INSERT INTO ${BLOB_META_TABLE} (key, url, content_type, filename, size, uploaded_at, locked)
                    VALUES (?1, '', '', '', 0, ?2, 1)
                    ON CONFLICT (key) DO UPDATE SET
                      url = '',
                      content_type = '',
                      filename = '',
                      size = 0,
                      uploaded_at = excluded.uploaded_at,
                      locked = 1`,
              args: [abortedMultipartMetaKey(sdkUploadId), now],
            },
          ],
          self.#client,
        );
        self.#abortedUploads.add(sdkUploadId);
        self.#multipartMeta.delete(compositeId);
        if (self.#backend.abortMultipartUpload) {
          await self.#backend.abortMultipartUpload(key, {
            uploadId: sdkUploadId,
            key: blobKey,
            abortSignal: self.#leaseManager.signal,
          });
        }
      },
    };
  }

  async #readMeta(key: string): Promise<BlobMetaRow | null> {
    const rs = await this.#client.execute({
      sql: `SELECT key, url, content_type, filename, size, uploaded_at, locked
            FROM ${BLOB_META_TABLE}
            WHERE key = ?1`,
      args: [key],
    });
    const row = rs.rows[0];
    if (!row) return null;
    return {
      key: String(row[0] ?? ""),
      url: String(row[1] ?? ""),
      contentType: String(row[2] ?? BINARY_CONTENT_TYPE),
      filename: String(row[3] ?? ""),
      size: Number(row[4] ?? 0),
      uploadedAt: Number(row[5] ?? 0),
      locked: Number(row[6] ?? 0),
    };
  }

  async #upsertMeta(row: BlobMetaRow): Promise<void> {
    await this.#leaseManager.executeFencedBatch(
      [
        {
          sql: `INSERT INTO ${BLOB_META_TABLE} (key, url, content_type, filename, size, uploaded_at, locked)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                ON CONFLICT (key) DO UPDATE SET
                  url = excluded.url,
                  content_type = excluded.content_type,
                  filename = excluded.filename,
                  size = excluded.size,
                  uploaded_at = excluded.uploaded_at,
                  locked = excluded.locked`,
          args: [
            row.key,
            row.url,
            row.contentType,
            row.filename,
            row.size,
            row.uploadedAt,
            row.locked,
          ],
        },
      ],
      this.#client,
    );
  }

  async #resolveObject(key: string): Promise<{
    url: string;
    size: number;
    uploadedAt: number;
    contentType: string;
    filename: string | undefined;
  } | null> {
    const meta = await this.#readMeta(key);
    if (meta !== null) {
      if (meta.locked !== 0 || meta.url.length === 0) {
        return null;
      }
      return {
        url: meta.url,
        size: meta.size,
        uploadedAt: meta.uploadedAt,
        contentType: meta.contentType,
        filename: meta.filename.length > 0 ? meta.filename : undefined,
      };
    }

    // Unfinalized direct uploads (during `POST .../complete` before `finalize()`) fall back to Blob head.
    const headInfo = await this.#backend.head(key);
    if (!headInfo) return null;
    return {
      url: headInfo.url,
      size: headInfo.size,
      uploadedAt: headInfo.uploadedAt.getTime(),
      contentType: headInfo.contentType || BINARY_CONTENT_TYPE,
      filename: undefined,
    };
  }
}
