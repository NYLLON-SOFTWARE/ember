import { afterEach, describe, expect, it } from "vitest";
import {
  createRoom,
  htmlParagraph,
  joinWorkspace,
  roomSocketPath,
  setupWorkspace,
  workspaceSocketPath,
  type E2eMessage,
} from "../helpers/ember-fixtures.ts";
import type { HttpClient } from "../helpers/http-client.ts";
import type {
  NodeHost,
  NodeResponseLike,
  NodeWebSocketLike,
} from "../helpers/node-host-api.ts";
import { createServerTracker } from "../helpers/server.ts";

interface InProcessWsClient {
  readonly ws: NodeWebSocketLike;
  sendRaw(data: string): void;
  sendJson(frame: unknown): void;
  nextJson<T = Record<string, unknown>>(
    predicate?: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<T>;
  nextType<T = Record<string, unknown>>(
    types: string | readonly string[],
    timeoutMs?: number,
  ): Promise<T>;
  nextRaw(timeoutMs?: number): Promise<string>;
  close(code?: number, reason?: string): void;
}

interface JsonWaiter {
  predicate: (msg: Record<string, unknown>) => boolean;
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface RawWaiter {
  resolve: (frame: string) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

async function openInProcessWs(
  host: NodeHost,
  client: HttpClient,
  path: string,
): Promise<InProcessWsClient> {
  const cookie = client.cookieHeader();
  const headers: Record<string, string> = {
    Upgrade: "websocket",
    Origin: "http://127.0.0.1",
  };
  if (cookie) {
    headers["Cookie"] = cookie;
  }

  const res = (await host.fetch(
    new Request(`http://127.0.0.1${path}`, { headers }),
  )) as NodeResponseLike;
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (!ws) {
    throw new Error(`Expected 101 response with webSocket for ${path}`);
  }

  const receivedRaw: string[] = [];
  const unreadRaw: string[] = [];
  const unreadJson: Array<Record<string, unknown>> = [];
  const jsonWaiters: JsonWaiter[] = [];
  const rawWaiters: RawWaiter[] = [];
  let closed = false;
  let closeInfo = "";

  // Attach listeners BEFORE accept() so buffered welcome frames are never dropped.
  ws.addEventListener("message", (event) => {
    const raw =
      typeof event.data === "string"
        ? event.data
        : new TextDecoder().decode(
            event.data instanceof ArrayBuffer
              ? new Uint8Array(event.data)
              : new Uint8Array(0),
          );
    receivedRaw.push(raw);

    if (rawWaiters.length > 0) {
      const waiter = rawWaiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.resolve(raw);
    } else {
      unreadRaw.push(raw);
    }

    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const idx = jsonWaiters.findIndex((w) => w.predicate(obj));
        if (idx >= 0) {
          const waiter = jsonWaiters.splice(idx, 1)[0]!;
          clearTimeout(waiter.timer);
          waiter.resolve(obj);
        } else {
          unreadJson.push(obj);
        }
      }
    } catch {
      // Non-JSON text frame remains readable via nextRaw().
    }
  });

