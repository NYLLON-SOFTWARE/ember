import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NodeDurableObjectNamespace,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
  setNamespaceExecutionWrapper,
} from "../durable-object.ts";
import {
  DurableObject,
  drainWaitUntil,
  resetWaitUntil,
  setWaitUntilHandler,
  waitUntil,
} from "../runtime-shim.ts";
import type {
  D1Migration,
  NodeDurableObjectId,
  NodeDurableObjectState,
  NodeHostEnv,
  NodeWebSocketLike,
  WebSocketPairLike,
  WebSocketRequestResponsePairLike,
  WorkerModule,
} from "../types.ts";
import { NodeWebSocket } from "../websockets.ts";
import * as testShim from "./cloudflare-test.ts";
import * as workersShim from "./cloudflare-workers.ts";
import { VIRTUAL_CONFIG_ID, nodeHostVitestPlugin } from "./plugin.ts";
import { disposeVitestRuntime, getVitestHost, initializeVitestRuntime } from "./runtime.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const WORKER_MIGRATIONS_DIR = path.join(REPO_ROOT, "apps/worker/migrations");
const WORKER_HTML_PATH = path.join(REPO_ROOT, "apps/web/public/404.html");

async function listNodeHostTmpDirs(): Promise<string[]> {
  const entries = await readdir(os.tmpdir());
  return entries.filter((entry) => entry.startsWith("ember-node-host-search-")).sort();
}

function parseDefaultStringExport(code: string): string {
  const match = /export\s+default\s+([\s\S]+?);?\s*$/.exec(code.trim());
  if (!match?.[1]) {
    throw new Error(`Expected ESM default string export, got: ${code.slice(0, 120)}`);
  }
  return JSON.parse(match[1]) as string;
}

class MiniDo extends DurableObject<NodeHostEnv> {
  alarmRan = 0;
  receivedMessages: string[] = [];

  override fetch(request: Request): Response {
    const url = new URL(request.url);
    if (url.pathname === "/flag") {
      return new Response(String(this.env["DYNAMIC_FLAG"] ?? "unset"));
    }
    return new Response("do-ok");
  }

  override alarm(): void {
    this.alarmRan += 1;
  }

  override webSocketMessage(ws: NodeWebSocketLike, message: string | ArrayBuffer): void {
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    this.receivedMessages.push(text);
    ws.send(`echo:${text}`);
  }

  override webSocketClose(ws: NodeWebSocketLike, code: number): void {
    ws.close(code === 1005 ? 1000 : code, "Closing");
  }

  readFlag(): string {
    return String(this.env["DYNAMIC_FLAG"] ?? "unset");
  }
}

function createMiniWorkerModule(): WorkerModule {
  return {
    default: {
      fetch(request: Request, env: NodeHostEnv): Response | Promise<Response> {
        const url = new URL(request.url);
        if (url.protocol === "http:") {
          const httpsUrl = new URL(request.url);
          httpsUrl.protocol = "https:";
          return new Response(null, {
            status: 301,
            headers: { Location: httpsUrl.toString() },
          });
        }
        if (url.pathname === "/flag") {
          return new Response(String(env["DYNAMIC_FLAG"] ?? "unset"));
        }
        return new Response("worker-ok");
      },
    },
    ChatRoom: MiniDo,
    Workspace: MiniDo,
    SearchIndex: MiniDo,
    PasswordHasher: MiniDo,
    Unfurler: MiniDo,
    AppConnector: MiniDo,
    OutsideAi: MiniDo,
  };
}

afterEach(async () => {
  await disposeVitestRuntime();
  resetWaitUntil();
});

