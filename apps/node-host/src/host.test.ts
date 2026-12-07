import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DurableObject,
  createAssetFetcher,
  createMemoryFileStore,
  createNodeHost,
  createTestEmailSender,
  createTestImageTransformer,
  deserializeDoKvValue,
  drainWaitUntil,
  installGlobals,
  isGlobalsInstalled,
  loadWorkerModule,
  registerWorkerHooks,
  resetWaitUntil,
  setWaitUntilHandler,
  uninstallGlobals,
  waitUntil,
  type DurableObjectStateStore,
  type EmailMessage,
  type EmailSender,
  type FileStore,
  type NodeDbDriver,
  type NodeHost,
  type NodeHostEnv,
  type NodeResponseLike,
  type NodeWebSocketLike,
  type WorkerModule,
} from "./index.ts";

const ROOM_PROTOCOL = 5;
const SETUP_TOKEN = "a".repeat(64);
const RECOVERY_TOKEN = "b".repeat(64);

let workerMod!: WorkerModule;
const activeHosts = new Set<NodeHost>();
const activeTempDirs = new Set<string>();

async function trackHost(host: NodeHost): Promise<NodeHost> {
  activeHosts.add(host);
  return host;
}

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  activeTempDirs.add(dir);
  return dir;
}

async function listNodeHostTmpDirs(): Promise<string[]> {
  const entries = await readdir(os.tmpdir());
  return entries.filter((name) => name.startsWith("ember-node-host-search-"));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 5_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== null && value !== undefined && value !== false) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  if (lastError !== undefined) {
    throw lastError;
  }
  throw new Error(`pollUntil timed out after ${timeoutMs}ms`);
}

function extractSessionCookie(res: Response): string {
  const cookies = res.headers.getSetCookie();
  for (const cookie of cookies) {
    const first = cookie.split(";")[0]?.trim();
    if (first && (first.startsWith("session_token=") || first.startsWith("__Host-session_token="))) {
      return first;
    }
  }
  throw new Error(`Missing session cookie in Set-Cookie: ${JSON.stringify(cookies)}`);
}

async function signInGuest(host: NodeHost, name = "Guest"): Promise<string> {
  const res = await host.fetch("http://127.0.0.1/api/session", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://127.0.0.1",
      "Sec-Fetch-Site": "same-origin",
    },
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  return extractSessionCookie(res);
}

