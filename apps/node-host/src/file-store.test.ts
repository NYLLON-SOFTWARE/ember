import { createRequire, syncBuiltinESMExports } from "node:module";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDiskFileStore, createMemoryFileStore } from "./file-store.ts";
import type { FileStore } from "./types.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

async function readStreamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function streamFromChunks(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      if (!chunk) {
        controller.close();
        return;
      }
      index++;
      controller.enqueue(chunk);
    },
  });
}

function makePatternBytes(length: number, seed = 0): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    bytes[i] = (i * 31 + seed) & 0xff;
  }
  return bytes;
}

interface StoreHandle {
  store: FileStore & { clear(): void | Promise<void> };
  cleanup: () => Promise<void>;
}

function describeFileStoreContract(
  label: string,
  createStore: () => Promise<StoreHandle>,
): void {
  describe(`FileStore contract (${label})`, () => {
    let handle: StoreHandle | null = null;

    afterEach(async () => {
      vi.useRealTimers();
      if (handle) {
        const current = handle;
        handle = null;
        await current.cleanup();
      }
    });

    async function setup(): Promise<StoreHandle["store"]> {
      handle = await createStore();
      return handle.store;
    }

    it("handles absent keys, put/head/get basics, body presence, and metadata isolation", async () => {
      const store = await setup();

      expect(await store.head("missing")).toBeNull();
      expect(await store.get("missing")).toBeNull();

      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-05-01T12:34:56.789Z"));

      const httpMetadata: { contentType?: string } = { contentType: "text/plain; charset=utf-8" };
      const customMetadata: Record<string, string> = {
        filename: "hello.txt",
        __proto__: "safe-value",
      };
      // Ensure __proto__ is set as an own property for prototype-pollution verification.
      Object.defineProperty(customMetadata, "__proto__", {
        value: "safe-value",
        enumerable: true,
        configurable: true,
        writable: true,
      });

      const putObj = await store.put("docs/hello.txt", "hello world", {
        httpMetadata,
        customMetadata,
      });
      expect(putObj).not.toBeNull();
      expect("body" in putObj!).toBe(false);
      expect(putObj!.key).toBe("docs/hello.txt");
      expect(putObj!.size).toBe(11);
      expect(putObj!.uploaded).toBeInstanceOf(Date);
      expect(putObj!.uploaded.toISOString()).toBe("2026-05-01T12:34:56.789Z");
      expect(putObj!.httpMetadata).toEqual({ contentType: "text/plain; charset=utf-8" });
      expect(putObj!.customMetadata?.filename).toBe("hello.txt");
      expect(Object.hasOwn(putObj!.customMetadata!, "__proto__")).toBe(true);
      expect(putObj!.customMetadata!["__proto__"]).toBe("safe-value");
      expect(Object.getPrototypeOf(putObj!.customMetadata)).toBe(Object.prototype);

      // Mutating caller options and returned objects must not alter stored metadata or Date.
      httpMetadata.contentType = "mutated/type";
      customMetadata.filename = "mutated.txt";
      putObj!.uploaded.setTime(0);
      if (putObj!.httpMetadata) {
        putObj!.httpMetadata.contentType = "also/mutated";
      }
      if (putObj!.customMetadata) {
        putObj!.customMetadata.filename = "also-mutated.txt";
      }

      const headObj = await store.head("docs/hello.txt");
      expect(headObj).not.toBeNull();
      expect("body" in headObj!).toBe(false);
      expect(headObj!.size).toBe(11);
      expect(headObj!.uploaded.toISOString()).toBe("2026-05-01T12:34:56.789Z");
      expect(headObj!.httpMetadata).toEqual({ contentType: "text/plain; charset=utf-8" });
      expect(headObj!.customMetadata?.filename).toBe("hello.txt");
      expect(Object.hasOwn(headObj!.customMetadata!, "__proto__")).toBe(true);
      expect(headObj!.customMetadata!["__proto__"]).toBe("safe-value");

      const getObj = await store.get("docs/hello.txt");
      expect(getObj).not.toBeNull();
      expect("body" in getObj!).toBe(true);
      expect(getObj!.body).toBeInstanceOf(ReadableStream);
      expect(getObj!.uploaded).toBeInstanceOf(Date);
      expect(getObj!.uploaded.toISOString()).toBe("2026-05-01T12:34:56.789Z");
      expect(textDecoder.decode(await getObj!.arrayBuffer())).toBe("hello world");
    });

    it("supports every put value type, defensive copies, cross-realm buffers, and failing streams", async () => {
      const store = await setup();

      // null -> 0 bytes
      const nullObj = await store.put("null-key", null);
      expect(nullObj?.size).toBe(0);
      expect((await (await store.get("null-key"))!.arrayBuffer()).byteLength).toBe(0);

      // UTF-8 string with emoji
      const emoji = "Ember 🔥🚀 café";
      await store.put("str-key", emoji);
      expect(textDecoder.decode(await (await store.get("str-key"))!.arrayBuffer())).toBe(emoji);

      // ArrayBuffer + caller mutation isolation
      const ab = new Uint8Array([1, 2, 3, 4]).buffer;
      await store.put("ab-key", ab);
      new Uint8Array(ab).fill(99);
      expect(new Uint8Array(await (await store.get("ab-key"))!.arrayBuffer())).toEqual(
        new Uint8Array([1, 2, 3, 4]),
      );

      // Sliced Uint8Array with non-zero byteOffset + caller mutation isolation
      const full = new Uint8Array([10, 20, 30, 40, 50, 60]);
      const sliced = full.subarray(2, 5);
      await store.put("u8-slice", sliced);
      full.fill(0);
      expect(new Uint8Array(await (await store.get("u8-slice"))!.arrayBuffer())).toEqual(
        new Uint8Array([30, 40, 50]),
      );

      // Pooled Node Buffer subarray
      const buf = Buffer.from("xx-buffer-slice-yy").subarray(3, 15);
      await store.put("buf-slice", buf);
      expect(textDecoder.decode(await (await store.get("buf-slice"))!.arrayBuffer())).toBe(
        "buffer-slice",
      );

      // DataView with non-zero byteOffset
      const dvBacking = new Uint8Array([0, 1, 2, 3, 4, 5, 6]).buffer;
      const dv = new DataView(dvBacking, 2, 3);
      await store.put("dv-key", dv);
      expect(new Uint8Array(await (await store.get("dv-key"))!.arrayBuffer())).toEqual(
        new Uint8Array([2, 3, 4]),
      );

      // Int32Array with non-zero byteOffset
      const i32Backing = new Int32Array([11, 22, 33, 44]);
      const i32Slice = new Int32Array(i32Backing.buffer, 4, 2);
      await store.put("i32-key", i32Slice);
      const expectedI32 = new Uint8Array(i32Backing.buffer, 4, 8).slice();
      expect(new Uint8Array(await (await store.get("i32-key"))!.arrayBuffer())).toEqual(
        expectedI32,
      );

      // Blob and File
      await store.put("blob-key", new Blob(["blob-body"], { type: "text/plain" }));
      expect(textDecoder.decode(await (await store.get("blob-key"))!.arrayBuffer())).toBe(
        "blob-body",
      );
      await store.put("file-key", new File(["file-body"], "note.txt", { type: "text/plain" }));
      expect(textDecoder.decode(await (await store.get("file-key"))!.arrayBuffer())).toBe(
        "file-body",
      );

      // Multi-chunk ReadableStream and empty ReadableStream
      await store.put(
        "stream-multi",
        streamFromChunks([textEncoder.encode("chunk-1-"), textEncoder.encode("chunk-2")]),
      );
      expect(textDecoder.decode(await (await store.get("stream-multi"))!.arrayBuffer())).toBe(
        "chunk-1-chunk-2",
      );
      await store.put("stream-empty", streamFromChunks([]));
      expect((await (await store.get("stream-empty"))!.arrayBuffer()).byteLength).toBe(0);

      // Cross-realm ArrayBuffer & Uint8Array
      const vmAb = vm.runInNewContext("new Uint8Array([7, 8, 9]).buffer") as ArrayBuffer;
      const vmU8 = vm.runInNewContext("new Uint8Array([1, 2, 3, 4, 5]).subarray(1, 4)") as Uint8Array;
      await store.put("vm-ab", vmAb);
      await store.put("vm-u8", vmU8);
      expect(new Uint8Array(await (await store.get("vm-ab"))!.arrayBuffer())).toEqual(
        new Uint8Array([7, 8, 9]),
      );
      expect(new Uint8Array(await (await store.get("vm-u8"))!.arrayBuffer())).toEqual(
        new Uint8Array([2, 3, 4]),
      );

      // Failing ReadableStream rejects without creating or overwriting stored objects
      await store.put("keep-me", "original");
      const failingStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(textEncoder.encode("partial"));
        },
        pull(controller) {
          controller.error(new Error("boom-stream"));
        },
      });
      await expect(store.put("keep-me", failingStream)).rejects.toThrow("boom-stream");
      expect(textDecoder.decode(await (await store.get("keep-me"))!.arrayBuffer())).toBe("original");
      await expect(
        store.put(
          "never-created",
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error("nope"));
            },
          }),
        ),
      ).rejects.toThrow("nope");
      expect(await store.head("never-created")).toBeNull();
    });

    it("supports range reads, edge ranges, fresh streams, body-use guards, and pipeTo", async () => {
      const store = await setup();
      await store.put("alpha", "0123456789");
      await store.put("empty", null);

      // Standard slice
      const mid = await store.get("alpha", { range: { offset: 2, length: 4 } });
      expect(mid?.size).toBe(10);
      expect(textDecoder.decode(await readStreamToBytes(mid!.body))).toBe("2345");

      // Same slice via arrayBuffer()
      const midAb = await store.get("alpha", { range: { offset: 2, length: 4 } });
      const buf = await midAb!.arrayBuffer();
      expect(buf.byteLength).toBe(4);
      expect(textDecoder.decode(buf)).toBe("2345");

      // Overflow tail clamps to [offset, size)
      const tail = await store.get("alpha", { range: { offset: 7, length: 100 } });
      expect(tail?.size).toBe(10);
      expect(textDecoder.decode(await tail!.arrayBuffer())).toBe("789");

      // Infinity length reads through end
      const infLen = await store.get("alpha", { range: { offset: 2, length: Infinity } });
      expect(infLen?.size).toBe(10);
      expect(textDecoder.decode(await infLen!.arrayBuffer())).toBe("23456789");

      // Empty/out-of-bounds/negative/NaN ranges all return 0 bytes and preserve full size
      const emptyRanges = [
        { offset: 10, length: 5 },
        { offset: 99, length: 5 },
        { offset: Infinity, length: 5 },
        { offset: 0, length: 0 },
        { offset: 2, length: -5 },
        { offset: -1, length: 4 },
        { offset: -Infinity, length: 4 },
        { offset: Number.NaN, length: 4 },
        { offset: 0, length: Number.NaN },
      ];
      for (const range of emptyRanges) {
        const res = await store.get("alpha", { range });
        expect(res?.size).toBe(10);
        expect((await res!.arrayBuffer()).byteLength).toBe(0);
      }

      const emptyObjRange = await store.get("empty", { range: { offset: 0, length: 10 } });
      expect(emptyObjRange?.size).toBe(0);
      expect((await emptyObjRange!.arrayBuffer()).byteLength).toBe(0);

      // Two independent get() calls return fresh streams & isolated snapshots
      const r1 = await store.get("alpha");
      const r2 = await store.get("alpha");
      await r1!.body.cancel();
      // Subsequent overwrite or delete must not corrupt r2 snapshot
      await store.put("alpha", "OVERWRITTEN");
      await store.delete("alpha");
      const r2Bytes = await r2!.arrayBuffer();
      expect(textDecoder.decode(r2Bytes)).toBe("0123456789");

      // Mutating returned ArrayBuffer or stream chunk does not mutate store
      await store.put("mutate-check", new Uint8Array([1, 2, 3, 4]));
      const m1 = await store.get("mutate-check");
      const ab1 = await m1!.arrayBuffer();
      new Uint8Array(ab1).fill(255);
      const m2 = await store.get("mutate-check");
      const streamBytes = await readStreamToBytes(m2!.body);
      streamBytes.fill(123);
      const m3 = await store.get("mutate-check");
      expect(new Uint8Array(await m3!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));

      // Body reuse guards: calling arrayBuffer() twice or after reading/locking/cancelling body rejects with TypeError
      const once = await store.get("mutate-check");
      await once!.arrayBuffer();
      await expect(once!.arrayBuffer()).rejects.toThrow(TypeError);

      const afterRead = await store.get("mutate-check");
      await readStreamToBytes(afterRead!.body);
      await expect(afterRead!.arrayBuffer()).rejects.toThrow(TypeError);

      const afterCancel = await store.get("mutate-check");
      await afterCancel!.body.cancel();
      await expect(afterCancel!.arrayBuffer()).rejects.toThrow(TypeError);

      const afterLock = await store.get("mutate-check");
      const lockReader = afterLock!.body.getReader();
      await expect(afterLock!.arrayBuffer()).rejects.toThrow(TypeError);
      lockReader.releaseLock();
      await afterLock!.body.cancel();

      // Multi-chunk pipeTo({ preventClose: true }) across > 64 KiB payload (files/serving.ts:149)
      const large = makePatternBytes(150 * 1024, 7);
      await store.put("large-pipe", large);
      const pipedChunks: Uint8Array[] = [];
      let closed = false;
      const writable = new WritableStream<Uint8Array>({
        write(chunk) {
          pipedChunks.push(chunk);
        },
        close() {
          closed = true;
        },
      });
      const gotLarge = await store.get("large-pipe");
      await gotLarge!.body.pipeTo(writable, { preventClose: true });
      expect(closed).toBe(false);
      expect(pipedChunks.length).toBeGreaterThanOrEqual(3);
      await writable.close();
      expect(closed).toBe(true);
      const combined = new Uint8Array(large.byteLength);
      let pos = 0;
      for (const c of pipedChunks) {
        combined.set(c, pos);
        pos += c.byteLength;
      }
      expect(Buffer.compare(combined, large)).toBe(0);
    });

    it("enforces onlyIf conditional put headers and concurrent If-None-Match races", async () => {
      const store = await setup();

      // If-None-Match: "*" on absent key succeeds
      const created = await store.put("race-key", "first", {
        httpMetadata: { contentType: "text/plain" },
        onlyIf: new Headers({ "If-None-Match": "*" }),
      });
      expect(created).not.toBeNull();
      const etag = (created as unknown as { etag: string }).etag;
      expect(typeof etag).toBe("string");

      // If-None-Match: "*" (including lowercase header name) on existing key returns null without overwriting
      const conflict1 = await store.put("race-key", "second", {
        onlyIf: new Headers({ "If-None-Match": "*" }),
      });
      expect(conflict1).toBeNull();
      const conflict2 = await store.put("race-key", "third", {
        onlyIf: new Headers({ "if-none-match": "*" }),
      });
      expect(conflict2).toBeNull();
      expect(textDecoder.decode(await (await store.get("race-key"))!.arrayBuffer())).toBe("first");

      // Concurrent If-None-Match: "*" race -> exactly one winner
      const [a, b] = await Promise.all([
        store.put("concurrent-once", "winner-a", {
          onlyIf: new Headers({ "If-None-Match": "*" }),
        }),
        store.put("concurrent-once", "winner-b", {
          onlyIf: new Headers({ "If-None-Match": "*" }),
        }),
      ]);
      const winners = [a, b].filter((item) => item !== null);
      expect(winners).toHaveLength(1);
      const storedText = textDecoder.decode(
        await (await store.get("concurrent-once"))!.arrayBuffer(),
      );
      expect(["winner-a", "winner-b"]).toContain(storedText);

      // If-Match: "*" fails on absent key, succeeds on existing key
      expect(
        await store.put("no-such-key", "data", { onlyIf: new Headers({ "If-Match": "*" }) }),
      ).toBeNull();
      const matchedWildcard = await store.put("race-key", "updated-1", {
        onlyIf: new Headers({ "If-Match": "*" }),
      });
      expect(matchedWildcard).not.toBeNull();
      const etag1 = (matchedWildcard as unknown as { etag: string }).etag;

      // If-Match with mismatched ETag or weak W/"<etag>" returns null (strong comparison)
      expect(
        await store.put("race-key", "nope", { onlyIf: new Headers({ "If-Match": '"wrong"' }) }),
      ).toBeNull();
      expect(
        await store.put("race-key", "nope", {
          onlyIf: new Headers({ "If-Match": `W/"${etag1}"` }),
        }),
      ).toBeNull();

      // If-Match with quoted, unquoted, and comma-separated ETag lists succeeds
      const matchedQuoted = await store.put("race-key", "updated-2", {
        onlyIf: new Headers({ "If-Match": `"${etag1}"` }),
      });
      expect(matchedQuoted).not.toBeNull();
      const etag2 = (matchedQuoted as unknown as { etag: string }).etag;

      const matchedUnquoted = await store.put("race-key", "updated-3", {
        onlyIf: new Headers({ "If-Match": etag2 }),
      });
      expect(matchedUnquoted).not.toBeNull();
      const etag3 = (matchedUnquoted as unknown as { etag: string }).etag;

      const matchedList = await store.put("race-key", "updated-4", {
        onlyIf: new Headers({ "If-Match": `"bad", "${etag3}"` }),
      });
      expect(matchedList).not.toBeNull();
      const etag4 = (matchedList as unknown as { etag: string }).etag;

      // If-None-Match with quoted, unquoted, weak W/"<etag>", and comma-separated ETag returns null
      expect(
        await store.put("race-key", "nope", {
          onlyIf: new Headers({ "If-None-Match": `"${etag4}"` }),
        }),
      ).toBeNull();
      expect(
        await store.put("race-key", "nope", {
          onlyIf: new Headers({ "If-None-Match": etag4 }),
        }),
      ).toBeNull();
      expect(
        await store.put("race-key", "nope", {
          onlyIf: new Headers({ "If-None-Match": `W/"${etag4}"` }),
        }),
      ).toBeNull();
      expect(
        await store.put("race-key", "nope", {
          onlyIf: new Headers({ "If-None-Match": `"other", W/"${etag4}"` }),
        }),
      ).toBeNull();

      // Non-matching If-None-Match overwrites
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-07-01T12:00:00.000Z"));
      const overwritten = await store.put("race-key", "updated-5", {
        onlyIf: new Headers({ "If-None-Match": '"different-etag"' }),
      });
      expect(overwritten).not.toBeNull();
      expect(textDecoder.decode(await (await store.get("race-key"))!.arrayBuffer())).toBe(
        "updated-5",
      );

      // If-Unmodified-Since and If-Modified-Since
      expect(
        await store.put("race-key", "too-old", {
          onlyIf: new Headers({ "If-Unmodified-Since": "Wed, 01 Jul 2026 11:59:59 GMT" }),
        }),
      ).toBeNull();
      expect(
        await store.put("race-key", "updated-6", {
          onlyIf: new Headers({ "If-Unmodified-Since": "Wed, 01 Jul 2026 12:00:00 GMT" }),
        }),
      ).not.toBeNull();
      expect(
        await store.put("race-key", "not-modified", {
          onlyIf: new Headers({ "If-Modified-Since": "Wed, 01 Jul 2026 12:00:00 GMT" }),
        }),
      ).toBeNull();
      expect(
        await store.put("race-key", "updated-7", {
          onlyIf: new Headers({ "If-Modified-Since": "Wed, 01 Jul 2026 11:59:59 GMT" }),
        }),
      ).not.toBeNull();
      expect(textDecoder.decode(await (await store.get("race-key"))!.arrayBuffer())).toBe(
        "updated-7",
      );

      // Invalid If-Modified-Since date must be ignored per RFC 9110 §13.1.3 on BOTH absent and existing keys
      const invalidDateAbsent = await store.put("invalid-ims-key", "created-despite-bad-date", {
        onlyIf: new Headers({ "If-Modified-Since": "not-a-valid-http-date" }),
      });
      expect(invalidDateAbsent).not.toBeNull();
      expect(
        textDecoder.decode(await (await store.get("invalid-ims-key"))!.arrayBuffer()),
      ).toBe("created-despite-bad-date");
      const invalidDateExisting = await store.put("invalid-ims-key", "updated-despite-bad-date", {
        onlyIf: new Headers({ "If-Modified-Since": "not-a-valid-http-date" }),
      });
      expect(invalidDateExisting).not.toBeNull();
      expect(
        textDecoder.decode(await (await store.get("invalid-ims-key"))!.arrayBuffer()),
      ).toBe("updated-despite-bad-date");

      // RFC 9110 §8.8.3 / §13.1.1 / §13.1.2: whitespace after W/ and wildcard "*" inside comma list must NOT match
      const strictObj = await store.put("strict-etag-key", "v1");
      const strictEtag = (strictObj as unknown as { etag: string }).etag;

      expect(
        await store.put("strict-etag-key", "rejected-space-weak", {
          onlyIf: new Headers({ "If-Match": `W/ "${strictEtag}"` }),
        }),
      ).toBeNull();
      expect(
        await store.put("strict-etag-key", "rejected-list-wildcard", {
          onlyIf: new Headers({ "If-Match": '"other", *' }),
        }),
      ).toBeNull();

      const allowedSpaceWeak = await store.put("strict-etag-key", "v2", {
        onlyIf: new Headers({ "If-None-Match": `W/ "${strictEtag}"` }),
      });
      expect(allowedSpaceWeak).not.toBeNull();
      const allowedListWildcard = await store.put("strict-etag-key", "v3", {
        onlyIf: new Headers({ "If-None-Match": '"other", *' }),
      });
      expect(allowedListWildcard).not.toBeNull();
      expect(
        textDecoder.decode(await (await store.get("strict-etag-key"))!.arrayBuffer()),
      ).toBe("v3");
    });

    it("snapshots onlyIf synchronously across slow streams and supports cross-realm Date conditionals", async () => {
      const store = await setup();

      // Mutating onlyIf Headers while a slow ReadableStream drains must not bypass If-None-Match: "*"
      await store.put("slow-onlyif-headers", "original");
      let releaseHeadersStream!: () => void;
      const slowHeadersStream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(textEncoder.encode("overwritten"));
          await new Promise<void>((resolve) => {
            releaseHeadersStream = resolve;
          });
          controller.close();
        },
      });
      const headers = new Headers({ "If-None-Match": "*" });
      const pendingHeaderPut = store.put("slow-onlyif-headers", slowHeadersStream, {
        onlyIf: headers,
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      headers.delete("If-None-Match");
      releaseHeadersStream();
      expect(await pendingHeaderPut).toBeNull();
      expect(
        textDecoder.decode(await (await store.get("slow-onlyif-headers"))!.arrayBuffer()),
      ).toBe("original");

      // Cross-realm Date in plain R2Conditional (uploadedBefore / uploadedAfter)
      const seeded = await store.put("cross-realm-cond", "seed");
      expect(seeded).not.toBeNull();
      const uploadedMs = seeded!.uploaded.getTime();
      const vmPast = vm.runInNewContext(`new Date(${uploadedMs - 10_000})`) as Date;
      const vmFuture = vm.runInNewContext(`new Date(${uploadedMs + 10_000})`) as Date;

      expect(
        await store.put("cross-realm-cond", "fail-before", {
          onlyIf: { uploadedBefore: vmPast } as unknown as Headers,
        }),
      ).toBeNull();
      expect(
        await store.put("cross-realm-cond", "fail-after", {
          onlyIf: { uploadedAfter: vmFuture } as unknown as Headers,
        }),
      ).toBeNull();

      // Mutating cross-realm Date while a slow ReadableStream drains must not bypass uploadedBefore
      let releaseDateStream!: () => void;
      const slowDateStream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(textEncoder.encode("mutated-date-overwrite"));
          await new Promise<void>((resolve) => {
            releaseDateStream = resolve;
          });
          controller.close();
        },
      });
      const mutableVmPast = vm.runInNewContext(`new Date(${uploadedMs - 10_000})`) as Date;
      const pendingDatePut = store.put("cross-realm-cond", slowDateStream, {
        onlyIf: { uploadedBefore: mutableVmPast } as unknown as Headers,
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      mutableVmPast.setTime(uploadedMs + 60_000);
      releaseDateStream();
      expect(await pendingDatePut).toBeNull();
      expect(
        textDecoder.decode(await (await store.get("cross-realm-cond"))!.arrayBuffer()),
      ).toBe("seed");

      // Matching cross-realm uploadedBefore (future) and uploadedAfter (past) both succeed
      const updatedBefore = await store.put("cross-realm-cond", "ok-before", {
        onlyIf: { uploadedBefore: vmFuture } as unknown as Headers,
      });
      expect(updatedBefore).not.toBeNull();
      const updatedAfter = await store.put("cross-realm-cond", "ok-after", {
        onlyIf: { uploadedAfter: vmPast } as unknown as Headers,
      });
      expect(updatedAfter).not.toBeNull();
      expect(
        textDecoder.decode(await (await store.get("cross-realm-cond"))!.arrayBuffer()),
      ).toBe("ok-after");
    });

    it("keeps distinct lone UTF-16 surrogate keys isolated without collision", async () => {
      const store = await setup();

      await store.put("\uD800", "alpha");
      await store.put("\uD801", "beta");

      const gotA = await store.get("\uD800");
      const gotB = await store.get("\uD801");
      expect(gotA).not.toBeNull();
      expect(gotB).not.toBeNull();
      expect(textDecoder.decode(await gotA!.arrayBuffer())).toBe("alpha");
      expect(textDecoder.decode(await gotB!.arrayBuffer())).toBe("beta");
      expect((await store.list()).objects.map((o) => o.key)).toEqual(["\uD800", "\uD801"]);

      await store.delete("\uD800");
      expect(await store.head("\uD800")).toBeNull();
      expect(textDecoder.decode(await (await store.get("\uD801"))!.arrayBuffer())).toBe("beta");
    });

    it("supports delete, prefix list with UTF-16 sorting, and overlapping Ember prefix keys", async () => {
      const store = await setup();

      await store.put("a", "1");
      await store.put("a/b", "2");
      await store.put("a0", "3");
      await store.put("B", "4");
      await store.put("Z", "5");
      await store.put("_", "6");

      // Active multipart upload must never appear in list()
      const pending = await store.createMultipartUpload("a/pending");
      await pending.uploadPart(1, "part");

      const all = await store.list();
      expect(all.objects.map((o) => o.key)).toEqual(["B", "Z", "_", "a", "a/b", "a0"]);

      const prefixed = await store.list({ prefix: "a" });
      expect(prefixed.objects.map((o) => o.key)).toEqual(["a", "a/b", "a0"]);

      // Overlapping Ember avatar/logo key patterns
      await store.put("avatars/abc", "full");
      await store.put("avatars/abc/512", "512");
      await store.put("avatars/abc/192", "192");

      const avatarList = await store.list({ prefix: "avatars/abc" });
      expect(avatarList.objects.map((o) => o.key)).toEqual([
        "avatars/abc",
        "avatars/abc/192",
        "avatars/abc/512",
      ]);

      // Delete one overlapping key leaves others intact
      await store.delete("avatars/abc");
      expect(await store.head("avatars/abc")).toBeNull();
      expect(textDecoder.decode(await (await store.get("avatars/abc/512"))!.arrayBuffer())).toBe(
        "512",
      );
      expect(textDecoder.decode(await (await store.get("avatars/abc/192"))!.arrayBuffer())).toBe(
        "192",
      );

      // Batch delete deduplicates, ignores absent keys, and handles empty array
      await store.delete([]);
      await store.delete("never-existed");
      await store.delete(["B", "Z", "B", "missing-key"]);
      expect(await store.head("B")).toBeNull();
      expect(await store.head("Z")).toBeNull();

      // delete() does not affect active multipart upload for the same key
      await store.delete("a/pending");
      const part2 = await pending.uploadPart(2, "-two");
      expect(part2.partNumber).toBe(2);
      await pending.abort();
    });

    it("supports full multipart upload lifecycle, out-of-order re-uploads, validation, concurrency, and clear", async () => {
      const store = await setup();

      const upload = await store.createMultipartUpload("files/multi.bin", {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: { filename: "multi.bin" },
      });

      // Upload out of order and overwrite part 3
      const p3Stale = await upload.uploadPart(3, "STALE-THREE");
      const p1 = await upload.uploadPart(1, "ONE-");
      const p3Fresh = await upload.uploadPart(3, "THREE");

      // Resume synchronously and upload part 2 via ReadableStream
      const resumed = store.resumeMultipartUpload("files/multi.bin", upload.uploadId);
      const p2 = await resumed.uploadPart(
        2,
        streamFromChunks([textEncoder.encode("TW"), textEncoder.encode("O-")]),
      );

      // Validation errors must not corrupt active upload
      await expect(resumed.uploadPart(0, "bad")).rejects.toThrow();
      await expect(resumed.uploadPart(-1, "bad")).rejects.toThrow();
      await expect(resumed.uploadPart(1.5, "bad")).rejects.toThrow();
      await expect(resumed.uploadPart(Number.NaN, "bad")).rejects.toThrow();
      await expect(resumed.uploadPart(10_001, "bad")).rejects.toThrow();

      await expect(resumed.complete([])).rejects.toThrow();
      await expect(resumed.complete([p1, p1])).rejects.toThrow();
      await expect(resumed.complete([p1, { partNumber: 9, etag: p1.etag }])).rejects.toThrow();
      await expect(resumed.complete([p1, p2, p3Stale])).rejects.toThrow();

      // Wrong key in resumeMultipartUpload rejects on uploadPart, complete, and abort without harming real upload
      const wrongKeyHandle = store.resumeMultipartUpload("other/key", upload.uploadId);
      await expect(wrongKeyHandle.uploadPart(4, "x")).rejects.toThrow();
      await expect(wrongKeyHandle.complete([p1, p2, p3Fresh])).rejects.toThrow();
      await expect(wrongKeyHandle.abort()).rejects.toThrow();

      // Complete with unsorted part array -> assembled in ascending partNumber order
      const completed = await resumed.complete([p3Fresh, p1, p2]);
      expect("body" in completed).toBe(false);
      expect(completed.key).toBe("files/multi.bin");
      expect(completed.size).toBe(13);
      expect(completed.httpMetadata).toEqual({ contentType: "application/octet-stream" });
      expect(completed.customMetadata).toEqual({ filename: "multi.bin" });

      const assembled = await store.get("files/multi.bin");
      expect(textDecoder.decode(await assembled!.arrayBuffer())).toBe("ONE-TWO-THREE");

      // Post-completion operations all reject
      await expect(resumed.uploadPart(4, "late")).rejects.toThrow();
      await expect(resumed.complete([p1, p2, p3Fresh])).rejects.toThrow();
      await expect(resumed.abort()).rejects.toThrow();

      // uploadPart supports all 5 value types + cross-realm ArrayBuffer + unreferenced extra part
      const allTypesUpload = await store.createMultipartUpload("files/all-types.bin");
      const t1 = await allTypesUpload.uploadPart(1, "A");
      const t2 = await allTypesUpload.uploadPart(2, new Uint8Array([66]).buffer);
      const t3 = await allTypesUpload.uploadPart(3, new Uint8Array([0, 67, 0]).subarray(1, 2));
      const t4 = await allTypesUpload.uploadPart(4, new Blob(["D"]));
      const t5 = await allTypesUpload.uploadPart(5, streamFromChunks([textEncoder.encode("E")]));
      const t6 = await allTypesUpload.uploadPart(
        6,
        vm.runInNewContext("new Uint8Array([70]).buffer") as ArrayBuffer,
      );
      await allTypesUpload.uploadPart(7, "IGNORED");
      await allTypesUpload.complete([t1, t2, t3, t4, t5, t6]);
      expect(
        textDecoder.decode(await (await store.get("files/all-types.bin"))!.arrayBuffer()),
      ).toBe("ABCDEF");

      // Concurrent multipart uploads for the SAME key: aborting one leaves the other intact & doesn't delete existing object
      const uA = await store.createMultipartUpload("files/multi.bin");
      const uB = await store.createMultipartUpload("files/multi.bin");
      const a1 = await uA.uploadPart(1, "from-A");
      const b1 = await uB.uploadPart(1, "from-B");
      await uA.abort();
      await expect(uA.uploadPart(2, "after-abort")).rejects.toThrow();
      await expect(uA.complete([a1])).rejects.toThrow();
      await expect(uA.abort()).rejects.toThrow();
      // Existing committed object untouched by abort()
      expect(textDecoder.decode(await (await store.get("files/multi.bin"))!.arrayBuffer())).toBe(
        "ONE-TWO-THREE",
      );
      await uB.complete([b1]);
      expect(textDecoder.decode(await (await store.get("files/multi.bin"))!.arrayBuffer())).toBe(
        "from-B",
      );

      // Mutating uploadedParts immediately after calling complete() must not affect completion
      const mutateUpload = await store.createMultipartUpload("files/mutate-parts.bin");
      const mp1 = await mutateUpload.uploadPart(1, "part-one-");
      const mp2 = await mutateUpload.uploadPart(2, "part-two");
      const mutableParts = [
        { partNumber: mp1.partNumber, etag: mp1.etag },
        { partNumber: mp2.partNumber, etag: mp2.etag },
      ];
      const completePromise = mutateUpload.complete(mutableParts);
      mutableParts[0]!.etag = "tampered-etag";
      mutableParts.push({ partNumber: 99, etag: "bogus" });
      mutableParts.length = 0;
      const mutatedCompleted = await completePromise;
      expect(mutatedCompleted.size).toBe(17);
      expect(
        textDecoder.decode(await (await store.get("files/mutate-parts.bin"))!.arrayBuffer()),
      ).toBe("part-one-part-two");

      // clear() wipes both stored objects and active multipart uploads
      const activeBeforeClear = await store.createMultipartUpload("files/cleared.bin");
      const cp1 = await activeBeforeClear.uploadPart(1, "pending");
      await store.clear();
      expect(await store.list()).toEqual({ objects: [] });
      await expect(activeBeforeClear.uploadPart(2, "more")).rejects.toThrow();
      await expect(activeBeforeClear.complete([cp1])).rejects.toThrow();
    });
  });
}