describe("nodeHostVitestPlugin", () => {
  it("works with zero arguments, resolves cloudflare:* and virtual config, and loads bare .sql/.html while ignoring query/hash suffixes", async () => {
    const plugin = nodeHostVitestPlugin();

    expect(plugin.name).toBe("ember-node-host");
    expect(plugin.enforce).toBe("pre");
    expect(typeof plugin.configResolved).toBe("function");
    expect(typeof plugin.resolveId).toBe("function");
    expect(typeof plugin.load).toBe("function");

    const workersId = plugin.resolveId("cloudflare:workers");
    const testId = plugin.resolveId("cloudflare:test");
    const configId = plugin.resolveId(VIRTUAL_CONFIG_ID);
    expect(workersId).toBe(path.resolve(import.meta.dirname, "cloudflare-workers.ts"));
    expect(testId).toBe(path.resolve(import.meta.dirname, "cloudflare-test.ts"));
    expect(workersId).not.toBe(testId);
    expect(configId).toBe(`\0${VIRTUAL_CONFIG_ID}`);
    expect(plugin.resolveId("./local.ts")).toBeNull();
    expect(plugin.resolveId(`${WORKER_MIGRATIONS_DIR}/0001_messages.sql?raw`)).toBeNull();

    const sqlPath = path.join(WORKER_MIGRATIONS_DIR, "0001_messages.sql");
    const expectedSql = await readFile(sqlPath, "utf8");
    const loadedSql = await plugin.load(sqlPath);
    expect(typeof loadedSql).toBe("string");
    expect(parseDefaultStringExport(loadedSql!)).toBe(expectedSql);

    // Also handles /@fs/ prefixed paths produced by Vite outside root.
    const loadedFsSql = await plugin.load(`/@fs/${sqlPath}`);
    expect(parseDefaultStringExport(loadedFsSql!)).toBe(expectedSql);

    const expectedHtml = await readFile(WORKER_HTML_PATH, "utf8");
    const loadedHtml = await plugin.load(WORKER_HTML_PATH);
    expect(parseDefaultStringExport(loadedHtml!)).toBe(expectedHtml);

    // Query suffixes, hash suffixes, unknown virtual IDs, and non-sql/html files return null.
    expect(await plugin.load(`${sqlPath}?raw`)).toBeNull();
    expect(await plugin.load(`${sqlPath}?url`)).toBeNull();
    expect(await plugin.load(`${WORKER_HTML_PATH}#frag`)).toBeNull();
    expect(await plugin.load("\0other-virtual")).toBeNull();
    expect(await plugin.load(path.resolve(import.meta.dirname, "plugin.ts"))).toBeNull();
  });

  it("serializes resolved directory paths and vars in the virtual config module after configResolved", async () => {
    const plugin = nodeHostVitestPlugin({
      workerEntry: "./src/index.ts",
      migrationsDir: "./migrations",
      searchMigrationsDir: "./search-migrations",
      recordedImagesDir: "./test/fixtures/storage",
      vars: { SESSION_SECRET: "cfg-secret", EMBER_MODELS_URL: "" },
    });

    const customRoot = path.join(REPO_ROOT, "apps/worker");
    plugin.configResolved({ root: customRoot });

    const configId = plugin.resolveId(VIRTUAL_CONFIG_ID)!;
    const code = await plugin.load(configId);
    expect(typeof code).toBe("string");

    const match = /export const config = JSON\.parse\(([\s\S]+)\);/.exec(code!.trim());
    expect(match?.[1]).toBeTruthy();
    const parsed = JSON.parse(JSON.parse(match![1]!) as string) as {
      workerEntry: string;
      migrationsDir: string;
      searchMigrationsDir: string;
      recordedImagesDir: string;
      vars: Record<string, unknown>;
    };
    expect(parsed.workerEntry).toBe(path.join(customRoot, "src/index.ts"));
    expect(parsed.migrationsDir).toBe(path.join(customRoot, "migrations"));
    expect(parsed.searchMigrationsDir).toBe(path.join(customRoot, "search-migrations"));
    expect(parsed.recordedImagesDir).toBe(path.join(customRoot, "test/fixtures/storage"));
    expect(parsed.vars).toEqual({ SESSION_SECRET: "cfg-secret", EMBER_MODELS_URL: "" });
  });
});

