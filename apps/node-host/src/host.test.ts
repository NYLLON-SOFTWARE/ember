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
  drainWaitUntil,
  installGlobals,
  isGlobalsInstalled,
  loadWorkerModule,
  registerWorkerHooks,
  resetWaitUntil,
  setWaitUntilHandler,
  uninstallGlobals,
  waitUntil,
  type EmailMessage,
  type EmailSender,
  type FileStore,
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
});
