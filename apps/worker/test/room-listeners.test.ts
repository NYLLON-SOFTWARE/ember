import {
  ASSISTANT_ID,
  ASSISTANT_NAME,
  LISTENER_REFUSED,
  NOT_A_LISTENER,
  type BotAnswer,
  type Message,
  type NewWorkspace,
  type Room,
  type RoomId,
  type RoomSettings,
  type SharedRoom,
  type Sidebar,
  type User,
  type UserId,
  type WorkspaceServerFrame,
} from "@ember/protocol";
import type { AgentAnswer, AgentSettings, NewAgent } from "@ember/protocol/agents";
import { QUIET } from "@ember/protocol/prompts";
import { MENTION_CONTENT_TYPE, mentionSgid } from "@ember/richtext";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LISTENING_WAITS } from "../src/assistant/listening";
import { ChatRoom } from "../src/chat-room";
import { LISTENER_IN, MESSAGE_BOTS, ROOM_LISTENERS, ROOM_TO_CHANGE, ROOMS_FOR_USER, ROOMS_LISTENED, ROOMS_LISTENED_BY } from "../src/workspace-store";
import {
  api,
  connect,
  cookieOf,
  createRoom,
  freshDeploy,
  holdNextCall,
  holding,
  openWorkspaceSocket,
  post,
  roomSql,
  settle,
  shown,
  signIn,
  until,
  workspaceSql,
  type Client,
  type Session,
} from "./support";

// The AI agent in a room's conversation: @ember, or an agent an administrator made, that an
// administrator picks in a room's settings, which reads every message people write there and joins in
// when it can help, once the conversation has gone quiet, without anyone mentioning it. A fake AI
// Gateway stands behind `fetch`, whose model is Claude, and rooms wait a moment, not seconds, for quiet.

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const API_TOKEN = "an-api-token-with-ai-gateway-run_0123456";
const CLAUDE = "anthropic/claude-sonnet-5.5";
const HAIKU = "anthropic/claude-haiku-5.5";
const EMBER: User = { id: ASSISTANT_ID, name: ASSISTANT_NAME };

/** An agent as New agent sends it: Recap, in every open room, on Claude Haiku, which anyone can ask. */
const RECAP: NewAgent = { name: "Recap", description: "Sums up long threads", instructions: "Sum up the thread.", model: HAIKU, thinking: "off", length: "short", webSearch: false, rooms: null };

/** How long rooms wait for quiet here, and the longest they wait for it, as `LISTENING_WAITS` has them. */
const QUICK = { lullMs: 200, longestMs: 2_000 };
const WAITS = { ...LISTENING_WAITS };

/** A question the fake AI Gateway was sent, as Messages takes it, with whom it said asked, and what it told its logs of keeping it. */
interface Asked {
  model: string;
  system: string;
  messages: Array<{ role: string; content: string }>;
  tools?: unknown[];
  metadata: { user_id: string; agent_id?: string };
  logsKeep: string | null;
}

let asked: Asked[];
/** What the model says next, in order, to whatever it's asked; then "Hello, team!". */
let says: string[];

beforeEach(async () => {
  await freshDeploy();
  // The rooms are objects of this same Worker, so they wait as this has it.
  Object.assign(LISTENING_WAITS, QUICK);
  asked = [];
  says = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (!request.url.endsWith("/messages")) return new Response("not found", { status: 404 });
    const body = (await request.json()) as Omit<Asked, "metadata" | "logsKeep">;
    const metadata = JSON.parse(request.headers.get("cf-aig-metadata") ?? "{}") as Asked["metadata"];
    asked.push({ ...body, metadata, logsKeep: request.headers.get("cf-aig-collect-log-payload") });
    const text = says.shift() ?? "Hello, team!";
    return Response.json({ type: "message", role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 10 } });
  });
});
afterEach(() => {
  Object.assign(LISTENING_WAITS, WAITS);
  vi.restoreAllMocks();
});

const as = (session: Session) => ({ headers: { Cookie: session.cookie } });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const settings = async (roomId: RoomId, session: Session) => (await (await api(`/api/rooms/${roomId}/settings`, as(session))).json()) as RoomSettings;

