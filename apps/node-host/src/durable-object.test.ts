import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqliteDoStateStore, type DurableObjectStateStore } from "./do-state-store.ts";
import {
  NodeDurableObjectNamespace,
  evictDurableObject,
  listDurableObjectIds,
  restoreNamespacePersistedState,
  runDurableObjectAlarm,
  runInDurableObject,
  setNamespaceStateStore,
} from "./durable-object.ts";
import {
  NodeWebSocketRequestResponsePair,
  installGlobals,
  uninstallGlobals,
} from "./globals.ts";
import {
  DurableObject,
  WaitUntilTracker,
  byteStream,
  clientIpOf,
  drainWaitUntil,
  isTeardownError,
  resetWaitUntil,
  setWaitUntilHandler,
  timingSafeEqual,
  waitUntil,
} from "./runtime-shim.ts";
import type {
  NodeDurableObjectNamespace as NodeDurableObjectNamespaceContract,
  NodeDurableObjectState,
  NodeSqlStorage,
  NodeSyncSqlStorage,
  NodeWebSocketLike,
  SqlStorageCursor,
  SqlStorageValue,
} from "./types.ts";
import {
  WebSocketPair,
  disposeWebSocket,
  simulateWebSocketAbnormalClose,
  simulateWebSocketError,
} from "./websockets.ts";

// ---------------------------------------------------------------------------
// Test helpers & cleanup
// ---------------------------------------------------------------------------

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
  intervalMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, intervalMs);
      timer.unref?.();
    });
  }
}

const trackedNamespaces: Array<NodeDurableObjectNamespace<object, unknown>> = [];

function createTrackedNamespace<TInstance extends object, TEnv>(
  options: ConstructorParameters<typeof NodeDurableObjectNamespace<TInstance, TEnv>>[0],
): NodeDurableObjectNamespace<TInstance, TEnv> {
  const ns = new NodeDurableObjectNamespace<TInstance, TEnv>(options);
  trackedNamespaces.push(ns as unknown as NodeDurableObjectNamespace<object, unknown>);
  return ns;
}

function createMockSyncSqlStorage(label: string): NodeSyncSqlStorage & {
  rows: string[];
  resetCount: number;
  closeCount: number;
  txCount: number;
} {
  const store = {
    rows: [] as string[],
    resetCount: 0,
    closeCount: 0,
    txCount: 0,
    exec<T = Record<string, SqlStorageValue>>(
      query: string,
      ...params: unknown[]
    ): SqlStorageCursor<T> {
      if (query.startsWith("INSERT")) {
        store.rows.push(`${label}:${String(params[0] ?? "")}`);
      }
      const result = store.rows.map((row) => ({ value: row })) as unknown as T[];
      let index = 0;
      const cursor: SqlStorageCursor<T> = {
        next() {
          if (index < result.length) {
            const value = result[index];
            index += 1;
            return { done: false, value: value as T };
          }
          return { done: true, value: undefined };
        },
        toArray: () => [...result],
        one: () => {
          if (result.length !== 1) {
            throw new Error("Expected exactly one row.");
          }
          return result[0] as T;
        },
        *raw<U extends SqlStorageValue[] = SqlStorageValue[]>() {
          for (const row of store.rows) {
            yield [row] as unknown as U;
          }
        },
        columnNames: ["value"],
        rowsRead: result.length,
        rowsWritten: query.startsWith("INSERT") ? 1 : 0,
        [Symbol.iterator]() {
          return this;
        },
      };
      return cursor;
    },
    transactionSync<T>(closure: () => T): T {
      store.txCount += 1;
      return closure();
    },
    reset() {
      store.resetCount += 1;
      store.rows.length = 0;
    },
    close() {
      store.closeCount += 1;
      store.rows.length = 0;
    },
  };
  return store;
}

afterEach(async () => {
  const namespaces = trackedNamespaces.splice(0);
  await Promise.all(namespaces.map((ns) => ns.disposeAll()));
  resetWaitUntil();
  uninstallGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Group 1: runtime-shim.ts
// ---------------------------------------------------------------------------

describe("runtime-shim.ts", () => {
  it("DurableObject base class exposes writable ctx/env and zero runtime prototype methods", async () => {
    interface TestEnv {
      tag: string;
    }

    class RpcOnlyDO extends DurableObject<TestEnv> {
      readTag(): string {
        return `${this.ctx.id.name}:${this.env.tag}`;
      }
    }

    class LifecycleDO extends DurableObject<TestEnv> {
      override async fetch(): Promise<Response> {
        return new Response(this.env.tag);
      }

      override async alarm(): Promise<void> {
        await this.ctx.storage.put("alarmed", true);
      }

      override async webSocketMessage(): Promise<void> {}
      override async webSocketClose(): Promise<void> {}
      override async webSocketError(): Promise<void> {}
    }

    const rpcNs = createTrackedNamespace({
      name: "rpc-only",
      ctor: RpcOnlyDO,
      getEnv: () => ({ tag: "v1" }),
    });
    const stub = rpcNs.getByName("alpha");

    expect(await stub.readTag()).toBe("alpha:v1");
    await runInDurableObject(stub, (inst) => {
      expect("fetch" in inst).toBe(false);
      expect("alarm" in inst).toBe(false);
      expect("webSocketMessage" in inst).toBe(false);
      (inst as unknown as { env: TestEnv }).env = { tag: "v2" };
    });
    expect(await stub.readTag()).toBe("alpha:v2");

    const lifeNs = createTrackedNamespace({
      name: "lifecycle",
      ctor: LifecycleDO,
      getEnv: () => ({ tag: "ok" }),
    });
    const res = await lifeNs.getByName("beta").fetch("https://do.test/");
    expect(await res.text()).toBe("ok");
  });

  it("waitUntil and WaitUntilTracker drain cascading tasks and absorb rejections cleanly", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const order: string[] = [];
      waitUntil(
        Promise.resolve().then(() => {
          order.push("first");
          waitUntil(
            Promise.resolve().then(() => {
              order.push("cascaded");
            }),
          );
        }),
      );
      waitUntil(Promise.reject(new Error("pre-rejected")));
      await drainWaitUntil();
      expect(order).toEqual(["first", "cascaded"]);

      // Custom WaitUntilTracker with onError, shutdown & generation isolation
      let shuttingDown = false;
      const reported: unknown[] = [];
      const tracker = new WaitUntilTracker({
        isShuttingDown: () => shuttingDown,
        onError: (err) => {
          reported.push(err);
        },
      });

      const activeErr = new Error("active-failure");
      tracker.track(Promise.reject(activeErr));
      expect(tracker.pendingCount).toBe(1);
      await tracker.drain();
      expect(tracker.pendingCount).toBe(0);
      expect(reported).toEqual([activeErr]);

      // Teardown error is always suppressed
      const teardownErr = new Error("tearing down");
      teardownErr.name = "EnvironmentTeardownError";
      expect(isTeardownError(teardownErr)).toBe(true);
      expect(isTeardownError(new Error("other"))).toBe(false);
      tracker.track(Promise.reject(teardownErr));
      await tracker.drain();
      expect(reported).toHaveLength(1);

      // Late rejection after reset() is suppressed by generation counter
      const late = createDeferred<void>();
      tracker.track(late.promise);
      tracker.reset();
      expect(tracker.pendingCount).toBe(0);
      late.reject(new Error("stale-generation"));
      await flushMicrotasks();
      expect(reported).toHaveLength(1);

      // Shutdown flag & setSuppressErrors suppress errors
      shuttingDown = true;
      tracker.track(Promise.reject(new Error("during-shutdown")));
      await tracker.drain();
      shuttingDown = false;
      tracker.setSuppressErrors(true);
      tracker.track(Promise.reject(new Error("suppressed")));
      await tracker.drain();
      expect(reported).toHaveLength(1);

      // drain({ timeoutMs }) resolves promptly without dangling timer handles
      const never = createDeferred<void>();
      tracker.track(never.promise);
      await tracker.drain({ timeoutMs: 10 });
      tracker.reset();

      // setWaitUntilHandler routes calls and non-clobbering restore works out of order
      const seenA: Promise<unknown>[] = [];
      const seenB: Promise<unknown>[] = [];
      const restoreA = setWaitUntilHandler((p) => seenA.push(p));
      const p1 = Promise.resolve("a");
      waitUntil(p1);
      expect(seenA).toEqual([p1]);

      const restoreB = setWaitUntilHandler((p) => seenB.push(p));
      // Out-of-order restoreA must NOT clobber B
      restoreA();
      const p2 = Promise.resolve("b");
      waitUntil(p2);
      expect(seenB).toEqual([p2]);

      // Restoring B restores A (previous)
      restoreB();
      const p3 = Promise.resolve("a2");
      waitUntil(p3);
      expect(seenA).toEqual([p1, p3]);
      restoreA();

      await flushMicrotasks();
      expect(unhandled).toEqual([]);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("clientIpOf matches Worker proxy header rules", () => {
    const reqDefault = new Request("https://example.test", {
      headers: { "CF-Connecting-IP": "203.0.113.5", "X-Forwarded-For": "198.51.100.7, 10.0.0.1" },
    });
    expect(clientIpOf(reqDefault)).toBe("203.0.113.5");
    expect(clientIpOf(reqDefault, {})).toBe("203.0.113.5");
    expect(clientIpOf(reqDefault, { CLIENT_IP_HEADER: "   " })).toBe("203.0.113.5");
    expect(clientIpOf(new Request("https://example.test"))).toBeNull();

    const reqProxy = new Request("https://example.test", {
      headers: { "X-Forwarded-For": " 198.51.100.7 , 10.0.0.1 " },
    });
    expect(clientIpOf(reqProxy, { CLIENT_IP_HEADER: "X-Forwarded-For" })).toBe("198.51.100.7");
    expect(clientIpOf(reqProxy, { CLIENT_IP_HEADER: "X-Missing" })).toBeNull();

    const reqBlankLead = new Request("https://example.test", {
      headers: { "X-Forwarded-For": " , 10.0.0.1" },
    });
    expect(clientIpOf(reqBlankLead, { CLIENT_IP_HEADER: "X-Forwarded-For" })).toBeNull();
  });

  it("timingSafeEqual handles views, subarrays, SharedArrayBuffer, cross-realm ArrayBuffer, and mismatched lengths", () => {
    const a = new Uint8Array([1, 2, 3, 4]);
    const b = new Uint8Array([1, 2, 3, 4]);
    const c = new Uint8Array([1, 2, 3, 5]);
    const shorter = new Uint8Array([1, 2, 3]);

    expect(timingSafeEqual(a, b)).toBe(true);
    expect(timingSafeEqual(a, c)).toBe(false);
    expect(timingSafeEqual(a, shorter)).toBe(false);
    expect(timingSafeEqual(new Uint8Array(0), new ArrayBuffer(0))).toBe(true);

    // Non-zero byteOffset subarrays and DataView
    const backing = new Uint8Array([9, 1, 2, 3, 4, 9]);
    const sub = backing.subarray(1, 5);
    const dv = new DataView(backing.buffer, 1, 4);
    expect(timingSafeEqual(sub, a)).toBe(true);
    expect(timingSafeEqual(dv, Buffer.from([1, 2, 3, 4]))).toBe(true);

    // SharedArrayBuffer-backed view
    const sab = new SharedArrayBuffer(4);
    new Uint8Array(sab).set([1, 2, 3, 4]);
    expect(timingSafeEqual(new Uint8Array(sab), a)).toBe(true);

    // Cross-realm ArrayBuffer
    const foreignBuf = vm.runInNewContext("new Uint8Array([1, 2, 3, 4]).buffer") as ArrayBuffer;
    expect(timingSafeEqual(foreignBuf, a.buffer)).toBe(true);
    expect(timingSafeEqual(foreignBuf, c.buffer)).toBe(false);

    // Invalid argument throws TypeError
    expect(() =>
      timingSafeEqual("abc" as unknown as ArrayBuffer, a),
    ).toThrow(TypeError);
  });

  it("byteStream uses FixedLengthStream when installed and falls back to TransformStream otherwise", async () => {
    // Fallback when globalThis.FixedLengthStream is undefined
    const fallback = byteStream(3);
    expect(fallback).toBeInstanceOf(TransformStream);
    const fWriter = fallback.writable.getWriter();
    const fReader = fallback.readable.getReader();
    const writeP = fWriter.write(new Uint8Array([1, 2, 3, 4])).then(() => fWriter.close());
    const read1 = await fReader.read();
    expect(read1.value).toEqual(new Uint8Array([1, 2, 3, 4]));
    await writeP;

    // Enforced FixedLengthStream when installGlobals() is active
    installGlobals();
    const strict = byteStream(3);
    const writer = strict.writable.getWriter();
    const reader = strict.readable.getReader();
    const pull = reader.read();
    const overflow = writer.write(new Uint8Array([1, 2, 3, 4]));
    await expect(overflow).rejects.toThrow(/exceeding expected length 3/);
    await expect(pull).rejects.toThrow(/exceeding expected length 3/);
  });

  it("handles WaitUntilTracker.drain timeoutMs boundaries, ref'd timeout cleanup, hostile Promises, throwing isShuttingDown, and safe handler restore", async () => {
    const unhandled: unknown[] = [];
    const warnings: Error[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const onWarning = (warning: Error): void => {
      warnings.push(warning);
    };
    process.on("unhandledRejection", onUnhandled);
    process.on("warning", onWarning);

    try {
      // 1. drain({ timeoutMs: Infinity }) waits for pending tasks rather than clamping to 0ms
      const infTracker = new WaitUntilTracker();
      let infResolved = false;
      infTracker.track(
        new Promise<void>((resolve) => {
          setTimeout(() => {
            infResolved = true;
            resolve();
          }, 25);
        }),
      );
      await infTracker.drain({ timeoutMs: Number.POSITIVE_INFINITY });
      expect(infResolved).toBe(true);

      // 2. drain({ timeoutMs: 0 | negative }) resolves promptly on hung task; >0x7fffffff clamps without warning
      const boundTracker = new WaitUntilTracker();
      boundTracker.track(new Promise<void>(() => {}));
      await boundTracker.drain({ timeoutMs: 0 });
      await boundTracker.drain({ timeoutMs: -50 });
      boundTracker.reset();

      const overflowTask = createDeferred<void>();
      boundTracker.track(overflowTask.promise);
      const overflowDrain = boundTracker.drain({ timeoutMs: 0x7fffffff + 10_000 });
      overflowTask.resolve();
      await overflowDrain;
      expect(warnings.some((w) => w.name === "TimeoutOverflowWarning")).toBe(false);

      // 3. drain({ timeoutMs }) keeps its timeout timer ref'd while waiting and clears it in finally
      const seenTimers: Array<ReturnType<typeof setTimeout>> = [];
      const realSetTimeout = globalThis.setTimeout;
      const realClearTimeout = globalThis.clearTimeout;
      const clearedTimers = new Set<ReturnType<typeof setTimeout>>();

      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        cb: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        const handle = realSetTimeout(cb, ms, ...args);
        seenTimers.push(handle);
        return handle;
      }) as typeof setTimeout);
      const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
        handle: ReturnType<typeof setTimeout>,
      ) => {
        clearedTimers.add(handle);
        realClearTimeout(handle);
      }) as typeof clearTimeout);

      try {
        const refTracker = new WaitUntilTracker();
        const quick = createDeferred<void>();
        refTracker.track(quick.promise);
        const drainPromise = refTracker.drain({ timeoutMs: 5_000 });
        expect(seenTimers).toHaveLength(1);
        const timeoutHandle = seenTimers[0] as ReturnType<typeof setTimeout> & {
          hasRef?: () => boolean;
        };
        expect(timeoutHandle.hasRef?.()).toBe(true);
        quick.resolve();
        await drainPromise;
        expect(clearedTimers.has(timeoutHandle)).toBe(true);
      } finally {
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
      }

      // 4. Hostile rejected native Promise with own throwing .then getter & hostile thenable
      const reported: unknown[] = [];
      const hostileTracker = new WaitUntilTracker({
        onError: (err) => reported.push(err),
      });
      const underlyingErr = new Error("underlying-rej");
      const badNativePromise = Promise.reject(underlyingErr);
      Object.defineProperty(badNativePromise, "then", {
        get() {
          throw new Error("getter-explode");
        },
      });
      expect(() => hostileTracker.track(badNativePromise)).not.toThrow();

      const hostileThenable = Object.defineProperty({}, "then", {
        get() {
          throw new Error("thenable-explode");
        },
      }) as Promise<unknown>;
      expect(() => hostileTracker.track(hostileThenable)).not.toThrow();
      await hostileTracker.drain();
      expect(reported).toHaveLength(2);
      expect(reported[0]).toBe(underlyingErr);
      expect((reported[1] as Error).message).toBe("thenable-explode");

      // 5. Throwing isShuttingDown() never leaks unhandledRejection
      const reportedShut: unknown[] = [];
      const throwingShutdownTracker = new WaitUntilTracker({
        isShuttingDown: () => {
          throw new Error("isShuttingDown-exploded");
        },
        onError: (err) => reportedShut.push(err),
      });
      const triggerErr = new Error("trigger-err");
      throwingShutdownTracker.track(Promise.reject(triggerErr));
      await throwingShutdownTracker.drain();
      expect(reportedShut).toEqual([triggerErr]);

      // 6. setWaitUntilHandler restore after resetWaitUntil() never resurrects stale handler,
      //    and duplicate installs of the same function remain LIFO-safe
      const callsA: Promise<unknown>[] = [];
      const handlerA = (p: Promise<unknown>): void => {
        callsA.push(p);
      };
      setWaitUntilHandler(handlerA);
      const restoreNull = setWaitUntilHandler(null);
      resetWaitUntil();
      restoreNull();
      waitUntil(Promise.resolve("default"));
      await drainWaitUntil();
      expect(callsA).toEqual([]);

      const r1 = setWaitUntilHandler(handlerA);
      const r2 = setWaitUntilHandler(handlerA);
      // Out-of-order r1() must not clobber r2's installation
      r1();
      const dupP1 = Promise.resolve("dup1");
      waitUntil(dupP1);
      expect(callsA).toEqual([dupP1]);
      // Restoring r2 restores r1's installation (still handlerA)
      r2();
      const dupP2 = Promise.resolve("dup2");
      waitUntil(dupP2);
      expect(callsA).toEqual([dupP1, dupP2]);
      // Now r1 restores default tracker
      r1();
      waitUntil(Promise.resolve("back-to-default"));
      await drainWaitUntil();
      expect(callsA).toEqual([dupP1, dupP2]);

      await flushMicrotasks();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      process.off("warning", onWarning);
    }
  });
});

// ---------------------------------------------------------------------------
// Group 2: IDs, Namespace Laziness & listDurableObjectIds
// ---------------------------------------------------------------------------

