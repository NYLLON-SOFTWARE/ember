import type { FollowedThreads, Message, RoomId, Sidebar, User, WorkspaceServerFrame } from "@ember/protocol";
import { MENTION_CONTENT_TYPE, mentionSgid } from "@ember/richtext";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, connect, freshDeploy, freshRoom, openWorkspaceSocket, post, roomSql, settle, signIn, workspaceSql, type Session, type Socket, type WorkspaceSocket } from "./support";

// The threads each person follows, which the sidebar's Threads row counts and the Threads
// page lists, as Slack's Threads view does, and which a reply marks unread for those who don't see it.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const mention = (person: Pick<User, "id">) => `<action-text-attachment sgid="${mentionSgid(person.id)}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>`;

/** Replies in `parent`'s thread as `client`, and waits for the room to confirm it. */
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

/** Waits until room `room` has nothing left in its log, which it forgets once the Workspace has applied it. */
async function delivered(room: RoomId): Promise<void> {
  while ((await roomSql(room, "SELECT seq FROM room_events WHERE room_id = ?", room)).length > 0) await sleep(5);
}

/** Each follower of a thread in room `room`, by name, with how many of its replies they haven't seen. */
const follows = async (room: RoomId) =>
  Object.fromEntries(
    (
      (await workspaceSql(
        "SELECT users.name, thread_follows.unread_count FROM thread_follows JOIN users ON users.id = thread_follows.user_id WHERE room_id = ? ORDER BY users.name",
        room,
      )) as Array<{ name: string; unread_count: number }>
    ).map((row) => [row.name, row.unread_count]),
  );

/** How many of `session`'s threads the sidebar says are unread. */
async function unreadThreads(session: Session): Promise<number> {
  const response = await api("/api/sidebar", { headers: { Cookie: session.cookie } });
  return ((await response.json()) as Sidebar).unreadThreads ?? 0;
}

/** The threads the Threads page lists for `session`. */
async function threadsOf(session: Session): Promise<FollowedThreads["threads"]> {
  const response = await api("/api/threads", { headers: { Cookie: session.cookie } });
  expect(response.status).toBe(200);
  return ((await response.json()) as FollowedThreads).threads;
}

/** The next frame of `type` the workspace socket `socket` brings, past any other. */
async function until<Type extends WorkspaceServerFrame["type"]>(socket: WorkspaceSocket, type: Type): Promise<Extract<WorkspaceServerFrame, { type: Type }>> {
  for (;;) {
    const frame = await socket.next();
    if (frame.type === type) return frame as Extract<WorkspaceServerFrame, { type: Type }>;
  }
}

/** Whether room `room` is marked unread for `user`. */
const roomMarked = async (room: RoomId, user: Pick<User, "id">) =>
  ((await workspaceSql("SELECT unread_at FROM memberships WHERE room_id = ? AND user_id = ?", room, user.id)) as [{ unread_at: string | null }])[0].unread_at !== null;

beforeEach(freshDeploy);

