const BLOB_STREAM_DESCRIPTOR = Symbol.for("@ember/vercel/blob-stream-descriptor");

/**
 * Metadata attached to a lazy `ReadableStream` returned by `VercelBlobFileStore.get()`.
 * Allows the Daemon's HTTP relay to hand off large file/preview downloads to the
 * Fluid Compute Gateway for zero-copy streaming directly from Private Vercel Blob
 * without buffering or moving file bytes through Redis or Daemon memory.
 */
export interface BlobStreamDescriptor {
  readonly url: string;
  readonly rangeHeader: string | undefined;
  readonly contentLength: number;
}

export interface ByteRangeSpec {
  readonly offset: number;
  readonly length: number;
}

export function formatRangeHeader(
  range: ByteRangeSpec | undefined,
  totalSize: number,
): { rangeHeader: string | undefined; contentLength: number; empty: boolean } {
  if (range === undefined) {
    return {
      rangeHeader: undefined,
      contentLength: totalSize,
      empty: totalSize <= 0,
    };
  }
  if (range.length <= 0 || range.offset >= totalSize) {
    return { rangeHeader: undefined, contentLength: 0, empty: true };
  }
  const start = Math.max(0, Math.trunc(range.offset));
  const end = Math.min(totalSize - 1, start + Math.trunc(range.length) - 1);
  if (end < start) {
    return { rangeHeader: undefined, contentLength: 0, empty: true };
  }
  return {
    rangeHeader: `bytes=${start}-${end}`,
    contentLength: end - start + 1,
    empty: false,
  };
}

/**
 * Creates a lazy `ReadableStream<Uint8Array>` tagged with `descriptor`.
 * `openStream()` is NOT invoked until a consumer pulls bytes (or calls `arrayBuffer()`),
 * so returning this stream untouched in a `Response` costs zero upstream bytes on the Daemon.
 */
export function createLazyBlobStream(
  descriptor: BlobStreamDescriptor,
  openStream: () => Promise<ReadableStream<Uint8Array>>,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let opened = false;
  let cancelled = false;
  let cancelReason: unknown;

  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (cancelled) {
          return;
        }
        if (descriptor.contentLength <= 0) {
          controller.close();
          return;
        }
        if (!opened) {
          opened = true;
          const upstream = await openStream();
          if (cancelled) {
            await upstream.cancel(cancelReason).catch(() => {});
            return;
          }
          reader = upstream.getReader();
        }
        if (reader === null || cancelled) {
          return;
        }
        const active = reader;
        const { done, value } = await active.read();
        if (cancelled) {
          if (reader === active) {
            reader = null;
          }
          await active.cancel(cancelReason).catch(() => {});
          return;
        }
        if (done) {
          if (reader === active) {
            reader = null;
          }
          active.releaseLock();
          controller.close();
          return;
        }
        controller.enqueue(value);
      },
      async cancel(reason) {
        cancelled = true;
        cancelReason = reason;
        if (reader !== null) {
          const active = reader;
          reader = null;
          await active.cancel(reason).catch(() => {});
        }
      },
    },
    // Prevent ReadableStream's default highWaterMark of 1 from invoking pull()
    // eagerly before any consumer reads bytes (preserves 0-byte Gateway handoff).
    { highWaterMark: 0 },
  );

  Object.defineProperty(stream, BLOB_STREAM_DESCRIPTOR, {
    value: descriptor,
    enumerable: false,
    configurable: false,
    writable: false,
  });

  return stream;
}

/**
 * Extracts the private blob stream descriptor if `body` is an untouched lazy blob stream
 * created by `createLazyBlobStream()`.
 */
export function getBlobStreamDescriptor(body: unknown): BlobStreamDescriptor | null {
  if (body === null || typeof body !== "object") return null;
  const candidate = (body as Record<symbol, unknown>)[BLOB_STREAM_DESCRIPTOR];
  if (candidate === null || typeof candidate !== "object") return null;
  const desc = candidate as Partial<BlobStreamDescriptor>;
  if (typeof desc.url !== "string" || typeof desc.contentLength !== "number") {
    return null;
  }
  return desc as BlobStreamDescriptor;
}
