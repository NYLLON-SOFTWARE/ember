import { ASSISTANT_ID, ASSISTANT_NAME, JOIN_LINE_ROOM_SIZE, searchQuery, type Account, type Me, type Message, type NewWorkspace, type RoomId, type SearchResults, type User } from "@ember/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceStore } from "../src/workspace-store";
import { api, connect, cookieOf, createRoom, cutOff, freshDeploy, holding, post, roomSql, roomStub, settle, shown, signIn, workspaceSql, type Client, type Session } from "./support";

// Join lines: the quiet line a room shows in someone's name as they join it, as Slack's "joined #channel"
// is: in each open room as someone joins the workspace, and in a private room as someone is added to it.
// Show a message when people join rooms, in General settings, is on until an administrator turns it off,
// as Slack's switch is, and while it's off only private rooms and open rooms of 20 people or fewer show
// them. A fake AI Gateway stands behind `fetch`, for the tests that turn Ember AI on.

const EMBER: User = { id: ASSISTANT_ID, name: ASSISTANT_NAME };

beforeEach(async () => {
  await freshDeploy();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (!request.url.endsWith("/messages")) return new Response("not found", { status: 404 });
    return Response.json({ type: "message", role: "assistant", content: [{ type: "text", text: "Hello, team!" }], stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 10 } });
  });
});
afterEach(() => vi.restoreAllMocks());

const as = (session: Session) => ({ Cookie: session.cookie });

/** The id of the open room first run made called `name`. */
const roomNamed = async (name: string) => ((await workspaceSql("SELECT id FROM rooms WHERE name = ?", name)) as [{ id: RoomId }])[0].id;

/** Sets Ember up with Ada as its administrator, with Ember AI on if `assistant` says so, answering her and first run's rooms. */
async function setUp({ assistant = false } = {}): Promise<{ ada: Session; general: RoomId; random: RoomId }> {
  const response = await api("/api/first_run", { method: "POST", body: JSON.stringify({ name: "Ada Lovelace", emailAddress: "ada@example.com", password: "analytical engine" }) });
  expect(response.status).toBe(201);
  const ada = { user: shown(((await response.json()) as NewWorkspace).user), cookie: cookieOf(response) };
  if (assistant) {
    const setup = { accountId: "0123456789abcdef0123456789abcdef", apiToken: "an-api-token-with-ai-gateway-run_0123456", model: "anthropic/claude-sonnet-5.5" };
    const on = await api("/api/account/assistant", { method: "PUT", headers: as(ada), body: JSON.stringify(setup) });
    expect(on.status, await on.clone().text()).toBe(200);
  }
  return { ada, general: await roomNamed("general"), random: await roomNamed("random") };
}

/** Someone called `name` joins with the join link, as a member, signed in. */
async function join(name: string): Promise<Session> {
  const [{ join_code: joinCode }] = (await workspaceSql("SELECT join_code FROM accounts")) as [{ join_code: string }];
  const person = { name, emailAddress: `${name.split(" ")[0]!.toLowerCase()}@example.com`, password: "correct horse battery" };
  const response = await api(`/api/join/${joinCode}`, { method: "POST", body: JSON.stringify(person) });
  expect(response.status, await response.clone().text()).toBe(201);
  return { user: shown(((await response.json()) as { user: Me }).user), cookie: cookieOf(response) };
}

/** Puts the people `added` names in room `room`, and takes out those `removed` does, as `session`, as the room's Members dialog does. */
async function changeMembers(session: Session, room: RoomId, { added = [], removed = [] }: { added?: Session[]; removed?: Session[] }): Promise<void> {
  const body = { addedIds: added.map(({ user }) => user.id), removedIds: removed.map(({ user }) => user.id) };
  const response = await api(`/api/rooms/${room}/members`, { method: "PATCH", headers: as(session), body: JSON.stringify(body) });
  expect(response.status, await response.clone().text()).toBe(200);
}

