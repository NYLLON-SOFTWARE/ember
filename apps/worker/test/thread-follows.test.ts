import {
  HISTORY_PAGE_SIZE,
  MAX_THREAD_CARD_REPLIES,
  THREAD_PREVIEW_REPLIES,
  THREADS_PAGE_SIZE,
  type FollowedThreads,
  type Message,
  type RoomId,
  type RoomThreadFollows,
  type Sidebar,
  type ThreadRepliesPage,
  type ThreadReplyCreated,
  type User,
  type WorkspaceServerFrame,
} from "@ember/protocol";
import { MENTION_CONTENT_TYPE, mentionSgid } from "@ember/richtext";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOG_PARENT_THREAD_CHANGED, logThreadChanged, logThreadsChanged } from "../src/room-log";
import { NEWEST_REPLIES, REPLIES_BEFORE, THREAD_PARTICIPANT, THREAD_PARTICIPANT_BEFORE, THREAD_TARGET } from "../src/store";
import {
  EMPTY_THREAD,
  FOLLOW_REPLY,
  FOLLOW_THREAD,
  FOLLOWED_THREADS_READ,
  FOLLOWED_THREADS_READ_AFTER,
  FOLLOWED_THREADS_UNREAD,
  FOLLOWED_THREADS_UNREAD_AFTER,
  FORGET_THREAD,
  MARK_ALL_THREADS_READ,
  MARK_THREAD_READ,
  MARK_THREAD_READ_UP_TO,
  READ_THREAD,
  ROOM_THREAD_FOLLOWS,
  THREAD_CHANGED_FOLLOWERS,
  THREAD_REPLY_NOTIFICATIONS,
  THREAD_REPLY_PUSHES,
  THREAD_STATE,
  TRIM_THREAD,
  UNFOLLOW_THREAD,
  UNREAD_THREAD_FOLLOWERS,
  UNREAD_THREADS,
} from "../src/workspace-store";
import {
  api,
  apiWith,
  builtPages,
  connect,
  createRoom,
  direct,
  freshDeploy,
  freshRoom,
  holdNextCall,
  openWorkspaceSocket,
  post,
  pushBrowser,
  roomSql,
  settle,
  signIn,
  workspaceSql,
  type Session,
  type Socket,
  type WorkspaceSocket,
} from "./support";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const mention = (person: Pick<User, "id">) => `<action-text-attachment sgid="${mentionSgid(person.id)}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>`;
const special = (name: "channel" | "here" | "everyone") => `<action-text-attachment sgid="special:${name}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>`;

async function reply(client: Socket, parent: Pick<Message, "id">, body: string, alsoSend = false): Promise<Message> {
  const clientMessageId = crypto.randomUUID();
  client.send({ type: "message.create", clientMessageId, body, parentId: parent.id, alsoSend });
  for (;;) {
    const { message } = await client.next("message.created");
    if (message.clientMessageId === clientMessageId) return message;
  }
}

async function openThread(client: Socket, parentId: string) {
  client.send({ type: "thread.open", parentId });
  return client.next("thread.opened");
}

async function delivered(room: RoomId): Promise<void> {
  await vi.waitFor(async () => expect(await roomSql(room, "SELECT seq FROM room_events WHERE room_id = ?", room)).toEqual([]), { timeout: 5_000 });
}

async function followsIn(room: RoomId, threadId?: string) {
  const rows = (
    threadId === undefined
      ? await workspaceSql(
          `SELECT users.name, thread_follows.following, thread_follows.unread_count, thread_follows.mention_count,
             thread_follows.unread_at, thread_follows.unread_message_id, thread_follows.replied_at
           FROM thread_follows JOIN users ON users.id = thread_follows.user_id
           WHERE thread_follows.room_id = ? ORDER BY users.name`,
          room,
        )
      : await workspaceSql(
          `SELECT users.name, thread_follows.following, thread_follows.unread_count, thread_follows.mention_count,
             thread_follows.unread_at, thread_follows.unread_message_id, thread_follows.replied_at
           FROM thread_follows JOIN users ON users.id = thread_follows.user_id
           WHERE thread_follows.room_id = ? AND thread_follows.thread_id = ? ORDER BY users.name`,
          room,
          threadId,
        )
  ) as Array<{
    name: string;
    following: number;
    unread_count: number;
    mention_count: number;
    unread_at: string | null;
    unread_message_id: string | null;
    replied_at: string | null;
  }>;
  return Object.fromEntries(rows.map(({ name, ...rest }) => [name, rest]));
}

async function sidebarOf(session: Session): Promise<Sidebar> {
  const response = await api("/api/sidebar", { headers: { Cookie: session.cookie } });
  expect(response.status).toBe(200);
  return (await response.json()) as Sidebar;
}

async function threadsOf(session: Session, cursor?: string): Promise<FollowedThreads> {
  const query = cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`;
  const response = await api(`/api/threads${query}`, { headers: { Cookie: session.cookie } });
  expect(response.status).toBe(200);
  return (await response.json()) as FollowedThreads;
}

async function involve(session: Session, roomId: RoomId, involvement: string) {
  const response = await api(`/api/rooms/${roomId}/involvement`, {
    method: "PUT",
    headers: { Cookie: session.cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ involvement }),
  });
  expect(response.status).toBe(200);
}

async function setFollow(session: Session, roomId: RoomId, threadId: string, following: boolean) {
  return api(`/api/rooms/${roomId}/threads/${threadId}/follow`, {
    method: "PUT",
    headers: { Cookie: session.cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ following }),
  });
}

async function until<Type extends WorkspaceServerFrame["type"]>(socket: WorkspaceSocket, type: Type): Promise<Extract<WorkspaceServerFrame, { type: Type }>> {
  for (;;) {
    const frame = await socket.next();
    if (frame.type === type) return frame as Extract<WorkspaceServerFrame, { type: Type }>;
  }
}

async function subscribe(session: Session, label: string) {
  const browser = await pushBrowser();
  const endpoint = `https://fcm.googleapis.com/fcm/send/${label}`;
  const response = await api("/api/push-subscriptions", {
    method: "POST",
    headers: { Cookie: session.cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint, p256dhKey: browser.p256dh, authKey: browser.auth }),
  });
  expect(response.status, await response.clone().text()).toBe(204);
  return { browser, endpoint };
}

function pushServices() {
  const sent: Array<{ endpoint: string; body: Uint8Array }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    sent.push({ endpoint: url, body: new Uint8Array(await new Response(init?.body).arrayBuffer()) });
    return new Response(null, { status: 201 });
  });
  return sent;
}

const roomMarked = async (room: RoomId, user: Pick<User, "id">) =>
  ((await workspaceSql("SELECT unread_at FROM memberships WHERE room_id = ? AND user_id = ?", room, user.id)) as [{ unread_at: string | null }])[0].unread_at !== null;