describe("cloudflare:workers & cloudflare:test shims and Vitest runtime lifecycle", () => {
  it("exposes identical live env reference and non-null exports before initialization without leaking temp dirs", async () => {
    const beforeTmp = new Set(await listNodeHostTmpDirs());

    expect(getVitestHost()).toBeNull();
    expect(typeof workersShim.DurableObject).toBe("function");
    expect(typeof workersShim.waitUntil).toBe("function");
    expect("env" in workersShim).toBe(true);
    expect("exports" in workersShim).toBe(true);
    expect("env" in testShim).toBe(true);

    expect(typeof workersShim.env).toBe("object");
    expect(workersShim.env).not.toBeNull();
    expect(testShim.env).toBe(workersShim.env);
    expect(Object.keys(workersShim.env)).toEqual([]);
    expect({ ...workersShim.env }).toEqual({});

    expect(typeof workersShim.exports).toBe("object");
    expect(workersShim.exports).not.toBeNull();
    expect(typeof workersShim.exports.default.fetch).toBe("function");

    expect(typeof testShim.runInDurableObject).toBe("function");
    expect(typeof testShim.evictDurableObject).toBe("function");
    expect(typeof testShim.runDurableObjectAlarm).toBe("function");
    expect(typeof testShim.listDurableObjectIds).toBe("function");
    expect(typeof testShim.applyD1Migrations).toBe("function");
    expect(typeof testShim.reset).toBe("function");

    await expect(testShim.reset()).rejects.toThrow(/not initialized/i);
    expect(() => {
      (workersShim.env as Record<string, unknown>)["BAD"] = "1";
    }).toThrow(/not initialized/i);
    expect(() => workersShim.exports.default.fetch("https://ember.test/")).toThrow(
      /not initialized/i,
    );

    const afterTmp = (await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d));
    expect(afterTmp).toEqual([]);
  });

  it("initializes, forwards live env Proxy spreads/mutations, runs DO controls & reset(), and cleans up temp dirs on dispose", async () => {
    const beforeTmp = new Set(await listNodeHostTmpDirs());
    const mainMigrations: D1Migration[] = [
      {
        name: "0001_items.sql",
        queries: ["CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)"],
      },
    ];
    const searchMigrations: D1Migration[] = [
      {
        name: "0001_search.sql",
        queries: ["CREATE TABLE search_items (id TEXT PRIMARY KEY, body TEXT NOT NULL)"],
      },
    ];

    const host = await initializeVitestRuntime({
      workerModule: createMiniWorkerModule(),
      migrations: mainMigrations,
      searchMigrations,
      recordedImages: { "sample.bin": Buffer.from("abc").toString("base64") },
      vars: { SESSION_SECRET: "unit-secret", EMBER_MODELS_URL: "" },
    });

    expect(getVitestHost()).toBe(host);
    expect(testShim.env).toBe(workersShim.env);
    expect(workersShim.env.STORAGE_BACKEND).toBe("d1");
    expect(workersShim.env.SESSION_SECRET).toBe("unit-secret");
    expect(workersShim.env.EMBER_MODELS_URL).toBe("");
    expect("DISABLE_SSL" in workersShim.env).toBe(false);
    expect("HOST" in workersShim.env).toBe(false);
    expect(typeof workersShim.env.IMAGES?.input).toBe("function");
    expect(typeof workersShim.env.EMAIL?.send).toBe("function");
    expect(workersShim.env["TEST_MIGRATIONS"]).toEqual(mainMigrations);
    expect(workersShim.env["TEST_SEARCH_MIGRATIONS"]).toEqual(searchMigrations);
    expect(workersShim.env["TEST_RECORDED_IMAGES"]).toEqual({
      "sample.bin": Buffer.from("abc").toString("base64"),
    });

    // Spread & mutation forwarding through the live env Proxy.
    const spread = { ...workersShim.env, EMAIL: undefined };
    expect(spread.SESSION_SECRET).toBe("unit-secret");
    expect(spread.EMAIL).toBeUndefined();
    expect(workersShim.env.EMAIL).toBeDefined();

    (workersShim.env as Record<string, unknown>)["DYNAMIC_FLAG"] = "enabled";
    expect(host.env["DYNAMIC_FLAG"]).toBe("enabled");
    const { fetch: detachedFetch } = workersShim.exports.default;
    expect(await (await detachedFetch("https://ember.test/flag")).text()).toBe("enabled");

    // Non-following HTTPS redirect check.
    const redir = await detachedFetch("http://ember.test/");
    expect(redir.status).toBe(301);
    expect(redir.headers.get("location")).toBe("https://ember.test/");

    // DO controls route through the active host and observe live env mutations.
    const wsStub = workersShim.env.WORKSPACE.getByName("main");
    const flagFromDo = await testShim.runInDurableObject(wsStub, (instance: MiniDo) =>
      instance.readFlag(),
    );
    expect(flagFromDo).toBe("enabled");

    delete (workersShim.env as Record<string, unknown>)["DYNAMIC_FLAG"];
    expect("DYNAMIC_FLAG" in host.env).toBe(false);

    // Non-configurable property definition on the env Proxy must throw without mutating host.env.
    expect(() => {
      Object.defineProperty(workersShim.env, "EXPLICIT_NON_CONFIG", {
        value: 123,
        enumerable: true,
        writable: false,
        configurable: false,
      });
    }).toThrow(TypeError);
    expect("EXPLICIT_NON_CONFIG" in host.env).toBe(false);

    await testShim.runInDurableObject(wsStub, async (_instance: MiniDo, state: NodeDurableObjectState) => {
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await testShim.runDurableObjectAlarm(wsStub)).toBe(true);
    expect(await testShim.listDurableObjectIds(workersShim.env.WORKSPACE)).toHaveLength(1);

    // Seed DB & search DB, then verify reset() wipes state while keeping env identity intact.
    await workersShim.env.DB!.prepare("INSERT INTO items (name) VALUES (?)").bind("one").run();
    await workersShim.env.DB_DRIVER!
      .open("search")
      .run("INSERT INTO search_items (id, body) VALUES (?, ?)", "s1", "hello");
    await testShim.evictDurableObject(wsStub);
    await testShim.reset();

    expect(testShim.env).toBe(workersShim.env);
    expect(await testShim.listDurableObjectIds(workersShim.env.WORKSPACE)).toEqual([]);
    expect((await workersShim.env.DB!.prepare("SELECT * FROM items").all()).results).toEqual([]);
    expect(
      await workersShim.env.DB_DRIVER!.open("search").all("SELECT * FROM search_items"),
    ).toEqual([]);

    // Dispose detaches env and removes owned temp search directory cleanly.
    const duringTmp = (await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d));
    expect(duringTmp.length).toBe(1);

    await disposeVitestRuntime();
    await disposeVitestRuntime(); // idempotent

    expect(getVitestHost()).toBeNull();
    expect(Object.keys(workersShim.env)).toEqual([]);
    const afterTmp = (await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d));
    expect(afterTmp).toEqual([]);
  });

  it("rejects implicit non-configurable Object.defineProperty on new env keys while permitting explicit configurable create/update/delete (C1-2)", async () => {
    const host = await initializeVitestRuntime({
      workerModule: createMiniWorkerModule(),
      migrations: [],
      searchMigrations: [],
      recordedImages: {},
      vars: { SESSION_SECRET: "define-prop-secret" },
    });

    // Omitting `configurable` on a brand-new key defaults to configurable: false in ECMAScript
    // and must be rejected so host.env is never poisoned with undeletable keys.
    expect(() => {
      Object.defineProperty(workersShim.env, "IMPLICIT_NON_CONFIG", {
        value: "locked",
        enumerable: true,
      });
    }).toThrow(TypeError);
    expect("IMPLICIT_NON_CONFIG" in host.env).toBe(false);
    expect(Object.getOwnPropertyDescriptor(workersShim.env, "IMPLICIT_NON_CONFIG")).toBeUndefined();

    // Defining a new key with explicit `configurable: true` succeeds.
    Object.defineProperty(workersShim.env, "EXPLICIT_CONFIG", {
      value: "v1",
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(workersShim.env["EXPLICIT_CONFIG"]).toBe("v1");
    expect(host.env["EXPLICIT_CONFIG"]).toBe("v1");

    // Updating an already-existing configurable key without repeating `configurable` preserves configurable: true.
    Object.defineProperty(workersShim.env, "EXPLICIT_CONFIG", {
      value: "v2",
    });
    expect(workersShim.env["EXPLICIT_CONFIG"]).toBe("v2");
    expect(Object.getOwnPropertyDescriptor(host.env, "EXPLICIT_CONFIG")?.configurable).toBe(true);

    // Explicit configurable: false on an existing key is still rejected.
    expect(() => {
      Object.defineProperty(workersShim.env, "EXPLICIT_CONFIG", {
        value: "v3",
        configurable: false,
      });
    }).toThrow(TypeError);
    expect(host.env["EXPLICIT_CONFIG"]).toBe("v2");

    // Key remains cleanly deletable.
    delete (workersShim.env as Record<string, unknown>)["EXPLICIT_CONFIG"];
    expect("EXPLICIT_CONFIG" in host.env).toBe(false);
  });

  it("preserves active host, live env/exports, and DO controls across vi.resetModules() (C1-1)", async () => {
    const beforeTmp = new Set(await listNodeHostTmpDirs());
    const host = await initializeVitestRuntime({
      workerModule: createMiniWorkerModule(),
      migrations: [],
      searchMigrations: [],
      recordedImages: {},
      vars: { SESSION_SECRET: "reload-secret" },
    });

    const origStub = workersShim.env.WORKSPACE.getByName("reload-room");
    await testShim.runInDurableObject(origStub, async (_inst: MiniDo, state: NodeDurableObjectState) => {
      await state.storage.put("marker", "survived-reset-modules");
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    // Reload all vitest shim modules via vi.resetModules().
    vi.resetModules();
    const reloadedWorkers = await import("./cloudflare-workers.ts");
    const reloadedTest = await import("./cloudflare-test.ts");
    const reloadedRuntime = await import("./runtime.ts");

    expect(reloadedRuntime.getVitestHost()).toBe(host);
    expect(reloadedTest.env).toBe(reloadedWorkers.env);
    expect(reloadedWorkers.env.SESSION_SECRET).toBe("reload-secret");

    (reloadedWorkers.env as Record<string, unknown>)["DYNAMIC_FLAG"] = "reloaded";
    expect(host.env["DYNAMIC_FLAG"]).toBe("reloaded");
    expect(await (await reloadedWorkers.exports.default.fetch("https://ember.test/flag")).text()).toBe(
      "reloaded",
    );

    // Pre-reload DO stub continues working through reloaded cloudflare:test controls.
    const marker = await reloadedTest.runInDurableObject(
      origStub,
      async (_inst: MiniDo, state: NodeDurableObjectState) => state.storage.get<string>("marker"),
    );
    expect(marker).toBe("survived-reset-modules");
    expect(await reloadedTest.runDurableObjectAlarm(origStub)).toBe(true);
    expect(await reloadedTest.listDurableObjectIds(reloadedWorkers.env.WORKSPACE)).toHaveLength(1);
    await reloadedTest.evictDurableObject(origStub);

    await reloadedTest.reset();
    expect(await reloadedTest.listDurableObjectIds(reloadedWorkers.env.WORKSPACE)).toEqual([]);

    await reloadedRuntime.disposeVitestRuntime();
    expect(reloadedRuntime.getVitestHost()).toBeNull();
    expect(getVitestHost()).toBeNull();
    const afterTmp = (await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d));
    expect(afterTmp).toEqual([]);
  });

  it("shares waitUntil handlers, default tracker drain, and reset bidirectionally across vi.resetModules() (R2-C1-1)", async () => {
    // Direction 1: pre-reload setWaitUntilHandler & drainWaitUntil observe reloaded cloudflare:workers.waitUntil.
    const seenByPreReload: Promise<unknown>[] = [];
    const restorePreReload = setWaitUntilHandler((promise) => {
      seenByPreReload.push(promise);
    });

    const p1 = Promise.resolve("pre");
    waitUntil(p1);
    expect(seenByPreReload).toEqual([p1]);

    vi.resetModules();
    const reloadedWorkers = await import("./cloudflare-workers.ts");
    const reloadedShim = await import("../runtime-shim.ts");

    const p2 = Promise.resolve("reloaded");
    reloadedWorkers.waitUntil(p2);
    expect(seenByPreReload).toEqual([p1, p2]);

    // Restore back to default tracker and verify pre-reload drainWaitUntil awaits reloaded waitUntil(pending).
    restorePreReload();
    let resolvePending!: () => void;
    const pending = new Promise<void>((resolve) => {
      resolvePending = resolve;
    });
    reloadedWorkers.waitUntil(pending);

    let drained = false;
    const drainPromise = drainWaitUntil().then(() => {
      drained = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(drained).toBe(false);

    resolvePending();
    await drainPromise;
    expect(drained).toBe(true);

    // Pre-reload resetWaitUntil() unblocks reloaded drainWaitUntil() as well.
    reloadedWorkers.waitUntil(new Promise<void>(() => {}));
    const reloadedDrain = reloadedShim.drainWaitUntil();
    resetWaitUntil();
    await reloadedDrain;

    // Direction 2: static pre-reload workersShim.waitUntil reaches post-reload host & handler after vi.resetModules() + initializeVitestRuntime().
    vi.resetModules();
    const reloadedRuntime2 = await import("./runtime.ts");
    const reloadedShim2 = await import("../runtime-shim.ts");

    await reloadedRuntime2.initializeVitestRuntime({
      workerModule: createMiniWorkerModule(),
      migrations: [],
      searchMigrations: [],
      recordedImages: {},
      vars: { SESSION_SECRET: "r2-c1-1-secret" },
    });

    const seenByPostReload: Promise<unknown>[] = [];
    const restorePostReload = reloadedShim2.setWaitUntilHandler((promise) => {
      seenByPostReload.push(promise);
    });
    try {
      const p3 = Promise.resolve("static-to-reloaded-workers");
      const p4 = Promise.resolve("static-to-reloaded-shim");
      workersShim.waitUntil(p3);
      waitUntil(p4);
      expect(seenByPostReload).toEqual([p3, p4]);
    } finally {
      restorePostReload();
      await reloadedRuntime2.disposeVitestRuntime();
    }
  });

  it("accepts post-vi.resetModules() + installGlobals() WebSocketPair in active host DO hibernation, auto-response, and eviction/dispose (R2-C1-2)", async () => {
    await initializeVitestRuntime({
      workerModule: createMiniWorkerModule(),
      migrations: [],
      searchMigrations: [],
      recordedImages: {},
      vars: { SESSION_SECRET: "r2-c1-2-secret" },
    });

    vi.resetModules();
    const reloadedGlobals = await import("../globals.ts");
    const reloadedTest = await import("./cloudflare-test.ts");
    reloadedGlobals.installGlobals();

    const g = globalThis as unknown as {
      WebSocketPair: new () => WebSocketPairLike;
      WebSocketRequestResponsePair: new (
        request: string,
        response: string,
      ) => WebSocketRequestResponsePairLike;
    };

    const pair = new g.WebSocketPair();
    expect(pair[1] instanceof NodeWebSocket).toBe(false);

    const stub = reloadedTest.env.WORKSPACE.getByName("r2-c1-2-room");
    await reloadedTest.runInDurableObject(stub, (_inst: MiniDo, state: NodeDurableObjectState) => {
      state.setWebSocketAutoResponse(new g.WebSocketRequestResponsePair("ping", "pong"));
      state.acceptWebSocket(pair[1], ["reloaded-ws"]);
    });

    const received: string[] = [];
    const waitForMessage = (): Promise<string> =>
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

    // 1. Auto-response works on cross-reload WebSocketPair.
    const pong1 = waitForMessage();
    pair[0].send("ping");
    expect(await pong1).toBe("pong");

    const autoTs = await reloadedTest.runInDurableObject(
      stub,
      (_inst: MiniDo, state: NodeDurableObjectState) => ({
        ts: state.getWebSocketAutoResponseTimestamp(pair[1]),
        tags: state.getTags(pair[1]),
      }),
    );
    expect(autoTs.ts).toBeInstanceOf(Date);
    expect(autoTs.tags).toEqual(["reloaded-ws"]);

    // 2. Non-auto-response message wakes DO webSocketMessage and echoes back.
    const echo1 = waitForMessage();
    pair[0].send("hello-cross-reload");
    expect(await echo1).toBe("echo:hello-cross-reload");

    // 3. Evicting DO while keeping sockets preserves hibernation auto-response.
    await reloadedTest.evictDurableObject(stub);
    const pong2 = waitForMessage();
    pair[0].send("ping");
    expect(await pong2).toBe("pong");
    expect(received).toEqual(["pong", "echo:hello-cross-reload", "pong"]);

    // 4. Evicting DO with webSockets: "close" closes the cross-reload socket cleanly.
    await reloadedTest.evictDurableObject(stub, { webSockets: "close" });
    const closeEv = await closedPromise;
    expect(closeEv.code).toBe(1006);
    expect(closeEv.wasClean).toBe(false);
    expect(pair[0].readyState).toBe(3);

    // 5. A second cross-reload WebSocketPair accepted on the DO disposes cleanly on disposeVitestRuntime().
    const pair2 = new g.WebSocketPair();
    expect(pair2[1] instanceof NodeWebSocket).toBe(false);
    await reloadedTest.runInDurableObject(stub, (_inst: MiniDo, state: NodeDurableObjectState) => {
      state.acceptWebSocket(pair2[1]);
    });
    await disposeVitestRuntime();
    expect(pair2[1].readyState).toBe(3);
  });

  it("serializes concurrent initializeVitestRuntime() and disposeVitestRuntime() with zero leaked hosts or temp dirs (C1-1)", async () => {
    const beforeTmp = new Set(await listNodeHostTmpDirs());
    const opts = {
      workerModule: createMiniWorkerModule(),
      migrations: [] as D1Migration[],
      searchMigrations: [] as D1Migration[],
      recordedImages: {},
    };

    // 1. Overlapping initializeVitestRuntime() calls must dispose superseded host and leave only the winner.
    const [h1, h2] = await Promise.all([
      initializeVitestRuntime({ ...opts, vars: { SESSION_SECRET: "first" } }),
      initializeVitestRuntime({ ...opts, vars: { SESSION_SECRET: "second" } }),
    ]);

    expect(getVitestHost()).toBe(h2);
    expect(workersShim.env.SESSION_SECRET).toBe("second");
    await expect(h1.fetch("https://ember.test/")).rejects.toThrow(/disposed/i);
    expect((await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d))).toHaveLength(1);

    await disposeVitestRuntime();
    expect(getVitestHost()).toBeNull();
    expect((await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d))).toEqual([]);

    // 2. disposeVitestRuntime() racing an in-flight initializeVitestRuntime() must leave zero live hosts/dirs.
    const inflight = initializeVitestRuntime({ ...opts, vars: { SESSION_SECRET: "raced" } });
    await disposeVitestRuntime();
    const superseded = await inflight;

    expect(getVitestHost()).toBeNull();
    await expect(superseded.fetch("https://ember.test/")).rejects.toThrow(/disposed/i);
    expect((await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d))).toEqual([]);
  });

  it("isolates search bridge temp dirs under ember-node-host-search- away from e2e and m2 prefixes (C2-4)", async () => {
    const e2eSibling = await mkdtemp(path.join(os.tmpdir(), "ember-node-host-e2e-probe-"));
    const m2Sibling = await mkdtemp(path.join(os.tmpdir(), "ember-node-host-m2-probe-"));
    try {
      const beforeTmp = new Set(await listNodeHostTmpDirs());
      expect(beforeTmp.has(path.basename(e2eSibling))).toBe(false);
      expect(beforeTmp.has(path.basename(m2Sibling))).toBe(false);

      await initializeVitestRuntime({
        workerModule: createMiniWorkerModule(),
        migrations: [],
        searchMigrations: [],
        recordedImages: {},
      });

      const duringTmp = (await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d));
      expect(duringTmp).toHaveLength(1);
      expect(duringTmp[0]?.startsWith("ember-node-host-search-")).toBe(true);

      await disposeVitestRuntime();
      const afterTmp = (await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d));
      expect(afterTmp).toEqual([]);
    } finally {
      await rm(e2eSibling, { recursive: true, force: true });
      await rm(m2Sibling, { recursive: true, force: true });
    }
  });

  it("shares DO registries, NodeDurableObjectId brand/identity, protocol symbols, and heldInputGates across vi.resetModules() while rejecting forged IDs (R3-C1-1)", async () => {
    const events: string[] = [];
    let releaseGateA!: () => void;
    const gateAPromise = new Promise<void>((resolve) => {
      releaseGateA = resolve;
    });

    let peerStubForGate: { scheduleAlarm(): Promise<void> } | null = null;

    class PreReloadDo extends DurableObject<unknown> {
      alarmCount = 0;
      evictedCheck = 1;
      async pingFromPeer(): Promise<string> {
        events.push("A:pingFromPeer");
        return "pong-from-A";
      }
      async holdGateAndSchedulePeer(): Promise<void> {
        await this.ctx.blockConcurrencyWhile(async () => {
          events.push("A:gate-entered");
          await peerStubForGate!.scheduleAlarm();
          await gateAPromise;
          events.push("A:gate-exiting");
        });
      }
      override alarm(): void {
        this.alarmCount += 1;
      }
    }

    let postAlarmFinished!: () => void;
    const postAlarmDone = new Promise<void>((resolve) => {
      postAlarmFinished = resolve;
    });

    const preNs = new NodeDurableObjectNamespace({
      name: "SHARED_NS",
      ctor: PreReloadDo,
      getEnv: () => ({}),
    });
    const otherPreNs = new NodeDurableObjectNamespace({
      name: "OTHER_NS",
      ctor: PreReloadDo,
      getEnv: () => ({}),
    });

    const preId = preNs.idFromName("alpha");
    const preStubExisting = preNs.get(preId);
    const preStubLazy = preNs.getByName("lazy-pre");

    // Materialize preStubExisting & arm an alarm BEFORE vi.resetModules().
    await runInDurableObject(preStubExisting, async (inst: PreReloadDo, state) => {
      inst.evictedCheck = 42;
      await state.storage.put("origin", "pre-reload-alpha");
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    // Reload durable-object, index, runtime, and cloudflare:test.
    vi.resetModules();
    const reloadedDo = await import("../durable-object.ts");
    const reloadedIndex = await import("../index.ts");
    const reloadedTest = await import("./cloudflare-test.ts");
    const reloadedRuntime = await import("./runtime.ts");

    try {
      // 1. Cross-reload setNamespaceExecutionWrapper works on pre-reload namespace.
      let wrapperCalls = 0;
      reloadedDo.setNamespaceExecutionWrapper(preNs, (fn) => {
        wrapperCalls += 1;
        return fn();
      });

      // 2. Post-reload barrel & cloudflare:test fallback (getCurrentHost() === null) operate on pre-reload stubs (existing & lazy).
      expect(reloadedRuntime.getVitestHost()).toBeNull();
      const existingVal = await reloadedIndex.runInDurableObject(
        preStubExisting,
        (inst: PreReloadDo) => inst.evictedCheck,
      );
      expect(existingVal).toBe(42);
      expect(wrapperCalls).toBeGreaterThanOrEqual(1);

      const alarmRanPre = await reloadedTest.runDurableObjectAlarm(preStubExisting);
      expect(alarmRanPre).toBe(true);
      expect(
        await reloadedTest.runInDurableObject(preStubExisting, (inst: PreReloadDo) => inst.alarmCount),
      ).toBe(1);

      // Lazily instantiate preStubLazy from reloaded module, arm alarm, then fire from pre-reload control!
      await reloadedTest.runInDurableObject(preStubLazy, async (_inst: PreReloadDo, state) => {
        await state.storage.setAlarm(Date.now() + 60_000);
      });
      expect(await runDurableObjectAlarm(preStubLazy)).toBe(true);
      await reloadedIndex.evictDurableObject(preStubExisting);
      expect(await runInDurableObject(preStubExisting, (inst: PreReloadDo) => inst.evictedCheck)).toBe(
        1,
      );

      // 3. Post-reload namespace & IDs interoperate bidirectionally with pre-reload namespace & controls.
      let targetStubForAlarm: { pingFromPeer(): Promise<string> } | null = null;
      class PostReloadDo extends DurableObject<unknown> {
        alarmCount = 0;
        async scheduleAlarm(): Promise<void> {
          await this.ctx.storage.setAlarm(Date.now() + 10);
        }
        override async alarm(): Promise<void> {
          this.alarmCount += 1;
          events.push("B:alarm-start");
          if (targetStubForAlarm !== null) {
            await targetStubForAlarm.pingFromPeer();
          }
          events.push("B:alarm-end");
          postAlarmFinished();
        }
      }

      const postNs = new reloadedIndex.NodeDurableObjectNamespace({
        name: "SHARED_NS",
        ctor: PostReloadDo,
        getEnv: () => ({}),
      });
      const postId = postNs.idFromName("alpha");
      expect(preId.toString()).toBe(postId.toString());
      expect(preId.equals(postId)).toBe(true);
      expect(postId.equals(preId)).toBe(true);

      // Cross-reload ns.get(id) succeeds for matching namespace & rejects mismatched namespace.
      const stubFromPostUsingPreId = postNs.get(preId);
      const stubFromPreUsingPostId = preNs.get(postId);
      expect(
        await runInDurableObject(stubFromPostUsingPreId, (inst: PostReloadDo) => inst.alarmCount),
      ).toBe(0);
      expect(
        await reloadedIndex.runInDurableObject(
          stubFromPreUsingPostId,
          async (_inst: PreReloadDo, state) => await state.storage.get<string>("origin"),
        ),
      ).toBe("pre-reload-alpha");

      const wrongNsId = otherPreNs.idFromName("alpha");
      expect(postId.equals(wrongNsId)).toBe(false);
      expect(() => postNs.get(wrongNsId)).toThrow(TypeError);

      // Pre-reload setNamespaceExecutionWrapper works on post-reload namespace.
      let preWrapperCalls = 0;
      setNamespaceExecutionWrapper(postNs, (fn) => {
        preWrapperCalls += 1;
        return fn();
      });
      await runInDurableObject(stubFromPostUsingPreId, () => "ok");
      expect(preWrapperCalls).toBeGreaterThanOrEqual(1);

      // 4. All 8 ID forgery vectors are strictly rejected by both pre-reload and post-reload equals() & get().
      const doIdBrandSym = Symbol.for("@ember/node-host/do-id-brand");
      const doIdNsSym = Symbol.for("@ember/node-host/do-id-namespace");
      const strippedPlain = preNs.idFromName("alpha");
      Object.setPrototypeOf(strippedPlain, null);
      const strippedWithOwnBrand = preNs.idFromName("alpha");
      Object.setPrototypeOf(strippedWithOwnBrand, null);
      Object.defineProperty(strippedWithOwnBrand, doIdBrandSym, { value: true });
      const swappedProtoWithBrand = preNs.idFromName("alpha");
      Object.setPrototypeOf(swappedProtoWithBrand, { [doIdBrandSym]: true });

      const forgedIds: unknown[] = [
        { toString: () => preId.toString(), name: "alpha", equals: () => true },
        {
          [doIdBrandSym]: true,
          [doIdNsSym]: "SHARED_NS",
          toString: () => preId.toString(),
          name: "alpha",
          equals: () => true,
        },
        Object.getPrototypeOf(preId),
        Object.create(Object.getPrototypeOf(preId) as object),
        Object.create(preId),
        new Proxy(preId, {}),
        strippedPlain,
        strippedWithOwnBrand,
        swappedProtoWithBrand,
      ];

      for (const forged of forgedIds) {
        expect(preId.equals(forged as NodeDurableObjectId)).toBe(false);
        expect(postId.equals(forged as NodeDurableObjectId)).toBe(false);
        expect(() => preNs.get(forged as NodeDurableObjectId)).toThrow(TypeError);
        expect(() => postNs.get(forged as NodeDurableObjectId)).toThrow(TypeError);
      }

      // 5. Cross-reload heldInputGates isolation: background alarm on post-reload DO B scheduled
      //    inside pre-reload DO A's blockConcurrencyWhile must WAIT for DO A's gate instead of bypassing it.
      const stubA = preNs.getByName("gate-A");
      const stubB = postNs.getByName("gate-B");
      targetStubForAlarm = stubA as unknown as { pingFromPeer(): Promise<string> };
      peerStubForGate = stubB as unknown as { scheduleAlarm(): Promise<void> };

      const gateTask = (
        stubA as unknown as {
          holdGateAndSchedulePeer(): Promise<void>;
        }
      ).holdGateAndSchedulePeer();

      // Wait until B's background alarm has started and attempted to call A.pingFromPeer().
      const deadline = Date.now() + 2_000;
      while (!events.includes("B:alarm-start") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(events).toContain("A:gate-entered");
      expect(events).toContain("B:alarm-start");

      // Give event loop a chance to prove A.pingFromPeer() is blocked behind A's input gate.
      await new Promise((r) => setTimeout(r, 40));
      expect(events).not.toContain("A:pingFromPeer");

      // Release A's gate; now A finishes gate and B's call enters A cleanly in order.
      releaseGateA();
      await Promise.all([gateTask, postAlarmDone]);
      expect(events.indexOf("A:gate-exiting")).toBeLessThan(events.indexOf("A:pingFromPeer"));

      // 6. Cross-reload Vitest runtime host: pre-reload id works on post-reload env.WORKSPACE.get().
      await reloadedRuntime.initializeVitestRuntime({
        workerModule: createMiniWorkerModule(),
        migrations: [],
        searchMigrations: [],
        recordedImages: {},
      });
      const rtPreId = testShim.env.WORKSPACE.idFromName("rt-shared");
      const rtPostId = reloadedTest.env.WORKSPACE.idFromName("rt-shared");
      expect(rtPreId.equals(rtPostId)).toBe(true);
      const rtStub = reloadedTest.env.WORKSPACE.get(rtPreId);
      await runInDurableObject(rtStub, async (_inst: MiniDo, state) => {
        await state.storage.setAlarm(Date.now() + 60_000);
      });
      expect(await reloadedTest.runDurableObjectAlarm(rtStub)).toBe(true);
      expect(await runInDurableObject(rtStub, (inst: MiniDo) => inst.alarmRan)).toBe(1);

      await preNs.disposeAll();
      await otherPreNs.disposeAll();
      await postNs.disposeAll();
    } finally {
      releaseGateA();
      await reloadedRuntime.disposeVitestRuntime();
    }
  });
});
