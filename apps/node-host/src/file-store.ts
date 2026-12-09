import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { types } from "node:util";
import type {
  DiskFileStore,
  FileGetOptions,
  FileMultipartPart,
  FileMultipartUpload,
  FilePutOptions,
  MemoryFileStore,
  StoredObject,
  StoredObjectBody,
} from "./types.ts";

const MIN_PART_NUMBER = 1;
const MAX_PART_NUMBER = 10_000;
const STREAM_CHUNK_SIZE = 64 * 1024;
const MULTIPART_COPY_CHUNK_SIZE = 256 * 1024;
const MANAGED_DISK_DIRS = ["objects", "blobs", "multipart", "tmp"] as const;

const textEncoder = new TextEncoder();

interface StoredObjectMetadata {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly uploadedMs: number;
  readonly httpMetadata?: { contentType?: string };
  readonly customMetadata?: Record<string, string>;
}

interface StoredObjectWithEtag extends StoredObject {
  readonly etag: string;
}

interface MemoryObjectEntry extends StoredObjectMetadata {
  readonly data: Uint8Array;
}

interface MemoryMultipartPart {
  readonly partNumber: number;
  readonly etag: string;
  readonly data: Uint8Array;
}

interface MemoryMultipartState {
  readonly key: string;
  readonly uploadId: string;
  readonly httpMetadata?: { contentType?: string };
  readonly customMetadata?: Record<string, string>;
  readonly parts: Map<number, MemoryMultipartPart>;
}

interface DiskObjectRecord extends StoredObjectMetadata {
  readonly version: 1;
  readonly blobId: string;
}

interface DiskUploadRecord {
  readonly version: 1;
  readonly key: string;
  readonly uploadId: string;
  readonly httpMetadata?: { contentType?: string };
  readonly customMetadata?: Record<string, string>;
}

interface DiskPartRecord {
  readonly version: 1;
  readonly partNumber: number;
  readonly etag: string;
  readonly size: number;
}

interface ParsedEtagToken {
  readonly wildcard: boolean;
  readonly weak: boolean;
  readonly value: string;
}

interface R2ConditionalLike {
  etagMatches?: unknown;
  etagDoesNotMatch?: unknown;
  uploadedBefore?: unknown;
  uploadedAfter?: unknown;
}

type OnlyIfSnapshot =
  | {
      readonly kind: "headers";
      readonly ifMatch: string | null;
      readonly ifNoneMatch: string | null;
      readonly ifUnmodifiedSince: string | null;
      readonly ifModifiedSince: string | null;
    }
  | {
      readonly kind: "conditional";
      readonly etagMatches?: string;
      readonly etagDoesNotMatch?: string;
      readonly uploadedBeforeMs?: number;
      readonly uploadedAfterMs?: number;
    };

type FileValueInput = ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null;

// ---------------------------------------------------------------------------
// Shared Metadata, Hashing, Normalization & Precondition Helpers
// ---------------------------------------------------------------------------

function cloneHttpMetadata(
  meta?: { contentType?: string },
): { contentType?: string } | undefined {
  if (meta === undefined) {
    return undefined;
  }
  return meta.contentType !== undefined ? { contentType: String(meta.contentType) } : {};
}

function cloneCustomMetadata(
  meta?: Record<string, string>,
): Record<string, string> | undefined {
  if (meta === undefined) {
    return undefined;
  }
  return Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, String(v)]));
}

function buildStoredObject(meta: StoredObjectMetadata): StoredObjectWithEtag {
  return {
    key: meta.key,
    size: meta.size,
    etag: meta.etag,
    uploaded: new Date(meta.uploadedMs),
    ...(meta.httpMetadata !== undefined
      ? { httpMetadata: cloneHttpMetadata(meta.httpMetadata) }
      : {}),
    ...(meta.customMetadata !== undefined
      ? { customMetadata: cloneCustomMetadata(meta.customMetadata) }
      : {}),
  };
}

function md5Hex(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("hex");
}

function sha256Hex(value: string): string {
  // Hash UTF-16 code units so distinct strings containing lone surrogates never collide.
  return createHash("sha256").update(value, "utf16le").digest("hex");
}