beforeEach(freshDeploy);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Auto-follow triggers & stateful survival", () => {
  it("auto-follows parent author, repliers, direct @mentions, and 1:1 DM partner, but not channel bystanders, group DM bystanders, special mentions, or reactions", async () => {
    const room = await freshRoom("launch");
    const [ada, grace, lin, max] = [
      await connect(room, "Ada", { visible: false }),
      await connect(room, "Grace", { visible: false }),
      await connect(room, "Lin", { visible: false }),
      await connect(room, "Max", { visible: false }),
    ];

    const parent = await post(ada, "<p>Launch day?</p>");
    // Emoji reaction does NOT auto-follow Max.
    max.send({ type: "boost.create", messageId: parent.id, content: "🔥" });
    await max.next("boost.created");

    const r1 = await reply(grace, parent, `<p>Friday ${special("channel")} ${special("here")} ${special("everyone")}</p>`);
    await delivered(room);
    expect(await followsIn(room, parent.id)).toEqual({
      Ada: expect.objectContaining({ following: 1, unread_count: 1, mention_count: 0, unread_message_id: r1.id }),
      Grace: expect.objectContaining({ following: 1, unread_count: 0, mention_count: 0, unread_message_id: null }),
    });
    expect((await sidebarOf(ada.session))).toMatchObject({ unreadThreads: 1, badgeUnreadThreads: 1 });
    expect((await sidebarOf(ada.session)).threadMentions).toBeUndefined();
    expect((await sidebarOf(max.session)).unreadThreads).toBeUndefined();

    // Direct @mention auto-follows Lin and increments mention_count.
    const r2 = await reply(grace, parent, `<p>Friday, ${mention(lin.me)}?</p>`);
    await delivered(room);
    expect(await followsIn(room, parent.id)).toEqual({
      Ada: expect.objectContaining({ following: 1, unread_count: 2, mention_count: 0, unread_message_id: r1.id }),
      Grace: expect.objectContaining({ following: 1, unread_count: 0, mention_count: 0 }),
      Lin: expect.objectContaining({ following: 1, unread_count: 1, mention_count: 1, unread_message_id: r2.id }),
    });
    expect(await sidebarOf(lin.session)).toMatchObject({ unreadThreads: 1, threadMentions: 1, badgeUnreadThreads: 1 });

    // 1:1 DM partner auto-follows even without replying or being mentioned.
    const dm = await direct(ada.session, max.session);
    const adaDm = await connect(dm.id, ada.session, { visible: false });
    const dmParent = await post(adaDm, "<p>Quick question</p>");
    const dmReply = await reply(adaDm, dmParent, "<p>Actually two questions</p>");
    await delivered(dm.id);
    expect(await followsIn(dm.id, dmParent.id)).toEqual({
      Ada: expect.objectContaining({ following: 1, unread_count: 0 }),
      Max: expect.objectContaining({ following: 1, unread_count: 1, mention_count: 0, unread_message_id: dmReply.id }),
    });

    // Group DM (3+ members) does NOT auto-follow bystander Max.
    const groupDm = await direct(ada.session, grace.session, max.session);
    const adaGroup = await connect(groupDm.id, ada.session, { visible: false });
    const graceGroup = await connect(groupDm.id, grace.session, { visible: false });
    const groupParent = await post(adaGroup, "<p>Group thread</p>");
    await reply(graceGroup, groupParent, "<p>Reply</p>");
    await delivered(groupDm.id);
    expect(Object.keys(await followsIn(groupDm.id, groupParent.id))).toEqual(["Ada", "Grace"]);
  });

  it("keeps a follow alive even after a user deletes their only reply or an edit removes their @mention", async () => {
    const pushed = pushServices();
    const room = await freshRoom("stateful");
    const [ada, grace, lin] = [
      await connect(room, "Ada", { visible: false }),
      await connect(room, "Grace", { visible: false }),
      await connect(room, "Lin", { visible: false }),
    ];
    await subscribe(grace.session, "grace");
    await subscribe(lin.session, "lin");

    const parent = await post(ada, "<p>Design review</p>");
    const graceReply = await reply(grace, parent, `<p>Looping in ${mention(lin.me)}</p>`);
    await delivered(room);
    // Keep a second reply so deleting Grace's reply doesn't empty the thread.
    await reply(ada, parent, "<p>Sounds good</p>");
    await delivered(room);
    // A room sends a reply's pushes in the background as it empties its log, so they can come after
    // `delivered`: Lin's for Grace's reply, and Grace's and Lin's for Ada's.
    await vi.waitFor(() => expect(pushed.map(({ endpoint }) => endpoint.split("/").pop()).sort()).toEqual(["grace", "lin", "lin"]), { timeout: 5_000 });
    pushed.length = 0;

    // Edit out Lin's mention, then delete Grace's only reply.
    grace.send({ type: "message.update", messageId: graceReply.id, body: "<p>Looping in team</p>" });
    await grace.next("message.updated");
    grace.send({ type: "message.delete", messageId: graceReply.id });
    await grace.next("message.deleted");
    await delivered(room);

    // Next reply from Ada MUST still mark unread and push both Grace and Lin!
    await reply(ada, parent, "<p>Updated mockups</p>");
    await delivered(room);
    expect(await followsIn(room, parent.id)).toMatchObject({
      Grace: { following: 1, unread_count: 2 },
      Lin: { following: 1, unread_count: 3 },
    });
    await vi.waitFor(() => expect(pushed.map(({ endpoint }) => endpoint.split("/").pop()).sort()).toEqual(["grace", "lin"]), { timeout: 5_000 });
  });
});

