import net from "node:net";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectRoom,
  connectWorkspaceSocket,
  htmlParagraph,
  joinWorkspace,
  setupWorkspace,
  signInWithPassword,
  type E2eMessage,
} from "../helpers/ember-fixtures.ts";
import { createServerTracker } from "../helpers/server.ts";

async function countSessionAddresses(dbUrl: string, ip: string): Promise<number> {
  const client = createClient({ url: dbUrl, intMode: "number" });
  try {
    const res = await client.execute({
      sql: "SELECT COUNT(*) FROM session_addresses WHERE ip_address = ?",
      args: [ip],
    });
    return Number(res.rows[0]?.[0] ?? 0);
  } finally {
    client.close();
  }
}

function expectTcpRefused(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Timed out waiting for ECONNREFUSED on ${host}:${port}`));
    }, 3_000);
    timer.unref?.();

    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error(`Expected ${host}:${port} to be closed, but TCP connect succeeded`));
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      socket.destroy();
      if (err.code === "ECONNREFUSED") {
        resolve();
      } else {
        reject(new Error(`Expected ECONNREFUSED on ${host}:${port}, got ${err.code ?? err.message}`));
      }
    });
  });
}

describe("Tier 4 Scenario 4: Multi-Client Live Presence, Hibernation, Alarms & Graceful Shutdown Lifecycle", () => {
  const tracker = createServerTracker();

  afterEach(async () => {
    await tracker.cleanupAll();
  });

  it("T4-4: multi-tab presence, DO eviction under live TCP ws, real alarm delivery, 4001/4003 revocations & graceful shutdown", async () => {
    const server = await tracker.startServer({
      persistent: true,
      fileStore: "disk",
      trustProxy: "loopback",
    });

    const adaIp = "198.51.100.1";
    const bobIp = "198.51.100.20";

    const ada = await setupWorkspace(server, { headers: { "CF-Connecting-IP": adaIp } });
    const bob = await joinWorkspace(
      server,
      ada.joinCode,
      {
        name: "Bob Presence",
        emailAddress: "bob-presence@example.com",
        password: "presence lifecycle pass",
      },
      { "CF-Connecting-IP": bobIp },
    );

    // 1. Open 1 Workspace + 1 Room tab for Ada, and 2 Workspace + 2 Room tabs for Bob.
    const adaWs = await connectWorkspaceSocket(server, ada.client, {
      headers: { "CF-Connecting-IP": adaIp },
    });
    const adaRoom = await connectRoom(server, ada.client, ada.room.id, {
      headers: { "CF-Connecting-IP": adaIp },
    });

    const bobWs1 = await connectWorkspaceSocket(server, bob.client, {
      headers: { "CF-Connecting-IP": bobIp },
    });
    const bobWs2 = await connectWorkspaceSocket(server, bob.client, {
      headers: { "CF-Connecting-IP": bobIp },
    });
    const bobRoom1 = await connectRoom(server, bob.client, ada.room.id, {
      headers: { "CF-Connecting-IP": bobIp },
    });
    const bobRoom2 = await connectRoom(server, bob.client, ada.room.id, {
      headers: { "CF-Connecting-IP": bobIp },
    });

    // 2. Multi-tab presence broadcast (~1s PRESENCE_GATHERING_MS) + auto-response heartbeat.
    // Ember sends an initial snapshot followed by incremental deltas, so accumulate active/away
    // across presence frames until both Ada and Bob are active.
    adaWs.ws.sendJson({ type: "presence.active", active: true });
    bobWs1.ws.sendJson({ type: "presence.active", active: true });

    const activeUsers = new Set<string>();
    const presenceDeadline = performance.now() + 5_000;
    while (!(activeUsers.has(ada.user.id) && activeUsers.has(bob.user.id))) {
      const remainingMs = Math.ceil(presenceDeadline - performance.now());
      if (remainingMs <= 0) {
        break;
      }
      const frame = await adaWs.ws.nextJson<{
        type: "presence";
        active?: string[];
        away?: string[];
      }>((m) => m["type"] === "presence", remainingMs);
      for (const id of frame.active ?? []) {
        activeUsers.add(id);
      }
      for (const id of frame.away ?? []) {
        activeUsers.delete(id);
      }
    }
    expect(activeUsers.has(ada.user.id)).toBe(true);
    expect(activeUsers.has(bob.user.id)).toBe(true);

    for (const sock of [adaWs.ws, adaRoom.ws, bobWs1.ws, bobRoom2.ws]) {
      sock.sendRaw('{"type":"ping"}');
      expect((await sock.nextType("pong"))["type"]).toBe("pong");
    }

    // Closing Bob's 1st room tab MUST NOT emit presence.left because Bob's 2nd tab is still open.
    await bobRoom1.ws.close(1000, "closing first tab");
    await adaRoom.settle();
    const sawPrematureLeft = adaRoom.ws.receivedJson.some(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        (item as Record<string, unknown>)["type"] === "presence.left" &&
        (item as Record<string, unknown>)["userId"] === bob.user.id,
    );
    expect(sawPrematureLeft).toBe(false);

    // 3. Evict BOTH Workspace and ChatRoom DOs while real TCP sockets stay connected.
    const workspaceStub = server.host.env.WORKSPACE.getByName("workspace");
    const roomStub = server.host.env.CHAT_ROOM.getByName(ada.room.id);
    await server.host.evictDurableObject(workspaceStub);
    await server.host.evictDurableObject(roomStub);

    // Auto-response heartbeats continue working while both DOs are evicted.
    for (const sock of [adaWs.ws, adaRoom.ws, bobWs1.ws, bobRoom2.ws]) {
      sock.sendRaw('{"type":"ping"}');
      expect((await sock.nextType("pong"))["type"]).toBe("pong");
    }

    // Ada posts a message -> wakes ChatRoom DO and broadcasts live to Bob's surviving TCP socket.
    const wakeMsg = await adaRoom.postMessage(htmlParagraph("Waking room"), {
      clientMessageId: "wake-1",
    });
    const bobSawWake = await bobRoom2.ws.nextJson<{
      type: "message.created";
      message: E2eMessage;
    }>(
      (m) =>
        m["type"] === "message.created" &&
        (m["message"] as Record<string, unknown> | undefined)?.["id"] === wakeMsg.id,
    );
    expect(bobSawWake.message.body).toContain("Waking room");

    // 4. Real .unref()'d DO alarm delivery for a scheduled message (~800ms ahead).
    adaRoom.ws.sendJson({
      type: "message.schedule",
      clientMessageId: "sched-live",
      body: htmlParagraph("Scheduled live delivery"),
      sendAt: new Date(Date.now() + 800).toISOString(),
    });
    const scheduledQueued = await adaRoom.ws.nextJson<{
      type: "scheduled";
      messages: unknown[];
    }>(
      (m) =>
        m["type"] === "scheduled" &&
        Array.isArray(m["messages"]) &&
        m["messages"].length === 1,
    );
    expect(scheduledQueued.messages).toHaveLength(1);

    const [adaScheduledMsg, bobScheduledMsg] = await Promise.all([
      adaRoom.ws.nextJson<{ type: "message.created"; message: E2eMessage }>(
        (m) =>
          m["type"] === "message.created" &&
          (m["message"] as Record<string, unknown> | undefined)?.["clientMessageId"] === "sched-live",
        5_000,
      ),
      bobRoom2.ws.nextJson<{ type: "message.created"; message: E2eMessage }>(
        (m) =>
          m["type"] === "message.created" &&
          (m["message"] as Record<string, unknown> | undefined)?.["clientMessageId"] === "sched-live",
        5_000,
      ),
    ]);
    expect(adaScheduledMsg.message.body).toContain("Scheduled live delivery");
    expect(bobScheduledMsg.message.body).toContain("Scheduled live delivery");

    const scheduledCleared = await adaRoom.ws.nextJson<{
      type: "scheduled";
      messages: unknown[];
    }>(
      (m) =>
        m["type"] === "scheduled" &&
        Array.isArray(m["messages"]) &&
        m["messages"].length === 0,
      5_000,
    );
    expect(scheduledCleared.messages).toEqual([]);

    // 5. Session sign-out (4001 + presence.left + session_addresses cascade) & admin removal (4003).
    expect(await countSessionAddresses(server.dbUrl, bobIp)).toBeGreaterThanOrEqual(1);
    const bobSignOut = await bob.client.delete("/api/session");
    expect(bobSignOut.status).toBe(204);
    await bobSignOut.body?.cancel();

    const [bobWs1Close, bobWs2Close, bobRoom2Close] = await Promise.all([
      bobWs1.ws.waitForClose(5_000),
      bobWs2.ws.waitForClose(5_000),
      bobRoom2.ws.waitForClose(5_000),
    ]);
    expect(bobWs1Close.code).toBe(4001);
    expect(bobWs2Close.code).toBe(4001);
    expect(bobRoom2Close.code).toBe(4001);

    const bobLeft = await adaRoom.ws.nextJson<{ type: "presence.left"; userId: string }>(
      (m) => m["type"] === "presence.left" && m["userId"] === bob.user.id,
    );
    expect(bobLeft.userId).toBe(bob.user.id);
    expect(await countSessionAddresses(server.dbUrl, bobIp)).toBe(0);

    // Bob signs back in, reconnects TCP sockets, then Ada removes Bob -> exact 4003 (Revoked).
    const bobRejoined = await signInWithPassword(
      server,
      { emailAddress: "bob-presence@example.com", password: "presence lifecycle pass" },
      { "CF-Connecting-IP": bobIp },
    );
    const bobWsAfter = await connectWorkspaceSocket(server, bobRejoined.client, {
      headers: { "CF-Connecting-IP": bobIp },
    });
    const bobRoomAfter = await connectRoom(server, bobRejoined.client, ada.room.id, {
      headers: { "CF-Connecting-IP": bobIp },
    });

    const removeBob = await ada.client.delete(
      `/api/account/users/${encodeURIComponent(bob.user.id)}`,
      { headers: { "CF-Connecting-IP": adaIp } },
    );
    expect(removeBob.status).toBe(200);
    await removeBob.body?.cancel();

    const [revokedWsClose, revokedRoomClose] = await Promise.all([
      bobWsAfter.ws.waitForClose(5_000),
      bobRoomAfter.ws.waitForClose(5_000),
    ]);
    expect(revokedWsClose.code).toBe(4003);
    expect(revokedRoomClose.code).toBe(4003);

    // 6. Graceful shutdown while Ada still holds open live Workspace + Room TCP sockets.
    const closedPort = server.port;
    const closeStart = performance.now();
    await server.close();
    const closeElapsedMs = performance.now() - closeStart;
    expect(closeElapsedMs).toBeLessThan(5_000);

    const [adaWsClosed, adaRoomClosed] = await Promise.all([
      adaWs.ws.waitForClose(5_000),
      adaRoom.ws.waitForClose(5_000),
    ]);
    expect(adaWsClosed.code).toBeGreaterThanOrEqual(1000);
    expect(adaRoomClosed.code).toBeGreaterThanOrEqual(1000);

    await expectTcpRefused("127.0.0.1", closedPort);
  });
});