function multipartEtag(partEtags: readonly string[]): string {
  const hash = createHash("md5");
  for (const etag of partEtags) {
    hash.update(etag, "hex");
  }
  return `${hash.digest("hex")}-${partEtags.length}`;
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertPartNumber(partNumber: number): void {
  if (
    !Number.isInteger(partNumber) ||
    partNumber < MIN_PART_NUMBER ||
    partNumber > MAX_PART_NUMBER
  ) {
    throw new RangeError(
      `Part number must be an integer between ${MIN_PART_NUMBER} and ${MAX_PART_NUMBER}.`,
    );
  }
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function hasArrayBufferMethod(
  value: object,
): value is { arrayBuffer(): Promise<ArrayBuffer> } {
  return "arrayBuffer" in value && typeof (value as { arrayBuffer?: unknown }).arrayBuffer === "function";
}

function hasGetReaderMethod(
  value: object,
): value is { getReader(): ReadableStreamDefaultReader<unknown> } {
  return "getReader" in value && typeof (value as { getReader?: unknown }).getReader === "function";
}

async function toBytes(value: FileValueInput, allowNull: boolean): Promise<Uint8Array> {
  if (value === null) {
    if (!allowNull) {
      throw new TypeError("Unsupported FileStore value type.");
    }
    return new Uint8Array(0);
  }
  if (typeof value === "string") {
    return textEncoder.encode(value);
  }
  if (types.isArrayBuffer(value)) {
    const copy = new Uint8Array(value.byteLength);
    copy.set(new Uint8Array(value));
    return copy;
  }
  if (ArrayBuffer.isView(value)) {
    const copy = new Uint8Array(value.byteLength);
    copy.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    return copy;
  }
  if (typeof value === "object") {
    if (value instanceof Blob) {
      return new Uint8Array(await value.arrayBuffer());
    }
    if (hasArrayBufferMethod(value)) {
      return new Uint8Array(await value.arrayBuffer()).slice();
    }
    if (value instanceof ReadableStream || hasGetReaderMethod(value)) {
      const reader = value.getReader();
      const chunks: Uint8Array[] = [];
      let totalLength = 0;
      try {
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) {
            break;
          }
          let normalized: Uint8Array;
          if (ArrayBuffer.isView(chunk)) {
            normalized = new Uint8Array(chunk.byteLength);
            normalized.set(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          } else if (types.isArrayBuffer(chunk)) {
            normalized = new Uint8Array(chunk.byteLength);
            normalized.set(new Uint8Array(chunk));
          } else if (typeof chunk === "string") {
            normalized = textEncoder.encode(chunk);
          } else {
            throw new TypeError(
              "ReadableStream chunk must be a Uint8Array, ArrayBufferView, ArrayBuffer, or string.",
            );
          }
          chunks.push(normalized);
          totalLength += normalized.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
      if (chunks.length === 0) {
        return new Uint8Array(0);
      }
      if (chunks.length === 1) {
        return chunks[0]!;
      }
      const out = new Uint8Array(totalLength);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out;
    }
  }
  throw new TypeError("Unsupported FileStore value type.");
}

function resolveRange(
  size: number,
  range?: { offset: number; length: number },
): { start: number; end: number } {
  if (!range) {
    return { start: 0, end: size };
  }
  const { offset: rawOffset, length: rawLength } = range;
  if (
    typeof rawOffset !== "number" ||
    typeof rawLength !== "number" ||
    Number.isNaN(rawOffset) ||
    Number.isNaN(rawLength) ||
    rawOffset < 0 ||
    rawOffset >= size ||
    rawLength <= 0
  ) {
    return { start: 0, end: 0 };
  }
  const start = Math.trunc(rawOffset);
  if (start >= size) {
    return { start: size, end: size };
  }
  if (rawLength === Infinity) {
    return { start, end: size };
  }
  const length = Math.trunc(rawLength);
  if (length <= 0) {
    return { start, end: start };
  }
  return { start, end: Math.min(size, start + length) };
}

function buildStoredObjectBody(meta: StoredObjectMetadata, slice: Uint8Array): StoredObjectBody {
  let offset = 0;
  let bodyUsed = false;

  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        bodyUsed = true;
        if (offset >= slice.byteLength) {
          controller.close();
          return;
        }
        const nextEnd = Math.min(offset + STREAM_CHUNK_SIZE, slice.byteLength);
        controller.enqueue(slice.slice(offset, nextEnd));
        offset = nextEnd;
      },
      cancel() {
        bodyUsed = true;
      },
    },
    { highWaterMark: 0 },
  );

  return {
    ...buildStoredObject(meta),
    body,
    async arrayBuffer(): Promise<ArrayBuffer> {
      if (bodyUsed || body.locked) {
        throw new TypeError("Body has already been used.");
      }
      bodyUsed = true;
      await body.cancel();
      return slice.slice().buffer;
    },
  };
}

function parseEtagList(headerValue: string): ParsedEtagToken[] {
  const fullTrimmed = headerValue.trim();
  if (fullTrimmed === "*") {
    return [{ wildcard: true, weak: false, value: "*" }];
  }

  const tokens: ParsedEtagToken[] = [];
  let inQuotes = false;
  let start = 0;

  const pushRaw = (raw: string): void => {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed === "*") {
      return;
    }
    if (trimmed.startsWith("W/")) {
      const rest = trimmed.slice(2);
      // RFC 9110 §8.8.3: W/ must be immediately followed by a quoted opaque-tag without whitespace.
      if (rest.length < 2 || !rest.startsWith('"') || !rest.endsWith('"')) {
        return;
      }
      if (rest.indexOf('"', 1) !== rest.length - 1) {
        return;
      }
      tokens.push({ wildcard: false, weak: true, value: rest.slice(1, -1) });
      return;
    }
    if (trimmed.startsWith('"')) {
      if (
        trimmed.length < 2 ||
        !trimmed.endsWith('"') ||
        trimmed.indexOf('"', 1) !== trimmed.length - 1
      ) {
        return;
      }
      tokens.push({ wildcard: false, weak: false, value: trimmed.slice(1, -1) });
      return;
    }
    tokens.push({ wildcard: false, weak: false, value: trimmed });
  };

  for (let i = 0; i < headerValue.length; i++) {
    const ch = headerValue[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      pushRaw(headerValue.slice(start, i));
      start = i + 1;
    }
  }
  pushRaw(headerValue.slice(start));
  return tokens;
}

function stripOptionalQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function snapshotOnlyIf(onlyIf: unknown): OnlyIfSnapshot | null {
  if (onlyIf === undefined || onlyIf === null) {
    return null;
  }

  if (typeof (onlyIf as { get?: unknown }).get === "function") {
    const headers = onlyIf as { get(name: string): unknown };
    const getHeader = (name: string): string | null => {
      const value = headers.get(name);
      if (typeof value !== "string") {
        return null;
      }
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    };

    return {
      kind: "headers",
      ifMatch: getHeader("If-Match"),
      ifNoneMatch: getHeader("If-None-Match"),
      ifUnmodifiedSince: getHeader("If-Unmodified-Since"),
      ifModifiedSince: getHeader("If-Modified-Since"),
    };
  }

  if (typeof onlyIf === "object") {
    const cond = onlyIf as R2ConditionalLike;
    const uploadedBeforeMs = types.isDate(cond.uploadedBefore)
      ? cond.uploadedBefore.getTime()
      : undefined;
    const uploadedAfterMs = types.isDate(cond.uploadedAfter)
      ? cond.uploadedAfter.getTime()
      : undefined;

    return {
      kind: "conditional",
      ...(typeof cond.etagMatches === "string" ? { etagMatches: cond.etagMatches } : {}),
      ...(typeof cond.etagDoesNotMatch === "string"
        ? { etagDoesNotMatch: cond.etagDoesNotMatch }
        : {}),
      ...(uploadedBeforeMs !== undefined ? { uploadedBeforeMs } : {}),
      ...(uploadedAfterMs !== undefined ? { uploadedAfterMs } : {}),
    };
  }

  return null;
}

function checkOnlyIf(
  onlyIf: OnlyIfSnapshot | null,
  existing: StoredObjectMetadata | null,
): boolean {
  if (onlyIf === null) {
    return true;
  }

  if (onlyIf.kind === "headers") {
    if (onlyIf.ifMatch !== null) {
      if (existing === null) {
        return false;
      }
      const tags = parseEtagList(onlyIf.ifMatch);
      const matched = tags.some((tag) => tag.wildcard || (!tag.weak && tag.value === existing.etag));
      if (!matched) {
        return false;
      }
    }

    if (onlyIf.ifNoneMatch !== null && existing !== null) {
      const tags = parseEtagList(onlyIf.ifNoneMatch);
      const matched = tags.some((tag) => tag.wildcard || tag.value === existing.etag);
      if (matched) {
        return false;
      }
    }

    if (onlyIf.ifMatch === null && existing !== null && onlyIf.ifUnmodifiedSince !== null) {
      const threshold = Date.parse(onlyIf.ifUnmodifiedSince);
      if (
        Number.isFinite(threshold) &&
        Math.floor(existing.uploadedMs / 1000) * 1000 > Math.floor(threshold / 1000) * 1000
      ) {
        return false;
      }
    }

    if (onlyIf.ifNoneMatch === null && onlyIf.ifModifiedSince !== null) {
      const threshold = Date.parse(onlyIf.ifModifiedSince);
      if (Number.isFinite(threshold)) {
        if (
          existing === null ||
          Math.floor(existing.uploadedMs / 1000) * 1000 <= Math.floor(threshold / 1000) * 1000
        ) {
          return false;
        }
      }
    }

    return true;
  }

  // Defensive fallback for plain R2Conditional objects passed at runtime.
  if (onlyIf.etagMatches !== undefined) {
    if (existing === null) {
      return false;
    }
    if (
      onlyIf.etagMatches.trim() !== "*" &&
      stripOptionalQuotes(onlyIf.etagMatches) !== existing.etag
    ) {
      return false;
    }
  }
  if (onlyIf.etagDoesNotMatch !== undefined && existing !== null) {
    if (
      onlyIf.etagDoesNotMatch.trim() === "*" ||
      stripOptionalQuotes(onlyIf.etagDoesNotMatch) === existing.etag
    ) {
      return false;
    }
  }
  if (
    onlyIf.uploadedBeforeMs !== undefined &&
    Number.isFinite(onlyIf.uploadedBeforeMs) &&
    existing !== null
  ) {
    if (existing.uploadedMs >= onlyIf.uploadedBeforeMs) {
      return false;
    }
  }
  if (onlyIf.uploadedAfterMs !== undefined && Number.isFinite(onlyIf.uploadedAfterMs)) {
    if (existing === null || existing.uploadedMs <= onlyIf.uploadedAfterMs) {
      return false;
    }
  }
  return true;
}