describeFileStoreContract("MemoryFileStore", async () => {
  const store = createMemoryFileStore();
  return {
    store,
    async cleanup() {
      store.clear();
    },
  };
});

describeFileStoreContract("DiskFileStore", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ember-file-store-test-"));
  const store = createDiskFileStore(tempDir);
  return {
    store,
    async cleanup() {
      await fs.rm(tempDir, { recursive: true, force: true });
    },
  };
});

describe("DiskFileStore specifics", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ember-file-store-disk-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves rootDir and handles lazy operations before rootDir exists", async () => {
    const parent = await makeTempDir();
    const nonexistent = path.join(parent, "nested", "store-root");
    const store = createDiskFileStore(nonexistent);

    expect(store.rootDir).toBe(path.resolve(nonexistent));
    expect(await store.head("nope")).toBeNull();
    expect(await store.get("nope")).toBeNull();
    expect(await store.list()).toEqual({ objects: [] });
    await store.delete("nope");
    await store.clear();
  });

  it("persists objects, timestamps, metadata, and in-progress multipart uploads across cold restarts", async () => {
    const dir = await makeTempDir();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T08:09:10.123Z"));

    const store1 = createDiskFileStore(dir);
    await store1.put("persisted/file.txt", "survives-restart", {
      httpMetadata: { contentType: "text/plain" },
      customMetadata: { author: "alice" },
    });

    const upload1 = await store1.createMultipartUpload("persisted/multi.bin", {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: { partCount: "2" },
    });
    const part1 = await upload1.uploadPart(1, "hello-");

    // Cold restart with a brand new DiskFileStore instance
    const store2 = createDiskFileStore(dir);
    const head = await store2.head("persisted/file.txt");
    expect(head?.size).toBe(16);
    expect(head?.uploaded.getTime()).toBe(Date.parse("2026-06-15T08:09:10.123Z"));
    expect(head?.httpMetadata).toEqual({ contentType: "text/plain" });
    expect(head?.customMetadata).toEqual({ author: "alice" });

    const got = await store2.get("persisted/file.txt");
    expect(textDecoder.decode(await got!.arrayBuffer())).toBe("survives-restart");
    expect(await store2.list()).toEqual({ objects: [{ key: "persisted/file.txt" }] });

    // Resume and complete multipart upload after cold restart
    const resumed = store2.resumeMultipartUpload("persisted/multi.bin", upload1.uploadId);
    const part2 = await resumed.uploadPart(2, "restart");
    const completed = await resumed.complete([part1, part2]);
    expect(completed.size).toBe(13);
    expect(completed.httpMetadata).toEqual({ contentType: "application/octet-stream" });
    expect(completed.customMetadata).toEqual({ partCount: "2" });
    expect(
      textDecoder.decode(await (await store2.get("persisted/multi.bin"))!.arrayBuffer()),
    ).toBe("hello-restart");
  });

  it("safely contains adversarial, path-traversal, unicode, and overlong keys within rootDir", async () => {
    const parent = await makeTempDir();
    const storeDir = path.join(parent, "store");
    await fs.mkdir(storeDir);
    const store = createDiskFileStore(storeDir);

    const adversarialKeys = [
      "../escape.txt",
      "../../etc/passwd",
      "/etc/passwd",
      "..\\windows\\system32",
      "null\0byte",
      ".",
      "..",
      "",
      "a",
      "a/b",
      "a/b/c",
      "emoji/🔥/🚀",
      "x".repeat(2000),
    ];

    for (let i = 0; i < adversarialKeys.length; i++) {
      const key = adversarialKeys[i]!;
      await store.put(key, `payload-${i}`);
    }

    // Zero files created outside storeDir in parent
    expect(await fs.readdir(parent)).toEqual(["store"]);

    for (let i = 0; i < adversarialKeys.length; i++) {
      const key = adversarialKeys[i]!;
      const got = await store.get(key);
      expect(textDecoder.decode(await got!.arrayBuffer())).toBe(`payload-${i}`);
      const slice = await store.get(key, { range: { offset: 8, length: 10 } });
      expect(textDecoder.decode(await slice!.arrayBuffer())).toBe(`${i}`);
    }

    const listed = await store.list();
    expect(listed.objects).toHaveLength(adversarialKeys.length);

    // Adversarial uploadId cannot escape multipart/
    const evilUpload = store.resumeMultipartUpload("../escape.txt", "../../objects");
    await expect(evilUpload.uploadPart(1, "bad")).rejects.toThrow();
    await expect(evilUpload.abort()).rejects.toThrow();

    await store.delete(adversarialKeys);
    expect(await store.list()).toEqual({ objects: [] });
    expect(await fs.readdir(parent)).toEqual(["store"]);
  });

  it("garbage-collects temp files, old blobs, and finished/aborted multipart directories", async () => {
    const dir = await makeTempDir();
    const store = createDiskFileStore(dir);

    await store.put("obj-1", "v1");
    await store.put("obj-1", "v2");
    await store.put("obj-1", "blocked", { onlyIf: new Headers({ "If-None-Match": "*" }) });

    const u1 = await store.createMultipartUpload("obj-2");
    const p1 = await u1.uploadPart(1, "part-data");
    await u1.complete([p1]);

    const u2 = await store.createMultipartUpload("obj-3");
    await u2.uploadPart(1, "aborted-data");
    await u2.abort();

    expect(await fs.readdir(path.join(dir, "tmp"))).toEqual([]);
    expect(await fs.readdir(path.join(dir, "blobs"))).toHaveLength(2);
    expect(await fs.readdir(path.join(dir, "multipart"))).toEqual([]);

    await store.delete(["obj-1", "obj-2"]);
    expect(await fs.readdir(path.join(dir, "blobs"))).toEqual([]);
    expect(await fs.readdir(path.join(dir, "objects"))).toEqual([]);
  });

  it("clear() wipes only managed subdirectories while preserving rootDir and unrelated files", async () => {
    const parent = await makeTempDir();
    const siblingSentinel = path.join(parent, "sentinel.txt");
    await fs.writeFile(siblingSentinel, "keep-sibling");

    const storeDir = path.join(parent, "store");
    await fs.mkdir(storeDir);
    const unrelatedInRoot = path.join(storeDir, "keep-me.txt");
    await fs.writeFile(unrelatedInRoot, "keep-unrelated");

    const store = createDiskFileStore(storeDir);
    await store.put("k1", "value");
    const u = await store.createMultipartUpload("k2");
    await u.uploadPart(1, "pending");

    await store.clear();

    expect((await fs.stat(storeDir)).isDirectory()).toBe(true);
    expect(await fs.readFile(siblingSentinel, "utf8")).toBe("keep-sibling");
    expect(await fs.readFile(unrelatedInRoot, "utf8")).toBe("keep-unrelated");
    expect(await store.list()).toEqual({ objects: [] });
  });

  it("clear() holds other operations until every directory's removal settles, even when one fails", async () => {
    const dir = await makeTempDir();
    const store = createDiskFileStore(dir);
    await store.put("before", "old");

    // `objects` comes away slowly while `multipart` fails at once.
    const fsPromises = createRequire(import.meta.url)("node:fs/promises") as typeof fs;
    const rm = fsPromises.rm;
    let finishObjects!: () => void;
    const objectsHeld = new Promise<void>((resolve) => {
      finishObjects = resolve;
    });
    let objectsRemoved: Promise<void> = Promise.resolve();
    fsPromises.rm = (target, options) => {
      const name = path.basename(String(target));
      if (name === "multipart") {
        return Promise.reject(Object.assign(new Error("permission denied"), { code: "EACCES" }));
      }
      if (name === "objects") {
        objectsRemoved = objectsHeld.then(() => rm(target, options));
        return objectsRemoved;
      }
      return rm(target, options);
    };
    syncBuiltinESMExports();
    try {
      const clearFailed = expect(store.clear()).rejects.toThrow("permission denied");
      await new Promise((resolve) => setTimeout(resolve, 20));
      const putting = store.put("after", "new");
      await new Promise((resolve) => setTimeout(resolve, 20));
      finishObjects();
      await Promise.all([clearFailed, putting, objectsRemoved]);
    } finally {
      fsPromises.rm = rm;
      syncBuiltinESMExports();
    }

    // The write acknowledged after clear() isn't taken by a removal still running.
    const after = await store.get("after");
    expect(after === null ? null : textDecoder.decode(await readStreamToBytes(after.body))).toBe("new");
  });

  it("streams multi-part assembly > 128 KiB and serves byte-exact partial range reads", async () => {
    const dir = await makeTempDir();
    const store = createDiskFileStore(dir);

    const partA = makePatternBytes(100 * 1024, 1);
    const partB = makePatternBytes(100 * 1024, 2);
    const partC = makePatternBytes(100 * 1024, 3);
    const expectedFull = new Uint8Array(300 * 1024);
    expectedFull.set(partA, 0);
    expectedFull.set(partB, 100 * 1024);
    expectedFull.set(partC, 200 * 1024);

    const upload = await store.createMultipartUpload("big/streamed.bin");
    const r3 = await upload.uploadPart(3, partC);
    const r1 = await upload.uploadPart(1, partA);
    const r2 = await upload.uploadPart(2, partB);
    const meta = await upload.complete([r1, r2, r3]);

    expect(meta.size).toBe(300 * 1024);

    const range = await store.get("big/streamed.bin", { range: { offset: 150_000, length: 32 } });
    expect(range?.size).toBe(300 * 1024);
    expect(new Uint8Array(await range!.arrayBuffer())).toEqual(
      expectedFull.subarray(150_000, 150_032),
    );

    const full = await store.get("big/streamed.bin");
    expect(Buffer.compare(new Uint8Array(await full!.arrayBuffer()), expectedFull)).toBe(0);
  });

  it("stores distinct lone UTF-16 surrogate keys with matching objects/ and blobs/ counts and zero leaks", async () => {
    const dir = await makeTempDir();
    const store = createDiskFileStore(dir);

    await store.put("\uD800", "alpha");
    await store.put("\uD801", "beta");

    expect(await fs.readdir(path.join(dir, "objects"))).toHaveLength(2);
    expect(await fs.readdir(path.join(dir, "blobs"))).toHaveLength(2);
    expect(textDecoder.decode(await (await store.get("\uD800"))!.arrayBuffer())).toBe("alpha");
    expect(textDecoder.decode(await (await store.get("\uD801"))!.arrayBuffer())).toBe("beta");

    await store.delete(["\uD800", "\uD801"]);
    expect(await fs.readdir(path.join(dir, "objects"))).toEqual([]);
    expect(await fs.readdir(path.join(dir, "blobs"))).toEqual([]);
  });

  it("cleans up newly assembled blob if reading existing metadata throws during complete()", async () => {
    const dir = await makeTempDir();
    const store = createDiskFileStore(dir);

    await store.put("corrupt-target", "seed");
    const objectFiles = await fs.readdir(path.join(dir, "objects"));
    expect(objectFiles).toHaveLength(1);
    const blobsBefore = await fs.readdir(path.join(dir, "blobs"));
    expect(blobsBefore).toHaveLength(1);

    // Corrupt existing object metadata JSON so readObjectRecord() throws inside complete()
    await fs.writeFile(path.join(dir, "objects", objectFiles[0]!), "{not-valid-json");

    const upload = await store.createMultipartUpload("corrupt-target");
    const p1 = await upload.uploadPart(1, "new-assembled-payload");
    await expect(upload.complete([p1])).rejects.toThrow();

    // Newly assembled blob must have been unlinked; only the original pre-existing blob remains
    const blobsAfter = await fs.readdir(path.join(dir, "blobs"));
    expect(blobsAfter).toEqual(blobsBefore);
  });

  it("drops a part's old receipt before replacing its bytes, so a failed replacement can't complete under it", async () => {
    const store = createDiskFileStore(await makeTempDir());
    const upload = await store.createMultipartUpload("files/replaced.bin");
    const first = await upload.uploadPart(1, "first bytes");

    // The replacement's bytes land but its receipt doesn't.
    const stringify = JSON.stringify;
    const failReceipt = vi.spyOn(JSON, "stringify").mockImplementation((value, ...rest) => {
      if (typeof value === "object" && value !== null && "partNumber" in value) {
        throw new Error("disk full");
      }
      return stringify(value, ...(rest as [never]));
    });
    try {
      await expect(upload.uploadPart(1, "other bytes")).rejects.toThrow("disk full");
    } finally {
      failReceipt.mockRestore();
    }

    await expect(upload.complete([first])).rejects.toThrow("Part 1 is missing");
  });

  it("streams large disk downloads in bounded 64 KiB chunks, closes FileHandle immediately on cancel without reading the rest, and preserves snapshot isolation", async () => {
    const dir = await makeTempDir();
    const store = createDiskFileStore(dir);

    const payloadSize = 1536 * 1024; // 1.5 MiB (24 x 64 KiB chunks)
    const originalPayload = makePatternBytes(payloadSize, 19);
    await store.put("streaming/large.bin", originalPayload);

    // Grab the runtime FileHandle prototype (configurable in Node ESM, unlike fs namespace exports)
    // so we can observe exact read sizes, call counts, and close() cleanup per download handle.
    const probePath = path.join(dir, ".fh-probe");
    await fs.writeFile(probePath, "x");
    const probeFh = await fs.open(probePath, "r");
    const fileHandleProto = Object.getPrototypeOf(probeFh) as fs.FileHandle;
    await probeFh.close();
    await fs.unlink(probePath);

    interface HandleStats {
      handle: fs.FileHandle;
      bytesRead: number;
      readCalls: number;
      closed: boolean;
      maxChunkRead: number;
    }
    let statsByHandle = new WeakMap<object, HandleStats>();
    let trackedHandles: HandleStats[] = [];
    const getHandleStats = (handle: fs.FileHandle): HandleStats => {
      let stats = statsByHandle.get(handle);
      if (stats === undefined) {
        stats = { handle, bytesRead: 0, readCalls: 0, closed: handle.fd === -1, maxChunkRead: 0 };
        (handle as unknown as { once(event: "close", listener: () => void): void }).once(
          "close",
          () => {
            stats!.closed = true;
          },
        );
        statsByHandle.set(handle, stats);
        trackedHandles.push(stats);
      }
      return stats;
    };
    const resetTracking = (): void => {
      statsByHandle = new WeakMap<object, HandleStats>();
      trackedHandles = [];
    };

    const origRead = fileHandleProto.read;
    const readSpy = vi
      .spyOn(fileHandleProto, "read")
      .mockImplementation(async function (this: fs.FileHandle, ...args: unknown[]) {
        const stats = getHandleStats(this);
        const result = await (origRead as (...a: unknown[]) => Promise<{ bytesRead: number }>).apply(
          this,
          args,
        );
        stats.readCalls += 1;
        stats.bytesRead += result.bytesRead;
        stats.maxChunkRead = Math.max(stats.maxChunkRead, result.bytesRead);
        return result as never;
      });

    try {
      // 1. Full stream emits bounded <= 64 KiB chunks and closes FileHandle on EOF.
      resetTracking();
      const fullObj = await store.get("streaming/large.bin");
      expect(fullObj).not.toBeNull();
      expect(trackedHandles).toHaveLength(0); // lazy: no disk read until body is pulled

      const fullReader = fullObj!.body.getReader();
      const fullChunks: Uint8Array[] = [];
      while (true) {
        const { done, value } = await fullReader.read();
        if (done) {
          break;
        }
        expect(value.byteLength).toBeGreaterThan(0);
        expect(value.byteLength).toBeLessThanOrEqual(64 * 1024);
        fullChunks.push(value);
      }
      fullReader.releaseLock();

      expect(fullChunks.length).toBe(24);
      expect(Buffer.compare(Buffer.concat(fullChunks), originalPayload)).toBe(0);
      expect(trackedHandles).toHaveLength(1);
      expect(trackedHandles[0]!.maxChunkRead).toBe(64 * 1024);
      expect(trackedHandles[0]!.bytesRead).toBe(payloadSize);
      expect(trackedHandles[0]!.closed).toBe(true);
      expect(trackedHandles[0]!.handle.fd).toBe(-1);

      // 2. Early cancel after 1 chunk reads <= 64 KiB (never buffers the rest of the 1.5 MiB file)
      //    and closes the FileHandle immediately.
      resetTracking();
      const abortedObj = await store.get("streaming/large.bin");
      const abortedReader = abortedObj!.body.getReader();
      const firstChunk = await abortedReader.read();
      expect(firstChunk.done).toBe(false);
      expect(firstChunk.value?.byteLength).toBe(64 * 1024);
      expect(Buffer.compare(firstChunk.value!, originalPayload.subarray(0, 64 * 1024))).toBe(0);

      await abortedReader.cancel("client disconnected");
      abortedReader.releaseLock();

      expect(trackedHandles).toHaveLength(1);
      expect(trackedHandles[0]!.bytesRead).toBeLessThanOrEqual(64 * 1024);
      expect(trackedHandles[0]!.readCalls).toBe(1);
      expect(trackedHandles[0]!.closed).toBe(true);
      expect(trackedHandles[0]!.handle.fd).toBe(-1);

      // Cancelling before pulling any chunk performs zero reads cleanly.
      resetTracking();
      const neverPulled = await store.get("streaming/large.bin");
      await neverPulled!.body.cancel("unused");
      expect(trackedHandles).toHaveLength(0);

      // 3. Range stream emits bounded chunks for the requested slice and closes on EOF and on cancel.
      const rangeOffset = 200_000;
      const rangeLength = 200_000;
      resetTracking();
      const rangeObj = await store.get("streaming/large.bin", {
        range: { offset: rangeOffset, length: rangeLength },
      });
      const rangeBytes = await readStreamToBytes(rangeObj!.body);
      expect(
        Buffer.compare(rangeBytes, originalPayload.subarray(rangeOffset, rangeOffset + rangeLength)),
      ).toBe(0);
      expect(trackedHandles).toHaveLength(1);
      expect(trackedHandles[0]!.bytesRead).toBe(rangeLength);
      expect(trackedHandles[0]!.maxChunkRead).toBeLessThanOrEqual(64 * 1024);
      expect(trackedHandles[0]!.closed).toBe(true);
      expect(trackedHandles[0]!.handle.fd).toBe(-1);

      resetTracking();
      const rangeAbortObj = await store.get("streaming/large.bin", {
        range: { offset: rangeOffset, length: rangeLength },
      });
      const rangeAbortReader = rangeAbortObj!.body.getReader();
      const rangeFirst = await rangeAbortReader.read();
      expect(rangeFirst.done).toBe(false);
      expect(rangeFirst.value?.byteLength).toBe(64 * 1024);
      await rangeAbortReader.cancel();
      rangeAbortReader.releaseLock();
      expect(trackedHandles).toHaveLength(1);
      expect(trackedHandles[0]!.bytesRead).toBe(64 * 1024);
      expect(trackedHandles[0]!.closed).toBe(true);
      expect(trackedHandles[0]!.handle.fd).toBe(-1);

      // 4. Snapshot isolation: mid-stream overwrite and delete do not corrupt an open download.
      resetTracking();
      const snapObj = await store.get("streaming/large.bin");
      const snapReader = snapObj!.body.getReader();
      const snapChunks: Uint8Array[] = [];
      const snapFirst = await snapReader.read();
      expect(snapFirst.done).toBe(false);
      snapChunks.push(snapFirst.value!);
      const snapStats = trackedHandles[0]!;

      await store.put("streaming/large.bin", makePatternBytes(1024, 99));
      await store.delete("streaming/large.bin");

      while (true) {
        const { done, value } = await snapReader.read();
        if (done) {
          break;
        }
        snapChunks.push(value);
      }
      snapReader.releaseLock();
      expect(Buffer.compare(Buffer.concat(snapChunks), originalPayload)).toBe(0);
      expect(snapStats.closed).toBe(true);
      expect(snapStats.handle.fd).toBe(-1);

      // 5. arrayBuffer() locks body synchronously (preventing concurrent getReader() races) and closes fh.
      await store.put("streaming/lock-check.bin", makePatternBytes(150 * 1024, 3));
      resetTracking();
      const lockObj = await store.get("streaming/lock-check.bin");
      const abPromise = lockObj!.arrayBuffer();
      expect(() => lockObj!.body.getReader()).toThrow(TypeError);
      await expect(lockObj!.arrayBuffer()).rejects.toThrow(TypeError);
      const ab = await abPromise;
      expect(ab.byteLength).toBe(150 * 1024);
      expect(trackedHandles).toHaveLength(1);
      expect(trackedHandles[0]!.closed).toBe(true);
      expect(trackedHandles[0]!.handle.fd).toBe(-1);
    } finally {
      readSpy.mockRestore();
    }
  });
});