/** Changes room `room` as `session` says, as its settings do, which has to work. */
async function changeRoom(session: Session, room: RoomId, changes: object): Promise<void> {
  const response = await api(`/api/rooms/${room}`, { method: "PATCH", headers: as(session), body: JSON.stringify(changes) });
  expect(response.status, await response.clone().text()).toBe(200);
}

/** What changing the workspace's settings to `settings` as `session` answers, as General settings sends them. */
const changeSettings = (session: Session, settings: unknown) => api("/api/account", { method: "PATCH", headers: as(session), body: JSON.stringify({ settings }) });

/** Turns Show a message when people join rooms `on` or off as `administrator`, which has to work. */
async function showJoins(administrator: Session, on: boolean): Promise<void> {
  const changed = await changeSettings(administrator, { joinMessages: on });
  expect(changed.status, await changed.clone().text()).toBe(200);
  expect(((await changed.json()) as { account: Account }).account.joinMessages).toBe(on);
}

/** Waits until the Workspace has sent its rooms every join line it queued. */
const delivered = () => vi.waitFor(async () => expect(await workspaceSql("SELECT id FROM pending_join_lines")).toEqual([]), { interval: 5, timeout: 5000 });

/** The names on the join lines in `room`, in alphabetical order, once the Workspace has sent every one it queued. */
async function joinedIn(room: RoomId): Promise<string[]> {
  await delivered();
  const rows = (await roomSql(room, "SELECT creator_name FROM messages WHERE room_id = ? AND joined = 1 ORDER BY creator_name", room)) as Array<{ creator_name: string }>;
  return rows.map(({ creator_name }) => creator_name);
}

/** The next join line `client` hears of. */
async function nextJoinLine(client: Client): Promise<Message> {
  for (;;) {
    const { message } = await client.next("message.created");
    if (message.joined) return message;
  }
}

/** How many people room `room` has. */
const peopleIn = async (room: RoomId) => ((await workspaceSql("SELECT count(*) AS n FROM memberships WHERE room_id = ?", room)) as [{ n: number }])[0].n;

