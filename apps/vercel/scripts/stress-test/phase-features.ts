import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AVATAR_PATH,
  CloseCode,
  LOGO_PATH,
  ROOM_ICON_NAMES,
  searchQuery,
  type Account,
  type CustomStyles,
  type Directory,
  type DirectRoom,
  type FollowedThreads,
  type Message,
  type ProfileAnswer,
  type RoomId,
  type SearchResults,
  type Section,
  type ServerFrame,
  type SharedRoom,
  type ThreadRepliesPage,
  type ThreadReplyCreated,
} from "@ember/protocol";
import { botSlackPath, type BotAnswer, type Bots } from "@ember/protocol/bots";
import { HangCloseCode } from "@ember/protocol/hangs";
import type { HandledReports, Reports } from "@ember/protocol/reports";
import {
  buildUserForm,
  parseSession,
  type RoomSocket,
  type Session,
  type StressEmberClient,
  type WorkspaceSocket,
} from "./client.ts";
import {
  createMinimalPdf,
  createPatternBuffer,
  createSolidPng,
  mentionMarkup,
  paragraph,
  sha256Hex,
} from "./fixtures.ts";
import type { SetupContext } from "./phase-setup.ts";
import { assert, type CheckRunner } from "./stats.ts";

export interface FeatureSuiteContext {
  readonly openRoom: SharedRoom;
  readonly closedRoom: SharedRoom;
  readonly searchSentinel: string;
}

const SIX_MIB = 6 * 1024 * 1024;
const OVERSIZED_HTTP_BODY_BYTES = 4_800_000; // > 4.5 MB Vercel Function limit

async function pollUntil<T>(
  fn: () => Promise<T | null>,
  timeoutMs: number,
  intervalMs = 150,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const val = await fn();
    if (val !== null) return val;
    if (performance.now() >= deadline) {
      throw new Error(`Condition not met within ${timeoutMs}ms`);
    }
    await sleep(intervalMs);
  }
}