function validateAndSnapshotCompleteParts(
  uploadedParts: FileMultipartPart[],
): FileMultipartPart[] {
  if (!Array.isArray(uploadedParts) || uploadedParts.length === 0) {
    throw new Error("Cannot complete a multipart upload with no parts.");
  }
  const seen = new Set<number>();
  const snapshot: FileMultipartPart[] = [];
  for (const part of uploadedParts) {
    if (typeof part !== "object" || part === null) {
      throw new Error("Invalid multipart part entry.");
    }
    const { partNumber, etag } = part;
    assertPartNumber(partNumber);
    if (seen.has(partNumber)) {
      throw new Error(`Duplicate part number ${partNumber} in multipart completion.`);
    }
    seen.add(partNumber);
    snapshot.push({ partNumber, etag });
  }
  return snapshot;
}

// ---------------------------------------------------------------------------
// Async Synchronization Primitives (DiskFileStore)
// ---------------------------------------------------------------------------

// Reader/writer barrier with direct ownership transfer to avoid microtask slip-in races.
class AsyncBarrier {
  #activeShared = 0;
  #exclusiveActive = false;
  #exclusiveWaiters: Array<() => void> = [];
  #sharedWaiters: Array<() => void> = [];

  async runShared<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#exclusiveActive || this.#exclusiveWaiters.length > 0) {
      await new Promise<void>((resolve) => {
        this.#sharedWaiters.push(resolve);
      });
    } else {
      this.#activeShared++;
    }
    try {
      return await fn();
    } finally {
      this.#activeShared--;
      this.#drain();
    }
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#exclusiveActive || this.#activeShared > 0) {
      await new Promise<void>((resolve) => {
        this.#exclusiveWaiters.push(resolve);
      });
    } else {
      this.#exclusiveActive = true;
    }
    try {
      return await fn();
    } finally {
      this.#exclusiveActive = false;
      this.#drain();
    }
  }

  #drain(): void {
    if (this.#exclusiveActive) {
      return;
    }
    if (this.#exclusiveWaiters.length > 0) {
      if (this.#activeShared === 0) {
        this.#exclusiveActive = true;
        const next = this.#exclusiveWaiters.shift();
        next?.();
      }
      return;
    }
    if (this.#sharedWaiters.length > 0) {
      const waiters = this.#sharedWaiters;
      this.#sharedWaiters = [];
      this.#activeShared += waiters.length;
      for (const resolve of waiters) {
        resolve();
      }
    }
  }
}

async function withKeyedLock<T>(
  locks: Map<string, Promise<void>>,
  id: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = locks.get(id) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  locks.set(id, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(id) === tail) {
      locks.delete(id);
    }
  }
}

// ---------------------------------------------------------------------------
// MemoryFileStore
// ---------------------------------------------------------------------------