describe("3-way visibility (alsoSend) and thread viewer snapshots", () => {
  it("preserves prior unread thread-only replies when an alsoSend reply is viewed in the room, and does not mark a read thread unread", async () => {
    const room = await freshRoom("also-send");
    const ada = await connect(room, "Ada", { visible: true });
    const grace = await connect(room, "Grace", { visible: false });
    const lin = await connect(room, "Lin", { visible: true });

    const parent = await post(ada, "<p>Release notes</p>");
    // Thread-only reply while Ada & Lin view the room (not the thread).
    const r1 = await reply(grace, parent, `<p>Draft ready ${mention(ada.me)} ${mention(lin.me)}</p>`, false);
    await delivered(room);
    // Lin reads the thread, Ada does NOT.
    await openThread(lin, parent.id);
    await delivered(room);
    lin.send({ type: "thread.close", parentId: parent.id });
    await settle(lin);

    expect(await followsIn(room, parent.id)).toMatchObject({
      Ada: { unread_count: 1, mention_count: 1, unread_message_id: r1.id },
      Lin: { unread_count: 0, mention_count: 0, unread_message_id: null },
    });

    // Now Grace sends an alsoSend reply while both Ada and Lin are viewing the room (not the thread).
    const r2 = await reply(grace, parent, "<p>Published to everyone!</p>", true);
    await delivered(room);

    // Ada keeps her earlier unread thread-only reply (NOT wiped!); Lin stays read (NOT falsely marked unread!).
    expect(await followsIn(room, parent.id)).toMatchObject({
      Ada: { unread_count: 1, mention_count: 1, unread_message_id: r1.id, replied_at: r2.createdAt },
      Lin: { unread_count: 0, mention_count: 0, unread_message_id: null, replied_at: r2.createdAt },
    });
    expect(await roomMarked(room, ada.me)).toBe(false);
    expect(await roomMarked(room, lin.me)).toBe(false);
  });

  it("snapshots thread viewers on thread-only replies and delivers unreadAt/unreadMessageId on thread.opened before clearing", async () => {
    const room = await freshRoom("viewer-snap");
    const ada = await connect(room, "Ada", { visible: true });
    const grace = await connect(room, "Grace", { visible: false });
    const parent = await post(ada, "<p>Check this</p>");

    // Ada is NOT in thread -> reply marks unread.
    const r1 = await reply(grace, parent, "<p>First</p>");
    await reply(grace, parent, "<p>Second</p>");
    await delivered(room);

    // Opening thread in a visible tab returns pre-read unreadAt & unreadMessageId (first unread reply),
    // then marks it read.
    const opened = await openThread(ada, parent.id);
    expect(opened).toMatchObject({
      type: "thread.opened",
      parentId: parent.id,
      following: true,
      unreadAt: r1.createdAt,
      unreadMessageId: r1.id,
    });
    await delivered(room);
    expect(await followsIn(room, parent.id)).toMatchObject({
      Ada: { unread_count: 0, unread_at: null, unread_message_id: null },
    });

    // Next reply while Ada has thread open: stays read.
    await reply(grace, parent, "<p>Third</p>");
    await delivered(room);
    expect(await followsIn(room, parent.id)).toMatchObject({
      Ada: { unread_count: 0 },
    });

    // Hidden tab with thread open does NOT clear until tab becomes visible.
    ada.send({ type: "presence.visible", visible: false });
    await settle(ada);
    const r4 = await reply(grace, parent, "<p>Fourth</p>");
    await delivered(room);
    expect(await followsIn(room, parent.id)).toMatchObject({
      Ada: { unread_count: 1, unread_message_id: r4.id },
    });
    ada.send({ type: "presence.visible", visible: true });
    await settle(ada);
    await vi.waitFor(async () => expect((await followsIn(room, parent.id)).Ada?.unread_count).toBe(0), { timeout: 5_000 });
  });

  it("infers following: true on thread.opened from older pages of a multi-page pre-existing thread when no follow row exists yet", async () => {
    const room = await freshRoom("multi-page-follow");
    const [ada, grace, lin, max, sam] = [
      await connect(room, "Ada", { visible: false }),
      await connect(room, "Grace", { visible: false }),
      await connect(room, "Lin", { visible: false }),
      await connect(room, "Max", { visible: false }),
      await connect(room, "Sam", { visible: false }),
    ];

    const parent = await post(ada, "<p>Long pre-existing thread</p>");
    // Older-page reply authored by Grace and mentioning Lin (object mention).
    await reply(grace, parent, `<p>Early reply ${mention(lin.me)}</p>`);
    // Older-page reply with a legacy bare-string mention of Max.
    const legacy = await reply(ada, parent, "<p>Legacy mention reply</p>");
    await roomSql(room, "UPDATE messages SET mentions = ? WHERE room_id = ? AND id = ?", JSON.stringify([max.me.id]), room, legacy.id);

    // Push both older replies off the first page of thread.opened (> HISTORY_PAGE_SIZE).
    for (let i = 0; i < HISTORY_PAGE_SIZE; i++) {
      await reply(ada, parent, `<p>Newer reply ${i}</p>`);
    }
    await delivered(room);

    // Remove all thread_follows rows to simulate a thread created before migration 0097 (state.following === null).
    await workspaceSql("DELETE FROM thread_follows WHERE room_id = ?", room);

    expect(await openThread(grace, parent.id)).toMatchObject({ hasMore: true, following: true });
    expect(await openThread(lin, parent.id)).toMatchObject({ hasMore: true, following: true });
    expect(await openThread(max, parent.id)).toMatchObject({ hasMore: true, following: true });
    expect(await openThread(sam, parent.id)).toMatchObject({ hasMore: true, following: false });

    // An explicit unfollow row still takes precedence over historical participation.
    expect((await setFollow(grace.session, room, parent.id, false)).status).toBe(200);
    expect(await openThread(grace, parent.id)).toMatchObject({ hasMore: true, following: false });
  });

  it("answers whether you follow a thread no follow of yours names as thread.opened infers it, for a room's More actions to say", async () => {
    const room = await freshRoom("follow-lookup");
    const [ada, grace, lin, max, sam] = [
      await connect(room, "Ada", { visible: false }),
      await connect(room, "Grace", { visible: false }),
      await connect(room, "Lin", { visible: false }),
      await connect(room, "Max", { visible: false }),
      await connect(room, "Sam", { visible: false }),
    ];
    const parent = await post(ada, "<p>A thread from before follows were kept</p>");
    const early = await reply(grace, parent, `<p>Early reply ${mention(lin.me)}</p>`);
    const legacy = await reply(ada, parent, "<p>Legacy mention reply</p>");
    await roomSql(room, "UPDATE messages SET mentions = ? WHERE room_id = ? AND id = ?", JSON.stringify([max.me.id]), room, legacy.id);
    await delivered(room);
    await workspaceSql("DELETE FROM thread_follows WHERE room_id = ?", room);

    const followOf = async (session: Session, roomId: RoomId, threadId: string) => {
      const response = await api(`/api/rooms/${roomId}/threads/${threadId}/follow`, { headers: { Cookie: session.cookie } });
      return response.status === 200 ? ((await response.json()) as { following: boolean }).following : response.status;
    };
    // Its author, its replier, someone a reply mentions, by object or by a legacy bare id, but no bystander.
    for (const [person, following] of [[ada, true], [grace, true], [lin, true], [max, true], [sam, false]] as const) {
      expect(await followOf(person.session, room, parent.id), person.me.name).toBe(following);
    }

    // A follow of yours says.
    expect((await setFollow(grace.session, room, parent.id, false)).status).toBe(200);
    expect((await setFollow(sam.session, room, parent.id, true)).status).toBe(200);
    expect(await followOf(grace.session, room, parent.id)).toBe(false);
    expect(await followOf(sam.session, room, parent.id)).toBe(true);

    // No such message, a reply, and a room you aren't in answer 404.
    expect(await followOf(sam.session, room, "missing-id")).toBe(404);
    expect(await followOf(sam.session, room, early.id)).toBe(404);
    const secret = await createRoom("Secret", { as: ada.session, closedTo: [ada.me.id] });
    expect(await followOf(grace.session, secret.id, parent.id)).toBe(404);
  });
});