  ws.addEventListener("close", (event) => {
    closed = true;
    closeInfo = `code=${event.code}, reason=${JSON.stringify(event.reason)}`;
    const recent = JSON.stringify(receivedRaw.slice(-6));
    while (jsonWaiters.length > 0) {
      const waiter = jsonWaiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`In-process WS closed (${closeInfo}). Recent: ${recent}`));
    }
    while (rawWaiters.length > 0) {
      const waiter = rawWaiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`In-process WS closed (${closeInfo}). Recent: ${recent}`));
    }
  });

  ws.accept();

  const wrapper: InProcessWsClient = {
    ws,
    sendRaw(data: string): void {
      ws.send(data);
    },
    sendJson(frame: unknown): void {
      ws.send(JSON.stringify(frame));
    },
    nextJson<T = Record<string, unknown>>(
      predicate: (msg: Record<string, unknown>) => boolean = () => true,
      timeoutMs = 5_000,
    ): Promise<T> {
      const idx = unreadJson.findIndex((msg) => predicate(msg));
      if (idx >= 0) {
        return Promise.resolve(unreadJson.splice(idx, 1)[0] as T);
      }
      if (closed) {
        return Promise.reject(
          new Error(
            `In-process WS already closed (${closeInfo}). Recent: ${JSON.stringify(receivedRaw.slice(-6))}`,
          ),
        );
      }
      return new Promise<T>((resolve, reject) => {
        const waiter: JsonWaiter = {
          predicate,
          resolve: (msg) => resolve(msg as T),
          reject,
          timer: setTimeout(() => {
            const pos = jsonWaiters.indexOf(waiter);
            if (pos >= 0) {
              jsonWaiters.splice(pos, 1);
            }
            reject(
              new Error(
                `Timed out after ${timeoutMs}ms waiting for JSON frame on ${path}. Recent: ${JSON.stringify(receivedRaw.slice(-6))}`,
              ),
            );
          }, timeoutMs),
        };
        waiter.timer.unref?.();
        jsonWaiters.push(waiter);
      });
    },
    nextType<T = Record<string, unknown>>(
      types: string | readonly string[],
      timeoutMs = 5_000,
    ): Promise<T> {
      const allowed = typeof types === "string" ? [types] : types;
      return wrapper.nextJson<T>(
        (msg) => typeof msg["type"] === "string" && allowed.includes(msg["type"]),
        timeoutMs,
      );
    },
    nextRaw(timeoutMs = 5_000): Promise<string> {
      if (unreadRaw.length > 0) {
        return Promise.resolve(unreadRaw.shift()!);
      }
      if (closed) {
        return Promise.reject(new Error(`In-process WS already closed (${closeInfo}).`));
      }
      return new Promise<string>((resolve, reject) => {
        const waiter: RawWaiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const pos = rawWaiters.indexOf(waiter);
            if (pos >= 0) {
              rawWaiters.splice(pos, 1);
            }
            reject(new Error(`Timed out after ${timeoutMs}ms waiting for raw frame on ${path}.`));
          }, timeoutMs),
        };
        waiter.timer.unref?.();
        rawWaiters.push(waiter);
      });
    },
    close(code = 1000, reason = ""): void {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
        ws.close(code, reason);
      }
    },
  };

  return wrapper;
}