describe("A join line", () => {
  it("is posted in each open room as someone joins with the join link, in their name, as everyone there hears at once", async () => {
    const { ada, general, random } = await setUp();
    const watching = { [general]: await connect(general, ada), [random]: await connect(random, ada) };
    const grace = await join("Grace Hopper");
    for (const room of [general, random]) {
      const line = await nextJoinLine(watching[room]!);
      expect(line).toEqual({
        id: expect.any(String),
        clientMessageId: expect.stringMatching(/^joined:/),
        roomId: room,
        creator: grace.user,
        body: "<p>joined the room</p>",
        plainText: "joined the room",
        mentions: [],
        createdAt: expect.any(String),
        updatedAt: line.createdAt,
        editedAt: null,
        boosts: [],
        joined: true,
      });
      // As the room keeps it, for whoever opens it later.
      expect((await connect(room, grace)).welcome.messages).toContainEqual(line);
    }
    expect(await joinedIn(general)).toEqual(["Grace Hopper"]);
    expect(await joinedIn(random)).toEqual(["Grace Hopper"]);
  });

  it("logs nothing for the Workspace, so that it marks no room unread and notifies nobody, as Slack doesn't count joins", async () => {
    const { ada, general } = await setUp();
    const restore = await cutOff(general);
    const watching = await connect(general, ada);
    const grace = await join("Grace Hopper");
    await nextJoinLine(watching);
    const hello = await post(await connect(general, grace), "Hello, everyone");
    const logged = await roomSql(general, "SELECT user_id, message_id FROM room_events WHERE room_id = ? AND kind = 'message'", general);
    expect(logged).toEqual([{ user_id: grace.user.id, message_id: hello.id }]);
    await restore();
  });

  it("comes before @ember's welcome in general, as Slack says who joined before anyone welcomes them, and once", async () => {
    const { ada, general } = await setUp({ assistant: true });
    const watching = await connect(general, ada);
    const grace = await join("Grace Hopper");
    expect((await watching.next("message.created")).message).toMatchObject({ creator: grace.user, joined: true });
    expect((await watching.next("message.created")).message).toMatchObject({ creator: EMBER, mentions: [grace.user] });
    expect(await joinedIn(general)).toEqual(["Grace Hopper"]);
    await settle(watching);
    expect(watching.pending("message.created")).toEqual([]);
  });

  it("is posted in a private room as someone is added to it, each time they are", async () => {
    const { ada, general } = await setUp();
    const [grace, lin] = [await join("Grace Hopper"), await join("Lin Wei")];
    const leads = await createRoom("leads", { closedTo: [ada.user.id], as: ada });
    const watching = await connect(leads.id, ada);
    await changeMembers(ada, leads.id, { added: [grace] });
    expect(await nextJoinLine(watching)).toMatchObject({ roomId: leads.id, creator: grace.user, joined: true });
    // Adding someone who's in the room already adds no line.
    await changeMembers(ada, leads.id, { added: [grace, lin] });
    expect(await nextJoinLine(watching)).toMatchObject({ creator: lin.user });
    await changeMembers(ada, leads.id, { removed: [grace] });
    await changeMembers(ada, leads.id, { added: [grace] });
    expect(await nextJoinLine(watching)).toMatchObject({ creator: grace.user });
    expect(await joinedIn(leads.id)).toEqual(["Grace Hopper", "Grace Hopper", "Lin Wei"]);
    expect(await joinedIn(general)).toEqual(["Grace Hopper", "Lin Wei"]);
  });

  it("isn't posted as a room is made private or open, as Slack's isn't as a channel is converted", async () => {
    const { ada, general } = await setUp();
    const [grace, lin] = [await join("Grace Hopper"), await join("Lin Wei")];
    expect(await joinedIn(general)).toEqual(["Grace Hopper", "Lin Wei"]);
    await changeRoom(ada, general, { kind: "closed", memberIds: [ada.user.id, grace.user.id] });
    await changeRoom(ada, general, { kind: "open" });
    expect(await peopleIn(general)).toBe(3);
    expect(await joinedIn(general)).toEqual(["Grace Hopper", "Lin Wei"]);
    expect((await connect(general, lin)).welcome.messages.filter(({ joined }) => joined)).toHaveLength(2);
  });

  it("isn't posted for a guest, who signs in by name alone, nor a bot", async () => {
    const { ada, general } = await setUp({ assistant: true });
    await signIn("Visiting Grace");
    const leads = await createRoom("leads", { closedTo: [ada.user.id], as: ada });
    const watching = await connect(leads.id, ada);
    const response = await api(`/api/rooms/${leads.id}/members`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ addedIds: [ASSISTANT_ID], removedIds: [] }) });
    expect(response.status, await response.clone().text()).toBe(200);
    await join("Lin Wei");
    expect(await joinedIn(general)).toEqual(["Lin Wei"]);
    expect(await joinedIn(leads.id)).toEqual([]);
    await settle(watching);
    expect(watching.pending("message.created")).toEqual([]);
  });

  it("is written once, however often the Workspace sends it", async () => {
    const { general } = await setUp();
    const grace = await join("Grace Hopper");
    expect(await joinedIn(general)).toEqual(["Grace Hopper"]);
    const [{ created_at: joinedAt }] = (await workspaceSql("SELECT created_at FROM memberships WHERE room_id = ? AND user_id = ?", general, grace.user.id)) as [{ created_at: string }];
    const watching = await connect(general, grace);
    await roomStub(general).postJoinLines(general, [{ user: grace.user, joinedAt }, { user: grace.user, joinedAt }]);
    await settle(watching);
    expect(watching.pending("message.created")).toEqual([]);
    expect(await joinedIn(general)).toEqual(["Grace Hopper"]);
  });

  it("stays deleted, though the Workspace sends it again, as it does when the room's answer was lost", async () => {
    const { general } = await setUp();
    const grace = await join("Grace Hopper");
    expect(await joinedIn(general)).toEqual(["Grace Hopper"]);
    const [{ created_at: joinedAt }] = (await workspaceSql("SELECT created_at FROM memberships WHERE room_id = ? AND user_id = ?", general, grace.user.id)) as [{ created_at: string }];
    const tab = await connect(general, grace);
    const line = tab.welcome.messages.find(({ joined }) => joined)!;
    tab.send({ type: "message.delete", messageId: line.id });
    expect(await tab.next("message.deleted")).toMatchObject({ messageId: line.id });
    await roomStub(general).postJoinLines(general, [{ user: grace.user, joinedAt }]);
    await settle(tab);
    expect(tab.pending("message.created")).toEqual([]);
    expect(await joinedIn(general)).toEqual([]);
  });

  it("can't be edited, even by whoever joined, and no search finds it, even once it's boosted", async () => {
    const { ada, general } = await setUp();
    const grace = await join("Grace Hopper");
    expect(await joinedIn(general)).toEqual(["Grace Hopper"]);
    const tab = await connect(general, grace);
    const line = tab.welcome.messages.find(({ joined }) => joined)!;
    tab.send({ type: "message.update", messageId: line.id, body: "<p>joined the choir</p>" });
    expect(await tab.next("error")).toEqual({ type: "error", message: "A join line can't be edited.", failed: "message.update" });

    tab.send({ type: "boost.create", messageId: line.id, content: "👋" });
    expect((await tab.next("boost.created")).boost).toMatchObject({ messageId: line.id, content: "👋" });
    const choir = await post(tab, "Grace joined the choir");
    while ((await roomSql(general, "SELECT seq FROM unindexed_messages WHERE room_id = ?", general)).length > 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const response = await api(`/api/searches?${searchQuery({ q: "joined" })}`, { headers: as(ada) });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(((await response.json()) as SearchResults).matches.map(({ message }) => message.id)).toEqual([choir.id]);
  });

  it("isn't posted once whoever joined has left the room before the Workspace sends it", async () => {
    const { ada, general } = await setUp();
    const leads = await createRoom("leads", { closedTo: [ada.user.id], as: ada });
    const grace = await join("Grace Hopper");
    expect(await joinedIn(general)).toEqual(["Grace Hopper"]);
    const sending = holding(WorkspaceStore.prototype, "dueJoinLines");
    await changeMembers(ada, leads.id, { added: [grace] });
    await sending.reached();
    await changeMembers(ada, leads.id, { removed: [grace] });
    sending.go();
    expect(await joinedIn(leads.id)).toEqual([]);
  });

  it("isn't posted in a room whoever joined has left after the Workspace read it, as other rooms were sent theirs", async () => {
    const { ada, general } = await setUp();
    const leads = await createRoom("leads", { closedTo: [ada.user.id], as: ada });
    const grace = await join("Grace Hopper");
    expect(await joinedIn(general)).toEqual(["Grace Hopper"]);
    const turnComing = holding(WorkspaceStore.prototype, "standingJoinLines");
    await changeMembers(ada, leads.id, { added: [grace] });
    await turnComing.reached();
    await changeMembers(ada, leads.id, { removed: [grace] });
    turnComing.go();
    expect(await joinedIn(leads.id)).toEqual([]);
  });

  it("still reaches each room when someone joins as the Workspace finishes sending a deleted room's line", async () => {
    const { ada, general, random } = await setUp();
    const grace = await join("Grace Hopper");
    expect(await joinedIn(general)).toEqual(["Grace Hopper"]);
    const leads = await createRoom("leads", { closedTo: [ada.user.id], as: ada });
    const settling = holding(WorkspaceStore.prototype, "settleJoinLines");
    await changeMembers(ada, leads.id, { added: [grace] });
    await settling.reached();
    // The room has its line, and deleting it forgets the line before the Workspace does, leaving its id free
    // for one of Lin's, which the Workspace mustn't take for the one it sent.
    expect((await api(`/api/rooms/${leads.id}`, { method: "DELETE", headers: as(ada) })).status).toBe(204);
    await join("Lin Wei");
    settling.go();
    for (const room of [general, random]) expect(await joinedIn(room)).toEqual(["Grace Hopper", "Lin Wei"]);
  });

  it("is forgotten once written as its room is deleted, or the account of whoever joined", async () => {
    const { ada, general } = await setUp();
    const [grace, lin] = [await join("Grace Hopper"), await join("Lin Wei")];
    const leads = await createRoom("leads", { closedTo: [ada.user.id], as: ada });
    await changeMembers(ada, leads.id, { added: [grace] });
    expect(await joinedIn(leads.id)).toEqual(["Grace Hopper"]);
    const recorded = async (room: RoomId) =>
      ((await roomSql(room, "SELECT user_id FROM join_lines WHERE room_id = ? ORDER BY user_id", room)) as Array<{ user_id: string }>).map(({ user_id }) => user_id);
    expect(await recorded(general)).toEqual([grace.user.id, lin.user.id].sort());

    expect((await api(`/api/rooms/${leads.id}`, { method: "DELETE", headers: as(ada) })).status).toBe(204);
    await vi.waitFor(async () => expect(await recorded(leads.id)).toEqual([]), { timeout: 5_000 });
    const deleted = await api("/api/users/me", { method: "DELETE", headers: as(lin), body: JSON.stringify({ currentPassword: "correct horse battery" }) });
    expect(deleted.status, await deleted.clone().text()).toBe(204);
    await vi.waitFor(async () => expect(await recorded(general)).toEqual([grace.user.id]), { timeout: 10_000 });
  });
});