describe("Manual follow / unfollow, pushes, and @mention re-follow", () => {
  it("supports pre-reply manual follow, unfollow silencing pushes & unreads, and re-follow on reply or direct @mention", async () => {
    const pushed = pushServices();
    const room = await freshRoom("manual-follow");
    const [ada, grace, lin] = [
      await connect(room, "Ada", { visible: false }),
      await connect(room, "Grace", { visible: false }),
      await connect(room, "Lin", { visible: false }),
    ];
    await subscribe(ada.session, "ada");
    await subscribe(lin.session, "lin");

    const parent = await post(ada, "<p>RFC</p>");
    await delivered(room);
    const linsWs = await openWorkspaceSocket(lin.session);

    // Pre-reply manual follow by bystander Lin (replied_at is NULL until first reply).
    const preFollow = await setFollow(lin.session, room, parent.id, true);
    expect(preFollow.status).toBe(200);
    expect(await preFollow.json()).toEqual({ following: true });
    expect(await until(linsWs, "thread.follow")).toEqual({ type: "thread.follow", roomId: room, threadId: parent.id, following: true });
    expect(await until(linsWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 0, mentions: 0, badgeUnread: 0 });
    expect((await threadsOf(lin.session)).threads).toEqual([]);

    // Room thread-follows endpoint reports Lin's follow.
    const roomFollowsRes = await api(`/api/rooms/${room}/thread-follows`, { headers: { Cookie: lin.session.cookie } });
    expect(roomFollowsRes.status).toBe(200);
    expect((await roomFollowsRes.json()) as RoomThreadFollows).toEqual({ following: [parent.id], unfollowed: [] });

    // Validation errors on PUT .../follow.
    expect((await setFollow(lin.session, room, "missing-id", true)).status).toBe(404);
    expect(
      (
        await api(`/api/rooms/${room}/threads/${parent.id}/follow`, {
          method: "PUT",
          headers: { Cookie: lin.session.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ following: "yes" }),
        })
      ).status,
    ).toBe(400);

    // First reply arrives: Lin's NULL replied_at is safely populated, Lin is marked unread & pushed!
    pushed.length = 0;
    const r1 = await reply(grace, parent, "<p>Looks great</p>");
    await delivered(room);
    expect(await followsIn(room, parent.id)).toMatchObject({
      Ada: { following: 1, unread_count: 1 },
      Lin: { following: 1, unread_count: 1, replied_at: r1.createdAt, unread_message_id: r1.id },
    });
    await vi.waitFor(() => expect(pushed.map(({ endpoint }) => endpoint.split("/").pop()).sort()).toEqual(["ada", "lin"]), { timeout: 5_000 });

    // Cannot manually follow a reply message (404).
    expect((await setFollow(lin.session, room, r1.id, true)).status).toBe(404);

    // Ada explicitly unfollows: clears her unread, broadcasts thread.follow & threads.changed, stops pushes!
    const adasWs = await openWorkspaceSocket(ada.session);
    const unfollow = await setFollow(ada.session, room, parent.id, false);
    expect(unfollow.status).toBe(200);
    expect(await unfollow.json()).toEqual({ following: false });
    expect(await until(adasWs, "thread.follow")).toEqual({ type: "thread.follow", roomId: room, threadId: parent.id, following: false });
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 0, mentions: 0, badgeUnread: 0 });
    expect(await openThread(ada, parent.id)).toMatchObject({ following: false });
    ada.send({ type: "thread.close", parentId: parent.id });
    await settle(ada);

    // Non-mention reply from Grace: Ada gets NO unread and NO push, Lin gets count-less nudge!
    pushed.length = 0;
    await reply(grace, parent, "<p>Minor tweak</p>");
    await delivered(room);
    expect(await followsIn(room, parent.id)).toMatchObject({
      Ada: { following: 0, unread_count: 0 },
      Lin: { following: 1, unread_count: 2 },
    });
    // Lin's 2nd reply (without mention) sent a count-less threads.changed nudge!
    expect(await until(linsWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 1, mentions: 0, badgeUnread: 1 });
    expect(await until(linsWs, "threads.changed")).toEqual({ type: "threads.changed" });
    await vi.waitFor(() => expect(pushed.map(({ endpoint }) => endpoint.split("/").pop())).toEqual(["lin"]), { timeout: 5_000 });

    // Direct @mention in an explicitly unfollowed thread re-follows Ada, broadcasts thread.follow + threads.changed, and pushes!
    const max = await signIn("Max");
    const maxsWs = await openWorkspaceSocket(max);
    pushed.length = 0;
    await reply(grace, parent, `<p>Need your sign-off ${mention(ada.me)} and ${mention(max.user)}</p>`);
    await delivered(room);
    expect(await followsIn(room, parent.id)).toMatchObject({
      Ada: { following: 1, unread_count: 1, mention_count: 1 },
      Max: { following: 1, unread_count: 1, mention_count: 1 },
    });
    expect(await until(adasWs, "thread.follow")).toEqual({ type: "thread.follow", roomId: room, threadId: parent.id, following: true });
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 1, mentions: 1, badgeUnread: 1 });
    expect(await until(maxsWs, "thread.follow")).toEqual({ type: "thread.follow", roomId: room, threadId: parent.id, following: true });
    expect(await until(maxsWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 1, mentions: 1, badgeUnread: 1 });
    await vi.waitFor(() => expect(pushed.map(({ endpoint }) => endpoint.split("/").pop()).sort()).toEqual(["ada", "lin"]), { timeout: 5_000 });

    // Unfollow again, then Ada replies -> replying re-follows immediately and broadcasts thread.follow!
    await setFollow(ada.session, room, parent.id, false);
    expect(await until(adasWs, "thread.follow")).toEqual({ type: "thread.follow", roomId: room, threadId: parent.id, following: false });
    await reply(ada, parent, "<p>Approved!</p>");
    await delivered(room);
    expect(await until(adasWs, "thread.follow")).toEqual({ type: "thread.follow", roomId: room, threadId: parent.id, following: true });
    expect((await followsIn(room, parent.id)).Ada).toMatchObject({ following: 1, unread_count: 0 });
    await reply(grace, parent, "<p>Merging now</p>");
    await delivered(room);
    expect((await followsIn(room, parent.id)).Ada).toMatchObject({ following: 1, unread_count: 1 });
  });
});