describe("Tier 3 Pairwise 1: WS Hibernation + DO Eviction + Alarms + file: libSQL Restart", () => {
  const tracker = createServerTracker();
  const openSockets: InProcessWsClient[] = [];

  afterEach(async () => {
    try {
      for (const sock of openSockets.splice(0)) {
        sock.close(1000, "test teardown");
      }
    } finally {
      await tracker.cleanupAll();
    }
  });

  it("T3-1.1: hibernated ChatRoom & Workspace sockets preserve tags, identity, attachments & auto-response across evictDurableObject", async () => {
    const handle = await tracker.startHost({ persistent: true, fileStore: "memory" });
    const ada = await setupWorkspace(handle, {
      headers: { "CF-Connecting-IP": "198.51.100.1" },
    });
    const bob = await joinWorkspace(
      handle,
      ada.joinCode,
      {
        name: "Bob Martin",
        emailAddress: "bob@example.com",
        password: "clean architecture",
      },
      { "CF-Connecting-IP": "198.51.100.2" },
    );
    const room = await createRoom(ada.client, { name: "hibernation-lab", kind: "open" });

    const adaRoomWs = await openInProcessWs(handle.host, ada.client, roomSocketPath(room.id));
    openSockets.push(adaRoomWs);
    await adaRoomWs.nextType("welcome");

    const bobRoomWs = await openInProcessWs(handle.host, bob.client, roomSocketPath(room.id));
    openSockets.push(bobRoomWs);
    await bobRoomWs.nextType("welcome");

    const adaWorkspaceWs = await openInProcessWs(
      handle.host,
      ada.client,
      workspaceSocketPath({ visible: true }),
    );
    openSockets.push(adaWorkspaceWs);
    await adaWorkspaceWs.nextType("welcome");

    // Seed workspace presence and room thread attachment state before eviction.
    adaWorkspaceWs.sendJson({ type: "presence.active", active: true });
    await adaWorkspaceWs.nextType("presence");

    adaRoomWs.sendJson({
      type: "message.create",
      clientMessageId: "root-msg-1",
      body: htmlParagraph("Thread root before eviction"),
    });
    const rootCreated = await adaRoomWs.nextJson<{ type: "message.created"; message: E2eMessage }>(
      (m) =>
        m["type"] === "message.created" &&
        (m["message"] as Record<string, unknown> | undefined)?.["clientMessageId"] === "root-msg-1",
    );
    await bobRoomWs.nextJson(
      (m) =>
        m["type"] === "message.created" &&
        (m["message"] as Record<string, unknown> | undefined)?.["id"] === rootCreated.message.id,
    );

    adaRoomWs.sendJson({ type: "thread.open", parentId: rootCreated.message.id });
    const openedThread = await adaRoomWs.nextType<{ type: "thread.opened"; parentId: string }>(
      "thread.opened",
    );
    expect(openedThread.parentId).toBe(rootCreated.message.id);

    // Pre-eviction auto-response heartbeat check.
    adaRoomWs.sendRaw('{"type":"ping"}');
    expect((await adaRoomWs.nextType("pong"))["type"]).toBe("pong");

    const roomStub = handle.host.env.CHAT_ROOM.getByName(room.id);
    const workspaceStub = handle.host.env.WORKSPACE.getByName("workspace");

    // Capture pre-eviction server socket identity and tag ordering.
    const preEvictSockets = await handle.host.runInDurableObject(roomStub, (_inst, state) => {
      const all = state.getWebSockets();
      const adaTagged = state.getWebSockets(ada.user.id);
      return { all, adaTagged };
    });
    expect(preEvictSockets.all).toHaveLength(2);
    expect(preEvictSockets.adaTagged).toHaveLength(1);

    // Evict BOTH ChatRoom and Workspace DO instances while sockets stay connected.
    await handle.host.evictDurableObject(roomStub);
    await handle.host.evictDurableObject(workspaceStub);

    // Auto-response heartbeats MUST answer while both DOs are evicted.
    const beforeEvictedPing = Date.now();
    adaRoomWs.sendRaw('{"type":"ping"}');
    expect((await adaRoomWs.nextType("pong"))["type"]).toBe("pong");
    adaWorkspaceWs.sendRaw('{"type":"ping"}');
    expect((await adaWorkspaceWs.nextType("pong"))["type"]).toBe("pong");

    // Sending a non-auto-response frame wakes ChatRoom and broadcasts to Bob's surviving socket.
    adaRoomWs.sendJson({
      type: "message.create",
      clientMessageId: "post-evict-1",
      body: htmlParagraph("After eviction"),
    });
    const adaAfter = await adaRoomWs.nextJson<{ type: "message.created"; message: E2eMessage }>(
      (m) =>
        m["type"] === "message.created" &&
        (m["message"] as Record<string, unknown> | undefined)?.["clientMessageId"] ===
          "post-evict-1",
    );
    const bobAfter = await bobRoomWs.nextJson<{ type: "message.created"; message: E2eMessage }>(
      (m) =>
        m["type"] === "message.created" &&
        (m["message"] as Record<string, unknown> | undefined)?.["id"] === adaAfter.message.id,
    );
    expect(adaAfter.message.body).toContain("After eviction");
    expect(bobAfter.message.body).toContain("After eviction");

    // Inspect hibernated server WebSocket invariants inside both DOs.
    const roomInspection = await handle.host.runInDurableObject(roomStub, (_inst, state) => {
      const all = state.getWebSockets();
      const adaList = state.getWebSockets(ada.user.id);
      const bobList = state.getWebSockets(bob.user.id);
      const adaServerWs = adaList[0];
      const bobServerWs = bobList[0];
      return {
        allCount: all.length,
        sameOrder: all[0] === preEvictSockets.all[0] && all[1] === preEvictSockets.all[1],
        sameAdaIdentity: adaServerWs === preEvictSockets.adaTagged[0],
        adaFirstTag: adaServerWs ? state.getTags(adaServerWs)[0] : undefined,
        bobFirstTag: bobServerWs ? state.getTags(bobServerWs)[0] : undefined,
        adaAttachment: adaServerWs
          ? (adaServerWs.deserializeAttachment() as Record<string, unknown>)
          : null,
        adaAutoTs: adaServerWs ? state.getWebSocketAutoResponseTimestamp(adaServerWs) : null,
      };
    });

    expect(roomInspection.allCount).toBe(2);
    expect(roomInspection.sameOrder).toBe(true);
    expect(roomInspection.sameAdaIdentity).toBe(true);
    expect(roomInspection.adaFirstTag).toBe(ada.user.id);
    expect(roomInspection.bobFirstTag).toBe(bob.user.id);
    expect(roomInspection.adaAttachment?.["thread"]).toBe(rootCreated.message.id);
    expect(roomInspection.adaAttachment?.["protocol"]).toBe(5);
    expect(roomInspection.adaAutoTs).toBeInstanceOf(Date);
    expect(roomInspection.adaAutoTs!.getTime()).toBeGreaterThanOrEqual(beforeEvictedPing);

    const workspaceInspection = await handle.host.runInDurableObject(
      workspaceStub,
      (_inst, state) => {
        const adaSockets = state.getWebSockets(ada.user.id);
        const ws0 = adaSockets[0];
        return {
          count: adaSockets.length,
          firstTag: ws0 ? state.getTags(ws0)[0] : undefined,
          autoTs: ws0 ? state.getWebSocketAutoResponseTimestamp(ws0) : null,
        };
      },
    );
    expect(workspaceInspection.count).toBe(1);
    expect(workspaceInspection.firstTag).toBe(ada.user.id);
    expect(workspaceInspection.autoTs).toBeInstanceOf(Date);
    expect(workspaceInspection.autoTs!.getTime()).toBeGreaterThanOrEqual(beforeEvictedPing);
  });

  it("T3-1.2: scheduled-message DO alarm & KV survive eviction and file: libSQL host restart", async () => {
    const handle = await tracker.startHost({ persistent: true, fileStore: "memory" });
    const ada = await setupWorkspace(handle);
    const bob = await joinWorkspace(handle, ada.joinCode, {
      name: "Bob Scheduler",
      emailAddress: "bob-sched@example.com",
      password: "scheduled alarm pass",
    });
    const room = await createRoom(ada.client, { name: "alarm-restart", kind: "open" });

    const adaWs = await openInProcessWs(handle.host, ada.client, roomSocketPath(room.id));
    openSockets.push(adaWs);
    await adaWs.nextType("welcome");

    const bobWs = await openInProcessWs(handle.host, bob.client, roomSocketPath(room.id));
    openSockets.push(bobWs);
    await bobWs.nextType("welcome");

    // Post a regular message first so we confirm both regular and alarm-fired messages persist.
    adaWs.sendJson({
      type: "message.create",
      clientMessageId: "pre-alarm-regular",
      body: htmlParagraph("Persisted before alarm"),
    });
    await adaWs.nextJson(
      (m) =>
        m["type"] === "message.created" &&
        (m["message"] as Record<string, unknown> | undefined)?.["clientMessageId"] ===
          "pre-alarm-regular",
    );

    // Schedule a message 1500ms ahead (generous headroom on 2-core VMs to evict & verify KV/alarm before it's due).
    const sendAtMs = Date.now() + 1_500;
    adaWs.sendJson({
      type: "message.schedule",
      clientMessageId: "sched-alarm-1",
      body: htmlParagraph("Alarm fired!"),
      sendAt: new Date(sendAtMs).toISOString(),
    });
    const scheduledFrame = await adaWs.nextJson<{
      type: "scheduled";
      messages: Array<Record<string, unknown>>;
    }>(
      (m) =>
        m["type"] === "scheduled" &&
        Array.isArray(m["messages"]) &&
        m["messages"].length === 1,
    );
    expect(scheduledFrame.messages).toHaveLength(1);

    const roomStub = handle.host.env.CHAT_ROOM.getByName(room.id);
    const beforeEvict = await handle.host.runInDurableObject(roomStub, async (_inst, state) => ({
      alarm: await state.storage.getAlarm(),
      undeliveredRoom: await state.storage.get<string>("undeliveredRoom"),
    }));
    expect(beforeEvict.alarm).not.toBeNull();
    expect(beforeEvict.undeliveredRoom).toBe(room.id);

    // Evict ChatRoom DO immediately and verify both alarm and KV survive eviction.
    await handle.host.evictDurableObject(roomStub);

    const afterEvict = await handle.host.runInDurableObject(roomStub, async (_inst, state) => ({
      alarm: await state.storage.getAlarm(),
      undeliveredRoom: await state.storage.get<string>("undeliveredRoom"),
    }));
    expect(afterEvict.alarm).not.toBeNull();
    expect(afterEvict.undeliveredRoom).toBe(room.id);

    // Wait until sendAt has passed, then ensure the alarm fires if the live timer has not yet fired it.
    const remainingMs = sendAtMs - Date.now() + 40;
    if (remainingMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, remainingMs));
    }
    const pendingAlarm = await handle.host.runInDurableObject(roomStub, (_inst, state) =>
      state.storage.getAlarm(),
    );
    if (pendingAlarm !== null && pendingAlarm <= Date.now()) {
      await handle.host.runDurableObjectAlarm(roomStub);
    }

    // Both Ada and Bob receive the live broadcast, and Ada's scheduled queue clears to [].
    const [adaAlarmBroadcast, bobAlarmBroadcast] = await Promise.all([
      adaWs.nextJson<{ type: "message.created"; message: E2eMessage }>(
        (m) =>
          m["type"] === "message.created" &&
          (m["message"] as Record<string, unknown> | undefined)?.["clientMessageId"] ===
            "sched-alarm-1",
        5_000,
      ),
      bobWs.nextJson<{ type: "message.created"; message: E2eMessage }>(
        (m) =>
          m["type"] === "message.created" &&
          (m["message"] as Record<string, unknown> | undefined)?.["clientMessageId"] ===
            "sched-alarm-1",
        5_000,
      ),
    ]);
    expect(adaAlarmBroadcast.message.body).toContain("Alarm fired!");
    expect(bobAlarmBroadcast.message.body).toContain("Alarm fired!");
    expect(bobAlarmBroadcast.message.id).toBe(adaAlarmBroadcast.message.id);

    const clearedScheduled = await adaWs.nextJson<{
      type: "scheduled";
      messages: unknown[];
    }>(
      (m) =>
        m["type"] === "scheduled" &&
        Array.isArray(m["messages"]) &&
        m["messages"].length === 0,
      5_000,
    );
    expect(clearedScheduled.messages).toEqual([]);

    // Close open sockets and perform a cold restart against the SAME file: SQLite DBs.
    adaWs.close();
    bobWs.close();
    openSockets.length = 0;

    await handle.restart();

    const adaAfterRestart = await openInProcessWs(
      handle.host,
      ada.client,
      roomSocketPath(room.id),
    );
    openSockets.push(adaAfterRestart);
    const welcome = await adaAfterRestart.nextType<{
      type: "welcome";
      messages: E2eMessage[];
    }>("welcome");

    const bodies = welcome.messages.map((m) => m.body);
    expect(bodies.some((b) => b.includes("Persisted before alarm"))).toBe(true);
    expect(bodies.some((b) => b.includes("Alarm fired!"))).toBe(true);
  });

  it("T3-1.3: scheduled message restarted BEFORE sendAt restores ChatRoom KV & alarm and delivers automatically (future and overdue)", async () => {
    const handle = await tracker.startHost({ persistent: true, fileStore: "memory" });
    const ada = await setupWorkspace(handle);
    const bob = await joinWorkspace(handle, ada.joinCode, {
      name: "Bob PreRestart",
      emailAddress: "bob-prerestart@example.com",
      password: "scheduled prerestart pass",
    });
    const room = await createRoom(ada.client, { name: "alarm-before-fire", kind: "open" });

    // 1. Schedule a message 1600ms ahead, then perform a cold restart BEFORE sendAt arrives.
    const adaWs1 = await openInProcessWs(handle.host, ada.client, roomSocketPath(room.id));
    openSockets.push(adaWs1);
    await adaWs1.nextType("welcome");

    const futureSendAt = Date.now() + 2_000;
    adaWs1.sendJson({
      type: "message.schedule",
      clientMessageId: "sched-pre-restart-future",
      body: htmlParagraph("Delivered after cold restart!"),
      sendAt: new Date(futureSendAt).toISOString(),
    });
    await adaWs1.nextJson(
      (m) =>
        m["type"] === "scheduled" &&
        Array.isArray(m["messages"]) &&
        m["messages"].length === 1,
    );

    const roomStub1 = handle.host.env.CHAT_ROOM.getByName(room.id);
    const beforeRestart = await handle.host.runInDurableObject(roomStub1, async (_inst, state) => ({
      alarm: await state.storage.getAlarm(),
      undeliveredRoom: await state.storage.get<string>("undeliveredRoom"),
    }));
    expect(beforeRestart.alarm).not.toBeNull();
    expect(beforeRestart.undeliveredRoom).toBe(room.id);

    // Close sockets and cold-restart BEFORE sendAt.
    adaWs1.close();
    openSockets.length = 0;
    await handle.restart();

    // Confirm restored KV & pending alarm survived restart before delivery.
    const roomStub2 = handle.host.env.CHAT_ROOM.getByName(room.id);
    const afterRestart = await handle.host.runInDurableObject(roomStub2, async (_inst, state) => ({
      alarm: await state.storage.getAlarm(),
      undeliveredRoom: await state.storage.get<string>("undeliveredRoom"),
    }));
    expect(afterRestart.undeliveredRoom).toBe(room.id);

    // Reconnect Ada & Bob and wait for the restored alarm to fire AUTOMATICALLY (no manual runDurableObjectAlarm).
    const adaWs2 = await openInProcessWs(handle.host, ada.client, roomSocketPath(room.id));
    openSockets.push(adaWs2);
    const adaWelcome2 = await adaWs2.nextType<{ type: "welcome"; messages: E2eMessage[] }>("welcome");

    const bobWs2 = await openInProcessWs(handle.host, bob.client, roomSocketPath(room.id));
    openSockets.push(bobWs2);
    const bobWelcome2 = await bobWs2.nextType<{ type: "welcome"; messages: E2eMessage[] }>("welcome");

    const waitForFutureMessage = async (
      ws: typeof adaWs2,
      welcome: { messages: E2eMessage[] },
    ): Promise<E2eMessage> => {
      const existing = welcome.messages.find((m) =>
        m.body.includes("Delivered after cold restart!"),
      );
      if (existing) {
        return existing;
      }
      const live = await ws.nextJson<{ type: "message.created"; message: E2eMessage }>(
        (m) =>
          m["type"] === "message.created" &&
          (m["message"] as Record<string, unknown> | undefined)?.["clientMessageId"] ===
            "sched-pre-restart-future",
        5_000,
      );
      return live.message;
    };

    const [adaDelivered, bobDelivered] = await Promise.all([
      waitForFutureMessage(adaWs2, adaWelcome2),
      waitForFutureMessage(bobWs2, bobWelcome2),
    ]);
    expect(adaDelivered.body).toContain("Delivered after cold restart!");
    expect(bobDelivered.id).toBe(adaDelivered.id);

    // 2. Schedule a second message that becomes OVERDUE while the host is stopped, then boot a fresh host.
    adaWs2.sendJson({
      type: "message.schedule",
      clientMessageId: "sched-pre-restart-overdue",
      body: htmlParagraph("Delivered after downtime!"),
      sendAt: new Date(Date.now() + 250).toISOString(),
    });
    await adaWs2.nextJson(
      (m) =>
        m["type"] === "scheduled" &&
        Array.isArray(m["messages"]) &&
        m["messages"].length === 1,
    );

    adaWs2.close();
    bobWs2.close();
    openSockets.length = 0;

    // Wait until after sendAt before completing restart by disposing, sleeping, and restarting cleanly.
    await handle.host.dispose();
    await new Promise((resolve) => setTimeout(resolve, 400));
    await handle.restart();

    // Poll until the startup-restored overdue alarm automatically delivers the message into SQL.
    const deadline = Date.now() + 5_000;
    let deliveredAfterDowntime = false;
    while (Date.now() < deadline) {
      const ws = await openInProcessWs(handle.host, ada.client, roomSocketPath(room.id));
      const welcome = await ws.nextType<{ type: "welcome"; messages: E2eMessage[] }>("welcome");
      ws.close();
      if (welcome.messages.some((m) => m.body.includes("Delivered after downtime!"))) {
        deliveredAfterDowntime = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(deliveredAfterDowntime).toBe(true);
  });
});