const change = (roomId: RoomId, session: Session, body: unknown) => api(`/api/rooms/${roomId}`, { method: "PATCH", headers: { Cookie: session.cookie }, body: JSON.stringify(body) });

/** Puts the people `addedIds` names in private room `roomId`, and takes those `removedIds` names out, as `session`, answering the room then. */
async function changeMembers(roomId: RoomId, session: Session, addedIds: UserId[], removedIds: UserId[]): Promise<SharedRoom> {
  const response = await api(`/api/rooms/${roomId}/members`, { method: "PATCH", ...as(session), body: JSON.stringify({ addedIds, removedIds }) });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { room: SharedRoom }).room;
}

/** `room` as everyone in it sees it while nobody's in its conversation. */
const unlistened = ({ listener: _, ...room }: SharedRoom): SharedRoom => room;

/** Picks `listener` for room `roomId`'s conversation as `session`'s administrator, or none for null, answering the room as it is then. */
async function pick(roomId: RoomId, session: Session, listener: Pick<User, "id"> | null): Promise<SharedRoom> {
  const response = await change(roomId, session, { listener: listener?.id ?? null });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { room: SharedRoom }).room;
}

/** A room as `session`'s sidebar lists it. */
const listed = async (roomId: RoomId, session: Session) => ((await (await api("/api/sidebar", as(session))).json()) as Sidebar).rooms.find((room) => room.id === roomId);

/** Turns Ember AI on as `administrator`, answering with Claude, as Set up Ember AI does. */
async function turnOn(administrator: Session): Promise<void> {
  const on = await api("/api/account/assistant", { method: "PUT", ...as(administrator), body: JSON.stringify({ accountId: ACCOUNT_ID, apiToken: API_TOKEN, model: CLAUDE }) });
  expect(on.status, await on.clone().text()).toBe(200);
}

/** Turns Ember AI off as `administrator`. */
const turnOff = async (administrator: Session) => expect((await api("/api/account/assistant", { method: "DELETE", ...as(administrator) })).status).toBe(200);

/**
 * Sets Ember up with Ada as its administrator, Ember AI answering with Claude, and Grace, a member,
 * answering both of them and the general room, with nothing asked of the model yet.
 */
async function setUp(): Promise<{ ada: Session; grace: Session; general: RoomId }> {
  const response = await api("/api/first_run", { method: "POST", body: JSON.stringify({ name: "Ada Lovelace", emailAddress: "ada@example.com", password: "analytical engine" }) });
  expect(response.status).toBe(201);
  const ada = { user: shown(((await response.json()) as NewWorkspace).user), cookie: cookieOf(response) };
  await turnOn(ada);
  const grace = await signIn("Grace Hopper");
  const [{ id: general }] = (await workspaceSql("SELECT id FROM rooms WHERE name = 'general'")) as [{ id: RoomId }];
  asked.length = 0;
  return { ada, grace, general };
}

/** Makes `agent` as `administrator`, answering it as its page shows it, with nothing asked of the model yet. */
async function makeAgent(administrator: Session, agent: NewAgent): Promise<AgentSettings> {
  const made = await api("/api/account/agents", { method: "POST", ...as(administrator), body: JSON.stringify(agent) });
  expect(made.status, await made.clone().text()).toBe(201);
  asked.length = 0;
  return ((await made.json()) as AgentAnswer).agent;
}

/** Changes agent `agentId` by `changes` as `administrator`, as its page does. */
async function changeAgent(administrator: Session, agentId: UserId, changes: Partial<NewAgent>): Promise<void> {
  const changed = await api(`/api/account/agents/${agentId}`, { method: "PATCH", ...as(administrator), body: JSON.stringify(changes) });
  expect(changed.status, await changed.clone().text()).toBe(200);
}

/**
 * What `session`'s tabs hear of the rooms saved from now on, each as they heard it last: `heard` waits
 * until that's `expected`, by id, and starts afresh.
 */