describe("Muted rooms, hidden rooms, badges, lifecycle & deletion", () => {
  it("bolds Threads for muted rooms without pushing or counting non-mention replies in badgeUnreadThreads / Web Push badge", async () => {
    const pushed = pushServices();
    const room = await freshRoom("muted-threads");
    const other = await freshRoom("other-room");
    const [ada, grace] = [await connect(room, "Ada", { visible: false }), await connect(room, "Grace", { visible: false })];
    const { browser } = await subscribe(ada.session, "ada");
    await involve(ada.session, room, "nothing");
    await involve(ada.session, other, "everything");

    const adasWs = await openWorkspaceSocket(ada.session);
    const parent = await post(ada, "<p>Muted thread</p>");
    await delivered(room);
    pushed.length = 0;

    // Non-mention reply in muted room: unreadThreads = 1, badgeUnreadThreads = 0, NO push!
    await reply(grace, parent, "<p>Update</p>");
    await delivered(room);
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 1, mentions: 0, badgeUnread: 0 });
    const sb1 = await sidebarOf(ada.session);
    expect(sb1.unreadThreads).toBe(1);
    expect(sb1.threadMentions).toBeUndefined();
    expect(sb1.badgeUnreadThreads).toBeUndefined();
    expect(pushed).toHaveLength(0);

    // Trigger a push from `other` room to verify Web Push `badge` excludes the non-mention muted thread (only `other` counts -> badge = 1).
    const graceOther = await connect(other, grace.session, { visible: false });
    await post(graceOther, "<p>Ping</p>");
    await delivered(other);
    await vi.waitFor(() => expect(pushed).toHaveLength(1), { timeout: 5_000 });
    expect(JSON.parse(await browser.open(pushed[0]!.body)).options.data.badge).toBe(1);

    // Direct @mention in muted room: still no push from muted room, but badgeUnreadThreads & Web Push badge DO include it!
    pushed.length = 0;
    await reply(grace, parent, `<p>FYI ${mention(ada.me)}</p>`);
    await delivered(room);
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 1, mentions: 1, badgeUnread: 1 });
    expect(pushed).toHaveLength(0);
    await post(graceOther, "<p>Ping 2</p>");
    await delivered(other);
    await vi.waitFor(() => expect(pushed).toHaveLength(1), { timeout: 5_000 });
    // Badge = 1 (other room) + 1 (muted thread with mention) = 2!
    expect(JSON.parse(await browser.open(pushed[0]!.body)).options.data.badge).toBe(2);

    // Hiding the room (`invisible`) removes it from unreadThreads, mentions, badgeUnreadThreads, and /threads.
    await involve(ada.session, room, "invisible");
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 0, mentions: 0, badgeUnread: 0 });
    expect((await threadsOf(ada.session)).threads).toEqual([]);

    // Unhiding restores all three counts!
    await involve(ada.session, room, "mentions");
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 1, mentions: 1, badgeUnread: 1 });
  });

  it("handles thread-gone, thread-emptied, rollback-safe room_events, deleteAccount, leaveRoom, block/unblock, and deleteRoom", async () => {
    const room = await freshRoom("lifecycle");
    const [ada, grace] = [await connect(room, "Ada", { visible: false }), await connect(room, "Grace", { visible: false })];
    const adasWs = await openWorkspaceSocket(ada.session);

    // 1. thread-emptied: undeleted parent loses its last reply -> clears unread, hides from /threads, keeps following = 1.
    const emptiedParent = await post(ada, "<p>Question</p>");
    const onlyReply = await reply(grace, emptiedParent, "<p>Answer</p>");
    await delivered(room);
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 1, mentions: 0, badgeUnread: 1 });

    grace.send({ type: "message.delete", messageId: onlyReply.id });
    await grace.next("message.deleted");
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 0, mentions: 0, badgeUnread: 0 });
    await delivered(room);
    expect((await threadsOf(ada.session)).threads).toEqual([]);
    expect((await followsIn(room, emptiedParent.id)).Ada).toMatchObject({ following: 1, replied_at: null, unread_count: 0 });

    // A later reply to the emptied parent marks it unread again cleanly!
    await reply(grace, emptiedParent, "<p>Better answer</p>");
    await delivered(room);
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 1, mentions: 0, badgeUnread: 1 });

    // 2. thread-gone: tombstoned parent loses its last reply -> deletes thread_follows rows.
    const goneParent = await post(ada, "<p>Tombstone me</p>");
    const goneReply = await reply(grace, goneParent, "<p>Holding tombstone</p>");
    await delivered(room);
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 2, mentions: 0, badgeUnread: 2 });

    ada.send({ type: "message.delete", messageId: goneParent.id });
    for (;;) {
      const { message } = await ada.next("message.updated");
      if (message.id === goneParent.id && message.deleted) break;
    }
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed" });
    // Tombstoned parent with reply is STILL listed on /threads with deleted: true, and cannot be newly followed (404).
    expect((await threadsOf(ada.session)).threads.some((t) => t.parent.id === goneParent.id && t.parent.deleted === true)).toBe(true);
    expect((await setFollow(ada.session, room, goneParent.id, true)).status).toBe(404);
    grace.send({ type: "message.delete", messageId: goneReply.id });
    await grace.next("message.deleted");
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 1, mentions: 0, badgeUnread: 1 });
    await delivered(room);
    expect(await followsIn(room, goneParent.id)).toEqual({});

    // 3. Real rollback safety & threadSeenBy close-before-delivery race: hold the courier call so
    // thread-read, thread-emptied, thread-gone, and a thread-only reply sit in room_events before delivery.
    const raceRoom = await freshRoom("rollback-and-race");
    const [adaRace, graceRace] = [await connect(raceRoom, "Ada", { visible: true }), await connect(raceRoom, "Grace", { visible: false })];
    const [pRead, pEmpty, pGone, pSnap] = [
      await post(adaRace, "<p>Read me</p>"),
      await post(adaRace, "<p>Empty me</p>"),
      await post(adaRace, "<p>Delete me</p>"),
      await post(adaRace, "<p>Snap me</p>"),
    ];
    const emptyReply = await reply(graceRace, pEmpty, "<p>Last reply</p>");
    await reply(graceRace, pRead, "<p>Unread reply</p>");
    await delivered(raceRoom);

    // Ada opens pSnap so she is viewing pSnap when Grace's reply arrives.
    await openThread(adaRace, pSnap.id);
    await delivered(raceRoom);

    const call = await holdNextCall(raceRoom);
    // First event holds the courier on applyRoomEvents.
    await post(graceRace, "<p>Blocker</p>");
    await call.called();

    // While held:
    // (a) Grace replies to pSnap while Ada views it, then Ada closes pSnap BEFORE sendEvents runs!
    await reply(graceRace, pSnap, "<p>Saw it before closing</p>");
    adaRace.send({ type: "thread.close", parentId: pSnap.id });
    await settle(adaRace);
    // (b) Ada opens pRead (logs real 'thread-read').
    await openThread(adaRace, pRead.id);
    // (c) Grace deletes emptyReply (logs real 'thread-emptied').
    graceRace.send({ type: "message.delete", messageId: emptyReply.id });
    await graceRace.next("message.deleted");
    // (d) Ada deletes pGone (logs real 'thread-gone').
    adaRace.send({ type: "message.delete", messageId: pGone.id });
    for (;;) {
      const deleted = await adaRace.next("message.deleted");
      if (deleted.messageId === pGone.id) break;
    }

    const pendingThreadEvents = (await roomSql(
      raceRoom,
      "SELECT kind, in_room, message_id, thread_id FROM room_events WHERE room_id = ? AND kind IN ('thread-read', 'thread-gone', 'thread-emptied') ORDER BY kind",
      raceRoom,
    )) as Array<{ kind: string; in_room: number; message_id: string | null; thread_id: string | null }>;
    expect(pendingThreadEvents).toEqual([
      { kind: "thread-emptied", in_room: 0, message_id: null, thread_id: pEmpty.id },
      { kind: "thread-gone", in_room: 0, message_id: null, thread_id: pGone.id },
      { kind: "thread-read", in_room: 0, message_id: null, thread_id: pRead.id },
    ]);

    call.release();
    await delivered(raceRoom);
    // Ada closed pSnap before sendEvents ran, yet threadSeenBy kept pSnap read!
    expect((await followsIn(raceRoom, pSnap.id)).Ada).toMatchObject({ following: 1, unread_count: 0, unread_at: null });
    // And Ada's thread-read cleared pRead!
    expect((await followsIn(raceRoom, pRead.id)).Ada).toMatchObject({ following: 1, unread_count: 0, unread_at: null });

    // 4. Block / unblock in 1:1 DM recounts threads.changed.
    const dm = await direct(ada.session, grace.session);
    const graceDm = await connect(dm.id, grace.session, { visible: false });
    const dmParent = await post(graceDm, "<p>DM thread</p>");
    await reply(graceDm, dmParent, "<p>DM reply</p>");
    await delivered(dm.id);
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 2, mentions: 0, badgeUnread: 2 });

    expect((await api(`/api/users/${grace.me.id}/block`, { method: "POST", headers: { Cookie: ada.session.cookie } })).status).toBe(200);
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 1, mentions: 0, badgeUnread: 1 });
    expect((await api(`/api/users/${grace.me.id}/block`, { method: "DELETE", headers: { Cookie: ada.session.cookie } })).status).toBe(200);
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 2, mentions: 0, badgeUnread: 2 });

    // 5. Private room leave + deleteRoom recount.
    const secret = await createRoom("Secret", { as: ada.session, closedTo: [ada.me.id, grace.me.id] });
    const adaSecret = await connect(secret.id, ada.session, { visible: false });
    const graceSecret = await connect(secret.id, grace.session, { visible: false });
    const secretParent = await post(graceSecret, "<p>Secret topic</p>");
    await reply(adaSecret, secretParent, "<p>Secret reply</p>");
    await delivered(secret.id);
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 2, mentions: 0, badgeUnread: 2 });
    const gracesWs = await openWorkspaceSocket(grace.session);
    expect((await api(`/api/rooms/${secret.id}/membership`, { method: "DELETE", headers: { Cookie: grace.session.cookie } })).status).toBe(204);
    expect(await until(gracesWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 0, mentions: 0, badgeUnread: 0 });

    // Deleting a room with unread threads recounts followers.
    expect((await api(`/api/rooms/${dm.id}`, { method: "DELETE", headers: { Cookie: ada.session.cookie } })).status).toBe(204);
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 1, mentions: 0, badgeUnread: 1 });

    // 6. deleteAccount cleans up thread_follows rows.
    const lin = await signIn("Lin");
    const linRoom = await connect(room, lin, { visible: false });
    await reply(linRoom, emptiedParent, "<p>Leaving soon</p>");
    await delivered(room);
    expect(await workspaceSql("SELECT count(*) AS n FROM thread_follows WHERE user_id = ?", lin.user.id)).toEqual([{ n: 1 }]);
    const deletedAccount = await api("/api/users/me", {
      method: "DELETE",
      headers: { Cookie: lin.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Lin" }),
    });
    expect(deletedAccount.status).toBe(204);
    expect(await workspaceSql("SELECT count(*) AS n FROM thread_follows WHERE user_id = ?", lin.user.id)).toEqual([{ n: 0 }]);
  });

  it("nudges active followers via rollback-safe thread-changed events on thread edits, partial reply deletions, and parent tombstones, but not unfollowed users or plain messages", async () => {
    const room = await freshRoom("thread-changes");
    const [ada, grace, lin] = [
      await connect(room, "Ada", { visible: false }),
      await connect(room, "Grace", { visible: false }),
      await connect(room, "Lin", { visible: false }),
    ];

    const plain = await post(ada, "<p>Plain message</p>");
    const parent = await post(ada, "<p>Thread parent</p>");
    const r1 = await reply(grace, parent, `<p>First reply ${mention(lin.me)}</p>`);
    const r2 = await reply(grace, parent, "<p>Second reply</p>");
    await delivered(room);

    // Lin explicitly unfollows the thread; Ada and Grace remain active followers.
    expect((await setFollow(lin.session, room, parent.id, false)).status).toBe(200);

    const [adasWs, gracesWs, linsWs] = [
      await openWorkspaceSocket(ada.session),
      await openWorkspaceSocket(grace.session),
      await openWorkspaceSocket(lin.session),
    ];

    // 1. Editing a plain message with no replies logs zero room_events and sends no threads.changed.
    ada.send({ type: "message.update", messageId: plain.id, body: "<p>Plain message edited</p>" });
    await ada.next("message.updated");
    expect(await roomSql(room, "SELECT seq FROM room_events WHERE room_id = ?", room)).toEqual([]);

    // 2. Editing a thread reply nudges active followers (count-less), not unfollowed Lin.
    grace.send({ type: "message.update", messageId: r1.id, body: "<p>First reply edited</p>" });
    await grace.next("message.updated");
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed" });
    expect(await until(gracesWs, "threads.changed")).toEqual({ type: "threads.changed" });
    await delivered(room);

    // 3. Editing a thread parent (with replies) nudges active followers, not unfollowed Lin.
    ada.send({ type: "message.update", messageId: parent.id, body: "<p>Thread parent edited</p>" });
    await ada.next("message.updated");
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed" });
    expect(await until(gracesWs, "threads.changed")).toEqual({ type: "threads.changed" });
    await delivered(room);

    // 4. Deleting one reply while another remains nudges active followers, not unfollowed Lin.
    grace.send({ type: "message.delete", messageId: r1.id });
    await grace.next("message.deleted");
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed" });
    expect(await until(gracesWs, "threads.changed")).toEqual({ type: "threads.changed" });
    await delivered(room);

    // 5. Deleting/tombstoning a parent with surviving replies nudges active followers, not unfollowed Lin.
    ada.send({ type: "message.delete", messageId: parent.id });
    for (;;) {
      const { message } = await ada.next("message.updated");
      if (message.id === parent.id && message.deleted) break;
    }
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed" });
    expect(await until(gracesWs, "threads.changed")).toEqual({ type: "threads.changed" });
    await delivered(room);
    // Remaining reply keeps the tombstoned parent alive.
    expect((await threadsOf(ada.session)).threads.some((t) => t.parent.id === parent.id && t.parent.deleted === true && t.replies.map((m) => m.id).includes(r2.id))).toBe(true);

    // Sentinel event confirms unfollowed Lin received ZERO count-less nudges from steps 1-5,
    // and Ada received ZERO spurious nudges from editing `plain`.
    const sentinel = await post(grace, "<p>Sentinel</p>");
    await reply(grace, sentinel, `<p>Ping ${mention(lin.me)} ${mention(ada.me)}</p>`);
    await delivered(room);
    expect(await until(linsWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 1, mentions: 1, badgeUnread: 1 });
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 2, mentions: 1, badgeUnread: 2 });

    // 6. Rollback safety: hold courier and verify thread-changed rows have in_room = 0 and message_id = NULL,
    // while editing a plain message logs no row at all.
    const holdRoom = await freshRoom("thread-changed-rollback");
    const [adaHold, graceHold] = [await connect(holdRoom, "Ada", { visible: false }), await connect(holdRoom, "Grace", { visible: false })];
    const plainHold = await post(adaHold, "<p>No replies</p>");
    const pEdit = await post(adaHold, "<p>Parent edit</p>");
    const pDelReply = await post(adaHold, "<p>Parent partial delete</p>");
    const pTomb = await post(adaHold, "<p>Parent tombstone</p>");
    const rEdit = await reply(graceHold, pEdit, "<p>Reply to edit</p>");
    const rKeep = await reply(graceHold, pDelReply, "<p>Reply to keep</p>");
    const rDrop = await reply(graceHold, pDelReply, "<p>Reply to delete</p>");
    await reply(graceHold, pTomb, "<p>Surviving reply</p>");
    await delivered(holdRoom);

    const call = await holdNextCall(holdRoom);
    await post(graceHold, "<p>Blocker</p>");
    await call.called();

    // Plain message edit -> no thread-changed row.
    adaHold.send({ type: "message.update", messageId: plainHold.id, body: "<p>Still no replies</p>" });
    await adaHold.next("message.updated");
    // Reply edit -> thread-changed for pEdit.
    graceHold.send({ type: "message.update", messageId: rEdit.id, body: "<p>Edited reply</p>" });
    await graceHold.next("message.updated");
    // Parent edit -> thread-changed for pEdit.
    adaHold.send({ type: "message.update", messageId: pEdit.id, body: "<p>Edited parent</p>" });
    await adaHold.next("message.updated");
    // Delete 1 of 2 replies (rKeep survives) -> thread-changed for pDelReply.
    graceHold.send({ type: "message.delete", messageId: rDrop.id });
    await graceHold.next("message.deleted");
    // Tombstone parent with surviving reply -> thread-changed for pTomb.
    adaHold.send({ type: "message.delete", messageId: pTomb.id });
    for (;;) {
      const { message } = await adaHold.next("message.updated");
      if (message.id === pTomb.id && message.deleted) break;
    }

    const pendingChanged = (await roomSql(
      holdRoom,
      "SELECT kind, in_room, message_id, thread_id FROM room_events WHERE room_id = ? AND kind = 'thread-changed' ORDER BY seq",
      holdRoom,
    )) as Array<{ kind: string; in_room: number; message_id: string | null; thread_id: string | null }>;
    expect(pendingChanged).toEqual([
      { kind: "thread-changed", in_room: 0, message_id: null, thread_id: pEdit.id },
      { kind: "thread-changed", in_room: 0, message_id: null, thread_id: pEdit.id },
      { kind: "thread-changed", in_room: 0, message_id: null, thread_id: pDelReply.id },
      { kind: "thread-changed", in_room: 0, message_id: null, thread_id: pTomb.id },
    ]);
    expect(rKeep.id).toBeTruthy();

    call.release();
    await delivered(holdRoom);
  });

  it("takes a deleted reply's unread mention and its time from its thread, so neither the badge nor the thread's place in Threads outlives it", async () => {
    const room = await freshRoom("deleted-replies");
    const [ada, grace] = [await connect(room, "Ada", { visible: false }), await connect(room, "Grace", { visible: false })];
    const read = async (threadId: string) => {
      const response = await api(`/api/rooms/${room}/threads/${threadId}/read`, {
        method: "POST",
        headers: { Cookie: ada.session.cookie, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(204);
    };
    const listed = async () => (await threadsOf(ada.session)).threads.map((thread) => thread.parent.id);

    // Ada has read both her threads, the first's reply older than the second's.
    const [first, second] = [await post(ada, "<p>First</p>"), await post(ada, "<p>Second</p>")];
    const kept = await reply(grace, first, "<p>Kept</p>");
    await reply(grace, second, "<p>Later</p>");
    await delivered(room);
    await read(first.id);
    await read(second.id);
    const adasWs = await openWorkspaceSocket(ada.session);

    // Grace's mention of her pins the first above the second, unread...
    const deleted = await reply(grace, first, `<p>Wrong thread ${mention(ada.me)}</p>`);
    await delivered(room);
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 1, mentions: 1, badgeUnread: 1 });
    expect(await listed()).toEqual([first.id, second.id]);

    // ...until she deletes it, which leaves the first as it was: read, and older than the second.
    grace.send({ type: "message.delete", messageId: deleted.id });
    await grace.next("message.deleted");
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 0, mentions: 0, badgeUnread: 0 });
    await delivered(room);
    expect((await followsIn(room, first.id)).Ada).toMatchObject({ unread_count: 0, mention_count: 0, unread_at: null, unread_message_id: null, replied_at: kept.createdAt });
    expect(await listed()).toEqual([second.id, first.id]);

    // Deleting the newest of two unread replies leaves the other unread, and the thread as new as it.
    const older = await reply(grace, second, "<p>Older</p>");
    const newest = await reply(grace, second, "<p>Newest</p>");
    await delivered(room);
    grace.send({ type: "message.delete", messageId: newest.id });
    await grace.next("message.deleted");
    await delivered(room);
    expect((await followsIn(room, second.id)).Ada).toMatchObject({ unread_at: older.createdAt, unread_message_id: older.id, replied_at: older.createdAt });
    expect((await threadsOf(ada.session)).threads.find((thread) => thread.parent.id === second.id)).toMatchObject({ repliedAt: older.createdAt });
  });
});

