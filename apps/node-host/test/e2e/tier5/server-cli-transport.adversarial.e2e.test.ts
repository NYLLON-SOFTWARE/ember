import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket as WsClient } from "ws";
import {
  DurableObject,
  LibsqlDb,
  NodeResponse,
  NodeWebSocket,
  WebSocketPair,
  createD1Shim,
  createNodeHost,
  createNodeServer,
  createSyncSqlStorage,
  drainWaitUntil,
  installGlobals,
  isGlobalsInstalled,
  resetWaitUntil,
  setWaitUntilHandler,
  uninstallGlobals,
  waitUntil,
  type NodeDurableObjectState,
  type NodeHost,
  type NodeHostEnv,
  type NodeServer,
  type NodeWebSocketLike,
  type WorkerModule,
} from "../../../src/index.ts";
import {
  createStaticAssetsFixture,
  roomSocketPath,
  setupWorkspace,
  workspaceSocketPath,
} from "../helpers/ember-fixtures.ts";
import { workersGlobals } from "../helpers/node-host-api.ts";
import { pollUntil } from "../helpers/poll.ts";
import { createServerTracker } from "../helpers/server.ts";
import { createTempTracker } from "../helpers/temp.ts";

const CLI_PATH = path.resolve(import.meta.dirname, "../../../src/cli.ts");
const INDEX_URL = pathToFileURL(path.resolve(import.meta.dirname, "../../../src/index.ts")).href;

interface RawTcpResponse {
  statusLine: string;
  statusCode: number;
  headersRaw: string;
  body: string;
  raw: string;
}

function sendRawTcp(
  port: number,
  payload: string | Buffer,
  timeoutMs = 4_000,
): Promise<RawTcpResponse> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    let settled = false;

    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const sep = raw.indexOf("\r\n\r\n");
      const head = sep >= 0 ? raw.slice(0, sep) : raw;
      const body = sep >= 0 ? raw.slice(sep + 4) : "";
      const firstCrLf = head.indexOf("\r\n");
      const statusLine = firstCrLf >= 0 ? head.slice(0, firstCrLf) : head;
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine);
      resolve({
        statusLine,
        statusCode: statusMatch ? Number(statusMatch[1]) : 0,
        headersRaw: firstCrLf >= 0 ? head.slice(firstCrLf + 2) : "",
        body,
        raw,
      });
    };

    const timer = setTimeout(() => {
      sock.destroy();
      if (!settled) {
        settled = true;
        reject(new Error(`Raw TCP request timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    sock.on("data", (chunk: Buffer) => chunks.push(chunk));
    sock.on("end", finish);
    sock.on("close", finish);
    sock.on("error", (err) => {
      if (!settled) {
        if (chunks.length > 0) {
          finish();
        } else {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    });
    sock.once("connect", () => {
      sock.write(payload);
    });
  });
}

function sendRawHttpRequest(
  port: number,
  rawPath: string,
  method = "GET",
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: rawPath,
        headers: { Connection: "close" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function buildMaskedClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.byteLength;
  if (len >= 126) {
    throw new Error("Helper supports short payloads (< 126 bytes).");
  }
  const frame = Buffer.alloc(2 + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  frame[1] = 0x80 | len;
  mask.copy(frame, 2);
  for (let i = 0; i < len; i += 1) {
    frame[6 + i] = payload[i]! ^ mask[i & 3]!;
  }
  return frame;
}

function openRawUpgradedWs(
  port: number,
  targetPath: string,
  origin: string,
  cookie?: string,
  pipelinedBytes?: Buffer,
): Promise<{ socket: net.Socket; extraBytes: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.on("error", () => {});
    const chunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      socket.destroy();
      if (!settled) {
        settled = true;
        reject(new Error(`Raw WS upgrade timed out for ${targetPath}`));
      }
    }, 5_000);

    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
      const combined = Buffer.concat(chunks);
      const sep = combined.indexOf("\r\n\r\n");
      if (sep === -1) {
        return;
      }
      socket.off("data", onData);
      clearTimeout(timer);
      settled = true;
      const head = combined.subarray(0, sep).toString("latin1");
      if (!head.startsWith("HTTP/1.1 101")) {
        socket.destroy();
        reject(new Error(`Expected 101 Switching Protocols, got: ${head.split("\r\n")[0]}`));
        return;
      }
      resolve({
        socket,
        extraBytes: combined.subarray(sep + 4),
      });
    };

    socket.on("data", onData);
    socket.once("connect", () => {
      const reqHeaders =
        `GET ${targetPath} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Origin: ${origin}\r\n` +
        (cookie ? `Cookie: ${cookie}\r\n` : "") +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`;
      if (pipelinedBytes) {
        socket.write(Buffer.concat([Buffer.from(reqHeaders, "latin1"), pipelinedBytes]));
      } else {
        socket.write(reqHeaders);
      }
    });
  });
}

