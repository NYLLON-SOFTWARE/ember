import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectRoom,
  createRoom,
  htmlParagraph,
  NODE_HOST_CLI_PATH,
  roomSocketPath,
  setupWorkspace,
} from "../helpers/ember-fixtures.ts";
import { loadHostApi, type NodeWebSocketLike } from "../helpers/node-host-api.ts";
import { createServerTracker } from "../helpers/server.ts";
import { createTempTracker } from "../helpers/temp.ts";

function waitForNodeWsJson(
  ws: NodeWebSocketLike,
  predicate: (msg: Record<string, unknown>) => boolean,
  timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for in-process WS JSON frame`));
    }, timeoutMs);
    timer.unref?.();

    const onMessage = (ev: MessageEvent) => {
      if (typeof ev.data !== "string") {
        return;
      }
      try {
        const parsed = JSON.parse(ev.data) as Record<string, unknown>;
        if (predicate(parsed)) {
          clearTimeout(timer);
          ws.removeEventListener("message", onMessage);
          resolve(parsed);
        }
      } catch {
        // Ignore non-JSON frames.
      }
    };

    ws.addEventListener("message", onMessage);
  });
}

describe("Tier 1 Area E: Standalone Node Loader, createNodeHost, createNodeServer & CLI", () => {
  const serverTracker = createServerTracker();
  const tempTracker = createTempTracker();
  const spawned: ChildProcess[] = [];

  afterEach(async () => {
    try {
      while (spawned.length > 0) {
        const proc = spawned.pop();
        if (proc && proc.exitCode === null && proc.signalCode === null) {
          const exited = new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 2_000);
            timer.unref?.();
            proc.once("exit", () => {
              clearTimeout(timer);
              resolve();
            });
          });
          proc.kill("SIGKILL");
          await exited;
        }
      }
      await serverTracker.cleanupAll();
    } finally {
      await tempTracker.cleanupAll();
    }
  });

  it("T1-E1: registerWorkerHooks() and loadWorkerModule() load Ember Worker fetch and all 7 DO classes natively in Node 22", async () => {
    const hostApi = await loadHostApi();
    hostApi.registerWorkerHooks();

    const mod = await hostApi.loadWorkerModule();
    expect(typeof mod.default.fetch).toBe("function");
    expect(typeof mod.Workspace).toBe("function");
    expect(typeof mod.ChatRoom).toBe("function");
    expect(typeof mod.SearchIndex).toBe("function");
    expect(typeof mod.PasswordHasher).toBe("function");
    expect(typeof mod.Unfurler).toBe("function");
    expect(typeof mod.AppConnector).toBe("function");
    expect(typeof mod.OutsideAi).toBe("function");
  });

  it("T1-E2: createNodeHost serves /up, /up.json, and authorized /api/health exercising Workspace and ChatRoom DOs", async () => {
    const recoveryToken = "ab".repeat(32);
    const handle = await serverTracker.startHost({
      env: {
        SESSION_SECRET: "e2e-secret",
        EMBER_RECOVERY_TOKEN: recoveryToken,
        DISABLE_SSL: "1",
      },
    });

    const upRes = await handle.host.fetch(new Request("http://127.0.0.1/up"));
    expect(upRes.status).toBe(200);
    expect(await upRes.text()).toContain('<body style="background-color: green">');

    const upJsonRes = await handle.host.fetch(new Request("http://127.0.0.1/up.json"));
    expect(upJsonRes.status).toBe(200);
    const upJson = (await upJsonRes.json()) as { status: string; timestamp: string };
    expect(upJson.status).toBe("up");
    expect(typeof upJson.timestamp).toBe("string");

    const healthRes = await handle.host.fetch(
      new Request("http://127.0.0.1/api/health", {
        headers: { Authorization: `Bearer ${recoveryToken}` },
      }),
    );
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      storage: string;
      files: { on: boolean };
    };
    expect(health.ok).toBe(true);
    expect(health.storage).toBe("d1");
    expect(health.files.on).toBe(true);
  });

  it("T1-E3: createNodeHost runs full Ember first_run setup (PasswordHasher + Workspace), bootstrap, and room creation", async () => {
    const handle = await serverTracker.startHost();
    const { client, user, room } = await setupWorkspace(handle, {
      name: "Ada Lovelace",
      emailAddress: "ada@example.com",
      password: "analytical engine",
    });

    expect(user.name).toBe("Ada Lovelace");
    expect(client.getCookie("session_token")).toBeTruthy();
    expect(room.id).toBeTruthy();

    const bootstrap = await client.json<{ setup: string; user: { id: string } | null }>(
      "/api/bootstrap",
      { expectedStatus: 200 },
    );
    expect(bootstrap.data.setup).toBe("complete");
    expect(bootstrap.data.user?.id).toBe(user.id);

    const createdRoom = await createRoom(client, { name: "engineering", kind: "open" });
    expect(createdRoom.id).toBeTruthy();
    expect(createdRoom.name).toBe("engineering");
  });

  it("T1-E4: createNodeHost upgrades in-process room WebSocket (101) with protocol=5 and handles message.create", async () => {
    const handle = await serverTracker.startHost();
    const { client, room } = await setupWorkspace(handle);

    const cookie = client.cookieHeader();
    expect(cookie).toBeTruthy();

    const upgradeRes = await handle.host.fetch(
      new Request(`http://127.0.0.1${roomSocketPath(room.id)}`, {
        headers: {
          Upgrade: "websocket",
          Origin: "http://127.0.0.1",
          Cookie: cookie!,
        },
      }),
    );

    expect(upgradeRes.status).toBe(101);
    const ws = (upgradeRes as unknown as { webSocket: NodeWebSocketLike | null }).webSocket;
    expect(ws).not.toBeNull();

    const welcomePromise = waitForNodeWsJson(ws!, (msg) => msg["type"] === "welcome");
    ws!.accept();
    const welcome = await welcomePromise;
    expect(welcome["type"]).toBe("welcome");

    const createdPromise = waitForNodeWsJson(
      ws!,
      (msg) =>
        msg["type"] === "message.created" &&
        (msg["message"] as Record<string, unknown> | undefined)?.["clientMessageId"] === "c-e4",
    );
    ws!.send(
      JSON.stringify({
        type: "message.create",
        clientMessageId: "c-e4",
        body: htmlParagraph("Hello in-process!"),
      }),
    );

    const created = await createdPromise;
    const msg = created["message"] as { body: string };
    expect(msg.body).toBe("<p>Hello in-process!</p>");

    ws!.close(1000, "done");
  });

  it("T1-E5: createNodeServer binds ephemeral 127.0.0.1:0 and serves real TCP HTTP with Ember headers", async () => {
    const server = await serverTracker.startServer({ host: "127.0.0.1", port: 0 });
    expect(server.port).toBeGreaterThan(0);
    expect(server.url).toBe(`http://127.0.0.1:${server.port}`);

    const upRes = await fetch(`${server.url}/up.json`);
    expect(upRes.status).toBe(200);
    expect(upRes.headers.get("x-version")).toBeNull();
    const upJson = (await upRes.json()) as { status: string; timestamp: string };
    expect(upJson.status).toBe("up");
    expect(typeof upJson.timestamp).toBe("string");

    const healthRes = await fetch(`${server.url}/api/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(healthRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(healthRes.headers.get("x-version")).toBeTruthy();
    expect(await healthRes.json()).toEqual({ ok: true });
  });

  it("T1-E6: createNodeServer bridges live TCP ws client through welcome, auto-response ping/pong, and message.create", async () => {
    const server = await serverTracker.startServer({ host: "127.0.0.1", port: 0 });
    const { client, room } = await setupWorkspace(server);
    const connected = await connectRoom(server, client, room.id);

    expect(connected.opening["type"]).toBe("welcome");

    // Exact '{"type":"ping"}' exercises DO WebSocket hibernation auto-response over live TCP ws.
    connected.ws.sendRaw('{"type":"ping"}');
    const pong = await connected.ws.nextType("pong");
    expect(pong["type"]).toBe("pong");

    const posted = await connected.postMessage(htmlParagraph("Live TCP message"));
    expect(posted.body).toBe("<p>Live TCP message</p>");
  });

  it("T1-E7: standalone CLI boots on PORT=0 with file: DB, serves /up.json, and exits 0 on SIGTERM", async () => {
    const dir = await tempTracker.createDir("cli-e2e");

    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", NODE_HOST_CLI_PATH],
      {
        env: {
          ...process.env,
          PORT: "0",
          HOST: "127.0.0.1",
          SESSION_SECRET: "cli-test-secret",
          DISABLE_SSL: "1",
          DB_URL: dir.sqliteUrl("cli-main.db"),
          SEARCH_DB_URL: dir.sqliteUrl("cli-search.db"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    spawned.push(child);

    let stdout = "";
    let stderr = "";

    const listeningUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for CLI listening URL.\nstdout: ${stdout}\nstderr: ${stderr}`,
          ),
        );
      }, 15_000);
      timer.unref?.();

      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        const match = /http:\/\/127\.0\.0\.1:\d+/.exec(stdout);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(
          new Error(
            `CLI exited prematurely (code=${String(code)}, signal=${String(signal)}).\nstdout: ${stdout}\nstderr: ${stderr}`,
          ),
        );
      });
    });

    const upRes = await fetch(`${listeningUrl}/up.json`);
    expect(upRes.status).toBe(200);
    const upBody = (await upRes.json()) as { status: string };
    expect(upBody.status).toBe("up");

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("CLI did not exit cleanly within 5s after SIGTERM"));
        }, 5_000);
        timer.unref?.();
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      },
    );

    child.kill("SIGTERM");
    const exit = await exitPromise;
    expect(exit.code).toBe(0);
  });
});