export function createMemoryFileStore(): MemoryFileStore {
  const objects = new Map<string, MemoryObjectEntry>();
  const uploads = new Map<string, MemoryMultipartState>();

  function getActiveUpload(key: string, uploadId: string): MemoryMultipartState {
    const upload = uploads.get(uploadId);
    if (!upload || upload.key !== key) {
      throw new Error("The specified multipart upload does not exist.");
    }
    return upload;
  }

  function makeMultipartHandle(key: string, uploadId: string): FileMultipartUpload {
    return {
      key,
      uploadId,
      async uploadPart(partNumber, value): Promise<FileMultipartPart> {
        assertPartNumber(partNumber);
        const initialUpload = getActiveUpload(key, uploadId);
        const bytes = await toBytes(value, false);
        const currentUpload = getActiveUpload(key, uploadId);
        if (currentUpload !== initialUpload) {
          throw new Error("The specified multipart upload does not exist.");
        }
        const etag = md5Hex(bytes);
        currentUpload.parts.set(partNumber, { partNumber, etag, data: bytes });
        return { partNumber, etag };
      },
      async complete(uploadedParts): Promise<StoredObject> {
        const requestedParts = validateAndSnapshotCompleteParts(uploadedParts);
        const upload = getActiveUpload(key, uploadId);

        const selected: MemoryMultipartPart[] = [];
        for (const requested of requestedParts) {
          const stored = upload.parts.get(requested.partNumber);
          if (!stored || stored.etag !== requested.etag) {
            throw new Error(
              `Part ${requested.partNumber} is missing or its ETag does not match.`,
            );
          }
          selected.push(stored);
        }

        selected.sort((a, b) => a.partNumber - b.partNumber);

        let totalLength = 0;
        for (const part of selected) {
          totalLength += part.data.byteLength;
        }
        const assembled = new Uint8Array(totalLength);
        let offset = 0;
        for (const part of selected) {
          assembled.set(part.data, offset);
          offset += part.data.byteLength;
        }

        const entry: MemoryObjectEntry = {
          key,
          size: assembled.byteLength,
          etag: multipartEtag(selected.map((p) => p.etag)),
          uploadedMs: Date.now(),
          ...(upload.httpMetadata !== undefined ? { httpMetadata: upload.httpMetadata } : {}),
          ...(upload.customMetadata !== undefined ? { customMetadata: upload.customMetadata } : {}),
          data: assembled,
        };

        objects.set(key, entry);
        uploads.delete(uploadId);
        return buildStoredObject(entry);
      },
      async abort(): Promise<void> {
        getActiveUpload(key, uploadId);
        uploads.delete(uploadId);
      },
    };
  }

  return {
    async get(key: string, options?: FileGetOptions): Promise<StoredObjectBody | null> {
      const entry = objects.get(key);
      if (!entry) {
        return null;
      }
      const { start, end } = resolveRange(entry.size, options?.range);
      const slice = entry.data.slice(start, end);
      return buildStoredObjectBody(entry, slice);
    },

    async head(key: string): Promise<StoredObject | null> {
      const entry = objects.get(key);
      if (!entry) {
        return null;
      }
      return buildStoredObject(entry);
    },

    async put(key, value, options): Promise<StoredObject | null> {
      const httpMetadata = cloneHttpMetadata(options?.httpMetadata);
      const customMetadata = cloneCustomMetadata(options?.customMetadata);
      const onlyIf = snapshotOnlyIf(options?.onlyIf);
      const bytes = await toBytes(value, true);

      const existing = objects.get(key) ?? null;
      if (!checkOnlyIf(onlyIf, existing)) {
        return null;
      }

      const entry: MemoryObjectEntry = {
        key,
        size: bytes.byteLength,
        etag: md5Hex(bytes),
        uploadedMs: Date.now(),
        ...(httpMetadata !== undefined ? { httpMetadata } : {}),
        ...(customMetadata !== undefined ? { customMetadata } : {}),
        data: bytes,
      };
      objects.set(key, entry);
      return buildStoredObject(entry);
    },

    async delete(keys: string | string[]): Promise<void> {
      const uniqueKeys = typeof keys === "string" ? [keys] : [...new Set(keys)];
      for (const key of uniqueKeys) {
        objects.delete(key);
      }
    },

    async createMultipartUpload(
      key: string,
      options?: FilePutOptions,
    ): Promise<FileMultipartUpload> {
      const uploadId = randomUUID();
      const httpMetadata = cloneHttpMetadata(options?.httpMetadata);
      const customMetadata = cloneCustomMetadata(options?.customMetadata);
      uploads.set(uploadId, {
        key,
        uploadId,
        ...(httpMetadata !== undefined ? { httpMetadata } : {}),
        ...(customMetadata !== undefined ? { customMetadata } : {}),
        parts: new Map(),
      });
      return makeMultipartHandle(key, uploadId);
    },

    resumeMultipartUpload(key: string, uploadId: string): FileMultipartUpload {
      return makeMultipartHandle(key, uploadId);
    },

    async list(options?: { prefix?: string }): Promise<{ objects: Array<{ key: string }> }> {
      const prefix = options?.prefix ?? "";
      const keys: string[] = [];
      for (const key of objects.keys()) {
        if (key.startsWith(prefix)) {
          keys.push(key);
        }
      }
      keys.sort(compareKeys);
      return { objects: keys.map((key) => ({ key })) };
    },

    clear(): void {
      objects.clear();
      uploads.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// DiskFileStore
// ---------------------------------------------------------------------------

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function buildDiskStoredObjectBody(
  meta: StoredObjectMetadata,
  fh: fs.FileHandle,
  start: number,
  end: number,
): StoredObjectBody {
  let pos = start;
  let bodyUsed = false;
  let closed = false;
  let activeRead: Promise<unknown> | null = null;
  let closePromise: Promise<void> | null = null;

  const closeHandle = (): Promise<void> => {
    closed = true;
    if (closePromise === null) {
      closePromise = (async () => {
        if (activeRead !== null) {
          await activeRead.catch(() => {});
        }
        await fh.close().catch(() => {});
      })();
    }
    return closePromise;
  };

  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        bodyUsed = true;
        if (closed) {
          await closeHandle();
          return;
        }
        if (pos >= end) {
          await closeHandle();
          controller.close();
          return;
        }

        const toRead = Math.min(STREAM_CHUNK_SIZE, end - pos);
        const chunk = new Uint8Array(toRead);
        const readPromise = fh.read(chunk, 0, toRead, pos);
        activeRead = readPromise;
        try {
          const { bytesRead } = await readPromise;
          if (activeRead === readPromise) {
            activeRead = null;
          }
          if (closed) {
            await closeHandle();
            return;
          }
          if (bytesRead === 0) {
            await closeHandle();
            controller.close();
            return;
          }
          pos += bytesRead;
          controller.enqueue(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
          if (pos >= end) {
            await closeHandle();
            controller.close();
          }
        } catch (error) {
          if (activeRead === readPromise) {
            activeRead = null;
          }
          const wasCancelled = closed;
          await closeHandle();
          if (!wasCancelled) {
            controller.error(error);
          }
        }
      },
      async cancel() {
        bodyUsed = true;
        await closeHandle();
      },
    },
    { highWaterMark: 0 },
  );

  return {
    ...buildStoredObject(meta),
    body,
    async arrayBuffer(): Promise<ArrayBuffer> {
      if (bodyUsed || body.locked) {
        throw new TypeError("Body has already been used.");
      }
      bodyUsed = true;
      const reader = body.getReader();
      const length = end - start;
      const buffer = new Uint8Array(length);
      let totalRead = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buffer.set(value, totalRead);
          totalRead += value.byteLength;
        }
        return totalRead === length ? buffer.buffer : buffer.subarray(0, totalRead).slice().buffer;
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
        await closeHandle();
      }
    },
  };
}