describe("HTTP API (/api/threads, replies, mark read, pagination, SPA shell)", () => {
  it("sorts unread pinned first then read (newest reply first), paginates with cursor, expands older replies, posts inline replies, and enforces conditional upTo read", async () => {
    const room = await freshRoom("api-threads");
    const [ada, grace] = [await connect(room, "Ada", { visible: false }), await connect(room, "Grace", { visible: false })];

    // Auth checks
    expect((await api("/api/threads")).status).toBe(401);
    expect((await api("/api/threads/read", { method: "POST" })).status).toBe(401);
    expect((await api(`/api/rooms/${room}/thread-follows`)).status).toBe(401);
    expect((await api("/api/threads?cursor=!!!not-valid!!!", { headers: { Cookie: ada.session.cookie } })).status).toBe(400);

    // SPA shell on /threads (builtPages stands in for apps/web/dist, which worker tests run without)
    const spa = await apiWith({ ASSETS: builtPages }, "/threads", { headers: { Cookie: ada.session.cookie } });
    expect(spa.status).toBe(200);
    expect(spa.headers.get("Content-Type")).toContain("text/html");
    expect(await spa.text()).toBe("page /");
    expect(spa.headers.get("Link")).toContain("</api/sidebar>");

    // Create 25 threads: 12 unread (oldest..newest) + 13 read (some with NEWER reply times than unread!).
    const unreadParents: Message[] = [];
    const readParents: Message[] = [];
    for (let i = 0; i < 12; i++) {
      const p = await post(ada, `<p>Unread ${i}</p>`);
      await reply(grace, p, `<p>Reply unread ${i}</p>`);
      unreadParents.push(p);
      await sleep(2);
    }
    for (let i = 0; i < 13; i++) {
      const p = await post(ada, `<p>Read ${i}</p>`);
      await reply(ada, p, `<p>Self reply read ${i}</p>`);
      readParents.push(p);
      await sleep(2);
    }
    await delivered(room);

    // Page 1: 20 threads = all 12 unread (newest first) followed by 8 newest read!
    const page1 = await threadsOf(ada.session);
    expect(page1.threads).toHaveLength(THREADS_PAGE_SIZE);
    expect(page1.next).toBeTruthy();
    expect(page1.threads.slice(0, 12).map((t) => t.parent.id)).toEqual(unreadParents.map((p) => p.id).reverse());
    expect(page1.threads.slice(12).map((t) => t.parent.id)).toEqual(readParents.slice(5).map((p) => p.id).reverse());

    // Page 2: remaining 5 read threads, next = null!
    const page2 = await threadsOf(ada.session, page1.next!);
    expect(page2.threads).toHaveLength(5);
    expect(page2.next).toBeNull();
    expect(page2.threads.map((t) => t.parent.id)).toEqual(readParents.slice(0, 5).map((p) => p.id).reverse());

    // Add 5 replies to unreadParents[0] so it has 6 total replies (> THREAD_PREVIEW_REPLIES = 3) -> verify unread replies loaded & GET .../replies pagination!
    const busyParent = unreadParents[0]!;
    for (let i = 0; i < 5; i++) await reply(grace, busyParent, `<p>Extra ${i}</p>`);
    await delivered(room);
    const refreshed = await threadsOf(ada.session);
    const busyCard = refreshed.threads.find((t) => t.parent.id === busyParent.id)!;
    expect(busyCard.unread).toBe(6);
    expect(busyCard.replies).toHaveLength(6);
    expect(busyCard.hasMore).toBe(false);

    // Test GET /api/rooms/:id/threads/:threadId/replies with ?before=&limit=
    const olderRes = await api(`/api/rooms/${room}/threads/${busyParent.id}/replies?before=${busyCard.replies[4]!.id}&limit=2`, {
      headers: { Cookie: ada.session.cookie },
    });
    expect(olderRes.status).toBe(200);
    const older = (await olderRes.json()) as ThreadRepliesPage;
    expect(older.messages.map((m) => m.id)).toEqual([busyCard.replies[2]!.id, busyCard.replies[3]!.id]);
    expect(older.hasMore).toBe(true);

    // Conditional POST .../read with stale upTo does NOT clear unread!
    const staleUpTo = new Date(Date.parse(busyCard.repliedAt) - 10_000).toISOString();
    expect(
      (
        await api(`/api/rooms/${room}/threads/${busyParent.id}/read`, {
          method: "POST",
          headers: { Cookie: ada.session.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ upTo: staleUpTo }),
        })
      ).status,
    ).toBe(204);
    expect((await followsIn(room, busyParent.id)).Ada?.unread_count).toBe(6);

    // Invalid upTo -> 400.
    expect(
      (
        await api(`/api/rooms/${room}/threads/${busyParent.id}/read`, {
          method: "POST",
          headers: { Cookie: ada.session.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ upTo: "not-a-timestamp" }),
        })
      ).status,
    ).toBe(400);

    // Matching upTo DOES clear unread, and now card loads only THREAD_PREVIEW_REPLIES (3) with hasMore: true!
    expect(
      (
        await api(`/api/rooms/${room}/threads/${busyParent.id}/read`, {
          method: "POST",
          headers: { Cookie: ada.session.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ upTo: busyCard.repliedAt }),
        })
      ).status,
    ).toBe(204);
    expect((await followsIn(room, busyParent.id)).Ada?.unread_count).toBe(0);
    const afterRead = await threadsOf(ada.session);
    const readBusyCard = afterRead.threads.find((t) => t.parent.id === busyParent.id)!;
    expect(readBusyCard.replies).toHaveLength(THREAD_PREVIEW_REPLIES);
    expect(readBusyCard.hasMore).toBe(true);

    // Inline HTTP reply: POST /api/rooms/:id/threads/:threadId/replies (201, idempotent, broadcasts to room sockets, 404/400 validation)
    const clientMessageId = crypto.randomUUID();
    const postReplyRes = await api(`/api/rooms/${room}/threads/${busyParent.id}/replies`, {
      method: "POST",
      headers: { Cookie: ada.session.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ clientMessageId, body: "<p>Inline reply!</p>", alsoSend: true }),
    });
    expect(postReplyRes.status).toBe(201);
    const created = (await postReplyRes.json()) as ThreadReplyCreated;
    expect(created.message).toMatchObject({ clientMessageId, plainText: "Inline reply!", parentId: busyParent.id, alsoSent: true });
    expect(created.parent?.thread?.count).toBe(7);

    // Idempotent retry with same clientMessageId returns same message without duplicating.
    const retryRes = await api(`/api/rooms/${room}/threads/${busyParent.id}/replies`, {
      method: "POST",
      headers: { Cookie: ada.session.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ clientMessageId, body: "<p>Inline reply!</p>", alsoSend: true }),
    });
    expect(retryRes.status).toBe(201);
    expect(((await retryRes.json()) as ThreadReplyCreated).message.id).toBe(created.message.id);

    // Missing parent -> 404; empty body -> 400; non-member -> 404.
    expect(
      (
        await api(`/api/rooms/${room}/threads/missing-parent/replies`, {
          method: "POST",
          headers: { Cookie: ada.session.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ clientMessageId: crypto.randomUUID(), body: "<p>Hi</p>" }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(`/api/rooms/${room}/threads/${busyParent.id}/replies`, {
          method: "POST",
          headers: { Cookie: ada.session.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ clientMessageId: crypto.randomUUID(), body: "<p>   </p>" }),
        })
      ).status,
    ).toBe(400);

    const closedRoom = await createRoom("Private", { as: ada.session, closedTo: [ada.me.id] });
    expect((await api(`/api/rooms/${closedRoom.id}/thread-follows`, { headers: { Cookie: grace.session.cookie } })).status).toBe(404);
    expect((await api(`/api/rooms/${closedRoom.id}/threads/${busyParent.id}/replies`, { headers: { Cookie: grace.session.cookie } })).status).toBe(404);
    expect((await setFollow(grace.session, closedRoom.id, busyParent.id, true)).status).toBe(404);

    // Cap unread card replies at MAX_THREAD_CARD_REPLIES (20).
    const floodParent = unreadParents[1]!;
    for (let i = 0; i < MAX_THREAD_CARD_REPLIES + 4; i++) await reply(grace, floodParent, `<p>Flood ${i}</p>`);
    await delivered(room);
    const floodCard = (await threadsOf(ada.session)).threads.find((t) => t.parent.id === floodParent.id)!;
    expect(floodCard.replies).toHaveLength(MAX_THREAD_CARD_REPLIES);
    expect(floodCard.hasMore).toBe(true);

    // POST /api/threads/read clears all remaining unread threads at once and broadcasts threads.changed!
    const adasWs = await openWorkspaceSocket(ada.session);
    const markAllRes = await api("/api/threads/read", { method: "POST", headers: { Cookie: ada.session.cookie } });
    expect(markAllRes.status).toBe(204);
    expect(await until(adasWs, "threads.changed")).toEqual({ type: "threads.changed", unread: 0, mentions: 0, badgeUnread: 0 });
    expect((await sidebarOf(ada.session)).unreadThreads).toBeUndefined();
  });
});