async function roomsHeard(session: Session): Promise<(expected: Record<RoomId, Room>) => Promise<void>> {
  const { ws } = await openWorkspaceSocket(session);
  const saved = new Map<RoomId, Room>();
  ws.addEventListener("message", (event) => {
    const frame = JSON.parse(event.data as string) as WorkspaceServerFrame;
    if (frame.type === "room.saved") saved.set(frame.room.id, frame.room);
  });
  return async (expected) => {
    await vi.waitFor(() => expect(Object.fromEntries(saved)).toEqual(expected));
    saved.clear();
  };
}

/** How a message mentioning `person` is written. */
const mention = (person: Pick<User, "id">) => `<action-text-attachment sgid="${mentionSgid(person.id)}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>`;

/** The next message `bot` posts that `client` hears of. */
async function nextFrom(client: Client, bot: Pick<User, "id">): Promise<Message> {
  for (;;) {
    const { message } = await client.next("message.created");
    if (message.creator.id === bot.id) return message;
  }
}

/** Replies in `parent`'s thread as `client`, and waits for the room to confirm it. */
async function reply(client: Client, parent: Pick<Message, "id">, body: string): Promise<Message> {
  const clientMessageId = crypto.randomUUID();
  client.send({ type: "message.create", clientMessageId, body, parentId: parent.id });
  for (;;) {
    const { message } = await client.next("message.created");
    if (message.clientMessageId === clientMessageId) return message;
  }
}

/**
 * Waits until `room` has sent the Workspace every event it logged, whose answer says whom each message
 * goes to, and then long enough for its conversation to have gone quiet and a turn to have been taken.
 */
async function quietIn(room: RoomId, client: Client): Promise<void> {
  await vi.waitFor(async () => expect(await roomSql(room, "SELECT count(*) AS n FROM room_events")).toEqual([{ n: 0 }]));
  await sleep(QUICK.lullMs * 4);
  await settle(client);
}

/** Whether a question was a turn in a room's conversation, which nobody asked. */
const isTurn = ({ system }: Asked) => system.includes("Nobody asked you anything this time.");