async function writeAllToHandle(fh: fs.FileHandle, data: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const { bytesWritten } = await fh.write(data, offset, data.byteLength - offset);
    offset += bytesWritten;
  }
}

export function createDiskFileStore(rootDir: string): DiskFileStore {
  const resolvedRoot = path.resolve(rootDir);
  const objectsDir = path.join(resolvedRoot, "objects");
  const blobsDir = path.join(resolvedRoot, "blobs");
  const multipartDir = path.join(resolvedRoot, "multipart");
  const tmpDir = path.join(resolvedRoot, "tmp");

  // Acyclic lock hierarchy: barrier -> uploadLocks -> keyLocks.
  const barrier = new AsyncBarrier();
  const uploadLocks = new Map<string, Promise<void>>();
  const keyLocks = new Map<string, Promise<void>>();

  function objectMetaPath(key: string): string {
    return path.join(objectsDir, `${sha256Hex(key)}.json`);
  }

  function blobFilePath(blobId: string): string {
    return path.join(blobsDir, `${blobId}.bin`);
  }

  function uploadDirPath(uploadId: string): string {
    return path.join(multipartDir, sha256Hex(uploadId));
  }

  function uploadMetaPath(uploadId: string): string {
    return path.join(uploadDirPath(uploadId), "upload.json");
  }

  function partMetaPath(uploadId: string, partNumber: number): string {
    return path.join(uploadDirPath(uploadId), `part-${partNumber}.json`);
  }

  function partDataPath(uploadId: string, partNumber: number): string {
    return path.join(uploadDirPath(uploadId), `part-${partNumber}.bin`);
  }

  async function atomicWriteFile(targetPath: string, data: Uint8Array | string): Promise<void> {
    await Promise.all([
      fs.mkdir(tmpDir, { recursive: true }),
      fs.mkdir(path.dirname(targetPath), { recursive: true }),
    ]);
    const tmpPath = path.join(tmpDir, `${randomUUID()}.tmp`);
    try {
      await fs.writeFile(tmpPath, data);
      await fs.rename(tmpPath, targetPath);
    } catch (error) {
      await fs.unlink(tmpPath).catch(() => {});
      throw error;
    }
  }

  async function readObjectRecord(key: string): Promise<DiskObjectRecord | null> {
    const record = await readJsonFile<DiskObjectRecord>(objectMetaPath(key));
    if (!record || record.key !== key) {
      return null;
    }
    return record;
  }

  async function readUploadRecord(key: string, uploadId: string): Promise<DiskUploadRecord> {
    const record = await readJsonFile<DiskUploadRecord>(uploadMetaPath(uploadId));
    if (!record || record.key !== key || record.uploadId !== uploadId) {
      throw new Error("The specified multipart upload does not exist.");
    }
    return record;
  }

  async function assemblePartsToBlob(
    uploadId: string,
    partNumbers: readonly number[],
  ): Promise<{ blobId: string; totalSize: number }> {
    await Promise.all([
      fs.mkdir(tmpDir, { recursive: true }),
      fs.mkdir(blobsDir, { recursive: true }),
    ]);
    const blobId = randomUUID();
    const tmpPath = path.join(tmpDir, `${randomUUID()}.tmp`);
    const targetBlobPath = blobFilePath(blobId);
    const copyBuf = new Uint8Array(MULTIPART_COPY_CHUNK_SIZE);
    let totalSize = 0;

    let outFh: fs.FileHandle | null = null;
    try {
      outFh = await fs.open(tmpPath, "w");
      for (const partNumber of partNumbers) {
        const inFh = await fs.open(partDataPath(uploadId, partNumber), "r");
        try {
          while (true) {
            const { bytesRead } = await inFh.read(copyBuf, 0, copyBuf.byteLength, null);
            if (bytesRead === 0) {
              break;
            }
            await writeAllToHandle(outFh, copyBuf.subarray(0, bytesRead));
            totalSize += bytesRead;
          }
        } finally {
          await inFh.close();
        }
      }
      await outFh.close();
      outFh = null;
      await fs.rename(tmpPath, targetBlobPath);
      return { blobId, totalSize };
    } catch (error) {
      if (outFh !== null) {
        await outFh.close().catch(() => {});
      }
      await fs.unlink(tmpPath).catch(() => {});
      throw error;
    }
  }

  function makeMultipartHandle(key: string, uploadId: string): FileMultipartUpload {
    return {
      key,
      uploadId,
      async uploadPart(partNumber, value): Promise<FileMultipartPart> {
        assertPartNumber(partNumber);
        // Fail fast before draining potentially large streams if upload is already inactive.
        await barrier.runShared(() => readUploadRecord(key, uploadId));
        const bytes = await toBytes(value, false);
        const etag = md5Hex(bytes);

        return barrier.runShared(() =>
          withKeyedLock(uploadLocks, uploadId, async () => {
            await readUploadRecord(key, uploadId);
            // Drop a replaced part's receipt first, so bytes whose own receipt fails to land
            // can't be completed under the old one's ETag.
            await fs.unlink(partMetaPath(uploadId, partNumber)).catch((error) => {
              if (errorCodeOf(error) !== "ENOENT") {
                throw error;
              }
            });
            await atomicWriteFile(partDataPath(uploadId, partNumber), bytes);
            const partRecord: DiskPartRecord = {
              version: 1,
              partNumber,
              etag,
              size: bytes.byteLength,
            };
            await atomicWriteFile(partMetaPath(uploadId, partNumber), JSON.stringify(partRecord));
            return { partNumber, etag };
          }),
        );
      },

      async complete(uploadedParts): Promise<StoredObject> {
        const requestedParts = validateAndSnapshotCompleteParts(uploadedParts);

        return barrier.runShared(() =>
          withKeyedLock(uploadLocks, uploadId, async () => {
            const upload = await readUploadRecord(key, uploadId);

            const validatedParts: DiskPartRecord[] = [];
            for (const requested of requestedParts) {
              const stored = await readJsonFile<DiskPartRecord>(
                partMetaPath(uploadId, requested.partNumber),
              );
              if (
                !stored ||
                stored.partNumber !== requested.partNumber ||
                stored.etag !== requested.etag
              ) {
                throw new Error(
                  `Part ${requested.partNumber} is missing or its ETag does not match.`,
                );
              }
              validatedParts.push(stored);
            }

            validatedParts.sort((a, b) => a.partNumber - b.partNumber);
            const { blobId, totalSize } = await assemblePartsToBlob(
              uploadId,
              validatedParts.map((part) => part.partNumber),
            );

            const newRecord: DiskObjectRecord = {
              version: 1,
              key,
              size: totalSize,
              etag: multipartEtag(validatedParts.map((part) => part.etag)),
              uploadedMs: Date.now(),
              blobId,
              ...(upload.httpMetadata !== undefined ? { httpMetadata: upload.httpMetadata } : {}),
              ...(upload.customMetadata !== undefined
                ? { customMetadata: upload.customMetadata }
                : {}),
            };

            let committed = false;
            try {
              await withKeyedLock(keyLocks, key, async () => {
                const existing = await readObjectRecord(key);
                await atomicWriteFile(objectMetaPath(key), JSON.stringify(newRecord));
                committed = true;
                if (existing && existing.blobId !== blobId) {
                  await fs.unlink(blobFilePath(existing.blobId)).catch(() => {});
                }
              });
            } catch (error) {
              if (!committed) {
                await fs.unlink(blobFilePath(blobId)).catch(() => {});
              }
              throw error;
            }

            await fs.rm(uploadDirPath(uploadId), { recursive: true, force: true });
            return buildStoredObject(newRecord);
          }),
        );
      },

      async abort(): Promise<void> {
        return barrier.runShared(() =>
          withKeyedLock(uploadLocks, uploadId, async () => {
            await readUploadRecord(key, uploadId);
            await fs.rm(uploadDirPath(uploadId), { recursive: true, force: true });
          }),
        );
      },
    };
  }

  return {
    rootDir: resolvedRoot,

    async get(key: string, options?: FileGetOptions): Promise<StoredObjectBody | null> {
      const range = options?.range
        ? { offset: options.range.offset, length: options.range.length }
        : undefined;
      return barrier.runShared(() =>
        withKeyedLock(keyLocks, key, async () => {
          const record = await readObjectRecord(key);
          if (!record) {
            return null;
          }
          const { start, end } = resolveRange(record.size, range);
          if (end <= start) {
            return buildStoredObjectBody(record, new Uint8Array(0));
          }
          const fh = await fs.open(blobFilePath(record.blobId), "r");
          return buildDiskStoredObjectBody(record, fh, start, end);
        }),
      );
    },

    async head(key: string): Promise<StoredObject | null> {
      return barrier.runShared(async () => {
        const record = await readObjectRecord(key);
        if (!record) {
          return null;
        }
        return buildStoredObject(record);
      });
    },

    async put(key, value, options): Promise<StoredObject | null> {
      const httpMetadata = cloneHttpMetadata(options?.httpMetadata);
      const customMetadata = cloneCustomMetadata(options?.customMetadata);
      const onlyIf = snapshotOnlyIf(options?.onlyIf);
      const bytes = await toBytes(value, true);
      const etag = md5Hex(bytes);

      return barrier.runShared(async () => {
        const blobId = randomUUID();
        const newBlobPath = blobFilePath(blobId);
        await atomicWriteFile(newBlobPath, bytes);

        try {
          return await withKeyedLock(keyLocks, key, async () => {
            const existing = await readObjectRecord(key);
            if (!checkOnlyIf(onlyIf, existing)) {
              await fs.unlink(newBlobPath).catch(() => {});
              return null;
            }

            const newRecord: DiskObjectRecord = {
              version: 1,
              key,
              size: bytes.byteLength,
              etag,
              uploadedMs: Date.now(),
              blobId,
              ...(httpMetadata !== undefined ? { httpMetadata } : {}),
              ...(customMetadata !== undefined ? { customMetadata } : {}),
            };
            await atomicWriteFile(objectMetaPath(key), JSON.stringify(newRecord));
            if (existing && existing.blobId !== blobId) {
              await fs.unlink(blobFilePath(existing.blobId)).catch(() => {});
            }
            return buildStoredObject(newRecord);
          });
        } catch (error) {
          await fs.unlink(newBlobPath).catch(() => {});
          throw error;
        }
      });
    },

    async delete(keys: string | string[]): Promise<void> {
      const uniqueKeys = typeof keys === "string" ? [keys] : [...new Set(keys)];
      if (uniqueKeys.length === 0) {
        return;
      }
      await barrier.runShared(async () => {
        for (const key of uniqueKeys) {
          await withKeyedLock(keyLocks, key, async () => {
            const existing = await readObjectRecord(key);
            if (!existing) {
              return;
            }
            await fs.unlink(objectMetaPath(key)).catch((error) => {
              if (errorCodeOf(error) !== "ENOENT") {
                throw error;
              }
            });
            await fs.unlink(blobFilePath(existing.blobId)).catch(() => {});
          });
        }
      });
    },

    async createMultipartUpload(
      key: string,
      options?: FilePutOptions,
    ): Promise<FileMultipartUpload> {
      const uploadId = randomUUID();
      const httpMetadata = cloneHttpMetadata(options?.httpMetadata);
      const customMetadata = cloneCustomMetadata(options?.customMetadata);
      const record: DiskUploadRecord = {
        version: 1,
        key,
        uploadId,
        ...(httpMetadata !== undefined ? { httpMetadata } : {}),
        ...(customMetadata !== undefined ? { customMetadata } : {}),
      };

      await barrier.runShared(() =>
        withKeyedLock(uploadLocks, uploadId, async () => {
          await atomicWriteFile(uploadMetaPath(uploadId), JSON.stringify(record));
        }),
      );
      return makeMultipartHandle(key, uploadId);
    },

    resumeMultipartUpload(key: string, uploadId: string): FileMultipartUpload {
      return makeMultipartHandle(key, uploadId);
    },

    async list(options?: { prefix?: string }): Promise<{ objects: Array<{ key: string }> }> {
      const prefix = options?.prefix ?? "";
      return barrier.runShared(async () => {
        let entries: string[];
        try {
          entries = await fs.readdir(objectsDir);
        } catch (error) {
          if (errorCodeOf(error) === "ENOENT") {
            return { objects: [] };
          }
          throw error;
        }

        const keys: string[] = [];
        for (const entry of entries) {
          if (!entry.endsWith(".json")) {
            continue;
          }
          const record = await readJsonFile<DiskObjectRecord>(path.join(objectsDir, entry));
          if (record && typeof record.key === "string" && record.key.startsWith(prefix)) {
            keys.push(record.key);
          }
        }
        keys.sort(compareKeys);
        return { objects: keys.map((key) => ({ key })) };
      });
    },

    async clear(): Promise<void> {
      await barrier.runExclusive(async () => {
        // Let every removal settle before the barrier lets other operations in: one that failed
        // fast mustn't let a write land in a directory another removal is still taking away.
        const removals = await Promise.allSettled(
          MANAGED_DISK_DIRS.map((dir) =>
            fs.rm(path.join(resolvedRoot, dir), { recursive: true, force: true }),
          ),
        );
        const failed = removals.find(
          (removal): removal is PromiseRejectedResult => removal.status === "rejected",
        );
        if (failed !== undefined) {
          throw failed.reason;
        }
      });
    },
  };
}