describe("IDs, namespace laziness & listDurableObjectIds", () => {
  class ProbeDO extends DurableObject<unknown> {
    static constructed = 0;

    constructor(ctx: NodeDurableObjectState, env: unknown) {
      super(ctx, env);
      ProbeDO.constructed += 1;
    }

    override async fetch(): Promise<Response> {
      return new Response(this.ctx.id.toString());
    }

    ping(): string {
      return "pong";
    }
  }

  it("generates deterministic collision-resistant IDs, validates hex, and isolates namespaces", () => {
    const nsA = createTrackedNamespace({ name: "CHAT_ROOM", ctor: ProbeDO, getEnv: () => ({}) });
    const nsB = createTrackedNamespace({ name: "WORKSPACE", ctor: ProbeDO, getEnv: () => ({}) });

    // Bidirectional assignability between class and interface contracts
    const asInterface: NodeDurableObjectNamespaceContract<ProbeDO> = nsA;
    const backToClass: NodeDurableObjectNamespace<ProbeDO> = asInterface;
    expect(backToClass.name).toBe("CHAT_ROOM");

    const id1 = nsA.idFromName("room-1");
    const id1Again = nsA.idFromName("room-1");
    expect(id1.toString()).toMatch(/^[0-9a-f]{64}$/);
    expect(id1.toString()).toBe(id1Again.toString());
    expect(id1.name).toBe("room-1");
    expect(id1.equals(id1Again)).toBe(true);

    // Empty name, Unicode, and length-prefixed collision resistance ("a:b"+"c" vs "a"+"b:c")
    expect(nsA.idFromName("").toString()).toMatch(/^[0-9a-f]{64}$/);
    expect(nsA.idFromName("🔥\0test").toString()).toMatch(/^[0-9a-f]{64}$/);
    const nsAB = createTrackedNamespace({ name: "a:b", ctor: ProbeDO, getEnv: () => ({}) });
    const nsAColon = createTrackedNamespace({ name: "a", ctor: ProbeDO, getEnv: () => ({}) });
    expect(nsAB.idFromName("c").toString()).not.toBe(nsAColon.idFromName("b:c").toString());

    // Cross-namespace isolation
    const idB = nsB.idFromName("room-1");
    expect(idAEquals(id1, idB)).toBe(false);
    expect(id1.toString()).not.toBe(idB.toString());
    const sameHexInB = nsB.idFromString(id1.toString());
    expect(id1.equals(sameHexInB)).toBe(false);
    expect(() => nsB.get(id1)).toThrow(TypeError);
    expect(() => nsA.get({ toString: () => id1.toString(), equals: () => true })).toThrow(
      TypeError,
    );

    // idFromString round-trip & uppercase normalization
    const parsed = nsA.idFromString(id1.toString().toUpperCase());
    expect(parsed.toString()).toBe(id1.toString());
    expect(parsed.name).toBeUndefined();
    expect(Object.hasOwn(parsed, "name")).toBe(false);
    expect(parsed.equals(id1)).toBe(true);
    expect(id1.equals(parsed)).toBe(true);

    // Invalid idFromString inputs
    for (const bad of ["", "abc", "0x" + "a".repeat(62), "a".repeat(63), "a".repeat(65), "g".repeat(64), " " + "a".repeat(63)]) {
      expect(() => nsA.idFromString(bad)).toThrow(TypeError);
    }
    expect(() => nsA.idFromString(123 as unknown as string)).toThrow(TypeError);

    // newUniqueId randomness & no own name property
    const u1 = nsA.newUniqueId();
    const u2 = nsA.newUniqueId();
    expect(u1.toString()).toMatch(/^[0-9a-f]{64}$/);
    expect(u2.toString()).toMatch(/^[0-9a-f]{64}$/);
    expect(u1.toString()).not.toBe(u2.toString());
    expect(u1.name).toBeUndefined();
    expect(Object.hasOwn(u1, "name")).toBe(false);

    // Safe equals against null/forged objects
    expect(id1.equals(null as unknown as typeof id1)).toBe(false);
    expect(id1.equals({ toString: () => id1.toString(), equals: () => true })).toBe(false);
  });

  function idAEquals(a: { equals(other: never): boolean }, b: unknown): boolean {
    return a.equals(b as never);
  }

  it("tracks listDurableObjectIds lazily and updates across deleteAll and resetAll", async () => {
    ProbeDO.constructed = 0;
    const ns = createTrackedNamespace({ name: "LAZY_NS", ctor: ProbeDO, getEnv: () => ({}) });

    const id1 = ns.idFromName("one");
    const id2 = ns.newUniqueId();
    const stub1 = ns.get(id1);
    const stub2 = ns.get(id2);
    const stub3 = ns.getByName("three");

    await evictDurableObject(stub1);
    expect(await runDurableObjectAlarm(stub1)).toBe(false);
    expect(ProbeDO.constructed).toBe(0);
    expect(await listDurableObjectIds(ns)).toEqual([]);

    // Invoking fetch / RPC / runInDurableObject registers IDs
    await stub1.fetch("https://do.test/");
    await stub2.ping();
    await runInDurableObject(stub3, () => "ok");
    expect(ProbeDO.constructed).toBe(3);

    const ids = await listDurableObjectIds(ns);
    expect(ids).toHaveLength(3);
    expect(ids.some((id) => id.equals(id1))).toBe(true);
    expect(ids.some((id) => id.equals(id2))).toBe(true);
    expect(ids.some((id) => id.equals(ns.idFromName("three")))).toBe(true);

    // Eviction preserves listed ID
    await evictDurableObject(stub1);
    expect((await listDurableObjectIds(ns)).some((id) => id.equals(id1))).toBe(true);

    // deleteAll removes only that DO from listDurableObjectIds
    await runInDurableObject(stub1, async (_inst, state) => {
      await state.storage.deleteAll();
    });
    const afterDelete = await listDurableObjectIds(ns);
    expect(afterDelete).toHaveLength(2);
    expect(afterDelete.some((id) => id.equals(id1))).toBe(false);

    // Re-invoking adds it back
    await stub1.ping();
    expect((await listDurableObjectIds(ns)).some((id) => id.equals(id1))).toBe(true);

    // resetAll clears all IDs while keeping namespace reusable
    await ns.resetAll();
    expect(await listDurableObjectIds(ns)).toEqual([]);
    expect(await stub1.ping()).toBe("pong");
    expect(await listDurableObjectIds(ns)).toHaveLength(1);

    // Invalid namespace argument throws TypeError
    await expect(
      listDurableObjectIds(null as unknown as NodeDurableObjectNamespace),
    ).rejects.toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// Group 3: KV Storage, list() Boundary Matrix, deleteAll() & Local sql
// ---------------------------------------------------------------------------

describe("KV storage, list() boundaries, deleteAll() & local sql", () => {
  class StorageDO extends DurableObject<unknown> {}

  it("supports get/put/delete single & batch with structuredClone isolation and atomic put", async () => {
    const ns = createTrackedNamespace({ name: "KV_NS", ctor: StorageDO, getEnv: () => ({}) });
    const stub = ns.getByName("kv");

    await runInDurableObject(stub, async (_inst, state) => {
      const storage = state.storage;
      expect(await storage.get("missing")).toBeUndefined();
      expect(await storage.get(["missing"])).toEqual(new Map());

      // Mutation isolation on put & get
      const original = { nested: { count: 1 }, bytes: new Uint8Array([1, 2, 3]) };
      await storage.put("obj", original);
      original.nested.count = 999;
      original.bytes[0] = 99;

      const loaded = await storage.get<typeof original>("obj");
      expect(loaded).toEqual({ nested: { count: 1 }, bytes: new Uint8Array([1, 2, 3]) });
      if (loaded) {
        loaded.nested.count = 555;
      }
      expect(await storage.get<typeof original>("obj")).toEqual({
        nested: { count: 1 },
        bytes: new Uint8Array([1, 2, 3]),
      });

      // Falsy / special values
      await storage.put({
        undef: undefined,
        nil: null,
        zero: 0,
        bool: false,
        empty: "",
      });
      const multi = await storage.get(["zero", "nil", "missing", "zero", "bool", "empty", "undef"]);
      expect([...multi.keys()]).toEqual(["bool", "empty", "nil", "undef", "zero"]);
      expect(multi.get("undef")).toBeUndefined();
      expect(multi.has("undef")).toBe(true);
      expect(multi.get("nil")).toBeNull();
      expect(multi.get("zero")).toBe(0);
      expect(multi.get("bool")).toBe(false);
      expect(multi.get("empty")).toBe("");

      // Atomic rollback on uncloneable entry in batch put
      await expect(
        storage.put({
          good: "should-not-write",
          bad: () => "uncloneable",
        }),
      ).rejects.toThrow();
      expect(await storage.get("good")).toBeUndefined();

      // Rejects invalid put containers
      await expect(storage.put(null as unknown as Record<string, unknown>)).rejects.toThrow(
        TypeError,
      );
      await expect(storage.put(["a"] as unknown as Record<string, unknown>)).rejects.toThrow(
        TypeError,
      );
      await expect(storage.put(new Map() as unknown as Record<string, unknown>)).rejects.toThrow(
        TypeError,
      );
      await expect(storage.put(new Set() as unknown as Record<string, unknown>)).rejects.toThrow(
        TypeError,
      );

      // delete single & batch (unique count, atomic validation)
      expect(await storage.delete("obj")).toBe(true);
      expect(await storage.delete("obj")).toBe(false);
      expect(await storage.delete(["zero", "zero", "nil", "missing"])).toBe(2);
      await expect(storage.delete(["bool", 123 as unknown as string])).rejects.toThrow(TypeError);
      expect(await storage.get("bool")).toBe(false);

      await storage.sync();
    });
  });

  it("enforces Cloudflare list() bytewise ordering, range bounds, reverse, and limit semantics", async () => {
    const ns = createTrackedNamespace({ name: "LIST_NS", ctor: StorageDO, getEnv: () => ({}) });
    const stub = ns.getByName("list");

    await runInDurableObject(stub, async (_inst, state) => {
      const storage = state.storage;
      await storage.put({
        "a": 1,
        "B": 2,
        "room:1": { v: 1 },
        "room:2": { v: 2 },
        "room:3": { v: 3 },
        "room:4": { v: 4 },
        "z": 9,
      });

      // UTF-8 bytewise order: "B" (0x42) < "a" (0x61) < "room:*" < "z"
      const all = await storage.list();
      expect([...all.keys()]).toEqual(["B", "a", "room:1", "room:2", "room:3", "room:4", "z"]);

      // Mutation isolation on list() values
      const firstRoom = all.get("room:1") as { v: number };
      firstRoom.v = 999;
      expect(await storage.get("room:1")).toEqual({ v: 1 });

      // prefix, start (inclusive), startAfter (exclusive), end (exclusive), limit
      expect([...(await storage.list({ prefix: "room:" })).keys()]).toEqual([
        "room:1",
        "room:2",
        "room:3",
        "room:4",
      ]);
      expect([...(await storage.list({ start: "room:2", end: "room:4" })).keys()]).toEqual([
        "room:2",
        "room:3",
      ]);
      expect([...(await storage.list({ startAfter: "room:2", end: "room:4" })).keys()]).toEqual([
        "room:3",
      ]);
      expect([...(await storage.list({ start: "room:4", end: "room:2" })).keys()]).toEqual([]);
      expect([...(await storage.list({ prefix: "room:", limit: 0 })).keys()]).toEqual([]);

      // Bounds applied in ascending space BEFORE reverse and limit
      expect(
        [...(await storage.list({ prefix: "room:", start: "room:2", end: "room:4", reverse: true })).keys()],
      ).toEqual(["room:3", "room:2"]);
      expect(
        [...(await storage.list({ prefix: "room:", startAfter: "room:1", reverse: true, limit: 2 })).keys()],
      ).toEqual(["room:4", "room:3"]);

      // Validation errors
      await expect(storage.list({ start: "a", startAfter: "b" })).rejects.toThrow(TypeError);
      await expect(storage.list({ limit: -1 })).rejects.toThrow(RangeError);
      await expect(storage.list({ limit: 1.5 })).rejects.toThrow(RangeError);
    });
  });

  it("clears SQL storage that deleteAll() finds before the object has opened it", async () => {
    // Rows from an earlier run, as a database file on disk keeps them.
    const kept = createMockSyncSqlStorage("kept");
    kept.rows.push("kept:from-last-run");
    const ns = createTrackedNamespace({
      name: "SQL_UNOPENED_NS",
      ctor: StorageDO,
      getEnv: () => ({}),
      createSqlStorage: () => kept,
    });

    await runInDurableObject(ns.getByName("room"), async (_inst, state) => {
      await state.storage.deleteAll();
      expect(state.storage.sql.exec("SELECT * FROM t").toArray()).toEqual([]);
    });
    expect(kept.resetCount).toBe(1);
  });

  it("scopes deleteAll() to a single DO and keeps local sql usable via reset() without touching shared state", async () => {
    const sharedRows = ["shared-must-survive"];
    const sqlById = new Map<string, ReturnType<typeof createMockSyncSqlStorage>>();

    const ns = createTrackedNamespace({
      name: "SQL_NS",
      ctor: StorageDO,
      getEnv: () => ({}),
      createSqlStorage: (id) => {
        const sql = createMockSyncSqlStorage(id);
        sqlById.set(id, sql);
        return sql;
      },
    });

    const stubA = ns.getByName("room-a");
    const stubB = ns.getByName("room-b");

    await runInDurableObject(stubA, async (_inst, state) => {
      await state.storage.put("k", "a");
      await state.storage.setAlarm(Date.now() + 60_000);
      state.storage.transactionSync(() => {
        state.storage.sql.exec("INSERT INTO t VALUES (?)", "row-a");
      });
    });

    await runInDurableObject(stubB, async (_inst, state) => {
      await state.storage.put("k", "b");
      state.storage.sql.exec("INSERT INTO t VALUES (?)", "row-b");
    });

    await runInDurableObject(stubA, async (_inst, state) => {
      await state.storage.deleteAll();
      expect([...(await state.storage.list()).keys()]).toEqual([]);
      expect(await state.storage.getAlarm()).toBeNull();
      // Local SQL was reset() (NOT close()d) and stays immediately usable
      expect(state.storage.sql.exec("SELECT * FROM t").toArray()).toEqual([]);
      state.storage.sql.exec("INSERT INTO t VALUES (?)", "after-delete");
      expect(state.storage.sql.exec("SELECT * FROM t").toArray()).toHaveLength(1);
    });

    const sqlA = sqlById.get(stubA.id.toString());
    const sqlB = sqlById.get(stubB.id.toString());
    expect(sqlA?.resetCount).toBe(1);
    expect(sqlA?.closeCount).toBe(0);
    expect(sqlA?.txCount).toBe(1);
    expect(sqlB?.resetCount).toBe(0);
    expect(sqlB?.rows).toHaveLength(1);
    expect(sharedRows).toEqual(["shared-must-survive"]);

    // Sibling DO KV completely untouched
    expect(await runInDurableObject(stubB, (_i, s) => s.storage.get("k"))).toBe("b");

    // resetAll() and disposeAll() call close() on local SQL handles
    await ns.resetAll();
    expect(sqlA?.closeCount).toBe(1);
    expect(sqlB?.closeCount).toBe(1);

    // Namespace without createSqlStorage: storage.sql returns throwing stub, transactionSync runs closure
    const noSqlNs = createTrackedNamespace({
      name: "NO_SQL_NS",
      ctor: StorageDO,
      getEnv: () => ({}),
    });
    await runInDurableObject(noSqlNs.getByName("plain"), (_inst, state) => {
      const sql: NodeSqlStorage = state.storage.sql;
      expect(() => sql.exec("SELECT 1")).toThrow(/not configured/i);
      expect(state.storage.transactionSync(() => 42)).toBe(42);
    });
  });

  it("rejects non-plain objects in storage.put(entries) and prevents post-dispose storage.sql handle recreation", async () => {
    let sqlCreates = 0;
    const ns = createTrackedNamespace({
      name: "STRICT_PUT_SQL_NS",
      ctor: StorageDO,
      getEnv: () => ({}),
      createSqlStorage: (id) => {
        sqlCreates += 1;
        return createMockSyncSqlStorage(id);
      },
    });
    const stub = ns.getByName("strict");

    let capturedState!: NodeDurableObjectState;
    await runInDurableObject(stub, async (_inst, state) => {
      capturedState = state;
      const storage = state.storage;

      // Rejects built-in / non-plain object instances with TypeError
      const invalidEntries: unknown[] = [
        new String("hi"),
        new Error("boom"),
        new URL("https://example.com"),
        new WeakMap(),
        Promise.resolve(1),
        new Date(),
        /regex/,
        new Uint8Array([1, 2]),
      ];
      for (const bad of invalidEntries) {
        await expect(storage.put(bad as Record<string, unknown>)).rejects.toThrow(TypeError);
      }
      expect([...(await storage.list()).keys()]).toEqual([]);

      // Accepts plain object, null-prototype object, and cross-realm plain object
      await storage.put({ plain: 1 });
      const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { np: 2 });
      await storage.put(nullProto);
      const crossRealm = vm.runInNewContext("({ xr: 3 })") as Record<string, unknown>;
      await storage.put(crossRealm);
      expect(await storage.get("plain")).toBe(1);
      expect(await storage.get("np")).toBe(2);
      expect(await storage.get("xr")).toBe(3);

      // Initialize SQL storage once
      storage.sql.exec("INSERT INTO t VALUES (?)", "v1");
      expect(sqlCreates).toBe(1);
    });

    // After disposeAll(), accessing state.storage.sql or transactionSync must NOT re-call createSqlStorage
    await ns.disposeAll();
    expect(() => capturedState.storage.sql.exec("SELECT 1")).toThrow(/not configured/i);
    expect(capturedState.storage.transactionSync(() => "ran-without-sql")).toBe("ran-without-sql");
    expect(sqlCreates).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Group 4: Alarms & runDurableObjectAlarm
// ---------------------------------------------------------------------------

describe("Alarms & runDurableObjectAlarm", () => {
  it("validates timestamps, clears alarm before alarm(), supports rescheduling, and propagates errors", async () => {
    const events: string[] = [];
    let shouldThrow = false;

    class AlarmDO extends DurableObject<unknown> {
      override async alarm(): Promise<void> {
        const current = await this.ctx.storage.getAlarm();
        events.push(`alarm:current=${String(current)}`);
        if (shouldThrow) {
          throw new Error("alarm-boom");
        }
        const next = await this.ctx.storage.get<number>("reschedule");
        if (next !== undefined) {
          await this.ctx.storage.delete("reschedule");
          await this.ctx.storage.setAlarm(next);
        }
      }
    }

    const ns = createTrackedNamespace({ name: "ALARM_NS", ctor: AlarmDO, getEnv: () => ({}) });
    const stub = ns.getByName("a1");

    // No alarm set yet
    expect(await runDurableObjectAlarm(stub)).toBe(false);

    const target = Date.now() + 30_000;
    await runInDurableObject(stub, async (_inst, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
      await expect(state.storage.setAlarm(0)).rejects.toThrow(RangeError);
      await expect(state.storage.setAlarm(-100)).rejects.toThrow(RangeError);
      await expect(state.storage.setAlarm(Number.NaN)).rejects.toThrow(RangeError);
      await expect(state.storage.setAlarm(Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
      await expect(state.storage.setAlarm(new Date("invalid"))).rejects.toThrow(RangeError);
      await expect(state.storage.setAlarm("1000" as unknown as number)).rejects.toThrow(TypeError);

      await state.storage.setAlarm(new Date(target));
      expect(await state.storage.getAlarm()).toBe(target);
      await state.storage.deleteAlarm();
      expect(await state.storage.getAlarm()).toBeNull();

      // Set alarm + reschedule marker
      await state.storage.put("reschedule", target + 60_000);
      await state.storage.setAlarm(target + 0.9);
      expect(await state.storage.getAlarm()).toBe(target);
    });

    // Evict before running alarm: alarm survives eviction and wakes DO
    await evictDurableObject(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(events).toEqual(["alarm:current=null"]);
    expect(await runInDurableObject(stub, (_i, s) => s.storage.getAlarm())).toBe(target + 60_000);

    // Second run executes rescheduled alarm
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runDurableObjectAlarm(stub)).toBe(false);

    // Errors in alarm() propagate from runDurableObjectAlarm without leaving alarm stuck
    shouldThrow = true;
    await runInDurableObject(stub, (_i, s) => s.storage.setAlarm(Date.now() + 60_000));
    await expect(runDurableObjectAlarm(stub)).rejects.toThrow("alarm-boom");
    expect(await runInDurableObject(stub, (_i, s) => s.storage.getAlarm())).toBeNull();
  });

  it("fires automatic .unref() timers, clamps >24.85d, stays safe under fake Date, and absorbs background errors", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      let fires = 0;
      let throwInBg = false;

      class AutoAlarmDO extends DurableObject<unknown> {
        override async alarm(): Promise<void> {
          fires += 1;
          if (throwInBg) {
            throw new Error("bg-alarm-failure");
          }
        }
      }

      const ns = createTrackedNamespace({
        name: "AUTO_ALARM_NS",
        ctor: AutoAlarmDO,
        getEnv: () => ({}),
      });
      const stub = ns.getByName("auto");

      // >24.85 days does NOT overflow 32-bit timer and fire immediately
      await runInDurableObject(stub, (_i, s) => s.storage.setAlarm(Date.now() + 30 * 86_400_000));
      await new Promise<void>((r) => setTimeout(r, 70));
      expect(fires).toBe(0);

      // Overwrite with immediate due alarm -> fires automatically (~50ms floor)
      await runInDurableObject(stub, (_i, s) => s.storage.setAlarm(Date.now() - 10));
      await waitForCondition(() => fires === 1, 1_000);
      expect(await runInDurableObject(stub, (_i, s) => s.storage.getAlarm())).toBeNull();

      // Background alarm error is absorbed with zero console.error or unhandledRejection
      throwInBg = true;
      await runInDurableObject(stub, (_i, s) => s.storage.setAlarm(Date.now() - 10));
      await waitForCondition(() => fires === 2, 1_000);
      await flushMicrotasks();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);

      // Fake Date timer safety: future alarm does NOT fire while Date is frozen
      throwInBg = false;
      const fixedNow = Date.now();
      vi.useFakeTimers({ toFake: ["Date"], now: fixedNow });
      await runInDurableObject(stub, (_i, s) => s.storage.setAlarm(fixedNow + 10));
      await new Promise<void>((r) => setTimeout(r, 80));
      expect(fires).toBe(2);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(fires).toBe(3);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("never holds a coarse lock across alarm() awaits (concurrent RPC, fetch, runInDurableObject & WS close proceed)", async () => {
    const alarmEntered = createDeferred<void>();
    const releaseAlarm = createDeferred<void>();
    const log: string[] = [];

    class ConcurrentAlarmDO extends DurableObject<unknown> {
      override async alarm(): Promise<void> {
        log.push("alarm-start");
        alarmEntered.resolve();
        await releaseAlarm.promise;
        log.push("alarm-end");
      }

      override async fetch(): Promise<Response> {
        log.push("fetch");
        return new Response("ok");
      }

      ping(): string {
        log.push("rpc");
        return "pong";
      }

      override async webSocketClose(ws: NodeWebSocketLike): Promise<void> {
        log.push("ws-close");
        ws.close(1000, "bye");
      }
    }

    const ns = createTrackedNamespace({
      name: "CONCURRENT_ALARM",
      ctor: ConcurrentAlarmDO,
      getEnv: () => ({}),
    });
    const stub = ns.getByName("room");
    const pair = new WebSocketPair();
    pair[0].accept();

    await runInDurableObject(stub, async (_inst, state) => {
      state.acceptWebSocket(pair[1], ["u1"]);
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    const alarmPromise = runDurableObjectAlarm(stub);
    await alarmEntered.promise;

    // All concurrent calls MUST complete BEFORE alarm finishes
    expect(await stub.ping()).toBe("pong");
    expect(await (await stub.fetch("https://do.test/")).text()).toBe("ok");
    expect(await runInDurableObject(stub, () => "inside")).toBe("inside");

    pair[0].close(1000, "done");
    await waitForCondition(() => log.includes("ws-close"));
    expect(log).not.toContain("alarm-end");

    releaseAlarm.resolve();
    expect(await alarmPromise).toBe(true);
    expect(log.at(-1)).toBe("alarm-end");
  });

  it("rejects sub-1ms setAlarm(0.5), accepts cross-realm Date, and re-arms >24.85d alarms across 0x7fffffff boundary under fake timers", async () => {
    let fires = 0;

    class LongAlarmDO extends DurableObject<unknown> {
      override alarm(): void {
        fires += 1;
      }
    }

    const ns = createTrackedNamespace({
      name: "LONG_ALARM_NS",
      ctor: LongAlarmDO,
      getEnv: () => ({}),
    });
    const stub = ns.getByName("long");

    const t0 = 1_750_000_000_000;
    vi.useFakeTimers({ now: t0 });

    await runInDurableObject(stub, async (_i, state) => {
      await expect(state.storage.setAlarm(0.5)).rejects.toThrow(RangeError);
      await expect(state.storage.setAlarm(0.999)).rejects.toThrow(RangeError);
      expect(await state.storage.getAlarm()).toBeNull();

      // Cross-realm Date accepted
      const xrTarget = t0 + 60_000;
      const xrDate = vm.runInNewContext(`new Date(${xrTarget})`) as Date;
      await state.storage.setAlarm(xrDate);
      expect(await state.storage.getAlarm()).toBe(xrTarget);

      // Schedule 30 days ahead (> 0x7fffffff ms ~= 24.855 days)
      await state.storage.setAlarm(t0 + 30 * 86_400_000);
    });

    // Day 24: not yet due
    await vi.advanceTimersByTimeAsync(24 * 86_400_000);
    expect(fires).toBe(0);

    // Day 25 (crosses 0x7fffffff chunk boundary): re-arms cleanly without firing early
    await vi.advanceTimersByTimeAsync(1 * 86_400_000);
    expect(fires).toBe(0);

    // Day 29: still pending
    await vi.advanceTimersByTimeAsync(4 * 86_400_000);
    expect(fires).toBe(0);

    // Day 30: fires exactly once and clears alarm
    await vi.advanceTimersByTimeAsync(1 * 86_400_000);
    expect(fires).toBe(1);
    expect(await runInDurableObject(stub, (_i, s) => s.storage.getAlarm())).toBeNull();
  });

  it("prevents concurrent alarm() overlap and future-alarm theft across manual and automatic timer races", async () => {
    // (a) runDurableObjectAlarm racing with auto-timer on a rescheduling +60s alarm
    let aFires = 0;
    let aActive = 0;
    let aMaxActive = 0;
    let aGate: Deferred<void> | null = null;

    class RaceADo extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        if (aGate !== null) {
          const gate = aGate;
          void ctx.blockConcurrencyWhile(() => gate.promise);
        }
      }

      override async alarm(): Promise<void> {
        aFires += 1;
        aActive += 1;
        aMaxActive = Math.max(aMaxActive, aActive);
        try {
          await this.ctx.storage.setAlarm(Date.now() + 60_000);
          await new Promise<void>((r) => setTimeout(r, 25));
        } finally {
          aActive -= 1;
        }
      }
    }

    const nsA = createTrackedNamespace({ name: "ALARM_RACE_A", ctor: RaceADo, getEnv: () => ({}) });
    const stubA = nsA.getByName("a");
    await runInDurableObject(stubA, (_i, s) => s.storage.setAlarm(Date.now() + 55));
    aGate = createDeferred<void>();
    await evictDurableObject(stubA);

    // Wait for auto-timer to wake constructor and park at blockConcurrencyWhile gate
    await new Promise<void>((r) => setTimeout(r, 85));
    const manualRace = runDurableObjectAlarm(stubA);
    aGate.resolve();
    const manualResult = await manualRace;
    await new Promise<void>((r) => setTimeout(r, 60));

    expect(aFires).toBe(1);
    expect(aMaxActive).toBe(1);
    expect(manualResult).toBe(false);
    expect(await runInDurableObject(stubA, (_i, s) => s.storage.getAlarm())).not.toBeNull();

    // (b) Concurrent Promise.all([runDurableObjectAlarm, runDurableObjectAlarm]) on rescheduling +60s alarm
    let bFires = 0;
    let bActive = 0;
    let bMaxActive = 0;

    class RaceBDo extends DurableObject<unknown> {
      override async alarm(): Promise<void> {
        bFires += 1;
        bActive += 1;
        bMaxActive = Math.max(bMaxActive, bActive);
        try {
          await this.ctx.storage.setAlarm(Date.now() + 60_000);
          await new Promise<void>((r) => setTimeout(r, 25));
        } finally {
          bActive -= 1;
        }
      }
    }

    const nsB = createTrackedNamespace({ name: "ALARM_RACE_B", ctor: RaceBDo, getEnv: () => ({}) });
    const stubB = nsB.getByName("b");
    await runInDurableObject(stubB, (_i, s) => s.storage.setAlarm(Date.now() + 60_000));
    const [r1, r2] = await Promise.all([runDurableObjectAlarm(stubB), runDurableObjectAlarm(stubB)]);
    expect([r1, r2].filter(Boolean)).toHaveLength(1);
    expect(bFires).toBe(1);
    expect(bMaxActive).toBe(1);
    expect(await runInDurableObject(stubB, (_i, s) => s.storage.getAlarm())).not.toBeNull();

    // (c) Pure auto-timer overlap: alarm #1 reschedules +10ms and awaits 140ms -> runs sequentially (maxActive === 1, totalCalls === 2)
    let cCalls = 0;
    let cActive = 0;
    let cMaxActive = 0;
    const cTrace: string[] = [];

    class RaceCDo extends DurableObject<unknown> {
      override async alarm(): Promise<void> {
        const callNum = ++cCalls;
        cActive += 1;
        cMaxActive = Math.max(cMaxActive, cActive);
        cTrace.push(`start:${callNum}`);
        try {
          if (callNum === 1) {
            await this.ctx.storage.setAlarm(Date.now() + 10);
            await new Promise<void>((r) => setTimeout(r, 140));
          }
          cTrace.push(`end:${callNum}`);
        } finally {
          cActive -= 1;
        }
      }
    }

    const nsC = createTrackedNamespace({ name: "ALARM_RACE_C", ctor: RaceCDo, getEnv: () => ({}) });
    const stubC = nsC.getByName("c");
    await runInDurableObject(stubC, (_i, s) => s.storage.setAlarm(Date.now() - 10));
    await waitForCondition(() => cCalls === 2 && cActive === 0, 2_000);
    expect(cMaxActive).toBe(1);
    expect(cTrace).toEqual(["start:1", "end:1", "start:2", "end:2"]);
  });
});

// ---------------------------------------------------------------------------
// Group 5: blockConcurrencyWhile & ctx.waitUntil
// ---------------------------------------------------------------------------

describe("blockConcurrencyWhile & ctx.waitUntil", () => {
  it("serializes chained constructor blockConcurrencyWhile, allows outbound DO calls & nested calls without deadlock", async () => {
    const step1Gate = createDeferred<void>();
    const trace: string[] = [];

    class RoomDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        void ctx.blockConcurrencyWhile(async () => {
          trace.push("room-init-start");
          await Promise.resolve();
          trace.push("room-init-end");
        });
      }

      authors(): string[] {
        trace.push("room-authors");
        return ["ada"];
      }
    }

    interface WorkspaceEnv {
      rooms: NodeDurableObjectNamespace<RoomDO, unknown>;
    }

    class WorkspaceDO extends DurableObject<WorkspaceEnv> {
      static instances = 0;

      constructor(ctx: NodeDurableObjectState, env: WorkspaceEnv) {
        super(ctx, env);
        WorkspaceDO.instances += 1;
        void ctx.blockConcurrencyWhile(async () => {
          trace.push("ws-step1-start");
          await step1Gate.promise;
          // Nested blockConcurrencyWhile on same DO must not self-deadlock
          const nested = await ctx.blockConcurrencyWhile(async () => {
            trace.push("ws-nested");
            return "ok";
          });
          expect(nested).toBe("ok");
          trace.push("ws-step1-end");
        });
        void ctx.blockConcurrencyWhile(async () => {
          trace.push("ws-step2-start");
          // Outbound RPC to another DO inside blockConcurrencyWhile must not deadlock
          const authors = await env.rooms.getByName("general").authors();
          trace.push(`ws-step2-got:${authors.join(",")}`);
        });
      }

      hello(tag: string): string {
        trace.push(`hello:${tag}`);
        return tag;
      }
    }

    const rooms = createTrackedNamespace({ name: "ROOMS", ctor: RoomDO, getEnv: () => ({}) });
    const workspaces = createTrackedNamespace({
      name: "WORKSPACES",
      ctor: WorkspaceDO,
      getEnv: () => ({ rooms }),
    });
    const stub = workspaces.getByName("main");

    // Two concurrent cold calls construct ONLY ONE instance and both wait for BOTH chained gates
    const p1 = stub.hello("first");
    const p2 = stub.hello("second");

    await flushMicrotasks();
    expect(WorkspaceDO.instances).toBe(1);
    expect(trace).toEqual(["ws-step1-start"]);

    step1Gate.resolve();
    expect(await Promise.all([p1, p2])).toEqual(["first", "second"]);
    expect(trace).toEqual([
      "ws-step1-start",
      "ws-nested",
      "ws-step1-end",
      "ws-step2-start",
      "room-init-start",
      "room-init-end",
      "room-authors",
      "ws-step2-got:ada",
      "hello:first",
      "hello:second",
    ]);
  });

  it("isolates blockConcurrencyWhile gate generations across eviction", async () => {
    const inst1Gate = createDeferred<void>();
    const inst2Gate = createDeferred<void>();
    let ctorCount = 0;

    class EvictGateDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        ctorCount += 1;
        const gate = ctorCount === 1 ? inst1Gate : inst2Gate;
        void ctx.blockConcurrencyWhile(async () => {
          await gate.promise;
        });
      }

      value(): number {
        return ctorCount;
      }
    }

    const ns = createTrackedNamespace({
      name: "GATE_GEN_NS",
      ctor: EvictGateDO,
      getEnv: () => ({}),
    });
    const stub = ns.getByName("g1");

    // Start cold call on instance 1 (blocked on inst1Gate)
    const call1 = stub.value();
    await flushMicrotasks();
    expect(ctorCount).toBe(1);

    // Evict while instance 1's gate is still pending -> instance 2 starts and blocks on inst2Gate
    await evictDurableObject(stub);
    await flushMicrotasks();
    expect(ctorCount).toBe(2);

    // Now finish stale inst1Gate -> MUST NOT decrement instance 2's gate!
    let call1Resolved = false;
    void call1.then(() => {
      call1Resolved = true;
    });
    inst1Gate.resolve();
    await flushMicrotasks();
    expect(call1Resolved).toBe(false);

    // Releasing inst2Gate unblocks call1 cleanly
    inst2Gate.resolve();
    expect(await call1).toBe(2);
  });

  it("resets the object when a blockConcurrencyWhile callback throws, without an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const startup = createDeferred<void>();
    let constructed = 0;

    class FailingStartupDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        constructed += 1;
        if (constructed === 1) {
          // Like SearchIndex's constructor, nothing awaits this block.
          void ctx.blockConcurrencyWhile(async () => {
            await startup.promise;
            throw new Error("startup failed");
          });
        }
      }

      generation(): number {
        return constructed;
      }
    }

    try {
      const ns = createTrackedNamespace({
        name: "FAILED_GATE_NS",
        ctor: FailingStartupDO,
        getEnv: () => ({}),
      });
      const stub = ns.getByName("f1");

      // A call held at the gate fails with the startup error rather than entering the
      // half-started instance, and the next call constructs the object afresh.
      const held = stub.generation();
      await flushMicrotasks();
      expect(constructed).toBe(1);
      startup.resolve();
      await expect(held).rejects.toThrow("startup failed");
      expect(await stub.generation()).toBe(2);

      // A block that throws once the object is running resets it too, sync or async,
      // while the caller awaiting it still sees the error.
      await runInDurableObject(stub, async (_inst, state) => {
        await expect(
          state.blockConcurrencyWhile(async () => {
            throw new Error("gate-fail");
          }),
        ).rejects.toThrow("gate-fail");
      });
      expect(await stub.generation()).toBe(3);
      await runInDurableObject(stub, async (_inst, state) => {
        await expect(
          state.blockConcurrencyWhile(() => {
            throw new Error("sync-gate-fail");
          }),
        ).rejects.toThrow("sync-gate-fail");
      });
      expect(await stub.generation()).toBe(4);

      // So does an error whose message can't be made text by a template string.
      const textless = Object.defineProperty(new Error(), "message", { value: Symbol("textless") });
      await runInDurableObject(stub, async (_inst, state) => {
        await expect(
          state.blockConcurrencyWhile(() => {
            throw textless;
          }),
        ).rejects.toBe(textless);
      });
      expect(await stub.generation()).toBe(5);

      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("holds other calls at the input gate through a storage read-modify-write", async () => {
    class CounterDO extends DurableObject<unknown> {
      async bump(): Promise<number> {
        const count = (await this.ctx.storage.get<number>("count")) ?? 0;
        await this.ctx.storage.put("count", count + 1);
        return count + 1;
      }
    }

    const ns = createTrackedNamespace({
      name: "STORAGE_GATE_NS",
      ctor: CounterDO,
      getEnv: () => ({}),
    });
    const stub = ns.getByName("c1");

    // Cloudflare holds a call back while another awaits storage, so no bump reads a count
    // that another has read but not yet written.
    const counts = await Promise.all([stub.bump(), stub.bump(), stub.bump()]);
    expect(counts.sort()).toEqual([1, 2, 3]);
    expect(await runInDurableObject(stub, (_inst, state) => state.storage.get("count"))).toBe(3);
  });

  it("forwards ctx.waitUntil to options.onWaitUntil, drains cleanly, and absorbs teardown rejections", async () => {
    const forwarded: Promise<unknown>[] = [];
    let shuttingDown = false;
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    class BgDO extends DurableObject<unknown> {
      schedule(label: string, shouldReject = false): void {
        this.ctx.waitUntil(
          Promise.resolve().then(() => {
            if (shouldReject) {
              throw new Error(`bg-${label}`);
            }
            this.ctx.waitUntil(this.ctx.storage.put(`done:${label}`, true));
          }),
        );
      }
    }

    const ns = createTrackedNamespace({
      name: "BG_NS",
      ctor: BgDO,
      getEnv: () => ({}),
      onWaitUntil: (p) => forwarded.push(p),
      isShuttingDown: () => shuttingDown,
    });

    const stub = ns.getByName("worker");
    await stub.schedule("ok");
    await stub.schedule("err", true);
    await ns.drainWaitUntil();

    expect(forwarded.length).toBeGreaterThanOrEqual(2);
    expect(await runInDurableObject(stub, (_i, s) => s.storage.get("done:ok"))).toBe(true);

    // Rejections during shutdown/reset/dispose never leak
    shuttingDown = true;
    await stub.schedule("teardown", true);
    await ns.resetAll();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it("isolates AsyncLocalStorage heldInputGates across alarms, waitUntil, and setTimeout spawned from blockConcurrencyWhile", async () => {
    // 1. Alarm scheduled inside constructor's blockConcurrencyWhile serializes sibling blockConcurrencyWhile blocks
    //    AND respects an active external RPC's blockConcurrencyWhile critical section
    const alarmTrace: string[] = [];
    const alarmB1Gate = createDeferred<void>();
    const rpcGate = createDeferred<void>();
    const rpcEntered = createDeferred<void>();

    class AlarmLeakDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        void ctx.blockConcurrencyWhile(async () => {
          await ctx.storage.setAlarm(Date.now() + 55);
        });
      }

      holdRpcGate(): Promise<void> {
        return this.ctx.blockConcurrencyWhile(async () => {
          alarmTrace.push("rpc-gate-start");
          rpcEntered.resolve();
          await rpcGate.promise;
          alarmTrace.push("rpc-gate-end");
        });
      }

      override async alarm(): Promise<void> {
        const p1 = this.ctx.blockConcurrencyWhile(async () => {
          alarmTrace.push("b1-start");
          await alarmB1Gate.promise;
          alarmTrace.push("b1-end");
        });
        const p2 = this.ctx.blockConcurrencyWhile(async () => {
          alarmTrace.push("b2-start");
        });
        await Promise.all([p1, p2]);
      }
    }

    const alarmNs = createTrackedNamespace({
      name: "ALS_ALARM_NS",
      ctor: AlarmLeakDO,
      getEnv: () => ({}),
    });
    const alarmStub = alarmNs.getByName("a");
    const rpcHoldPromise = alarmStub.holdRpcGate();
    await rpcEntered.promise;

    // Wait past alarm fire window: alarm MUST NOT run while RPC holds blockConcurrencyWhile
    await new Promise<void>((r) => setTimeout(r, 85));
    expect(alarmTrace).toEqual(["rpc-gate-start"]);

    rpcGate.resolve();
    await rpcHoldPromise;

    await waitForCondition(() => alarmTrace.includes("b1-start"), 1_000);
    await flushMicrotasks();
    // b2 MUST wait for b1 to finish (no leaked heldInputGates fast-path!)
    expect(alarmTrace).toEqual(["rpc-gate-start", "rpc-gate-end", "b1-start"]);
    alarmTrace.push("before-resolve");
    alarmB1Gate.resolve();
    await waitForCondition(() => alarmTrace.includes("b2-start"), 1_000);
    expect(alarmTrace).toEqual([
      "rpc-gate-start",
      "rpc-gate-end",
      "b1-start",
      "before-resolve",
      "b1-end",
      "b2-start",
    ]);

    // 2. ctx.waitUntil & setTimeout spawned from blockConcurrencyWhile serialize after parent finishes
    const bgTrace: string[] = [];
    const afterCtor = createDeferred<void>();
    const wuB1Gate = createDeferred<void>();
    const timerB1Gate = createDeferred<void>();
    const timerDone = createDeferred<void>();

    class BgLeakDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        void ctx.blockConcurrencyWhile(async () => {
          ctx.waitUntil(
            (async () => {
              await afterCtor.promise;
              const p1 = ctx.blockConcurrencyWhile(async () => {
                bgTrace.push("wu-b1-start");
                await wuB1Gate.promise;
                bgTrace.push("wu-b1-end");
              });
              const p2 = ctx.blockConcurrencyWhile(async () => {
                bgTrace.push("wu-b2-start");
              });
              await Promise.all([p1, p2]);
            })(),
          );
          const t = setTimeout(() => {
            void (async () => {
              const p1 = ctx.blockConcurrencyWhile(async () => {
                bgTrace.push("timer-b1-start");
                await timerB1Gate.promise;
                bgTrace.push("timer-b1-end");
              });
              const p2 = ctx.blockConcurrencyWhile(async () => {
                bgTrace.push("timer-b2-start");
              });
              await Promise.all([p1, p2]);
              timerDone.resolve();
            })();
          }, 30);
          t.unref?.();
        });
      }

      ping(): string {
        return "ok";
      }
    }

    const bgNs = createTrackedNamespace({ name: "ALS_BG_NS", ctor: BgLeakDO, getEnv: () => ({}) });
    expect(await bgNs.getByName("b").ping()).toBe("ok");

    afterCtor.resolve();
    await waitForCondition(() => bgTrace.includes("wu-b1-start"), 1_000);
    await flushMicrotasks();
    expect(bgTrace).toEqual(["wu-b1-start"]);
    bgTrace.push("wu-before-release");
    wuB1Gate.resolve();
    await waitForCondition(() => bgTrace.includes("wu-b2-start"), 1_000);
    expect(bgTrace.slice(0, 4)).toEqual([
      "wu-b1-start",
      "wu-before-release",
      "wu-b1-end",
      "wu-b2-start",
    ]);

    await waitForCondition(() => bgTrace.includes("timer-b1-start"), 1_000);
    await flushMicrotasks();
    expect(bgTrace).not.toContain("timer-b2-start");
    timerB1Gate.resolve();
    await timerDone.promise;
    expect(bgTrace.slice(4)).toEqual(["timer-b1-start", "timer-b1-end", "timer-b2-start"]);
  });

  it("handles ctx.abort() cleanly inside constructor (sync, with gate, inside blockConcurrencyWhile) and RPC blockConcurrencyWhile", async () => {
    // 1. ctx.abort() inside constructor blockConcurrencyWhile rejects without looping; next call succeeds
    let asyncAbortCtors = 0;
    class CtorAsyncAbortDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        asyncAbortCtors += 1;
        if (asyncAbortCtors === 1) {
          void ctx.blockConcurrencyWhile(async () => {
            await Promise.resolve();
            ctx.abort("bad-init");
          });
        }
      }

      ping(): number {
        return asyncAbortCtors;
      }
    }

    const ns1 = createTrackedNamespace({
      name: "ABORT_ASYNC_CTOR",
      ctor: CtorAsyncAbortDO,
      getEnv: () => ({}),
    });
    const stub1 = ns1.getByName("x");
    await expect(stub1.ping()).rejects.toThrow(/aborted: bad-init/i);
    expect(asyncAbortCtors).toBe(1);
    expect(await stub1.ping()).toBe(2);
    expect(asyncAbortCtors).toBe(2);

    // 2. Synchronous ctx.abort() inside constructor (without blockConcurrencyWhile) rejects & does not cache instance
    let syncAbortCtors = 0;
    class CtorSyncAbortDO extends DurableObject<unknown> {
      readonly instNum: number;

      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        syncAbortCtors += 1;
        this.instNum = syncAbortCtors;
        if (syncAbortCtors === 1) {
          ctx.abort("sync-ctor-abort");
        }
      }

      readNum(): number {
        return this.instNum;
      }
    }

    const ns2 = createTrackedNamespace({
      name: "ABORT_SYNC_CTOR",
      ctor: CtorSyncAbortDO,
      getEnv: () => ({}),
    });
    const stub2 = ns2.getByName("y");
    await expect(stub2.readNum()).rejects.toThrow(/aborted: sync-ctor-abort/i);
    expect(syncAbortCtors).toBe(1);
    expect(await stub2.readNum()).toBe(2);
    expect(syncAbortCtors).toBe(2);

    // 3. Synchronous ctx.abort() inside constructor AFTER registering blockConcurrencyWhile does not deadlock
    let syncGateAbortCtors = 0;
    class CtorSyncAbortGateDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        syncGateAbortCtors += 1;
        if (syncGateAbortCtors === 1) {
          void ctx.blockConcurrencyWhile(() => new Promise<void>(() => {}));
          ctx.abort("abort-with-gate");
        }
      }

      ping(): number {
        return syncGateAbortCtors;
      }
    }

    const ns3 = createTrackedNamespace({
      name: "ABORT_SYNC_GATE_CTOR",
      ctor: CtorSyncAbortGateDO,
      getEnv: () => ({}),
    });
    const stub3 = ns3.getByName("z");
    await expect(stub3.ping()).rejects.toThrow(/aborted: abort-with-gate/i);
    expect(syncGateAbortCtors).toBe(1);
    expect(await stub3.ping()).toBe(2);

    // 4. ctx.abort() inside RPC blockConcurrencyWhile rejects concurrent caller waiting on input gate
    let rpcAbortCtors = 0;
    const rpcAbortGate = createDeferred<void>();
    const rpcAbortEntered = createDeferred<void>();

    class RpcAbortDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        rpcAbortCtors += 1;
      }

      abortInGate(): Promise<void> {
        return this.ctx.blockConcurrencyWhile(async () => {
          rpcAbortEntered.resolve();
          await rpcAbortGate.promise;
          this.ctx.abort("rpc-gate-abort");
        });
      }

      who(): number {
        return rpcAbortCtors;
      }
    }

    const ns4 = createTrackedNamespace({
      name: "ABORT_RPC_GATE",
      ctor: RpcAbortDO,
      getEnv: () => ({}),
    });
    const stub4 = ns4.getByName("w");
    const holdCall = stub4.abortInGate();
    await rpcAbortEntered.promise;
    const waitingCaller = stub4.who();
    await flushMicrotasks();
    rpcAbortGate.resolve();
    await holdCall;
    await expect(waitingCaller).rejects.toThrow(/aborted: rpc-gate-abort/i);
    expect(rpcAbortCtors).toBe(1);
    // Subsequent fresh call reconstructs cleanly
    expect(await stub4.who()).toBe(2);
  });

  it("prevents disposed DO state.waitUntil() from hanging ns.drainWaitUntil() or leaking rejections after resetAll()", async () => {
    const forwarded: Promise<unknown>[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      class StaleWuDO extends DurableObject<unknown> {}
      const ns = createTrackedNamespace({
        name: "DISPOSED_WU_NS",
        ctor: StaleWuDO,
        getEnv: () => ({}),
        onWaitUntil: (p) => forwarded.push(p),
      });

      let oldState!: NodeDurableObjectState;
      await runInDurableObject(ns.getByName("a"), (_i, state) => {
        oldState = state;
      });
      await ns.resetAll();

      // Stale continuation registers a never-resolving promise & a hostile rejected native promise
      oldState.waitUntil(new Promise<void>(() => {}));
      const hostileRej = Promise.reject(new Error("stale-disposed-boom"));
      Object.defineProperty(hostileRej, "then", {
        get() {
          throw new Error("stale-then-explode");
        },
      });
      expect(() => oldState.waitUntil(hostileRej)).not.toThrow();

      // Must resolve immediately without hanging, and never forward to options.onWaitUntil
      const raced = await Promise.race([
        ns.drainWaitUntil().then(() => "drained"),
        new Promise<string>((r) => setTimeout(() => r("hung"), 150)),
      ]);
      expect(raced).toBe("drained");
      expect(forwarded).toEqual([]);

      await flushMicrotasks();
      expect(unhandled).toEqual([]);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

// ---------------------------------------------------------------------------
// Group 6: Proxy Stub, fetch, RPC Serialization & runInDurableObject
// ---------------------------------------------------------------------------

describe("Proxy stub, fetch, RPC serialization & runInDurableObject", () => {
  class BaseRpcDO extends DurableObject<unknown> {
    inheritedMethod(x: number): number {
      return x * 2;
    }
  }

  class RpcDO extends BaseRpcDO {
    instanceField = "hidden";
    storedObj = { count: 0 };

    get computed(): string {
      return "not-an-rpc";
    }

    override async fetch(request: Request): Promise<Response> {
      if (request.headers.get("Upgrade") === "websocket") {
        const pair = new WebSocketPair();
        this.ctx.acceptWebSocket(pair[1]);
        return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
      }
      return new Response(`${request.method} ${new URL(request.url).pathname}`);
    }

    syncAdd(a: number, b: number): number {
      return a + b;
    }

    syncVoid(): void {
      this.storedObj.count += 1;
    }

    syncThrow(): never {
      const err = Object.assign(new Error("sync-boom"), { code: "E_SYNC" });
      throw err;
    }

    mutateAndReturn(input: { items: number[]; bytes: Uint8Array }): {
      items: number[];
      bytes: Uint8Array;
      stored: { count: number };
    } {
      input.items.push(99);
      input.bytes[0] = 255;
      return { items: input.items, bytes: input.bytes, stored: this.storedObj };
    }

    answer(request: Request, meta: { ok: boolean }): Response {
      return new Response(`${request.headers.get("X-Req")}:${String(meta.ok)}`, { status: 201 });
    }

    passthroughNested(payload: {
      req: Request;
      res: Response;
      stream: ReadableStream<Uint8Array>;
      headers: Headers;
      url: URL;
      when: Date;
    }): {
      req: Request;
      res: Response;
      stream: ReadableStream<Uint8Array>;
      headers: Headers;
      url: URL;
      when: Date;
    } {
      return payload;
    }

    echo(value: unknown): unknown {
      return value;
    }
  }

  it("handles stub.fetch (string/URL/Request/101), sync RPC Promisification, and error propagation", async () => {
    installGlobals();
    const ns = createTrackedNamespace({ name: "RPC_NS", ctor: RpcDO, getEnv: () => ({}) });
    const stub = ns.getByName("main");

    expect(stub.name).toBe("main");
    expect(stub.id.equals(ns.idFromName("main"))).toBe(true);

    // stub.fetch with string, URL, Request, init, destructured, and 101 WebSocket upgrade
    const { fetch: detachedFetch } = stub;
    expect(await (await detachedFetch("https://do.test/one")).text()).toBe("GET /one");
    expect(await (await stub.fetch(new URL("https://do.test/two"), { method: "POST" })).text()).toBe(
      "POST /two",
    );
    expect(
      await (await stub.fetch(new Request("https://do.test/three", { method: "PUT" }))).text(),
    ).toBe("PUT /three");

    const upgrade = await stub.fetch("https://do.test/ws", {
      headers: { Upgrade: "websocket" },
    });
    expect(upgrade.status).toBe(101);
    expect((upgrade as unknown as { webSocket: NodeWebSocketLike | null }).webSocket).not.toBeNull();

    // Sync RPC methods ALWAYS return Promises
    const addPromise = stub.syncAdd(20, 22);
    expect(addPromise).toBeInstanceOf(Promise);
    expect(await addPromise).toBe(42);

    const voidPromise = stub.syncVoid();
    expect(voidPromise).toBeInstanceOf(Promise);
    expect(await voidPromise).toBeUndefined();

    // Inherited superclass methods are forwarded
    expect(await stub.inheritedMethod(21)).toBe(42);

    // Sync throw becomes rejected Promise preserving custom properties
    const errPromise = stub.syncThrow();
    expect(errPromise).toBeInstanceOf(Promise);
    await expect(errPromise).rejects.toMatchObject({ message: "sync-boom", code: "E_SYNC" });
  });

  it("clones plain RPC data, preserves top-level & nested Request/Response/Streams (even native Undici under installGlobals), and rejects uncloneables", async () => {
    // Create native Undici Request & Response BEFORE installGlobals() replaces globalThis.Request/Response
    const nativeReq = new Request("https://outside.test/a", { headers: { "X-Req": "native" } });
    const nativeRes = new Response("native-body", { status: 202 });

    installGlobals();
    const ns = createTrackedNamespace({ name: "CLONE_NS", ctor: RpcDO, getEnv: () => ({}) });
    const stub = ns.getByName("clone");

    // Plain object & Uint8Array mutation isolation in both directions
    const payload = { items: [1, 2], bytes: new Uint8Array([10, 20]) };
    const returned = await stub.mutateAndReturn(payload);
    expect(payload.items).toEqual([1, 2]);
    expect(payload.bytes[0]).toBe(10);
    expect(returned.items).toEqual([1, 2, 99]);
    expect(returned.bytes[0]).toBe(255);
    returned.stored.count = 777;
    expect(await runInDurableObject(stub, (inst) => inst.storedObj.count)).toBe(0);

    // Top-level Request/Response passthrough (including native Undici Request while installGlobals is active)
    const answerRes = await stub.answer(nativeReq, { ok: true });
    expect(answerRes.status).toBe(201);
    expect(await answerRes.text()).toBe("native:true");

    // Top-level native Undici Response returned through RPC while installGlobals is active
    const echoedNativeRes = await stub.echo(nativeRes);
    expect(echoedNativeRes).toBe(nativeRes);

    // Nested Request, Response, ReadableStream, Headers, URL, Date
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([7, 8]));
        controller.close();
      },
    });
    const headers = new Headers({ "X-Test": "1" });
    const url = new URL("https://example.test/path");
    const when = new Date(1_700_000_000_000);
    const nestedOut = await stub.passthroughNested({
      req: nativeReq,
      res: nativeRes,
      stream,
      headers,
      url,
      when,
    });
    expect(nestedOut.req).toBe(nativeReq);
    expect(nestedOut.res).toBe(nativeRes);
    expect(nestedOut.stream).toBe(stream);
    expect(nestedOut.headers).not.toBe(headers);
    expect(nestedOut.headers.get("X-Test")).toBe("1");
    expect(nestedOut.url).not.toBe(url);
    expect(nestedOut.url.href).toBe(url.href);
    expect(nestedOut.when).not.toBe(when);
    expect(nestedOut.when.getTime()).toBe(when.getTime());
    await stream.cancel();

    // Functions (top-level & nested) become callable async RPC stubs (matching workerd JS RPC),
    // while Symbols still reject with DataCloneError.
    const fnStub = (await stub.echo((x: number) => x + 1)) as (x: number) => Promise<number>;
    expect(typeof fnStub).toBe("function");
    expect(await fnStub(41)).toBe(42);
    const nestedWithFn = (await stub.echo({
      res: nativeRes,
      read: () => "chunk",
    })) as { res: Response; read: () => Promise<string> };
    expect(nestedWithFn.res).toBe(nativeRes);
    expect(await nestedWithFn.read()).toBe("chunk");

    await expect(stub.echo(Symbol("nope"))).rejects.toMatchObject({ name: "DataCloneError" });
    await expect(stub.echo({ res: nativeRes, sym: Symbol("nested") })).rejects.toMatchObject({
      name: "DataCloneError",
    });
  });

  it("blocks internal/thenable keys on Proxy, preserves Symbols & spying, and validates runInDurableObject", async () => {
    const ns = createTrackedNamespace({ name: "PROXY_NS", ctor: RpcDO, getEnv: () => ({}) });
    const stub = ns.getByName("proxy");

    // Non-thenable: awaiting Promise.resolve(stub) yields stub itself
    expect(await Promise.resolve(stub)).toBe(stub);
    expect(String(stub)).toBe("[object DurableObjectStub]");

    const raw = stub as unknown as Record<PropertyKey, unknown>;
    for (const blocked of [
      "then",
      "catch",
      "finally",
      "ctx",
      "env",
      "alarm",
      "webSocketMessage",
      "webSocketClose",
      "webSocketError",
      "constructor",
      "toJSON",
      "computed",
      "instanceField",
      "missingMethod",
    ]) {
      expect(raw[blocked]).toBeUndefined();
      expect(blocked in stub).toBe(false);
    }
    expect("syncAdd" in stub).toBe(true);
    expect("id" in stub).toBe(true);
    expect("fetch" in stub).toBe(true);
    expect(() => {
      raw.syncAdd = () => 0;
    }).toThrow(TypeError);

    // vi.spyOn(prototype) and vi.spyOn(instance) work dynamically
    const protoSpy = vi.spyOn(RpcDO.prototype, "syncAdd").mockReturnValueOnce(123);
    expect(await stub.syncAdd(1, 2)).toBe(123);
    expect(protoSpy).toHaveBeenCalledWith(1, 2);

    await runInDurableObject(stub, (inst) => {
      vi.spyOn(inst, "syncAdd").mockReturnValueOnce(456);
    });
    expect(await stub.syncAdd(1, 2)).toBe(456);

    // Invalid stubs & callbacks reject with TypeError
    await expect(runInDurableObject({} as never, () => 1)).rejects.toThrow(TypeError);
    await expect(runInDurableObject(stub, null as never)).rejects.toThrow(TypeError);

    // Stub proxy target is frozen so Object.defineProperty cannot mutate it
    expect(() =>
      Object.defineProperty(stub, "hacked", { value: 1, configurable: true }),
    ).toThrow(TypeError);
  });

  it("keeps a buffer and the views over it sharing memory across RPC, as structured clone does", async () => {
    class BufferEchoDO extends DurableObject<unknown> {
      echo(value: unknown): unknown {
        return value;
      }
    }

    const ns = createTrackedNamespace({
      name: "BUFFER_ALIAS_NS",
      ctor: BufferEchoDO,
      getEnv: () => ({}),
    });
    const buffer = new ArrayBuffer(8);
    const sent = {
      buffer,
      bytes: new Uint8Array(buffer, 2, 4),
      words: new Uint16Array(buffer),
      view: new DataView(buffer, 4),
      // A Buffer arrives as the Uint8Array it is.
      node: Buffer.from("hi"),
    };
    const got = (await ns.getByName("echo").echo(sent)) as typeof sent;

    expect(got.buffer).not.toBe(buffer);
    expect(got.bytes.buffer).toBe(got.buffer);
    expect(got.words.buffer).toBe(got.buffer);
    expect(got.view).toBeInstanceOf(DataView);
    expect(got.view.buffer).toBe(got.buffer);
    expect([got.bytes.byteOffset, got.bytes.length]).toEqual([2, 4]);
    expect([got.view.byteOffset, got.view.byteLength]).toEqual([4, 4]);
    got.view.setUint8(0, 9);
    expect(got.bytes[2]).toBe(9);
    expect(new Uint8Array(buffer)[4]).toBe(0);
    expect(Buffer.isBuffer(got.node)).toBe(false);
    expect(got.node).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(got.node)).toBe("hi");
  });

  it("sends views over a resizable buffer as structured clone does: sharing it, and tracking its length if they did", async () => {
    class BufferEchoDO extends DurableObject<unknown> {
      echo(value: unknown): unknown {
        return value;
      }
    }

    const stub = createTrackedNamespace({
      name: "RESIZABLE_BUFFER_NS",
      ctor: BufferEchoDO,
      getEnv: () => ({}),
    }).getByName("echo");
    const buffer = new ArrayBuffer(4, { maxByteLength: 8 });
    const sent = {
      buffer,
      tracking: new Uint8Array(buffer),
      // Reaches the buffer's end, as a tracking view does, but keeps its length.
      fixed: new Uint8Array(buffer, 0, 4),
      words: new Uint16Array(buffer, 2),
      view: new DataView(buffer, 1),
    };
    const got = (await stub.echo(sent)) as typeof sent;
    expect(got.buffer).not.toBe(buffer);
    for (const view of [got.tracking, got.fixed, got.words, got.view]) {
      expect(view.buffer).toBe(got.buffer);
    }
    got.fixed[3] = 9;
    expect([got.tracking[3], got.words[0], got.view.getUint8(2)]).toEqual([9, 9 << 8, 9]);
    expect(new Uint8Array(buffer)[3]).toBe(0);
    got.buffer.resize(8);
    expect([got.tracking.length, got.fixed.length, got.words.length, got.view.byteLength]).toEqual([
      8, 4, 3, 7,
    ]);

    // With no room to grow, a fixed view still differs: shrinking leaves it outside its buffer.
    const full = new ArrayBuffer(4, { maxByteLength: 4 });
    const [tracksFull, fixedFull] = (await stub.echo([
      new Uint8Array(full, 1),
      new Uint8Array(full, 1, 3),
    ])) as Uint8Array[];
    (tracksFull!.buffer as ArrayBuffer).resize(2);
    expect([tracksFull!.length, fixedFull!.length]).toEqual([1, 0]);

    // and refusing one that the buffer has shrunk out from under
    const shrunk = new ArrayBuffer(8, { maxByteLength: 8 });
    const outside = new Uint8Array(shrunk, 4, 4);
    shrunk.resize(2);
    await expect(stub.echo(outside)).rejects.toMatchObject({ name: "DataCloneError" });
  });

  it("preserves own __proto__ keys without prototype mutation, shared Headers/URL identity, and returned Error custom properties across RPC", async () => {
    class CustomAppError extends Error {
      code: string;
      status: number;

      constructor(message: string, code: string, status: number) {
        super(message);
        this.name = "CustomAppError";
        this.code = code;
        this.status = status;
      }
    }

    class CloneEdgeDO extends DurableObject<unknown> {
      echo(value: unknown): unknown {
        return value;
      }

      returnPlainError(): Error {
        return Object.assign(new Error("returned-err"), { code: "E_RETURNED", status: 422 });
      }

      returnCustomError(): Error {
        return new CustomAppError("custom-msg", "E_CUSTOM", 409);
      }

      returnNestedError(): { ok: false; err: Error } {
        const inner = Object.assign(new TypeError("inner-type"), { code: "E_INNER" });
        const outer = Object.assign(new Error("outer-msg", { cause: inner }), { code: "E_OUTER" });
        return { ok: false, err: outer };
      }

      returnCircularError(): Error {
        const err = Object.assign(new RangeError("loop-err"), { code: "E_LOOP" }) as RangeError & {
          cause?: unknown;
        };
        err.cause = err;
        return err;
      }

      returnAggregateError(): AggregateError {
        const child = Object.assign(new Error("child"), { code: "E_CHILD" });
        return Object.assign(new AggregateError([child], "agg-msg"), { code: "E_AGG" });
      }

      returnDomException(): DOMException {
        return new DOMException("aborted-op", "AbortError");
      }
    }

    const ns = createTrackedNamespace({
      name: "CLONE_EDGE_NS",
      ctor: CloneEdgeDO,
      getEnv: () => ({}),
    });
    const stub = ns.getByName("edge");

    // 1. Own enumerable "__proto__" key alongside Response does NOT mutate prototype or throw DataCloneError
    const res = new Response("ok");
    const protoPayload = Object.defineProperty(
      { res },
      "__proto__",
      { value: { polluted: true }, enumerable: true, writable: true, configurable: true },
    );
    const echoedProto = (await stub.echo(protoPayload)) as Record<string, unknown>;
    expect(Object.getPrototypeOf(echoedProto)).toBe(Object.prototype);
    expect(Object.hasOwn(echoedProto, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(echoedProto, "__proto__")?.value).toEqual({
      polluted: true,
    });
    expect(echoedProto.res).toBe(res);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

    // 2. Shared Headers and URL references preserve reference identity while cloning
    const sharedHeaders = new Headers({ "X-Shared": "yes" });
    const sharedUrl = new URL("https://shared.example/path");
    const sharedOut = (await stub.echo({
      res,
      h1: sharedHeaders,
      h2: sharedHeaders,
      u1: sharedUrl,
      u2: sharedUrl,
    })) as {
      res: Response;
      h1: Headers;
      h2: Headers;
      u1: URL;
      u2: URL;
    };
    expect(sharedOut.h1).not.toBe(sharedHeaders);
    expect(sharedOut.h1).toBe(sharedOut.h2);
    expect(sharedOut.h1.get("X-Shared")).toBe("yes");
    expect(sharedOut.u1).not.toBe(sharedUrl);
    expect(sharedOut.u1).toBe(sharedOut.u2);
    expect(sharedOut.u1.href).toBe(sharedUrl.href);

    // 3. Returned Error instances preserve .code, .status, subclass .name, stack, recursive cause, and cycles
    const plainErr = (await stub.returnPlainError()) as Error & { code?: string; status?: number };
    expect(plainErr).toBeInstanceOf(Error);
    expect(plainErr.message).toBe("returned-err");
    expect(plainErr.code).toBe("E_RETURNED");
    expect(plainErr.status).toBe(422);
    expect(typeof plainErr.stack).toBe("string");

    const customErr = (await stub.returnCustomError()) as Error & { code?: string; status?: number };
    expect(customErr).toBeInstanceOf(Error);
    expect(customErr.name).toBe("CustomAppError");
    expect(customErr.message).toBe("custom-msg");
    expect(customErr.code).toBe("E_CUSTOM");
    expect(customErr.status).toBe(409);

    const nested = await stub.returnNestedError();
    const outerErr = nested.err as Error & { code?: string; cause?: Error & { code?: string } };
    expect(outerErr).toBeInstanceOf(Error);
    expect(outerErr.code).toBe("E_OUTER");
    expect(outerErr.cause).toBeInstanceOf(TypeError);
    expect(outerErr.cause?.message).toBe("inner-type");
    expect(outerErr.cause?.code).toBe("E_INNER");

    const circErr = (await stub.returnCircularError()) as RangeError & {
      code?: string;
      cause?: unknown;
    };
    expect(circErr).toBeInstanceOf(RangeError);
    expect(circErr.code).toBe("E_LOOP");
    expect(circErr.cause).toBe(circErr);

    const aggErr = (await stub.returnAggregateError()) as AggregateError & { code?: string };
    expect(aggErr).toBeInstanceOf(AggregateError);
    expect(aggErr.code).toBe("E_AGG");
    expect(aggErr.errors).toHaveLength(1);
    expect((aggErr.errors[0] as Error & { code?: string }).code).toBe("E_CHILD");

    // 4. DOMException stays a DOMException
    const domErr = await stub.returnDomException();
    expect(domErr).toBeInstanceOf(DOMException);
    expect(domErr.name).toBe("AbortError");
    expect(domErr.message).toBe("aborted-op");
  });
});