describe("Show a message when people join rooms", () => {
  it("is on until an administrator turns it off, as Slack's is, which every tab hears of", async () => {
    const { ada } = await setUp();
    const shown = async () => ((await (await api("/api/account", { headers: as(ada) })).json()) as { account: Account }).account.joinMessages;
    expect(await shown()).toBe(true);
    await showJoins(ada, false);
    expect(await shown()).toBe(false);
    const [{ settings }] = (await workspaceSql("SELECT settings FROM accounts")) as [{ settings: string }];
    expect(JSON.parse(settings)).toMatchObject({ join_messages: false });
    await showJoins(ada, true);
    expect(await shown()).toBe(true);
  });

  it("is administrators' to change, and only on or off", async () => {
    const { ada } = await setUp();
    const grace = await join("Grace Hopper");
    const refused = await changeSettings(grace, { joinMessages: false });
    expect([refused.status, await refused.json()]).toEqual([403, { error: "Only administrators can change the workspace" }]);
    const unclear = await changeSettings(ada, { joinMessages: "off" });
    expect([unclear.status, await unclear.json()]).toEqual([422, { error: "Show a message when people join rooms must be true or false" }]);
  });

  it(`while off, shows joins only in private rooms and in open rooms of ${JOIN_LINE_ROOM_SIZE} people or fewer, as Slack's does`, async () => {
    const { ada, general, random } = await setUp();
    await showJoins(ada, false);
    // Guests, whom no room shows joining, till first run's rooms have one fewer than the most that show joins.
    const guests: Session[] = [];
    while ((await peopleIn(general)) < JOIN_LINE_ROOM_SIZE - 1) guests.push(await signIn(`Guest ${guests.length + 1}`));
    const leads = await createRoom("leads", { closedTo: [ada.user.id, ...guests.map(({ user }) => user.id)], as: ada });

    const grace = await join("Grace Hopper");
    expect(await peopleIn(general)).toBe(JOIN_LINE_ROOM_SIZE);
    const lin = await join("Lin Wei");
    // However many people a private room has.
    await changeMembers(ada, leads.id, { added: [grace, lin] });
    expect(await peopleIn(leads.id)).toBe(JOIN_LINE_ROOM_SIZE + 1);
    await showJoins(ada, true);
    await join("Mary Jackson");

    for (const room of [general, random]) expect(await joinedIn(room)).toEqual(["Grace Hopper", "Mary Jackson"]);
    expect(await joinedIn(leads.id)).toEqual(["Grace Hopper", "Lin Wei"]);
  });
});
