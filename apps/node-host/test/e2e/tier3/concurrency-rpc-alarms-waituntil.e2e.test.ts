import { afterEach, describe, expect, it } from "vitest";
import {
  connectRoom,
  createRoom,
  htmlParagraph,
  joinWorkspace,
  setupWorkspace,
  type E2eRoom,
} from "../helpers/ember-fixtures.ts";
import {
  loadGlobalsApi,
  workersGlobals,
  type NodeDurableObjectStub,
} from "../helpers/node-host-api.ts";
import { createServerTracker } from "../helpers/server.ts";

interface WorkspaceProbeRpc {
  expectProbe(probe: string, answer: string): Promise<void>;
  takeProbe(probe: string): Promise<string | null>;
}

interface PasswordHasherRpc {
  hash(password: string): Promise<string>;
  verify(password: string, digest: string): Promise<{ matches: boolean; rehash: string | null }>;
}

interface OutsideAiRpc {
  answer(
    request: Request,
    access: {
      connectionId: string;
      userId: string;
      clientId: string;
      scopes: string[];
      resource: string | null;
    },
  ): Promise<Response>;
}

describe("Tier 3 Pairwise 5: blockConcurrencyWhile + Concurrent DO RPC + Alarms + waitUntil + scheduler.wait Abort", () => {
  const tracker = createServerTracker();
  let uninstallGlobalsFn: (() => void) | null = null;

  afterEach(async () => {
    try {
      await tracker.cleanupAll();
    } finally {
      if (uninstallGlobalsFn) {
        const fn = uninstallGlobalsFn;
        uninstallGlobalsFn = null;
        fn();
      }
    }
  });

  it("T3-5.1: chained blockConcurrencyWhile with outbound CHAT_ROOM RPC (LEGACY_ROOMS) serves concurrent HTTP requests without deadlock", async () => {
    // Setting LEGACY_ROOMS triggers two chained blockConcurrencyWhile calls in Workspace ctor,
    // the second issuing outbound CHAT_ROOM.getByName(id).authors(id) RPCs.
    const handle = await tracker.startHost({
      env: {
        LEGACY_ROOMS: "legacy-alpha,legacy-beta",
      },
    });

    const c1 = handle.createClient();
    const c2 = handle.createClient();
    const adminClient = handle.createClient();

    // Immediately fire 5 concurrent HTTP requests before Workspace startup finishes.
    const [boot1, health, boot2, firstRun, upJson] = await Promise.all([
      c1.get("/api/bootstrap"),
      c2.get("/api/health"),
      c2.get("/api/bootstrap"),
      adminClient.post("/api/first_run", {
        headers: { Authorization: `Bearer ${handle.setupToken}` },
        json: {
          name: "Ada Concurrency",
          emailAddress: "ada-conc@example.com",
          password: "concurrent startup pass",
        },
      }),
      c1.get("/up.json"),
    ]);

    expect(boot1.status).toBe(200);
    await boot1.body?.cancel();
    expect(health.status).toBe(200);
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true);
    expect(boot2.status).toBe(200);
    await boot2.body?.cancel();
    expect(firstRun.status).toBe(201);
    await firstRun.body?.cancel();
    expect(upJson.status).toBe(200);
    expect(((await upJson.json()) as { status: string }).status).toBe("up");

    // Admin's sidebar must include both legacy rooms registered during blockConcurrencyWhile.
    const sidebar = await adminClient.json<{ rooms: E2eRoom[] }>("/api/sidebar", {
      expectedStatus: 200,
    });
    const roomIds = sidebar.data.rooms.map((r) => r.id);
    expect(roomIds).toContain("legacy-alpha");
    expect(roomIds).toContain("legacy-beta");
  });

  it("T3-5.2: sync RPC Promisification (expectProbe/takeProbe), concurrent PasswordHasher scrypt RPCs, and OutsideAi Request/Response passthrough", async () => {
    const handle = await tracker.startHost();
    const ada = await setupWorkspace(handle);

    // 1. Synchronous methods on Workspace DO must return Promises when invoked through the stub proxy.
    const wsStub = handle.host.env.WORKSPACE.getByName(
      "workspace",
    ) as unknown as WorkspaceProbeRpc;
    const expectPromise = wsStub.expectProbe("probe-key-1", "probe-answer-42");
    expect(typeof expectPromise.then).toBe("function");
    await expectPromise;

    const takePromise = wsStub.takeProbe("probe-key-1");
    expect(typeof takePromise.then).toBe("function");
    expect(await takePromise).toBe("probe-answer-42");
    expect(await wsStub.takeProbe("probe-key-1")).toBeNull();

    // 2. Concurrent PasswordHasher RPC calls across distinct unique DO IDs.
    const hasher1 = handle.host.env.PASSWORD_HASHER.get(
      handle.host.env.PASSWORD_HASHER.newUniqueId(),
    ) as unknown as PasswordHasherRpc;
    const hasher2 = handle.host.env.PASSWORD_HASHER.get(
      handle.host.env.PASSWORD_HASHER.newUniqueId(),
    ) as unknown as PasswordHasherRpc;

    const [digest1, digest2] = await Promise.all([
      hasher1.hash("alpha-secret-password"),
      hasher2.hash("beta-secret-password"),
    ]);
    expect(digest1).not.toBe(digest2);

    const hasher3 = handle.host.env.PASSWORD_HASHER.get(
      handle.host.env.PASSWORD_HASHER.newUniqueId(),
    ) as unknown as PasswordHasherRpc;
    const hasher4 = handle.host.env.PASSWORD_HASHER.get(
      handle.host.env.PASSWORD_HASHER.newUniqueId(),
    ) as unknown as PasswordHasherRpc;

    const [verifyOk, verifyWrong] = await Promise.all([
      hasher3.verify("alpha-secret-password", digest1),
      hasher4.verify("wrong-secret-password", digest2),
    ]);
    expect(verifyOk.matches).toBe(true);
    expect(verifyWrong.matches).toBe(false);

    const hasherIds = await handle.host.listDurableObjectIds(handle.host.env.PASSWORD_HASHER);
    expect(hasherIds.length).toBeGreaterThanOrEqual(4);

    // 3. OutsideAi.answer(Request, access) passes real Request in & real Response out without DataCloneError.
    const outsideStub = handle.host.env.OUTSIDE_AI.get(
      handle.host.env.OUTSIDE_AI.newUniqueId(),
    ) as unknown as OutsideAiRpc;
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
          clientInfo: { name: "node-host-e2e", version: "1.0.0" },
        },
      }),
    });

    const mcpRes = await outsideStub.answer(mcpReq, {
      connectionId: "conn-e2e-1",
      userId: ada.user.id,
      clientId: "client-e2e-1",
      scopes: ["read"],
      resource: null,
    });
    expect(mcpRes).toBeInstanceOf(Response);
    expect(mcpRes.status).toBe(200);
    const mcpBody = await mcpRes.text();
    expect(mcpBody).toContain("ember");
    expect(mcpBody).toContain("protocolVersion");
  });

  it("T3-5.3: scheduler.wait AbortSignal settles promptly, closeQueuedSockets completes fast, and post-delete erase() alarm isolates storage.deleteAll()", async () => {
    const globalsApi = await loadGlobalsApi();
    globalsApi.installGlobals();
    uninstallGlobalsFn = globalsApi.uninstallGlobals;
    const { scheduler } = workersGlobals();

    // 1. Pre-aborted AbortSignal rejects immediately; in-flight abort rejects promptly without leaked timers.
    const preAborted = new AbortController();
    preAborted.abort();
    const preStart = performance.now();
    await expect(scheduler.wait(60_000, { signal: preAborted.signal })).rejects.toThrow();
    expect(performance.now() - preStart).toBeLessThan(200);

    const liveController = new AbortController();
    const waitStart = performance.now();
    const abortTimer = setTimeout(() => liveController.abort(), 25);
    abortTimer.unref?.();
    await expect(scheduler.wait(60_000, { signal: liveController.signal })).rejects.toThrow();
    expect(performance.now() - waitStart).toBeLessThan(500);

    // 2. Room deletion closes queued room sockets promptly and its erase() alarm wipes ONLY that DO's KV.
    const server = await tracker.startServer({ persistent: false });
    const ada = await setupWorkspace(server, {
      headers: { "CF-Connecting-IP": "198.51.100.1" },
    });
    const bob = await joinWorkspace(
      server,
      ada.joinCode,
      {
        name: "Bob Erase",
        emailAddress: "bob-erase@example.com",
        password: "erase alarm pass",
      },
      { "CF-Connecting-IP": "198.51.100.2" },
    );

    const survivorRoom = ada.room;
    const doomedRoom = await createRoom(ada.client, { name: "doomed-room", kind: "open" });

    const adaSurvivor = await connectRoom(server, ada.client, survivorRoom.id);
    const survivorMsg = await adaSurvivor.postMessage(htmlParagraph("Must survive sibling erase"));

    const bobDoomed = await connectRoom(server, bob.client, doomedRoom.id);
    await bobDoomed.postMessage(htmlParagraph("Doomed message"));

    // Deleting doomedRoom runs Workspace.closeQueuedSockets() (which races against scheduler.wait + aborts).
    const deleteStart = performance.now();
    const deleteRes = await ada.client.delete(`/api/rooms/${encodeURIComponent(doomedRoom.id)}`);
    const deleteElapsedMs = performance.now() - deleteStart;
    expect(deleteRes.status).toBe(204);
    await deleteRes.body?.cancel();
    expect(deleteElapsedMs).toBeLessThan(1_500);

    const bobClose = await bobDoomed.ws.waitForClose(5_000);
    expect(bobClose.code).toBe(4004);

    // Verify doomed ChatRoom DO recorded `deletedRoom` KV + alarm, then fire erase() via runDurableObjectAlarm.
    const doomedStub = server.host.env.CHAT_ROOM.getByName(
      doomedRoom.id,
    ) as NodeDurableObjectStub;
    const beforeErase = await server.host.runInDurableObject(doomedStub, async (_inst, state) => ({
      deletedRoom: await state.storage.get<string>("deletedRoom"),
      alarm: await state.storage.getAlarm(),
    }));
    expect(beforeErase.deletedRoom).toBe(doomedRoom.id);
    expect(beforeErase.alarm).not.toBeNull();

    const ranAlarm = await server.host.runDurableObjectAlarm(doomedStub);
    expect(ranAlarm).toBe(true);

    const afterErase = await server.host.runInDurableObject(doomedStub, async (_inst, state) => ({
      deletedRoom: await state.storage.get<string>("deletedRoom"),
      alarm: await state.storage.getAlarm(),
    }));
    expect(afterErase.deletedRoom).toBeUndefined();
    expect(afterErase.alarm).toBeNull();

    // Shared SQL tables for Workspace and surviving rooms remain 100% intact.
    const meAfter = await ada.client.json<{ user: { id: string } }>("/api/me", {
      expectedStatus: 200,
    });
    expect(meAfter.data.user.id).toBe(ada.user.id);

    const survivorRows = await server.host.env.DB_DRIVER!.open("room").all<{ id: string }>(
      "SELECT id FROM messages WHERE id = ?",
      survivorMsg.id,
    );
    expect(survivorRows).toHaveLength(1);
  });
});