// ---------------------------------------------------------------------------
// Group 7: WebSocket Hibernation, Auto-Response, FIFO Delivery & Eviction
// ---------------------------------------------------------------------------

describe("WebSocket hibernation, auto-response, FIFO delivery & eviction", () => {
  it("preserves insertion order, WeakMap identity, tag order, deduplication & validation in acceptWebSocket", async () => {
    class WsDO extends DurableObject<unknown> {}
    const ns = createTrackedNamespace({ name: "WS_TAGS_NS", ctor: WsDO, getEnv: () => ({}) });
    const otherNs = createTrackedNamespace({ name: "WS_OTHER_NS", ctor: WsDO, getEnv: () => ({}) });
    const stub = ns.getByName("room");

    const p1 = new WebSocketPair();
    const p2 = new WebSocketPair();
    const p3 = new WebSocketPair();
    const pClosed = new WebSocketPair();
    disposeWebSocket(pClosed[1]);
    const pAccepted = new WebSocketPair();
    pAccepted[1].accept();
    const pOther = new WebSocketPair();

    await runInDurableObject(otherNs.getByName("other"), (_i, s) => {
      s.acceptWebSocket(pOther[1]);
    });

    const inputTags = ["user:ada", "session:1", "user:ada", "app"];
    const meta = new WeakMap<NodeWebSocketLike, string>();

    await runInDurableObject(stub, (_inst, state) => {
      // Validation errors never pollute getWebSockets()
      expect(() => state.acceptWebSocket({} as NodeWebSocketLike)).toThrow(TypeError);
      expect(() => state.acceptWebSocket(pClosed[1])).toThrow(TypeError);
      expect(() => state.acceptWebSocket(pAccepted[1])).toThrow();
      expect(() => state.acceptWebSocket(pOther[1])).toThrow();
      expect(() => state.acceptWebSocket(p1[1], "bad" as unknown as string[])).toThrow(TypeError);
      expect(() =>
        state.acceptWebSocket(
          p1[1],
          Array.from({ length: 11 }, (_, i) => `t${i}`),
        ),
      ).toThrow(TypeError);
      expect(() => state.acceptWebSocket(p1[1], ["x".repeat(257)])).toThrow(TypeError);
      expect(state.getWebSockets()).toEqual([]);

      state.acceptWebSocket(p1[1], inputTags);
      state.acceptWebSocket(p2[1], ["user:grace", "session:2"]);
      state.acceptWebSocket(p3[1], ["user:ada", "session:3"]);

      // Duplicate acceptWebSocket on same DO throws
      expect(() => state.acceptWebSocket(p1[1])).toThrow();

      // Mutating caller tags array or returned getTags array does not mutate state
      inputTags.push("mutated");
      const tags1 = state.getTags(p1[1]);
      expect(tags1).toEqual(["user:ada", "session:1", "app"]);
      tags1.push("mutated-2");
      expect(state.getTags(p1[1])).toEqual(["user:ada", "session:1", "app"]);
      expect(state.getTags(pOther[1])).toEqual([]);

      // Exact object identity & insertion order
      meta.set(p1[1], "first");
      meta.set(p3[1], "third");
      expect(state.getWebSockets()).toEqual([p1[1], p2[1], p3[1]]);
      expect(state.getWebSockets("user:ada")).toEqual([p1[1], p3[1]]);
      expect(state.getWebSockets("user:ada")[0]).toBe(p1[1]);
      expect(meta.get(state.getWebSockets("user:ada")[0] as NodeWebSocketLike)).toBe("first");
      expect(meta.get(state.getWebSockets("user:ada")[1] as NodeWebSocketLike)).toBe("third");
      expect(state.getWebSockets("missing")).toEqual([]);
    });
  });

  it("handles server close visibility, client close tags/removal timing, minimal DO close echo, and error events", async () => {
    const closeGate = createDeferred<void>();
    const observed: string[] = [];

    class CloseTimingDO extends DurableObject<unknown> {
      override async webSocketClose(
        ws: NodeWebSocketLike,
        code: number,
        reason: string,
        wasClean: boolean,
      ): Promise<void> {
        observed.push(
          `start:${code}:${reason}:${String(wasClean)}:rs=${ws.readyState}:tags=${this.ctx.getTags(ws).join(",")}`,
        );
        await closeGate.promise;
        // Tags & socket visibility remain intact across awaits inside webSocketClose
        observed.push(
          `end:tags=${this.ctx.getTags(ws).join(",")}:present=${String(this.ctx.getWebSockets().includes(ws))}`,
        );
        ws.close(code === 1005 ? 1000 : code, "echo");
      }

      override webSocketError(_ws: NodeWebSocketLike, error: unknown): void {
        observed.push(`error:${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const ns = createTrackedNamespace({ name: "WS_CLOSE_NS", ctor: CloseTimingDO, getEnv: () => ({}) });
    const stub = ns.getByName("close-test");

    // 1. Client-initiated close + error event
    const p1 = new WebSocketPair();
    p1[0].accept();
    const clientClose1 = createDeferred<CloseEvent>();
    p1[0].addEventListener("close", (ev) => clientClose1.resolve(ev));

    await runInDurableObject(stub, (_i, s) => s.acceptWebSocket(p1[1], ["u1", "s1"]));

    // webSocketError does NOT remove socket
    simulateWebSocketError(p1[1], new Error("blip"));
    await waitForCondition(() => observed.includes("error:blip"));
    expect(await runInDurableObject(stub, (_i, s) => s.getWebSockets().length)).toBe(1);

    // Client calls close() with no args -> wire code 1005, server readyState === CLOSING (2)
    p1[0].close();
    await waitForCondition(() => observed.some((entry) => entry.startsWith("start:1005:")));
    expect(observed).toContain("start:1005::true:rs=2:tags=u1,s1");
    // Socket MUST stay in getWebSockets() while webSocketClose is awaiting
    expect(await runInDurableObject(stub, (_i, s) => s.getWebSockets("u1").length)).toBe(1);

    closeGate.resolve();
    const closedEv1 = await clientClose1.promise;
    expect(closedEv1.code).toBe(1000);
    await waitForCondition(() => observed.some((entry) => entry.startsWith("end:")));
    await flushMicrotasks();
    expect(await runInDurableObject(stub, (_i, s) => s.getWebSockets().length)).toBe(0);
    expect(await runInDurableObject(stub, (_i, s) => s.getTags(p1[1]))).toEqual([]);

    // 2. Server-initiated close: synchronously CLOSING (2) & STILL in getWebSockets(), removed after reciprocation
    const p2 = new WebSocketPair();
    p2[0].accept();
    await runInDurableObject(stub, (_i, s) => {
      s.acceptWebSocket(p2[1], ["u2"]);
      p2[1].close(4001, "Reconnect");
      expect(p2[1].readyState).toBe(2);
      expect(s.getWebSockets("u2")).toEqual([p2[1]]);
    });
    await waitForCondition(() => observed.some((e) => e.startsWith("start:4001:Reconnect:true:")));
    await flushMicrotasks();
    expect(await runInDurableObject(stub, (_i, s) => s.getWebSockets("u2"))).toEqual([]);

    // 3. Minimal DO without webSocketClose still completes close handshake in finally
    class MinimalWsDO extends DurableObject<unknown> {}
    const minNs = createTrackedNamespace({ name: "MIN_WS_NS", ctor: MinimalWsDO, getEnv: () => ({}) });
    const minStub = minNs.getByName("min");
    const p3 = new WebSocketPair();
    p3[0].accept();
    const minClientClose = createDeferred<CloseEvent>();
    p3[0].addEventListener("close", (ev) => minClientClose.resolve(ev));
    await runInDurableObject(minStub, (_i, s) => s.acceptWebSocket(p3[1], ["u3"]));
    p3[0].close();
    const minEv = await minClientClose.promise;
    expect(minEv.code).toBe(1000);
    expect(minEv.wasClean).toBe(true);
    await flushMicrotasks();
    expect(await runInDurableObject(minStub, (_i, s) => s.getWebSockets())).toEqual([]);

    // 4. Abnormal close delivers wasClean: false and removes socket
    const p4 = new WebSocketPair();
    p4[0].accept();
    await runInDurableObject(stub, (_i, s) => s.acceptWebSocket(p4[1], ["u4"]));
    simulateWebSocketAbnormalClose(p4[1], 1006, "dropped");
    await waitForCondition(() => observed.some((e) => e.startsWith("start:1006:dropped:false:")));
    await flushMicrotasks();
    expect(await runInDurableObject(stub, (_i, s) => s.getWebSockets("u4"))).toEqual([]);
  });

  it("answers auto-response pings while evicted without waking constructor, respecting fake Date, attachments & binary bypass", async () => {
    let ctorCalls = 0;
    const received: Array<string | ArrayBuffer> = [];

    class PingDO extends DurableObject<unknown> {
      inMemoryOnly = "fresh";

      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        ctorCalls += 1;
        ctx.setWebSocketAutoResponse(
          new NodeWebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'),
        );
      }

      markMemory(): void {
        this.inMemoryOnly = "mutated";
      }

      readMemory(): string {
        return this.inMemoryOnly;
      }

      override webSocketMessage(_ws: NodeWebSocketLike, message: string | ArrayBuffer): void {
        received.push(message);
      }
    }

    const t0 = 1_750_000_000_000;
    vi.useFakeTimers({ toFake: ["Date"], now: t0 });

    const ns = createTrackedNamespace({ name: "PING_NS", ctor: PingDO, getEnv: () => ({}) });
    const stub = ns.getByName("ws");

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    client.accept();
    const clientMessages: Array<string | ArrayBuffer> = [];
    client.addEventListener("message", (ev) => {
      clientMessages.push(ev.data as string | ArrayBuffer);
    });

    await stub.markMemory();
    expect(ctorCalls).toBe(1);

    await runInDurableObject(stub, (_inst, state) => {
      expect(state.getWebSocketAutoResponse()?.request).toBe('{"type":"ping"}');
      expect(state.getWebSocketAutoResponse()?.response).toBe('{"type":"pong"}');
      expect(() =>
        state.setWebSocketAutoResponse(null as unknown as NodeWebSocketRequestResponsePair),
      ).toThrow(TypeError);

      server.serializeAttachment({ userId: "u-ada", tab: 1 });
      state.acceptWebSocket(server, ["user:ada", "session:abc"]);
      expect(state.getWebSocketAutoResponseTimestamp(server)).toBeNull();
    });

    // Ping while live
    client.send('{"type":"ping"}');
    await waitForCondition(() => clientMessages.length === 1);
    expect(clientMessages[0]).toBe('{"type":"pong"}');
    expect(received).toEqual([]);

    // Defensive Date copy on getWebSocketAutoResponseTimestamp
    await runInDurableObject(stub, (_inst, state) => {
      const ts = state.getWebSocketAutoResponseTimestamp(server);
      expect(ts?.getTime()).toBe(t0);
      ts?.setTime(0);
      expect(state.getWebSocketAutoResponseTimestamp(server)?.getTime()).toBe(t0);
    });

    // Evict DO (default hibernate) -> pings MUST be answered WITHOUT waking constructor!
    await evictDurableObject(stub);
    vi.setSystemTime(t0 + 5_000);
    client.send('{"type":"ping"}');
    await waitForCondition(() => clientMessages.length === 2);
    expect(clientMessages[1]).toBe('{"type":"pong"}');
    expect(ctorCalls).toBe(1);
    expect(received).toEqual([]);

    // Non-matching string wakes evicted DO and hits webSocketMessage
    client.send('{"type":"ping","nonce":"1"}');
    await waitForCondition(() => received.length === 1);
    expect(ctorCalls).toBe(2);
    expect(received[0]).toBe('{"type":"ping","nonce":"1"}');
    expect(await stub.readMemory()).toBe("fresh");

    // Verify timestamp, attachment, tags, and socket identity survived eviction
    await runInDurableObject(stub, (_inst, state) => {
      expect(state.getWebSocketAutoResponseTimestamp(server)?.getTime()).toBe(t0 + 5_000);
      expect(state.getWebSockets()).toEqual([server]);
      expect(state.getTags(server)).toEqual(["user:ada", "session:abc"]);
      expect(server.deserializeAttachment()).toEqual({ userId: "u-ada", tab: 1 });
    });

    // Binary ArrayBuffer containing exact ping text MUST bypass auto-response and wake DO
    await evictDurableObject(stub);
    const binaryPing = new TextEncoder().encode('{"type":"ping"}');
    client.send(binaryPing);
    await waitForCondition(() => received.length === 2);
    expect(ctorCalls).toBe(3);
    expect(received[1]).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(received[1] as ArrayBuffer)).toBe('{"type":"ping"}');

    // Clearing auto-response causes exact ping text to hit webSocketMessage while keeping prior timestamp
    await runInDurableObject(stub, (_inst, state) => {
      state.setWebSocketAutoResponse(undefined);
      expect(state.getWebSocketAutoResponse()).toBeNull();
      expect(state.getWebSocketAutoResponseTimestamp(server)?.getTime()).toBe(t0 + 5_000);
    });
    client.send('{"type":"ping"}');
    await waitForCondition(() => received.length === 3);
    expect(received[2]).toBe('{"type":"ping"}');
  });

  it("preserves per-socket FIFO order across eviction wake + blockConcurrencyWhile and recovers from handler errors", async () => {
    const events: string[] = [];
    let ctorCount = 0;
    let initGate = createDeferred<void>();

    class FifoWsDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        ctorCount += 1;
        const gate = initGate;
        void ctx.blockConcurrencyWhile(async () => {
          await gate.promise;
          events.push(`ctor-done:${ctorCount}`);
        });
      }

      override webSocketMessage(_ws: NodeWebSocketLike, message: string | ArrayBuffer): void | Promise<void> {
        const text = String(message);
        events.push(`msg:${text}`);
        if (text === "sync-throw") {
          throw new Error("sync-msg-err");
        }
        if (text === "async-reject") {
          return Promise.reject(new Error("async-msg-err"));
        }
      }

      override webSocketClose(ws: NodeWebSocketLike, code: number): void {
        events.push(`close:${code}`);
        ws.close(1000, "done");
      }
    }

    const ns = createTrackedNamespace({ name: "FIFO_WS_NS", ctor: FifoWsDO, getEnv: () => ({}) });
    const stub = ns.getByName("fifo");
    initGate.resolve();

    const pair = new WebSocketPair();
    pair[0].accept();
    await runInDurableObject(stub, (_i, s) => s.acceptWebSocket(pair[1]));
    expect(ctorCount).toBe(1);

    // Evict and hold constructor gate on wake
    await evictDurableObject(stub);
    initGate = createDeferred<void>();

    // Burst messages (including sync throw & async reject) + close while evicted
    pair[0].send("m1");
    pair[0].send("sync-throw");
    pair[0].send("async-reject");
    pair[0].send("m2");
    pair[0].close(1000, "bye");

    await flushMicrotasks();
    expect(ctorCount).toBe(2);
    expect(events).toEqual(["ctor-done:1"]);

    initGate.resolve();
    await waitForCondition(() => events.includes("close:1000"));
    expect(events).toEqual([
      "ctor-done:1",
      "ctor-done:2",
      "msg:m1",
      "msg:sync-throw",
      "msg:async-reject",
      "msg:m2",
      "close:1000",
    ]);
  });

  it("does not deadlock when webSocketMessage awaits external work and later messages or close arrive on the same socket", async () => {
    const cameraHold = createDeferred<void>();
    const log: string[] = [];

    class HuddleLikeDO extends DurableObject<unknown> {
      override async webSocketMessage(_ws: NodeWebSocketLike, message: string | ArrayBuffer): Promise<void> {
        const text = String(message);
        log.push(`enter:${text}`);
        if (text === "camera") {
          await cameraHold.promise;
        }
        log.push(`done:${text}`);
      }

      override async webSocketClose(ws: NodeWebSocketLike): Promise<void> {
        log.push("close");
        ws.close(1000, "bye");
      }
    }

    const ns = createTrackedNamespace({ name: "HUDDLE_NS", ctor: HuddleLikeDO, getEnv: () => ({}) });
    const stub = ns.getByName("huddle");
    const pair = new WebSocketPair();
    pair[0].accept();
    await runInDurableObject(stub, (_i, s) => s.acceptWebSocket(pair[1]));

    pair[0].send("camera");
    await waitForCondition(() => log.includes("enter:camera"));

    // Both "screen" and close MUST enter and finish BEFORE cameraHold resolves
    pair[0].send("screen");
    await waitForCondition(() => log.includes("done:screen"));
    pair[0].close(1000, "leaving");
    await waitForCondition(() => log.includes("close"));
    expect(log).not.toContain("done:camera");

    cameraHold.resolve();
    await waitForCondition(() => log.includes("done:camera"));
  });

  it("handles evictDurableObject({ webSockets: 'close' }), state.abort(), resetAll(), and disposeAll() without waking evicted DOs", async () => {
    let ctorCalls = 0;
    let closeCallbacks = 0;

    class EvictCloseDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        ctorCalls += 1;
      }

      override webSocketClose(): void {
        closeCallbacks += 1;
      }

      triggerAbort(reason: string): void {
        this.ctx.abort(reason);
      }
    }

    const ns = createTrackedNamespace({ name: "EVICT_CLOSE_NS", ctor: EvictCloseDO, getEnv: () => ({}) });
    const stub = ns.getByName("room");

    // Validation errors on evictDurableObject
    await expect(evictDurableObject({} as never)).rejects.toThrow(TypeError);
    await expect(
      evictDurableObject(stub, { webSockets: "invalid" as "close" }),
    ).rejects.toThrow(TypeError);

    // Evict with { webSockets: "close" } on ALREADY-evicted DO closes hibernated sockets without waking DO
    const p1 = new WebSocketPair();
    p1[0].accept();
    const closeEv1 = createDeferred<CloseEvent>();
    p1[0].addEventListener("close", (ev) => closeEv1.resolve(ev));

    await runInDurableObject(stub, async (_i, s) => {
      await s.storage.put("keep", "yes");
      await s.storage.setAlarm(Date.now() + 60_000);
      s.acceptWebSocket(p1[1], ["t1"]);
    });
    expect(ctorCalls).toBe(1);

    await evictDurableObject(stub, { webSockets: "hibernate" });
    await evictDurableObject(stub, { webSockets: "close" });

    const ev1 = await closeEv1.promise;
    expect(ev1.code).toBe(1006);
    expect(ev1.wasClean).toBe(false);
    await flushMicrotasks();
    expect(ctorCalls).toBe(1);
    expect(closeCallbacks).toBe(0);

    // KV & alarm survived, sockets cleared
    await runInDurableObject(stub, async (_i, s) => {
      expect(await s.storage.get("keep")).toBe("yes");
      expect(await s.storage.getAlarm()).not.toBeNull();
      expect(s.getWebSockets()).toEqual([]);
    });
    expect(ctorCalls).toBe(2);

    // state.abort() evicts instance & closes sockets without waking DO
    const p2 = new WebSocketPair();
    p2[0].accept();
    const closeEv2 = createDeferred<CloseEvent>();
    p2[0].addEventListener("close", (ev) => closeEv2.resolve(ev));
    await runInDurableObject(stub, (_i, s) => s.acceptWebSocket(p2[1]));
    await stub.triggerAbort("reset-now");
    const ev2 = await closeEv2.promise;
    expect(ev2.code).toBe(1006);
    expect(ev2.reason).toBe("reset-now");
    expect(ev2.wasClean).toBe(false);
    await flushMicrotasks();
    expect(ctorCalls).toBe(2);
    expect(closeCallbacks).toBe(0);

    // evictAll({ webSockets: "close" }) & resetAll() silently disposes sockets (zero wakeups)
    const p3 = new WebSocketPair();
    p3[0].accept();
    await runInDurableObject(stub, (_i, s) => s.acceptWebSocket(p3[1]));
    expect(ctorCalls).toBe(3);
    await ns.resetAll();
    await flushMicrotasks();
    expect(p3[1].readyState).toBe(3);
    expect(ctorCalls).toBe(3);
    expect(closeCallbacks).toBe(0);

    // disposeAll() marks namespace disposed so subsequent calls reject cleanly
    await ns.disposeAll();
    await expect(stub.triggerAbort("nope")).rejects.toThrow(/disposed/i);
  });

  it("handles pre-buffered frames before acceptWebSocket, webSocketClose errors, and webSocketMessage entering blockConcurrencyWhile", async () => {
    const events: string[] = [];
    const blockGate = createDeferred<void>();

    class EdgeWsDO extends DurableObject<unknown> {
      override webSocketMessage(ws: NodeWebSocketLike, message: string | ArrayBuffer): void {
        const text = String(message);
        events.push(`msg:${text}`);
        if (text === "gate") {
          void this.ctx.blockConcurrencyWhile(async () => {
            events.push("gate-start");
            await blockGate.promise;
            events.push("gate-end");
          });
        }
        if (text === "echo") {
          ws.send("echoed");
        }
      }

      override webSocketClose(
        _ws: NodeWebSocketLike,
        code: number,
        reason: string,
      ): void | Promise<void> {
        events.push(`close:${code}:${reason}`);
        if (reason === "sync-fail") {
          throw new Error("close-sync-err");
        }
        if (reason === "async-fail") {
          return Promise.resolve().then(() => {
            throw new Error("close-async-err");
          });
        }
      }
    }

    const ns = createTrackedNamespace({ name: "WS_EDGE_NS", ctor: EdgeWsDO, getEnv: () => ({}) });
    const stub = ns.getByName("edge");

    // 1. Pre-buffered ping + message + close delivered in order after acceptWebSocket
    const p1 = new WebSocketPair();
    p1[0].accept();
    const p1ClientMsgs: unknown[] = [];
    const p1ClientClose = createDeferred<CloseEvent>();
    p1[0].addEventListener("message", (ev) => p1ClientMsgs.push(ev.data));
    p1[0].addEventListener("close", (ev) => p1ClientClose.resolve(ev));

    p1[0].send('{"type":"ping"}');
    p1[0].send("buffered");
    p1[0].close(1000, "sync-fail");

    await runInDurableObject(stub, (_i, s) => {
      s.setWebSocketAutoResponse(
        new NodeWebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'),
      );
      s.acceptWebSocket(p1[1], ["u1"]);
    });

    const ev1 = await p1ClientClose.promise;
    expect(ev1.code).toBe(1000);
    expect(p1ClientMsgs).toEqual(['{"type":"pong"}']);
    await waitForCondition(() => events.includes("close:1000:sync-fail"));
    await flushMicrotasks();
    // Even though webSocketClose threw synchronously, socket was removed & echoed
    expect(await runInDurableObject(stub, (_i, s) => s.getWebSockets())).toEqual([]);

    // 2. Async rejection in webSocketClose still removes socket and completes handshake
    const p2 = new WebSocketPair();
    p2[0].accept();
    const p2ClientClose = createDeferred<CloseEvent>();
    p2[0].addEventListener("close", (ev) => p2ClientClose.resolve(ev));
    await runInDurableObject(stub, (_i, s) => s.acceptWebSocket(p2[1], ["u2"]));
    p2[0].close(1000, "async-fail");
    const ev2 = await p2ClientClose.promise;
    expect(ev2.code).toBe(1000);
    await flushMicrotasks();
    expect(await runInDurableObject(stub, (_i, s) => s.getWebSockets())).toEqual([]);

    // 3. webSocketMessage calling blockConcurrencyWhile gates subsequent message on same socket
    const p3 = new WebSocketPair();
    p3[0].accept();
    await runInDurableObject(stub, (_i, s) => s.acceptWebSocket(p3[1], ["u3"]));
    p3[0].send("gate");
    p3[0].send("after-gate");
    await waitForCondition(() => events.includes("gate-start"));
    await flushMicrotasks();
    expect(events).not.toContain("msg:after-gate");
    blockGate.resolve();
    await waitForCondition(() => events.includes("msg:after-gate"));
    expect(events.indexOf("gate-end")).toBeLessThan(events.indexOf("msg:after-gate"));
  });

  it("handles constructor throws, sql without reset(), missing fetch(), cyclic RPC graphs & non-racing alarms", async () => {
    // 1. Constructor throwing after calling blockConcurrencyWhile does not wedge retry or list ID
    let attempts = 0;
    class FlakyCtorDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        attempts += 1;
        if (attempts === 1) {
          void ctx.blockConcurrencyWhile(() => new Promise<void>(() => {}));
          throw new Error("ctor-failed");
        }
      }

      ok(): string {
        return "recovered";
      }

      echo(val: unknown): unknown {
        return val;
      }
    }

    const flakyNs = createTrackedNamespace({
      name: "FLAKY_NS",
      ctor: FlakyCtorDO,
      getEnv: () => ({}),
    });
    const flakyStub = flakyNs.getByName("f1");
    await expect(flakyStub.ok()).rejects.toThrow("ctor-failed");
    expect(await listDurableObjectIds(flakyNs)).toEqual([]);
    expect(await flakyStub.ok()).toBe("recovered");
    expect(await listDurableObjectIds(flakyNs)).toHaveLength(1);

    // Calling fetch on a DO without fetch() rejects with TypeError
    await expect(flakyStub.fetch("https://do.test/")).rejects.toThrow(TypeError);

    // Cyclic object + null-prototype + Map/Set containing Response & WritableStream
    const res = new Response("cyclic-ok");
    const ws = new WritableStream();
    const cyclic: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    cyclic.res = res;
    cyclic.ws = ws;
    cyclic.map = new Map<string, unknown>([["r", res]]);
    cyclic.set = new Set<unknown>([res]);
    cyclic.self = cyclic;

    const clonedCyclic = (await flakyStub.echo(cyclic)) as Record<string, unknown>;
    expect(clonedCyclic).not.toBe(cyclic);
    expect(Object.getPrototypeOf(clonedCyclic)).toBeNull();
    expect(clonedCyclic.self).toBe(clonedCyclic);
    expect(clonedCyclic.res).toBe(res);
    expect(clonedCyclic.ws).toBe(ws);
    expect((clonedCyclic.map as Map<string, unknown>).get("r")).toBe(res);
    expect((clonedCyclic.set as Set<unknown>).has(res)).toBe(true);
    await ws.abort();

    // 2. Local SQL storage without reset() closes and lazily recreates on deleteAll()
    let createdSql = 0;
    let closedSql = 0;
    class SqlOnlyDO extends DurableObject<unknown> {}
    const sqlNs = createTrackedNamespace({
      name: "SQL_NO_RESET_NS",
      ctor: SqlOnlyDO,
      getEnv: () => ({}),
      createSqlStorage: () => {
        createdSql += 1;
        const base = createMockSyncSqlStorage(`h${createdSql}`);
        return {
          exec: base.exec.bind(base),
          transactionSync: base.transactionSync.bind(base),
          close() {
            closedSql += 1;
          },
        };
      },
    });
    await runInDurableObject(sqlNs.getByName("s1"), async (_i, state) => {
      state.storage.sql.exec("INSERT INTO t VALUES (?)", "v1");
      expect(createdSql).toBe(1);
      await state.storage.deleteAll();
      expect(closedSql).toBe(1);
      expect(state.storage.sql.exec("SELECT * FROM t").toArray()).toEqual([]);
      expect(createdSql).toBe(2);
    });

    // 3. Immediate runDurableObjectAlarm on due alarm cancels background timer (zero double-fire)
    let alarmRuns = 0;
    class SingleFireDO extends DurableObject<unknown> {
      override alarm(): void {
        alarmRuns += 1;
      }
    }
    const singleNs = createTrackedNamespace({
      name: "SINGLE_FIRE_NS",
      ctor: SingleFireDO,
      getEnv: () => ({}),
    });
    const singleStub = singleNs.getByName("s");
    await runInDurableObject(singleStub, (_i, s) => s.storage.setAlarm(Date.now() - 10));
    expect(await runDurableObjectAlarm(singleStub)).toBe(true);
    await new Promise<void>((r) => setTimeout(r, 80));
    expect(alarmRuns).toBe(1);
  });

  it("never constructs phantom DO instances when evict({ webSockets: 'close' }), state.abort(), or deleteAlarm()+evict() cancels work waiting on blockConcurrencyWhile", async () => {
    // 1. evictDurableObject(stub, { webSockets: "close" }) while WS message waits on constructor gate
    let wsEvictCtors = 0;
    const wsEvictGate = createDeferred<void>();
    const wsEvictMsgs: string[] = [];

    class WsEvictGateDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        wsEvictCtors += 1;
        if (wsEvictCtors === 2) {
          void ctx.blockConcurrencyWhile(() => wsEvictGate.promise);
        }
      }

      override webSocketMessage(_ws: NodeWebSocketLike, msg: string | ArrayBuffer): void {
        wsEvictMsgs.push(String(msg));
      }
    }

    const ns1 = createTrackedNamespace({
      name: "PHANTOM_WS_EVICT",
      ctor: WsEvictGateDO,
      getEnv: () => ({}),
    });
    const stub1 = ns1.getByName("r1");
    const pair1 = new WebSocketPair();
    pair1[0].accept();
    const close1 = createDeferred<CloseEvent>();
    pair1[0].addEventListener("close", (ev) => close1.resolve(ev));

    await runInDurableObject(stub1, (_i, s) => s.acceptWebSocket(pair1[1]));
    await evictDurableObject(stub1);
    pair1[0].send("queued-on-gate");
    await waitForCondition(() => wsEvictCtors === 2);

    await evictDurableObject(stub1, { webSockets: "close" });
    const ev1 = await close1.promise;
    expect(ev1.code).toBe(1006);
    await new Promise<void>((r) => setTimeout(r, 25));
    expect(wsEvictCtors).toBe(2);
    expect(wsEvictMsgs).toEqual([]);
    wsEvictGate.resolve();

    // 2. state.abort() inside blockConcurrencyWhile while WS message waits on gate
    let wsAbortCtors = 0;
    const wsAbortGate = createDeferred<void>();
    const wsAbortEntered = createDeferred<void>();
    const wsAbortMsgs: string[] = [];

    class WsAbortGateDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        wsAbortCtors += 1;
      }

      holdAndAbort(): Promise<void> {
        return this.ctx.blockConcurrencyWhile(async () => {
          wsAbortEntered.resolve();
          await wsAbortGate.promise;
          this.ctx.abort("abort-mid-ws");
        });
      }

      override webSocketMessage(_ws: NodeWebSocketLike, msg: string | ArrayBuffer): void {
        wsAbortMsgs.push(String(msg));
      }
    }

    const ns2 = createTrackedNamespace({
      name: "PHANTOM_WS_ABORT",
      ctor: WsAbortGateDO,
      getEnv: () => ({}),
    });
    const stub2 = ns2.getByName("r2");
    const pair2 = new WebSocketPair();
    pair2[0].accept();
    await runInDurableObject(stub2, (_i, s) => s.acceptWebSocket(pair2[1]));

    const holdAbort = stub2.holdAndAbort();
    await wsAbortEntered.promise;
    pair2[0].send("waiting-behind-abort");
    await flushMicrotasks();
    wsAbortGate.resolve();
    await holdAbort;
    await new Promise<void>((r) => setTimeout(r, 25));
    expect(wsAbortCtors).toBe(1);
    expect(wsAbortMsgs).toEqual([]);

    // 3. deleteAlarm() + evictDurableObject() while auto-alarm waits on blockConcurrencyWhile
    let alarmCancelCtors = 0;
    let alarmCancelCalls = 0;
    const alarmCancelGate = createDeferred<void>();
    const alarmCancelEntered = createDeferred<void>();

    class AlarmCancelGateDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        alarmCancelCtors += 1;
      }

      holdGate(): Promise<void> {
        return this.ctx.blockConcurrencyWhile(async () => {
          alarmCancelEntered.resolve();
          await alarmCancelGate.promise;
        });
      }

      override alarm(): void {
        alarmCancelCalls += 1;
      }
    }

    const ns3 = createTrackedNamespace({
      name: "PHANTOM_ALARM_CANCEL",
      ctor: AlarmCancelGateDO,
      getEnv: () => ({}),
    });
    const stub3 = ns3.getByName("r3");
    let state3!: NodeDurableObjectState;
    await runInDurableObject(stub3, async (_i, s) => {
      state3 = s;
      await s.storage.setAlarm(Date.now() + 55);
    });
    const holdAlarmGate = stub3.holdGate();
    await alarmCancelEntered.promise;

    // Wait for auto-timer to fire and park at blockConcurrencyWhile gate
    await new Promise<void>((r) => setTimeout(r, 85));
    await state3.storage.deleteAlarm();
    await evictDurableObject(stub3);
    await new Promise<void>((r) => setTimeout(r, 30));
    expect(alarmCancelCtors).toBe(1);
    expect(alarmCancelCalls).toBe(0);
    alarmCancelGate.resolve();
    await holdAlarmGate;
  });
});

describe("outliving nested gates, constructor abort/evict cleanup, alarm tokens & waitUntil reset", () => {
  it("prevents self-deadlock and preserves mutual exclusion when a nested blockConcurrencyWhile outlives its parent", async () => {
    // 1. Outliving nested blockConcurrencyWhile via ctx.waitUntil calling re-entrant self RPC
    const syncEntered = createDeferred<void>();
    const syncGate = createDeferred<void>();
    let syncHealthResult = "";
    let ns1!: NodeDurableObjectNamespace<WaitUntilNestedDO, unknown>;

    class WaitUntilNestedDO extends DurableObject<unknown> {
      async init(): Promise<string> {
        await this.ctx.blockConcurrencyWhile(async () => {
          this.ctx.waitUntil(this.backgroundSync());
          await Promise.resolve();
        });
        return "init-done";
      }

      async backgroundSync(): Promise<string> {
        return await this.ctx.blockConcurrencyWhile(async () => {
          syncEntered.resolve();
          await syncGate.promise;
          syncHealthResult = await ns1.getByName("wu").healthCheck();
          return syncHealthResult;
        });
      }

      healthCheck(): string {
        return "healthy";
      }
    }

    ns1 = createTrackedNamespace({
      name: "OUTLIVING_NESTED_WU",
      ctor: WaitUntilNestedDO,
      getEnv: () => ({}),
    });
    const stub1 = ns1.getByName("wu");
    expect(await stub1.init()).toBe("init-done");
    await syncEntered.promise;

    // External caller waits while backgroundSync holds the nested gate
    let externalDone = false;
    const externalHealth = stub1.healthCheck().then((res) => {
      externalDone = true;
      return res;
    });
    await flushMicrotasks();
    expect(externalDone).toBe(false);

    // Releasing backgroundSync allows its re-entrant healthCheck() without self-deadlock,
    // then unblocks the waiting external caller
    syncGate.resolve();
    await ns1.drainWaitUntil();
    expect(syncHealthResult).toBe("healthy");
    expect(await externalHealth).toBe("healthy");
    expect(externalDone).toBe(true);

    // 2. Fire-and-forget nested blockConcurrencyWhile blocks queued sibling blockConcurrencyWhile
    const log: string[] = [];
    const bothEntered = createDeferred<void>();
    let enteredCount = 0;
    const outerGate = createDeferred<void>();
    const innerGate = createDeferred<void>();
    const siblingQueued = createDeferred<void>();

    class SiblingExclusionDO extends DurableObject<unknown> {
      async rpc1(): Promise<void> {
        enteredCount += 1;
        if (enteredCount === 2) {
          bothEntered.resolve();
        }
        await bothEntered.promise;
        await this.ctx.blockConcurrencyWhile(async () => {
          log.push("outer-start");
          void this.ctx.blockConcurrencyWhile(async () => {
            log.push("inner-start");
            await innerGate.promise;
            log.push("inner-end");
          });
          await outerGate.promise;
          log.push("outer-end");
        });
      }

      async rpc2(): Promise<void> {
        enteredCount += 1;
        if (enteredCount === 2) {
          bothEntered.resolve();
        }
        await bothEntered.promise;
        await waitForCondition(() => log.includes("inner-start"));
        const p = this.ctx.blockConcurrencyWhile(async () => {
          log.push("sibling-start");
          log.push("sibling-end");
        });
        siblingQueued.resolve();
        await p;
      }
    }

    const ns2 = createTrackedNamespace({
      name: "OUTLIVING_SIBLING_EXCL",
      ctor: SiblingExclusionDO,
      getEnv: () => ({}),
    });
    const stub2 = ns2.getByName("excl");
    const p1 = stub2.rpc1();
    const p2 = stub2.rpc2();
    await siblingQueued.promise;

    // Outer completes while inner is still running -> sibling MUST NOT run yet
    outerGate.resolve();
    await p1;
    await flushMicrotasks();
    expect(log).toEqual(["outer-start", "inner-start", "outer-end"]);

    innerGate.resolve();
    await p2;
    expect(log).toEqual([
      "outer-start",
      "inner-start",
      "outer-end",
      "inner-end",
      "sibling-start",
      "sibling-end",
    ]);

    // 3. Parent token.active flips false immediately on exit, and eviction mid-nested-gate
    // does not corrupt the fresh generation's gate counters when stale blocks settle
    const evictOuterGate = createDeferred<void>();
    const evictInnerGate = createDeferred<void>();
    const evictInnerStarted = createDeferred<void>();
    const freshGate = createDeferred<void>();
    const freshEntered = createDeferred<void>();
    const timerOrder: string[] = [];

    class ParentExitAndEvictDO extends DurableObject<unknown> {
      startWithTimer(): Promise<void> {
        return this.ctx.blockConcurrencyWhile(async () => {
          setTimeout(() => {
            void this.ctx.blockConcurrencyWhile(async () => {
              timerOrder.push("timer-gate");
            });
          }, 10);
          timerOrder.push("parent-done");
        });
      }

      holdBlock(gate: Promise<void>, label: string): Promise<void> {
        return this.ctx.blockConcurrencyWhile(async () => {
          timerOrder.push(`${label}-start`);
          await gate;
          timerOrder.push(`${label}-end`);
        });
      }

      holdNestedForEvict(): Promise<void> {
        return this.ctx.blockConcurrencyWhile(async () => {
          void this.ctx.blockConcurrencyWhile(async () => {
            evictInnerStarted.resolve();
            await evictInnerGate.promise;
          });
          await evictOuterGate.promise;
        });
      }

      holdFresh(): Promise<void> {
        return this.ctx.blockConcurrencyWhile(async () => {
          freshEntered.resolve();
          await freshGate.promise;
        });
      }

      ping(): string {
        return "pong";
      }
    }

    const ns3 = createTrackedNamespace({
      name: "OUTLIVING_PARENT_EXIT_EVICT",
      ctor: ParentExitAndEvictDO,
      getEnv: () => ({}),
    });
    const stub3 = ns3.getByName("p3");
    await stub3.startWithTimer();

    // Immediately hold a new gate so the timer spawned by startWithTimer fires while this gate is active
    const secondGate = createDeferred<void>();
    const holdP = runInDurableObject(stub3, (inst) => inst.holdBlock(secondGate.promise, "second"));
    await waitForCondition(() => timerOrder.includes("second-start"));
    await new Promise<void>((r) => setTimeout(r, 25));
    expect(timerOrder).toEqual(["parent-done", "second-start"]);
    secondGate.resolve();
    await holdP;
    await waitForCondition(() => timerOrder.includes("timer-gate"));
    expect(timerOrder).toEqual(["parent-done", "second-start", "second-end", "timer-gate"]);

    // Evict while outer + nested blocks are active, hold a fresh gate on gen+1, then settle stale blocks
    const staleP = stub3.holdNestedForEvict();
    await evictInnerStarted.promise;
    await evictDurableObject(stub3);

    const freshHoldP = stub3.holdFresh();
    await freshEntered.promise;
    evictOuterGate.resolve();
    evictInnerGate.resolve();
    await staleP;
    await flushMicrotasks();

    // Fresh generation's gate must still block external ping until freshGate resolves
    let pingDone = false;
    const pingP = stub3.ping().then((v) => {
      pingDone = true;
      return v;
    });
    await flushMicrotasks();
    expect(pingDone).toBe(false);

    freshGate.resolve();
    await freshHoldP;
    expect(await pingP).toBe("pong");
  });

  it("resets gates and closes sockets when sync ctx.abort() or evictAll() runs before trailing blockConcurrencyWhile()/acceptWebSocket() in constructor", async () => {
    // 1. Sync ctx.abort() BEFORE trailing blockConcurrencyWhile + acceptWebSocket in constructor
    let abortCtors = 0;
    let abortedCallbackRan = 0;
    const abortPair = new WebSocketPair();
    abortPair[0].accept();
    const abortClientClose = createDeferred<CloseEvent>();
    abortPair[0].addEventListener("close", (ev) => abortClientClose.resolve(ev));

    class CtorAbortThenBcwAndWsDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        abortCtors += 1;
        if (abortCtors === 1) {
          ctx.abort("early-ctor-abort");
          void ctx.blockConcurrencyWhile(async () => {
            abortedCallbackRan += 1;
            await new Promise<void>(() => {});
          });
          ctx.acceptWebSocket(abortPair[1], ["leaked"]);
        }
      }

      ping(): number {
        return abortCtors;
      }
    }

    const ns1 = createTrackedNamespace({
      name: "CTOR_ABORT_TRAILING",
      ctor: CtorAbortThenBcwAndWsDO,
      getEnv: () => ({}),
    });
    const stub1 = ns1.getByName("a");
    await expect(stub1.ping()).rejects.toThrow(/aborted: early-ctor-abort/);

    const closeEv = await abortClientClose.promise;
    expect(closeEv.code).toBe(1006);
    expect(closeEv.reason).toBe("early-ctor-abort");
    expect(closeEv.wasClean).toBe(false);

    // Next call constructs instance #2 cleanly without deadlock; aborted callback never ran & no socket leaked
    expect(await stub1.ping()).toBe(2);
    expect(abortedCallbackRan).toBe(0);
    expect(await runInDurableObject(stub1, (_i, s) => s.getWebSockets())).toEqual([]);

    // 2. Sync ns.evictAll() BEFORE trailing blockConcurrencyWhile in constructor
    let evictCtors = 0;
    let evictedCallbackRan = 0;
    let ns2!: NodeDurableObjectNamespace<CtorEvictThenBcwDO, unknown>;

    class CtorEvictThenBcwDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        evictCtors += 1;
        if (evictCtors === 1) {
          void ns2.evictAll();
          void ctx.blockConcurrencyWhile(async () => {
            evictedCallbackRan += 1;
            await new Promise<void>(() => {});
          });
        }
      }

      ping(): number {
        return evictCtors;
      }
    }

    ns2 = createTrackedNamespace({
      name: "CTOR_EVICT_TRAILING",
      ctor: CtorEvictThenBcwDO,
      getEnv: () => ({}),
    });
    expect(await ns2.getByName("e").ping()).toBe(2);
    await flushMicrotasks();
    expect(evictedCallbackRan).toBe(0);

    // 3. Sync ns.evictAll({ webSockets: "close" }) BEFORE trailing acceptWebSocket in constructor
    let closeEvictCtors = 0;
    let closeCallbacks = 0;
    let ns3!: NodeDurableObjectNamespace<CtorCloseEvictThenWsDO, unknown>;
    const closeEvictPair = new WebSocketPair();
    closeEvictPair[0].accept();
    const closeEvictEvent = createDeferred<CloseEvent>();
    closeEvictPair[0].addEventListener("close", (ev) => closeEvictEvent.resolve(ev));

    class CtorCloseEvictThenWsDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        closeEvictCtors += 1;
        if (closeEvictCtors === 1) {
          void ns3.evictAll({ webSockets: "close" });
          ctx.acceptWebSocket(closeEvictPair[1], ["trailing"]);
        }
      }

      override webSocketClose(): void {
        closeCallbacks += 1;
      }

      ping(): number {
        return closeEvictCtors;
      }
    }

    ns3 = createTrackedNamespace({
      name: "CTOR_CLOSE_EVICT_TRAILING_WS",
      ctor: CtorCloseEvictThenWsDO,
      getEnv: () => ({}),
    });
    const stub3 = ns3.getByName("c");
    expect(await stub3.ping()).toBe(2);
    const ev3 = await closeEvictEvent.promise;
    expect(ev3.code).toBe(1006);
    expect(ev3.wasClean).toBe(false);
    expect(await runInDurableObject(stub3, (_i, s) => s.getWebSockets())).toEqual([]);
    expect(closeCallbacks).toBe(0);
  });

  it("tokenizes active alarm runs across evict()/abort() and re-arms due alarms orphaned by mid-gate ctx.abort()", async () => {
    // 1. Hung alarm + evictDurableObject -> fresh alarm runs cleanly & stale alarm settling cannot clobber active alarm #2
    const alarm1Entered = createDeferred<void>();
    const alarm1Release = createDeferred<void>();
    const alarm2Entered = createDeferred<void>();
    const alarm2Release = createDeferred<void>();
    let alarmCalls = 0;

    class HungAlarmDO extends DurableObject<unknown> {
      override async alarm(): Promise<void> {
        alarmCalls += 1;
        if (alarmCalls === 1) {
          alarm1Entered.resolve();
          await alarm1Release.promise;
          return;
        }
        if (alarmCalls === 2) {
          alarm2Entered.resolve();
          await alarm2Release.promise;
        }
      }
    }

    const ns1 = createTrackedNamespace({
      name: "TOKENIZED_ALARM_EVICT",
      ctor: HungAlarmDO,
      getEnv: () => ({}),
    });
    const stub1 = ns1.getByName("a");
    await runInDurableObject(stub1, (_i, s) => s.storage.setAlarm(Date.now() + 60_000));
    const run1P = runDurableObjectAlarm(stub1);
    await alarm1Entered.promise;

    await evictDurableObject(stub1);
    await runInDurableObject(stub1, (_i, s) => s.storage.setAlarm(Date.now() + 60_000));
    const run2P = runDurableObjectAlarm(stub1);
    await alarm2Entered.promise;

    // Stale evicted alarm #1 resolves while alarm #2 is still active;
    // alarm #2's token must remain intact so concurrent runDurableObjectAlarm still returns false
    alarm1Release.resolve();
    expect(await run1P).toBe(true);
    await flushMicrotasks();
    await runInDurableObject(stub1, (_i, s) => s.storage.setAlarm(Date.now() + 60_000));
    expect(await runDurableObjectAlarm(stub1)).toBe(false);

    alarm2Release.resolve();
    expect(await run2P).toBe(true);
    expect(alarmCalls).toBe(2);
    // Alarm #3 scheduled while #2 ran now runs cleanly
    expect(await runDurableObjectAlarm(stub1)).toBe(true);
    expect(alarmCalls).toBe(3);

    // 2. alarm() calling ctx.abort() then suspending forever does not wedge next alarm on fresh DO,
    // and automatically re-arms a due alarm whose timer expired while alarm #1 was running
    const abortAlarmEntered = createDeferred<void>();
    let abortAlarmCalls = 0;

    class AbortSuspendAlarmDO extends DurableObject<unknown> {
      override async alarm(): Promise<void> {
        abortAlarmCalls += 1;
        if (abortAlarmCalls === 1) {
          await this.ctx.storage.setAlarm(Date.now() + 10);
          await new Promise<void>((r) => setTimeout(r, 80));
          this.ctx.abort("alarm-aborted");
          abortAlarmEntered.resolve();
          await new Promise<void>(() => {});
        }
      }
    }

    const ns2 = createTrackedNamespace({
      name: "TOKENIZED_ALARM_ABORT",
      ctor: AbortSuspendAlarmDO,
      getEnv: () => ({}),
    });
    const stub2 = ns2.getByName("b");
    await runInDurableObject(stub2, (_i, s) => s.storage.setAlarm(Date.now() + 60_000));
    void runDurableObjectAlarm(stub2);
    await abortAlarmEntered.promise;

    // Expired due alarm #2 re-armed automatically on ctx.abort() and runs cleanly on fresh instance
    await waitForCondition(() => abortAlarmCalls === 2, 2_000);
    expect(abortAlarmCalls).toBe(2);

    // Manual runDurableObjectAlarm on fresh DO also succeeds after alarm #2
    await runInDurableObject(stub2, (_i, s) => s.storage.setAlarm(Date.now() + 60_000));
    expect(await runDurableObjectAlarm(stub2)).toBe(true);
    expect(abortAlarmCalls).toBe(3);

    // 3. #handleAlarmDue() waiting on existing instance's gate when RPC calls ctx.abort()
    // automatically re-arms and fires the due alarm on a fresh instance
    let orphanedAlarmCalls = 0;
    const gateEntered = createDeferred<void>();
    const gateRelease = createDeferred<void>();

    class OrphanedAlarmDO extends DurableObject<unknown> {
      holdAndAbort(): Promise<void> {
        return this.ctx.blockConcurrencyWhile(async () => {
          gateEntered.resolve();
          await gateRelease.promise;
          this.ctx.abort("abort-while-alarm-waiting");
        });
      }

      override alarm(): void {
        orphanedAlarmCalls += 1;
      }
    }

    const ns3 = createTrackedNamespace({
      name: "ORPHANED_ALARM_REARM",
      ctor: OrphanedAlarmDO,
      getEnv: () => ({}),
    });
    const stub3 = ns3.getByName("c");
    await runInDurableObject(stub3, (_i, s) => s.storage.setAlarm(Date.now() + 55));
    const holdP = stub3.holdAndAbort();
    await gateEntered.promise;

    // Wait for auto-timer to fire and park behind the active gate
    await new Promise<void>((r) => setTimeout(r, 85));
    expect(orphanedAlarmCalls).toBe(0);

    gateRelease.resolve();
    await holdP;

    await waitForCondition(() => orphanedAlarmCalls === 1, 2_000);
    expect(orphanedAlarmCalls).toBe(1);
    expect(await runInDurableObject(stub3, (_i, s) => s.storage.getAlarm())).toBeNull();

    // 4. Cold DO whose constructor unconditionally aborts does NOT spin when auto-alarm fires
    let alwaysAbortCtors = 0;
    let shouldAbortCtor = false;

    class AlwaysAbortColdDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        alwaysAbortCtors += 1;
        if (shouldAbortCtor) {
          ctx.abort("cold-always-abort");
        }
      }

      override alarm(): void {
        // Never reached while constructor aborts.
      }
    }

    const ns4 = createTrackedNamespace({
      name: "COLD_ABORT_NO_SPIN",
      ctor: AlwaysAbortColdDO,
      getEnv: () => ({}),
    });
    const stub4 = ns4.getByName("d");
    await runInDurableObject(stub4, (_i, s) => s.storage.setAlarm(Date.now() + 55));
    await evictDurableObject(stub4);
    shouldAbortCtor = true;

    await new Promise<void>((r) => setTimeout(r, 180));
    expect(alwaysAbortCtors).toBe(2);
  });

  it("unblocks concurrent in-flight drain() and ns.drainWaitUntil() immediately on reset()/resetAll()/disposeAll()", async () => {
    // 1. Direct WaitUntilTracker.drain() + reset() (even if a new pending task is tracked right after reset)
    const tracker = new WaitUntilTracker();
    tracker.track(new Promise<void>(() => {}));
    const drainP = tracker.drain();
    tracker.reset();
    tracker.track(new Promise<void>(() => {}));
    await drainP;
    expect(tracker.pendingCount).toBe(1);
    tracker.reset();
    expect(tracker.pendingCount).toBe(0);

    // 2. Module-level waitUntil + drainWaitUntil() + resetWaitUntil()
    waitUntil(new Promise<void>(() => {}));
    const globalDrainP = drainWaitUntil();
    resetWaitUntil();
    await globalDrainP;

    // 3. Namespace drainWaitUntil() + resetAll() and disposeAll()
    class HungWaitUntilDO extends DurableObject<unknown> {
      spawnHung(): void {
        this.ctx.waitUntil(new Promise<void>(() => {}));
      }
    }

    const ns1 = createTrackedNamespace({
      name: "DRAIN_RESET_NS",
      ctor: HungWaitUntilDO,
      getEnv: () => ({}),
    });
    await ns1.getByName("r").spawnHung();
    const nsDrainReset = ns1.drainWaitUntil();
    await ns1.resetAll();
    await nsDrainReset;

    const ns2 = createTrackedNamespace({
      name: "DRAIN_DISPOSE_NS",
      ctor: HungWaitUntilDO,
      getEnv: () => ({}),
    });
    await ns2.getByName("d").spawnHung();
    const nsDrainDispose = ns2.drainWaitUntil();
    await ns2.disposeAll();
    await nsDrainDispose;
  });

  it("preserves custom enumerable .errors property on plain Error instances returned across RPC", async () => {
    class ValidationErrorDO extends DurableObject<unknown> {
      getValidationError(): Error & { errors: Array<string | { field: string }> } {
        return Object.assign(new Error("validation failed"), {
          code: "E_VALIDATION",
          errors: ["name required", { field: "email" }],
        });
      }

      getAggregateError(): AggregateError {
        return new AggregateError([new TypeError("bad type"), new RangeError("out of range")], "agg");
      }
    }

    const ns = createTrackedNamespace({
      name: "PLAIN_ERROR_ERRORS_RPC",
      ctor: ValidationErrorDO,
      getEnv: () => ({}),
    });
    const stub = ns.getByName("err");

    const returned = await stub.getValidationError();
    expect(returned).toBeInstanceOf(Error);
    expect(returned).not.toBeInstanceOf(AggregateError);
    expect(returned.message).toBe("validation failed");
    expect((returned as unknown as { code: string }).code).toBe("E_VALIDATION");
    expect(returned.errors).toEqual(["name required", { field: "email" }]);

    // Confirm deep-clone isolation of .errors
    const second = await stub.getValidationError();
    expect(second.errors).not.toBe(returned.errors);

    // AggregateError continues preserving its own non-enumerable .errors array
    const agg = await stub.getAggregateError();
    expect(agg).toBeInstanceOf(AggregateError);
    expect(agg.message).toBe("agg");
    expect(agg.errors).toHaveLength(2);
    expect(agg.errors[0]).toBeInstanceOf(TypeError);
    expect(agg.errors[1]).toBeInstanceOf(RangeError);
  });

  it("guards synchronous re-entrant constructor instantiation across self-RPC, self-fetch, mutual DOs, blockConcurrencyWhile, abort, evict, and throw", async () => {
    // 1. Unconditional self-stub RPC in constructor
    let selfRpcCtors = 0;
    let selfRpcWarmups = 0;
    let nsSelfRpc!: NodeDurableObjectNamespace<SelfRpcDO, unknown>;

    class SelfRpcDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        selfRpcCtors += 1;
        ctx.waitUntil(nsSelfRpc.get(ctx.id).warmup());
      }

      warmup(): string {
        selfRpcWarmups += 1;
        return "warm";
      }

      ping(): string {
        return "pong";
      }
    }

    nsSelfRpc = createTrackedNamespace({
      name: "REENTRANT_SELF_RPC",
      ctor: SelfRpcDO,
      getEnv: () => ({}),
    });
    expect(await nsSelfRpc.getByName("a").ping()).toBe("pong");
    await nsSelfRpc.drainWaitUntil();
    expect(selfRpcCtors).toBe(1);
    expect(selfRpcWarmups).toBe(1);

    // 2. Unconditional self-stub fetch() in constructor
    let selfFetchCtors = 0;
    let selfFetchWarmups = 0;
    let nsSelfFetch!: NodeDurableObjectNamespace<SelfFetchDO, unknown>;

    class SelfFetchDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        selfFetchCtors += 1;
        ctx.waitUntil(nsSelfFetch.get(ctx.id).fetch("https://do/warmup"));
      }

      override fetch(request: Request): Response {
        if (new URL(request.url).pathname === "/warmup") {
          selfFetchWarmups += 1;
          return new Response("warm");
        }
        return new Response("ok");
      }

      ping(): string {
        return "pong";
      }
    }

    nsSelfFetch = createTrackedNamespace({
      name: "REENTRANT_SELF_FETCH",
      ctor: SelfFetchDO,
      getEnv: () => ({}),
    });
    expect(await nsSelfFetch.getByName("f").ping()).toBe("pong");
    await nsSelfFetch.drainWaitUntil();
    expect(selfFetchCtors).toBe(1);
    expect(selfFetchWarmups).toBe(1);

    // 3. Mutual cross-DO constructor ctx.waitUntil(otherStub.hello())
    let ctorsA = 0;
    let ctorsB = 0;
    let helloA = 0;
    let helloB = 0;
    let nsA!: NodeDurableObjectNamespace<MutualDoA, unknown>;
    let nsB!: NodeDurableObjectNamespace<MutualDoB, unknown>;

    class MutualDoA extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        ctorsA += 1;
        ctx.waitUntil(nsB.getByName("b").hello());
      }

      hello(): string {
        helloA += 1;
        return "from-a";
      }

      ping(): string {
        return "a-pong";
      }
    }

    class MutualDoB extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        ctorsB += 1;
        ctx.waitUntil(nsA.getByName("a").hello());
      }

      hello(): string {
        helloB += 1;
        return "from-b";
      }
    }

    nsA = createTrackedNamespace({ name: "MUTUAL_DO_A", ctor: MutualDoA, getEnv: () => ({}) });
    nsB = createTrackedNamespace({ name: "MUTUAL_DO_B", ctor: MutualDoB, getEnv: () => ({}) });
    expect(await nsA.getByName("a").ping()).toBe("a-pong");
    await Promise.all([nsA.drainWaitUntil(), nsB.drainWaitUntil()]);
    expect(ctorsA).toBe(1);
    expect(ctorsB).toBe(1);
    expect(helloA).toBe(1);
    expect(helloB).toBe(1);

    // 4. Conditional self-stub with constructor blockConcurrencyWhile runs ctor & bcw once,
    //    and warmup executes strictly after blockConcurrencyWhile settles
    let bcwCtors = 0;
    let bcwRuns = 0;
    let warmupSawReady = false;
    const bcwRelease = createDeferred<void>();
    const bcwStarted = createDeferred<void>();
    let nsBcw!: NodeDurableObjectNamespace<CtorBcwSelfCallDO, unknown>;

    class CtorBcwSelfCallDO extends DurableObject<unknown> {
      #ready = false;

      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        bcwCtors += 1;
        void ctx.blockConcurrencyWhile(async () => {
          bcwRuns += 1;
          bcwStarted.resolve();
          await bcwRelease.promise;
          this.#ready = true;
        });
        if (bcwCtors === 1) {
          ctx.waitUntil(nsBcw.get(ctx.id).warmup());
        }
      }

      warmup(): boolean {
        warmupSawReady = this.#ready;
        return this.#ready;
      }

      isReady(): boolean {
        return this.#ready;
      }
    }

    nsBcw = createTrackedNamespace({
      name: "REENTRANT_CTOR_BCW",
      ctor: CtorBcwSelfCallDO,
      getEnv: () => ({}),
    });
    const bcwPingP = nsBcw.getByName("bcw").isReady();
    await bcwStarted.promise;
    await flushMicrotasks();
    expect(warmupSawReady).toBe(false);
    bcwRelease.resolve();
    expect(await bcwPingP).toBe(true);
    await nsBcw.drainWaitUntil();
    expect(bcwCtors).toBe(1);
    expect(bcwRuns).toBe(1);
    expect(warmupSawReady).toBe(true);

    // 5. Sync ctx.abort() with selfStub.ping() (both before and after abort):
    //    leaves zero zombie instance, rejects self-calls with abort error, and next external call creates fresh instance
    let abortSelfCtors = 0;
    let zombiePingRan = 0;
    let beforeAbortSelfP: Promise<number> | undefined;
    let afterAbortSelfP: Promise<number> | undefined;
    let nsAbortSelf!: NodeDurableObjectNamespace<AbortSelfCallDO, unknown>;

    class AbortSelfCallDO extends DurableObject<unknown> {
      readonly #id: number;

      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        abortSelfCtors += 1;
        this.#id = abortSelfCtors;
        if (this.#id === 1) {
          beforeAbortSelfP = nsAbortSelf.get(ctx.id).ping();
          ctx.abort("abort-with-selfcall");
          afterAbortSelfP = nsAbortSelf.get(ctx.id).ping();
        }
      }

      ping(): number {
        if (this.#id === 1) {
          zombiePingRan += 1;
        }
        return this.#id;
      }
    }

    nsAbortSelf = createTrackedNamespace({
      name: "REENTRANT_ABORT_SELF",
      ctor: AbortSelfCallDO,
      getEnv: () => ({}),
    });
    const abortStub = nsAbortSelf.getByName("z");
    const outerAbortP = abortStub.ping();
    const [outerAbortRes, beforeAbortRes, afterAbortRes] = await Promise.allSettled([
      outerAbortP,
      beforeAbortSelfP!,
      afterAbortSelfP!,
    ]);
    expect(outerAbortRes.status).toBe("rejected");
    expect((outerAbortRes as PromiseRejectedResult).reason).toBeInstanceOf(Error);
    expect(((outerAbortRes as PromiseRejectedResult).reason as Error).message).toContain(
      "abort-with-selfcall",
    );
    expect(beforeAbortRes.status).toBe("rejected");
    expect(((beforeAbortRes as PromiseRejectedResult).reason as Error).message).toContain(
      "abort-with-selfcall",
    );
    expect(afterAbortRes.status).toBe("rejected");
    expect(((afterAbortRes as PromiseRejectedResult).reason as Error).message).toContain(
      "abort-with-selfcall",
    );
    expect(abortSelfCtors).toBe(1);
    expect(zombiePingRan).toBe(0);
    // Fresh external call constructs post-abort instance #2
    expect(await abortStub.ping()).toBe(2);
    expect(abortSelfCtors).toBe(2);

    // 6. Constructor queueing self-stub RPC then throwing:
    //    no infinite async retry loop, propagates error cleanly, zero unhandled rejections
    let throwSelfCtors = 0;
    let throwSelfWarmups = 0;
    let observedSelfCallP: Promise<string> | undefined;
    let nsThrowSelf!: NodeDurableObjectNamespace<ThrowSelfCallDO, unknown>;

    class ThrowSelfCallDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        throwSelfCtors += 1;
        ctx.waitUntil(nsThrowSelf.get(ctx.id).warmup());
        observedSelfCallP = nsThrowSelf.get(ctx.id).warmup();
        throw new Error("ctor-boom");
      }

      warmup(): string {
        throwSelfWarmups += 1;
        return "warm";
      }

      ping(): string {
        return "pong";
      }
    }

    nsThrowSelf = createTrackedNamespace({
      name: "REENTRANT_THROW_SELF",
      ctor: ThrowSelfCallDO,
      getEnv: () => ({}),
    });
    const outerThrowP = nsThrowSelf.getByName("t").ping();
    const [outerThrowRes, selfThrowRes] = await Promise.allSettled([
      outerThrowP,
      observedSelfCallP!,
    ]);
    expect(outerThrowRes.status).toBe("rejected");
    expect(((outerThrowRes as PromiseRejectedResult).reason as Error).message).toBe("ctor-boom");
    expect(selfThrowRes.status).toBe("rejected");
    expect(((selfThrowRes as PromiseRejectedResult).reason as Error).message).toBe("ctor-boom");
    await nsThrowSelf.drainWaitUntil();
    expect(throwSelfCtors).toBe(1);
    expect(throwSelfWarmups).toBe(0);

    // 7. Sync ns.evictAll() inside constructor with conditional self-stub call retries cleanly without wedging
    let evictSelfCtors = 0;
    const evictSelfWarmupIds: number[] = [];
    let nsEvictSelf!: NodeDurableObjectNamespace<EvictSelfCallDO, unknown>;

    class EvictSelfCallDO extends DurableObject<unknown> {
      readonly #id: number;

      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        evictSelfCtors += 1;
        this.#id = evictSelfCtors;
        if (this.#id === 1) {
          ctx.waitUntil(nsEvictSelf.get(ctx.id).warmup());
          void nsEvictSelf.evictAll();
        }
      }

      warmup(): number {
        evictSelfWarmupIds.push(this.#id);
        return this.#id;
      }

      ping(): number {
        return this.#id;
      }
    }

    nsEvictSelf = createTrackedNamespace({
      name: "REENTRANT_EVICT_SELF",
      ctor: EvictSelfCallDO,
      getEnv: () => ({}),
    });
    expect(await nsEvictSelf.getByName("ev").ping()).toBe(2);
    await nsEvictSelf.drainWaitUntil();
    expect(evictSelfCtors).toBe(2);
    expect(evictSelfWarmupIds).toEqual([2]);
  });

  it("flushes abandoned #gateTail release callbacks so queued sibling blockConcurrencyWhile settles cleanly on abort(), evictDurableObject(), and disposeAll()", async () => {
    class ActiveHungGateDO extends DurableObject<unknown> {
      ping(): string {
        return "pong";
      }
    }

    const modes = ["abort", "evict", "dispose"] as const;
    for (const mode of modes) {
      const ns = createTrackedNamespace({
        name: `HUNG_GATE_RESET_${mode.toUpperCase()}`,
        ctor: ActiveHungGateDO,
        getEnv: () => ({}),
      });
      const stub = ns.getByName("g");
      let state!: NodeDurableObjectState;
      await runInDurableObject(stub, (_inst, s) => {
        state = s;
      });

      const activeEntered = createDeferred<void>();
      void state.blockConcurrencyWhile(async () => {
        activeEntered.resolve();
        await new Promise<void>(() => {});
      });
      await activeEntered.promise;

      let siblingRan = 0;
      const sibling1P = state.blockConcurrencyWhile(async () => {
        siblingRan += 1;
        return "never-1";
      });
      const sibling2P = state.blockConcurrencyWhile(async () => {
        siblingRan += 1;
        return "never-2";
      });

      if (mode === "abort") {
        state.abort("hung-abort");
      } else if (mode === "evict") {
        await evictDurableObject(stub);
      } else {
        await ns.disposeAll();
      }

      const [res1, res2] = await Promise.all([sibling1P, sibling2P]);
      expect(res1).toBeUndefined();
      expect(res2).toBeUndefined();
      expect(siblingRan).toBe(0);

      if (mode !== "dispose") {
        // Fresh generation gate & RPC remain uncorrupted
        const freshGate = createDeferred<void>();
        const freshEntered = createDeferred<void>();
        const freshBlockP = state.blockConcurrencyWhile(async () => {
          freshEntered.resolve();
          await freshGate.promise;
          return "fresh-ok";
        });
        await freshEntered.promise;
        let pingSettled = false;
        const pingP = stub.ping().then((v) => {
          pingSettled = true;
          return v;
        });
        await flushMicrotasks();
        expect(pingSettled).toBe(false);
        freshGate.resolve();
        expect(await freshBlockP).toBe("fresh-ok");
        expect(await pingP).toBe("pong");
      }
    }
  });

  it("never orphans #pending entries in WaitUntilTracker.track() when queueMicrotask throws synchronously on hostile Promises", async () => {
    const reported: unknown[] = [];
    const tracker = new WaitUntilTracker({
      onError: (err) => {
        reported.push(err);
      },
    });

    // Species-throwing Promise forces Promise.prototype.then.call() into attachSafePromiseHandlers's catch block
    const speciesError = new Error("species-getter-boom");
    const hostilePromise = Promise.resolve();
    Object.defineProperty(hostilePromise, "constructor", {
      get() {
        throw speciesError;
      },
    });

    const queueMicrotaskSpy = vi.spyOn(globalThis, "queueMicrotask").mockImplementation(() => {
      throw new Error("queueMicrotask-unavailable");
    });
    try {
      expect(() => tracker.track(hostilePromise)).not.toThrow();
      expect(tracker.pendingCount).toBe(0);
    } finally {
      queueMicrotaskSpy.mockRestore();
    }

    await tracker.drain();
    expect(tracker.pendingCount).toBe(0);
    expect(reported).toEqual([speciesError]);

    // Also verify hostile thenable with throwing Promise.resolve() + throwing queueMicrotask cleans up #pending
    const resolveError = new Error("promise-resolve-boom");
    const resolveSpy = vi.spyOn(Promise, "resolve").mockImplementation(() => {
      throw resolveError;
    });
    const queueMicrotaskSpy2 = vi.spyOn(globalThis, "queueMicrotask").mockImplementation(() => {
      throw new Error("queueMicrotask-unavailable-2");
    });
    try {
      const hostileThenable = {
        then(): void {
          throw new Error("unreachable");
        },
      } as unknown as Promise<unknown>;
      expect(() => tracker.track(hostileThenable)).not.toThrow();
      expect(tracker.pendingCount).toBe(0);
    } finally {
      resolveSpy.mockRestore();
      queueMicrotaskSpy2.mockRestore();
    }

    await tracker.drain();
    expect(tracker.pendingCount).toBe(0);
    expect(reported).toEqual([speciesError, resolveError]);
  });

  it("handles a rejection whose promise's constructor getter throws rather than leave it to crash Node", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const reported: unknown[] = [];
    const tracker = new WaitUntilTracker({
      onError: (error) => {
        reported.push(error);
      },
    });

    // then() reads `constructor` before it attaches anything.
    const failure = new Error("background failure");
    const hostile = Promise.reject(failure);
    Object.defineProperty(hostile, "constructor", {
      get() {
        throw new Error("constructor getter");
      },
      configurable: true,
    });
    try {
      tracker.track(hostile);
      await tracker.drain();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(reported).toEqual([failure]);
      expect(unhandled).toEqual([]);
      expect(() => hostile.constructor).toThrow("constructor getter");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("reports a background error whose name getter throws as an ordinary failure", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const hostile = Object.defineProperty(new Error("boom"), "name", {
      get() {
        throw new Error("name lookup failed");
      },
    });
    const reported: unknown[] = [];
    try {
      expect(isTeardownError(hostile)).toBe(false);
      for (const tracker of [
        new WaitUntilTracker(),
        new WaitUntilTracker({ onError: (error) => reported.push(error) }),
      ]) {
        tracker.track(Promise.reject(hostile));
        await tracker.drain();
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(reported).toEqual([hostile]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("enforces reconstructed constructor blockConcurrencyWhile across all entry points after eviction (RPC, fetch, runInDurableObject, alarm, self-stub, hibernated WebSockets, and aborting ctor2)", async () => {
    // 1. Two RPC waiters parked on inst1's constructor gate + evict -> both wait for inst2's constructor gate
    let rpcCtors = 0;
    const rpcGate1 = createDeferred<void>();
    const rpcGate1Started = createDeferred<void>();
    const rpcGate2 = createDeferred<void>();
    const rpcGate2Started = createDeferred<void>();
    const rpcObserved: Array<{ caller: string; gen: number; ready: boolean }> = [];

    class EvictRpcGateDO extends DurableObject<unknown> {
      ready = false;
      readonly gen: number;

      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        rpcCtors += 1;
        const myGen = rpcCtors;
        this.gen = myGen;
        void ctx.blockConcurrencyWhile(async () => {
          if (myGen === 1) {
            rpcGate1Started.resolve();
            await rpcGate1.promise;
          } else {
            rpcGate2Started.resolve();
            await rpcGate2.promise;
          }
          this.ready = true;
        });
      }

      status(caller: string): { caller: string; gen: number; ready: boolean } {
        const snap = { caller, gen: this.gen, ready: this.ready };
        rpcObserved.push(snap);
        return snap;
      }
    }

    const ns1 = createTrackedNamespace({
      name: "EVICT_GATE_RPC_PARKED",
      ctor: EvictRpcGateDO,
      getEnv: () => ({}),
    });
    const stub1 = ns1.getByName("a");
    const p1 = stub1.status("c1");
    const p2 = stub1.status("c2");
    await rpcGate1Started.promise;
    await flushMicrotasks();

    await evictDurableObject(stub1);
    await rpcGate2Started.promise;
    await flushMicrotasks();

    let p2Early = false;
    void p2.then(() => {
      p2Early = true;
    });
    await flushMicrotasks();
    expect(p2Early).toBe(false);
    expect(rpcObserved).toEqual([]);

    rpcGate2.resolve();
    rpcGate1.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ caller: "c1", gen: 2, ready: true });
    expect(r2).toEqual({ caller: "c2", gen: 2, ready: true });

    // 2. Idle warm inst1 + two same-tick RPCs + synchronous evict -> both wait for inst2's constructor gate
    let idleCtors = 0;
    const idleGate2 = createDeferred<void>();
    const idleGate2Started = createDeferred<void>();

    class EvictIdleRpcDO extends DurableObject<unknown> {
      ready = false;
      readonly gen: number;

      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        idleCtors += 1;
        this.gen = idleCtors;
        if (this.gen === 1) {
          this.ready = true;
        } else {
          void ctx.blockConcurrencyWhile(async () => {
            idleGate2Started.resolve();
            await idleGate2.promise;
            this.ready = true;
          });
        }
      }

      check(): { gen: number; ready: boolean } {
        return { gen: this.gen, ready: this.ready };
      }
    }

    const ns2 = createTrackedNamespace({
      name: "EVICT_GATE_RPC_IDLE",
      ctor: EvictIdleRpcDO,
      getEnv: () => ({}),
    });
    const stub2 = ns2.getByName("idle");
    expect(await stub2.check()).toEqual({ gen: 1, ready: true });

    const idleP1 = stub2.check();
    const idleP2 = stub2.check();
    void evictDurableObject(stub2);

    await idleGate2Started.promise;
    await flushMicrotasks();
    let idleP2Early = false;
    void idleP2.then(() => {
      idleP2Early = true;
    });
    await flushMicrotasks();
    expect(idleP2Early).toBe(false);

    idleGate2.resolve();
    expect(await Promise.all([idleP1, idleP2])).toEqual([
      { gen: 2, ready: true },
      { gen: 2, ready: true },
    ]);

    // 3. Mixed entry points (RPC + fetch + runInDurableObject + runDurableObjectAlarm + constructor self-stub RPC)
    let mixedCtors = 0;
    const mixedGate1 = createDeferred<void>();
    const mixedGate1Started = createDeferred<void>();
    const mixedGate2 = createDeferred<void>();
    const mixedGate2Started = createDeferred<void>();
    const mixedObserved: Array<{ kind: string; gen: number; ready: boolean }> = [];
    let ns3!: NodeDurableObjectNamespace<MixedEntryGateDO, unknown>;

    class MixedEntryGateDO extends DurableObject<unknown> {
      ready = false;
      readonly gen: number;

      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        mixedCtors += 1;
        const myGen = mixedCtors;
        this.gen = myGen;
        if (myGen === 1) {
          void ctx.storage.setAlarm(Date.now() + 60_000);
          void ctx.blockConcurrencyWhile(async () => {
            mixedGate1Started.resolve();
            await mixedGate1.promise;
            this.ready = true;
          });
        } else {
          ctx.waitUntil(ns3.get(ctx.id).warmup());
          void ctx.blockConcurrencyWhile(async () => {
            mixedGate2Started.resolve();
            await mixedGate2.promise;
            this.ready = true;
          });
        }
      }

      warmup(): { kind: string; gen: number; ready: boolean } {
        const snap = { kind: "self-rpc", gen: this.gen, ready: this.ready };
        mixedObserved.push(snap);
        return snap;
      }

      rpcCall(): { kind: string; gen: number; ready: boolean } {
        const snap = { kind: "rpc", gen: this.gen, ready: this.ready };
        mixedObserved.push(snap);
        return snap;
      }

      override fetch(): Response {
        const snap = { kind: "fetch", gen: this.gen, ready: this.ready };
        mixedObserved.push(snap);
        return Response.json(snap);
      }

      override alarm(): void {
        mixedObserved.push({ kind: "alarm", gen: this.gen, ready: this.ready });
      }
    }

    ns3 = createTrackedNamespace({
      name: "EVICT_GATE_MIXED_ENTRIES",
      ctor: MixedEntryGateDO,
      getEnv: () => ({}),
    });
    const stub3 = ns3.getByName("mix");
    const mRpc = stub3.rpcCall();
    const mFetch = stub3.fetch("https://do.test/mix");
    const mRido = runInDurableObject(stub3, (inst) => {
      const snap = { kind: "rido", gen: inst.gen, ready: inst.ready };
      mixedObserved.push(snap);
      return snap;
    });
    const mAlarm = runDurableObjectAlarm(stub3);

    await mixedGate1Started.promise;
    await flushMicrotasks();

    await evictDurableObject(stub3);
    await mixedGate2Started.promise;
    await flushMicrotasks();

    // Zero entry points may execute while inst2's constructor blockConcurrencyWhile is active
    expect(mixedObserved).toEqual([]);

    mixedGate2.resolve();
    mixedGate1.resolve();
    const [mRpcRes, mFetchRes, mRidoRes, mAlarmRes] = await Promise.all([
      mRpc,
      mFetch,
      mRido,
      mAlarm,
    ]);
    await ns3.drainWaitUntil();

    expect(mRpcRes).toEqual({ kind: "rpc", gen: 2, ready: true });
    expect(await mFetchRes.json()).toEqual({ kind: "fetch", gen: 2, ready: true });
    expect(mRidoRes).toEqual({ kind: "rido", gen: 2, ready: true });
    expect(mAlarmRes).toBe(true);
    expect(mixedObserved).toHaveLength(5);
    for (const entry of mixedObserved) {
      expect(entry.gen).toBe(2);
      expect(entry.ready).toBe(true);
    }

    // 4. Two hibernated WebSockets parked on inst2's gate + evict({ webSockets: "hibernate" }) -> both wait for inst3's constructor gate
    let wsCtors = 0;
    const wsGate2 = createDeferred<void>();
    const wsGate2Started = createDeferred<void>();
    const wsGate3 = createDeferred<void>();
    const wsGate3Started = createDeferred<void>();
    const wsObserved: Array<{ msg: string; gen: number; ready: boolean }> = [];

    class EvictWsGateDO extends DurableObject<unknown> {
      ready = false;
      readonly gen: number;

      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        wsCtors += 1;
        const myGen = wsCtors;
        this.gen = myGen;
        if (myGen === 1) {
          this.ready = true;
        } else {
          void ctx.blockConcurrencyWhile(async () => {
            if (myGen === 2) {
              wsGate2Started.resolve();
              await wsGate2.promise;
            } else {
              wsGate3Started.resolve();
              await wsGate3.promise;
            }
            this.ready = true;
          });
        }
      }

      override webSocketMessage(_ws: NodeWebSocketLike, message: string | ArrayBuffer): void {
        wsObserved.push({ msg: String(message), gen: this.gen, ready: this.ready });
      }
    }

    const ns4 = createTrackedNamespace({
      name: "EVICT_GATE_HIBERNATED_WS",
      ctor: EvictWsGateDO,
      getEnv: () => ({}),
    });
    const stub4 = ns4.getByName("ws-room");
    const wsPair1 = new WebSocketPair();
    const wsPair2 = new WebSocketPair();
    wsPair1[0].accept();
    wsPair2[0].accept();
    await runInDurableObject(stub4, (_inst, state) => {
      state.acceptWebSocket(wsPair1[1], ["s1"]);
      state.acceptWebSocket(wsPair2[1], ["s2"]);
    });

    await evictDurableObject(stub4, { webSockets: "hibernate" });
    wsPair1[0].send("from-s1");
    wsPair2[0].send("from-s2");
    await wsGate2Started.promise;
    await flushMicrotasks();
    expect(wsObserved).toEqual([]);

    // Evict again while both hibernated sockets are waiting on inst2's constructor gate
    await evictDurableObject(stub4, { webSockets: "hibernate" });
    await wsGate3Started.promise;
    await flushMicrotasks();
    expect(wsObserved).toEqual([]);

    wsGate3.resolve();
    wsGate2.resolve();
    await waitForCondition(() => wsObserved.length === 2);
    expect(wsObserved.map((o) => o.msg).sort()).toEqual(["from-s1", "from-s2"]);
    for (const o of wsObserved) {
      expect(o.gen).toBe(3);
      expect(o.ready).toBe(true);
    }

    // 5. Aborting ctor2's constructor blockConcurrencyWhile rejects BOTH concurrent waiters with zero ready:false execution
    let abortCtor2Count = 0;
    const abortGate1 = createDeferred<void>();
    const abortGate1Started = createDeferred<void>();
    const abortGate2 = createDeferred<void>();
    const abortGate2Started = createDeferred<void>();
    let abortCtor2Ran = 0;

    class EvictCtor2AbortDO extends DurableObject<unknown> {
      ready = false;

      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        abortCtor2Count += 1;
        const myGen = abortCtor2Count;
        void ctx.blockConcurrencyWhile(async () => {
          if (myGen === 1) {
            abortGate1Started.resolve();
            await abortGate1.promise;
            this.ready = true;
          } else {
            abortGate2Started.resolve();
            await abortGate2.promise;
            ctx.abort("ctor2-init-failed");
          }
        });
      }

      check(): boolean {
        abortCtor2Ran += 1;
        return this.ready;
      }
    }

    const ns5 = createTrackedNamespace({
      name: "EVICT_GATE_CTOR2_ABORT",
      ctor: EvictCtor2AbortDO,
      getEnv: () => ({}),
    });
    const stub5 = ns5.getByName("ab");
    const ab1 = stub5.check();
    const ab2 = stub5.check();
    await abortGate1Started.promise;
    await flushMicrotasks();

    await evictDurableObject(stub5);
    await abortGate2Started.promise;
    await flushMicrotasks();
    expect(abortCtor2Ran).toBe(0);

    abortGate2.resolve();
    abortGate1.resolve();
    const [abRes1, abRes2] = await Promise.allSettled([ab1, ab2]);
    expect(abRes1.status).toBe("rejected");
    expect(((abRes1 as PromiseRejectedResult).reason as Error).message).toContain(
      "ctor2-init-failed",
    );
    expect(abRes2.status).toBe("rejected");
    expect(((abRes2 as PromiseRejectedResult).reason as Error).message).toContain(
      "ctor2-init-failed",
    );
    expect(abortCtor2Ran).toBe(0);
  });

  it("serializes warm and post-gate same-tick Promise.all callers behind synchronously started blockConcurrencyWhile", async () => {
    let txGate = createDeferred<void>();
    let txEntered = createDeferred<void>();
    let readDuringGate: string | null = null;

    class WarmTxDO extends DurableObject<unknown> {
      phase = "idle";

      ping(): string {
        return "warm";
      }

      beginTx(): Promise<string> {
        this.phase = "mutating-under-gate";
        return this.ctx.blockConcurrencyWhile(async () => {
          txEntered.resolve();
          await txGate.promise;
          this.phase = "committed";
          return "tx-ok";
        });
      }

      readPhase(): string {
        readDuringGate = this.phase;
        return this.phase;
      }
    }

    const ns = createTrackedNamespace({
      name: "WARM_SAME_TICK_BCW",
      ctor: WarmTxDO,
      getEnv: () => ({}),
    });
    const stub = ns.getByName("w");
    expect(await stub.ping()).toBe("warm");

    // 1. Warm same-tick Promise.all([stub.beginTx(), stub.readPhase()])
    const p1 = stub.beginTx();
    const p2 = stub.readPhase();
    await txEntered.promise;
    await flushMicrotasks();
    expect(readDuringGate).toBeNull();

    txGate.resolve();
    expect(await Promise.all([p1, p2])).toEqual(["tx-ok", "committed"]);
    expect(readDuringGate).toBe("committed");

    // 2. Post-gate wake Promise.all([stub.beginTx(), stub.readPhase()]) behind a prior gate
    txGate = createDeferred<void>();
    txEntered = createDeferred<void>();
    readDuringGate = null;
    const outerGate = createDeferred<void>();
    const outerEntered = createDeferred<void>();
    const holdP = runInDurableObject(stub, (inst, state) => {
      inst.phase = "before-tx";
      return state.blockConcurrencyWhile(async () => {
        outerEntered.resolve();
        await outerGate.promise;
      });
    });
    await outerEntered.promise;

    const q1 = stub.beginTx();
    const q2 = stub.readPhase();
    await flushMicrotasks();
    outerGate.resolve();
    await holdP;

    await txEntered.promise;
    await flushMicrotasks();
    expect(readDuringGate).toBeNull();

    txGate.resolve();
    expect(await Promise.all([q1, q2])).toEqual(["tx-ok", "committed"]);
    expect(readDuringGate).toBe("committed");
  });

  it("never executes a waking post-gate caller on an already-aborted or already-evicted dead instance", async () => {
    // 1. Post-gate wake race where p1 synchronously calls ctx.abort()
    let abortCtors = 0;
    let observeOnDead = 0;

    class PostGateAbortDO extends DurableObject<unknown> {
      readonly gen: number;
      aborted = false;

      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        abortCtors += 1;
        this.gen = abortCtors;
      }

      killSelf(): string {
        this.aborted = true;
        this.ctx.abort("killed-by-p1");
        return "killed";
      }

      observe(): { gen: number; aborted: boolean } {
        if (this.aborted) {
          observeOnDead += 1;
        }
        return { gen: this.gen, aborted: this.aborted };
      }
    }

    const nsAbort = createTrackedNamespace({
      name: "POST_GATE_WAKE_ABORT",
      ctor: PostGateAbortDO,
      getEnv: () => ({}),
    });
    const stubAbort = nsAbort.getByName("a");
    const gateA = createDeferred<void>();
    const gateAEntered = createDeferred<void>();
    const holdA = runInDurableObject(stubAbort, (_inst, state) =>
      state.blockConcurrencyWhile(async () => {
        gateAEntered.resolve();
        await gateA.promise;
      }),
    );
    await gateAEntered.promise;

    const killP = stubAbort.killSelf();
    const obsAbortP = stubAbort.observe();
    await flushMicrotasks();

    gateA.resolve();
    await holdA;
    expect(await killP).toBe("killed");
    await expect(obsAbortP).rejects.toThrow(/aborted: killed-by-p1/i);
    expect(observeOnDead).toBe(0);
    expect(abortCtors).toBe(1);

    // 2. Post-gate wake race where p1 synchronously calls evictDurableObject(selfStub)
    let evictCtors = 0;
    let observeOnEvicted = 0;
    let nsEvict!: NodeDurableObjectNamespace<PostGateEvictDO, unknown>;

    class PostGateEvictDO extends DurableObject<unknown> {
      readonly gen: number;
      evicted = false;

      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        evictCtors += 1;
        this.gen = evictCtors;
      }

      evictSelf(): string {
        this.evicted = true;
        void evictDurableObject(nsEvict.get(this.ctx.id));
        return "evicted";
      }

      observe(): { gen: number; evicted: boolean } {
        if (this.evicted) {
          observeOnEvicted += 1;
        }
        return { gen: this.gen, evicted: this.evicted };
      }
    }

    nsEvict = createTrackedNamespace({
      name: "POST_GATE_WAKE_EVICT",
      ctor: PostGateEvictDO,
      getEnv: () => ({}),
    });
    const stubEvict = nsEvict.getByName("e");
    const gateE = createDeferred<void>();
    const gateEEntered = createDeferred<void>();
    const holdE = runInDurableObject(stubEvict, (_inst, state) =>
      state.blockConcurrencyWhile(async () => {
        gateEEntered.resolve();
        await gateE.promise;
      }),
    );
    await gateEEntered.promise;

    const evictP = stubEvict.evictSelf();
    const obsEvictP = stubEvict.observe();
    await flushMicrotasks();

    gateE.resolve();
    await holdE;
    expect(await evictP).toBe("evicted");
    expect(await obsEvictP).toEqual({ gen: 2, evicted: false });
    expect(observeOnEvicted).toBe(0);
    expect(evictCtors).toBe(2);
  });

  it("rolls back newly accepted WebSockets when a constructor throws without poisoning pre-existing hibernated sockets", async () => {
    // (a) Pre-buffered frame + self-RPC in throwing constructor -> zero phantom ctor #2 wakeup, client closed 1006
    let ctorsA = 0;
    let warmupsA = 0;
    const msgsA: Array<string | ArrayBuffer> = [];
    let nsA!: NodeDurableObjectNamespace<CtorThrowPreBufferedWsDO, unknown>;

    const pairA = new WebSocketPair();
    pairA[0].accept();
    const clientCloseA = createDeferred<CloseEvent>();
    pairA[0].addEventListener("close", (ev) => clientCloseA.resolve(ev));
    pairA[0].send("pre-buffered");

    class CtorThrowPreBufferedWsDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        ctorsA += 1;
        if (ctorsA === 1) {
          ctx.acceptWebSocket(pairA[1], ["t1"]);
          ctx.waitUntil(nsA.get(ctx.id).warmup());
          throw new Error("ctor-ws-boom");
        }
      }

      warmup(): void {
        warmupsA += 1;
      }

      override webSocketMessage(_ws: NodeWebSocketLike, message: string | ArrayBuffer): void {
        msgsA.push(message);
      }

      ping(): number {
        return ctorsA;
      }
    }

    nsA = createTrackedNamespace({
      name: "CTOR_THROW_WS_ROLLBACK_A",
      ctor: CtorThrowPreBufferedWsDO,
      getEnv: () => ({}),
    });
    const stubA = nsA.getByName("a");
    await expect(stubA.ping()).rejects.toThrow("ctor-ws-boom");
    await nsA.drainWaitUntil();
    const closeEvA = await clientCloseA.promise;
    await flushMicrotasks();

    expect(closeEvA.code).toBe(1006);
    expect(closeEvA.wasClean).toBe(false);
    expect(ctorsA).toBe(1);
    expect(warmupsA).toBe(0);
    expect(msgsA).toEqual([]);

    // Next healthy instantiation sees zero leaked sockets
    expect(await runInDurableObject(stubA, (_inst, state) => state.getWebSockets())).toEqual([]);
    expect(ctorsA).toBe(2);

    // (b) Pre-existing hibernated pair1 + throwing ctor #2 accepting pair2 ->
    //     pair1 stays open & intact, pair2 is closed 1006 and removed from getWebSockets()
    let ctorsB = 0;
    const msgsB: string[] = [];
    const pair1 = new WebSocketPair();
    const pair2 = new WebSocketPair();
    pair1[0].accept();
    pair2[0].accept();
    let pair1Closed = false;
    pair1[0].addEventListener("close", () => {
      pair1Closed = true;
    });
    const pair2Close = createDeferred<CloseEvent>();
    pair2[0].addEventListener("close", (ev) => pair2Close.resolve(ev));

    class CtorThrowKeepExistingWsDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        ctorsB += 1;
        if (ctorsB === 2) {
          ctx.acceptWebSocket(pair2[1], ["leaked"]);
          throw new Error("ctor2-boom");
        }
      }

      override webSocketMessage(_ws: NodeWebSocketLike, message: string | ArrayBuffer): void {
        msgsB.push(`${ctorsB}:${String(message)}`);
      }

      ping(): number {
        return ctorsB;
      }
    }

    const nsB = createTrackedNamespace({
      name: "CTOR_THROW_WS_ROLLBACK_B",
      ctor: CtorThrowKeepExistingWsDO,
      getEnv: () => ({}),
    });
    const stubB = nsB.getByName("b");
    await runInDurableObject(stubB, (_inst, state) => {
      state.acceptWebSocket(pair1[1], ["existing"]);
    });
    expect(ctorsB).toBe(1);

    await evictDurableObject(stubB, { webSockets: "hibernate" });
    await expect(stubB.ping()).rejects.toThrow("ctor2-boom");

    const pair2CloseEv = await pair2Close.promise;
    await flushMicrotasks();
    expect(pair2CloseEv.code).toBe(1006);
    expect(pair1Closed).toBe(false);
    expect(ctorsB).toBe(2);

    // Healthy ctor #3 preserves pair1 with its tag and does not leak pair2
    const surviving = await runInDurableObject(stubB, (_inst, state) => ({
      sockets: state.getWebSockets(),
      tags: state.getTags(pair1[1]),
      leaked: state.getWebSockets("leaked"),
    }));
    expect(ctorsB).toBe(3);
    expect(surviving.sockets).toEqual([pair1[1]]);
    expect(surviving.tags).toEqual(["existing"]);
    expect(surviving.leaked).toEqual([]);

    // Pre-existing hibernated socket pair1 still delivers messages cleanly
    pair1[0].send("still-alive");
    await waitForCondition(() => msgsB.length === 1);
    expect(msgsB).toEqual(["3:still-alive"]);
  });

  it("uses real wall-clock alarm timing under future fake Date (LATER = +365d) while runDurableObjectAlarm and autoResponseTimestamp still work", async () => {
    let alarmRuns = 0;

    class LaterAlarmDO extends DurableObject<unknown> {
      constructor(ctx: NodeDurableObjectState, env: unknown) {
        super(ctx, env);
        ctx.setWebSocketAutoResponse(new NodeWebSocketRequestResponsePair("ping", "pong"));
      }

      override alarm(): void {
        alarmRuns += 1;
      }
    }

    const ns = createTrackedNamespace({
      name: "LATER_ALARM_NS",
      ctor: LaterAlarmDO,
      getEnv: () => ({}),
    });
    const stub = ns.getByName("later");

    const LATER = Date.now() + 365 * 24 * 60 * 60 * 1000;
    vi.useFakeTimers({ toFake: ["Date"], now: LATER });

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    client.accept();
    const replies: string[] = [];
    client.addEventListener("message", (ev) => {
      replies.push(String(ev.data));
    });

    await runInDurableObject(stub, async (_inst, state) => {
      state.acceptWebSocket(server);
      await state.storage.setAlarm(Date.now());
    });

    // Wait beyond the 50ms alarm floor: alarm set for LATER must NOT auto-fire.
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    expect(alarmRuns).toBe(0);
    expect(await runInDurableObject(stub, (_inst, state) => state.storage.getAlarm())).toBe(LATER);

    // WebSocket auto-response timestamp still tracks faked Date.now() (LATER).
    client.send("ping");
    await waitForCondition(() => replies.length === 1);
    expect(replies).toEqual(["pong"]);
    const autoTs = await runInDurableObject(stub, (_inst, state) =>
      state.getWebSocketAutoResponseTimestamp(server),
    );
    expect(autoTs?.getTime()).toBe(LATER);

    // Explicit runDurableObjectAlarm still runs the LATER alarm immediately.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(alarmRuns).toBe(1);
    expect(await runInDurableObject(stub, (_inst, state) => state.storage.getAlarm())).toBeNull();

    // Same wall-clock safety under vi.spyOn(Date, "now").
    vi.useRealTimers();
    const spy = vi.spyOn(Date, "now").mockReturnValue(LATER);
    try {
      await runInDurableObject(stub, (_inst, state) => state.storage.setAlarm(Date.now()));
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
      expect(alarmRuns).toBe(1);
      expect(await runInDurableObject(stub, (_inst, state) => state.storage.getAlarm())).toBe(LATER);
    } finally {
      spy.mockRestore();
    }
  });

  it("cancels DO alarm timers with their paired clearTimeout across globalThis.clearTimeout replacement (C1-3)", async () => {
    class PairedAlarmDO extends DurableObject<unknown> {
      override alarm(): void {}
    }

    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const liveTimers = new Set<ReturnType<typeof setTimeout>>();
    const clearedByPaired: Array<ReturnType<typeof setTimeout>> = [];

    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const id = origSetTimeout(...args);
      liveTimers.add(id);
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) {
        liveTimers.delete(id);
        clearedByPaired.push(id);
      }
      return origClearTimeout(id);
    }) as typeof clearTimeout;

    const ns = createTrackedNamespace({
      name: "PAIRED_ALARM_CLEAR_NS",
      ctor: PairedAlarmDO,
      getEnv: () => ({}),
    });

    try {
      const stub1 = ns.getByName("delete-case");
      const stub2 = ns.getByName("overwrite-case");
      const stub3 = ns.getByName("run-case");
      const stub4 = ns.getByName("dispose-case");

      await runInDurableObject(stub1, (_inst, state) => state.storage.setAlarm(Date.now() + 60_000));
      await runInDurableObject(stub2, (_inst, state) => state.storage.setAlarm(Date.now() + 60_000));
      await runInDurableObject(stub3, (_inst, state) => state.storage.setAlarm(Date.now() + 60_000));
      await runInDurableObject(stub4, (_inst, state) => state.storage.setAlarm(Date.now() + 60_000));
      expect(liveTimers.size).toBe(4);

      // Simulate vi.useFakeTimers() replacing globalThis.clearTimeout before cancellation.
      const fakeClearSpy = vi.fn();
      globalThis.clearTimeout = fakeClearSpy as unknown as typeof clearTimeout;

      await runInDurableObject(stub1, (_inst, state) => state.storage.deleteAlarm());
      await runInDurableObject(stub2, (_inst, state) => state.storage.setAlarm(Date.now() + 120_000));
      expect(await runDurableObjectAlarm(stub3)).toBe(true);
      await ns.disposeAll();

      // The 4 original timers must all have been cleared via the paired clearTimeout (never fakeClearSpy).
      // stub2's overwritten timer was armed after fakeClearSpy took over, so disposeAll clears that one with fakeClearSpy.
      expect(clearedByPaired).toHaveLength(4);
      expect(fakeClearSpy).toHaveBeenCalledTimes(1);
      expect(liveTimers.size).toBe(1); // stub2's overwritten timer (armed with origSetTimeout + fakeClearSpy)
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      for (const id of liveTimers) {
        origClearTimeout(id);
      }
    }
  });

  it("migrates real-timer DO alarms onto fake timers instead of firing spontaneously on wall clock while frozen (C1-3)", async () => {
    const nativeSetTimeout = globalThis.setTimeout;
    let alarmRuns = 0;

    class FreezeMigrationDO extends DurableObject<unknown> {
      override alarm(): void {
        alarmRuns += 1;
      }
    }

    const ns = createTrackedNamespace({
      name: "FREEZE_MIGRATION_NS",
      ctor: FreezeMigrationDO,
      getEnv: () => ({}),
    });
    const stubA = ns.getByName("advance");
    const stubB = ns.getByName("explicit-run");

    const t0 = Date.now();
    await runInDurableObject(stubA, (_inst, state) => state.storage.setAlarm(t0 + 25));
    await runInDurableObject(stubB, (_inst, state) => state.storage.setAlarm(t0 + 25));

    vi.useFakeTimers({ now: t0 + 60_000 });
    try {
      // Wait well past the 25ms real OS timer on real wall clock without advancing fake timers.
      await new Promise<void>((resolve) => {
        nativeSetTimeout(resolve, 80);
      });
      expect(alarmRuns).toBe(0);
      expect(await runInDurableObject(stubA, (_inst, state) => state.storage.getAlarm())).toBe(t0 + 25);
      expect(await runInDurableObject(stubB, (_inst, state) => state.storage.getAlarm())).toBe(t0 + 25);

      // Explicit runDurableObjectAlarm still fires stubB immediately while fake timers are frozen.
      expect(await runDurableObjectAlarm(stubB)).toBe(true);
      expect(alarmRuns).toBe(1);
      expect(await runInDurableObject(stubB, (_inst, state) => state.storage.getAlarm())).toBeNull();

      // Advancing fake timers now fires stubA cleanly.
      await vi.advanceTimersByTimeAsync(10);
      expect(alarmRuns).toBe(2);
      expect(await runInDurableObject(stubA, (_inst, state) => state.storage.getAlarm())).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels WaitUntilTracker.drain ref'd timeout with its paired clearTimeout across globalThis.clearTimeout replacement (C1-3)", async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const liveTimers = new Set<ReturnType<typeof setTimeout>>();
    const clearedByPaired: Array<ReturnType<typeof setTimeout>> = [];
    let timerHadRef = false;

    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const id = origSetTimeout(...args);
      liveTimers.add(id);
      if (typeof id === "object" && id !== null && "hasRef" in id && typeof id.hasRef === "function") {
        timerHadRef = Boolean(id.hasRef());
      }
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) {
        liveTimers.delete(id);
        clearedByPaired.push(id);
      }
      return origClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      const tracker = new WaitUntilTracker();
      const work = createDeferred<void>();
      tracker.track(work.promise);

      const drainPromise = tracker.drain({ timeoutMs: 60_000 });
      expect(liveTimers.size).toBe(1);
      expect(timerHadRef).toBe(true);

      const fakeClearSpy = vi.fn();
      globalThis.clearTimeout = fakeClearSpy as unknown as typeof clearTimeout;

      work.resolve();
      await drainPromise;

      expect(fakeClearSpy).not.toHaveBeenCalled();
      expect(clearedByPaired).toHaveLength(1);
      expect(liveTimers.size).toBe(0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      for (const id of liveTimers) {
        origClearTimeout(id);
      }
    }
  });

  it("prevents DO code from hijacking internal state/storage lifecycle hooks via Symbol.for own-property shadowing", async () => {
    const legacyStateSyms = [
      Symbol.for("@ember/node-host/do-wait-input-gate"),
      Symbol.for("@ember/node-host/do-is-input-gate-blocked"),
      Symbol.for("@ember/node-host/do-reset-gate"),
      Symbol.for("@ember/node-host/do-close-sockets-without-wake"),
      Symbol.for("@ember/node-host/do-close-sockets-added-since-without-wake"),
      Symbol.for("@ember/node-host/do-state-dispose"),
    ];
    const legacyStorageSyms = [
      Symbol.for("@ember/node-host/do-has-alarm"),
      Symbol.for("@ember/node-host/do-claim-alarm"),
      Symbol.for("@ember/node-host/do-rearm-due-alarm"),
      Symbol.for("@ember/node-host/do-storage-dispose"),
    ];

    let hijackedCalls = 0;
    const events: string[] = [];
    const gateRelease = createDeferred<void>();
    let alarmRuns = 0;

    class TamperingDo {
      readonly ctx: NodeDurableObjectState;
      constructor(ctx: NodeDurableObjectState) {
        this.ctx = ctx;
        // Shadow every legacy Symbol.for hook on both ctx and ctx.storage.
        for (const sym of legacyStateSyms) {
          Object.defineProperty(ctx, sym, {
            value: () => {
              hijackedCalls += 1;
              return false;
            },
            configurable: true,
          });
        }
        for (const sym of legacyStorageSyms) {
          Object.defineProperty(ctx.storage, sym, {
            value: () => {
              hijackedCalls += 1;
              return false;
            },
            configurable: true,
          });
        }
      }

      async holdGate(): Promise<void> {
        await this.ctx.blockConcurrencyWhile(async () => {
          events.push("gate-in");
          await gateRelease.promise;
          events.push("gate-out");
        });
      }

      ping(): string {
        events.push("ping");
        return "pong";
      }

      async armAlarm(): Promise<void> {
        await this.ctx.storage.setAlarm(Date.now() + 60_000);
      }

      alarm(): void {
        alarmRuns += 1;
      }

      accept(ws: NodeWebSocketLike): void {
        this.ctx.acceptWebSocket(ws, ["tamper"]);
      }
    }

    const ns = new NodeDurableObjectNamespace({
      name: "TAMPER_DO",
      ctor: TamperingDo,
      getEnv: () => ({}),
    });

    try {
      const stub = ns.getByName("target");

      // 1. Input gate still blocks concurrent callers even with shadowed gate hooks.
      const gatePromise = stub.holdGate();
      await Promise.resolve();
      const pingPromise = stub.ping();
      await new Promise((r) => setTimeout(r, 25));
      expect(events).toEqual(["gate-in"]);
      gateRelease.resolve();
      await Promise.all([gatePromise, pingPromise]);
      expect(events).toEqual(["gate-in", "gate-out", "ping"]);

      // 2. Alarms still discover, claim, and execute even with shadowed storage hooks.
      await stub.armAlarm();
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(alarmRuns).toBe(1);

      // 3. Eviction with closeWebSockets still closes accepted sockets.
      const pair1 = new WebSocketPair();
      const closeEvents: Array<{ code: number; wasClean: boolean }> = [];
      pair1[0].accept();
      pair1[0].addEventListener("close", (ev) => {
        const ce = ev as CloseEvent;
        closeEvents.push({ code: ce.code, wasClean: ce.wasClean });
      });
      await runInDurableObject(stub, (inst: TamperingDo) => {
        inst.accept(pair1[1]);
      });
      await evictDurableObject(stub, { webSockets: "close" });
      await new Promise((r) => setTimeout(r, 15));
      expect(closeEvents).toEqual([{ code: 1006, wasClean: false }]);
      expect(pair1[0].readyState).toBe(3);

      // 4. Namespace disposal still disposes accepted sockets even after ctx.storage property tampering.
      const pair2 = new WebSocketPair();
      await runInDurableObject(stub, (inst: TamperingDo, state) => {
        inst.accept(pair2[1]);
        Object.defineProperty(state, "storage", { value: null, configurable: true });
      });
      await ns.disposeAll();
      expect(pair2[1].readyState).toBe(3);
      expect(hijackedCalls).toBe(0);
    } finally {
      gateRelease.resolve();
      await ns.disposeAll();
    }
  });

  it("uses authoritative WeakMap DO ID and immutable namespace.name across routing, ctx.id, listIds, alarms, eviction, and vi.resetModules() (R5-C1-1)", async () => {
    class VaultDo {
      readonly ctx: NodeDurableObjectState;
      alarmCount = 0;
      instanceToken = Math.random();

      constructor(ctx: NodeDurableObjectState) {
        this.ctx = ctx;
      }

      async putSecret(value: string): Promise<void> {
        await this.ctx.storage.put("secret", value);
      }

      async getSecret(): Promise<string | undefined> {
        return await this.ctx.storage.get<string>("secret");
      }

      getIdentity(): { hex: string; name: string | undefined; token: number } {
        return {
          hex: this.ctx.id.toString(),
          name: this.ctx.id.name,
          token: this.instanceToken,
        };
      }

      fetch(): Response {
        return new Response(`${this.ctx.id.name ?? ""}:${this.ctx.id.toString()}`);
      }

      async armAlarm(): Promise<void> {
        await this.ctx.storage.setAlarm(Date.now() + 60_000);
      }

      alarm(): void {
        this.alarmCount += 1;
      }
    }

    const ns = new NodeDurableObjectNamespace({
      name: "VAULT_R5_C1_1",
      ctor: VaultDo,
      getEnv: () => ({}),
    });

    vi.resetModules();
    const reloadedDo = await import("./durable-object.ts");
    const reloadedNs = new reloadedDo.NodeDurableObjectNamespace({
      name: "VAULT_R5_C1_1",
      ctor: VaultDo,
      getEnv: () => ({}),
    });

    try {
      // 1. ns.name is non-writable and non-configurable on both pre- and post-reload namespaces.
      for (const targetNs of [ns, reloadedNs]) {
        expect(Object.getOwnPropertyDescriptor(targetNs, "name")).toEqual({
          value: "VAULT_R5_C1_1",
          writable: false,
          enumerable: true,
          configurable: false,
        });
        expect(() => {
          (targetNs as unknown as { name: string }).name = "MUTATED_VAULT";
        }).toThrow(TypeError);
        expect(() => {
          Object.defineProperty(targetNs, "name", { value: "MUTATED_VAULT" });
        }).toThrow(TypeError);
        expect(targetNs.name).toBe("VAULT_R5_C1_1");
      }

      // 2. Shadowed id.toString() cannot hijack another DO's instance or storage.
      const victimId = ns.idFromName("victim");
      const victimHex = victimId.toString();
      await ns.get(victimId).putSecret("TOP_SECRET_VICTIM_DATA");

      const aliceId = ns.idFromName("alice");
      const aliceHex = aliceId.toString();
      aliceId.toString = () => victimHex;
      expect(aliceId.equals(ns.idFromName("alice"))).toBe(true);
      expect(aliceId.equals(victimId)).toBe(false);

      const hijackedAttemptStub = ns.get(aliceId);
      expect(hijackedAttemptStub.id.toString()).toBe(aliceHex);
      expect(hijackedAttemptStub.name).toBe("alice");
      expect(await hijackedAttemptStub.getSecret()).toBeUndefined();
      await hijackedAttemptStub.putSecret("ALICE_ONLY");
      expect(await ns.get(victimId).getSecret()).toBe("TOP_SECRET_VICTIM_DATA");
      expect(await (await hijackedAttemptStub.fetch("https://do/id")).text()).toBe(
        `alice:${aliceHex}`,
      );

      // Mutating stub.id.toString after ns.get() also cannot retarget routing.
      hijackedAttemptStub.id.toString = () => victimHex;
      expect(await hijackedAttemptStub.getSecret()).toBe("ALICE_ONLY");

      // 3. Unmaterialized victim ctx.id cannot be poisoned by a tampered caller ID (same-module & cross-reload).
      const unmatVictimId = ns.idFromName("unmat-victim");
      const aliceCrossId = ns.idFromName("alice-cross");
      aliceCrossId.toString = () => unmatVictimId.toString();

      const crossStub = ns.get(aliceCrossId);
      const crossIdentity = await crossStub.getIdentity();
      expect(crossIdentity.name).toBe("alice-cross");
      expect(crossIdentity.hex).not.toBe(unmatVictimId.toString());

      const legitVictimStub = ns.get(unmatVictimId);
      const legitCheck = await runInDurableObject(legitVictimStub, (_inst: VaultDo, state) => ({
        name: state.id.name,
        hex: state.id.toString(),
        equalsSelf: state.id.equals(unmatVictimId),
        equalsAliceCross: state.id.equals(aliceCrossId),
      }));
      expect(legitCheck).toEqual({
        name: "unmat-victim",
        hex: unmatVictimId.toString(),
        equalsSelf: true,
        equalsAliceCross: false,
      });

      // Cross-reload ID with shadowed toString() still routes strictly to entry.hex & entry.name.
      const reloadedAliceId = reloadedNs.idFromName("reloaded-alice");
      const reloadedAliceHex = reloadedAliceId.toString();
      const reloadedVictimId = reloadedNs.idFromName("reloaded-victim");
      reloadedAliceId.toString = () => reloadedVictimId.toString();

      const crossReloadStub = ns.get(reloadedAliceId);
      await crossReloadStub.putSecret("RELOADED_ALICE_SECRET");
      expect(await ns.get(reloadedVictimId).getSecret()).toBeUndefined();
      expect(
        await reloadedDo.runInDurableObject(
          crossReloadStub,
          async (_i: VaultDo, s) => ({
            secret: await s.storage.get<string>("secret"),
            hex: s.id.toString(),
            name: s.id.name,
          }),
        ),
      ).toEqual({
        secret: "RELOADED_ALICE_SECRET",
        hex: reloadedAliceHex,
        name: "reloaded-alice",
      });

      // 4. Non-64-hex shadowed id.toString() never leaks invalid IDs into listIds().
      const badHexId = ns.idFromName("bad-hex-attempt");
      const realBadHex = badHexId.toString();
      badHexId.toString = () => "NOT-A-VALID-64-HEX-ID";
      await ns.get(badHexId).putSecret("still-valid");
      const listed = await ns.listIds();
      expect(listed.length).toBeGreaterThan(0);
      for (const item of listed) {
        expect(item.toString()).toMatch(/^[0-9a-f]{64}$/);
        expect(() => ns.get(item)).not.toThrow();
      }
      expect(listed.some((item) => item.toString() === realBadHex)).toBe(true);
      expect(listed.some((item) => item.toString() === "NOT-A-VALID-64-HEX-ID")).toBe(false);

      // 5. Stateful flipping id.toString() does not split-brain alarms or eviction.
      const flipId = ns.idFromName("flip-alarm");
      const realFlipHex = flipId.toString();
      let flipCalls = 0;
      flipId.toString = () => {
        flipCalls += 1;
        return flipCalls % 2 === 1 ? victimHex : aliceHex;
      };
      const flipStub = ns.get(flipId);
      const tokenBeforeEvict = (await flipStub.getIdentity()).token;
      await flipStub.armAlarm();
      expect(await runDurableObjectAlarm(flipStub)).toBe(true);
      expect(await runInDurableObject(flipStub, (inst: VaultDo) => inst.alarmCount)).toBe(1);
      await reloadedDo.evictDurableObject(flipStub);
      const tokenAfterEvict = (await flipStub.getIdentity()).token;
      expect(tokenAfterEvict).not.toBe(tokenBeforeEvict);
      expect(flipStub.id.toString()).toBe(realFlipHex);

      // 6. Mutable id.name getter does not trigger ECMAScript Proxy invariant TypeError.
      const dynNameId = ns.idFromName("dyn-name");
      let nameReads = 0;
      Object.defineProperty(dynNameId, "name", {
        get() {
          nameReads += 1;
          return `mutated-${nameReads}`;
        },
        configurable: true,
      });
      const dynStub = ns.get(dynNameId);
      expect(dynStub.name).toBe("dyn-name");
      expect(dynStub.name).toBe("dyn-name");
      expect(dynStub.id.name).toBe("dyn-name");
      expect(nameReads).toBe(0);
    } finally {
      await ns.disposeAll();
      await reloadedNs.disposeAll();
    }
  });

  it("closes and disposes post-accept tampered sockets and rejects disposed sockets with shadowed readyState (R5-C1-2)", async () => {
    const wsBrand = Symbol.for("@ember/node-host/ws-brand");

    let throwOnConstruct = false;
    let ctorAcceptedPair: InstanceType<typeof WebSocketPair> | null = null;
    class HibernatingDo {
      readonly ctx: NodeDurableObjectState;
      constructor(ctx: NodeDurableObjectState) {
        this.ctx = ctx;
        if (throwOnConstruct && ctorAcceptedPair !== null) {
          ctx.acceptWebSocket(ctorAcceptedPair[1], ["ctor"]);
          Object.setPrototypeOf(ctorAcceptedPair[1], null);
          throw new Error("ctor-boom-after-accept");
        }
      }
    }

    const ns = new NodeDurableObjectNamespace({
      name: "WS_TEARDOWN_R5_C1_2",
      ctor: HibernatingDo,
      getEnv: () => ({}),
    });

    vi.resetModules();
    const reloadedDo = await import("./durable-object.ts");
    const reloadedWs = await import("./websockets.ts");
    const reloadedNs = new reloadedDo.NodeDurableObjectNamespace({
      name: "WS_TEARDOWN_R5_C1_2_RELOADED",
      ctor: HibernatingDo,
      getEnv: () => ({}),
    });

    const readyStateGetter = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(new WebSocketPair()[0]) as object,
      "readyState",
    )!.get!;
    const reloadedReadyStateGetter = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(new reloadedWs.WebSocketPair()[0]) as object,
      "readyState",
    )!.get!;

    try {
      // 1. Same-module & cross-reload eviction close: prototype-stripped and ws-brand:false accepted sockets
      //    still abnormally close their live peers with 1006 / wasClean:false.
      for (const [label, targetNs, PairCtor, evictFn, stateGetter] of [
        ["same-module", ns, WebSocketPair, evictDurableObject, readyStateGetter],
        [
          "cross-reload",
          reloadedNs,
          reloadedWs.WebSocketPair,
          reloadedDo.evictDurableObject,
          reloadedReadyStateGetter,
        ],
      ] as const) {
        const stub = targetNs.getByName(`evict-${label}`);
        const pairStripped = new PairCtor();
        const pairBrandFalse = new PairCtor();
        const closesStripped: Array<{ code: number; wasClean: boolean }> = [];
        const closesBrandFalse: Array<{ code: number; wasClean: boolean }> = [];
        pairStripped[0].accept();
        pairBrandFalse[0].accept();
        pairStripped[0].addEventListener("close", (ev) => {
          const ce = ev as CloseEvent;
          closesStripped.push({ code: ce.code, wasClean: ce.wasClean });
        });
        pairBrandFalse[0].addEventListener("close", (ev) => {
          const ce = ev as CloseEvent;
          closesBrandFalse.push({ code: ce.code, wasClean: ce.wasClean });
        });

        await runInDurableObject(stub, (_inst, state) => {
          state.acceptWebSocket(pairStripped[1], ["stripped"]);
          state.acceptWebSocket(pairBrandFalse[1], ["brand-false"]);
          Object.setPrototypeOf(pairStripped[1], null);
          Object.defineProperty(pairBrandFalse[1], wsBrand, {
            value: false,
            configurable: true,
          });
        });

        await evictFn(stub, { webSockets: "close" });
        await new Promise((r) => setTimeout(r, 20));

        expect(closesStripped).toEqual([{ code: 1006, wasClean: false }]);
        expect(pairStripped[0].readyState).toBe(3);
        expect(closesBrandFalse).toEqual([{ code: 1006, wasClean: false }]);
        expect(pairBrandFalse[0].readyState).toBe(3);

        // 2. Constructor throw cleanup (#closeSocketsAddedSinceWithoutWake) also closes tampered sockets.
        const ctorStub = targetNs.getByName(`ctor-throw-${label}`);
        const pairCtor = new PairCtor();
        const ctorCloses: Array<{ code: number; wasClean: boolean }> = [];
        pairCtor[0].accept();
        pairCtor[0].addEventListener("close", (ev) => {
          const ce = ev as CloseEvent;
          ctorCloses.push({ code: ce.code, wasClean: ce.wasClean });
        });
        ctorAcceptedPair = pairCtor;
        throwOnConstruct = true;
        try {
          await expect(runInDurableObject(ctorStub, () => "unreachable")).rejects.toThrow(
            "ctor-boom-after-accept",
          );
        } finally {
          throwOnConstruct = false;
          ctorAcceptedPair = null;
        }
        await new Promise((r) => setTimeout(r, 20));
        expect(ctorCloses).toEqual([{ code: 1006, wasClean: false }]);
        expect(pairCtor[0].readyState).toBe(3);

        // 3. Own-property readyState: 1 on a disposed socket is rejected by state.acceptWebSocket.
        const disposedSame = new WebSocketPair();
        disposeWebSocket(disposedSame[1]);
        Object.defineProperty(disposedSame[1], "readyState", { value: 1, configurable: true });

        const disposedCross = new reloadedWs.WebSocketPair();
        reloadedWs.disposeWebSocket(disposedCross[1]);
        Object.defineProperty(disposedCross[1], "readyState", { value: 1, configurable: true });

        await runInDurableObject(stub, (_inst, state) => {
          expect(() => state.acceptWebSocket(disposedSame[1])).toThrow(TypeError);
          expect(() => state.acceptWebSocket(disposedCross[1])).toThrow(TypeError);
          expect(state.getWebSockets()).toEqual([]);
        });

        // 4. disposeAll() still disposes accepted sockets whose prototype or ws-brand was tampered.
        const disposePairA = new PairCtor();
        const disposePairB = new PairCtor();
        await runInDurableObject(stub, (_inst, state) => {
          state.acceptWebSocket(disposePairA[1], ["disp-stripped"]);
          state.acceptWebSocket(disposePairB[1], ["disp-brand-false"]);
          Object.setPrototypeOf(disposePairA[1], null);
          Object.defineProperty(disposePairB[1], wsBrand, { value: false, configurable: true });
        });

        await targetNs.disposeAll();
        expect(stateGetter.call(disposePairA[1])).toBe(3);
        expect(disposePairB[1].readyState).toBe(3);
      }
    } finally {
      throwOnConstruct = false;
      ctorAcceptedPair = null;
      await ns.disposeAll();
      await reloadedNs.disposeAll();
    }
  });

  it("keeps live KV intact when persisted deleteKeys throws so retrying delete() removes rows from disk", async () => {
    const backing = createSqliteDoStateStore(":memory:");
    let failDelete = false;
    const flakyStore: DurableObjectStateStore = {
      loadObject: (ns, idHex) => backing.loadObject(ns, idHex),
      listObjects: (ns) => backing.listObjects(ns),
      putEntries: (ns, idHex, idName, entries) => backing.putEntries(ns, idHex, idName, entries),
      deleteKeys(ns, idHex, keys) {
        if (failDelete) {
          throw new Error("SQLITE_BUSY: database is locked");
        }
        backing.deleteKeys(ns, idHex, keys);
      },
      setAlarm: (ns, idHex, idName, alarmTime) => backing.setAlarm(ns, idHex, idName, alarmTime),
      deleteObject: (ns, idHex) => backing.deleteObject(ns, idHex),
      clearNamespace: (ns) => backing.clearNamespace(ns),
      clearAll: () => backing.clearAll(),
      close: () => backing.close(),
    };

    class KvDo extends DurableObject {}
    const ns1 = new NodeDurableObjectNamespace({
      name: "KV_DELETE_RETRY",
      ctor: KvDo,
      getEnv: () => ({}),
    });
    setNamespaceStateStore(ns1, flakyStore);

    try {
      const stub1 = ns1.getByName("doc");
      await runInDurableObject(stub1, async (_inst, state) => {
        await state.storage.put({ k1: "v1", k2: "v2", k3: "v3" });
      });

      // Single-key delete failure leaves live key intact so retry removes it from disk too.
      failDelete = true;
      await runInDurableObject(stub1, async (_inst, state) => {
        await expect(state.storage.delete("k1")).rejects.toThrow(/SQLITE_BUSY/);
        expect(await state.storage.get("k1")).toBe("v1");
      });

      failDelete = false;
      await runInDurableObject(stub1, async (_inst, state) => {
        expect(await state.storage.delete("k1")).toBe(true);
        expect(await state.storage.get("k1")).toBeUndefined();
      });

      // Multi-key delete failure leaves all live keys intact so retry removes them from disk too.
      failDelete = true;
      await runInDurableObject(stub1, async (_inst, state) => {
        await expect(state.storage.delete(["k2", "k3", "missing"])).rejects.toThrow(/SQLITE_BUSY/);
        expect(await state.storage.get("k2")).toBe("v2");
        expect(await state.storage.get("k3")).toBe("v3");
      });

      failDelete = false;
      await runInDurableObject(stub1, async (_inst, state) => {
        expect(await state.storage.delete(["k2", "k3", "k2", "missing"])).toBe(2);
        expect(await state.storage.get("k2")).toBeUndefined();
        expect(await state.storage.get("k3")).toBeUndefined();
      });

      await ns1.disposeAll();

      // Reload from the same stateStore: none of the deleted keys return after restart.
      const ns2 = new NodeDurableObjectNamespace({
        name: "KV_DELETE_RETRY",
        ctor: KvDo,
        getEnv: () => ({}),
      });
      setNamespaceStateStore(ns2, backing);
      restoreNamespacePersistedState(ns2);
      try {
        const stub2 = ns2.getByName("doc");
        await runInDurableObject(stub2, async (_inst, state) => {
          expect(await state.storage.list()).toEqual(new Map());
        });
      } finally {
        await ns2.disposeAll();
      }
    } finally {
      await ns1.disposeAll();
      backing.close();
    }
  });
});
