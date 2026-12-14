import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectRoom,
  connectWorkspaceSocket,
  createRoom,
  htmlParagraph,
  joinWorkspace,
  roomSocketPath,
  setupWorkspace,
  signInWithPassword,
} from "../helpers/ember-fixtures.ts";
import { createServerTracker } from "../helpers/server.ts";

async function countSessionAddress(dbUrl: string, ip: string): Promise<number> {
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

describe("Tier 3 Pairwise 6: Multi-Session Auth Revocation WS Close Codes (4001/4003/4004) & session_addresses Cascade", () => {
  const tracker = createServerTracker();

  afterEach(async () => {
    await tracker.cleanupAll();
  });

  it("T3-6.1: signing out Session A closes ONLY Session A's sockets with 4001, preserves Session B, and cascades Session A's session_addresses", async () => {
    const server = await tracker.startServer({ persistent: true, trustProxy: "loopback" });
    const ada = await setupWorkspace(server, {
      headers: { "CF-Connecting-IP": "198.51.100.1" },
    });
    const bobInitial = await joinWorkspace(
      server,
      ada.joinCode,
      {
        name: "Bob Multi",
        emailAddress: "bob-multi@example.com",
        password: "multi session pass",
      },
      { "CF-Connecting-IP": "198.51.100.2" },
    );
    const ops = await createRoom(ada.client, {
      name: "ops",
      kind: "closed",
      memberIds: [ada.user.id, bobInitial.user.id],
    });

    const ipA = "203.0.113.10";
    const ipB = "203.0.113.20";
    const sessionA = await signInWithPassword(
      server,
      { emailAddress: "bob-multi@example.com", password: "multi session pass" },
      { "CF-Connecting-IP": ipA },
    );
    const sessionB = await signInWithPassword(
      server,
      { emailAddress: "bob-multi@example.com", password: "multi session pass" },
      { "CF-Connecting-IP": ipB },
    );

    const wsWorkspaceA = await connectWorkspaceSocket(server, sessionA.client, {
      headers: { "CF-Connecting-IP": ipA },
    });
    const wsRoomA = await connectRoom(server, sessionA.client, ops.id, {
      headers: { "CF-Connecting-IP": ipA },
    });

    const wsWorkspaceB = await connectWorkspaceSocket(server, sessionB.client, {
      headers: { "CF-Connecting-IP": ipB },
    });
    const wsRoomB = await connectRoom(server, sessionB.client, ops.id, {
      headers: { "CF-Connecting-IP": ipB },
    });

    expect(await countSessionAddress(server.dbUrl, ipA)).toBeGreaterThanOrEqual(1);
    expect(await countSessionAddress(server.dbUrl, ipB)).toBeGreaterThanOrEqual(1);

    // Sign out Session A ONLY.
    const signOutA = await sessionA.client.delete("/api/session");
    expect(signOutA.status).toBe(204);
    await signOutA.body?.cancel();

    // Both Session A sockets MUST close with exact 4001 (CloseCode.Reconnect).
    const [closeWsA, closeRoomA] = await Promise.all([
      wsWorkspaceA.ws.waitForClose(5_000),
      wsRoomA.ws.waitForClose(5_000),
    ]);
    expect(closeWsA.code).toBe(4001);
    expect(closeRoomA.code).toBe(4001);

    // Session B's sockets MUST remain OPEN and fully functional.
    expect(wsWorkspaceB.ws.readyState).toBe(1);
    expect(wsRoomB.ws.readyState).toBe(1);
    wsWorkspaceB.ws.sendRaw('{"type":"ping"}');
    expect((await wsWorkspaceB.ws.nextType("pong"))["type"]).toBe("pong");

    const postedAfter = await wsRoomB.postMessage(htmlParagraph("Session B still alive"));
    expect(postedAfter.body).toContain("Session B still alive");

    // Session A's session_addresses cascaded to 0 while Session B's remained intact.
    expect(await countSessionAddress(server.dbUrl, ipA)).toBe(0);
    expect(await countSessionAddress(server.dbUrl, ipB)).toBeGreaterThanOrEqual(1);
  });

  it("T3-6.2: removing a member from a closed room closes their room socket with 4001, sends room.gone, and reconnect closes with 4004", async () => {
    const server = await tracker.startServer({ persistent: true });
    const ada = await setupWorkspace(server, {
      headers: { "CF-Connecting-IP": "198.51.100.1" },
    });
    const bob = await joinWorkspace(
      server,
      ada.joinCode,
      {
        name: "Bob Removed",
        emailAddress: "bob-removed@example.com",
        password: "closed room removal",
      },
      { "CF-Connecting-IP": "198.51.100.20" },
    );

    const ops = await createRoom(ada.client, {
      name: "private-ops",
      kind: "closed",
      memberIds: [ada.user.id, bob.user.id],
    });

    const bobWorkspace = await connectWorkspaceSocket(server, bob.client);
    const bobRoom = await connectRoom(server, bob.client, ops.id);

    const patchRes = await ada.client.patch(`/api/rooms/${encodeURIComponent(ops.id)}/members`, {
      json: { removedIds: [bob.user.id] },
    });
    expect(patchRes.status).toBe(200);
    await patchRes.body?.cancel();

    const roomClose = await bobRoom.ws.waitForClose(5_000);
    expect(roomClose.code).toBe(4001);

    const roomGone = await bobWorkspace.ws.nextJson<{ type: "room.gone"; roomId: string }>(
      (m) => m["type"] === "room.gone" && m["roomId"] === ops.id,
    );
    expect(roomGone.roomId).toBe(ops.id);

    // Reconnecting to the closed room after removal closes immediately with 4004 (NotFound).
    const reconnectWs = await server.connectWs(roomSocketPath(ops.id), { client: bob.client });
    const reconnectClose = await reconnectWs.waitForClose(5_000);
    expect(reconnectClose.code).toBe(4004);
  });

  it("T3-6.3: admin user removal and IP ban both close live sockets with 4003 (Revoked), cascade session_addresses, and block banned IP sign-in with 429", async () => {
    const server = await tracker.startServer({ persistent: true, trustProxy: "loopback" });
    const adminIp = "198.51.100.1";
    const bobIp = "198.51.100.20";
    const carolIp = "198.51.100.99";

    const ada = await setupWorkspace(server, {
      headers: { "CF-Connecting-IP": adminIp },
    });
    const bob = await joinWorkspace(
      server,
      ada.joinCode,
      {
        name: "Bob Departing",
        emailAddress: "bob-depart@example.com",
        password: "departing user pass",
      },
      { "CF-Connecting-IP": bobIp },
    );
    const carol = await joinWorkspace(
      server,
      ada.joinCode,
      {
        name: "Carol Banned",
        emailAddress: "carol-ban@example.com",
        password: "banned user pass",
      },
      { "CF-Connecting-IP": carolIp },
    );

    const bobWs = await connectWorkspaceSocket(server, bob.client, {
      headers: { "CF-Connecting-IP": bobIp },
    });
    const bobRoom = await connectRoom(server, bob.client, ada.room.id, {
      headers: { "CF-Connecting-IP": bobIp },
    });

    const carolWs = await connectWorkspaceSocket(server, carol.client, {
      headers: { "CF-Connecting-IP": carolIp },
    });
    const carolRoom = await connectRoom(server, carol.client, ada.room.id, {
      headers: { "CF-Connecting-IP": carolIp },
    });

    expect(await countSessionAddress(server.dbUrl, bobIp)).toBeGreaterThanOrEqual(1);
    expect(await countSessionAddress(server.dbUrl, carolIp)).toBeGreaterThanOrEqual(1);

    // 1. Admin removes Bob -> both Workspace & Room sockets close with exact 4003 (Revoked).
    const removeBobRes = await ada.client.delete(
      `/api/account/users/${encodeURIComponent(bob.user.id)}`,
      { headers: { "CF-Connecting-IP": adminIp } },
    );
    expect(removeBobRes.status).toBe(200);
    await removeBobRes.body?.cancel();

    const [bobWsClose, bobRoomClose] = await Promise.all([
      bobWs.ws.waitForClose(5_000),
      bobRoom.ws.waitForClose(5_000),
    ]);
    expect(bobWsClose.code).toBe(4003);
    expect(bobRoomClose.code).toBe(4003);

    const bobMe = await bob.client.get("/api/me");
    expect(bobMe.status).toBe(401);
    await bobMe.body?.cancel();
    expect(await countSessionAddress(server.dbUrl, bobIp)).toBe(0);

    // 2. Admin bans Carol (from distinct admin IP) -> sockets close with 4003 & Carol's IP receives 429.
    const banCarolRes = await ada.client.post(
      `/api/users/${encodeURIComponent(carol.user.id)}/ban`,
      { headers: { "CF-Connecting-IP": adminIp } },
    );
    expect(banCarolRes.status).toBe(200);
    await banCarolRes.body?.cancel();

    const [carolWsClose, carolRoomClose] = await Promise.all([
      carolWs.ws.waitForClose(5_000),
      carolRoom.ws.waitForClose(5_000),
    ]);
    expect(carolWsClose.code).toBe(4003);
    expect(carolRoomClose.code).toBe(4003);

    const bannedLogin = await server.createClient().post("/api/session", {
      headers: { "CF-Connecting-IP": carolIp },
      json: { emailAddress: "carol-ban@example.com", password: "banned user pass" },
    });
    expect(bannedLogin.status).toBe(429);
    await bannedLogin.body?.cancel();
  });
});