describe("Pick the AI agent in a room's conversation", () => {
  it("lists @ember and the agents that can be in a room's conversation for an administrator while Ember AI is on, and none for anyone else", async () => {
    const { ada, grace, general } = await setUp();
    const launch = await createRoom("launch", { as: ada });
    const recap = await makeAgent(ada, RECAP);
    // Neither one kept for administrators, which not everyone can ask, nor one in another room.
    await makeAgent(ada, { ...RECAP, name: "Auditor", access: "admins" });
    await makeAgent(ada, { ...RECAP, name: "Launcher", rooms: [launch.id] });

    expect((await settings(general, ada)).listeners).toEqual([EMBER, { id: recap.id, name: "Recap" }]);
    expect(await settings(general, grace)).not.toHaveProperty("listeners");

    expect((await api("/api/account/assistant", { method: "DELETE", ...as(ada) })).status).toBe(200);
    expect(await settings(general, ada)).not.toHaveProperty("listeners");
  });

  it("picks one, which the room's settings and its people's sidebars then say, and none again", async () => {
    const { ada, grace, general } = await setUp();
    const room = (await settings(general, ada)).room;
    expect(room).not.toHaveProperty("listener");

    expect(await pick(general, ada, EMBER)).toEqual({ ...room, listener: ASSISTANT_ID });
    expect((await settings(general, grace)).room).toEqual({ ...room, listener: ASSISTANT_ID });
    expect(await listed(general, grace)).toMatchObject({ listener: ASSISTANT_ID });

    // It stays through the room's other changes, until it's taken out.
    expect(await (await change(general, ada, { name: "town-square" })).json()).toEqual({ room: { ...room, name: "town-square", listener: ASSISTANT_ID } });
    expect(await pick(general, ada, null)).toEqual({ ...room, name: "town-square" });
    expect(await listed(general, grace)).not.toHaveProperty("listener");
  });

  it("is an administrator's to pick, and not the room's creator's, nor anyone else's in it, who may send it as it is", async () => {
    const { ada, grace } = await setUp();
    const room = await createRoom("Design", { as: grace });

    const asGrace = await change(room.id, grace, { name: "Studio", listener: ASSISTANT_ID });
    expect(asGrace.status).toBe(403);
    expect(await asGrace.json()).toEqual({ error: "Only administrators can pick the agent in a room's conversation" });
    expect((await settings(room.id, grace)).room).toEqual(room);
    expect(await (await change(room.id, grace, { name: "Studio", listener: null })).json()).toEqual({ room: { ...room, name: "Studio" } });

    await pick(room.id, ada, EMBER);
    expect((await change(room.id, grace, { listener: ASSISTANT_ID })).status).toBe(200);
    expect((await change(room.id, grace, { listener: null })).status).toBe(403);
    expect((await settings(room.id, grace)).room.listener).toBe(ASSISTANT_ID);
  });

  it("takes only @ember or an agent that's in the room and that anyone can ask, and otherwise keeps the room as it is", async () => {
    const { ada, grace, general } = await setUp();
    const launch = await createRoom("launch", { as: ada });
    const auditor = await makeAgent(ada, { ...RECAP, name: "Auditor", access: "admins" });
    const launcher = await makeAgent(ada, { ...RECAP, name: "Launcher", rooms: [launch.id] });
    const bot = ((await (await api("/api/account/bots", { method: "POST", ...as(ada), body: JSON.stringify({ name: "Build Bot" }) })).json()) as BotAnswer).bot;

    for (const listener of [auditor.id, launcher.id, bot.id, grace.user.id, "nobody"]) {
      const response = await change(general, ada, { listener });
      expect(response.status, listener).toBe(422);
      expect(await response.json()).toEqual({ error: NOT_A_LISTENER });
    }
    for (const listener of ["", 42, true, { id: ASSISTANT_ID }]) {
      const response = await change(general, ada, { name: "Renamed", listener });
      expect(response.status, JSON.stringify(listener)).toBe(422);
      expect(await response.json()).toEqual({ error: LISTENER_REFUSED });
    }
    expect((await settings(general, ada)).room).not.toHaveProperty("listener");
    expect((await settings(general, ada)).room.name).toBe("general");
  });

  it("is no longer in the conversation once its agent is deleted, or Ember AI is off", async () => {
    const { ada, grace, general } = await setUp();
    const recap = await makeAgent(ada, RECAP);
    const launch = await createRoom("launch", { as: ada });
    await pick(general, ada, recap);
    await pick(launch.id, ada, EMBER);

    expect((await api(`/api/account/agents/${recap.id}`, { method: "DELETE", ...as(ada) })).status).toBe(204);
    expect((await settings(general, grace)).room).not.toHaveProperty("listener");
    expect(await listed(general, grace)).not.toHaveProperty("listener");
    // Nor is it picked any longer.
    expect(await settings(general, ada)).not.toHaveProperty("unavailableListener");
    expect((await settings(launch.id, grace)).room.listener).toBe(ASSISTANT_ID);

    await turnOff(ada);
    expect((await settings(launch.id, grace)).room).not.toHaveProperty("listener");
  });

  it("shows an administrator the one picked that can't be in the conversation now, which joins in again once it can, unless they pick nobody", async () => {
    const { ada, grace, general } = await setUp();
    const recap = await makeAgent(ada, RECAP);
    const listened = await pick(general, ada, recap);

    // Kept for administrators, Recap can't be in it, which only an administrator's settings say.
    await changeAgent(ada, recap.id, { access: "admins" });
    const unavailable = await settings(general, ada);
    expect(unavailable.room).toEqual(unlistened(listened));
    expect(unavailable).toMatchObject({ listeners: [EMBER], unavailableListener: { id: recap.id, name: "Recap" } });
    expect(await settings(general, grace)).not.toHaveProperty("unavailableListener");
    // Sent as it is, with the room's other settings, it changes nothing.
    expect(await (await change(general, ada, { name: "general", listener: recap.id })).json()).toEqual({ room: unlistened(listened) });

    // Once anyone can ask it again, it's back in the conversation.
    await changeAgent(ada, recap.id, { access: "everyone" });
    expect((await settings(general, grace)).room).toEqual(listened);

    // Unless an administrator picks nobody in its place meanwhile.
    await changeAgent(ada, recap.id, { access: "admins" });
    expect(await pick(general, ada, null)).toEqual(unlistened(listened));
    expect(await settings(general, ada)).not.toHaveProperty("unavailableListener");
    await changeAgent(ada, recap.id, { access: "everyone" });
    expect((await settings(general, grace)).room).toEqual(unlistened(listened));
  });

  it("tells everyone in a room once the agent in its conversation can't be in it any longer, or can again, as Ember AI and the agent change", async () => {
    const { ada, grace, general } = await setUp();
    const recap = await makeAgent(ada, RECAP);
    const launch = await createRoom("launch", { as: ada });
    const listened = { [general]: await pick(general, ada, EMBER), [launch.id]: await pick(launch.id, ada, recap) };
    const heard = await roomsHeard(grace);

    // Ember AI going off takes @ember and the agents out of every room, and turned on again, they're back in the open ones.
    await turnOff(ada);
    await heard({ [general]: unlistened(listened[general]!), [launch.id]: unlistened(listened[launch.id]!) });
    await turnOn(ada);
    await heard(listened);

    // Kept for administrators, Recap can't be in it, and once anyone can ask it again, it is.
    await changeAgent(ada, recap.id, { access: "admins" });
    await heard({ [launch.id]: unlistened(listened[launch.id]!) });
    await changeAgent(ada, recap.id, { access: "everyone" });
    await heard({ [launch.id]: listened[launch.id]! });

    // Kept to another room, it leaves this one, and back in every open room, it's back.
    await changeAgent(ada, recap.id, { rooms: [general] });
    await heard({ [launch.id]: unlistened(listened[launch.id]!) });
    await changeAgent(ada, recap.id, { rooms: null });
    await heard({ [launch.id]: listened[launch.id]! });
  });

  it("tells everyone in a room once who's in it says the agent in its conversation can't be in it, or can again, and once it's deleted", async () => {
    const { ada, grace } = await setUp();
    const recap = await makeAgent(ada, RECAP);
    const leads = await createRoom("Leads", { closedTo: [ada.user.id, grace.user.id, recap.id], as: ada });
    const launch = await createRoom("launch", { as: ada });
    const listened = await pick(leads.id, ada, recap);
    const launchListened = await pick(launch.id, ada, recap);
    const heard = await roomsHeard(grace);

    // Taken out of the private room, it can't be in its conversation, and put back in, it is again.
    expect(await changeMembers(leads.id, ada, [], [recap.id])).toEqual(unlistened(listened));
    await heard({ [leads.id]: unlistened(listened) });
    expect(await changeMembers(leads.id, ada, [recap.id], [])).toEqual(listened);
    await heard({ [leads.id]: listened });

    // So with an open room made private without it, whose settings keep it picked.
    const madePrivate = unlistened({ ...launchListened, kind: "closed" });
    expect(await (await change(launch.id, ada, { kind: "closed", memberIds: [ada.user.id, grace.user.id] })).json()).toEqual({ room: madePrivate });
    await heard({ [launch.id]: madePrivate });
    expect((await settings(launch.id, ada)).unavailableListener).toEqual({ id: recap.id, name: "Recap" });

    // Deleted, it's in no room's conversation, nor picked for one.
    expect((await api(`/api/account/agents/${recap.id}`, { method: "DELETE", ...as(ada) })).status).toBe(204);
    await heard({ [leads.id]: unlistened(listened), [launch.id]: madePrivate });
    expect(await settings(launch.id, ada)).not.toHaveProperty("unavailableListener");
  });

  it("finds the agents that can be in a room's conversation, and the one in it, by their keys, as it finds whom a message goes to", async () => {
    const plan = async (query: string, ...params: Array<string | number>) => (await workspaceSql(`EXPLAIN QUERY PLAN ${query}`, ...params)).map((row) => (row as { detail: string }).detail);
    const plans = [
      await plan(ROOM_LISTENERS, "room"),
      await plan(LISTENER_IN, "room", "bot"),
      await plan(ROOM_TO_CHANGE, "room", "user"),
      await plan(ROOMS_FOR_USER, "user"),
      await plan(MESSAGE_BOTS, "room", "user", "[]", 1),
      await plan(ROOMS_LISTENED),
      await plan(ROOMS_LISTENED_BY, "bot"),
    ];
    for (const steps of plans) expect(steps.filter((step) => /^SCAN (users|memberships|rooms)\b/.test(step))).toEqual([]);
    // The rooms that picked one are found through the index of them alone.
    for (const steps of plans.slice(-2)) expect(steps[0]).toMatch(/^SEARCH rooms USING INDEX index_rooms_on_listener_id \(listener_id[>=]\?\)$/);
  });
});