describe("EXPLAIN QUERY PLAN — zero full-table SCAN and zero TEMP B-TREE on both backends", () => {
  const TEMP_BTREE = /TEMP B-TREE/;

  const explainSteps = async (rows: Promise<unknown[]>) => (await rows).map((row) => (row as { detail: string }).detail);
  const tableScans = (steps: string[]) => steps.filter((step) => step.startsWith("SCAN ") && step !== "SCAN CONSTANT ROW" && !step.includes("VIRTUAL TABLE") && !/^SCAN \(?subquery-/.test(step));

  it("uses indexes with zero full-table SCAN and zero TEMP B-TREE for every workspace and room thread statement", async () => {
    const room = await freshRoom("plans");
    await connect(room, "Ada");
    const ts = "2026-11-20T23:30:00.000Z";
    const earlier = "2026-11-20T23:29:00.000Z";

    // Workspace statements
    const workspacePlans: Array<[string, string, Array<string | number>]> = [
      ["FOLLOW_REPLY", FOLLOW_REPLY, [room, "t-1", ts, "u-1", "[]", "[]", '["u-1","u-2"]', "[]", 0, "m-1", 1]],
      ["READ_THREAD", READ_THREAD, [room, "u-1", "t-1", 1]],
      ["MARK_THREAD_READ", MARK_THREAD_READ, ["u-1", room, "t-1"]],
      ["MARK_THREAD_READ_UP_TO", MARK_THREAD_READ_UP_TO, ["u-1", room, "t-1", ts]],
      ["MARK_ALL_THREADS_READ", MARK_ALL_THREADS_READ, ["u-1"]],
      ["FORGET_THREAD", FORGET_THREAD, [room, "t-1", 1]],
      ["EMPTY_THREAD", EMPTY_THREAD, [room, "t-1", 1]],
      ["THREAD_CHANGED_FOLLOWERS", THREAD_CHANGED_FOLLOWERS, [room, "t-1", 1, ts]],
      ["TRIM_THREAD", TRIM_THREAD, [room, "t-1", 1, ts]],
      ["FOLLOW_THREAD", FOLLOW_THREAD, ["u-1", room, "t-1", ts]],
      ["UNFOLLOW_THREAD", UNFOLLOW_THREAD, ["u-1", room, "t-1"]],
      ["UNREAD_THREADS", UNREAD_THREADS, ['["u-1"]']],
      ["UNREAD_THREAD_FOLLOWERS", UNREAD_THREAD_FOLLOWERS, [room]],
      ["FOLLOWED_THREADS_UNREAD", FOLLOWED_THREADS_UNREAD, ["u-1", 21]],
      ["FOLLOWED_THREADS_UNREAD_AFTER", FOLLOWED_THREADS_UNREAD_AFTER, ["u-1", ts, "t-1", 21]],
      ["FOLLOWED_THREADS_READ", FOLLOWED_THREADS_READ, ["u-1", 21]],
      ["FOLLOWED_THREADS_READ_AFTER", FOLLOWED_THREADS_READ_AFTER, ["u-1", ts, "t-1", 21]],
      ["THREAD_STATE", THREAD_STATE, ["u-1", room, "t-1"]],
      ["ROOM_THREAD_FOLLOWS", ROOM_THREAD_FOLLOWS, ["u-1", room]],
      ["THREAD_REPLY_NOTIFICATIONS", THREAD_REPLY_NOTIFICATIONS, [room, "u-1", "[]", 1, 1, ts, earlier, 0, "[]", "t-1", '["u-2"]']],
    ];

    for (const [name, sql, params] of workspacePlans) {
      const steps = await explainSteps(workspaceSql(`EXPLAIN QUERY PLAN ${sql}`, ...params));
      const plan = steps.join("; ");
      expect(tableScans(steps), `${name} had a table SCAN: ${plan}`).toEqual([]);
      expect(plan, `${name} used a TEMP B-TREE: ${plan}`).not.toMatch(TEMP_BTREE);
    }

    // THREAD_REPLY_PUSHES has ORDER BY involvement = 'mentions', push_subscriptions.id (same small sort as MESSAGE_PUSHES),
    // so assert zero table SCAN across all tables.
    const replyPushSteps = await explainSteps(workspaceSql(`EXPLAIN QUERY PLAN ${THREAD_REPLY_PUSHES}`, room, "u-1", "[]", 1, 1, ts, earlier, 0, "[]", "t-1"));
    expect(tableScans(replyPushSteps), `THREAD_REPLY_PUSHES had a table SCAN: ${replyPushSteps.join("; ")}`).toEqual([]);
    expect(replyPushSteps.join("; ")).toContain("thread_follows");

    // Room statements
    const replyChanged = logThreadChanged(room, "t-1", ts);
    const repliesDeleted = logThreadsChanged(room, '["t-1"]', ts);
    const roomPlans: Array<[string, string, Array<string | number>]> = [
      ["THREAD_TARGET", THREAD_TARGET, [room, "t-1"]],
      ["NEWEST_REPLIES", NEWEST_REPLIES, [room, "t-1", 4]],
      ["REPLIES_BEFORE", REPLIES_BEFORE, [room, "t-1", "m-9", 41]],
      ["THREAD_PARTICIPANT_BEFORE", THREAD_PARTICIPANT_BEFORE, [room, "t-1", "m-9", "u-1"]],
      ["THREAD_PARTICIPANT", THREAD_PARTICIPANT, [room, "t-1", "u-1"]],
      ["LOG_PARENT_THREAD_CHANGED", LOG_PARENT_THREAD_CHANGED, [room, "t-1", ts]],
      ["logThreadChanged", replyChanged.query, replyChanged.params as Array<string | number>],
      ["logThreadsChanged", repliesDeleted.query, repliesDeleted.params as Array<string | number>],
    ];

    // What logs a change to a thread reads when its newest reply came from one entry, not from every reply.
    const byReplyTime = new Set(["LOG_PARENT_THREAD_CHANGED", "logThreadChanged", "logThreadsChanged"]);
    for (const [name, sql, params] of roomPlans) {
      const steps = await explainSteps(roomSql(room, `EXPLAIN QUERY PLAN ${sql}`, ...params));
      const plan = steps.join("; ");
      expect(tableScans(steps), `${name} had a table SCAN: ${plan}`).toEqual([]);
      expect(plan, `${name} used a TEMP B-TREE: ${plan}`).not.toMatch(TEMP_BTREE);
      if (byReplyTime.has(name)) expect(plan, `${name} read every reply: ${plan}`).toContain("USING COVERING INDEX index_messages_on_parent_id_and_created_at");
    }
  });
});