describe("Following threads", () => {
  it("follows a thread for who wrote its message, replied or was mentioned in it, marking it unread for each who doesn't see a reply", async () => {
    const room = await freshRoom("launch");
    const [ada, grace, lin, max] = [
      await connect(room, "Ada", { visible: false }),
      await connect(room, "Grace", { visible: false }),
      await connect(room, "Lin", { visible: false }),
      await connect(room, "Max", { visible: false }),
    ];
    const parent = await post(ada, "<p>Launch day?</p>");
    await reply(grace, parent, "<p>Friday</p>");
    await delivered(room);
    // Ada, who wrote the message, has a reply she hasn't seen; Grace wrote it. Lin and Max don't follow it.
    expect(await follows(room)).toEqual({ Ada: 1, Grace: 0 });
    expect(await unreadThreads(ada.session)).toBe(1);
    expect(await unreadThreads(lin.session)).toBe(0);

    await reply(grace, parent, `<p>Friday, ${mention(lin.me)}?</p>`);
    await delivered(room);
    expect(await follows(room)).toEqual({ Ada: 2, Grace: 0, Lin: 1 });

    // Replying reads the thread for whoever replies.
    await reply(ada, parent, "<p>Friday it is</p>");
    await delivered(room);
    expect(await follows(room)).toEqual({ Ada: 0, Grace: 1, Lin: 2 });
    expect(await threadsOf(max.session)).toEqual([]);
    expect(await threadsOf(lin.session)).toMatchObject([{ roomId: room, message: { id: parent.id, thread: { count: 3 } }, unread: 2 }]);
  });

  it("clears a thread's mark as its follower opens it in a shown tab, telling their tabs, and leaves the room's mark alone", async () => {
    const room = await freshRoom("launch");
    const ada = await connect(room, "Ada", { visible: false });
    const grace = await connect(room, "Grace", { visible: false });
    const parent = await post(ada, "<p>Launch day?</p>");
    await delivered(room);
    ada.close();
    await sleep(5);

    const workspace = await openWorkspaceSocket(ada.session);
    await reply(grace, parent, "<p>Friday</p>");
    await post(grace, "<p>Also: cake</p>");
    await delivered(room);
    expect(await until(workspace, "threads.changed")).toEqual({ type: "threads.changed", unread: 1 });
    expect(await roomMarked(room, ada.me)).toBe(true);

    // A thread opened on a socket apart from the room's timeline reads the thread, but not the room.
    const apart = await connect(room, ada.session, { visible: true, apart: true });
    await openThread(apart, parent.id);
    await delivered(room);
    expect(await until(workspace, "threads.changed")).toEqual({ type: "threads.changed", unread: 0 });
    expect(await follows(room)).toEqual({ Ada: 0, Grace: 0 });
    expect(await roomMarked(room, ada.me)).toBe(true);
    expect(await threadsOf(ada.session)).toMatchObject([{ message: { id: parent.id }, unread: 0 }]);
  });

  it("marks nothing for a follower viewing the thread as a reply comes, nor for one whose tab is hidden until it's shown again", async () => {
    const room = await freshRoom("launch");
    const ada = await connect(room, "Ada", { visible: true });
    const grace = await connect(room, "Grace", { visible: false });
    const parent = await post(ada, "<p>Launch day?</p>");
    await openThread(ada, parent.id);
    await reply(grace, parent, "<p>Friday</p>");
    await delivered(room);
    expect(await follows(room)).toEqual({ Ada: 0, Grace: 0 });

    ada.send({ type: "presence.visible", visible: false });
    await settle(ada);
    await reply(grace, parent, "<p>Bring the banner</p>");
    await delivered(room);
    expect(await follows(room)).toEqual({ Ada: 1, Grace: 0 });
    ada.send({ type: "presence.visible", visible: true });
    await settle(ada);
    await vi.waitFor(async () => expect(await follows(room)).toEqual({ Ada: 0, Grace: 0 }));
  });

  it("leaves out the threads of a room someone has hidden, from the count and the page, telling their tabs", async () => {
    const room = await freshRoom("launch");
    const ada = await connect(room, "Ada", { visible: false });
    const grace = await connect(room, "Grace", { visible: false });
    const parent = await post(ada, "<p>Launch day?</p>");
    await reply(grace, parent, "<p>Friday</p>");
    await delivered(room);
    expect(await unreadThreads(ada.session)).toBe(1);
    const workspace = await openWorkspaceSocket(ada.session);

    const involve = (involvement: string) => api(`/api/rooms/${room}/involvement`, { method: "PUT", headers: { Cookie: ada.session.cookie }, body: JSON.stringify({ involvement }) });
    expect((await involve("invisible")).status).toBe(200);
    expect(await until(workspace, "threads.changed")).toEqual({ type: "threads.changed", unread: 0 });
    expect(await unreadThreads(ada.session)).toBe(0);
    expect(await threadsOf(ada.session)).toEqual([]);

    expect((await involve("mentions")).status).toBe(200);
    expect(await until(workspace, "threads.changed")).toEqual({ type: "threads.changed", unread: 1 });
  });

  it("forgets a thread whose message is deleted for good, with its replies or after them, telling its followers' tabs", async () => {
    const room = await freshRoom("launch");
    const ada = await connect(room, "Ada", { visible: false });
    const grace = await connect(room, "Grace", { visible: false });
    const [kept, gone] = [await post(ada, "<p>Launch day?</p>"), await post(ada, "<p>Banner colour?</p>")];
    const [keptReply, goneReply] = [await reply(grace, kept, "<p>Friday</p>"), await reply(grace, gone, "<p>Red</p>")];
    await delivered(room);
    expect(await follows(room)).toEqual({ Ada: 1, Grace: 0 });
    expect(await unreadThreads(ada.session)).toBe(2);
    const workspace = await openWorkspaceSocket(ada.session);

    // A reply deleted leaves its thread followed; its message deleted after it takes the thread.
    grace.send({ type: "message.delete", messageId: goneReply.id });
    await grace.next("message.deleted");
    ada.send({ type: "message.delete", messageId: gone.id });
    await grace.next("message.deleted");
    expect(await until(workspace, "threads.changed")).toEqual({ type: "threads.changed", unread: 1 });

    // A message kept for its replies keeps its thread, until its last reply goes and takes it.
    ada.send({ type: "message.delete", messageId: kept.id });
    await grace.next("message.updated");
    grace.send({ type: "message.delete", messageId: keptReply.id });
    expect(await until(workspace, "threads.changed")).toEqual({ type: "threads.changed", unread: 0 });
    await delivered(room);
    expect(await follows(room)).toEqual({});
    expect(await threadsOf(ada.session)).toEqual([]);
  });

  it("lists nothing for someone signed out", async () => {
    const response = await api("/api/threads");
    expect(response.status).toBe(401);
    await signIn("Ada");
  });
});
