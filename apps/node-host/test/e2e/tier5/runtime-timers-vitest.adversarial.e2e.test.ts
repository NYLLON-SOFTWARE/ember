import { readdir } from "node:fs/promises";
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DurableObject,
  NodeDurableObjectNamespace,
  NodeWebSocket,
  WaitUntilTracker,
  WebSocketPair,
  drainWaitUntil,
  evictDurableObject,
  installGlobals,
  nodeScheduler,
  resetWaitUntil,
  runDurableObjectAlarm,
  runInDurableObject,
  setWaitUntilHandler,
  uninstallGlobals,
  waitUntil,
  type D1Migration,
  type NodeDurableObjectId,
  type NodeDurableObjectState,
  type NodeHostEnv,
  type NodeWebSocketLike,
  type WorkerModule,
} from "../../../src/index.ts";
import * as testShim from "../../../src/vitest/cloudflare-test.ts";
import * as workersShim from "../../../src/vitest/cloudflare-workers.ts";
import {
  disposeVitestRuntime,
  getVitestHost,
  initializeVitestRuntime,
} from "../../../src/vitest/runtime.ts";
import { loadDurableObjectApi, workersGlobals } from "../helpers/node-host-api.ts";

async function listSearchBridgeTmpDirs(): Promise<string[]> {
  const entries = await readdir(os.tmpdir());
  return entries.filter((name) => name.startsWith("ember-node-host-search-")).sort();
}

class T5MiniDo extends DurableObject<NodeHostEnv> {
  alarmCount = 0;
  messages: string[] = [];

  override fetch(request: Request): Response {
    const url = new URL(request.url);
    if (url.pathname === "/flag") {
      return new Response(String(this.env["T5_FLAG"] ?? "unset"));
    }
    return new Response("ok");
  }

  override alarm(): void {
    this.alarmCount += 1;
  }

  override webSocketMessage(ws: NodeWebSocketLike, message: string | ArrayBuffer): void {
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    this.messages.push(text);
    ws.send(`t5-echo:${text}`);
  }

  override webSocketClose(ws: NodeWebSocketLike, code: number): void {
    ws.close(code === 1005 ? 1000 : code, "Closing");
  }
}

function createT5MiniWorker(): WorkerModule {
  return {
    default: {
      fetch(request: Request, env: NodeHostEnv): Response {
        const url = new URL(request.url);
        if (url.pathname === "/flag") {
          return new Response(String(env["T5_FLAG"] ?? "unset"));
        }
        return new Response("worker-ok");
      },
    },
    ChatRoom: T5MiniDo,
    Workspace: T5MiniDo,
    SearchIndex: T5MiniDo,
    PasswordHasher: T5MiniDo,
    Unfurler: T5MiniDo,
    AppConnector: T5MiniDo,
    OutsideAi: T5MiniDo,
  };
}