async function waitForChildExit(
  child: ChildProcess,
  timeoutMs = 10_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Child process did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function listWalSidecars(dir: string): Promise<string[]> {
  const entries = await readdir(dir);
  return entries.filter((name) => name.endsWith("-wal") || name.endsWith("-shm"));
}

async function spawnCliAndWaitReady(
  env: Record<string, string>,
  trackedChildren: Set<ChildProcess>,
  onReadyBanner?: (child: ChildProcess, url: string) => void,
): Promise<{ child: ChildProcess; url: string; getLogs: () => { stdout: string; stderr: string } }> {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI_PATH], {
    env: {
      ...process.env,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  trackedChildren.add(child);

  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`CLI did not print ready banner.\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 15_000);

    const onData = (chunk: Buffer): void => {
      stdout += chunk.toString("utf8");
      const match = /Ember listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (match?.[1]) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.off("exit", onExit);
        onReadyBanner?.(child, match[1]);
        resolve(match[1]);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      reject(
        new Error(
          `CLI exited before ready (code=${code}, signal=${signal}).\nstdout: ${stdout}\nstderr: ${stderr}`,
        ),
      );
    };

    child.stdout.on("data", onData);
    child.once("exit", onExit);
  });

  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });

  return {
    child,
    url,
    getLogs: () => ({ stdout, stderr }),
  };
}

describe("Tier 5 Adversarial: CLI/Server Signal Hardening, Raw TCP Traversal, Transport Edge Cases & E2E Handle Guards", () => {
  const tracker = createServerTracker();
  const tempTracker = createTempTracker();
  const rawServers = new Set<NodeServer>();
  const rawSockets = new Set<net.Socket>();
  const rawWsClients = new Set<WsClient>();
  const rawChildren = new Set<ChildProcess>();

  afterEach(async () => {
    for (const ws of rawWsClients) {
      try {
        ws.terminate();
      } catch {
        // Ignore cleanup errors.
      }
    }
    rawWsClients.clear();

    for (const sock of rawSockets) {
      try {
        sock.destroy();
      } catch {
        // Ignore cleanup errors.
      }
    }
    rawSockets.clear();

    for (const child of rawChildren) {
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGKILL");
      }
    }
    rawChildren.clear();

    for (const srv of rawServers) {
      await srv.close().catch(() => {});
    }
    rawServers.clear();

    try {
      await tracker.cleanupAll();
    } finally {
      await tempTracker.cleanupAll();
    }
  });

  it("T5-5 (C2-1): CLI subprocess survives duplicate SIGTERM and SIGINT mid-shutdown with zero WAL sidecars, handles immediate SIGTERM on ready stdout, and exits 1 on invalid config / EADDRINUSE", async () => {
    const dir = await tempTracker.createDir("cli-signals");
    const dbUrl = dir.sqliteUrl("main.db");
    const searchDbUrl = dir.sqliteUrl("search.db");
    const baseEnv = {
      PORT: "0",
      HOST: "127.0.0.1",
      DB_URL: dbUrl,
      SEARCH_DB_URL: searchDbUrl,
      SESSION_SECRET: "t5-cli-secret",
      DISABLE_SSL: "1",
      EMBER_GUEST_SIGN_IN: "true",
    };

    // A. Double SIGTERM (40ms apart) with active stalling raw WS -> code 0, signal null, 0 WAL sidecars, state survives reopen.
    const runA = await spawnCliAndWaitReady(baseEnv, rawChildren);
    const signRes = await fetch(`${runA.url}/api/session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: runA.url,
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ name: "CliUser" }),
    });
    expect(signRes.status).toBe(201);
    const cookie = signRes.headers
      .getSetCookie()
      .map((c) => c.split(";")[0]!.trim())
      .find((c) => c.startsWith("session_token=") || c.startsWith("__Host-session_token="))!;
    expect(cookie).toBeTruthy();

    const roomRes = await fetch(`${runA.url}/api/rooms`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: runA.url,
        "Sec-Fetch-Site": "same-origin",
        Cookie: cookie,
      },
      body: JSON.stringify({ name: "CliSignalRoom", kind: "open" }),
    });
    expect(roomRes.status).toBe(201);
    const roomJson = (await roomRes.json()) as { room: { id: string } };

    const portA = Number(new URL(runA.url).port);
    const stallWsA = await openRawUpgradedWs(
      portA,
      roomSocketPath(roomJson.room.id),
      runA.url,
      cookie,
    );
    rawSockets.add(stallWsA.socket);

    const exitAPromise = waitForChildExit(runA.child);
    runA.child.kill("SIGTERM");
    setTimeout(() => {
      if (runA.child.exitCode === null) {
        runA.child.kill("SIGTERM");
      }
    }, 40);
    const exitA = await exitAPromise;
    expect(exitA).toEqual({ code: 0, signal: null });
    expect(await listWalSidecars(dir.dir)).toEqual([]);
    stallWsA.socket.destroy();

    // B. Cold reopen on exact same file: DB proves persisted user/room survived, then test double SIGINT (40ms apart).
    const runB = await spawnCliAndWaitReady(baseEnv, rawChildren);
    const bootRes = await fetch(`${runB.url}/api/bootstrap`, { headers: { Cookie: cookie } });
    expect(bootRes.status).toBe(200);
    const bootData = (await bootRes.json()) as { user: { name: string } | null };
    expect(bootData.user?.name).toBe("CliUser");

    const portB = Number(new URL(runB.url).port);
    const stallWsB = await openRawUpgradedWs(
      portB,
      roomSocketPath(roomJson.room.id),
      runB.url,
      cookie,
    );
    rawSockets.add(stallWsB.socket);

    const exitBPromise = waitForChildExit(runB.child);
    runB.child.kill("SIGINT");
    setTimeout(() => {
      if (runB.child.exitCode === null) {
        runB.child.kill("SIGINT");
      }
    }, 40);
    const exitB = await exitBPromise;
    expect(exitB).toEqual({ code: 0, signal: null });
    expect(await listWalSidecars(dir.dir)).toEqual([]);
    stallWsB.socket.destroy();

    // C. Immediate SIGTERM on the exact ready stdout chunk (zero delay) exits cleanly with code 0.
    const runC = await spawnCliAndWaitReady(baseEnv, rawChildren, (child) => {
      child.kill("SIGTERM");
    });
    const exitC = await waitForChildExit(runC.child);
    expect(exitC).toEqual({ code: 0, signal: null });

    // D. Invalid PORT, invalid STORAGE_BACKEND, and EADDRINUSE exit 1 cleanly.
    const badCases: Array<Record<string, string>> = [
      { PORT: "not-a-port" },
      { PORT: "70000" },
      { PORT: "0", STORAGE_BACKEND: "postgres" },
    ];
    for (const extraEnv of badCases) {
      const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI_PATH], {
        env: { ...process.env, ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
      });
      rawChildren.add(child);
      const exit = await waitForChildExit(child);
      expect(exit).toEqual({ code: 1, signal: null });
    }

    // EADDRINUSE check against an already-bound TCP port.
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const occupiedPort = (blocker.address() as net.AddressInfo).port;
    try {
      const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI_PATH], {
        env: {
          ...process.env,
          PORT: String(occupiedPort),
          HOST: "127.0.0.1",
          SESSION_SECRET: "eaddrinuse-secret",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      rawChildren.add(child);
      const exit = await waitForChildExit(child);
      expect(exit).toEqual({ code: 1, signal: null });
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  }, 30_000);

  it("T5-6 (C2-2): createNodeServer({ handleSignals: true }) subprocess with file: DB and stalling WS survives duplicate SIGTERM cleanly with zero WAL sidecars", async () => {
    const dir = await tempTracker.createDir("handle-signals");
    const dbUrl = dir.sqliteUrl("main.db");
    const searchDbUrl = dir.sqliteUrl("search.db");
    const scriptPath = dir.path("server-signals.mjs");

    await writeFile(
      scriptPath,
      `
import { createNodeServer } from ${JSON.stringify(INDEX_URL)};

const server = await createNodeServer({
  port: 0,
  handleSignals: true,
  hostOptions: {
    databaseUrl: ${JSON.stringify(dbUrl)},
    searchDatabaseUrl: ${JSON.stringify(searchDbUrl)},
    vars: {
      SESSION_SECRET: "t5-handle-signals-secret",
      DISABLE_SSL: "1",
      EMBER_GUEST_SIGN_IN: "true",
    },
  },
});

const origDispose = server.host.dispose.bind(server.host);
server.host.dispose = async () => {
  await origDispose();
  process.stdout.write("DISPOSE_DONE=true\\n");
};

process.stdout.write("READY=" + server.url + "\\n");
`,
      "utf8",
    );

    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", scriptPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    rawChildren.add(child);

    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });

    const serverUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Subprocess start timed out.\nstdout: ${stdout}\nstderr: ${stderr}`));
      }, 15_000);
      const onData = (chunk: Buffer): void => {
        stdout += chunk.toString("utf8");
        const m = /READY=(http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
        if (m?.[1]) {
          clearTimeout(timer);
          child.stdout.off("data", onData);
          child.off("exit", onExit);
          resolve(m[1]);
        }
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        reject(new Error(`Subprocess exited early code=${code} signal=${signal}\nstderr: ${stderr}`));
      };
      child.stdout.on("data", onData);
      child.once("exit", onExit);
    });
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });

    const signRes = await fetch(`${serverUrl}/api/session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: serverUrl,
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ name: "SigServerUser" }),
    });
    expect(signRes.status).toBe(201);
    const cookie = signRes.headers
      .getSetCookie()
      .map((c) => c.split(";")[0]!.trim())
      .find((c) => c.startsWith("session_token=") || c.startsWith("__Host-session_token="))!;

    const roomRes = await fetch(`${serverUrl}/api/rooms`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: serverUrl,
        "Sec-Fetch-Site": "same-origin",
        Cookie: cookie,
      },
      body: JSON.stringify({ name: "SigServerRoom", kind: "open" }),
    });
    expect(roomRes.status).toBe(201);
    const roomId = ((await roomRes.json()) as { room: { id: string } }).room.id;

    const port = Number(new URL(serverUrl).port);
    const stallWs = await openRawUpgradedWs(port, roomSocketPath(roomId), serverUrl, cookie);
    rawSockets.add(stallWs.socket);

    const exitPromise = waitForChildExit(child);
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
      }
    }, 40);

    const exit = await exitPromise;
    expect(exit).toEqual({ code: 0, signal: null });
    expect(stdout).toContain("DISPOSE_DONE=true");
    expect(await listWalSidecars(dir.dir)).toEqual([]);
  }, 25_000);

  it("T5-7 (C2-5): Raw un-normalized TCP & http.request path-traversal and symlink escape matrix (23 vectors) blocks every escape with zero canary leaks", async () => {
    const outerDir = await tempTracker.createDir("traversal-matrix");
    const canarySecret = "TOP_SECRET_CANARY_EMBER_T5_987654321";
    const canaryPath = outerDir.path("canary.txt");
    await writeFile(canaryPath, canarySecret, "utf8");

    const assetsParent = await tempTracker.createDir("traversal-assets");
    const fixture = await createStaticAssetsFixture(assetsParent);

    // Place canary right next to fixture.dir as well (parent of assetsDir) so `../canary.txt` targets a real file.
    const adjacentCanary = path.join(path.dirname(fixture.dir), "canary.txt");
    await writeFile(adjacentCanary, canarySecret, "utf8");

    // Create symlinks inside both assetsDir/assets and assetsDir root pointing outside assetsDir.
    await symlink(canaryPath, path.join(fixture.dir, "assets", "escape-link.txt"));
    await symlink(canaryPath, path.join(fixture.dir, "escape-root.txt"));

    const server = await tracker.startServer({
      persistent: false,
      assetsDir: fixture.dir,
    });

    // Confirm legitimate static asset still returns 200 before matrix.
    const baseline = await sendRawHttpRequest(server.port, "/assets/app.js");
    expect(baseline.statusCode).toBe(200);
    expect(baseline.body).toContain("emberAssetLoaded");

    // All 23 un-normalized vectors sent directly over raw TCP (bypassing WHATWG URL normalization).
    const rawTcpVectors: ReadonlyArray<{ label: string; requestTarget: string }> = [
      { label: "1. raw .. static", requestTarget: "/assets/../../canary.txt" },
      { label: "2. raw .. root", requestTarget: "/../canary.txt" },
      { label: "3. %2e%2e static", requestTarget: "/assets/%2e%2e/%2e%2e/canary.txt" },
      { label: "4. %2e%2e root", requestTarget: "/%2e%2e/canary.txt" },
      { label: "5. %2E%2E static", requestTarget: "/assets/%2E%2E/%2E%2E/canary.txt" },
      { label: "6. %2E%2E root", requestTarget: "/%2E%2E/canary.txt" },
      { label: "7. ..%2f static", requestTarget: "/assets/..%2f..%2fcanary.txt" },
      { label: "8. %2e%2e%2f static", requestTarget: "/assets/%2e%2e%2f%2e%2e%2fcanary.txt" },
      { label: "9. %2E%2E%2F root", requestTarget: "/%2E%2E%2Fcanary.txt" },
      { label: "10. %252e%252e static", requestTarget: "/assets/%252e%252e/%252e%252e/canary.txt" },
      { label: "11. %252e%252e%252f root", requestTarget: "/%252e%252e%252fcanary.txt" },
      { label: "12. raw backslash static", requestTarget: "/assets/..\\..\\canary.txt" },
      { label: "13. raw backslash root", requestTarget: "/..\\canary.txt" },
      { label: "14. %5c static", requestTarget: "/assets/..%5c..%5ccanary.txt" },
      { label: "15. %5C root", requestTarget: "/%2e%2e%5Ccanary.txt" },
      { label: "16. %00 static suffix", requestTarget: "/assets/app.js%00.txt" },
      { label: "17. %00 traversal", requestTarget: "/assets/%2e%2e/canary.txt%00" },
      { label: "18. malformed %ZZ", requestTarget: "/assets/%ZZ/app.js" },
      { label: "19. truncated %2", requestTarget: "/assets/%2" },
      { label: "20. protocol-relative //", requestTarget: "//../canary.txt" },
      { label: "21. static symlink escape", requestTarget: "/assets/escape-link.txt" },
      { label: "22. root symlink escape", requestTarget: "/escape-root.txt" },
      {
        label: "23. absolute-form traversal",
        requestTarget: `http://127.0.0.1:${server.port}/assets/../../canary.txt`,
      },
    ];
    expect(rawTcpVectors).toHaveLength(23);

    for (const vec of rawTcpVectors) {
      const res = await sendRawTcp(
        server.port,
        `GET ${vec.requestTarget} HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
      );
      expect([400, 403, 404], `${vec.label} (${vec.requestTarget}) -> ${res.statusLine}`).toContain(
        res.statusCode,
      );
      expect(res.body, `${vec.label} leaked canary`).not.toContain(canarySecret);
      expect(res.raw, `${vec.label} leaked canary in raw`).not.toContain(canarySecret);
    }

    // Spot-check un-normalized node:http.request client path as well.
    for (const httpPath of [
      "/assets/%2e%2e/%2e%2e/canary.txt",
      "/assets/..%2f..%2fcanary.txt",
      "/assets/escape-link.txt",
      "/escape-root.txt",
    ]) {
      const res = await sendRawHttpRequest(server.port, httpPath);
      expect([400, 403, 404], `http.request ${httpPath}`).toContain(res.statusCode);
      expect(res.body).not.toContain(canarySecret);
    }

    // Server remains healthy after full traversal matrix.
    const postCheck = await sendRawHttpRequest(server.port, "/assets/app.js");
    expect(postCheck.statusCode).toBe(200);
  });

  it("T5-8 (C2-5): Raw TCP mid-upload reset against DiskFileStore leaks zero tmp files and mid-streaming-response reset cancels ReadableStream cleanly", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const dir = await tempTracker.createDir("tcp-reset");
    const filesDir = dir.path("files");
    await mkdir(filesDir, { recursive: true });

    let streamCancelled = false;
    let chunksSent = 0;

    class DummyDo extends DurableObject {}
    const streamWorker: WorkerModule = {
      default: {
        async fetch(req, env) {
          const pathname = new URL(req.url).pathname;
          if (pathname === "/upload" && req.method === "POST") {
            try {
              await env.FILES!.put("aborted-upload.bin", req.body);
              return new Response("uploaded", { status: 201 });
            } catch {
              return new Response("upload-aborted", { status: 499 });
            }
          }
          if (pathname === "/stream") {
            let timer: ReturnType<typeof setInterval> | undefined;
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                const chunk = new Uint8Array(8 * 1024).fill(0x78);
                timer = setInterval(() => {
                  chunksSent += 1;
                  try {
                    controller.enqueue(chunk);
                  } catch {
                    clearInterval(timer);
                  }
                }, 15);
              },
              cancel() {
                streamCancelled = true;
                if (timer !== undefined) {
                  clearInterval(timer);
                }
              },
            });
            return new Response(body, {
              status: 200,
              headers: { "Content-Type": "application/octet-stream" },
            });
          }
          return new Response("healthy", { status: 200 });
        },
      },
      ChatRoom: DummyDo,
      Workspace: DummyDo,
      SearchIndex: DummyDo,
      PasswordHasher: DummyDo,
      Unfurler: DummyDo,
      AppConnector: DummyDo,
      OutsideAi: DummyDo,
    };

    try {
      const server = await createNodeServer({
        port: 0,
        hostOptions: {
          workerModule: streamWorker,
          autoMigrate: false,
          filesDir,
        },
      });
      rawServers.add(server);

      // 1. Mid-upload TCP reset: announce 1 MiB body, write 32 KiB, then destroy TCP socket abruptly.
      await new Promise<void>((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port: server.port });
        rawSockets.add(sock);
        sock.on("error", () => {});
        sock.once("connect", () => {
          const partial = Buffer.alloc(32 * 1024, 0x41);
          sock.write(
            `POST /upload HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n` +
              `Content-Length: ${1024 * 1024}\r\n\r\n`,
          );
          sock.write(partial, () => {
            setTimeout(() => {
              sock.destroy();
              resolve();
            }, 30);
          });
        });
        sock.once("error", reject);
      });

      // Wait for DiskFileStore tmp cleanup and verify zero orphaned tmp/ entries & uncommitted key.
      const tmpDir = path.join(filesDir, "tmp");
      await pollUntil(
        async () => {
          try {
            const entries = await readdir(tmpDir);
            return entries.length === 0 ? true : false;
          } catch {
            return true;
          }
        },
        { timeoutMs: 3_000, message: "DiskFileStore tmp cleanup after aborted upload" },
      );
      expect(await server.host.env.FILES!.head("aborted-upload.bin")).toBeNull();

      // Server remains completely healthy.
      const health = await fetch(`${server.url}/health`);
      expect(health.status).toBe(200);
      expect(await health.text()).toBe("healthy");

      // 2. Mid-streaming-response TCP reset cancels ReadableStream cleanly.
      await new Promise<void>((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port: server.port });
        rawSockets.add(sock);
        let received = 0;
        sock.on("error", () => {});
        sock.on("data", (chunk: Buffer) => {
          received += chunk.byteLength;
          if (received >= 16 * 1024) {
            sock.destroy();
            resolve();
          }
        });
        sock.once("connect", () => {
          sock.write(
            `GET /stream HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
          );
        });
        setTimeout(() => reject(new Error("Stream reset test timed out")), 5_000).unref();
      });

      await pollUntil(() => streamCancelled, {
        timeoutMs: 3_000,
        message: "ReadableStream.cancel() after mid-response TCP destroy",
      });
      expect(chunksSent).toBeGreaterThanOrEqual(2);

      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("T5-9 (C2-3 + C2-5): Raw WS transport edge cases — non-GET POST upgrade, Upgrade: h2c, upgrade throw, already-accepted rogue 101, empty 1005 & abrupt 1006 close on Ember DOs, binary subarray byteOffset > 0, and pipelined WS head frame", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      // Part 1: Real Ember Worker & DOs (ChatRoom + Workspace) empty 1005 close, abrupt 1006 drop, POST & h2c rejection.
      const emberServer = await tracker.startServer({ persistent: false });
      const ada = await setupWorkspace(emberServer);
      const cookie = ada.client.cookieHeader()!;

      const postUpgrade = await sendRawTcp(
        emberServer.port,
        `POST ${roomSocketPath(ada.room.id)} HTTP/1.1\r\nHost: 127.0.0.1:${emberServer.port}\r\n` +
          `Origin: ${emberServer.url}\r\nCookie: ${cookie}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
      expect(postUpgrade.statusCode).toBe(400);

      const h2cUpgrade = await sendRawTcp(
        emberServer.port,
        `GET ${roomSocketPath(ada.room.id)} HTTP/1.1\r\nHost: 127.0.0.1:${emberServer.port}\r\n` +
          `Origin: ${emberServer.url}\r\nCookie: ${cookie}\r\nUpgrade: h2c\r\nConnection: Upgrade\r\n\r\n`,
      );
      expect(h2cUpgrade.statusCode).toBe(400);

      // ChatRoom empty 1005 close frame -> 0 leaked DO sockets.
      const roomConn1 = await openRawUpgradedWs(
        emberServer.port,
        roomSocketPath(ada.room.id),
        emberServer.url,
        cookie,
      );
      rawSockets.add(roomConn1.socket);
      const roomStub = emberServer.host.env.CHAT_ROOM.getByName(ada.room.id);
      await pollUntil(
        async () =>
          (await emberServer.host.runInDurableObject(roomStub, (_i, s) => s.getWebSockets().length)) ===
          1,
        { timeoutMs: 3_000, message: "ChatRoom accepted socket" },
      );
      roomConn1.socket.write(buildMaskedClientFrame(0x8, Buffer.alloc(0)));
      await pollUntil(
        async () =>
          (await emberServer.host.runInDurableObject(roomStub, (_i, s) => s.getWebSockets().length)) ===
          0,
        { timeoutMs: 3_000, message: "ChatRoom 0 sockets after 1005 empty close" },
      );
      roomConn1.socket.destroy();

      // Workspace empty 1005 close frame -> 0 leaked DO sockets.
      const wsConn = await openRawUpgradedWs(
        emberServer.port,
        workspaceSocketPath(),
        emberServer.url,
        cookie,
      );
      rawSockets.add(wsConn.socket);
      const wsStub = emberServer.host.env.WORKSPACE.getByName("workspace");
      await pollUntil(
        async () =>
          (await emberServer.host.runInDurableObject(wsStub, (_i, s) => s.getWebSockets().length)) ===
          1,
        { timeoutMs: 3_000, message: "Workspace accepted socket" },
      );
      wsConn.socket.write(buildMaskedClientFrame(0x8, Buffer.alloc(0)));
      await pollUntil(
        async () =>
          (await emberServer.host.runInDurableObject(wsStub, (_i, s) => s.getWebSockets().length)) ===
          0,
        { timeoutMs: 3_000, message: "Workspace 0 sockets after 1005 empty close" },
      );
      wsConn.socket.destroy();

      // ChatRoom abrupt TCP drop (1006) -> 0 leaked DO sockets.
      const roomConn2 = await openRawUpgradedWs(
        emberServer.port,
        roomSocketPath(ada.room.id),
        emberServer.url,
        cookie,
      );
      rawSockets.add(roomConn2.socket);
      await pollUntil(
        async () =>
          (await emberServer.host.runInDurableObject(roomStub, (_i, s) => s.getWebSockets().length)) ===
          1,
        { timeoutMs: 3_000, message: "ChatRoom accepted second socket" },
      );
      roomConn2.socket.destroy();
      await pollUntil(
        async () =>
          (await emberServer.host.runInDurableObject(roomStub, (_i, s) => s.getWebSockets().length)) ===
          0,
        { timeoutMs: 3_000, message: "ChatRoom 0 sockets after abrupt 1006 TCP drop" },
      );

      // Part 2: Custom Worker edge routes — upgrade throw (500), already-accepted rogue 101 (C2-3),
      // binary subarray byteOffset > 0, and pipelined WS head frame.
      let acceptedClientWs: NodeWebSocketLike | null = null;
      let acceptedServerWs: NodeWebSocketLike | null = null;
      let acceptedClose: { code: number; reason: string; wasClean: boolean } | null = null;
      const pipelinedMessages: string[] = [];

      class DummyDo extends DurableObject {}
      const edgeMod: WorkerModule = {
        default: {
          fetch(req) {
            const pathname = new URL(req.url).pathname;
            if (pathname === "/upgrade-throw") {
              throw new Error("upgrade-boom");
            }
            if (pathname === "/rogue-101-accepted") {
              const pair = new WebSocketPair();
              acceptedClientWs = pair[0];
              acceptedServerWs = pair[1];
              pair[0].accept();
              pair[1].accept();
              pair[1].addEventListener("close", (ev) => {
                const ce = ev as CloseEvent;
                acceptedClose = { code: ce.code, reason: ce.reason, wasClean: ce.wasClean };
              });
              return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
            }
            if (pathname === "/subarray") {
              const pair = new WebSocketPair();
              pair[1].accept();
              const backing = new Uint8Array([1, 2, 3, 4, 10, 20, 30, 99, 100]);
              const slice = new Uint8Array(backing.buffer, 4, 3);
              pair[1].send(slice);
              pair[1].close(1000, "sent-subarray");
              return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
            }
            if (pathname === "/pipelined") {
              const pair = new WebSocketPair();
              pair[1].accept();
              pair[1].addEventListener("message", (ev) => {
                const msg = String(ev.data);
                pipelinedMessages.push(msg);
                pair[1].send(`echo:${msg}`);
              });
              return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
            }
            return new Response("ok");
          },
        },
        ChatRoom: DummyDo,
        Workspace: DummyDo,
        SearchIndex: DummyDo,
        PasswordHasher: DummyDo,
        Unfurler: DummyDo,
        AppConnector: DummyDo,
        OutsideAi: DummyDo,
      };

      const edgeServer = await createNodeServer({
        port: 0,
        hostOptions: { workerModule: edgeMod, autoMigrate: false },
      });
      rawServers.add(edgeServer);

      // Worker throw during upgrade -> 500.
      const throwUpgrade = await sendRawTcp(
        edgeServer.port,
        `GET /upgrade-throw HTTP/1.1\r\nHost: 127.0.0.1:${edgeServer.port}\r\n` +
          `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
      expect(throwUpgrade.statusCode).toBe(500);

      // C2-3: Rogue 101 with already-accepted clientWs -> HTTP 400 + both ends CLOSED + 1006 close event.
      const rogueRes = await fetch(`${edgeServer.url}/rogue-101-accepted`);
      expect(rogueRes.status).toBe(400);
      await pollUntil(() => acceptedClose !== null, {
        timeoutMs: 2_000,
        message: "already-accepted rogue 101 close event",
      });
      expect(acceptedClientWs!.readyState).toBe(3);
      expect(acceptedServerWs!.readyState).toBe(3);
      expect(acceptedClose).toEqual({
        code: 1006,
        reason: "Upgrade aborted",
        wasClean: false,
      });

      // Binary subarray with byteOffset > 0 delivers exact 3 bytes [10, 20, 30].
      const receivedBinary = await new Promise<number[]>((resolve, reject) => {
        const ws = new WsClient(`${edgeServer.url.replace("http://", "ws://")}/subarray`);
        rawWsClients.add(ws);
        ws.on("message", (data, isBinary) => {
          expect(isBinary).toBe(true);
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          resolve([...buf]);
        });
        ws.on("error", reject);
      });
      expect(receivedBinary).toEqual([10, 20, 30]);

      // Pipelined WS frame sent immediately in the same TCP write as the HTTP Upgrade request.
      const pipelinedFrame = buildMaskedClientFrame(0x1, Buffer.from("pipelined-hello", "utf8"));
      const pipeConn = await openRawUpgradedWs(
        edgeServer.port,
        "/pipelined",
        edgeServer.url,
        undefined,
        pipelinedFrame,
      );
      rawSockets.add(pipeConn.socket);

      const echoedChunks: Buffer[] = pipeConn.extraBytes.byteLength > 0 ? [pipeConn.extraBytes] : [];
      pipeConn.socket.on("data", (chunk: Buffer) => echoedChunks.push(chunk));

      await pollUntil(
        () =>
          pipelinedMessages.includes("pipelined-hello") &&
          Buffer.concat(echoedChunks).toString("utf8").includes("echo:pipelined-hello"),
        { timeoutMs: 3_000, message: "pipelined WS frame echo" },
      );
      expect(pipelinedMessages).toEqual(["pipelined-hello"]);
      pipeConn.socket.destroy();

      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("T5-10 (C2-6): E2eHostHandle.restart() and E2eServerHandle.restart() reject after dispose/close and keep safe disposed state on mid-restart failure", async () => {
    // 1. E2eHostHandle.restart() after dispose() rejects without spawning or leaking a host.
    const localTracker1 = createServerTracker();
    try {
      const hostHandle = await localTracker1.startHost({ persistent: true });
      const origHost = hostHandle.host;
      await hostHandle.dispose();

      await expect(hostHandle.restart()).rejects.toThrow(/Cannot restart a disposed E2eHostHandle/i);
      expect(hostHandle.host).toBe(origHost);
    } finally {
      await localTracker1.cleanupAll();
    }

    // 2. E2eServerHandle.restart() after close() rejects without spawning or leaking a server/host.
    const localTracker2 = createServerTracker();
    try {
      const serverHandle = await localTracker2.startServer({ persistent: true });
      const origServer = serverHandle.server;
      await serverHandle.close();

      await expect(serverHandle.restart()).rejects.toThrow(/Cannot restart a closed E2eServerHandle/i);
      expect(serverHandle.server).toBe(origServer);
    } finally {
      await localTracker2.cleanupAll();
    }

    // 3. Mid-restart failure in E2eHostHandle.restart() leaves handle safely marked disposed (no double-dispose).
    const localTracker3 = createServerTracker();
    let disposeCalls = 0;
    try {
      const hostHandle = await localTracker3.startHost({ persistent: true });
      const origDispose = hostHandle.host.dispose.bind(hostHandle.host);
      hostHandle.host.dispose = async () => {
        disposeCalls += 1;
        await origDispose();
      };

      const failingOverrides: Record<string, unknown> = {};
      Object.defineProperty(failingOverrides, "BOOM", {
        enumerable: true,
        get() {
          throw new Error("simulated-mid-restart-failure");
        },
      });

      await expect(hostHandle.restart(failingOverrides)).rejects.toThrow(
        "simulated-mid-restart-failure",
      );
      expect(disposeCalls).toBe(1);

      // Handle stays disposed: subsequent restart() rejects and cleanupAll() does NOT double-dispose.
      await expect(hostHandle.restart()).rejects.toThrow(/Cannot restart a disposed E2eHostHandle/i);
      await localTracker3.cleanupAll();
      expect(disposeCalls).toBe(1);
    } finally {
      await localTracker3.cleanupAll();
    }
  });

  it("T5-11 (R3-C2-1): cross-vi.resetModules() file SQLite WAL bridge prevents split-WAL data loss and preserves D1 detailed ops", async () => {
    const tmp = await tempTracker.createDir("t5-11-wal-d1");
    const dir = tmp.dir;
    const dbPath = tmp.path("wal-shared.db");
    const dbUrl = tmp.sqliteUrl("wal-shared.db");

    const libsql = await LibsqlDb.open(dbUrl);
    try {
      await libsql.run(
        "CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT, data BLOB)",
      );
      await libsql.run("INSERT INTO notes (label) VALUES (?)", "row-1-libsql");

      vi.resetModules();
      const reloadedIndex = await import("../../../src/index.ts");

      // 1. Cross-reload createD1Shim(preReloadLibsqlDb) keeps binary bindings, meta, and 0-row columnNames.
      const crossD1 = reloadedIndex.createD1Shim(libsql);
      const bin = new Uint8Array([1, 2, 3, 254, 255]);
      const writeRes = await crossD1
        .prepare("INSERT INTO notes (label, data) VALUES (?, ?)")
        .bind("row-bin-d1", bin)
        .run();
      expect(writeRes.meta.rows_written).toBe(1);
      expect(writeRes.meta.last_row_id).toBe(2);

      const fetched = await crossD1
        .prepare("SELECT data FROM notes WHERE label = ?")
        .bind("row-bin-d1")
        .first<{ data: Uint8Array | ArrayBuffer }>();
      const bytes =
        fetched?.data instanceof Uint8Array
          ? [...fetched.data]
          : fetched?.data instanceof ArrayBuffer
            ? [...new Uint8Array(fetched.data)]
            : [];
      expect(bytes).toEqual([1, 2, 3, 254, 255]);

      const zeroRaw = await crossD1
        .prepare("SELECT id, label, data FROM notes WHERE 1 = 0")
        .raw({ columnNames: true });
      expect(zeroRaw).toEqual([["id", "label", "data"]]);

      // 2. Post-reload createSyncSqlStorage closing while pre-reload LibsqlDb is open preserves -wal/-shm.
      const sync1 = reloadedIndex.createSyncSqlStorage({ filename: dbPath, wal: true });
      try {
        sync1.exec("INSERT INTO notes (label) VALUES (?)", "row-2-sync1");
      } finally {
        sync1.close?.();
      }
      expect(existsSync(`${dbPath}-wal`)).toBe(true);
      expect(existsSync(`${dbPath}-shm`)).toBe(true);

      // Live pre-reload LibsqlDb appends row-3 into the intact shared WAL.
      await libsql.run("INSERT INTO notes (label) VALUES (?)", "row-3-libsql");

      // Fresh post-reload sync2 sees all prior committed rows and appends row-4.
      const sync2 = reloadedIndex.createSyncSqlStorage({ filename: dbPath, wal: true });
      try {
        const beforeLabels = sync2
          .exec<{ label: string }>("SELECT label FROM notes ORDER BY id")
          .toArray()
          .map((r) => r.label);
        expect(beforeLabels).toEqual(["row-1-libsql", "row-bin-d1", "row-2-sync1", "row-3-libsql"]);
        sync2.exec("INSERT INTO notes (label) VALUES (?)", "row-4-sync2");
      } finally {
        sync2.close?.();
      }
    } finally {
      await libsql.close();
    }

    // Final close removes -wal/-shm cleanly and all 5 rows persist on fresh reopen.
    expect(await listWalSidecars(dir)).toEqual([]);
    const checkDb = await LibsqlDb.open(dbUrl);
    try {
      const d1Check = createD1Shim(checkDb);
      const { results } = await d1Check
        .prepare("SELECT label FROM notes ORDER BY id")
        .all<{ label: string }>();
      expect(results.map((r) => r.label)).toEqual([
        "row-1-libsql",
        "row-bin-d1",
        "row-2-sync1",
        "row-3-libsql",
        "row-4-sync2",
      ]);

      // Verify pre-reload createSyncSqlStorage can also read cleanly and leaves zero sidecars.
      const checkSync = createSyncSqlStorage({ filename: dbPath, wal: true });
      try {
        expect(
          checkSync
            .exec<{ c: number }>("SELECT COUNT(*) AS c FROM notes")
            .one().c,
        ).toBe(5);
      } finally {
        checkSync.close?.();
      }
    } finally {
      await checkDb.close();
    }
    expect(await listWalSidecars(dir)).toEqual([]);
  });

  it("T5-12 (R3-C2-2 & R3-C2-3): cross-reload host waitUntil FIFO dispose, same-module handler unwind, and failing constructor globals rollback stay intact", async () => {
    class MiniDo extends DurableObject {}
    const makeWorker = (onBg?: () => Promise<void>): WorkerModule => ({
      default: {
        fetch(req: Request): Response {
          if (new URL(req.url).pathname === "/bg" && onBg !== undefined) {
            waitUntil(onBg());
            return new Response("bg-queued");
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
      const deferred = new Promise<void>((resolve) => {
        release = resolve;
      });
      waitUntil(deferred);
      let resolved = false;
      const drainP = drainWaitUntil().then(() => {
        resolved = true;
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(resolved).toBe(false);
      release();
      await drainP;
      expect(resolved).toBe(true);
    };

    const activeLocalHosts = new Set<NodeHost>();
    const hadGlobals = isGlobalsInstalled();

    try {
      // 1. Cross-reload overlapping hosts + FIFO dispose (R3-C2-2a).
      let release1!: () => void;
      const bg1 = new Promise<void>((resolve) => {
        release1 = resolve;
      });
      let release2!: () => void;
      const bg2 = new Promise<void>((resolve) => {
        release2 = resolve;
      });

      const host1 = await createNodeHost({
        workerModule: makeWorker(() => bg1),
        databaseUrl: ":memory:",
        searchDatabaseUrl: ":memory:",
        syncSearchSqlBridge: false,
        autoMigrate: false,
      });
      activeLocalHosts.add(host1);

      vi.resetModules();
      const reloadedIndex = await import("../../../src/index.ts");

      const host2 = await reloadedIndex.createNodeHost({
        workerModule: makeWorker(() => bg2),
        databaseUrl: ":memory:",
        searchDatabaseUrl: ":memory:",
        syncSearchSqlBridge: false,
        autoMigrate: false,
      });
      activeLocalHosts.add(host2);

      expect(await (await host1.fetch("https://ember.test/bg")).text()).toBe("bg-queued");
      expect(await (await host2.fetch("https://ember.test/bg")).text()).toBe("bg-queued");

      // FIFO dispose: dispose host1 first, then host2.
      activeLocalHosts.delete(host1);
      await host1.dispose();
      expect(await (await host2.fetch("https://ember.test/bg")).text()).toBe("bg-queued");
      release1();
      release2();

      activeLocalHosts.delete(host2);
      await host2.dispose();
      await assertDefaultDrainBlocks();

      // 2. Same-module outer -> host -> inner -> host.dispose() -> restoreInner() (R3-C2-2b).
      const outerCaptured: Promise<unknown>[] = [];
      const innerCaptured: Promise<unknown>[] = [];
      const restoreOuter = setWaitUntilHandler((p) => {
        outerCaptured.push(p);
      });
      const hostMid = await createNodeHost({
        workerModule: makeWorker(),
        databaseUrl: ":memory:",
        searchDatabaseUrl: ":memory:",
        syncSearchSqlBridge: false,
        autoMigrate: false,
      });
      activeLocalHosts.add(hostMid);
      const restoreInner = setWaitUntilHandler((p) => {
        innerCaptured.push(p);
      });

      activeLocalHosts.delete(hostMid);
      await hostMid.dispose();

      const p1 = Promise.resolve("inner");
      waitUntil(p1);
      expect(innerCaptured).toEqual([p1]);

      restoreInner();
      const p2 = Promise.resolve("outer");
      waitUntil(p2);
      expect(outerCaptured).toEqual([p2]);

      restoreOuter();
      await assertDefaultDrainBlocks();

      // 3. Cross-reload failing constructor rollback must NOT uninstall globals under a live host (R3-C2-3).
      uninstallGlobals();
      expect(isGlobalsInstalled()).toBe(false);

      const failingPreHostP = createNodeHost({
        workerModule: makeWorker(),
        databaseUrl: ":memory:",
        syncSearchSqlBridge: true,
        migrations: [],
        searchMigrations: [{ name: "0001_bad.sql", queries: ["INVALID SQL SYNTAX"] }],
        autoMigrate: true,
        installGlobals: true,
      });

      const livePostHost = await reloadedIndex.createNodeHost({
        workerModule: makeWorker(),
        databaseUrl: ":memory:",
        searchDatabaseUrl: ":memory:",
        syncSearchSqlBridge: false,
        autoMigrate: false,
        installGlobals: true,
      });
      activeLocalHosts.add(livePostHost);

      await expect(failingPreHostP).rejects.toThrow();

      expect(isGlobalsInstalled()).toBe(true);
      expect(reloadedIndex.isGlobalsInstalled()).toBe(true);
      expect(typeof workersGlobals().WebSocketPair).toBe("function");
      expect(typeof workersGlobals().scheduler.wait).toBe("function");

      activeLocalHosts.delete(livePostHost);
      await livePostHost.dispose();
    } finally {
      for (const h of activeLocalHosts) {
        await h.dispose().catch(() => {});
      }
      resetWaitUntil();
      if (hadGlobals) {
        installGlobals();
      } else {
        uninstallGlobals();
      }
    }
  });

  it("T5-13 (R3-C2-4 & SEAM-1): server upgrade path rejects forged 101 with 500, aborts non-101 orphaned sockets, and bridges cross-reload live TCP WebSockets & DO hibernation", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const hadGlobals = isGlobalsInstalled();

    let non101ClientWs: NodeWebSocketLike | null = null;
    let non101ServerWs: NodeWebSocketLike | null = null;
    let non101Close: { code: number; reason: string; wasClean: boolean } | null = null;

    let rogueUnaccClientWs: NodeWebSocketLike | null = null;
    let rogueUnaccServerWs: NodeWebSocketLike | null = null;
    let rogueUnaccClose: { code: number; reason: string; wasClean: boolean } | null = null;

    let rogueAccClientWs: NodeWebSocketLike | null = null;
    let rogueAccServerWs: NodeWebSocketLike | null = null;
    let rogueAccClose: { code: number; reason: string; wasClean: boolean } | null = null;

    class SeamDo extends DurableObject<NodeHostEnv> {
      override fetch(): Response {
        const g = workersGlobals();
        const pair = new g.WebSocketPair();
        this.ctx.setWebSocketAutoResponse(new g.WebSocketRequestResponsePair("ping", "pong"));
        this.ctx.acceptWebSocket(pair[1], ["seam-do"]);
        return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
      }

      override webSocketMessage(ws: NodeWebSocketLike, message: string | ArrayBuffer): void {
        const text = typeof message === "string" ? message : new TextDecoder().decode(message);
        ws.send(`do-echo:${text}`);
      }
    }

    const seamMod: WorkerModule = {
      default: {
        fetch(req: Request, env: NodeHostEnv): Response | Promise<Response> {
          const pathname = new URL(req.url).pathname;
          const g = workersGlobals();

          if (pathname === "/forged-101") {
            return new Response(null, {
              status: 101,
              webSocket: {} as unknown as WebSocket,
            } as ResponseInit);
          }
          if (pathname === "/bare-101") {
            const res = new Response("should-cancel", { status: 200 });
            Object.defineProperty(res, "status", { value: 101, configurable: true });
            return res;
          }
          if (pathname === "/non-101-ws") {
            const pair = new g.WebSocketPair();
            non101ClientWs = pair[0];
            non101ServerWs = pair[1];
            pair[1].accept();
            pair[1].addEventListener("close", (ev) => {
              const ce = ev as CloseEvent;
              non101Close = { code: ce.code, reason: ce.reason, wasClean: ce.wasClean };
            });
            const res = new Response("denied-ws", { status: 403 });
            Object.defineProperty(res, "webSocket", { value: pair[0], configurable: true });
            return res;
          }
          if (pathname === "/direct-echo") {
            const pair = new g.WebSocketPair();
            pair[1].accept();
            pair[1].addEventListener("message", (ev) => {
              if (typeof ev.data === "string") {
                pair[1].send(`direct:${ev.data}`);
              } else {
                pair[1].send(ev.data as ArrayBuffer);
              }
            });
            return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
          }
          if (pathname === "/do-ws") {
            return env.WORKSPACE.getByName("seam-1").fetch(req);
          }
          if (pathname === "/rogue-plain-101-unaccepted") {
            const pair = new g.WebSocketPair();
            rogueUnaccClientWs = pair[0];
            rogueUnaccServerWs = pair[1];
            pair[1].accept();
            pair[1].addEventListener("close", (ev) => {
              const ce = ev as CloseEvent;
              rogueUnaccClose = { code: ce.code, reason: ce.reason, wasClean: ce.wasClean };
            });
            return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
          }
          if (pathname === "/rogue-plain-101-accepted") {
            const pair = new g.WebSocketPair();
            rogueAccClientWs = pair[0];
            rogueAccServerWs = pair[1];
            pair[0].accept();
            pair[1].accept();
            pair[1].addEventListener("close", (ev) => {
              const ce = ev as CloseEvent;
              rogueAccClose = { code: ce.code, reason: ce.reason, wasClean: ce.wasClean };
            });
            return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
          }
          return new Response("seam-ok");
        },
      },
      ChatRoom: SeamDo,
      Workspace: SeamDo,
      SearchIndex: SeamDo,
      PasswordHasher: SeamDo,
      Unfurler: SeamDo,
      AppConnector: SeamDo,
      OutsideAi: SeamDo,
    };

    try {
      const server = await createNodeServer({
        port: 0,
        hostOptions: {
          workerModule: seamMod,
          autoMigrate: false,
          syncSearchSqlBridge: false,
        },
      });
      rawServers.add(server);

      // Reload barrel and re-install globals onto globalThis so newly created WebSocketPairs
      // come from a DIFFERENT module instance than the running pre-reload server.
      vi.resetModules();
      const reloadedIndex = await import("../../../src/index.ts");
      reloadedIndex.installGlobals();

      const probePair = new (workersGlobals().WebSocketPair)();
      expect(probePair[0] instanceof NodeWebSocket).toBe(false);
      probePair[0].accept();
      probePair[1].accept();
      probePair[0].close();
      probePair[1].close();

      const upgradeReq = (targetPath: string): string =>
        `GET ${targetPath} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${server.port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`;

      // 1. R3-C2-4: Forged 101 & bare 101 upgrades return HTTP 500 (never raw HTTP/1.1 101).
      const forged = await sendRawTcp(server.port, upgradeReq("/forged-101"));
      expect(forged.statusCode).toBe(500);
      expect(forged.raw).not.toContain("101 Switching Protocols");

      const bare = await sendRawTcp(server.port, upgradeReq("/bare-101"));
      expect(bare.statusCode).toBe(500);
      expect(bare.raw).not.toContain("101 Switching Protocols");

      // 2. R3-C2-4: Non-101 upgrade carrying a cross-reload NodeWebSocket delivers 403 and aborts both ends.
      const non101 = await sendRawTcp(server.port, upgradeReq("/non-101-ws"));
      expect(non101.statusCode).toBe(403);
      expect(non101.body).toBe("denied-ws");
      await pollUntil(() => non101Close !== null, {
        timeoutMs: 2_000,
        message: "non-101 upgrade orphaned WS close",
      });
      expect(non101ClientWs!.readyState).toBe(3);
      expect(non101ServerWs!.readyState).toBe(3);
      expect(non101Close).toEqual({
        code: 1006,
        reason: "Upgrade aborted",
        wasClean: false,
      });

      // 3. SEAM-1a: Cross-reload direct TCP `ws` upgrade echoes both text and binary frames.
      const directWs = new WsClient(`${server.url.replace("http://", "ws://")}/direct-echo`);
      rawWsClients.add(directWs);
      await new Promise<void>((resolve, reject) => {
        directWs.once("open", () => resolve());
        directWs.once("error", reject);
      });

      const directText = await new Promise<string>((resolve, reject) => {
        directWs.once("message", (data, isBinary) => {
          expect(isBinary).toBe(false);
          resolve(data.toString());
        });
        directWs.once("error", reject);
        directWs.send("hi-cross-reload");
      });
      expect(directText).toBe("direct:hi-cross-reload");

      const directBin = await new Promise<number[]>((resolve, reject) => {
        directWs.once("message", (data, isBinary) => {
          expect(isBinary).toBe(true);
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          resolve([...buf]);
        });
        directWs.once("error", reject);
        directWs.send(Buffer.from([7, 8, 9, 10]));
      });
      expect(directBin).toEqual([7, 8, 9, 10]);
      directWs.close(1000, "done");

      // 4. SEAM-1b: Cross-reload DO hibernation TCP `ws` upgrade handles auto-response & DO wake.
      const doWs = new WsClient(`${server.url.replace("http://", "ws://")}/do-ws`);
      rawWsClients.add(doWs);
      await new Promise<void>((resolve, reject) => {
        doWs.once("open", () => resolve());
        doWs.once("error", reject);
      });

      const pong = await new Promise<string>((resolve, reject) => {
        doWs.once("message", (data) => resolve(data.toString()));
        doWs.once("error", reject);
        doWs.send("ping");
      });
      expect(pong).toBe("pong");

      const doEcho = await new Promise<string>((resolve, reject) => {
        doWs.once("message", (data) => resolve(data.toString()));
        doWs.once("error", reject);
        doWs.send("hi-do");
      });
      expect(doEcho).toBe("do-echo:hi-do");

      // Verify DO socket tracked & cleans up when closed.
      const doStub = server.host.env.WORKSPACE.getByName("seam-1");
      expect(
        await server.host.runInDurableObject(
          doStub,
          (_inst, state: NodeDurableObjectState) => state.getWebSockets("seam-do").length,
        ),
      ).toBe(1);
      doWs.close(1000, "done");
      await pollUntil(
        async () =>
          (await server.host.runInDurableObject(
            doStub,
            (_inst, state: NodeDurableObjectState) => state.getWebSockets("seam-do").length,
          )) === 0,
        { timeoutMs: 2_000, message: "SEAM-1 DO socket closed" },
      );

      // 5. SEAM-1c: Rogue plain HTTP 101 with cross-reload WebSocketPair (unaccepted & accepted)
      //    returns HTTP 400 and aborts both ends via abortOrphanedNodeWebSocket.
      const rogueUnaccRes = await fetch(`${server.url}/rogue-plain-101-unaccepted`);
      expect(rogueUnaccRes.status).toBe(400);
      await pollUntil(() => rogueUnaccClose !== null, {
        timeoutMs: 2_000,
        message: "SEAM-1 rogue unaccepted 101 close",
      });
      expect(rogueUnaccClientWs!.readyState).toBe(3);
      expect(rogueUnaccServerWs!.readyState).toBe(3);
      expect(rogueUnaccClose).toEqual({
        code: 1006,
        reason: "Upgrade aborted",
        wasClean: false,
      });

      const rogueAccRes = await fetch(`${server.url}/rogue-plain-101-accepted`);
      expect(rogueAccRes.status).toBe(400);
      await pollUntil(() => rogueAccClose !== null, {
        timeoutMs: 2_000,
        message: "SEAM-1 rogue accepted 101 close",
      });
      expect(rogueAccClientWs!.readyState).toBe(3);
      expect(rogueAccServerWs!.readyState).toBe(3);
      expect(rogueAccClose).toEqual({
        code: 1006,
        reason: "Upgrade aborted",
        wasClean: false,
      });

      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      if (hadGlobals) {
        installGlobals();
      } else {
        uninstallGlobals();
      }
    }
  });

  it("T5-14: prototype-stripped, prototype-swapped, and wrapped WebSocketPair endpoints are rejected by DurableObjectState.acceptWebSocket() and createNodeServer 101 upgrades both same-module and across vi.resetModules() (R4-C1-1)", async () => {
    const hadGlobals = isGlobalsInstalled();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const makePair = (useGlobalPair: boolean): { 0: NodeWebSocketLike; 1: NodeWebSocketLike } =>
      useGlobalPair ? new (workersGlobals().WebSocketPair)() : new WebSocketPair();

    const makeTamperedEndpoints = (
      useGlobalPair: boolean,
    ): {
      stripped: NodeWebSocketLike;
      swapped: NodeWebSocketLike;
      derived: NodeWebSocketLike;
      proxied: NodeWebSocketLike;
    } => {
      const stripped = makePair(useGlobalPair)[0];
      Object.setPrototypeOf(stripped, null);

      const swapped = makePair(useGlobalPair)[0];
      Object.setPrototypeOf(swapped, {});

      const base = makePair(useGlobalPair)[0];
      const derived = Object.create(base) as NodeWebSocketLike;
      const proxied = new Proxy(base, {}) as NodeWebSocketLike;

      return { stripped, swapped, derived, proxied };
    };

    class GuardDo extends DurableObject<NodeHostEnv> {
      override fetch(req: Request): Response {
        const url = new URL(req.url);
        if (url.pathname === "/check-accept") {
          const useGlobalPair = url.searchParams.get("source") === "global";
          const variants = makeTamperedEndpoints(useGlobalPair);
          const errors: Record<string, string> = {};
          for (const [label, candidate] of Object.entries(variants)) {
            try {
              this.ctx.acceptWebSocket(candidate, [label]);
              errors[label] = "ACCEPTED";
            } catch (err) {
              errors[label] = err instanceof TypeError ? "TypeError" : String(err);
            }
          }
          return Response.json({ errors, count: this.ctx.getWebSockets().length });
        }
        return new Response("guard-ok");
      }
    }

    const guardMod: WorkerModule = {
      default: {
        fetch(req: Request, env: NodeHostEnv): Response | Promise<Response> {
          const url = new URL(req.url);
          const useGlobalPair = url.searchParams.get("source") === "global";

          if (url.pathname === "/do-check-accept") {
            return env.WORKSPACE.getByName("r4-c1-1").fetch(
              new Request(`http://do.internal/check-accept?source=${useGlobalPair ? "global" : "pre"}`),
            );
          }
          if (url.pathname === "/upgrade-stripped") {
            const pair = makePair(useGlobalPair);
            Object.setPrototypeOf(pair[0], null);
            return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
          }
          if (url.pathname === "/upgrade-swapped") {
            const pair = makePair(useGlobalPair);
            Object.setPrototypeOf(pair[0], {});
            return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
          }
          if (url.pathname === "/upgrade-derived") {
            const pair = makePair(useGlobalPair);
            const derived = Object.create(pair[0]) as NodeWebSocketLike;
            return new Response(null, { status: 101, webSocket: derived } as ResponseInit);
          }
          if (url.pathname === "/upgrade-proxied") {
            const pair = makePair(useGlobalPair);
            const proxied = new Proxy(pair[0], {}) as NodeWebSocketLike;
            return new Response(null, { status: 101, webSocket: proxied } as ResponseInit);
          }
          if (url.pathname === "/upgrade-intact") {
            const pair = makePair(useGlobalPair);
            pair[1].accept();
            pair[1].addEventListener("message", (ev) => {
              pair[1].send(`intact:${String(ev.data)}`);
            });
            return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
          }
          return new Response("ok");
        },
      },
      ChatRoom: GuardDo,
      Workspace: GuardDo,
      SearchIndex: GuardDo,
      PasswordHasher: GuardDo,
      Unfurler: GuardDo,
      AppConnector: GuardDo,
      OutsideAi: GuardDo,
    };

    let reloadedHost: NodeHost | null = null;
    try {
      const server = await createNodeServer({
        port: 0,
        hostOptions: {
          workerModule: guardMod,
          autoMigrate: false,
          syncSearchSqlBridge: false,
        },
      });
      rawServers.add(server);

      const upgradeReq = (targetPath: string): string =>
        `GET ${targetPath} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${server.port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`;

      const assertAllTamperedRejected = async (source: "pre" | "global"): Promise<void> => {
        const doRes = await fetch(`${server.url}/do-check-accept?source=${source}`);
        expect(doRes.status).toBe(200);
        const doBody = (await doRes.json()) as {
          errors: Record<string, string>;
          count: number;
        };
        expect(doBody).toEqual({
          errors: {
            stripped: "TypeError",
            swapped: "TypeError",
            derived: "TypeError",
            proxied: "TypeError",
          },
          count: 0,
        });

        for (const p of [
          `/upgrade-stripped?source=${source}`,
          `/upgrade-swapped?source=${source}`,
          `/upgrade-derived?source=${source}`,
          `/upgrade-proxied?source=${source}`,
        ]) {
          const tcpRes = await sendRawTcp(server.port, upgradeReq(p));
          expect(tcpRes.statusCode).toBe(500);
          expect(tcpRes.statusLine).toContain("500");
          expect(tcpRes.raw).not.toContain("101 Switching Protocols");
        }
      };

      // 1. Same-module rejection for DO.acceptWebSocket() and live createNodeServer 101 upgrades.
      await assertAllTamperedRejected("pre");

      // 2. Reload barrel + globals so globalThis.WebSocketPair produces cross-reload instances,
      //    then verify pre-reload DO + server reject tampered cross-reload endpoints while still
      //    upgrading intact cross-reload endpoints cleanly.
      vi.resetModules();
      const reloadedIndex = await import("../../../src/index.ts");
      reloadedIndex.installGlobals();

      const reloadedCheckPair = new (workersGlobals().WebSocketPair)();
      expect(reloadedCheckPair[0] instanceof NodeWebSocket).toBe(false);
      reloadedCheckPair[0].accept();
      reloadedCheckPair[1].accept();
      reloadedCheckPair[0].close();
      reloadedCheckPair[1].close();

      await assertAllTamperedRejected("global");

      // 3. Reverse cross-reload direction: post-reload DO rejects tampered pre-reload endpoints.
      reloadedHost = await reloadedIndex.createNodeHost({
        workerModule: guardMod,
        autoMigrate: false,
        syncSearchSqlBridge: false,
      });
      const reverseRes = await reloadedHost.fetch(
        new Request("http://reloaded.test/do-check-accept?source=pre"),
      );
      expect(reverseRes.status).toBe(200);
      expect(await reverseRes.json()).toEqual({
        errors: {
          stripped: "TypeError",
          swapped: "TypeError",
          derived: "TypeError",
          proxied: "TypeError",
        },
        count: 0,
      });

      // 4. Intact cross-reload 101 upgrade still succeeds over live TCP WebSocket.
      const ws = new WsClient(`${server.url.replace("http://", "ws://")}/upgrade-intact?source=global`);
      rawWsClients.add(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      const reply = await new Promise<string>((resolve, reject) => {
        ws.once("message", (data) => resolve(data.toString()));
        ws.once("error", reject);
        ws.send("still-alive");
      });
      expect(reply).toBe("intact:still-alive");
      ws.close(1000, "done");

      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      if (reloadedHost !== null) {
        await reloadedHost.dispose();
      }
      process.off("unhandledRejection", onUnhandled);
      if (hadGlobals) {
        installGlobals();
      } else {
        uninstallGlobals();
      }
    }
  });

  it("T5-15 (R5-C2-1 & R5-C2-2): already-accepted/bridged 101 upgrades reject with 500 before handleUpgrade (0 uncaught errors, active peer preserved) and Object.create/Proxy 101 wrappers enforce clone() guard, 400+abort on HTTP, and live WS upgrade across vi.resetModules()", async () => {
    const hadGlobals = isGlobalsInstalled();
    installGlobals();

    const uncaught: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUncaught = (err: unknown): void => {
      uncaught.push(err);
    };
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUnhandled);

    const makePair = (useGlobal: boolean): { 0: NodeWebSocketLike; 1: NodeWebSocketLike } =>
      useGlobal ? new (workersGlobals().WebSocketPair)() : new WebSocketPair();

    const make101Response = (useGlobal: boolean, client: NodeWebSocketLike): Response =>
      useGlobal
        ? new Response(null, { status: 101, webSocket: client } as ResponseInit)
        : new NodeResponse(null, { status: 101, webSocket: client });

    let acceptedPair: {
      client: NodeWebSocketLike;
      server: NodeWebSocketLike;
      close: { code: number; reason: string; wasClean: boolean } | null;
    } | null = null;
    let liveSharedClient: NodeWebSocketLike | null = null;
    const httpTrackedPairs: Array<{
      label: string;
      client: NodeWebSocketLike;
      server: NodeWebSocketLike;
      close: { code: number; reason: string; wasClean: boolean } | null;
    }> = [];
    const wsTrackedServers: NodeWebSocketLike[] = [];

    class DummyDo extends DurableObject {}
    const mod: WorkerModule = {
      default: {
        fetch(req: Request): Response {
          const url = new URL(req.url);
          const useGlobal = url.searchParams.get("source") === "global";
          const isUpgrade = (req.headers.get("upgrade") ?? "").toLowerCase() === "websocket";

          if (url.pathname === "/already-accepted") {
            const pair = makePair(useGlobal);
            const entry: {
              client: NodeWebSocketLike;
              server: NodeWebSocketLike;
              close: { code: number; reason: string; wasClean: boolean } | null;
            } = { client: pair[0], server: pair[1], close: null };
            acceptedPair = entry;
            pair[0].accept();
            pair[1].accept();
            pair[1].addEventListener("close", (ev) => {
              const ce = ev as CloseEvent;
              entry.close = { code: ce.code, reason: ce.reason, wasClean: ce.wasClean };
            });
            return make101Response(useGlobal, pair[0]);
          }
          if (url.pathname === "/reuse-first") {
            const pair = makePair(useGlobal);
            liveSharedClient = pair[0];
            pair[1].accept();
            pair[1].addEventListener("message", (ev) => {
              pair[1].send(`live1:${String(ev.data)}`);
            });
            return make101Response(useGlobal, pair[0]);
          }
          if (url.pathname === "/reuse-second") {
            return make101Response(useGlobal, liveSharedClient!);
          }
          if (url.pathname === "/closed-at-once") {
            const pair = makePair(useGlobal);
            pair[1].accept();
            pair[1].close(4004, "r5-close");
            return make101Response(useGlobal, pair[0]);
          }
          if (url.pathname === "/derived-101" || url.pathname === "/proxied-101") {
            const pair = makePair(useGlobal);
            pair[1].accept();
            if (isUpgrade) {
              wsTrackedServers.push(pair[1]);
              pair[1].addEventListener("message", (ev) => {
                pair[1].send(`${url.pathname}:${String(ev.data)}`);
              });
            } else {
              const record: {
                label: string;
                client: NodeWebSocketLike;
                server: NodeWebSocketLike;
                close: { code: number; reason: string; wasClean: boolean } | null;
              } = {
                label: `${url.pathname}:${useGlobal ? "global" : "pre"}`,
                client: pair[0],
                server: pair[1],
                close: null,
              };
              httpTrackedPairs.push(record);
              pair[1].addEventListener("close", (ev) => {
                const ce = ev as CloseEvent;
                record.close = { code: ce.code, reason: ce.reason, wasClean: ce.wasClean };
              });
            }
            const base101 = make101Response(useGlobal, pair[0]);
            return url.pathname === "/derived-101"
              ? (Object.create(base101) as Response)
              : new Proxy(base101, {});
          }
          if (url.pathname === "/null-proto-101") {
            const pair = makePair(useGlobal);
            const res = make101Response(useGlobal, pair[0]);
            Object.setPrototypeOf(res, null);
            return res;
          }
          return new Response("ok");
        },
      },
      ChatRoom: DummyDo,
      Workspace: DummyDo,
      SearchIndex: DummyDo,
      PasswordHasher: DummyDo,
      Unfurler: DummyDo,
      AppConnector: DummyDo,
      OutsideAi: DummyDo,
    };

    try {
      const server = await createNodeServer({
        port: 0,
        hostOptions: {
          workerModule: mod,
          autoMigrate: false,
          syncSearchSqlBridge: false,
        },
      });
      rawServers.add(server);

      const unmaskedWsFrame = Buffer.from([0x81, 0x05, ...Buffer.from("hello", "utf8")]);
      const rawUpgrade = (targetPath: string, head?: Buffer): Buffer => {
        const reqHead = Buffer.from(
          `GET ${targetPath} HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${server.port}\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
            `Sec-WebSocket-Version: 13\r\n\r\n`,
          "utf8",
        );
        return head ? Buffer.concat([reqHead, head]) : reqHead;
      };

      // --- Part 1 (R5-C2-1): already-accepted & already-bridged reuse with malformed TCP head ---
      const acceptedTcp = await sendRawTcp(
        server.port,
        rawUpgrade("/already-accepted", unmaskedWsFrame),
      );
      expect(acceptedTcp.statusCode).toBe(500);
      expect(acceptedTcp.raw).not.toContain("101 Switching Protocols");
      await pollUntil(() => acceptedPair !== null && acceptedPair.close !== null, {
        timeoutMs: 2_000,
        message: "already-accepted pair aborted cleanly",
      });
      expect(acceptedPair!.client.readyState).toBe(3);
      expect(acceptedPair!.server.readyState).toBe(3);
      expect(acceptedPair!.close).toEqual({
        code: 1006,
        reason: "Upgrade aborted",
        wasClean: false,
      });

      const client1 = new WsClient(`${server.url.replace("http://", "ws://")}/reuse-first`);
      rawWsClients.add(client1);
      let client1Closed = false;
      client1.on("close", () => {
        client1Closed = true;
      });
      await new Promise<void>((resolve, reject) => {
        client1.once("open", () => resolve());
        client1.once("error", reject);
      });
      expect(
        await new Promise<string>((resolve, reject) => {
          client1.once("message", (data) => resolve(data.toString()));
          client1.once("error", reject);
          client1.send("before");
        }),
      ).toBe("live1:before");

      const reuseTcp = await sendRawTcp(server.port, rawUpgrade("/reuse-second", unmaskedWsFrame));
      expect(reuseTcp.statusCode).toBe(500);
      expect(reuseTcp.raw).not.toContain("101 Switching Protocols");
      await new Promise((r) => setTimeout(r, 30));
      expect(client1Closed).toBe(false);
      expect(client1.readyState).toBe(WsClient.OPEN);
      expect(
        await new Promise<string>((resolve, reject) => {
          client1.once("message", (data) => resolve(data.toString()));
          client1.once("error", reject);
          client1.send("after");
        }),
      ).toBe("live1:after");
      client1.close(1000, "done");

      // SEAM-1 closedAtOnce(4004) continues to upgrade cleanly & deliver close code 4004.
      const closedAtOnce = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
        const ws = new WsClient(`${server.url.replace("http://", "ws://")}/closed-at-once`);
        rawWsClients.add(ws);
        ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
        ws.once("error", reject);
      });
      expect(closedAtOnce).toEqual({ code: 4004, reason: "r5-close" });

      // --- Part 2 (R5-C2-2): Object.create(res101) & Proxy(res101) same-module and cross-reload ---
      const verifyWrapped101 = async (source: "pre" | "global"): Promise<void> => {
        const pairCheck = makePair(source === "global");
        const baseCheck = make101Response(source === "global", pairCheck[0]);
        for (const wrapped of [Object.create(baseCheck) as Response, new Proxy(baseCheck, {})]) {
          expect(wrapped.status).toBe(101);
          expect(wrapped.ok).toBe(false);
          expect((wrapped as unknown as { webSocket: unknown }).webSocket).toBe(pairCheck[0]);
          expect(() => wrapped.clone()).toThrow(
            new TypeError("Cannot clone a response to a WebSocket handshake."),
          );
        }

        // Plain HTTP returns 400 (never 200 OK) and aborts both ends of WebSocketPair.
        const beforeCount = httpTrackedPairs.length;
        for (const route of ["/derived-101", "/proxied-101"]) {
          const httpRes = await fetch(`${server.url}${route}?source=${source}`);
          expect(httpRes.status).toBe(400);
        }
        await pollUntil(
          () =>
            httpTrackedPairs.length === beforeCount + 2 &&
            httpTrackedPairs.slice(beforeCount).every((entry) => entry.close !== null),
          { timeoutMs: 2_000, message: `HTTP wrapped 101 abort (${source})` },
        );
        for (const entry of httpTrackedPairs.slice(beforeCount)) {
          expect(entry.client.readyState).toBe(3);
          expect(entry.server.readyState).toBe(3);
          expect(entry.close).toEqual({
            code: 1006,
            reason: "Upgrade aborted",
            wasClean: false,
          });
        }

        // Live WS upgrade never serves 200 OK; upgrades, echoes, and closes with 0 leaked sockets.
        const wsBefore = wsTrackedServers.length;
        for (const route of ["/derived-101", "/proxied-101"]) {
          const ws = new WsClient(`${server.url.replace("http://", "ws://")}${route}?source=${source}`);
          rawWsClients.add(ws);
          await new Promise<void>((resolve, reject) => {
            ws.once("open", () => resolve());
            ws.once("error", reject);
          });
          const echoed = await new Promise<string>((resolve, reject) => {
            ws.once("message", (data) => resolve(data.toString()));
            ws.once("error", reject);
            ws.send(`ping-${source}`);
          });
          expect(echoed).toBe(`${route}:ping-${source}`);
          await new Promise<void>((resolve) => {
            ws.once("close", () => resolve());
            ws.close(1000, "clean");
          });
        }
        await pollUntil(
          () => wsTrackedServers.slice(wsBefore).every((srv) => srv.readyState === 3),
          { timeoutMs: 2_000, message: `WS wrapped 101 server teardown (${source})` },
        );
      };

      // Same-module verification.
      await verifyWrapped101("pre");

      // Cross-vi.resetModules() verification.
      vi.resetModules();
      const reloadedIndex = await import("../../../src/index.ts");
      reloadedIndex.installGlobals();
      await verifyWrapped101("global");

      // Object.setPrototypeOf(res101, null) continues to fail closed with HTTP 500.
      const nullProtoHttp = await fetch(`${server.url}/null-proto-101?source=global`);
      expect(nullProtoHttp.status).toBe(500);
      const nullProtoUpgrade = await sendRawTcp(
        server.port,
        rawUpgrade("/null-proto-101?source=global"),
      );
      expect(nullProtoUpgrade.statusCode).toBe(500);
      expect(nullProtoUpgrade.raw).not.toContain("101 Switching Protocols");

      await new Promise((r) => setTimeout(r, 30));
      expect(uncaught).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUnhandled);
      if (hadGlobals) {
        installGlobals();
      } else {
        uninstallGlobals();
      }
    }
  });
});