export async function runFeatureMatrix(
  client: StressEmberClient,
  runner: CheckRunner,
  setup: SetupContext,
  options: { readonly tag: string; readonly expectDirectUploads?: boolean },
): Promise<FeatureSuiteContext> {
  const { admin, users, disposableUsers, joinCode } = setup;
  const tag = options.tag;
  const expectDirectUploads = options.expectDirectUploads ?? true;

  const userA = users[0]!;
  const userB = users[1]!;
  const userC = users[2]!;
  const userD = users[3]!;
  const userE = users[4]!;

  // =========================================================================
  // Group 1 — Workspace & Admin Settings
  // =========================================================================
  const originalSettings = await client.settings(admin);
  const originalTagline = originalSettings.account.tagline;
  const { data: originalStylesData } = await client.getJson<CustomStyles>("/api/account/custom_styles", {
    session: admin,
  });

  await runner.check("Phase 2", "1. Workspace & Admin", "PATCH /api/account updates tagline and restores cleanly", async () => {
    const testTagline = `Stress test (${tag})`.slice(0, 30);
    try {
      await client.json("/api/account", "PATCH", { tagline: testTagline }, { session: admin, expected: [200] });
      const updated = await client.settings(admin);
      assert(updated.account.tagline === testTagline, `tagline not updated: ${updated.account.tagline}`);
    } finally {
      await client.json("/api/account", "PATCH", { tagline: originalTagline }, { session: admin, expected: [200] });
    }
  });

  if (originalSettings.account.logo) {
    runner.skip(
      "Phase 2",
      "1. Workspace & Admin",
      "Multipart workspace logo PUT -> GET PNG -> DELETE",
      "Workspace already has a custom logo; skipping destructive upload/delete to preserve branding",
    );
  } else {
    await runner.check("Phase 2", "1. Workspace & Admin", "Multipart workspace logo PUT -> GET PNG -> DELETE", async () => {
      const logoBytes = createSolidPng(256, 256, 230, 80, 30);
      const smallBytes = createSolidPng(128, 128, 230, 80, 30);
      let uploadedLogo = false;
      try {
        const putRes = await client.uploadLogo(
          admin,
          { name: "logo.png", type: "image/png", bytes: logoBytes },
          { name: "logo-large.png", type: "image/png", bytes: logoBytes },
          { name: "logo-small.png", type: "image/png", bytes: smallBytes },
        );
        uploadedLogo = true;
        const { account } = (await putRes.json()) as { account: Account };
        assert(typeof account.logo === "string" && account.logo.length > 0, "account.logo missing after upload");

        const fetchRes = await client.request(account.logo, { method: "GET", session: admin, expected: [200] });
        const ct = fetchRes.headers.get("content-type") ?? "";
        const fetched = new Uint8Array(await fetchRes.arrayBuffer());
        assert(ct.includes("image/png"), `expected image/png logo, got ${ct}`);
        assert(fetched.byteLength > 0, "empty logo response");
      } finally {
        if (uploadedLogo) {
          await client.request(LOGO_PATH, { method: "DELETE", session: admin, expected: [200] });
        }
      }
    });
  }

  await runner.check("Phase 2", "1. Workspace & Admin", "Custom CSS GET/PATCH round-trip and restore", async () => {
    const markerCss = `/* ember-stress-${tag} */`;
    try {
      await client.json(
        "/api/account/custom_styles",
        "PATCH",
        { customStyles: markerCss },
        { session: admin, expected: [200] },
      );
      const { data } = await client.getJson<CustomStyles>("/api/account/custom_styles", { session: admin });
      assert(data.customStyles === markerCss, "customStyles did not persist");
    } finally {
      await client.json(
        "/api/account/custom_styles",
        "PATCH",
        { customStyles: originalStylesData.customStyles },
        { session: admin, expected: [200] },
      );
    }
  });

  await runner.check("Phase 2", "1. Workspace & Admin", "Sections create -> rename -> room_order -> delete", async () => {
    const { sidebar: beforeSidebar } = await client.sidebar(admin);
    const originalSharedOrder = [...(beforeSidebar.sharedOrder ?? [])];
    const originalSections = (beforeSidebar.sections ?? []).map((s) => ({ id: s.id, roomIds: [...s.roomIds] }));

    const { data: created } = await client.json<{ section: Section }>(
      "/api/account/sections",
      "POST",
      { name: `Sec-${tag}` },
      { session: admin, expected: [201] },
    );
    const secId = created.section.id;
    try {
      const { data: renamed } = await client.json<{ section: Section }>(
        `/api/account/sections/${encodeURIComponent(secId)}`,
        "PATCH",
        { name: `Sec-Renamed-${tag}` },
        { session: admin, expected: [200] },
      );
      assert(renamed.section.name === `Sec-Renamed-${tag}`, "section rename mismatch");

      const { sidebar } = await client.sidebar(admin);
      const allSections = (sidebar.sections ?? []).map((s) => ({ id: s.id, roomIds: s.roomIds }));
      await client.json(
        "/api/account/room_order",
        "PUT",
        { roomIds: originalSharedOrder, sections: allSections },
        { session: admin, expected: [200] },
      );
    } finally {
      await client.request(`/api/account/sections/${encodeURIComponent(secId)}`, {
        method: "DELETE",
        session: admin,
        expected: [204],
      });
      await client
        .json(
          "/api/account/room_order",
          "PUT",
          { roomIds: originalSharedOrder, sections: originalSections },
          { session: admin, expected: [200] },
        )
        .catch(() => {});
    }
  });

  await runner.check("Phase 2", "1. Workspace & Admin", "Role promote/demote + directory & autocomplete", async () => {
    try {
      const { data: promoted } = await client.json<{ user: { role: string } }>(
        `/api/account/users/${encodeURIComponent(userA.session.user.id)}`,
        "PATCH",
        { role: "administrator" },
        { session: admin, expected: [200] },
      );
      assert(promoted.user.role === "administrator", "promote failed");
    } finally {
      const { data: demoted } = await client.json<{ user: { role: string } }>(
        `/api/account/users/${encodeURIComponent(userA.session.user.id)}`,
        "PATCH",
        { role: "member" },
        { session: admin, expected: [200] },
      );
      assert(demoted.user.role === "member", "demote failed");
    }

    const { data: dir } = await client.getJson<Directory>("/api/users", { session: userA.session });
    assert(dir.users.some((u) => u.id === userB.session.user.id), "directory missing fake user");
    const autoRes = await client.request("/api/autocompletable/users", {
      method: "GET",
      session: userA.session,
      expected: [200],
    });
    const autoHtml = await autoRes.text();
    assert(autoHtml.includes(userB.session.user.name), "autocomplete HTML missing fake user");
  });

  // =========================================================================
  // Group 2 — Rooms & Direct Messages
  // =========================================================================
  let openRoom!: SharedRoom;
  let closedRoom!: SharedRoom;

  await runner.check("Phase 2", "2. Rooms & DMs", "Create open room (with icon) + rename + delete disposable room", async () => {
    const icon = ROOM_ICON_NAMES[0]!;
    openRoom = await client.createRoom(admin, {
      name: `st-open-${tag}`,
      kind: "open",
      icon,
    });
    assert(openRoom.kind === "open" && openRoom.icon === icon, "open room creation mismatch");

    const disposable = await client.createRoom(admin, { name: `st-tmp-${tag}`, kind: "open" });
    const { data: renamed } = await client.json<{ room: SharedRoom }>(
      `/api/rooms/${encodeURIComponent(disposable.id)}`,
      "PATCH",
      { name: `st-tmp-renamed-${tag}` },
      { session: admin, expected: [200] },
    );
    assert(renamed.room.name === `st-tmp-renamed-${tag}`, "room rename mismatch");
    await client.request(`/api/rooms/${encodeURIComponent(disposable.id)}`, {
      method: "DELETE",
      session: admin,
      expected: [204],
    });
  });

  await runner.check(
    "Phase 2",
    "2. Rooms & DMs",
    "Closed room access isolation (404 HTTP & CloseCode.NotFound WS) + live member add/remove",
    async () => {
      closedRoom = await client.createRoom(admin, {
        name: `st-closed-${tag}`,
        kind: "closed",
        memberIds: [admin.user.id, userA.session.user.id, userB.session.user.id],
      });
      assert(closedRoom.kind === "closed", "closed room kind mismatch");

      // Non-member userC blocked over HTTP and WS
      const settingsRes = await client.request(`/api/rooms/${encodeURIComponent(closedRoom.id)}/settings`, {
        method: "GET",
        session: userC.session,
        expected: [404],
      });
      await settingsRes.text();

      const wsProbe = await client.probeWebSocket(
        `/api/rooms/${encodeURIComponent(closedRoom.id)}/socket?visible=1&protocol=5`,
        { session: userC.session },
      );
      if (wsProbe.kind === "opened") wsProbe.ws.close(1000);
      assert(
        wsProbe.kind === "closed" && wsProbe.code === CloseCode.NotFound,
        `expected CloseCode.NotFound (${CloseCode.NotFound}), got ${wsProbe.kind === "closed" ? `closed(${wsProbe.code}: ${wsProbe.reason})` : wsProbe.kind === "http-rejected" ? `http(${wsProbe.status})` : "opened (socket did not close within 1500ms)"}`,
      );

      // Open workspace socket for userC, add & remove them from closedRoom, verify live frames
      const { socket: wsC } = await client.openWorkspaceSocket(userC.session);
      try {
        const savedWaiter = wsC.waitFor((f) => f.type === "room.saved" && f.room.id === closedRoom.id);
        await client.json(
          `/api/rooms/${encodeURIComponent(closedRoom.id)}/members`,
          "PATCH",
          { addedIds: [userC.session.user.id], removedIds: [] },
          { session: admin, expected: [200] },
        );
        await savedWaiter;

        const goneWaiter = wsC.waitFor((f) => f.type === "room.gone" && f.roomId === closedRoom.id);
        await client.json(
          `/api/rooms/${encodeURIComponent(closedRoom.id)}/members`,
          "PATCH",
          { addedIds: [], removedIds: [userC.session.user.id] },
          { session: admin, expected: [200] },
        );
        await goneWaiter;
      } finally {
        wsC.close();
      }
    },
  );

  await runner.check("Phase 2", "2. Rooms & DMs", "1:1 DM, group DM, self-DM, leave private room", async () => {
    const dm1 = await client.json<{ room: DirectRoom }>(
      "/api/directs",
      "POST",
      { userIds: [userB.session.user.id] },
      { session: userA.session, expected: [200, 201] },
    );
    assert(dm1.data.room.kind === "direct" && dm1.data.room.members.length === 2, "1:1 DM mismatch");

    const dmGroup = await client.json<{ room: DirectRoom }>(
      "/api/directs",
      "POST",
      { userIds: [userB.session.user.id, userC.session.user.id] },
      { session: userA.session, expected: [200, 201] },
    );
    assert(dmGroup.data.room.kind === "direct" && dmGroup.data.room.members.length === 3, "group DM mismatch");

    const dmSelf = await client.json<{ room: DirectRoom }>(
      "/api/directs",
      "POST",
      { userIds: [] },
      { session: userA.session, expected: [200, 201] },
    );
    assert(dmSelf.data.room.kind === "direct" && dmSelf.data.room.members.length === 1, "self DM mismatch");

    // Non-creator member leaves a private room
    const leaveable = await client.createRoom(admin, {
      name: `st-leave-${tag}`,
      kind: "closed",
      memberIds: [admin.user.id, userC.session.user.id],
    });
    await client.request(`/api/rooms/${encodeURIComponent(leaveable.id)}/membership`, {
      method: "DELETE",
      session: userC.session,
      expected: [204],
    });
    await client.request(`/api/rooms/${encodeURIComponent(leaveable.id)}`, {
      method: "DELETE",
      session: admin,
      expected: [204],
    });
  });

  await runner.check("Phase 2", "2. Rooms & DMs", "Starring, favorite ordering, involvement levels, sidebar ETag 304", async () => {
    await client.json(
      `/api/rooms/${encodeURIComponent(openRoom.id)}/favorite`,
      "PUT",
      { favorite: true },
      { session: userA.session, expected: [200] },
    );
    await client.json(
      `/api/rooms/${encodeURIComponent(closedRoom.id)}/favorite`,
      "PUT",
      { favorite: true },
      { session: userA.session, expected: [200] },
    );
    await client.json(
      "/api/sidebar/order",
      "PUT",
      { roomIds: [closedRoom.id, openRoom.id] },
      { session: userA.session, expected: [200] },
    );
    await client.json(
      `/api/rooms/${encodeURIComponent(openRoom.id)}/involvement`,
      "PUT",
      { involvement: "everything" },
      { session: userA.session, expected: [200] },
    );
    await client.json(
      `/api/rooms/${encodeURIComponent(openRoom.id)}/involvement`,
      "PUT",
      { involvement: "mentions" },
      { session: userA.session, expected: [200] },
    );

    const { etag } = await client.sidebar(userA.session);
    assert(etag !== null && etag.length > 0, "sidebar did not return an ETag");
    const notMod = await client.request("/api/sidebar", {
      method: "GET",
      session: userA.session,
      headers: { "If-None-Match": etag },
      expected: [304],
    });
    await notMod.text();

    await client.json(
      `/api/rooms/${encodeURIComponent(openRoom.id)}/favorite`,
      "PUT",
      { favorite: false },
      { session: userA.session, expected: [200] },
    );
    await client.json(
      `/api/rooms/${encodeURIComponent(closedRoom.id)}/favorite`,
      "PUT",
      { favorite: false },
      { session: userA.session, expected: [200] },
    );
  });

  // =========================================================================
  // Group 3 — Messaging & Realtime WebSockets
  // =========================================================================
  let rootMessageForThread!: Message;
  let sockA!: RoomSocket;
  let sockB!: RoomSocket;
  let wsWorkspaceA!: WorkspaceSocket;
  let wsWorkspaceB!: WorkspaceSocket;

  await runner.check("Phase 2", "3. Realtime WS", "Local ping/pong fast-path + presence join/leave + workspace presence", async () => {
    const openedWsA = await client.openWorkspaceSocket(userA.session);
    const openedWsB = await client.openWorkspaceSocket(userB.session);
    wsWorkspaceA = openedWsA.socket;
    wsWorkspaceB = openedWsB.socket;

    const wsPingMs = await wsWorkspaceA.ping();
    wsWorkspaceA.send({ type: "presence.active", active: true });
    wsWorkspaceA.send({ type: "presence.visible", visible: true });

    const openedA = await client.openRoomSocket(userA.session, openRoom.id, { visible: true });
    sockA = openedA.socket;
    const joinWaiter = sockA.waitFor(
      (f) => f.type === "presence.joined" && f.user.id === userB.session.user.id,
    );
    const openedB = await client.openRoomSocket(userB.session, openRoom.id, { visible: true });
    sockB = openedB.socket;
    await joinWaiter;

    const roomPingMs = await sockA.ping();
    return `wsPing=${wsPingMs.toFixed(1)}ms, roomPing=${roomPingMs.toFixed(1)}ms`;
  });

  try {
    await runner.check(
      "Phase 2",
      "3. Realtime WS",
      "message.create (HTML + @mention), typing, message.update (author/non-author), delete, boosts, message.check",
      async () => {
        // Typing indicator
        const typingStartWaiter = sockB.waitFor(
          (f) => f.type === "typing" && f.user.id === userA.session.user.id && f.typing === true,
        );
        sockA.send({ type: "typing.start" });
        await typingStartWaiter;

        const typingStopWaiter = sockB.waitFor(
          (f) => f.type === "typing" && f.user.id === userA.session.user.id && f.typing === false,
        );
        sockA.send({ type: "typing.stop" });
        await typingStopWaiter;

        // Create message with rich HTML + mention
        const clientMessageId = randomUUID();
        const body = `<p>Hello ${mentionMarkup(userB.session.user.id, userB.session.user.name)} — <strong>bold</strong> and <code>code()</code> (${tag})</p>`;
        const bRecvWaiter = sockB.waitFor(
          (f): f is Extract<ServerFrame, { type: "message.created" }> =>
            f.type === "message.created" && f.message.clientMessageId === clientMessageId,
        );
        const { message: created } = await sockA.post(body, { clientMessageId });
        const bRecv = await bRecvWaiter;
        assert(bRecv.message.id === created.id, "broadcast message id mismatch");
        assert(created.mentions.some((m) => m.id === userB.session.user.id), "mention not recorded");
        rootMessageForThread = created;

        // Author edit succeeds
        const editWaiter = sockB.waitFor(
          (f): f is Extract<ServerFrame, { type: "message.updated" }> =>
            f.type === "message.updated" && f.message.id === created.id,
        );
        sockA.send({ type: "message.update", messageId: created.id, body: `${body}<p>edited</p>` });
        const edited = await editWaiter;
        assert(edited.message.editedAt !== null, "editedAt should be populated");

        // Non-author non-admin edit refused with error frame
        const errWaiter = sockB.waitFor(
          (f) => f.type === "error" && f.message.toLowerCase().includes("edit"),
        );
        sockB.send({ type: "message.update", messageId: created.id, body: "<p>hijack</p>" });
        await errWaiter;

        // Boost create + delete
        const boostCreateWaiter = sockA.waitFor(
          (f): f is Extract<ServerFrame, { type: "boost.created" }> =>
            f.type === "boost.created" && f.boost.messageId === created.id && f.boost.content === "🔥",
        );
        sockB.send({ type: "boost.create", messageId: created.id, content: "🔥" });
        const boostCreated = await boostCreateWaiter;

        const boostDeleteWaiter = sockA.waitFor(
          (f) => f.type === "boost.deleted" && f.boostId === boostCreated.boost.id,
        );
        sockB.send({ type: "boost.delete", boostId: boostCreated.boost.id });
        await boostDeleteWaiter;

        // Delete a disposable message
        const { message: toDelete } = await sockA.post(paragraph(`disposable-delete-${tag}`));
        const delWaiter = sockB.waitFor(
          (f) => f.type === "message.deleted" && f.messageId === toDelete.id,
        );
        sockA.send({ type: "message.delete", messageId: toDelete.id });
        await delWaiter;

        // message.check
        const missingId = randomUUID();
        const checkedWaiter = sockA.waitFor(
          (f): f is Extract<ServerFrame, { type: "message.checked" }> => f.type === "message.checked",
        );
        sockA.send({ type: "message.check", clientMessageIds: [clientMessageId, missingId] });
        const checked = await checkedWaiter;
        assert(checked.stored.includes(clientMessageId), "message.check missing stored id");
        assert(checked.missing.includes(missingId), "message.check missing unknown id");
      },
    );

    await runner.check("Phase 2", "3. Realtime WS", "Unread badge (room.unread) and read clear (room.read) via workspace WS", async () => {
      // Close sockB so userB is not viewing openRoom, then mention userB -> triggers room.unread
      const leftWaiter = sockA.waitFor(
        (f) => f.type === "presence.left" && f.userId === userB.session.user.id,
      );
      sockB.close();
      await leftWaiter;

      const unreadWaiter = wsWorkspaceB.waitFor(
        (f) => f.type === "room.unread" && f.roomId === openRoom.id,
      );
      await sockA.post(`<p>Ping ${mentionMarkup(userB.session.user.id, userB.session.user.name)} unread check</p>`);
      await unreadWaiter;

      // Reopen visible room socket -> clears unread via room.read
      const readWaiter = wsWorkspaceB.waitFor(
        (f) => f.type === "room.read" && f.roomId === openRoom.id,
      );
      const reopened = await client.openRoomSocket(userB.session, openRoom.id, { visible: true });
      sockB = reopened.socket;
      await readWaiter;
    });

    await runner.check("Phase 2", "3. Realtime WS", "?since=<seq> reconnect resume delivers exact missed msgs & deletions", async () => {
      const savedSeq = sockB.lastSeq;
      assert(savedSeq > 0, `expected seq > 0, got ${savedSeq}`);
      sockB.close();
      await sockB.waitForClose();

      const { message: m1 } = await sockA.post(paragraph(`resume-kept-1-${tag}`));
      const { message: m2 } = await sockA.post(paragraph(`resume-deleted-${tag}`));
      const delAck = sockA.waitFor((f) => f.type === "message.deleted" && f.messageId === m2.id);
      sockA.send({ type: "message.delete", messageId: m2.id });
      await delAck;
      const { message: m3 } = await sockA.post(paragraph(`resume-kept-2-${tag}`));

      const resumed = await client.openRoomSocket(userB.session, openRoom.id, {
        visible: true,
        since: savedSeq,
      });
      sockB = resumed.socket;
      assert(
        resumed.welcomeOrResumed.type === "resumed",
        `expected resumed frame, got ${resumed.welcomeOrResumed.type}`,
      );
      const ids = new Set(resumed.welcomeOrResumed.messages.map((m) => m.id));
      assert(ids.has(m1.id) && ids.has(m3.id), "resumed frame missing created messages");
      assert(
        resumed.welcomeOrResumed.deletedIds.includes(m2.id),
        "resumed frame missing deletedId",
      );
      return `seq ${savedSeq} -> ${resumed.welcomeOrResumed.seq}`;
    });

    // =========================================================================
    // Group 4 — Scheduled Messages
    // =========================================================================
    await runner.check("Phase 2", "4. Scheduled Messages", "schedule -> edit -> reschedule -> reconnect persistence -> send now & delete", async () => {
      const sendAt1 = new Date(Date.now() + 3600_000).toISOString();
      const sendAt2 = new Date(Date.now() + 7200_000).toISOString();
      const cid1 = randomUUID();

      const sched1Waiter = sockA.waitFor(
        (f): f is Extract<ServerFrame, { type: "scheduled" }> =>
          f.type === "scheduled" && f.messages.some((m) => m.body.includes(`sched-1-${tag}`)),
      );
      sockA.send({
        type: "message.schedule",
        clientMessageId: cid1,
        body: paragraph(`sched-1-${tag}`),
        sendAt: sendAt1,
      });
      const sched1 = await sched1Waiter;
      const entry1 = sched1.messages.find((m) => m.body.includes(`sched-1-${tag}`))!;

      // Edit scheduled
      const editWaiter = sockA.waitFor(
        (f): f is Extract<ServerFrame, { type: "scheduled" }> =>
          f.type === "scheduled" && f.edited === entry1.id,
      );
      sockA.send({
        type: "scheduled.edit",
        scheduledId: entry1.id,
        body: paragraph(`sched-1-edited-${tag}`),
      });
      await editWaiter;

      // Reschedule
      const reschedWaiter = sockA.waitFor(
        (f): f is Extract<ServerFrame, { type: "scheduled" }> =>
          f.type === "scheduled" && f.messages.some((m) => m.id === entry1.id && m.sendAt === sendAt2),
      );
      sockA.send({ type: "scheduled.reschedule", scheduledId: entry1.id, sendAt: sendAt2 });
      await reschedWaiter;

      // Schedule a second one to test delete
      const sched2Waiter = sockA.waitFor(
        (f): f is Extract<ServerFrame, { type: "scheduled" }> =>
          f.type === "scheduled" && f.messages.some((m) => m.body.includes(`sched-2-${tag}`)),
      );
      sockA.send({
        type: "message.schedule",
        clientMessageId: randomUUID(),
        body: paragraph(`sched-2-${tag}`),
        sendAt: sendAt2,
      });
      const sched2 = await sched2Waiter;
      const entry2 = sched2.messages.find((m) => m.body.includes(`sched-2-${tag}`))!;

      // Reconnect check: fresh socket sees pending scheduled items in welcome
      const checkSock = await client.openRoomSocket(userA.session, openRoom.id, { visible: false });
      try {
        assert(
          (checkSock.welcomeOrResumed.scheduled ?? []).some((m) => m.id === entry1.id),
          "scheduled message missing on reconnect welcome",
        );
      } finally {
        checkSock.socket.close();
      }

      // Send entry1 now -> broadcasts to sockB
      const broadcastWaiter = sockB.waitFor(
        (f): f is Extract<ServerFrame, { type: "message.created" }> =>
          f.type === "message.created" && f.message.plainText.includes(`sched-1-edited-${tag}`),
      );
      sockA.send({ type: "scheduled.send", scheduledId: entry1.id });
      await broadcastWaiter;

      // Delete entry2
      const delSchedWaiter = sockA.waitFor(
        (f): f is Extract<ServerFrame, { type: "scheduled" }> =>
          f.type === "scheduled" && !f.messages.some((m) => m.id === entry2.id),
      );
      sockA.send({ type: "scheduled.delete", scheduledId: entry2.id });
      await delSchedWaiter;
    });

    // =========================================================================
    // Group 5 — Threads
    // =========================================================================
    await runner.check("Phase 2", "5. Threads", "WS & HTTP replies, alsoSend, thread.open/before, follow/unfollow, /api/threads & mark read", async () => {
      const parentId = rootMessageForThread.id;

      // WS thread-only reply
      const r1 = await sockB.post(paragraph(`thread-reply-ws-1-${tag}`), {
        parentId,
        alsoSend: false,
      });
      assert(r1.message.parentId === parentId && !r1.message.alsoSent, "thread-only reply mismatch");

      // WS reply alsoSend: true
      const r2 = await sockA.post(paragraph(`thread-reply-also-${tag}`), {
        parentId,
        alsoSend: true,
      });
      assert(r2.message.parentId === parentId && r2.message.alsoSent === true, "alsoSend reply mismatch");

      // HTTP inline reply
      const { data: httpReply } = await client.json<ThreadReplyCreated>(
        `/api/rooms/${encodeURIComponent(openRoom.id)}/threads/${encodeURIComponent(parentId)}/replies`,
        "POST",
        { clientMessageId: randomUUID(), body: paragraph(`thread-reply-http-3-${tag}`), alsoSend: false },
        { session: userB.session, expected: [201] },
      );
      assert(httpReply.message.parentId === parentId, "HTTP thread reply parentId mismatch");

      // HTTP list replies
      const { data: listed } = await client.getJson<ThreadRepliesPage>(
        `/api/rooms/${encodeURIComponent(openRoom.id)}/threads/${encodeURIComponent(parentId)}/replies`,
        { session: userA.session },
      );
      assert(listed.messages.length >= 3, `expected >=3 replies, got ${listed.messages.length}`);

      // WS thread.open + thread.before + thread.close
      const openedWaiter = sockA.waitFor(
        (f): f is Extract<ServerFrame, { type: "thread.opened" }> =>
          f.type === "thread.opened" && f.parentId === parentId,
      );
      sockA.send({ type: "thread.open", parentId });
      const opened = await openedWaiter;
      assert(opened.parent?.id === parentId && opened.messages.length >= 3, "thread.opened mismatch");

      const beforeWaiter = sockA.waitFor(
        (f): f is Extract<ServerFrame, { type: "thread.history" }> =>
          f.type === "thread.history" && f.parentId === parentId,
      );
      sockA.send({ type: "thread.before", parentId, before: httpReply.message.id, limit: 2 });
      const hist = await beforeWaiter;
      assert(hist.messages.length >= 1, "thread.before returned no older replies");
      sockA.send({ type: "thread.close", parentId });

      // Follow / unfollow / re-follow + /api/threads + mark read
      await client.json(
        `/api/rooms/${encodeURIComponent(openRoom.id)}/threads/${encodeURIComponent(parentId)}/follow`,
        "PUT",
        { following: false },
        { session: userA.session, expected: [200] },
      );
      await client.json(
        `/api/rooms/${encodeURIComponent(openRoom.id)}/threads/${encodeURIComponent(parentId)}/follow`,
        "PUT",
        { following: true },
        { session: userA.session, expected: [200] },
      );
      const { data: followCheck } = await client.getJson<{ following: boolean }>(
        `/api/rooms/${encodeURIComponent(openRoom.id)}/threads/${encodeURIComponent(parentId)}/follow`,
        { session: userA.session },
      );
      assert(followCheck.following === true, "thread follow did not persist");

      const { data: followed } = await client.getJson<FollowedThreads>("/api/threads", {
        session: userA.session,
      });
      assert(followed.threads.some((t) => t.parent.id === parentId), "/api/threads missing followed thread");

      await client.json(
        `/api/rooms/${encodeURIComponent(openRoom.id)}/threads/${encodeURIComponent(parentId)}/read`,
        "POST",
        {},
        { session: userA.session, expected: [204] },
      );
      await client.request("/api/threads/read", {
        method: "POST",
        session: userA.session,
        expected: [204],
      });
    });

    // =========================================================================
    // Group 6 — Files, Direct-to-Private-Vercel-Blob & Range 206
    // =========================================================================
    await runner.check("Phase 2", "6. Files & Private Blob", "Direct PNG upload + thumbnail preview + server-sniffed dimensions", async () => {
      const imgBytes = createSolidPng(320, 240, 40, 140, 210);
      const previewBytes = createSolidPng(160, 120, 40, 140, 210);
      const res = await client.uploadFile(
        userA.session,
        openRoom.id,
        { name: `photo-${tag}.png`, type: "image/png", bytes: imgBytes },
        { preview: { name: `photo-${tag}-preview.png`, type: "image/png", bytes: previewBytes } },
      );
      if (expectDirectUploads) {
        assert(res.usedDirect, "expected direct-to-storage upload on Vercel");
      }
      const att = res.message.attachment;
      assert(att !== undefined, "missing attachment on file message");
      assert(att.contentType === "image/png", `expected image/png, got ${att.contentType}`);
      assert(att.width === 320 && att.height === 240, `expected 320x240, got ${att.width}x${att.height}`);
      assert(att.previewUrl !== undefined, "missing previewUrl");

      const prevRes = await client.request(att.previewUrl, { method: "GET", session: userB.session, expected: [200] });
      const prevDl = new Uint8Array(await prevRes.arrayBuffer());
      assert(sha256Hex(prevDl) === sha256Hex(previewBytes), "preview download SHA-256 mismatch");
      return `direct=${res.usedDirect}, ${att.width}x${att.height}, ${res.durationMs.toFixed(0)}ms`;
    });

    await runner.check("Phase 2", "6. Files & Private Blob", "PDF magic-byte sniff + 0-byte fallback upload", async () => {
      const pdfBytes = createMinimalPdf(`Ember Vercel Stress ${tag}`);
      const pdfRes = await client.uploadFile(userA.session, openRoom.id, {
        name: `spec-${tag}.pdf`,
        type: "application/octet-stream", // intentionally generic to prove server-side magic sniffing
        bytes: pdfBytes,
      });
      assert(pdfRes.message.attachment?.contentType === "application/pdf", "PDF magic sniff failed");
      const dlRes = await client.request(pdfRes.message.attachment.url, {
        method: "GET",
        session: userB.session,
        expected: [200],
      });
      assert(sha256Hex(new Uint8Array(await dlRes.arrayBuffer())) === sha256Hex(pdfBytes), "PDF SHA-256 mismatch");

      const emptyRes = await client.uploadFile(userA.session, openRoom.id, {
        name: `empty-${tag}.txt`,
        type: "text/plain",
        bytes: new Uint8Array(0),
      });
      assert(emptyRes.message.attachment?.byteSize === 0, "0-byte upload size mismatch");
    });

    let rawBlobUrlForPrivateCheck: string | undefined;

    await runner.check(
      "Phase 2",
      "6. Files & Private Blob",
      "6 MiB direct Blob upload (>4.5 MB cap bypass) + full SHA-256 + Range 206 byte-exact checks",
      async () => {
        const bigBytes = createPatternBuffer(SIX_MIB, 0x51a2_9c3f);
        const expectedSha = sha256Hex(bigBytes);
        const uploaded = await client.uploadFile(userA.session, openRoom.id, {
          name: `big-6mb-${tag}.bin`,
          type: "application/octet-stream",
          bytes: bigBytes,
        });
        if (expectDirectUploads) {
          assert(uploaded.usedDirect, "6 MiB upload must use direct-to-Blob path");
        }
        rawBlobUrlForPrivateCheck = uploaded.directTargetUrl;
        const att = uploaded.message.attachment;
        assert(att !== undefined && att.byteSize === SIX_MIB, `expected ${SIX_MIB} bytes, got ${att?.byteSize}`);

        // Head Range 206: bytes=0-1023
        const headRange = await client.request(att.url, {
          method: "GET",
          session: userB.session,
          headers: { Range: "bytes=0-1023" },
          expected: [206],
        });
        const headBuf = new Uint8Array(await headRange.arrayBuffer());
        assert(headBuf.byteLength === 1024, `expected 1024 bytes for head range, got ${headBuf.byteLength}`);
        assert(
          sha256Hex(headBuf) === sha256Hex(bigBytes.subarray(0, 1024)),
          "Range bytes=0-1023 content mismatch",
        );

        // Mid-file Range 206: bytes=1048576-1052671 (4 KiB at 1 MiB offset)
        const midStart = 1024 * 1024;
        const midEnd = midStart + 4095;
        const midRange = await client.request(att.url, {
          method: "GET",
          session: userB.session,
          headers: { Range: `bytes=${midStart}-${midEnd}` },
          expected: [206],
        });
        const midBuf = new Uint8Array(await midRange.arrayBuffer());
        assert(midBuf.byteLength === 4096, `expected 4096 bytes for mid range, got ${midBuf.byteLength}`);
        assert(
          sha256Hex(midBuf) === sha256Hex(bigBytes.subarray(midStart, midEnd + 1)),
          "Range mid-file content mismatch",
        );

        // Full 200 download SHA-256 verification
        const fullRes = await client.request(att.url, { method: "GET", session: userB.session, expected: [200] });
        const fullBuf = new Uint8Array(await fullRes.arrayBuffer());
        assert(fullBuf.byteLength === SIX_MIB, `full download size mismatch: ${fullBuf.byteLength}`);
        assert(sha256Hex(fullBuf) === expectedSha, "full 6 MiB download SHA-256 mismatch");
        return `6.00 MiB uploaded in ${uploaded.durationMs.toFixed(0)}ms, 200 + 2x Range 206 SHA-256 exact`;
      },
    );

    await runner.check(
      "Phase 2",
      "6. Files & Private Blob",
      "Blob security: bare Private Blob URL returns 403, __system/session-secret blocked, >4.5 MB Function body returns 413",
      async () => {
        // 1. Bare private Blob URL unauthenticated GET must be rejected (401/403)
        if (rawBlobUrlForPrivateCheck && !rawBlobUrlForPrivateCheck.includes("/presign/")) {
          // Strip any query string from presigned URL to hit the bare canonical Blob URL
          const bareUrl = rawBlobUrlForPrivateCheck.split("?")[0]!;
          const bareRes = await fetch(bareUrl, { method: "GET" });
          await bareRes.arrayBuffer().catch(() => {});
          assert(
            bareRes.status === 401 || bareRes.status === 403,
            `bare Private Blob URL ${bareUrl} returned ${bareRes.status} (expected 401/403)`,
          );
        }

        // 2. Reserved __system/session-secret path via Ember file route must never succeed
        const sysRes = await client.request("/api/files/__system/session-secret", {
          method: "GET",
          session: admin,
          expected: [400, 403, 404],
        });
        await sysRes.text();

        // 3. Direct >4.5 MB Function POST must return 413 cleanly
        const tooBig = new Uint8Array(OVERSIZED_HTTP_BODY_BYTES);
        tooBig.fill(0x61); // 'a'
        const bigPost = await client.request("/api/rooms", {
          method: "POST",
          session: admin,
          headers: { "Content-Type": "application/json" },
          body: tooBig,
          expected: [413],
        });
        await bigPost.text();
      },
    );

    // =========================================================================
    // Group 7 — Profile, Avatars & Personal Preferences
    // =========================================================================
    await runner.check("Phase 2", "7. Profile & Prefs", "Avatar PUT/GET/DELETE, notifications pause, hang sounds, session transfer", async () => {
      const avBytes = createSolidPng(96, 96, 120, 60, 200);
      const putRes = await client.uploadAvatar(userA.session, {
        name: "me.png",
        type: "image/png",
        bytes: avBytes,
      });
      const prof = (await putRes.json()) as ProfileAnswer;
      const avGet = await client.request(prof.profile.avatarUrl, {
        method: "GET",
        session: userA.session,
        expected: [200],
      });
      assert((avGet.headers.get("content-type") ?? "").includes("image/png"), "avatar not served as image/png");
      await avGet.arrayBuffer();
      await client.request(AVATAR_PATH, { method: "DELETE", session: userA.session, expected: [200] });

      // Notifications pause + resume
      const pauseUntil = new Date(Date.now() + 30 * 60_000).toISOString();
      const { data: paused } = await client.json<{ user: { pausedUntil?: string } }>(
        "/api/users/me/notifications-pause",
        "PUT",
        { until: pauseUntil },
        { session: userA.session, expected: [200] },
      );
      assert(typeof paused.user.pausedUntil === "string", "pausedUntil not set");
      await client.json(
        "/api/users/me/notifications-pause",
        "PUT",
        { until: null },
        { session: userA.session, expected: [200] },
      );

      // Hang sounds
      const { data: sounds } = await client.json<{ sounds: { music: boolean; chimes: boolean } }>(
        "/api/users/me/huddle-sounds",
        "PATCH",
        { music: false, chimes: true },
        { session: userA.session, expected: [200] },
      );
      assert(sounds.sounds.music === false && sounds.sounds.chimes === true, "hang sounds mismatch");

      // Session transfer redemption + invalid transfer rejection
      const { data: myProfile } = await client.getJson<ProfileAnswer>("/api/users/me/profile", {
        session: userA.session,
      });
      assert(typeof myProfile.transferId === "string" && myProfile.transferId.length > 0, "missing transferId");
      const transferRes = await client.request("/api/session/transfers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transferId: myProfile.transferId }),
        expected: [201],
      });
      const transferred = await parseSession(transferRes);
      assert(transferred.user.id === userA.session.user.id, "transferred session user mismatch");
      await client.request("/api/session", {
        method: "DELETE",
        session: transferred,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
        expected: [204],
      });

      const badTransfer = await client.request("/api/session/transfers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transferId: "bogus-transfer-token" }),
        expected: [400],
      });
      await badTransfer.text();
    });

    // =========================================================================
    // Group 8 — Bots & Webhooks
    // =========================================================================
    await runner.check("Phase 2", "8. Bots & Webhooks", "Create bot with avatar -> list/patch -> Slack webhook card -> rotate key -> delete", async () => {
      const botAvatar = { name: "bot.png", type: "image/png", bytes: createSolidPng(64, 64, 50, 190, 120) };
      const form = buildUserForm({ name: `StressBot-${tag}` }, botAvatar);
      const createRes = await client.request("/api/account/bots", {
        method: "POST",
        body: form.body,
        session: admin,
        expected: [201],
      });
      const { bot } = (await createRes.json()) as BotAnswer;
      try {
        const { data: botsList } = await client.getJson<Bots>("/api/account/bots", { session: admin });
        assert(botsList.bots.some((b) => b.id === bot.id), "bot not listed");

        await client.json(
          `/api/account/bots/${encodeURIComponent(bot.id)}`,
          "PATCH",
          { name: `StressBot-v2-${tag}` },
          { session: admin, expected: [200] },
        );

        // Post Slack incoming webhook card and verify live WS broadcast
        const cardWaiter = sockA.waitFor(
          (f): f is Extract<ServerFrame, { type: "message.created" }> =>
            f.type === "message.created" &&
            f.message.creator.id === bot.id &&
            Array.isArray(f.message.cards) &&
            f.message.cards.length > 0,
        );
        const slackRes = await client.request(botSlackPath(openRoom.id, bot.key), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: `Deploy check from ${tag}`,
            blocks: [
              {
                type: "section",
                text: { type: "mrkdwn", text: `*Vercel Stress* — bot webhook verified (${tag})` },
              },
            ],
          }),
          expected: [200, 201],
        });
        await slackRes.text();
        await cardWaiter;

        // Rotate bot key -> old key rejected, new key accepted
        const oldKey = bot.key;
        const { data: rotated } = await client.json<BotAnswer>(
          `/api/account/bots/${encodeURIComponent(bot.id)}/key`,
          "PUT",
          {},
          { session: admin, expected: [200] },
        );
        assert(rotated.bot.key !== oldKey, "bot key did not change");

        const rejected = await client.request(botSlackPath(openRoom.id, oldKey), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "stale key" }),
          expected: [401, 403, 404],
        });
        await rejected.text();

        const rotatedRes = await client.request(botSlackPath(openRoom.id, rotated.bot.key), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: `Rotated key OK (${tag})` }),
          expected: [200, 201],
        });
        await rotatedRes.text();
      } finally {
        await client.request(`/api/account/bots/${encodeURIComponent(bot.id)}`, {
          method: "DELETE",
          session: admin,
          expected: [204],
        });
      }
    });

    // =========================================================================
    // Group 9 — Moderation, Safety & Revocations
    // =========================================================================
    await runner.check("Phase 2", "9. Moderation & Safety", "Blocked words refuse WS message (rewrite:true) and join (422), then restore", async () => {
      const sentinelWord = `zqxjblocked${tag.replace(/[^a-z0-9]/gi, "").toLowerCase()}`;
      const origBlocked = originalSettings.blockedWords ?? [];
      let blockedRoom: SharedRoom | null = null;
      try {
        await client.json(
          "/api/account",
          "PATCH",
          { blockedWords: [...origBlocked, sentinelWord] },
          { session: admin, expected: [200] },
        );

        // Fresh room has no cached blockedWords list, so it loads the updated list immediately
        blockedRoom = await client.createRoom(admin, { name: `st-blk-${tag}`, kind: "open" });
        const freshSock = await client.openRoomSocket(userA.session, blockedRoom.id, { visible: true });
        try {
          const cid = randomUUID();
          const refusedWaiter = freshSock.socket.waitFor(
            (f): f is Extract<ServerFrame, { type: "error" }> =>
              f.type === "error" && f.clientMessageId === cid,
          );
          freshSock.socket.send({
            type: "message.create",
            clientMessageId: cid,
            body: paragraph(`Testing ${sentinelWord} rejection`),
          });
          const refused = await refusedWaiter;
          assert(refused.rewrite === true, `expected rewrite:true on blocked word error, got ${JSON.stringify(refused)}`);
        } finally {
          freshSock.socket.close();
        }

        // Join with blocked name returns 422
        const badJoin = await client.request(`/api/join/${encodeURIComponent(joinCode)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: `User ${sentinelWord}`,
            emailAddress: `${tag}.blocked@stress.ember.test`,
            password: "ValidPassword!123",
          }),
          expected: [422],
        });
        await badJoin.text();
      } finally {
        if (blockedRoom) {
          await client
            .request(`/api/rooms/${encodeURIComponent(blockedRoom.id)}`, {
              method: "DELETE",
              session: admin,
              expected: [204],
            })
            .catch(() => {});
        }
        await client.json(
          "/api/account",
          "PATCH",
          { blockedWords: origBlocked },
          { session: admin, expected: [200] },
        );
      }
    });

    await runner.check("Phase 2", "9. Moderation & Safety", "Block/unblock user triggers blocks.changed and refuses new DM (403)", async () => {
      const { socket: wsD } = await client.openWorkspaceSocket(userD.session);
      try {
        const blockWaiter = wsD.waitFor(
          (f) => f.type === "blocks.changed" && f.blocks.userIds.includes(userE.session.user.id),
        );
        await client.request(`/api/users/${encodeURIComponent(userE.session.user.id)}/block`, {
          method: "POST",
          session: userD.session,
          expected: [200],
        });
        await blockWaiter;

        // userE cannot start a brand-new group DM including userD while blocked
        // (include a fresh per-run disposable user so repeated --users-file runs never reopen a prior DM)
        const groupMembers = [userD.session.user.id, disposableUsers[0]!.session.user.id];
        const refusedDm = await client.request("/api/directs", {
          method: "POST",
          session: userE.session,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userIds: groupMembers }),
          expected: [403],
        });
        await refusedDm.text();

        // Unblock -> new group DM now succeeds
        await client.request(`/api/users/${encodeURIComponent(userE.session.user.id)}/block`, {
          method: "DELETE",
          session: userD.session,
          expected: [200],
        });
        const { data: createdDm } = await client.json<{ room: DirectRoom }>(
          "/api/directs",
          "POST",
          { userIds: groupMembers },
          { session: userE.session, expected: [200, 201] },
        );
        await client.request(`/api/rooms/${encodeURIComponent(createdDm.room.id)}`, {
          method: "DELETE",
          session: userE.session,
          expected: [204],
        });
      } finally {
        wsD.close();
      }
    });

    await runner.check("Phase 2", "9. Moderation & Safety", "Report message & person -> admin list -> handle (delete & dismiss)", async () => {
      const { message: badMsg } = await sockB.post(paragraph(`reportable-spam-${tag}`));

      await client.json(
        `/api/rooms/${encodeURIComponent(openRoom.id)}/messages/${encodeURIComponent(badMsg.id)}/report`,
        "POST",
        { reason: "spam", note: `stress message report ${tag}` },
        { session: userA.session, expected: [204] },
      );
      await client.json(
        `/api/users/${encodeURIComponent(userB.session.user.id)}/report`,
        "POST",
        { reason: "other", note: `stress person report ${tag}` },
        { session: userA.session, expected: [204] },
      );

      const { data: reports } = await client.getJson<Reports>("/api/reports", { session: admin });
      const msgReport = reports.open.find(
        (r) => r.subject.kind === "message" && r.subject.message.id === badMsg.id,
      );
      const personReport = reports.open.find(
        (r) => r.subject.kind === "person" && r.subject.person.id === userB.session.user.id && r.note.includes(tag),
      );
      assert(msgReport !== undefined, "open message report not found");
      assert(personReport !== undefined, "open person report not found");

      // Handle message report by deleting message -> room sees message.deleted
      const deletedWaiter = sockA.waitFor(
        (f) => f.type === "message.deleted" && f.messageId === badMsg.id,
      );
      const { data: handledMsg } = await client.json<HandledReports>(
        `/api/reports/${encodeURIComponent(msgReport.id)}`,
        "POST",
        { outcome: "deleted" },
        { session: admin, expected: [200] },
      );
      assert(handledMsg.reports.some((r) => r.id === msgReport.id && r.handled?.outcome === "deleted"), "delete report outcome mismatch");
      await deletedWaiter;

      // Dismiss person report
      const { data: handledPerson } = await client.json<HandledReports>(
        `/api/reports/${encodeURIComponent(personReport.id)}`,
        "POST",
        { outcome: "dismissed" },
        { session: admin, expected: [200] },
      );
      assert(
        handledPerson.reports.some((r) => r.id === personReport.id && r.handled?.outcome === "dismissed"),
        "dismiss report outcome mismatch",
      );
    });

    await runner.check("Phase 2", "9. Moderation & Safety", "Same-IP ban self-lockout guard returns 422", async () => {
      const target = disposableUsers[0]!;
      const res = await client.request(`/api/users/${encodeURIComponent(target.session.user.id)}/ban`, {
        method: "POST",
        session: admin,
        expected: [422],
      });
      const body = (await res.json()) as { error?: string };
      return body.error ?? "422 guard confirmed";
    });

    await runner.check(
      "Phase 2",
      "9. Moderation & Safety",
      "Admin user removal closes live WS (CloseCode.Revoked) + invalidates cookie; self-delete returns 204",
      async () => {
        const toRemove = disposableUsers[0]!;
        const toSelfDelete = disposableUsers[1]!;

        const { socket: remWs } = await client.openWorkspaceSocket(toRemove.session);
        const { socket: remRoom } = await client.openRoomSocket(toRemove.session, openRoom.id, { visible: true });
        try {
          const wsClosePromise = remWs.waitForClose(15_000);
          const roomClosePromise = remRoom.waitForClose(15_000);

          await client.request(`/api/account/users/${encodeURIComponent(toRemove.session.user.id)}`, {
            method: "DELETE",
            session: admin,
            expected: [200],
          });

          const [wsClose, roomClose] = await Promise.all([wsClosePromise, roomClosePromise]);
          assert(wsClose.code === CloseCode.Revoked, `workspace WS closed with ${wsClose.code}, expected ${CloseCode.Revoked}`);
          assert(roomClose.code === CloseCode.Revoked, `room WS closed with ${roomClose.code}, expected ${CloseCode.Revoked}`);

          const meRes = await client.request("/api/me", {
            method: "GET",
            session: toRemove.session,
            expected: [401],
          });
          await meRes.text();
        } finally {
          remWs.close();
          remRoom.close();
        }

        // Self-delete second disposable user (uses 1 password-verification check)
        await client.json(
          "/api/users/me",
          "DELETE",
          { currentPassword: toSelfDelete.spec.password },
          { session: toSelfDelete.session, expected: [204] },
        );
        const selfMe = await client.request("/api/me", {
          method: "GET",
          session: toSelfDelete.session,
          expected: [401],
        });
        await selfMe.text();
      },
    );

    // =========================================================================
    // Group 10 — Search (Turso FTS5) & History Pagination
    // =========================================================================
    const searchSentinel = `ftszenith${tag.replace(/[^a-z0-9]/gi, "").toLowerCase()}`;
    const closedSentinel = `ftssecret${tag.replace(/[^a-z0-9]/gi, "").toLowerCase()}`;

    await runner.check(
      "Phase 2",
      "10. Search (FTS5) & History",
      "FTS5 index catch-up, room/author/file/thread filters, closed-room isolation, recent searches",
      async () => {
        const postedAt = performance.now();
        await sockA.post(paragraph(`Turso FTS5 indexing ${searchSentinel} alpha beacon`));

        const { socket: closedSock } = await client.openRoomSocket(admin, closedRoom.id, { visible: true });
        try {
          await closedSock.post(paragraph(`Private room confidential ${closedSentinel} payload`));
        } finally {
          closedSock.close();
        }

        // Wait for index catch-up on both sentinels
        const foundOpen = await pollUntil(async () => {
          const { data } = await client.getJson<SearchResults>(
            `/api/searches?${searchQuery({ q: searchSentinel })}`,
            { session: userB.session },
          );
          return data.matches.some((m) => m.message.roomId === openRoom.id) ? data : null;
        }, 20_000);
        const catchUpMs = performance.now() - postedAt;
        assert(foundOpen.matches.length >= 1, "open sentinel not found");

        await pollUntil(async () => {
          const { data } = await client.getJson<SearchResults>(
            `/api/searches?${searchQuery({ q: closedSentinel })}`,
            { session: admin },
          );
          return data.matches.some((m) => m.message.roomId === closedRoom.id) ? data : null;
        }, 20_000);

        // Closed-room isolation: userC is NOT in closedRoom and must see 0 hits
        const { data: leaked } = await client.getJson<SearchResults>(
          `/api/searches?${searchQuery({ q: closedSentinel })}`,
          { session: userC.session },
        );
        assert(leaked.matches.length === 0, `PRIVACY LEAK: non-member found ${leaked.matches.length} closed-room matches`);

        // Filtered queries: in:, from:, hasFile, inThread, zero-match
        const { data: byRoomAndAuthor } = await client.getJson<SearchResults>(
          `/api/searches?${searchQuery({ q: searchSentinel, in: openRoom.id, from: userA.session.user.id })}`,
          { session: userB.session },
        );
        assert(byRoomAndAuthor.matches.length >= 1, "in:/from: filtered search missed match");

        const { data: wrongAuthor } = await client.getJson<SearchResults>(
          `/api/searches?${searchQuery({ q: searchSentinel, from: userC.session.user.id })}`,
          { session: userB.session },
        );
        assert(wrongAuthor.matches.length === 0, "wrong author filter returned unexpected match");

        const { data: fileMatches } = await client.getJson<SearchResults>(
          `/api/searches?${searchQuery({ q: "", in: openRoom.id, hasFile: true })}`,
          { session: userB.session },
        );
        assert(fileMatches.matches.length >= 1, "has:file filter returned no matches");

        const { data: threadMatches } = await client.getJson<SearchResults>(
          `/api/searches?${searchQuery({ q: "", in: openRoom.id, inThread: true })}`,
          { session: userB.session },
        );
        assert(threadMatches.matches.length >= 1, "is:thread filter returned no matches");

        const { data: zeroMatch } = await client.getJson<SearchResults>(
          `/api/searches?${searchQuery({ q: `nomatchzzz${tag}999` })}`,
          { session: userB.session },
        );
        assert(zeroMatch.matches.length === 0, "zero-match query unexpectedly matched");

        // Record + verify + clear recent searches
        const { data: recorded } = await client.json<SearchResults>(
          "/api/searches",
          "POST",
          { q: searchSentinel },
          { session: userB.session, expected: [200] },
        );
        assert(recorded.recent.some((s) => s.q === searchSentinel), "recent search not recorded");
        await client.request("/api/searches", { method: "DELETE", session: userB.session, expected: [204] });
        const { data: cleared } = await client.getJson<SearchResults>("/api/searches?q=", {
          session: userB.session,
        });
        assert(cleared.recent.length === 0, "recent searches not cleared");
        return `catchUp=${catchUpMs.toFixed(0)}ms, closed-room isolation verified`;
      },
    );

    await runner.check("Phase 2", "10. Search (FTS5) & History", "Deep history pagination (history.before, history.after, history.around)", async () => {
      const histRoom = await client.createRoom(admin, { name: `st-hist-${tag}`, kind: "open" });
      const { socket: hSock } = await client.openRoomSocket(userA.session, histRoom.id, { visible: true });
      try {
        const postedIds: string[] = [];
        for (let i = 0; i < 25; i++) {
          const { message } = await hSock.post(paragraph(`hist-item-${i}-${tag}`));
          postedIds.push(message.id);
        }

        const midId = postedIds[12]!;
        const beforeWaiter = hSock.waitFor(
          (f): f is Extract<ServerFrame, { type: "history" }> => f.type === "history" && f.before === midId,
        );
        hSock.send({ type: "history.before", before: midId, limit: 10 });
        const before = await beforeWaiter;
        assert(before.messages.length === 10 && before.hasMore === true, "history.before mismatch");

        const afterWaiter = hSock.waitFor(
          (f): f is Extract<ServerFrame, { type: "history.after" }> => f.type === "history.after" && f.after === midId,
        );
        hSock.send({ type: "history.after", after: midId, limit: 10 });
        const after = await afterWaiter;
        assert(after.messages.length === 10 && after.hasNewer === true, "history.after mismatch");

        const aroundWaiter = hSock.waitFor(
          (f): f is Extract<ServerFrame, { type: "history.around" }> => f.type === "history.around",
        );
        hSock.send({ type: "history.around", messageId: midId });
        const around = await aroundWaiter;
        assert(around.messages.some((m) => m.id === midId), "history.around missing target message");
      } finally {
        hSock.close();
        await client.request(`/api/rooms/${encodeURIComponent(histRoom.id)}`, {
          method: "DELETE",
          session: admin,
          expected: [204],
        });
      }
    });

    // =========================================================================
    // Group 11 — Unfurl SSRF & Hang Socket Smoke
    // =========================================================================
    await runner.check("Phase 2", "11. Unfurl & Hangs", "Unfurl refuses loopback/metadata SSRF targets cleanly (204)", async () => {
      for (const dangerous of [
        "http://127.0.0.1:8080/",
        "http://169.254.169.254/latest/meta-data/",
      ]) {
        const res = await client.request("/api/unfurl", {
          method: "POST",
          session: userA.session,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: dangerous }),
          expected: [204],
        });
        await res.text();
      }
    });

    await runner.check("Phase 2", "11. Unfurl & Hangs", "GET /api/huddles + /huddle WS gateway routing & membership enforcement", async () => {
      const { data } = await client.getJson<{ huddles: unknown[] }>("/api/huddles", { session: userA.session });
      assert(Array.isArray(data.huddles), "huddles response must be an array");

      // Non-member on closed room huddle socket -> CloseCode.NotFound
      const nonMember = await client.probeWebSocket(
        `/api/rooms/${encodeURIComponent(closedRoom.id)}/huddle?protocol=5`,
        { session: userC.session },
      );
      if (nonMember.kind === "opened") nonMember.ws.close(1000);
      assert(
        nonMember.kind === "closed" && nonMember.code === CloseCode.NotFound,
        `expected non-member huddle CloseCode.NotFound (${CloseCode.NotFound}), got ${nonMember.kind === "closed" ? `closed(${nonMember.code}: ${nonMember.reason})` : nonMember.kind === "http-rejected" ? `http(${nonMember.status})` : "opened (socket did not close within 1500ms)"}`,
      );

      // Member on open room huddle socket -> either opens (if configured) or closes cleanly with HangCloseCode.Off
      const member = await client.probeWebSocket(
        `/api/rooms/${encodeURIComponent(openRoom.id)}/huddle?protocol=5`,
        { session: userA.session },
      );
      if (member.kind === "opened") {
        member.ws.close(1000);
        return "huddle socket opened cleanly";
      }
      assert(
        member.kind === "closed" && member.code === HangCloseCode.Off,
        `unexpected huddle probe outcome: ${member.kind === "closed" ? `closed(${member.code}: ${member.reason})` : `http(${member.status})`}`,
      );
      return `huddle gateway routed cleanly (HangCloseCode.Off=${HangCloseCode.Off}, hangs unconfigured)`;
    });

    // =========================================================================
    // Group 12 — Vercel Gateway & Edge Hardening
    // =========================================================================
    await runner.check("Phase 2", "12. Gateway Hardening", "Cross-site Origin/Sec-Fetch-Site rejected with 422", async () => {
      const res = await client.request("/api/rooms", {
        method: "POST",
        session: admin,
        omitSameOrigin: true,
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.invalid",
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({ name: "csrf-should-fail", kind: "open" }),
        expected: [422],
      });
      await res.text();
    });

    await runner.check("Phase 2", "12. Gateway Hardening", "Oversized WS frames (>1 KiB workspace, >1 MiB room) close with 1009", async () => {
      const { socket: bigWs } = await client.openWorkspaceSocket(userA.session);
      try {
        const closePromise = bigWs.waitForClose(10_000);
        bigWs.sendRaw("x".repeat(2048));
        const closed = await closePromise;
        assert(closed.code === 1009, `workspace oversized frame closed with ${closed.code}, expected 1009`);
      } finally {
        bigWs.close();
      }

      const { socket: bigRoom } = await client.openRoomSocket(userA.session, openRoom.id, { visible: false });
      try {
        const closePromise = bigRoom.waitForClose(10_000);
        bigRoom.sendRaw("y".repeat(1_100_000));
        const closed = await closePromise;
        assert(closed.code === 1009, `room oversized frame closed with ${closed.code}, expected 1009`);
      } finally {
        bigRoom.close();
      }
    });

    return { openRoom, closedRoom, searchSentinel };
  } finally {
    sockA?.close();
    sockB?.close();
    wsWorkspaceA?.close();
    wsWorkspaceB?.close();
  }
}