describe("The AI agent in a room's conversation", () => {
  it("reads what people write there and, once it has gone quiet, joins in when it can help, one question to its model for a burst", async () => {
    const { ada, grace, general } = await setUp();
    await pick(general, ada, EMBER);
    const client = await connect(general, grace);
    says = ["Thursday at 2 works for the whole team."];

    await post(client, "<p>When should we hold the launch review?</p>");
    await post(client, "<p>Thursday maybe?</p>");
    const answer = await nextFrom(client, EMBER);
    expect(answer).toMatchObject({ creator: EMBER, plainText: "Thursday at 2 works for the whole team." });
    expect(answer.parentId).toBeUndefined();

    expect(asked).toHaveLength(1);
    const [turn] = asked as [Asked];
    expect(turn.model).toBe("claude-sonnet-5-5");
    expect(turn.system).toContain(`You're part of the conversation in the room "general": you read every message people write there, and join in as a teammate would.`);
    expect(turn.system).toMatch(new RegExp(`write \\${QUIET.slice(0, -1)}\\] and nothing else\\. Never repeat what you or anyone else has said already\\.$`));
    expect(turn.messages).toEqual([{ role: "user", content: "Grace Hopper: When should we hold the launch review?\n\nGrace Hopper: Thursday maybe?" }]);
    // Asked for whoever wrote last, as the gateway's logs keep it, with no tools, as nobody asked it to do anything.
    expect(turn.metadata).toEqual({ user_id: grace.user.id, agent_id: ASSISTANT_ID });
    expect(turn).not.toHaveProperty("tools");
    expect(turn.logsKeep).toBeNull();

    // It doesn't hear its own answer, so it takes no turn after it.
    await quietIn(general, client);
    expect(asked).toHaveLength(1);
    client.close();
  });

  it("posts nothing when it has nothing to add, and joins in later when it can help", async () => {
    const { ada, grace, general } = await setUp();
    await pick(general, ada, EMBER);
    const client = await connect(general, grace);
    says = [QUIET, `I'd rather not interrupt. ${QUIET}`, "The forecast says rain by six."];

    await post(client, "<p>Morning!</p>");
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    await post(client, "<p>Coffee?</p>");
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    await post(client, "<p>Will it rain on the picnic?</p>");
    expect(await nextFrom(client, EMBER)).toMatchObject({ plainText: "The forecast says rain by six." });
    expect(asked.map(isTurn)).toEqual([true, true, true]);
    expect(client.log.filter((frame) => frame.type === "message.created" && frame.message.creator.id === ASSISTANT_ID)).toHaveLength(1);
    client.close();
  });

  it("answers a mention at once, as ever, and takes no turn of its own for it, nor for what was said before it", async () => {
    const { ada, grace, general } = await setUp();
    await pick(general, ada, EMBER);
    const client = await connect(general, grace);
    says = ["It's in the launch doc."];

    await post(client, "<p>Has anyone seen the launch checklist?</p>");
    await post(client, `<p>${mention(EMBER)} where's the checklist?</p>`);
    expect(await nextFrom(client, EMBER)).toMatchObject({ plainText: "It's in the launch doc." });
    await quietIn(general, client);
    expect(asked).toHaveLength(1);
    expect(isTurn(asked[0]!)).toBe(false);
    client.close();
  });

  it("posts nothing of its turn once someone asks it something there as its reply is readied, leaving that to the answer", async () => {
    const { ada, grace, general } = await setUp();
    await pick(general, ada, EMBER);
    const client = await connect(general, grace);
    says = ["Thursday at 2 works for the whole team.", "It's in the launch doc."];
    // The model answers the turn once the test says, and the room holds each reply as it readies its body.
    let [turnAsked, turnAnswered] = [false, false];
    const answering = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/messages") && isTurn((await request.json()) as Asked)) {
        turnAsked = true;
        await until(() => turnAnswered);
      }
      return answering(input, init);
    });
    const readying = holding(ChatRoom.prototype as unknown as { answerBody: () => Promise<unknown> }, "answerBody");

    await post(client, "<p>When should we hold the launch review?</p>");
    await until(() => turnAsked);
    // A mention is written meanwhile, whose trip to the Workspace comes back only once the turn's reply is being readied.
    const trip = await holdNextCall(general);
    await post(client, `<p>${mention(EMBER)} where's the checklist?</p>`);
    await trip.called();
    turnAnswered = true;
    await readying.reached();
    trip.release();
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    readying.go();

    expect(await nextFrom(client, EMBER)).toMatchObject({ plainText: "It's in the launch doc." });
    await quietIn(general, client);
    expect(asked.map(isTurn)).toEqual([true, false]);
    expect(client.log.filter((frame) => frame.type === "message.created" && frame.message.creator.id === ASSISTANT_ID)).toHaveLength(1);
    client.close();
  });

  it("reads up to the latest message it heard that's left, once the latest is deleted before its turn", async () => {
    const { ada, grace, general } = await setUp();
    await pick(general, ada, EMBER);
    const client = await connect(general, grace);
    says = ["The launch review is on Thursday."];
    // Long enough to delete a message before the room goes quiet.
    Object.assign(LISTENING_WAITS, { lullMs: 1_000 });

    await post(client, "<p>When's the launch review?</p>");
    const typo = await post(client, "<p>Wrong room, sorry</p>");
    client.send({ type: "message.delete", messageId: typo.id });
    await client.next("message.deleted");
    expect(await nextFrom(client, EMBER)).toMatchObject({ plainText: "The launch review is on Thursday." });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.messages).toEqual([{ role: "user", content: "Grace Hopper: When's the launch review?" }]);
    expect(asked[0]!.metadata).toEqual({ user_id: grace.user.id, agent_id: ASSISTANT_ID });
    client.close();
  });

  it("reads a busy room's burst whole, back to the first message it hadn't read, past what a question reads", async () => {
    const { ada, grace, general } = await setUp();
    await pick(general, ada, EMBER);
    const client = await connect(general, grace);
    // Long enough for the burst to go in before the room goes quiet.
    Object.assign(LISTENING_WAITS, { lullMs: 2_000, longestMs: 10_000 });
    const burst = Array.from({ length: 30 }, (_, index) => `Point ${index + 1}`);

    for (const point of burst) await post(client, `<p>${point}</p>`);
    await nextFrom(client, EMBER);
    expect(asked).toHaveLength(1);
    expect(isTurn(asked[0]!)).toBe(true);
    expect(asked[0]!.messages).toEqual([{ role: "user", content: burst.map((point) => `Grace Hopper: ${point}`).join("\n\n") }]);
    client.close();
  });

  it("waits while someone's typing there, but not on for a draft they left unsent", async () => {
    const { ada, grace, general } = await setUp();
    await pick(general, ada, EMBER);
    const client = await connect(general, grace);
    const typist = await connect(general, ada);
    says = ["Thursday at 2 works for the whole team."];
    // Long enough apart to tell waiting on someone's typing from the longest wait.
    Object.assign(LISTENING_WAITS, { typingMs: 1_000, longestMs: 10_000 });

    // Ada's tab says she's typing as what she writes changes, then says nothing more, her draft unsent.
    typist.send({ type: "typing.start" });
    await post(client, "<p>When should we hold the launch review?</p>");
    const writing = setInterval(() => typist.send({ type: "typing.start" }), QUICK.lullMs);
    await sleep(1_500);
    expect(asked).toHaveLength(0);
    clearInterval(writing);
    const stopped = Date.now();
    expect(await nextFrom(client, EMBER)).toMatchObject({ plainText: "Thursday at 2 works for the whole team." });
    expect(Date.now() - stopped).toBeLessThan(5_000);
    expect(asked).toHaveLength(1);
    typist.close();
    client.close();
  });

  it("leaves a message that asks another agent something to that agent, and doesn't hear it", async () => {
    const { ada, grace, general } = await setUp();
    const recap = await makeAgent(ada, RECAP);
    await pick(general, ada, EMBER);
    const client = await connect(general, grace);
    says = ["So far: nothing's decided."];

    await post(client, `<p>${mention(recap)} sum up the day</p>`);
    expect(await nextFrom(client, recap)).toMatchObject({ plainText: "So far: nothing's decided." });
    await quietIn(general, client);
    expect(asked).toHaveLength(1);
    expect(isTurn(asked[0]!)).toBe(false);
    expect(asked[0]!.metadata).toEqual({ user_id: grace.user.id, agent_id: recap.id });
    client.close();
  });

  it("never hears a bot, so that bots can't keep it talking", async () => {
    const { ada, grace, general } = await setUp();
    await pick(general, ada, EMBER);
    const bot = ((await (await api("/api/account/bots", { method: "POST", ...as(ada), body: JSON.stringify({ name: "Build Bot" }) })).json()) as BotAnswer).bot;
    const client = await connect(general, grace);

    const fromBot = await api(`/rooms/${general}/${bot.key}/messages`, { method: "POST", body: "<p>Build 42 passed</p>", headers: { "Content-Type": "text/html" } });
    expect(fromBot.status).toBe(201);
    await quietIn(general, client);
    expect(asked).toEqual([]);

    await post(client, "<p>Nice, ship it</p>");
    await nextFrom(client, EMBER);
    expect(asked[0]!.messages).toEqual([{ role: "user", content: "Build Bot: Build 42 passed\n\nGrace Hopper: Nice, ship it" }]);
    client.close();
  });

  it("takes its turns in a thread apart from the room's, and answers there", async () => {
    const { ada, grace, general } = await setUp();
    await pick(general, ada, EMBER);
    const client = await connect(general, grace);
    says = [QUIET, "Make it the 14th, after the freeze."];

    const parent = await post(client, "<p>Planning the release</p>");
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    await reply(client, parent, "<p>Which date works?</p>");
    const answer = await nextFrom(client, EMBER);
    expect(answer).toMatchObject({ parentId: parent.id, plainText: "Make it the 14th, after the freeze." });
    expect(asked[1]!.system).toContain(`You're part of the conversation in a thread in the room "general"`);
    client.close();
  });

  it("keeps what it reads in a private room out of AI Gateway's logs", async () => {
    const { ada, grace } = await setUp();
    const leads = await createRoom("Leads", { closedTo: [ada.user.id, grace.user.id, ASSISTANT_ID], as: ada });
    await pick(leads.id, ada, EMBER);
    const client = await connect(leads.id, grace);

    await post(client, "<p>The budget is forty thousand.</p>");
    await nextFrom(client, EMBER);
    expect(asked.map(({ logsKeep }) => logsKeep)).toEqual(["false"]);
    client.close();
  });

  it("stops hearing the room once it's no longer the agent in its conversation", async () => {
    const { ada, grace, general } = await setUp();
    await pick(general, ada, EMBER);
    const client = await connect(general, grace);

    await post(client, "<p>Lunch?</p>");
    await nextFrom(client, EMBER);
    await pick(general, ada, null);
    await post(client, "<p>Anyone?</p>");
    await quietIn(general, client);
    expect(asked).toHaveLength(1);
    client.close();
  });

  it("is an agent when one's picked, answering as its instructions say, with its own model", async () => {
    const { ada, grace, general } = await setUp();
    const recap = await makeAgent(ada, RECAP);
    await pick(general, ada, recap);
    const client = await connect(general, grace);
    says = ["So far: the launch moves to Thursday."];

    await post(client, "<p>Let's move the launch to Thursday</p>");
    expect(await nextFrom(client, recap)).toMatchObject({ creator: { id: recap.id, name: "Recap" }, plainText: "So far: the launch moves to Thursday." });
    const [turn] = asked as [Asked];
    expect(turn.model).toBe("claude-haiku-5-5");
    expect(turn.system).toContain(RECAP.instructions);
    expect(isTurn(turn)).toBe(true);
    expect(turn.metadata).toEqual({ user_id: grace.user.id, agent_id: recap.id });
    client.close();
  });
});