async function createRoom(host: NodeHost, cookie: string, name: string): Promise<string> {
  const res = await host.fetch("http://127.0.0.1/api/rooms", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://127.0.0.1",
      "Sec-Fetch-Site": "same-origin",
      Cookie: cookie,
    },
    body: JSON.stringify({ name, kind: "open" }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { room: { id: string } };
  return body.room.id;
}

interface WsQueue {
  readonly ws: NodeWebSocketLike;
  nextJson(predicate?: (msg: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  nextRaw(timeoutMs?: number): Promise<string>;
}

function acceptInProcessWs(ws: NodeWebSocketLike): WsQueue {
  const queue: string[] = [];
  const waiters: Array<(text: string) => void> = [];

  ws.addEventListener("message", (ev) => {
    const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
    const waiter = waiters.shift();
    if (waiter !== undefined) {
      waiter(text);
    } else {
      queue.push(text);
    }
  });

  ws.accept();

  const nextRaw = (timeoutMs = 5_000): Promise<string> => {
    const buffered = queue.shift();
    if (buffered !== undefined) {
      return Promise.resolve(buffered);
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMessage);
        if (idx >= 0) {
          waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out waiting for WebSocket frame after ${timeoutMs}ms`));
      }, timeoutMs);
      const onMessage = (text: string): void => {
        clearTimeout(timer);
        resolve(text);
      };
      waiters.push(onMessage);
    });
  };

  const nextJson = async (
    predicate?: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 5_000,
  ): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = Math.max(50, deadline - Date.now());
      const raw = await nextRaw(remaining);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!predicate || predicate(parsed)) {
        return parsed;
      }
    }
  };

  return { ws, nextJson, nextRaw };
}

beforeAll(async () => {
  const hadGlobals = isGlobalsInstalled();
  workerMod = await loadWorkerModule();
  if (!hadGlobals) {
    uninstallGlobals();
  }
}, 25_000);

afterEach(async () => {
  for (const host of [...activeHosts]) {
    activeHosts.delete(host);
    await host.dispose();
  }
  for (const dir of [...activeTempDirs]) {
    activeTempDirs.delete(dir);
    await rm(dir, { recursive: true, force: true });
  }
});

describe("loader & registerWorkerHooks", () => {
  it("registers hooks idempotently and bridges DurableObject + waitUntil cleanly across Vitest and native Node ESM", async () => {
    expect(() => {
      registerWorkerHooks();
      registerWorkerHooks();
    }).not.toThrow();

    expect(typeof workerMod.default.fetch).toBe("function");
    const doClasses = [
      workerMod.ChatRoom,
      workerMod.Workspace,
      workerMod.SearchIndex,
      workerMod.PasswordHasher,
      workerMod.Unfurler,
      workerMod.AppConnector,
      workerMod.OutsideAi,
    ];
    for (const DoClass of doClasses) {
      expect(typeof DoClass).toBe("function");
      expect(DoClass.prototype instanceof DurableObject).toBe(true);
    }

    // Verify module-level waitUntil from apps/worker/src/runtime.ts routes to our
    // runtime-shim handler (zero dual-module split-brain under Vitest).
    const captured: Promise<unknown>[] = [];
    const restore = setWaitUntilHandler((p) => {
      captured.push(p);
    });
    try {
      const runtimeUrl = pathToFileURL(
        path.resolve(import.meta.dirname, "../../worker/src/runtime.ts"),
      ).href;
      const vm = await import("node:vm");
      const importNative = vm.runInThisContext("(s) => import(s)", {
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      }) as (s: string) => Promise<{ waitUntil: (p: Promise<unknown>) => void }>;
      const workerRuntime = await importNative(runtimeUrl);
      const marker = Promise.resolve("ok");
      workerRuntime.waitUntil(marker);
      expect(captured).toContain(marker);
    } finally {
      restore();
    }
  });

  it("throws a descriptive error when loading a module missing required Worker exports", async () => {
    const dir = await createTempDir("ember-loader-bad-");
    const badPath = path.join(dir, "bad-worker.mjs");
    await writeFile(badPath, "export default {};\nexport class ChatRoom {}\n", "utf8");

    await expect(loadWorkerModule(badPath)).rejects.toThrow(/missing required export\(s\)/i);
  });
});

describe("createNodeHost", () => {
  it("honors installGlobals: false, keeps concurrent out-of-order hosts isolated, and retains process globals across live dispose", async () => {
    uninstallGlobals();
    expect(isGlobalsInstalled()).toBe(false);

    // installGlobals: false must not install globals.
    const noGlobalsHost = await trackHost(
      await createNodeHost({ installGlobals: false, vars: { DISABLE_SSL: "1" } }),
    );
    expect(isGlobalsInstalled()).toBe(false);
    activeHosts.delete(noGlobalsHost);
    await noGlobalsHost.dispose();
    expect(isGlobalsInstalled()).toBe(false);

    // Concurrent hosts with out-of-order disposal stay isolated and keep
    // process-wide Workers globals intact (preventing ReferenceError: scheduler
    // is not defined in unwinding background Worker Couriers).
    const hostA = await trackHost(await createNodeHost({ vars: { DISABLE_SSL: "1" } }));
    const hostB = await trackHost(await createNodeHost({ vars: { DISABLE_SSL: "1" } }));
    expect(isGlobalsInstalled()).toBe(true);

    activeHosts.delete(hostA);
    await hostA.dispose();
    expect(isGlobalsInstalled()).toBe(true);

    const resB = await hostB.fetch("http://127.0.0.1/up.json");
    expect(resB.status).toBe(200);

    activeHosts.delete(hostB);
    await hostB.dispose();
    expect(isGlobalsInstalled()).toBe(true);

    // Explicit uninstallGlobals() restores Node defaults cleanly.
    uninstallGlobals();
    expect(isGlobalsInstalled()).toBe(false);

    // Pre-installed globals also remain installed after host disposal.
    installGlobals();
    try {
      const hostC = await trackHost(await createNodeHost({ vars: { DISABLE_SSL: "1" } }));
      activeHosts.delete(hostC);
      await hostC.dispose();
      expect(isGlobalsInstalled()).toBe(true);
    } finally {
      uninstallGlobals();
    }
  });

  it("rolls back owned temp dirs and globals when createNodeHost fails during startup", async () => {
    uninstallGlobals();
    const beforeTmp = new Set(await listNodeHostTmpDirs());

    await expect(
      createNodeHost({
        syncSearchSqlBridge: true,
        migrations: [{ name: "0001_broken.sql", queries: ["THIS IS NOT VALID SQL"] }],
      }),
    ).rejects.toThrow();

    expect(isGlobalsInstalled()).toBe(false);
    const afterBrokenTmp = (await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d));
    expect(afterBrokenTmp).toEqual([]);

    await expect(
      createNodeHost({
        syncSearchSqlBridge: true,
        searchDatabaseUrl: "libsql://example.invalid",
      }),
    ).rejects.toThrow(TypeError);
    expect(isGlobalsInstalled()).toBe(false);
  });

  it("wires default bindings and serves /up, /up.json, and /api/health", async () => {
    const host = await trackHost(
      await createNodeHost({
        vars: {
          EMBER_RECOVERY_TOKEN: RECOVERY_TOKEN,
          DISABLE_SSL: "1",
        },
      }),
    );

    expect(host.env.STORAGE_BACKEND).toBe("d1");
    expect(typeof host.env.SESSION_SECRET).toBe("string");
    expect(host.env.SESSION_SECRET.length).toBeGreaterThanOrEqual(32);
    expect(host.env.DB).toBeDefined();
    expect(host.env.DB_DRIVER).toBeDefined();
    expect(host.env.FILES).toBeDefined();
    expect(host.env.ASSETS).toBeDefined();
    expect(host.env.IMAGES).toBeUndefined();
    expect(host.env.EMAIL).toBeUndefined();
    expect(host.env.HOST).toBeUndefined();
    expect(host.env.DIRECT_UPLOADS).toBeUndefined();

    const upRes = await host.fetch("http://127.0.0.1/up");
    expect(upRes.status).toBe(200);
    await upRes.text();

    const upJsonRes = await host.fetch("http://127.0.0.1/up.json");
    expect(upJsonRes.status).toBe(200);
    expect(await upJsonRes.json()).toMatchObject({ status: "up" });

    const unauthHealth = await host.fetch("http://127.0.0.1/api/health");
    expect(unauthHealth.status).toBe(200);
    expect(await unauthHealth.json()).toEqual({ ok: true });

    const authHealth = await host.fetch("http://127.0.0.1/api/health", {
      headers: { Authorization: `Bearer ${RECOVERY_TOKEN}` },
    });
    expect(authHealth.status).toBe(200);
    const detail = (await authHealth.json()) as {
      ok: boolean;
      storage: string;
      files: { on: boolean };
    };
    expect(detail.ok).toBe(true);
    expect(detail.storage).toBe("d1");
    expect(detail.files.on).toBe(true);

    const noSecretHost = await trackHost(
      await createNodeHost({
        vars: { SESSION_SECRET: "", DISABLE_SSL: "1" },
      }),
    );
    const badHealth = await noSecretHost.fetch("http://127.0.0.1/api/health");
    expect(badHealth.status).toBe(503);
    await badHealth.text();
  }, 20_000);

  it("executes first_run setup (PasswordHasher + Workspace), bootstrap, and optional HOST metadata", async () => {
    const hostInfo = {
      name: "Local Node",
      customDomainSteps: "generic" as const,
      huddlesOnboarding: false,
    };

    const host = await trackHost(
      await createNodeHost({
        host: hostInfo,
        vars: {
          EMBER_SETUP_TOKEN: SETUP_TOKEN,
          DISABLE_SSL: "1",
        },
      }),
    );

    const setupRes = await host.fetch("http://127.0.0.1/api/first_run", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${SETUP_TOKEN}`,
        Origin: "http://127.0.0.1",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({
        name: "Alice",
        emailAddress: "alice@example.com",
        password: "correct-horse-battery-staple",
      }),
    });
    expect(setupRes.status).toBe(201);
    const cookie = extractSessionCookie(setupRes);
    await setupRes.text();

    const bootRes = await host.fetch("http://127.0.0.1/api/bootstrap", {
      headers: { Cookie: cookie },
    });
    expect(bootRes.status).toBe(200);
    const boot = (await bootRes.json()) as {
      setup: string;
      user: { name: string };
      host?: Record<string, unknown>;
    };
    expect(boot.setup).toBe("complete");
    expect(boot.user.name).toBe("Alice");
    expect(boot.host).toEqual(hostInfo);

    const workspaceIds = await host.listDurableObjectIds(host.env.WORKSPACE);
    const hasherIds = await host.listDurableObjectIds(host.env.PASSWORD_HASHER);
    expect(workspaceIds.length).toBeGreaterThanOrEqual(1);
    expect(hasherIds.length).toBeGreaterThanOrEqual(1);

    // Without options.host, /api/bootstrap must omit the "host" property.
    const hostWithoutInfo = await trackHost(
      await createNodeHost({ vars: { DISABLE_SSL: "1" } }),
    );
    const plainBootRes = await hostWithoutInfo.fetch("http://127.0.0.1/api/bootstrap");
    expect(plainBootRes.status).toBe(200);
    const plainBoot = (await plainBootRes.json()) as Record<string, unknown>;
    expect("host" in plainBoot).toBe(false);
  }, 20_000);

  it("supports in-process Room WebSocket, hibernation eviction, auto-response ping/pong, and alarms", async () => {
    const host = await trackHost(
      await createNodeHost({
        vars: {
          EMBER_GUEST_SIGN_IN: "true",
          DISABLE_SSL: "1",
        },
      }),
    );

    const cookie = await signInGuest(host, "Bob");
    const roomId = await createRoom(host, cookie, "General");

    const upgradeRes = (await host.fetch(
      `http://127.0.0.1/api/rooms/${roomId}/socket?visible=1&protocol=${ROOM_PROTOCOL}`,
      {
        headers: {
          Upgrade: "websocket",
          Origin: "http://127.0.0.1",
          Cookie: cookie,
        },
      },
    )) as NodeResponseLike;
    expect(upgradeRes.status).toBe(101);
    expect(upgradeRes.webSocket).not.toBeNull();

    const roomWs = acceptInProcessWs(upgradeRes.webSocket!);
    const welcome = await roomWs.nextJson((m) => m["type"] === "welcome");
    expect(welcome["type"]).toBe("welcome");

    roomWs.ws.send(
      JSON.stringify({
        type: "message.create",
        clientMessageId: "m1",
        body: "<p>Hello from NodeHost</p>",
      }),
    );
    const created = await roomWs.nextJson((m) => m["type"] === "message.created");
    expect(created["type"]).toBe("message.created");

    // Evict ChatRoom DO while socket stays hibernated; ping auto-response still replies.
    const roomStub = host.env.CHAT_ROOM.getByName(roomId);
    await host.evictDurableObject(roomStub);

    roomWs.ws.send('{"type":"ping"}');
    const pong = await roomWs.nextRaw();
    expect(pong).toBe('{"type":"pong"}');

    // Schedule a future message and fire the DO alarm deterministically.
    const futureIso = new Date(Date.now() + 60_000).toISOString();
    roomWs.ws.send(
      JSON.stringify({
        type: "message.schedule",
        clientMessageId: "sched-1",
        body: "<p>Scheduled delivery</p>",
        sendAt: futureIso,
      }),
    );
    const scheduled = await roomWs.nextJson(
      (m) => m["type"] === "scheduled" && Array.isArray(m["messages"]) && m["messages"].length === 1,
    );
    expect(scheduled["type"]).toBe("scheduled");

    const alarmRan = await host.runDurableObjectAlarm(roomStub);
    expect(alarmRan).toBe(true);

    roomWs.ws.close(1000, "done");
  }, 20_000);

  it("bridges SearchIndex sync SQL via auto-temp WAL file and deletes temp dir on dispose", async () => {
    const beforeTmp = new Set(await listNodeHostTmpDirs());

    const host = await trackHost(
      await createNodeHost({
        syncSearchSqlBridge: true,
        vars: {
          EMBER_GUEST_SIGN_IN: "true",
          DISABLE_SSL: "1",
        },
      }),
    );

    const duringTmp = (await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d));
    expect(duringTmp.length).toBe(1);

    // Main DB has room/workspace tables only (zero search_* tables).
    const mainTables = await host.env.DB!.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'search\\_%' ESCAPE '\\'",
    ).all<{ name: string }>();
    expect(mainTables.results).toEqual([]);

    // Search DB via DB_DRIVER and SearchIndex sync state.storage.sql see the exact same search_* tables.
    const driverSearchTables = await host.env.DB_DRIVER!.open("search").all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'search\\_%' ESCAPE '\\' ORDER BY name",
    );
    const searchStub = host.env.SEARCH_INDEX.getByName("search");
    const syncSearchTables = await host.runInDurableObject(searchStub, (_inst, state) =>
      state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'search\\_%' ESCAPE '\\' ORDER BY name",
        )
        .toArray(),
    );
    expect(driverSearchTables.length).toBe(13);
    expect(syncSearchTables).toEqual(driverSearchTables);

    // End-to-end FTS5 search through ChatRoom -> SearchIndex.
    const cookie = await signInGuest(host, "Searcher");
    const roomId = await createRoom(host, cookie, "SearchRoom");
    const upgradeRes = (await host.fetch(
      `http://127.0.0.1/api/rooms/${roomId}/socket?visible=1&protocol=${ROOM_PROTOCOL}`,
      {
        headers: { Upgrade: "websocket", Origin: "http://127.0.0.1", Cookie: cookie },
      },
    )) as NodeResponseLike;
    const roomWs = acceptInProcessWs(upgradeRes.webSocket!);
    await roomWs.nextJson((m) => m["type"] === "welcome");

    roomWs.ws.send(
      JSON.stringify({
        type: "message.create",
        clientMessageId: "s1",
        body: "<p>quasar nebula telescope</p>",
      }),
    );
    await roomWs.nextJson((m) => m["type"] === "message.created");
    roomWs.ws.close(1000, "done");

    const hits = await pollUntil(async () => {
      const res = await host.fetch("http://127.0.0.1/api/searches?q=quasar", {
        headers: { Cookie: cookie },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { matches: Array<{ body: string }> };
      return body.matches.length > 0 ? body.matches : null;
    });
    expect(hits.length).toBeGreaterThanOrEqual(1);

    activeHosts.delete(host);
    await host.dispose();

    const afterTmp = (await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d));
    expect(afterTmp).toEqual([]);
  }, 20_000);

  it("instantiates Unfurler, AppConnector, and handles OutsideAi Request/Response RPC", async () => {
    const host = await trackHost(
      await createNodeHost({ vars: { DISABLE_SSL: "1" } }),
    );

    const isUnfurler = await host.runInDurableObject(
      host.env.UNFURLER.getByName("unfurl-1"),
      (instance) => instance instanceof workerMod.Unfurler,
    );
    expect(isUnfurler).toBe(true);

    const isConnector = await host.runInDurableObject(
      host.env.APP_CONNECTOR.getByName("connector-1"),
      (instance) => instance instanceof workerMod.AppConnector,
    );
    expect(isConnector).toBe(true);

    const mcpReq = new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "node-host-test", version: "1.0.0" },
        },
      }),
    });

    const outsideStub = host.env.OUTSIDE_AI.get(host.env.OUTSIDE_AI.newUniqueId()) as unknown as {
      answer(request: Request, access: { userId: string; scopes: string[] }): Promise<Response>;
    };
    const mcpRes = await outsideStub.answer(mcpReq, { userId: "1", scopes: ["read"] });
    expect(mcpRes.status).toBe(200);
    const mcpText = await mcpRes.text();
    expect(mcpText).toContain("ember");
  }, 20_000);

  it("supports string, URL, Request, and detached host.exports.default.fetch without auto-following redirects", async () => {
    const host = await trackHost(await createNodeHost());

    const { fetch: detachedFetch } = host.exports.default;
    const r1 = await detachedFetch("http://ember.test/");
    expect(r1.status).toBe(301);
    expect(r1.headers.get("Location")).toBe("https://ember.test/");

    const r2 = await host.fetch(new URL("http://ember.test/"));
    expect(r2.status).toBe(301);
    expect(r2.headers.get("Location")).toBe("https://ember.test/");

    const r3 = await host.fetch(new Request("http://ember.test/"));
    expect(r3.status).toBe(301);
    expect(r3.headers.get("Location")).toBe("https://ember.test/");
  });

  it("honors explicit undefined vars overrides and typed binding options", async () => {
    const filesDir = await createTempDir("ember-files-dir-");
    const assetsDir = await createTempDir("ember-assets-dir-");
    await writeFile(path.join(assetsDir, "robots.txt"), "User-agent: *\n", "utf8");

    const noFilesHost = await trackHost(
      await createNodeHost({
        vars: {
          FILES: undefined,
          EMBER_RECOVERY_TOKEN: RECOVERY_TOKEN,
          DISABLE_SSL: "1",
        },
      }),
    );
    expect(noFilesHost.env.FILES).toBeUndefined();
    const healthRes = await noFilesHost.fetch("http://127.0.0.1/api/health", {
      headers: { Authorization: `Bearer ${RECOVERY_TOKEN}` },
    });
    const health = (await healthRes.json()) as { files: { on: boolean } };
    expect(health.files.on).toBe(false);

    const images = createTestImageTransformer();
    const email = createTestEmailSender();
    const customAssets = createAssetFetcher({ dir: assetsDir });
    const typedHost = await trackHost(
      await createNodeHost({
        filesDir,
        assets: customAssets,
        images,
        email,
        vars: { DISABLE_SSL: "1" },
      }),
    );
    expect(typedHost.env.IMAGES).toBe(images);
    expect(typedHost.env.EMAIL).toBe(email);
    expect(typedHost.env.ASSETS).toBe(customAssets);
    const robots = await typedHost.env.ASSETS.fetch("http://127.0.0.1/robots.txt");
    expect(robots.status).toBe(200);
    expect(await robots.text()).toBe("User-agent: *\n");
  });

  it("wipes DB, search DB, DO state/IDs, caller FILES/EMAIL, and closes hibernated WebSockets on reset()", async () => {
    const files = createMemoryFileStore();
    const email = createTestEmailSender();

    const host = await trackHost(
      await createNodeHost({
        syncSearchSqlBridge: true,
        files,
        email,
        vars: {
          EMBER_GUEST_SIGN_IN: "true",
          DISABLE_SSL: "1",
        },
      }),
    );

    const cookie = await signInGuest(host, "ResetUser");
    const roomId = await createRoom(host, cookie, "ResetRoom");

    const upgradeRes = (await host.fetch(
      `http://127.0.0.1/api/rooms/${roomId}/socket?visible=1&protocol=${ROOM_PROTOCOL}`,
      {
        headers: { Upgrade: "websocket", Origin: "http://127.0.0.1", Cookie: cookie },
      },
    )) as NodeResponseLike;
    const clientWs = upgradeRes.webSocket!;
    let wsClosed = false;
    clientWs.addEventListener("close", () => {
      wsClosed = true;
    });
    const roomWs = acceptInProcessWs(clientWs);
    await roomWs.nextJson((m) => m["type"] === "welcome");

    await files.put("files/stale.bin", "stale-data");
    await email.send({
      from: "a@example.com",
      to: "b@example.com",
      subject: "hi",
      text: "hello",
      html: "<p>hello</p>",
    });

    const roomStub = host.env.CHAT_ROOM.getByName(roomId);
    await host.runInDurableObject(roomStub, async (_inst, state) => {
      await state.storage.put("custom-key", "custom-val");
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    await host.reset();
    // Allow queued microtask close event on clientWs to flush.
    await sleep(20);

    expect(wsClosed || clientWs.readyState >= 2).toBe(true);
    expect((await files.list()).objects).toEqual([]);
    expect(email.sent).toEqual([]);

    const allNamespaces = [
      host.env.CHAT_ROOM,
      host.env.WORKSPACE,
      host.env.SEARCH_INDEX,
      host.env.PASSWORD_HASHER,
      host.env.UNFURLER,
      host.env.APP_CONNECTOR,
      host.env.OUTSIDE_AI,
    ];
    for (const ns of allNamespaces) {
      expect(await host.listDurableObjectIds(ns)).toEqual([]);
    }

    const users = await host.env.DB!.prepare("SELECT * FROM users").all();
    expect(users.results).toEqual([]);

    const searchRows = await host.env.DB_DRIVER!.open("search").all(
      "SELECT * FROM search_messages",
    );
    expect(searchRows).toEqual([]);

    // Bridged SEARCH_INDEX sync SQL still works after reset.
    const syncRows = await host.runInDurableObject(
      host.env.SEARCH_INDEX.getByName("search"),
      (_inst, state) => state.storage.sql.exec("SELECT * FROM search_messages").toArray(),
    );
    expect(syncRows).toEqual([]);

    const bootRes = await host.fetch("http://127.0.0.1/api/bootstrap");
    const boot = (await bootRes.json()) as { setup: string };
    expect(boot.setup).toBe("pending");
  }, 20_000);

  it("handles idempotent dispose(), rejects post-dispose operations, and suppresses delayed waitUntil rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const host = await trackHost(
        await createNodeHost({ vars: { DISABLE_SSL: "1" } }),
      );

      await host.runInDurableObject(host.env.WORKSPACE.getByName("global"), (_inst, state) => {
        state.waitUntil(
          sleep(30).then(() => host.env.DB_DRIVER!.open("room").run("SELECT 1")),
        );
      });

      activeHosts.delete(host);
      await Promise.all([host.dispose(), host.dispose()]);
      await sleep(80);

      expect(unhandled).toEqual([]);
      await expect(host.fetch("http://127.0.0.1/up.json")).rejects.toThrow(/disposed/i);
      await expect(host.reset()).rejects.toThrow(/disposed/i);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("persists DB, search DB, and DiskFileStore state across dispose() and cold restart", async () => {
    const dir = await createTempDir("ember-host-persist-");
    const dbUrl = pathToFileURL(path.join(dir, "main.db")).href;
    const searchUrl = pathToFileURL(path.join(dir, "search.db")).href;
    const filesDir = path.join(dir, "files");

    const host1 = await trackHost(
      await createNodeHost({
        databaseUrl: dbUrl,
        searchDatabaseUrl: searchUrl,
        filesDir,
        vars: {
          SESSION_SECRET: "persist-test-secret",
          EMBER_GUEST_SIGN_IN: "true",
          DISABLE_SSL: "1",
        },
      }),
    );

    const cookie = await signInGuest(host1, "PersistUser");
    const roomId = await createRoom(host1, cookie, "PersistRoom");

    const upgradeRes = (await host1.fetch(
      `http://127.0.0.1/api/rooms/${roomId}/socket?visible=1&protocol=${ROOM_PROTOCOL}`,
      { headers: { Upgrade: "websocket", Origin: "http://127.0.0.1", Cookie: cookie } },
    )) as NodeResponseLike;
    const ws1 = acceptInProcessWs(upgradeRes.webSocket!);
    await ws1.nextJson((m) => m["type"] === "welcome");
    ws1.ws.send(
      JSON.stringify({
        type: "message.create",
        clientMessageId: "p1",
        body: "<p>persisted-hypernova-message</p>",
      }),
    );
    await ws1.nextJson((m) => m["type"] === "message.created");
    ws1.ws.close(1000, "done");

    await pollUntil(async () => {
      const res = await host1.fetch("http://127.0.0.1/api/searches?q=hypernova", {
        headers: { Cookie: cookie },
      });
      const body = (await res.json()) as { matches: unknown[] };
      return body.matches.length > 0 ? true : null;
    });

    await host1.env.FILES!.put("files/persist.txt", "disk-file-content");

    activeHosts.delete(host1);
    await host1.dispose();

    const host2 = await trackHost(
      await createNodeHost({
        databaseUrl: dbUrl,
        searchDatabaseUrl: searchUrl,
        filesDir,
        vars: {
          SESSION_SECRET: "persist-test-secret",
          EMBER_GUEST_SIGN_IN: "true",
          DISABLE_SSL: "1",
        },
      }),
    );

    const bootRes = await host2.fetch("http://127.0.0.1/api/bootstrap", {
      headers: { Cookie: cookie },
    });
    expect(bootRes.status).toBe(200);
    const boot = (await bootRes.json()) as { user: { name: string } };
    expect(boot.user.name).toBe("PersistUser");

    const searchRes = await host2.fetch("http://127.0.0.1/api/searches?q=hypernova", {
      headers: { Cookie: cookie },
    });
    const searchBody = (await searchRes.json()) as { matches: unknown[] };
    expect(searchBody.matches.length).toBeGreaterThanOrEqual(1);

    const stored = await host2.env.FILES!.get("files/persist.txt");
    expect(stored).not.toBeNull();
    expect(Buffer.from(await stored!.arrayBuffer()).toString("utf8")).toBe("disk-file-content");
  }, 20_000);

  it("handles concurrent startup globals rollback, dual startup failures, installGlobals: false isolation, and pre-installed globals", async () => {
    class StubDo extends DurableObject {}
    const stubWorker: WorkerModule = {
      default: { fetch: () => new Response("ok") },
      ChatRoom: StubDo,
      Workspace: StubDo,
      SearchIndex: StubDo,
      PasswordHasher: StubDo,
      Unfurler: StubDo,
      AppConnector: StubDo,
      OutsideAi: StubDo,
    };

    // 1. Concurrent failing Host A + succeeding Host B from uninstalled globals:
    // Host A's fast rollback must NOT strip globals out from under live Host B.
    uninstallGlobals();
    expect(isGlobalsInstalled()).toBe(false);

    const [resA, resB] = await Promise.allSettled([
      createNodeHost({
        migrations: [{ name: "0001_bad.sql", queries: ["INVALID SQL"] }],
      }),
      createNodeHost({
        vars: { EMBER_GUEST_SIGN_IN: "true", DISABLE_SSL: "1" },
      }),
    ]);

    expect(resA.status).toBe("rejected");
    expect(resB.status).toBe("fulfilled");
    if (resB.status !== "fulfilled") {
      throw new Error("Expected Host B to fulfill");
    }
    const hostB = await trackHost(resB.value);
    expect(isGlobalsInstalled()).toBe(true);

    // Real Ember session creation requires Workers globals (WebSocketRequestResponsePair).
    const sessionRes = await hostB.fetch("http://127.0.0.1/api/session", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ name: "ConcurrentSurvivor" }),
    });
    expect(sessionRes.status).toBe(201);
    await sessionRes.text();

    activeHosts.delete(hostB);
    await hostB.dispose();

    // 2. Two concurrent failing hosts from uninstalled globals roll back cleanly
    // once the entire pending wave fails.
    uninstallGlobals();
    expect(isGlobalsInstalled()).toBe(false);

    const [failFast, failSlow] = await Promise.allSettled([
      createNodeHost({
        migrations: [{ name: "0001_bad.sql", queries: ["INVALID SQL"] }],
      }),
      createNodeHost({
        searchMigrations: [{ name: "0001_bad_search.sql", queries: ["INVALID SQL"] }],
      }),
    ]);
    expect(failFast.status).toBe("rejected");
    expect(failSlow.status).toBe("rejected");
    expect(isGlobalsInstalled()).toBe(false);

    // 3. A live `installGlobals: false` host must NOT block rollback when a
    // subsequent `installGlobals: true` host fails startup.
    const noGlobalsHost = await trackHost(
      await createNodeHost({
        installGlobals: false,
        workerModule: stubWorker,
        autoMigrate: false,
      }),
    );
    expect(isGlobalsInstalled()).toBe(false);

    await expect(
      createNodeHost({
        syncSearchSqlBridge: true,
        searchDatabaseUrl: "https://example.invalid",
      }),
    ).rejects.toThrow(TypeError);
    expect(isGlobalsInstalled()).toBe(false);

    activeHosts.delete(noGlobalsHost);
    await noGlobalsHost.dispose();

    // 4. Caller-pre-installed globals must remain intact when a startup fails.
    installGlobals();
    try {
      await expect(
        createNodeHost({
          migrations: [{ name: "0001_bad.sql", queries: ["INVALID SQL"] }],
        }),
      ).rejects.toThrow();
      expect(isGlobalsInstalled()).toBe(true);
    } finally {
      uninstallGlobals();
    }
  }, 20_000);

  it("handles vars: { FILES: null } and this-bound class FileStore/EmailSender clear() on reset()", async () => {
    // 1. vars: { FILES: null } must not throw during host.reset().
    const nullFilesHost = await trackHost(
      await createNodeHost({
        vars: { FILES: null, DISABLE_SSL: "1" },
        autoMigrate: false,
      }),
    );
    await expect(nullFilesHost.reset()).resolves.toBeUndefined();

    // 2. Class-based FileStore with this-dependent clear() + class-based EmailSender.
    class ClearableClassFileStore implements FileStore {
      private readonly backing = createMemoryFileStore();
      clearedCount = 0;

      get: FileStore["get"] = (key, opts) => this.backing.get(key, opts);
      head: FileStore["head"] = (key) => this.backing.head(key);
      put: FileStore["put"] = (key, value, opts) => this.backing.put(key, value, opts);
      delete: FileStore["delete"] = (keys) => this.backing.delete(keys);
      createMultipartUpload: FileStore["createMultipartUpload"] = (key, opts) =>
        this.backing.createMultipartUpload(key, opts);
      resumeMultipartUpload: FileStore["resumeMultipartUpload"] = (key, id) =>
        this.backing.resumeMultipartUpload(key, id);
      list: FileStore["list"] = (opts) => this.backing.list(opts);

      clear(): void {
        this.clearedCount += 1;
        this.backing.clear();
      }
    }

    class ClassEmailSender implements EmailSender {
      readonly sent: EmailMessage[] = [];
      clearedCount = 0;

      async send(message: EmailMessage): Promise<void> {
        this.sent.push(message);
      }

      clear(): void {
        this.clearedCount += 1;
        this.sent.length = 0;
      }
    }

    const clearableFiles = new ClearableClassFileStore();
    const classEmail = new ClassEmailSender();
    const hostWithClearable = await trackHost(
      await createNodeHost({
        files: clearableFiles,
        email: classEmail,
        autoMigrate: false,
      }),
    );

    await clearableFiles.put("a.txt", "hello");
    await classEmail.send({
      from: "a@example.com",
      to: "b@example.com",
      subject: "s",
      text: "t",
      html: "<p>t</p>",
    });

    await hostWithClearable.reset();
    expect(clearableFiles.clearedCount).toBe(1);
    expect((await clearableFiles.list()).objects).toEqual([]);
    expect(classEmail.clearedCount).toBe(1);
    expect(classEmail.sent).toEqual([]);

    // 3. Class-based FileStore WITHOUT `.clear()` using prototype this-bound list()/delete().
    class ListDeleteOnlyFileStore implements FileStore {
      private readonly backing = createMemoryFileStore();
      deleteCalls = 0;

      get(key: string, opts?: Parameters<FileStore["get"]>[1]) {
        return this.backing.get(key, opts);
      }
      head(key: string) {
        return this.backing.head(key);
      }
      put(
        key: string,
        value: Parameters<FileStore["put"]>[1],
        opts?: Parameters<FileStore["put"]>[2],
      ) {
        return this.backing.put(key, value, opts);
      }
      async delete(keys: string | string[]): Promise<void> {
        this.deleteCalls += 1;
        await this.backing.delete(keys);
      }
      createMultipartUpload(key: string, opts?: Parameters<FileStore["createMultipartUpload"]>[1]) {
        return this.backing.createMultipartUpload(key, opts);
      }
      resumeMultipartUpload(key: string, id: string) {
        return this.backing.resumeMultipartUpload(key, id);
      }
      list(opts?: { prefix?: string }) {
        return this.backing.list(opts);
      }
    }

    const fallbackFiles = new ListDeleteOnlyFileStore();
    const hostWithFallback = await trackHost(
      await createNodeHost({
        files: fallbackFiles,
        autoMigrate: false,
      }),
    );

    await fallbackFiles.put("b.txt", "world");
    await hostWithFallback.reset();
    expect(fallbackFiles.deleteCalls).toBe(1);
    expect((await fallbackFiles.list()).objects).toEqual([]);
  });

  it("preserves caller pre-installed globals after external uninstallGlobals() while a live host is active", async () => {
    class StubDo extends DurableObject {}
    const stubWorker: WorkerModule = {
      default: { fetch: () => new Response("ok") },
      ChatRoom: StubDo,
      Workspace: StubDo,
      SearchIndex: StubDo,
      PasswordHasher: StubDo,
      Unfurler: StubDo,
      AppConnector: StubDo,
      OutsideAi: StubDo,
    };

    uninstallGlobals();
    expect(isGlobalsInstalled()).toBe(false);

    try {
      const liveHost = await trackHost(
        await createNodeHost({
          workerModule: stubWorker,
          autoMigrate: false,
        }),
      );
      expect(isGlobalsInstalled()).toBe(true);

      // External code calls uninstallGlobals() while liveHost is still active.
      uninstallGlobals();
      expect(isGlobalsInstalled()).toBe(false);

      // A failing startup reinstalls globals during its wave and rolls back while
      // liveHost is active (pendingGlobalsHostCount -> 0, activeGlobalsHostCount > 0).
      await expect(
        createNodeHost({
          migrations: [{ name: "0001_bad.sql", queries: ["INVALID SQL"] }],
        }),
      ).rejects.toThrow();
      expect(isGlobalsInstalled()).toBe(true);

      // Dispose liveHost so activeGlobalsHostCount returns to 0.
      activeHosts.delete(liveHost);
      await liveHost.dispose();

      // Caller explicitly pre-installs globals before a subsequent failing startup.
      uninstallGlobals();
      installGlobals();
      expect(isGlobalsInstalled()).toBe(true);

      await expect(
        createNodeHost({
          migrations: [{ name: "0001_bad.sql", queries: ["INVALID SQL"] }],
        }),
      ).rejects.toThrow();

      expect(isGlobalsInstalled()).toBe(true);
    } finally {
      uninstallGlobals();
    }
  });

  it("cancels per-host scheduler.wait timers on reset()/dispose() without cross-host interference and disposes safely under fake timers", async () => {
    const fired: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    class SchedulerDo extends DurableObject<NodeHostEnv> {
      scheduleWait(label: string, ms: number): void {
        const sched = (globalThis as unknown as { scheduler: { wait(delay: number): Promise<void> } })
          .scheduler;
        void sched.wait(ms).then(() => {
          fired.push(label);
        });
      }
    }

    const createSchedWorker = (): WorkerModule => ({
      default: {
        fetch: () => new Response("ok"),
      },
      ChatRoom: SchedulerDo,
      Workspace: SchedulerDo,
      SearchIndex: SchedulerDo,
      PasswordHasher: SchedulerDo,
      Unfurler: SchedulerDo,
      AppConnector: SchedulerDo,
      OutsideAi: SchedulerDo,
    });

    try {
      const hostA = await trackHost(
        await createNodeHost({
          workerModule: createSchedWorker(),
          syncSearchSqlBridge: true,
          autoMigrate: false,
        }),
      );
      const hostB = await trackHost(
        await createNodeHost({
          workerModule: createSchedWorker(),
          autoMigrate: false,
        }),
      );

      // Schedule waits on both hosts; reset hostA before its timer fires.
      await hostA.runInDurableObject(hostA.env.CHAT_ROOM.getByName("r1"), (inst: SchedulerDo) => {
        inst.scheduleWait("a-gen1", 40);
      });
      await hostB.runInDurableObject(hostB.env.CHAT_ROOM.getByName("r1"), (inst: SchedulerDo) => {
        inst.scheduleWait("b-gen1", 40);
      });

      await hostA.reset();

      // New generation on hostA still fires normally; gen1 on hostA stays cancelled; hostB fires normally.
      await hostA.runInDurableObject(hostA.env.CHAT_ROOM.getByName("r1"), (inst: SchedulerDo) => {
        inst.scheduleWait("a-gen2", 40);
      });
      await sleep(100);
      expect(fired).not.toContain("a-gen1");
      expect(fired).toContain("b-gen1");
      expect(fired).toContain("a-gen2");

      // Schedule another timer on hostA and dispose immediately (with fake timers active).
      await hostA.runInDurableObject(hostA.env.CHAT_ROOM.getByName("r1"), (inst: SchedulerDo) => {
        inst.scheduleWait("a-before-dispose", 40);
      });

      vi.useFakeTimers();
      try {
        activeHosts.delete(hostA);
        await hostA.dispose();
      } finally {
        vi.useRealTimers();
      }

      await sleep(100);
      expect(fired).not.toContain("a-before-dispose");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("isolates search bridge temp dirs under ember-node-host-search- without colliding with e2e or m2 temp dirs (C2-4)", async () => {
    const e2eSibling = await createTempDir("ember-node-host-e2e-collision-");
    const m2Sibling = await createTempDir("ember-node-host-m2-collision-");

    const beforeTmp = new Set(await listNodeHostTmpDirs());
    expect(beforeTmp.has(path.basename(e2eSibling))).toBe(false);
    expect(beforeTmp.has(path.basename(m2Sibling))).toBe(false);

    const host = await trackHost(
      await createNodeHost({
        syncSearchSqlBridge: true,
        autoMigrate: false,
      }),
    );

    const duringTmp = (await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d));
    expect(duringTmp).toHaveLength(1);
    expect(duringTmp[0]?.startsWith("ember-node-host-search-")).toBe(true);

    activeHosts.delete(host);
    await host.dispose();

    const afterTmp = (await listNodeHostTmpDirs()).filter((d) => !beforeTmp.has(d));
    expect(afterTmp).toEqual([]);
  });

  it("keeps waitUntil routing & drainWaitUntil() intact across cross-reload overlapping host FIFO dispose and same-module out-of-order handler unwind (R3-C2-2)", async () => {
    class MiniDo extends DurableObject {}
    const createBgWorker = (onBg: () => Promise<void>): WorkerModule => ({
      default: {
        fetch(request: Request): Response {
          if (new URL(request.url).pathname === "/bg") {
            waitUntil(onBg());
            return new Response("bg-ok");
          }
          return new Response("ok");
        },
      },
      ChatRoom: MiniDo,
      Workspace: MiniDo,
      SearchIndex: MiniDo,
      PasswordHasher: MiniDo,
      Unfurler: MiniDo,
      AppConnector: MiniDo,
      OutsideAi: MiniDo,
    });

    const assertDefaultDrainBlocks = async (): Promise<void> => {
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      waitUntil(pending);
      let drained = false;
      const drainP = drainWaitUntil().then(() => {
        drained = true;
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(drained).toBe(false);
      release();
      await drainP;
      expect(drained).toBe(true);
    };

    try {
      // Part A: Cross-reload overlapping hosts with FIFO disposal (host1 then host2).
      let releaseBg1!: () => void;
      const bg1 = new Promise<void>((resolve) => {
        releaseBg1 = resolve;
      });
      let releaseBg2!: () => void;
      const bg2 = new Promise<void>((resolve) => {
        releaseBg2 = resolve;
      });

      const host1 = await trackHost(
        await createNodeHost({
          workerModule: createBgWorker(() => bg1),
          databaseUrl: ":memory:",
          searchDatabaseUrl: ":memory:",
          syncSearchSqlBridge: false,
          autoMigrate: false,
        }),
      );

      vi.resetModules();
      const reloaded = await import("./index.ts");

      const host2 = await trackHost(
        await reloaded.createNodeHost({
          workerModule: createBgWorker(() => bg2),
          databaseUrl: ":memory:",
          searchDatabaseUrl: ":memory:",
          syncSearchSqlBridge: false,
          autoMigrate: false,
        }),
      );

      // Both overlapping hosts route waitUntil inside their own host context (not default tracker).
      expect(await (await host1.fetch("https://ember.test/bg")).text()).toBe("bg-ok");
      expect(await (await host2.fetch("https://ember.test/bg")).text()).toBe("bg-ok");

      const defaultDrainWhileAlive = await Promise.race([
        drainWaitUntil().then(() => "drained-default"),
        new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 40)),
      ]);
      expect(defaultDrainWhileAlive).toBe("drained-default");

      // Dispose host1 FIRST (FIFO), verify host2 still routes waitUntil cleanly.
      activeHosts.delete(host1);
      await host1.dispose();

      let releaseBg2b!: () => void;
      const bg2b = new Promise<void>((resolve) => {
        releaseBg2b = resolve;
      });
      expect(await (await host2.fetch("https://ember.test/bg")).text()).toBe("bg-ok");
      releaseBg1();
      releaseBg2();
      releaseBg2b();

      // Dispose host2 SECOND -> default tracker must be restored with zero dead dispatcher left behind.
      activeHosts.delete(host2);
      await host2.dispose();
      await assertDefaultDrainBlocks();

      // Part B: Same-module host -> inner setWaitUntilHandler -> host.dispose() -> restoreInner().
      const innerSeen: Promise<unknown>[] = [];
      const hostSame = await trackHost(
        await createNodeHost({
          workerModule: createBgWorker(() => Promise.resolve()),
          databaseUrl: ":memory:",
          searchDatabaseUrl: ":memory:",
          syncSearchSqlBridge: false,
          autoMigrate: false,
        }),
      );
      const restoreInner = setWaitUntilHandler((p) => {
        innerSeen.push(p);
      });
      activeHosts.delete(hostSame);
      await hostSame.dispose();

      // While inner handler is still installed, waitUntil routes to inner.
      const pInner = Promise.resolve("inner-only");
      waitUntil(pInner);
      expect(innerSeen).toEqual([pInner]);

      // Restoring inner must NOT resurrect hostSame's disposed dispatcher.
      restoreInner();
      await assertDefaultDrainBlocks();

      // Part C: Same-module outer -> host -> inner -> host.dispose() -> restoreInner() -> restores outer!
      const outerSeen: Promise<unknown>[] = [];
      const inner2Seen: Promise<unknown>[] = [];
      const restoreOuter = setWaitUntilHandler((p) => {
        outerSeen.push(p);
      });
      const hostMid = await trackHost(
        await createNodeHost({
          workerModule: createBgWorker(() => Promise.resolve()),
          databaseUrl: ":memory:",
          searchDatabaseUrl: ":memory:",
          syncSearchSqlBridge: false,
          autoMigrate: false,
        }),
      );
      const restoreInner2 = setWaitUntilHandler((p) => {
        inner2Seen.push(p);
      });
      activeHosts.delete(hostMid);
      await hostMid.dispose();

      const pA = Promise.resolve("to-inner-2");
      waitUntil(pA);
      expect(inner2Seen).toEqual([pA]);

      restoreInner2();
      const pB = Promise.resolve("to-outer");
      waitUntil(pB);
      expect(outerSeen).toEqual([pB]);

      restoreOuter();
      await assertDefaultDrainBlocks();
    } finally {
      resetWaitUntil();
    }
  });

  it("shares host globals refcount across vi.resetModules() so a failing pre-reload rollback never uninstalls live host globals (R3-C2-3)", async () => {
    class MiniDo extends DurableObject {}
    const miniMod: WorkerModule = {
      default: { fetch: () => new Response("ok") },
      ChatRoom: MiniDo,
      Workspace: MiniDo,
      SearchIndex: MiniDo,
      PasswordHasher: MiniDo,
      Unfurler: MiniDo,
      AppConnector: MiniDo,
      OutsideAi: MiniDo,
    };

    const hadGlobals = isGlobalsInstalled();
    try {
      vi.resetModules();
      const reloaded = await import("./index.ts");

      uninstallGlobals();
      expect(isGlobalsInstalled()).toBe(false);

      // Start pre-reload failing host from an uninstalled state (syncSearchSqlBridge: true + invalid SQL
      // ensures async setup + temp-dir cleanup runs before globalsHandle.rollback()).
      const failingPreHostP = createNodeHost({
        workerModule: miniMod,
        databaseUrl: ":memory:",
        syncSearchSqlBridge: true,
        migrations: [],
        searchMigrations: [{ name: "0001_bad.sql", queries: ["THIS IS NOT VALID SQL"] }],
        autoMigrate: true,
        installGlobals: true,
      });

      // Immediately start & commit post-reload live host while pre-reload host is pending/rolling back.
      const livePostHost = await trackHost(
        await reloaded.createNodeHost({
          workerModule: miniMod,
          databaseUrl: ":memory:",
          searchDatabaseUrl: ":memory:",
          syncSearchSqlBridge: false,
          autoMigrate: false,
          installGlobals: true,
        }),
      );

      // Wait for pre-reload constructor failure & rollback to complete.
      await expect(failingPreHostP).rejects.toThrow();

      // Globals MUST stay installed for the live post-reload host!
      expect(isGlobalsInstalled()).toBe(true);
      expect(reloaded.isGlobalsInstalled()).toBe(true);
      expect(typeof (globalThis as Record<string, unknown>)["WebSocketPair"]).toBe("function");
      expect(typeof (globalThis as Record<string, unknown>)["scheduler"]).toBe("object");

      activeHosts.delete(livePostHost);
      await livePostHost.dispose();
    } finally {
      if (hadGlobals) {
        installGlobals();
      } else {
        uninstallGlobals();
      }
    }
  });

  it("persists Durable Object KV values and alarms across cold restart and automatically restores future and overdue alarms", async () => {
    const dir = await createTempDir("ember-do-state-persist-");
    const dbUrl = pathToFileURL(path.join(dir, "main.db")).href;
    const searchUrl = pathToFileURL(path.join(dir, "search.db")).href;

    let alarmObservations: Array<{
      id: string;
      fires: number;
      sawPayload: boolean;
      hadDeletedKey: boolean;
      hadUndefinedKey: boolean;
      undefinedVal: unknown;
    }> = [];

    class ScheduledDo extends DurableObject {
      override async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname === "/seed") {
          const delayMs = Number(url.searchParams.get("delayMs") ?? "300");
          const bytes = new Uint8Array([1, 2, 3, 255]);
          const when = new Date("2026-07-04T12:34:56.789Z");
          await this.ctx.storage.put({
            str: "hello-persist",
            num: 42,
            big: 9007199254740993n,
            date: when,
            bytes,
            map: new Map([["k", "v"]]),
            set: new Set(["a", "b"]),
            nested: { ok: true, items: [1, 2] },
            undef: undefined,
            ephemeral: "remove-me",
            fires: 0,
          });
          await this.ctx.storage.delete("ephemeral");
          await this.ctx.storage.setAlarm(Date.now() + delayMs);
          return new Response("seeded");
        }
        if (url.pathname === "/schedule-only") {
          const delayMs = Number(url.searchParams.get("delayMs") ?? "120");
          await this.ctx.storage.setAlarm(Date.now() + delayMs);
          return new Response("scheduled");
        }
        if (url.pathname === "/delete-all") {
          await this.ctx.storage.deleteAll();
          return new Response("deleted-all");
        }
        if (url.pathname === "/inspect") {
          const fires = (await this.ctx.storage.get<number>("fires")) ?? 0;
          const alarm = await this.ctx.storage.getAlarm();
          const str = await this.ctx.storage.get<string>("str");
          return Response.json({ fires, alarm, str: str ?? null });
        }
        return new Response("not found", { status: 404 });
      }

      override async alarm(): Promise<void> {
        const fires = ((await this.ctx.storage.get<number>("fires")) ?? 0) + 1;
        await this.ctx.storage.put("fires", fires);

        const str = await this.ctx.storage.get<string>("str");
        const num = await this.ctx.storage.get<number>("num");
        const big = await this.ctx.storage.get<bigint>("big");
        const date = await this.ctx.storage.get<Date>("date");
        const bytes = await this.ctx.storage.get<Uint8Array>("bytes");
        const map = await this.ctx.storage.get<Map<string, string>>("map");
        const set = await this.ctx.storage.get<Set<string>>("set");
        const nested = await this.ctx.storage.get<{ ok: boolean; items: number[] }>("nested");
        const all = await this.ctx.storage.list();

        const sawPayload =
          str === "hello-persist" &&
          num === 42 &&
          big === 9007199254740993n &&
          date instanceof Date &&
          date.toISOString() === "2026-07-04T12:34:56.789Z" &&
          bytes instanceof Uint8Array &&
          bytes.length === 4 &&
          bytes[0] === 1 &&
          bytes[3] === 255 &&
          map instanceof Map &&
          map.get("k") === "v" &&
          set instanceof Set &&
          set.has("a") &&
          set.has("b") &&
          nested?.ok === true &&
          nested.items.length === 2;

        alarmObservations.push({
          id: this.ctx.id.toString(),
          fires,
          sawPayload,
          hadDeletedKey: all.has("ephemeral"),
          hadUndefinedKey: all.has("undef"),
          undefinedVal: all.get("undef"),
        });
      }
    }

    class IdleDo extends DurableObject {}

    const miniMod: WorkerModule = {
      default: {
        async fetch(request, env) {
          const roomEnv = env as NodeHostEnv;
          const url = new URL(request.url);
          const name = url.searchParams.get("name") ?? "room-alpha";
          const stub = roomEnv.CHAT_ROOM.getByName(name);
          return stub.fetch(request);
        },
      },
      ChatRoom: ScheduledDo,
      Workspace: IdleDo,
      SearchIndex: IdleDo,
      PasswordHasher: IdleDo,
      Unfurler: IdleDo,
      AppConnector: IdleDo,
      OutsideAi: IdleDo,
    };

    const openHost = () =>
      createNodeHost({
        workerModule: miniMod,
        databaseUrl: dbUrl,
        searchDatabaseUrl: searchUrl,
        syncSearchSqlBridge: false,
        autoMigrate: false,
      });

    // 1. Seed KV + future alarm (450ms ahead), then dispose BEFORE the alarm fires.
    const host1 = await trackHost(await openHost());
    const seedRes = await host1.fetch("http://127.0.0.1/seed?name=room-alpha&delayMs=450");
    expect(seedRes.status).toBe(200);
    expect(alarmObservations).toEqual([]);
    expect(await host1.listDurableObjectIds(host1.env.CHAT_ROOM)).toHaveLength(1);

    activeHosts.delete(host1);
    await host1.dispose();

    // Verify zero WAL/SHM sidecars linger on main.db or main.db.do-state.db after dispose().
    const filesAfterDispose = await readdir(dir);
    expect(filesAfterDispose).toContain("main.db.do-state.db");
    expect(filesAfterDispose.filter((f) => f.endsWith("-wal") || f.endsWith("-shm"))).toEqual([]);

    // 2. Cold restart BEFORE the alarm is due; listDurableObjectIds immediately reflects persisted DO,
    // and the restored alarm fires automatically without any manual request or runDurableObjectAlarm().
    const host2 = await trackHost(await openHost());
    const restoredIds = await host2.listDurableObjectIds(host2.env.CHAT_ROOM);
    expect(restoredIds).toHaveLength(1);
    expect(restoredIds[0]?.toString()).toBe(host2.env.CHAT_ROOM.idFromName("room-alpha").toString());

    await pollUntil(async () => (alarmObservations.length >= 1 ? alarmObservations[0] : false), 5_000, 25);
    expect(alarmObservations[0]).toMatchObject({
      fires: 1,
      sawPayload: true,
      hadDeletedKey: false,
      hadUndefinedKey: true,
      undefinedVal: undefined,
    });

    const afterFire1 = (await (
      await host2.fetch("http://127.0.0.1/inspect?name=room-alpha")
    ).json()) as { fires: number; alarm: number | null; str: string | null };
    expect(afterFire1).toEqual({ fires: 1, alarm: null, str: "hello-persist" });

    // 3. Schedule a second alarm (120ms ahead), dispose immediately, wait past its due time while
    // NO host is running, and confirm host3 fires the overdue alarm automatically right after startup.
    const sched2 = await host2.fetch("http://127.0.0.1/schedule-only?name=room-alpha&delayMs=120");
    expect(sched2.status).toBe(200);
    activeHosts.delete(host2);
    await host2.dispose();

    await sleep(220);
    expect(alarmObservations).toHaveLength(1);

    const host3 = await trackHost(await openHost());
    await pollUntil(async () => (alarmObservations.length >= 2 ? alarmObservations[1] : false), 5_000, 25);
    expect(alarmObservations[1]).toMatchObject({ fires: 2, sawPayload: true });

    // 4. deleteAll() removes persisted KV & alarm across restarts, and host.reset() clears persisted state.
    const delRes = await host3.fetch("http://127.0.0.1/delete-all?name=room-alpha");
    expect(delRes.status).toBe(200);
    await host3.fetch("http://127.0.0.1/seed?name=room-beta&delayMs=60000");
    await host3.reset();

    activeHosts.delete(host3);
    await host3.dispose();

    const host4 = await trackHost(await openHost());
    expect(await host4.listDurableObjectIds(host4.env.CHAT_ROOM)).toEqual([]);
    const afterReset = (await (
      await host4.fetch("http://127.0.0.1/inspect?name=room-beta")
    ).json()) as { fires: number; alarm: number | null; str: string | null };
    expect(afterReset).toEqual({ fires: 0, alarm: null, str: null });
    activeHosts.delete(host4);
    await host4.dispose();

    // 5. Explicit nested doStatePath creates missing parent directories, and doStatePath: null disables disk persistence.
    const customStatePath = path.join(dir, "nested", "custom-do.db");
    const hostCustom = await trackHost(
      await createNodeHost({
        workerModule: miniMod,
        databaseUrl: ":memory:",
        searchDatabaseUrl: ":memory:",
        syncSearchSqlBridge: false,
        autoMigrate: false,
        doStatePath: customStatePath,
      }),
    );
    await hostCustom.fetch("http://127.0.0.1/seed?name=custom-room&delayMs=60000");
    activeHosts.delete(hostCustom);
    await hostCustom.dispose();

    const hostCustomReloaded = await trackHost(
      await createNodeHost({
        workerModule: miniMod,
        databaseUrl: ":memory:",
        searchDatabaseUrl: ":memory:",
        syncSearchSqlBridge: false,
        autoMigrate: false,
        doStatePath: customStatePath,
      }),
    );
    const customInspect = (await (
      await hostCustomReloaded.fetch("http://127.0.0.1/inspect?name=custom-room")
    ).json()) as { fires: number; alarm: number | null; str: string | null };
    expect(customInspect.str).toBe("hello-persist");
    expect(customInspect.alarm).not.toBeNull();
    activeHosts.delete(hostCustomReloaded);
    await hostCustomReloaded.dispose();

    const hostDisabled = await trackHost(
      await createNodeHost({
        workerModule: miniMod,
        databaseUrl: dbUrl,
        searchDatabaseUrl: searchUrl,
        syncSearchSqlBridge: false,
        autoMigrate: false,
        doStatePath: null,
      }),
    );
    await hostDisabled.fetch("http://127.0.0.1/seed?name=volatile-room&delayMs=60000");
    activeHosts.delete(hostDisabled);
    await hostDisabled.dispose();

    const hostCheckDisabled = await trackHost(await openHost());
    expect(await hostCheckDisabled.listDurableObjectIds(hostCheckDisabled.env.CHAT_ROOM)).toEqual(
      [],
    );
  });

  it("retries alarms interrupted by dispose() or errors on restart and preserves replacement alarms set during execution", async () => {
    const dir = await createTempDir("ember-do-alarm-interrupted-");
    const dbUrl = pathToFileURL(path.join(dir, "main.db")).href;
    const searchUrl = pathToFileURL(path.join(dir, "search.db")).href;

    let mode: "hang" | "throw" | "reschedule" | "complete" = "hang";
    let hangStartedResolve: (() => void) | null = null;
    const hangStarted = new Promise<void>((resolve) => {
      hangStartedResolve = resolve;
    });
    const events: string[] = [];

    class DurableAlarmDo extends DurableObject {
      override async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname === "/arm") {
          const delayMs = Number(url.searchParams.get("delayMs") ?? "30");
          await this.ctx.storage.setAlarm(Date.now() + delayMs);
          return new Response("armed");
        }
        return new Response("not found", { status: 404 });
      }

      override async alarm(): Promise<void> {
        events.push(`start:${mode}`);
        if (mode === "hang") {
          hangStartedResolve?.();
          await new Promise<void>(() => {});
          return;
        }
        if (mode === "throw") {
          throw new Error("simulated delivery failure");
        }
        if (mode === "reschedule") {
          await this.ctx.storage.setAlarm(Date.now() + 250);
          events.push("rescheduled");
          return;
        }
        events.push("completed");
      }
    }

    class IdleDo extends DurableObject {}

    const miniMod: WorkerModule = {
      default: {
        fetch(request, env) {
          const roomEnv = env as NodeHostEnv;
          return roomEnv.CHAT_ROOM.getByName("room-durable").fetch(request);
        },
      },
      ChatRoom: DurableAlarmDo,
      Workspace: IdleDo,
      SearchIndex: IdleDo,
      PasswordHasher: IdleDo,
      Unfurler: IdleDo,
      AppConnector: IdleDo,
      OutsideAi: IdleDo,
    };

    const openHost = () =>
      createNodeHost({
        workerModule: miniMod,
        databaseUrl: dbUrl,
        searchDatabaseUrl: searchUrl,
        syncSearchSqlBridge: false,
        autoMigrate: false,
      });

    // 1. Alarm starts running and is interrupted mid-flight by dispose().
    const host1 = await trackHost(await openHost());
    await host1.fetch("http://127.0.0.1/arm?delayMs=25");
    await hangStarted;
    expect(events).toEqual(["start:hang"]);

    activeHosts.delete(host1);
    await host1.dispose();

    // 2. Restarting restores the interrupted alarm; this attempt throws, so it stays persisted too.
    mode = "throw";
    const host2 = await trackHost(await openHost());
    await pollUntil(async () => (events.includes("start:throw") ? true : false), 5_000, 25);
    await sleep(50);
    activeHosts.delete(host2);
    await host2.dispose();

    // 3. Restarting again retries the failed alarm; this run sets a replacement alarm 250ms ahead
    //    and succeeds. Completing must NOT wipe the replacement alarm.
    mode = "reschedule";
    const host3 = await trackHost(await openHost());
    await pollUntil(async () => (events.includes("rescheduled") ? true : false), 5_000, 25);
    activeHosts.delete(host3);
    await host3.dispose();

    // 4. Restarting restores the replacement alarm, which completes cleanly and clears persistence.
    mode = "complete";
    const host4 = await trackHost(await openHost());
    await pollUntil(async () => (events.includes("completed") ? true : false), 5_000, 25);
    activeHosts.delete(host4);
    await host4.dispose();

    // 5. Final restart must NOT re-fire the completed alarm.
    const countBefore = events.length;
    const host5 = await trackHost(await openHost());
    await sleep(150);
    expect(events).toHaveLength(countBefore);
    activeHosts.delete(host5);
    await host5.dispose();
  });

  it("supports caller-owned dbDriver and async doStateStore with FIFO persistence and non-closing dispose", async () => {
    const dbReset = vi.fn(async () => {});
    const dbClose = vi.fn(async () => {});
    const fakeDb = {
      all: vi.fn(async () => []),
      run: vi.fn(async () => {}),
      batch: vi.fn(async () => []),
    };
    const customDriver: NodeDbDriver = {
      open: () => fakeDb,
      shared: () => fakeDb,
      reset: dbReset,
      close: dbClose,
    };

    const objects = new Map<
      string,
      { idName: string | undefined; alarmTime: number | null; kv: Map<string, Uint8Array> }
    >();
    const storeClose = vi.fn(async () => {});
    let failNextPut = false;
    const asyncDelayMs = 15;

    const keyOf = (ns: string, idHex: string) => `${ns}:${idHex}`;
    const asyncStore: DurableObjectStateStore = {
      loadObject(ns, idHex) {
        const rec = objects.get(keyOf(ns, idHex));
        if (!rec) {
          return { exists: false, idName: undefined, alarmTime: null, entries: [] };
        }
        return {
          exists: true,
          idName: rec.idName,
          alarmTime: rec.alarmTime,
          entries: [...rec.kv.entries()].map(([k, v]) => [k, deserializeDoKvValue(v)]),
        };
      },
      listObjects(ns) {
        const prefix = `${ns}:`;
        const out = [];
        for (const [k, rec] of objects.entries()) {
          if (k.startsWith(prefix)) {
            out.push({
              idHex: k.slice(prefix.length),
              idName: rec.idName,
              alarmTime: rec.alarmTime,
            });
          }
        }
        return out;
      },
      async putEntries(ns, idHex, idName, entries) {
        await sleep(asyncDelayMs);
        if (failNextPut) {
          failNextPut = false;
          throw new Error("simulated remote write failure");
        }
        let rec = objects.get(keyOf(ns, idHex));
        if (!rec) {
          rec = { idName, alarmTime: null, kv: new Map() };
          objects.set(keyOf(ns, idHex), rec);
        }
        for (const [k, bytes] of entries) {
          rec.kv.set(k, new Uint8Array(bytes));
        }
      },
      async deleteKeys(ns, idHex, keys) {
        await sleep(asyncDelayMs);
        const rec = objects.get(keyOf(ns, idHex));
        if (!rec) return;
        for (const k of keys) rec.kv.delete(k);
      },
      async setAlarm(ns, idHex, idName, alarmTime) {
        await sleep(asyncDelayMs);
        let rec = objects.get(keyOf(ns, idHex));
        if (!rec) {
          if (alarmTime === null) return;
          rec = { idName, alarmTime, kv: new Map() };
          objects.set(keyOf(ns, idHex), rec);
          return;
        }
        rec.alarmTime = alarmTime;
      },
      async deleteObject(ns, idHex) {
        await sleep(asyncDelayMs);
        objects.delete(keyOf(ns, idHex));
      },
      async clearNamespace(ns) {
        await sleep(asyncDelayMs);
        const prefix = `${ns}:`;
        for (const k of [...objects.keys()]) {
          if (k.startsWith(prefix)) objects.delete(k);
        }
      },
      async clearAll() {
        await sleep(asyncDelayMs);
        objects.clear();
      },
      close: storeClose,
    };

    const alarmHits: string[] = [];
    class AsyncKvDo extends DurableObject {
      override async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname === "/race") {
          // Issue two concurrent puts + read-after-write; FIFO lock must commit "second".
          const p1 = this.ctx.storage.put("k", "first");
          const p2 = this.ctx.storage.put("k", "second");
          const seen = await this.ctx.storage.get<string>("k");
          await Promise.all([p1, p2]);
          return Response.json({ seen });
        }
        if (url.pathname === "/fail") {
          try {
            await this.ctx.storage.put("k", "corrupted");
          } catch {
            // Expected remote failure: in-memory cache must remain unchanged.
          }
          return Response.json({ value: await this.ctx.storage.get<string>("k") });
        }
        if (url.pathname === "/arm") {
          await this.ctx.storage.setAlarm(Date.now() + 50);
          return new Response("armed");
        }
        return Response.json({ value: await this.ctx.storage.get<string>("k") });
      }
      override async alarm(): Promise<void> {
        alarmHits.push((await this.ctx.storage.get<string>("k")) ?? "missing");
      }
    }
    class IdleDo extends DurableObject {}
    const miniMod: WorkerModule = {
      default: {
        fetch(request, env) {
          return (env as NodeHostEnv).CHAT_ROOM.getByName("async-room").fetch(request);
        },
      },
      ChatRoom: AsyncKvDo,
      Workspace: IdleDo,
      SearchIndex: IdleDo,
      PasswordHasher: IdleDo,
      Unfurler: IdleDo,
      AppConnector: IdleDo,
      OutsideAi: IdleDo,
    };

    // Specifying both doStateStore and doStatePath is rejected.
    await expect(
      createNodeHost({
        workerModule: miniMod,
        dbDriver: customDriver,
        doStateStore: asyncStore,
        doStatePath: ":memory:",
      }),
    ).rejects.toThrow(/Cannot specify both doStateStore and doStatePath/);

    const host1 = await trackHost(
      await createNodeHost({
        workerModule: miniMod,
        dbDriver: customDriver,
        doStateStore: asyncStore,
      }),
    );
    expect(host1.env.DB_DRIVER).toBe(customDriver);
    expect(host1.env.DB).toBeUndefined();

    // Concurrent async writes serialize FIFO and read-your-own-writes sees "second".
    const raceRes = (await (await host1.fetch("http://127.0.0.1/race")).json()) as {
      seen: string;
    };
    expect(raceRes.seen).toBe("second");

    // Failed remote write must not mutate in-memory KV cache.
    failNextPut = true;
    const failRes = (await (await host1.fetch("http://127.0.0.1/fail")).json()) as {
      value: string;
    };
    expect(failRes.value).toBe("second");

    // Schedule an alarm and dispose BEFORE it fires.
    await host1.fetch("http://127.0.0.1/arm");
    activeHosts.delete(host1);
    await host1.dispose();

    // Caller-owned dbDriver and doStateStore must NOT be closed by host.dispose().
    expect(dbClose).not.toHaveBeenCalled();
    expect(storeClose).not.toHaveBeenCalled();

    // Second host backed by the same asyncStore restores KV and fires the persisted alarm.
    const host2 = await trackHost(
      await createNodeHost({
        workerModule: miniMod,
        dbDriver: customDriver,
        doStateStore: asyncStore,
      }),
    );
    await pollUntil(async () => alarmHits.length === 1, 5_000, 25);
    expect(alarmHits).toEqual(["second"]);

    // reset() delegates to caller-owned dbDriver.reset and clears doStateStore namespaces.
    await host2.reset();
    expect(dbReset).toHaveBeenCalledTimes(1);
    expect(objects.size).toBe(0);

    activeHosts.delete(host2);
    await host2.dispose();
    expect(dbClose).not.toHaveBeenCalled();
    expect(storeClose).not.toHaveBeenCalled();

    // 1. Caller-owned dbDriver without reset(): reset() MUST reject without wiping DO state.
    const driverWithoutReset: NodeDbDriver = {
      open: () => fakeDb,
      shared: () => fakeDb,
    };
    const hostNoReset = await trackHost(
      await createNodeHost({
        workerModule: miniMod,
        dbDriver: driverWithoutReset,
        doStateStore: asyncStore,
      }),
    );
    await hostNoReset.fetch("http://127.0.0.1/race");
    expect(objects.size).toBe(1);
    await expect(hostNoReset.reset()).rejects.toThrow(/does not implement reset/);
    expect(objects.size).toBe(1);

    // 2. Queued write interrupted by dispose() MUST reject instead of resolving silently,
    //    and dispose() waits until in-flight remote stateStore writes finish.
    const pendingPut = hostNoReset.runInDurableObject(
      hostNoReset.env.CHAT_ROOM.getByName("async-room"),
      async (_instance, state) => {
        const p1 = state.storage.put("k", "inflight-1");
        const p2 = state.storage.put("k", "queued-2");
        return await Promise.all([p1, p2]);
      },
    );
    const pendingPutAssertion = expect(pendingPut).rejects.toThrow(/disposed before write completed/);
    // Dispose immediately while p1 is awaiting asyncStore and p2 is queued behind #stateStoreTail.
    await sleep(3);
    activeHosts.delete(hostNoReset);
    await hostNoReset.dispose();
    await pendingPutAssertion;

    // 3. reset() drains in-flight async putEntries before clearNamespace() so old writes never survive reset.
    const hostResetDrain = await trackHost(
      await createNodeHost({
        workerModule: miniMod,
        dbDriver: customDriver,
        doStateStore: asyncStore,
      }),
    );
    const inflightWrite = hostResetDrain.runInDurableObject(
      hostResetDrain.env.CHAT_ROOM.getByName("drain-room"),
      async (_instance, state) => {
        await state.storage.put("k", "should-not-survive");
      },
    );
    const inflightAssertion = expect(inflightWrite).rejects.toThrow(
      /disposed before write completed/,
    );
    await sleep(3);
    await hostResetDrain.reset();
    await inflightAssertion;
    expect(objects.size).toBe(0);

    // 4. Existing stub fetch() invoked during async resetAll() waits for clearNamespace()
    //    before recreating its record so it sees clean state and its writes are not wiped.
    const existingStub = hostResetDrain.env.CHAT_ROOM.getByName("async-room");
    await hostResetDrain.runInDurableObject(existingStub, async (_instance, state) => {
      await state.storage.put("stale", "before-reset");
    });
    let releaseClear!: () => void;
    const clearBlocked = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    const origClearNamespace = asyncStore.clearNamespace.bind(asyncStore);
    asyncStore.clearNamespace = async (namespace: string) => {
      if (namespace === "CHAT_ROOM") {
        await clearBlocked;
      }
      await origClearNamespace(namespace);
    };
    const resetting = hostResetDrain.env.CHAT_ROOM.resetAll();
    await sleep(5);
    const duringResetFetch = existingStub.fetch("http://127.0.0.1/race");
    // Must not resolve while clearNamespace() is still blocked.
    let fetchFinishedEarly = false;
    void duringResetFetch.then(() => {
      fetchFinishedEarly = true;
    });
    await sleep(15);
    expect(fetchFinishedEarly).toBe(false);

    releaseClear();
    await resetting;
    const afterResetRes = await duringResetFetch;
    expect(afterResetRes.status).toBe(200);
    // Verify stale key was cleared and the post-reset write survived.
    const postResetKeys = await hostResetDrain.runInDurableObject(
      existingStub,
      async (_instance, state) => ({
        stale: await state.storage.get("stale"),
        k: await state.storage.get("k"),
      }),
    );
    expect(postResetKeys.stale).toBeUndefined();
    expect(postResetKeys.k).toBe("second");

    // 5. Subsequent disposeAll() (including via host.dispose()) awaits the first disposeAll()'s
    //    pending async putEntries drain rather than resolving early.
    let releasePut!: () => void;
    const putBlocked = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const origPutEntries = asyncStore.putEntries.bind(asyncStore);
    asyncStore.putEntries = async (namespace, idHex, idName, entries) => {
      if (idHex === existingStub.id.toString()) {
        await putBlocked;
      }
      await origPutEntries(namespace, idHex, idName, entries);
    };
    const pendingWrite = hostResetDrain.runInDurableObject(
      existingStub,
      async (_instance, state) => {
        await state.storage.put("last", "persisted");
      },
    );
    const pendingWriteAssertion = expect(pendingWrite).rejects.toThrow(
      /disposed before write completed/,
    );
    await sleep(5);
    const firstDispose = hostResetDrain.env.CHAT_ROOM.disposeAll();
    let secondDisposeSettled = false;
    const secondDispose = hostResetDrain.dispose().then(() => {
      secondDisposeSettled = true;
    });
    await sleep(15);
    expect(secondDisposeSettled).toBe(false);
    releasePut();
    await Promise.all([pendingWriteAssertion, firstDispose, secondDispose]);
    expect(secondDisposeSettled).toBe(true);
    activeHosts.delete(hostResetDrain);
  });

  it("drains per-host and Durable Object waitUntil tasks via host.drainWaitUntil()", async () => {
    let bgDone = false;
    let doBgDone = false;
    let releaseBg!: () => void;
    let releaseDoBg!: () => void;
    const bgGate = new Promise<void>((r) => {
      releaseBg = r;
    });
    const doBgGate = new Promise<void>((r) => {
      releaseDoBg = r;
    });

    class BgDo {
      readonly #ctx: { waitUntil(p: Promise<unknown>): void };
      constructor(ctx: { waitUntil(p: Promise<unknown>): void }) {
        this.#ctx = ctx;
      }
      fetch(): Response {
        this.#ctx.waitUntil(
          doBgGate.then(() => {
            doBgDone = true;
          }),
        );
        return new Response("ok");
      }
    }
    class EmptyDo {
      fetch(): Response {
        return new Response("ok");
      }
    }

    const { waitUntil } = await import("./runtime-shim.ts");
    const mod: WorkerModule = {
      default: {
        async fetch(_req, env) {
          waitUntil(
            bgGate.then(() => {
              bgDone = true;
            }),
          );
          await env.CHAT_ROOM.getByName("bg").fetch("http://127.0.0.1/");
          return new Response("accepted");
        },
      },
      ChatRoom: BgDo as unknown as WorkerModule["ChatRoom"],
      Workspace: EmptyDo as unknown as WorkerModule["Workspace"],
      SearchIndex: EmptyDo as unknown as WorkerModule["SearchIndex"],
      PasswordHasher: EmptyDo as unknown as WorkerModule["PasswordHasher"],
      Unfurler: EmptyDo as unknown as WorkerModule["Unfurler"],
      AppConnector: EmptyDo as unknown as WorkerModule["AppConnector"],
      OutsideAi: EmptyDo as unknown as WorkerModule["OutsideAi"],
    };

    const host = await trackHost(await createNodeHost({ workerModule: mod, autoMigrate: false }));
    const res = await host.fetch("http://127.0.0.1/");
    expect(res.status).toBe(200);

    // Timeout returns early without hanging forever while tasks are still blocked.
    await host.drainWaitUntil({ timeoutMs: 20 });
    expect(bgDone).toBe(false);
    expect(doBgDone).toBe(false);

    // Draining waits for both Worker-level and DO-level waitUntil tasks to settle.
    const draining = host.drainWaitUntil({ timeoutMs: 2_000 });
    await sleep(10);
    releaseBg();
    releaseDoBg();
    await draining;
    expect(bgDone).toBe(true);
    expect(doBgDone).toBe(true);

    activeHosts.delete(host);
    await host.dispose();
  });
});