describe("Tier 5 Adversarial: Vitest Runtime Lifecycle, Env Proxy, DO Timers & Scheduler Chunking", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await disposeVitestRuntime();
    resetWaitUntil();
    uninstallGlobals();
  });

  it("T5-1 (C1-1): Vitest runtime survives vi.resetModules() and serializes concurrent initialize/dispose races with zero leaked hosts or temp dirs", async () => {
    const beforeTmp = new Set(await listSearchBridgeTmpDirs());
    const baseOpts = {
      workerModule: createT5MiniWorker(),
      migrations: [] as D1Migration[],
      searchMigrations: [] as D1Migration[],
      recordedImages: {},
    };

    // 1. vi.resetModules() reload durability across cloudflare:workers and cloudflare:test.
    const host = await initializeVitestRuntime({
      ...baseOpts,
      vars: { SESSION_SECRET: "t5-reload-secret" },
    });

    const origStub = workersShim.env.WORKSPACE.getByName("t5-reload-do");
    await testShim.runInDurableObject(origStub, async (_inst: T5MiniDo, state: NodeDurableObjectState) => {
      await state.storage.put("persisted", "across-reset-modules");
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    vi.resetModules();
    const reloadedWorkers = await import("../../../src/vitest/cloudflare-workers.ts");
    const reloadedTest = await import("../../../src/vitest/cloudflare-test.ts");
    const reloadedRuntime = await import("../../../src/vitest/runtime.ts");

    expect(reloadedRuntime.getVitestHost()).toBe(host);
    expect(reloadedTest.env).toBe(reloadedWorkers.env);
    expect(reloadedWorkers.env.SESSION_SECRET).toBe("t5-reload-secret");

    (reloadedWorkers.env as Record<string, unknown>)["T5_FLAG"] = "live-after-reload";
    expect(host.env["T5_FLAG"]).toBe("live-after-reload");
    expect(await (await reloadedWorkers.exports.default.fetch("https://ember.test/flag")).text()).toBe(
      "live-after-reload",
    );

    const readBack = await reloadedTest.runInDurableObject(
      origStub,
      async (_inst: T5MiniDo, state: NodeDurableObjectState) =>
        state.storage.get<string>("persisted"),
    );
    expect(readBack).toBe("across-reset-modules");
    expect(await reloadedTest.runDurableObjectAlarm(origStub)).toBe(true);
    expect(await reloadedTest.listDurableObjectIds(reloadedWorkers.env.WORKSPACE)).toHaveLength(1);
    await reloadedTest.evictDurableObject(origStub);
    await reloadedTest.reset();
    expect(await reloadedTest.listDurableObjectIds(reloadedWorkers.env.WORKSPACE)).toEqual([]);

    await reloadedRuntime.disposeVitestRuntime();
    expect(reloadedRuntime.getVitestHost()).toBeNull();
    expect(getVitestHost()).toBeNull();
    expect((await listSearchBridgeTmpDirs()).filter((d) => !beforeTmp.has(d))).toEqual([]);

    // 2. Concurrent initializeVitestRuntime() calls dispose the superseded host and leak zero temp dirs.
    const [h1, h2] = await Promise.all([
      initializeVitestRuntime({ ...baseOpts, vars: { SESSION_SECRET: "race-1" } }),
      initializeVitestRuntime({ ...baseOpts, vars: { SESSION_SECRET: "race-2" } }),
    ]);

    expect(getVitestHost()).toBe(h2);
    expect(workersShim.env.SESSION_SECRET).toBe("race-2");
    await expect(h1.fetch("https://ember.test/")).rejects.toThrow(/disposed/i);
    expect((await listSearchBridgeTmpDirs()).filter((d) => !beforeTmp.has(d))).toHaveLength(1);

    await disposeVitestRuntime();
    expect(getVitestHost()).toBeNull();
    expect((await listSearchBridgeTmpDirs()).filter((d) => !beforeTmp.has(d))).toEqual([]);

    // 3. disposeVitestRuntime() racing an in-flight initializeVitestRuntime() leaves zero live hosts/dirs.
    const pendingInit = initializeVitestRuntime({
      ...baseOpts,
      vars: { SESSION_SECRET: "race-dispose" },
    });
    await disposeVitestRuntime();
    const supersededHost = await pendingInit;

    expect(getVitestHost()).toBeNull();
    await expect(supersededHost.fetch("https://ember.test/")).rejects.toThrow(/disposed/i);
    expect((await listSearchBridgeTmpDirs()).filter((d) => !beforeTmp.has(d))).toEqual([]);
  });

  it("T5-2 (C1-2): Vitest env Proxy rejects implicit non-configurable Object.defineProperty on new keys while allowing explicit configurable create, update, and delete", async () => {
    const host = await initializeVitestRuntime({
      workerModule: createT5MiniWorker(),
      migrations: [],
      searchMigrations: [],
      recordedImages: {},
      vars: { SESSION_SECRET: "t5-define-secret" },
    });

    // Omitting `configurable` on a new key would default to configurable: false on host.env.
    expect(() => {
      Object.defineProperty(workersShim.env, "T5_IMPLICIT_LOCKED", {
        value: "poison",
        enumerable: true,
      });
    }).toThrow(TypeError);
    expect("T5_IMPLICIT_LOCKED" in host.env).toBe(false);
    expect(Object.getOwnPropertyDescriptor(workersShim.env, "T5_IMPLICIT_LOCKED")).toBeUndefined();

    // Explicit configurable: true succeeds.
    Object.defineProperty(workersShim.env, "T5_CONFIGURABLE", {
      value: "initial",
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(workersShim.env["T5_CONFIGURABLE"]).toBe("initial");
    expect(host.env["T5_CONFIGURABLE"]).toBe("initial");

    // Updating an existing configurable property without repeating `configurable` preserves configurable: true.
    Object.defineProperty(workersShim.env, "T5_CONFIGURABLE", {
      value: "updated",
    });
    expect(workersShim.env["T5_CONFIGURABLE"]).toBe("updated");
    expect(Object.getOwnPropertyDescriptor(host.env, "T5_CONFIGURABLE")?.configurable).toBe(true);

    // Explicit configurable: false on an existing key is still rejected.
    expect(() => {
      Object.defineProperty(workersShim.env, "T5_CONFIGURABLE", {
        value: "locked",
        configurable: false,
      });
    }).toThrow(TypeError);
    expect(host.env["T5_CONFIGURABLE"]).toBe("updated");

    // Property can be cleanly deleted.
    delete (workersShim.env as Record<string, unknown>)["T5_CONFIGURABLE"];
    expect("T5_CONFIGURABLE" in host.env).toBe(false);
  });

  it("T5-3 (C1-3): Public NodeDurableObjectNamespace alarms and WaitUntilTracker.drain pair clearTimeout and suppress spontaneous wall-clock firing when fake timers take over", async () => {
    const doApi = await loadDurableObjectApi();
    const nativeSetTimeout = globalThis.setTimeout;
    const nativeClearTimeout = globalThis.clearTimeout;

    // 1. Paired clearTimeout cancellation on DO alarms & WaitUntilTracker.drain({ timeoutMs }).
    const liveTimers = new Set<ReturnType<typeof setTimeout>>();
    const clearedByPaired: Array<ReturnType<typeof setTimeout>> = [];
    let drainTimerRef = false;

    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const id = nativeSetTimeout(...args);
      liveTimers.add(id);
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) {
        liveTimers.delete(id);
        clearedByPaired.push(id);
      }
      return nativeClearTimeout(id);
    }) as typeof clearTimeout;

    class PairedDo extends doApi.DurableObject<unknown> {
      alarm(): void {}
    }

    const pairedNs = new doApi.NodeDurableObjectNamespace({
      name: "T5_PAIRED_CLEAR_NS",
      ctor: PairedDo,
      getEnv: () => ({}),
    });

    try {
      const s1 = pairedNs.getByName("delete");
      const s2 = pairedNs.getByName("dispose");
      await doApi.runInDurableObject(s1, (_inst, state) =>
        state.storage.setAlarm(Date.now() + 60_000),
      );
      await doApi.runInDurableObject(s2, (_inst, state) =>
        state.storage.setAlarm(Date.now() + 60_000),
      );

      const tracker = new WaitUntilTracker();
      let resolveWork!: () => void;
      tracker.track(
        new Promise<void>((resolve) => {
          resolveWork = resolve;
        }),
      );
      const drainPromise = tracker.drain({ timeoutMs: 60_000 });

      expect(liveTimers.size).toBe(3);
      for (const t of liveTimers) {
        if (typeof t === "object" && t !== null && "hasRef" in t && typeof t.hasRef === "function") {
          if (t.hasRef()) {
            drainTimerRef = true;
          }
        }
      }
      expect(drainTimerRef).toBe(true);

      const fakeClearSpy = vi.fn();
      globalThis.clearTimeout = fakeClearSpy as unknown as typeof clearTimeout;

      await doApi.runInDurableObject(s1, (_inst, state) => state.storage.deleteAlarm());
      await pairedNs.disposeAll();
      resolveWork();
      await drainPromise;

      expect(fakeClearSpy).not.toHaveBeenCalled();
      expect(clearedByPaired).toHaveLength(3);
      expect(liveTimers.size).toBe(0);
    } finally {
      globalThis.setTimeout = nativeSetTimeout;
      globalThis.clearTimeout = nativeClearTimeout;
      for (const id of liveTimers) {
        nativeClearTimeout(id);
      }
    }

    // 2. Real-timer setAlarm followed by vi.useFakeTimers({ now: future }) must NOT fire spontaneously on wall clock.
    let alarmFired = 0;
    class FrozenDo extends doApi.DurableObject<unknown> {
      alarm(): void {
        alarmFired += 1;
      }
    }

    const frozenNs = new doApi.NodeDurableObjectNamespace({
      name: "T5_FROZEN_ALARM_NS",
      ctor: FrozenDo,
      getEnv: () => ({}),
    });

    try {
      const advanceStub = frozenNs.getByName("advance");
      const manualStub = frozenNs.getByName("manual");
      const t0 = Date.now();

      await doApi.runInDurableObject(advanceStub, (_inst, state) =>
        state.storage.setAlarm(t0 + 25),
      );
      await doApi.runInDurableObject(manualStub, (_inst, state) =>
        state.storage.setAlarm(t0 + 25),
      );

      vi.useFakeTimers({ now: t0 + 60_000 });

      // Wait 80ms real wall-clock time without advancing fake timers.
      await new Promise<void>((resolve) => {
        nativeSetTimeout(resolve, 80);
      });
      expect(alarmFired).toBe(0);

      // Explicit runDurableObjectAlarm fires manualStub immediately while frozen.
      expect(await doApi.runDurableObjectAlarm(manualStub)).toBe(true);
      expect(alarmFired).toBe(1);

      // Advancing fake timers now fires advanceStub cleanly.
      await vi.advanceTimersByTimeAsync(10);
      expect(alarmFired).toBe(2);
      expect(
        await doApi.runInDurableObject(advanceStub, (_inst, state) => state.storage.getAlarm()),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
      await frozenNs.disposeAll();
    }
  });

  it("T5-4 (C1-4): Public scheduler.wait chunks finite delays > 0x7fffffff ms across 30 days, supports mid-chunk-2 AbortSignal abort, and emits zero TimeoutOverflowWarning", async () => {
    const warnings: Error[] = [];
    const onWarning = (warning: Error): void => {
      warnings.push(warning);
    };
    process.on("warning", onWarning);
    installGlobals();
    vi.useFakeTimers();

    try {
      const dayMs = 86_400_000;
      const thirtyDaysMs = 30 * dayMs;
      const scheduler = workersGlobals().scheduler;
      expect(scheduler).toBe(nodeScheduler);

      let resolved = false;
      const wait30 = scheduler.wait(thirtyDaysMs).then(() => {
        resolved = true;
      });

      const ac = new AbortController();
      let abortOutcome: unknown;
      const wait30Abort = scheduler
        .wait(thirtyDaysMs, { signal: ac.signal })
        .catch((reason) => {
          abortOutcome = reason;
        });

      // Advance 24 days (still inside chunk 1).
      await vi.advanceTimersByTimeAsync(24 * dayMs);
      expect(resolved).toBe(false);
      expect(abortOutcome).toBeUndefined();

      // Advance +1 day across 0x7fffffff ms (~24.855 days) into chunk 2 — must NOT resolve early.
      await vi.advanceTimersByTimeAsync(dayMs);
      expect(resolved).toBe(false);
      expect(abortOutcome).toBeUndefined();

      // Abort mid-chunk-2.
      ac.abort("t5-chunk2-abort");
      await wait30Abort;
      expect(abortOutcome).toBe("t5-chunk2-abort");

      // Advance to 1ms before day 30 — still pending.
      await vi.advanceTimersByTimeAsync(5 * dayMs - 1);
      expect(resolved).toBe(false);

      // Advance final 1ms — exact day-30 resolution.
      await vi.advanceTimersByTimeAsync(1);
      await wait30;
      expect(resolved).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(warnings.filter((w) => w.name === "TimeoutOverflowWarning")).toEqual([]);
    } finally {
      vi.useRealTimers();
      uninstallGlobals();
      process.off("warning", onWarning);
    }
  });

  it("T5-11 (R2-C1-1): cloudflare:workers waitUntil, handler registration, drainWaitUntil, and resetWaitUntil remain unified bidirectionally across vi.resetModules()", async () => {
    // 1. Pre-reload setWaitUntilHandler & drainWaitUntil observe reloaded cloudflare:workers.waitUntil.
    const capturedPre: Promise<unknown>[] = [];
    const restorePre = setWaitUntilHandler((promise) => {
      capturedPre.push(promise);
    });

    const p1 = Promise.resolve("before-reload");
    waitUntil(p1);
    expect(capturedPre).toEqual([p1]);

    vi.resetModules();
    const reloadedWorkers = await import("../../../src/vitest/cloudflare-workers.ts");
    const reloadedIndex = await import("../../../src/index.ts");

    const p2 = Promise.resolve("after-reload");
    reloadedWorkers.waitUntil(p2);
    expect(capturedPre).toEqual([p1, p2]);

    // Restoring the handler returns both module instances to the shared default tracker.
    restorePre();
    let resolveDeferred!: () => void;
    const deferred = new Promise<void>((resolve) => {
      resolveDeferred = resolve;
    });
    reloadedWorkers.waitUntil(deferred);

    let drained = false;
    const preDrain = drainWaitUntil().then(() => {
      drained = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(drained).toBe(false);

    resolveDeferred();
    await preDrain;
    expect(drained).toBe(true);

    // Pre-reload resetWaitUntil() unblocks a pending drain started on the reloaded barrel.
    reloadedWorkers.waitUntil(new Promise<void>(() => {}));
    const reloadedDrain = reloadedIndex.drainWaitUntil();
    resetWaitUntil();
    await reloadedDrain;

    // 2. Static pre-reload workersShim.waitUntil reaches post-reload host & handler after vi.resetModules() + initializeVitestRuntime().
    vi.resetModules();
    const reloadedRuntime2 = await import("../../../src/vitest/runtime.ts");
    const reloadedWorkers2 = await import("../../../src/vitest/cloudflare-workers.ts");
    const reloadedIndex2 = await import("../../../src/index.ts");

    let resolveHostBg!: () => void;
    const hostBg = new Promise<void>((resolve) => {
      resolveHostBg = resolve;
    });
    const baseWorker = createT5MiniWorker();
    const workerWithStaticWaitUntil: WorkerModule = {
      ...baseWorker,
      default: {
        fetch(request: Request, env: NodeHostEnv): Response | Promise<Response> {
          if (new URL(request.url).pathname === "/bg") {
            workersShim.waitUntil(hostBg);
            return new Response("queued");
          }
          return baseWorker.default.fetch(request, env);
        },
      },
    };

    await reloadedRuntime2.initializeVitestRuntime({
      workerModule: workerWithStaticWaitUntil,
      migrations: [],
      searchMigrations: [],
      recordedImages: {},
      vars: { SESSION_SECRET: "t5-11-secret" },
    });

    try {
      const res = await reloadedWorkers2.exports.default.fetch("https://ember.test/bg");
      expect(await res.text()).toBe("queued");

      // Because static workersShim.waitUntil routed into host2's active waitUntil dispatcher
      // (and NOT into the fallback default tracker), drainWaitUntil() must return immediately
      // even though hostBg has not settled yet.
      const defaultDrainStatus = await Promise.race([
        drainWaitUntil().then(() => "drained-default"),
        new Promise<string>((resolve) => setTimeout(() => resolve("blocked-default"), 50)),
      ]);
      expect(defaultDrainStatus).toBe("drained-default");

      const capturedPost: Promise<unknown>[] = [];
      const restorePost = reloadedIndex2.setWaitUntilHandler((promise) => {
        capturedPost.push(promise);
      });
      try {
        const p3 = Promise.resolve("static-workers-to-post");
        const p4 = Promise.resolve("static-barrel-to-post");
        workersShim.waitUntil(p3);
        waitUntil(p4);
        expect(capturedPost).toEqual([p3, p4]);
      } finally {
        restorePost();
      }
    } finally {
      resolveHostBg();
      await reloadedRuntime2.disposeVitestRuntime();
    }
  });

  it("T5-12 (R2-C1-2): post-vi.resetModules() + installGlobals() WebSocketPair is accepted by active DO hibernation, delivers messages & auto-responses, rejects forged objects, and closes cleanly on eviction/dispose", async () => {
    const beforeTmp = new Set(await listSearchBridgeTmpDirs());
    await initializeVitestRuntime({
      workerModule: createT5MiniWorker(),
      migrations: [],
      searchMigrations: [],
      recordedImages: {},
      vars: { SESSION_SECRET: "t5-12-secret" },
    });

    // Reload public barrel + vitest shims and re-install globals onto globalThis.
    vi.resetModules();
    const reloadedIndex = await import("../../../src/index.ts");
    const reloadedTest = await import("../../../src/vitest/cloudflare-test.ts");
    reloadedIndex.installGlobals();

    const g = workersGlobals();
    const pair = new g.WebSocketPair();
    expect(pair[1] instanceof NodeWebSocket).toBe(false);

    const stub = reloadedTest.env.WORKSPACE.getByName("t5-12-hibernation");
    await reloadedTest.runInDurableObject(stub, (_inst: T5MiniDo, state: NodeDurableObjectState) => {
      // Forged plain objects without genuine NodeWebSocket brand must still be rejected.
      expect(() => state.acceptWebSocket({} as unknown as NodeWebSocketLike)).toThrow(TypeError);

      state.setWebSocketAutoResponse(new g.WebSocketRequestResponsePair("ping", "pong"));
      state.acceptWebSocket(pair[1], ["t5-reloaded"]);
    });

    const received: string[] = [];
    const nextMsg = (): Promise<string> =>
      new Promise((resolve) => {
        pair[0].addEventListener(
          "message",
          (ev) => {
            const text = String(ev.data);
            received.push(text);
            resolve(text);
          },
          { once: true },
        );
      });
    const closedPromise = new Promise<CloseEvent>((resolve) => {
      pair[0].addEventListener("close", (ev) => resolve(ev), { once: true });
    });

    pair[0].accept();

    // 1. Auto-response & timestamp tracking on cross-reload socket.
    const pong1 = nextMsg();
    pair[0].send("ping");
    expect(await pong1).toBe("pong");

    const info = await reloadedTest.runInDurableObject(
      stub,
      (_inst: T5MiniDo, state: NodeDurableObjectState) => ({
        ts: state.getWebSocketAutoResponseTimestamp(pair[1]),
        tags: state.getTags(pair[1]),
        count: state.getWebSockets("t5-reloaded").length,
      }),
    );
    expect(info.ts).toBeInstanceOf(Date);
    expect(info.tags).toEqual(["t5-reloaded"]);
    expect(info.count).toBe(1);

    // 2. Normal message wakes DO webSocketMessage and echoes back.
    const echo = nextMsg();
    pair[0].send("hello-t5-12");
    expect(await echo).toBe("t5-echo:hello-t5-12");

    // 3. Evicting DO while keeping sockets preserves hibernation auto-response.
    await reloadedTest.evictDurableObject(stub);
    const pong2 = nextMsg();
    pair[0].send("ping");
    expect(await pong2).toBe("pong");
    expect(received).toEqual(["pong", "t5-echo:hello-t5-12", "pong"]);

    // 4. Evicting DO closing sockets closes the cross-reload client socket cleanly.
    await reloadedTest.evictDurableObject(stub, { webSockets: "close" });
    const closeEv = await closedPromise;
    expect(closeEv.code).toBe(1006);
    expect(closeEv.wasClean).toBe(false);
    expect(pair[0].readyState).toBe(3);

    // 5. A second cross-reload socket closes cleanly during disposeVitestRuntime() with zero temp-dir leaks.
    const pair2 = new g.WebSocketPair();
    expect(pair2[1] instanceof NodeWebSocket).toBe(false);
    await reloadedTest.runInDurableObject(stub, (_inst: T5MiniDo, state: NodeDurableObjectState) => {
      state.acceptWebSocket(pair2[1]);
    });

    await disposeVitestRuntime();
    expect(pair2[1].readyState).toBe(3);
    expect((await listSearchBridgeTmpDirs()).filter((d) => !beforeTmp.has(d))).toEqual([]);
  });

  it("T5-13 (R3-C1-1): DO controls, NodeDurableObjectId identity/forgery guards, and blockConcurrencyWhile gates stay unified across vi.resetModules()", async () => {
    const events: string[] = [];
    let releaseGateA!: () => void;
    const gateAPromise = new Promise<void>((resolve) => {
      releaseGateA = resolve;
    });
    let resolveAlarmB!: () => void;
    const alarmBDone = new Promise<void>((resolve) => {
      resolveAlarmB = resolve;
    });

    let peerForGate: { scheduleAlarm(): Promise<void> } | null = null;

    class PreDo extends DurableObject<unknown> {
      counter = 1;
      alarms = 0;

      async pingFromPeer(): Promise<string> {
        events.push("A:pingFromPeer");
        return "ok-A";
      }

      async holdGateAndArmPeer(): Promise<void> {
        await this.ctx.blockConcurrencyWhile(async () => {
          events.push("A:gate-entered");
          await peerForGate!.scheduleAlarm();
          await gateAPromise;
          events.push("A:gate-exiting");
        });
      }

      override alarm(): void {
        this.alarms += 1;
      }
    }

    const preNs = new NodeDurableObjectNamespace({
      name: "T5_SHARED_DO",
      ctor: PreDo,
      getEnv: () => ({}),
    });
    const otherPreNs = new NodeDurableObjectNamespace({
      name: "T5_OTHER_DO",
      ctor: PreDo,
      getEnv: () => ({}),
    });

    const preId = preNs.idFromName("instance-1");
    const preExistingStub = preNs.get(preId);
    const preLazyStub = preNs.getByName("lazy-instance");

    // Materialize preExistingStub & schedule alarm before module reload.
    await runInDurableObject(preExistingStub, async (inst: PreDo, state) => {
      inst.counter = 99;
      await state.storage.put("origin", "t5-pre-reload-1");
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    // Reload barrel and vitest runtime/test shims.
    vi.resetModules();
    const reloadedIndex = await import("../../../src/index.ts");
    const reloadedTest = await import("../../../src/vitest/cloudflare-test.ts");
    const reloadedRuntime = await import("../../../src/vitest/runtime.ts");

    let targetA: { pingFromPeer(): Promise<string> } | null = null;
    class PostDo extends DurableObject<unknown> {
      alarms = 0;

      async scheduleAlarm(): Promise<void> {
        await this.ctx.storage.setAlarm(Date.now() + 10);
      }

      override async alarm(): Promise<void> {
        this.alarms += 1;
        events.push("B:alarm-start");
        if (targetA !== null) {
          await targetA.pingFromPeer();
        }
        events.push("B:alarm-end");
        resolveAlarmB();
      }
    }

    const postNs = new reloadedIndex.NodeDurableObjectNamespace({
      name: "T5_SHARED_DO",
      ctor: PostDo,
      getEnv: () => ({}),
    });

    try {
      // 1. Bidirectional DO controls across barrel exports and cloudflare:test fallback (host === null).
      expect(reloadedRuntime.getVitestHost()).toBeNull();
      expect(await reloadedIndex.runInDurableObject(preExistingStub, (i: PreDo) => i.counter)).toBe(
        99,
      );
      expect(await reloadedTest.runDurableObjectAlarm(preExistingStub)).toBe(true);
      expect(await runInDurableObject(preExistingStub, (i: PreDo) => i.alarms)).toBe(1);

      // Lazily instantiate preLazyStub from post-reload control, arm alarm, trigger from pre-reload control.
      await reloadedTest.runInDurableObject(preLazyStub, async (_i: PreDo, state) => {
        await state.storage.setAlarm(Date.now() + 60_000);
      });
      expect(await runDurableObjectAlarm(preLazyStub)).toBe(true);

      await reloadedIndex.evictDurableObject(preExistingStub);
      expect(await runInDurableObject(preExistingStub, (i: PreDo) => i.counter)).toBe(1);

      // 2. Cross-reload NodeDurableObjectId equality, namespace.get(), mismatch rejection & forgery rejection.
      const postId = postNs.idFromName("instance-1");
      expect(preId.toString()).toBe(postId.toString());
      expect(preId.equals(postId)).toBe(true);
      expect(postId.equals(preId)).toBe(true);

      const postStubFromPreId = postNs.get(preId);
      const preStubFromPostId = preNs.get(postId);
      expect(await runInDurableObject(postStubFromPreId, (i: PostDo) => i.alarms)).toBe(0);
      expect(
        await reloadedIndex.runInDurableObject(
          preStubFromPostId,
          async (_i: PreDo, state) => await state.storage.get<string>("origin"),
        ),
      ).toBe("t5-pre-reload-1");

      const otherNsId = otherPreNs.idFromName("instance-1");
      expect(postId.equals(otherNsId)).toBe(false);
      expect(() => postNs.get(otherNsId)).toThrow(TypeError);

      const strippedId = preNs.idFromName("instance-1");
      Object.setPrototypeOf(strippedId, null);
      const forgedCandidates: unknown[] = [
        { toString: () => preId.toString(), name: "instance-1", equals: () => true },
        Object.getPrototypeOf(preId),
        Object.create(Object.getPrototypeOf(preId) as object),
        Object.create(preId),
        new Proxy(preId, {}),
        strippedId,
      ];
      for (const candidate of forgedCandidates) {
        expect(preId.equals(candidate as NodeDurableObjectId)).toBe(false);
        expect(postId.equals(candidate as NodeDurableObjectId)).toBe(false);
        expect(() => preNs.get(candidate as NodeDurableObjectId)).toThrow(TypeError);
        expect(() => postNs.get(candidate as NodeDurableObjectId)).toThrow(TypeError);
      }

      // 3. Cross-reload blockConcurrencyWhile isolation: background alarm on post-reload DO B
      //    triggered while inside pre-reload DO A's blockConcurrencyWhile waits for A's gate.
      const gateStubA = preNs.getByName("gate-A");
      const gateStubB = postNs.getByName("gate-B");
      targetA = gateStubA as unknown as { pingFromPeer(): Promise<string> };
      peerForGate = gateStubB as unknown as { scheduleAlarm(): Promise<void> };

      const gateTask = (
        gateStubA as unknown as {
          holdGateAndArmPeer(): Promise<void>;
        }
      ).holdGateAndArmPeer();

      const deadline = Date.now() + 2_000;
      while (!events.includes("B:alarm-start") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(events).toContain("A:gate-entered");
      expect(events).toContain("B:alarm-start");

      await new Promise((r) => setTimeout(r, 40));
      expect(events).not.toContain("A:pingFromPeer");

      releaseGateA();
      await Promise.all([gateTask, alarmBDone]);
      expect(events.indexOf("A:gate-exiting")).toBeLessThan(events.indexOf("A:pingFromPeer"));

      // 4. Re-initialized Vitest runtime host accepts pre-reload IDs & controls cleanly.
      await reloadedRuntime.initializeVitestRuntime({
        workerModule: createT5MiniWorker(),
        migrations: [],
        searchMigrations: [],
        recordedImages: {},
        vars: { SESSION_SECRET: "t5-13-secret" },
      });
      const rtPreId = testShim.env.WORKSPACE.idFromName("t5-13-rt");
      const rtPostId = reloadedTest.env.WORKSPACE.idFromName("t5-13-rt");
      expect(rtPreId.equals(rtPostId)).toBe(true);
      const rtStub = reloadedTest.env.WORKSPACE.get(rtPreId);
      await runInDurableObject(rtStub, async (_i: T5MiniDo, state) => {
        await state.storage.setAlarm(Date.now() + 60_000);
      });
      expect(await reloadedTest.runDurableObjectAlarm(rtStub)).toBe(true);
      expect(await runInDurableObject(rtStub, (i: T5MiniDo) => i.alarmCount)).toBe(1);
    } finally {
      releaseGateA();
      await preNs.disposeAll();
      await otherPreNs.disposeAll();
      await postNs.disposeAll();
      await reloadedRuntime.disposeVitestRuntime();
    }
  });

  it("T5-15 (R5-C1-1 & R5-C1-2): DO ID/namespace identity resists public property shadowing and tampered accepted/disposed WebSockets tear down and reject cleanly across vi.resetModules()", async () => {
    class VaultAndWsDo extends DurableObject<unknown> {
      alarmCount = 0;
      token = Math.random();

      async putSecret(value: string): Promise<void> {
        await this.ctx.storage.put("secret", value);
      }

      async getSecret(): Promise<string | undefined> {
        return await this.ctx.storage.get<string>("secret");
      }

      async armAlarm(): Promise<void> {
        await this.ctx.storage.setAlarm(Date.now() + 60_000);
      }

      override alarm(): void {
        this.alarmCount += 1;
      }
    }

    const preNs = new NodeDurableObjectNamespace({
      name: "T5_VAULT_R5",
      ctor: VaultAndWsDo,
      getEnv: () => ({}),
    });
    const disposerPreNs = new NodeDurableObjectNamespace({
      name: "T5_DISPOSER_PRE",
      ctor: VaultAndWsDo,
      getEnv: () => ({}),
    });

    vi.resetModules();
    const reloadedIndex = await import("../../../src/index.ts");
    const postNs = new reloadedIndex.NodeDurableObjectNamespace({
      name: "T5_VAULT_R5",
      ctor: VaultAndWsDo,
      getEnv: () => ({}),
    });
    const disposerPostNs = new reloadedIndex.NodeDurableObjectNamespace({
      name: "T5_DISPOSER_POST",
      ctor: VaultAndWsDo,
      getEnv: () => ({}),
    });

    const preReadyStateGet = Object.getOwnPropertyDescriptor(
      NodeWebSocket.prototype,
      "readyState",
    )!.get!;
    const postReadyStateGet = Object.getOwnPropertyDescriptor(
      reloadedIndex.NodeWebSocket.prototype,
      "readyState",
    )!.get!;

    try {
      // --- Part 1 (R5-C1-1): immutable namespace.name & WeakMap-authoritative DO ID routing ---
      for (const ns of [preNs, postNs]) {
        expect(Object.getOwnPropertyDescriptor(ns, "name")).toEqual({
          value: "T5_VAULT_R5",
          writable: false,
          enumerable: true,
          configurable: false,
        });
        expect(() => {
          (ns as unknown as { name: string }).name = "MUTATED";
        }).toThrow(TypeError);
        expect(() => {
          Object.defineProperty(ns, "name", { value: "MUTATED" });
        }).toThrow(TypeError);
      }

      const victimId = preNs.idFromName("victim");
      const victimHex = victimId.toString();
      await preNs.get(victimId).putSecret("SECRET_VICTIM");

      // Cross-DO hijack attempt via shadowed toString() (same-module & cross-reload ID).
      const aliceSameId = preNs.idFromName("alice-same");
      const aliceSameHex = aliceSameId.toString();
      aliceSameId.toString = () => victimHex;
      const aliceSameStub = preNs.get(aliceSameId);
      expect(aliceSameStub.id.toString()).toBe(aliceSameHex);
      expect(aliceSameStub.name).toBe("alice-same");
      expect(await aliceSameStub.getSecret()).toBeUndefined();
      await aliceSameStub.putSecret("ALICE_SAME_DATA");
      expect(await preNs.get(victimId).getSecret()).toBe("SECRET_VICTIM");

      const aliceCrossId = postNs.idFromName("alice-cross");
      const aliceCrossHex = aliceCrossId.toString();
      aliceCrossId.toString = () => victimHex;
      const aliceCrossStub = preNs.get(aliceCrossId);
      expect(aliceCrossStub.id.toString()).toBe(aliceCrossHex);
      expect(await aliceCrossStub.getSecret()).toBeUndefined();

      // Unmaterialized victim ctx.id cannot be poisoned.
      const unmatVictimId = preNs.idFromName("unmat-victim");
      const poisonAttemptId = postNs.idFromName("poisoner");
      poisonAttemptId.toString = () => unmatVictimId.toString();
      await preNs.get(poisonAttemptId).putSecret("POISONER_DATA");
      const legitVictim = await reloadedIndex.runInDurableObject(
        preNs.get(unmatVictimId),
        async (_i: VaultAndWsDo, state) => ({
          name: state.id.name,
          hex: state.id.toString(),
          equalsSelf: state.id.equals(unmatVictimId),
          secret: await state.storage.get<string>("secret"),
        }),
      );
      expect(legitVictim).toEqual({
        name: "unmat-victim",
        hex: unmatVictimId.toString(),
        equalsSelf: true,
        secret: undefined,
      });

      // Non-64-hex toString() never leaks into listIds().
      const invalidHexId = preNs.idFromName("invalid-hex-target");
      const validHex = invalidHexId.toString();
      invalidHexId.toString = () => "NOT-A-VALID-64-HEX-ID";
      await preNs.get(invalidHexId).putSecret("valid");
      const listed = await preNs.listIds();
      expect(listed.some((item) => item.toString() === validHex)).toBe(true);
      for (const item of listed) {
        expect(item.toString()).toMatch(/^[0-9a-f]{64}$/);
        expect(() => preNs.get(item)).not.toThrow();
      }

      // Stateful flipping toString() cannot split-brain alarms or eviction.
      const flipId = postNs.idFromName("flip-target");
      let flips = 0;
      flipId.toString = () => {
        flips += 1;
        return flips % 2 === 1 ? victimHex : aliceSameHex;
      };
      const flipStub = preNs.get(flipId);
      const tokenBefore = await runInDurableObject(flipStub, (i: VaultAndWsDo) => i.token);
      await flipStub.armAlarm();
      expect(await reloadedIndex.runDurableObjectAlarm(flipStub)).toBe(true);
      expect(await runInDurableObject(flipStub, (i: VaultAndWsDo) => i.alarmCount)).toBe(1);
      await reloadedIndex.evictDurableObject(flipStub);
      const tokenAfter = await runInDurableObject(flipStub, (i: VaultAndWsDo) => i.token);
      expect(tokenAfter).not.toBe(tokenBefore);

      // Mutable id.name getter does not throw Proxy invariant TypeError.
      const dynId = preNs.idFromName("stable-name");
      let nameCalls = 0;
      Object.defineProperty(dynId, "name", {
        get() {
          nameCalls += 1;
          return `dynamic-${nameCalls}`;
        },
        configurable: true,
      });
      const dynStub = postNs.get(dynId);
      expect(dynStub.name).toBe("stable-name");
      expect(dynStub.name).toBe("stable-name");
      expect(nameCalls).toBe(0);

      // --- Part 2 (R5-C1-2): post-accept prototype-strip teardown & shadowed readyState rejection ---
      // Produce genuinely disposed sockets via public disposer namespaces (zero private imports).
      const disposedPrePair = new WebSocketPair();
      await runInDurableObject(disposerPreNs.getByName("d1"), (_i: VaultAndWsDo, state) => {
        state.acceptWebSocket(disposedPrePair[1]);
      });
      await disposerPreNs.disposeAll();
      expect(disposedPrePair[1].readyState).toBe(3);
      Object.defineProperty(disposedPrePair[1], "readyState", { value: 1, configurable: true });

      const disposedPostPair = new reloadedIndex.WebSocketPair();
      await reloadedIndex.runInDurableObject(
        disposerPostNs.getByName("d2"),
        (_i: VaultAndWsDo, state) => {
          state.acceptWebSocket(disposedPostPair[1]);
        },
      );
      await disposerPostNs.disposeAll();
      expect(disposedPostPair[1].readyState).toBe(3);
      Object.defineProperty(disposedPostPair[1], "readyState", { value: 1, configurable: true });

      for (const [label, targetNs, PairCtor, evictFn, stateGet] of [
        ["same", preNs, WebSocketPair, evictDurableObject, preReadyStateGet],
        [
          "cross",
          postNs,
          reloadedIndex.WebSocketPair,
          reloadedIndex.evictDurableObject,
          postReadyStateGet,
        ],
      ] as const) {
        const wsStub = targetNs.getByName(`ws-${label}`);

        // Disposed sockets with shadowed readyState: 1 are rejected with TypeError (not generic accept Error).
        await runInDurableObject(wsStub, (_i: VaultAndWsDo, state) => {
          expect(() => state.acceptWebSocket(disposedPrePair[1])).toThrow(
            new TypeError("Cannot accept a closed WebSocket."),
          );
          expect(() => state.acceptWebSocket(disposedPostPair[1])).toThrow(
            new TypeError("Cannot accept a closed WebSocket."),
          );
          expect(state.getWebSockets()).toEqual([]);
        });

        // Post-accept prototype-strip still closes peer on evictDurableObject({ webSockets: "close" }).
        const evictPair = new PairCtor();
        const evictCloses: Array<{ code: number; wasClean: boolean }> = [];
        evictPair[0].accept();
        evictPair[0].addEventListener("close", (ev) => {
          const ce = ev as CloseEvent;
          evictCloses.push({ code: ce.code, wasClean: ce.wasClean });
        });
        await runInDurableObject(wsStub, (_i: VaultAndWsDo, state) => {
          state.acceptWebSocket(evictPair[1], ["strip-evict"]);
          Object.setPrototypeOf(evictPair[1], null);
        });
        await evictFn(wsStub, { webSockets: "close" });
        await new Promise((r) => setTimeout(r, 20));
        expect(evictCloses).toEqual([{ code: 1006, wasClean: false }]);
        expect(evictPair[0].readyState).toBe(3);

        // Post-accept prototype-strip still disposes accepted socket on disposeAll().
        const disposePair = new PairCtor();
        await runInDurableObject(wsStub, (_i: VaultAndWsDo, state) => {
          state.acceptWebSocket(disposePair[1], ["strip-dispose"]);
          Object.setPrototypeOf(disposePair[1], null);
        });
        await targetNs.disposeAll();
        expect(stateGet.call(disposePair[1])).toBe(3);
      }
    } finally {
      await preNs.disposeAll();
      await postNs.disposeAll();
      await disposerPreNs.disposeAll();
      await disposerPostNs.disposeAll();
    }
  });
});
