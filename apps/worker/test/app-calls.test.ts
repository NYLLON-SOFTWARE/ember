import { ASSISTANT_ID, type Card, type EphemeralMessage, type Me, type Message, type NewWorkspace, type RoomId, type User } from "@ember/protocol";
import type { AgentAnswer, NewAgent } from "@ember/protocol/agents";
import { CALL_ACTIONS, type AgentTools, type App, type AppAnswer, type AppId, type CallDecision, type ToolPick } from "@ember/protocol/apps";
import { MENTION_CONTENT_TYPE, mentionSgid } from "@ember/richtext";
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fromApp, toolCallOf, toolCard, toolCards } from "../src/apps/cards";
import { MAX_RESULT_LENGTH } from "../src/apps/mcp";
import { CALL_NOT_ALLOWED_NOW, CALL_OUTCOMES, callCard, callNote, MAX_SHOWN_INPUT_LENGTH, notCalled, ownSignInEnded, shownAsCard, signInEnded, TOO_LONG_TO_SHOW, whyNotCalled } from "../src/apps/tools";
import { CALL_WAITS_MS, type WaitingCall } from "../src/apps/waiting-calls";
import { MAX_ROOM_READ_LENGTH, READ_ENOUGH } from "../src/assistant/room-tools";
import { CALL_DECLINED } from "../src/assistant/tool-calls";
import { slackMessage } from "../src/bots/slack";
import type { Env } from "../src/env";
import { seal } from "../src/sealed";
import { api, connect, cookieOf, createRoom, freshDeploy, post, reconnect, roomSql, roomStub, shown, startDirect, withoutWelcomes, workspaceSql, workspaceStub, type Client, type Session } from "./support";

// Calls of connected apps' tools: @ember or an agent calls one picked for it, the room asks first on a
// card only whoever asked sees, and the call runs, and the answer goes on, once they allow it, or at once,
// said beside the agent's typing, where an administrator has the agent's calls of the tool always
// allowed. A fake MCP server and a fake AI Gateway stand behind `fetch`.

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const API_TOKEN = "an-api-token-with-ai-gateway-run_0123456";
const [CLAUDE, OPUS] = ["anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"];
const EMBER = { id: ASSISTANT_ID };
const MCP = "http://localhost:3845/mcp";
const MCP_TOKEN = "tracker-secret-token";

const CREATE_ISSUE = { name: "create_issue", title: "Create issue", description: "Opens an issue.", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } };
const SEARCH_ISSUES = { name: "search_issues", description: "Finds issues.", inputSchema: { type: "object" } };
/** An agent as New agent sends it, in every open room, on the model @ember answers with. */
const RECAP: NewAgent = { name: "Recap", description: "Sums up long threads", instructions: "Sum up the thread.", model: CLAUDE, thinking: "off", length: "short", webSearch: false, rooms: null };

/** A JSON-RPC message the fake MCP server was sent, with the token it came with. */
interface Rpc {
  id?: number;
  method: string;
  params?: { protocolVersion?: string; capabilities?: unknown; name?: string; arguments?: unknown };
  authorization: string | null;
}

/** A request the fake AI Gateway was sent that gave its model tools. */
type Asked = Record<string, unknown> & { model: string; tools: Array<{ name: string; description: string; input_schema: unknown }>; messages: Array<{ role: string; content: unknown }> };

/** What the model does in a turn: calls tools, each by the name it was given it by, or answers. */
type Turn = { calls: Array<{ name: string; input: unknown }> } | { text: string };

let rpcs: Rpc[];
let asked: Asked[];
/** What each of those requests told AI Gateway's logs of keeping what it carried, `cf-aig-collect-log-payload`, if anything. */
let logsKeep: Array<string | null>;
let script: Turn[];
/** What happens while the model works on its next turn, once, if anything. */
let meanwhile: (() => Promise<unknown>) | undefined;
/**
 * The tools the fake server lists, the token it takes, and another, if it `also` takes one, and what it answers a call with, in its own time: a result, or the error it refuses it with,
 * and how many more times it lists its tools before it fails to once, if it's to.
 */
let server: { tools: unknown[]; token: string; also?: string; result: (call: Rpc) => unknown; refuses?: string; listsBeforeFailing?: number };

/** The fake server's answer to `message`. */
async function answerTo(message: Rpc): Promise<Response> {
  const result = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
  if (message.method === "initialize") return result({ protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "Tracker", version: "1.2.3" } });
  if (message.method === "tools/list" && server.listsBeforeFailing !== undefined && server.listsBeforeFailing-- === 0) return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Try again later" } });
  if (message.method === "tools/list") return result({ tools: server.tools });
  if (message.method === "tools/call" && server.refuses) return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: server.refuses } });
  if (message.method === "tools/call") return result(await server.result(message));
  return message.id === undefined ? new Response(null, { status: 202 }) : Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
}

/** What Claude sends back for `turn`, the `nth` the model was asked for. */
function turnIn(turn: Turn, nth: number): Response {
  const content = "text" in turn ? [{ type: "text", text: turn.text }] : turn.calls.map(({ name, input }, index) => ({ type: "tool_use", id: `call_${nth}_${index}`, name, input }));
  return Response.json({ type: "message", role: "assistant", content, stop_reason: "text" in turn ? "end_turn" : "tool_use", usage: { input_tokens: 1_000, output_tokens: 50 } });
}

beforeEach(async () => {
  await freshDeploy();
  rpcs = [];
  asked = [];
  logsKeep = [];
  script = [];
  meanwhile = undefined;
  server = { tools: [CREATE_ISSUE, SEARCH_ISSUES], token: MCP_TOKEN, result: () => ({ content: [{ type: "text", text: "Opened #12." }] }) };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).hostname !== "localhost") {
      const body = (await request.json()) as Asked;
      if (!body.tools) return turnIn({ text: "Hello!" }, 0);
      asked.push(body);
      logsKeep.push(request.headers.get("cf-aig-collect-log-payload"));
      const happens = meanwhile;
      meanwhile = undefined;
      await happens?.();
      return turnIn(script.shift() ?? { text: "Hello, team!" }, asked.length);
    }
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const message = { ...((await request.json()) as Rpc), authorization: request.headers.get("Authorization") };
    rpcs.push(message);
    const taken = [server.token, ...(server.also === undefined ? [] : [server.also])].some((token) => message.authorization === `Bearer ${token}`);
    return taken ? answerTo(message) : new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  });
});
afterEach(() => vi.restoreAllMocks());

const as = (session: Session) => ({ Cookie: session.cookie });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the page of `agentId`, @ember unless it's an agent, offers of the connected apps' tools now. */
const offered = async (administrator: Session, agentId: string = ASSISTANT_ID) => ((await (await api(`/api/account/agents/${agentId}/tools`, { headers: as(administrator) })).json()) as AgentTools).apps;

/** Has the tools `names` name, as the page of `agent`, @ember unless it's another, offers them now, be the ones picked for it, those `always` names always allowed. */
async function pick(administrator: Session, names: string[], { always = [], agent = ASSISTANT_ID }: { always?: string[]; agent?: string } = {}): Promise<void> {
  const tools = (await offered(administrator, agent)).flatMap(({ id, tools }) =>
    tools.filter(({ name }) => names.includes(name)).map(({ name, fingerprint }): ToolPick => ({ appId: id, name, fingerprint, ...(always.includes(name) && { alwaysAllowed: true }) })),
  );
  const saved = await api(`/api/account/agents/${agent}/tools`, { method: "PUT", headers: as(administrator), body: JSON.stringify({ tools }) });
  expect(saved.status, await saved.clone().text()).toBe(200);
}

/**
 * Sets Ember up with Ada as its administrator and Ember AI answering with Claude, Tracker connected,
 * and its create_issue picked for @ember, answering her session, the app, the general room, and her there.
 */
async function setUp(): Promise<{ ada: Session; tracker: App; general: RoomId; inGeneral: Client }> {
  const response = await api("/api/first_run", { method: "POST", body: JSON.stringify({ name: "Ada Lovelace", emailAddress: "ada@example.com", password: "analytical engine" }) });
  expect(response.status).toBe(201);
  const ada = { user: shown(((await response.json()) as NewWorkspace).user), cookie: cookieOf(response) };
  const [{ id: general }] = (await workspaceSql("SELECT id FROM rooms WHERE name = 'general'")) as [{ id: RoomId }];
  const on = await api("/api/account/assistant", { method: "PUT", headers: as(ada), body: JSON.stringify({ accountId: ACCOUNT_ID, apiToken: API_TOKEN, model: CLAUDE }) });
  expect(on.status, await on.clone().text()).toBe(200);
  await withoutWelcomes(ada);
  const connected = await api("/api/account/apps", { method: "POST", headers: as(ada), body: JSON.stringify({ name: "Tracker", url: MCP, token: MCP_TOKEN }) });
  expect(connected.status, await connected.clone().text()).toBe(201);
  const { app: tracker } = (await connected.json()) as AppAnswer;
  await pick(ada, ["create_issue"]);
  rpcs.length = 0;
  return { ada, tracker, general, inGeneral: await connect(general, ada) };
}

/** Someone joins with the join link, as a member, signed in. */
async function join(name: string): Promise<Session> {
  const [{ join_code: joinCode }] = (await workspaceSql("SELECT join_code FROM accounts")) as [{ join_code: string }];
  const response = await api(`/api/join/${joinCode}`, { method: "POST", body: JSON.stringify({ name, emailAddress: `${name.split(" ")[0]!.toLowerCase()}@example.com`, password: "nanoseconds" }) });
  expect(response.status, await response.clone().text()).toBe(201);
  return { user: shown(((await response.json()) as { user: Me }).user), cookie: cookieOf(response) };
}

/** What @ember posts: a message in the room, or one only whoever asked sees, as the card of a call that waits on them. */
type Posted = Message | EphemeralMessage;

/** Asks @ember `question` in the room `client` is in, answering what it posts next: its answer, or the card for a call. */
async function ask(client: Client, question = "open an issue for the login bug"): Promise<Posted> {
  const mention = `<action-text-attachment sgid="${mentionSgid(EMBER.id)}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>`;
  await post(client, `<p>${mention} ${question}</p>`);
  return fromEmber(client);
}

/** The next message @ember posts that `client` hears of, in the room or for them alone, passing over changes to cards it has heard of. */
async function fromEmber(client: Client): Promise<Posted> {
  for (;;) {
    const frame = await client.next("message.created", "message.ephemeral");
    if (frame.message.creator.id === EMBER.id && (frame.type === "message.created" || ephemeralIn(client).find(({ id }) => id === frame.message.id) === frame.message)) return frame.message;
  }
}

/** Clicks the button of `card` that answers its call with `decision`, as `client`, answering the click's id. */
function click(client: Client, card: Pick<Message, "id">, decision: CallDecision): string {
  const clickId = crypto.randomUUID();
  client.send({ type: "card.click", clickId, messageId: card.id, actionId: CALL_ACTIONS[decision], blockId: "ember.call" });
  return clickId;
}

/** The card `client` hears has changed, once it has. */
async function changed(client: Client, card: Pick<Message, "id">): Promise<Posted> {
  for (;;) {
    const { message } = await client.next("message.updated", "message.ephemeral");
    if (message.id === card.id) return message;
  }
}

/** The cards of calls `client` has heard of that only its person sees, as they came, with what opened the room or a thread too. */
const ephemeralIn = (client: Pick<Client, "log">) => client.log.flatMap((frame) => (frame.type === "message.ephemeral" ? [frame.message] : "ephemeral" in frame ? (frame.ephemeral ?? []) : []));
/** Whether `client` has heard of a message @ember posted in the room. */
const heardFromEmber = (client: Client) => client.log.some((frame) => frame.type === "message.created" && frame.message.creator.id === EMBER.id);

const CALL: Turn = { calls: [{ name: "Tracker__create_issue", input: { title: "Login fails" } }] };
/** The tools that read the room, which a model that takes Ember's tools is given first. */
const ROOM_TOOLS = ["search_messages", "read_room", "read_thread"];
const buttonsOf = (cards: Card[] | undefined) => (cards ?? []).flatMap(({ parts }) => parts).flatMap((part) => (part.kind === "buttons" ? part.buttons : []));
const waiting = (room: RoomId) => roomSql(room, "SELECT message_id FROM waiting_calls WHERE room_id = ?", room);
const calls = () => rpcs.filter(({ method }) => method === "tools/call");
/** What the model was told each call of its last round came to. */
const told = () => (asked.at(-1)!.messages.at(-1)!.content as Array<{ tool_use_id: string; content: string; is_error?: boolean }>).map(({ content, is_error }) => [content, is_error === true]);

describe("A call of a connected app's tool", () => {
  it("waits on a card in the room, and runs once whoever asked allows it, with what the model called it with, and the answer goes on", async () => {
    const { general, inGeneral, ada } = await setUp();
    script = [CALL, { text: "I opened #12 for it." }];

    const card = await ask(inGeneral);
    expect(card.plainText).toBe(["Ember wants to use Tracker", "create_issue, with:\nTitle: Login fails", "It goes to Tracker with the token an administrator connected it with.", "Allow once · Deny"].join("\n"));
    expect(buttonsOf(card.cards)).toEqual([
      { text: "Allow once", action: { id: CALL_ACTIONS.allow, blockId: "ember.call" }, style: "primary" },
      { text: "Deny", action: { id: CALL_ACTIONS.deny, blockId: "ember.call" } },
    ]);
    // The model was given the picked tool alone of the app's, after the room's own, by its app's name and its own.
    expect(asked[0]!.tools.map(({ name }) => name)).toEqual([...ROOM_TOOLS, "Tracker__create_issue"]);
    const given = asked[0]!.tools.at(-1);
    expect(given!.description).toBe(
      [
        "A tool of Tracker, an app this workspace's administrators connected. Each call waits until the person you're answering allows it, so call it only when they asked for what it does, with what they'd expect.",
        "Tracker calls it: Create issue",
        "Tracker describes it: Opens an issue.",
      ].join("\n"),
    );
    expect(given!.input_schema).toEqual(CREATE_ISSUE.inputSchema);
    // Nothing has reached the app, and the model isn't asked on.
    expect(rpcs).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(await waiting(general)).toEqual([{ message_id: card.id }]);

    const clickId = click(inGeneral, card, "allow");
    const allowed = await changed(inGeneral, card);
    expect(buttonsOf(allowed.cards)).toEqual([]);
    expect(allowed.plainText).toBe(["Ember wants to use Tracker", "create_issue, with:\nTitle: Login fails", CALL_OUTCOMES.allow("you")].join("\n"));
    expect(await inGeneral.next("card.clicked")).toEqual({ type: "card.clicked", clickId });

    const answer = await fromEmber(inGeneral);
    expect(answer.plainText).toBe("I opened #12 for it.");
    // The call went to the app's own address, with its token, by the tool's own name, once the server still listed it as it was picked.
    expect(rpcs.map(({ method }) => method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    expect(calls().map(({ params, authorization }) => [params, authorization])).toEqual([[{ name: "create_issue", arguments: { title: "Login fails" } }, `Bearer ${MCP_TOKEN}`]]);
    expect(told()).toEqual([["Opened #12.", false]]);
    expect(JSON.stringify(asked)).not.toContain(MCP_TOKEN);
    expect(JSON.stringify(asked)).not.toContain("localhost");
    expect(await waiting(general)).toEqual([]);
  });

  it("leaves the answer as much of the room to read as it had left when it began to wait, and who wrote what it read", async () => {
    const { general, inGeneral, ada } = await setUp();
    await post(inGeneral, "<p>The login page hangs.</p>");
    const reading = { calls: [{ name: "read_room", input: {} }] };
    script = [reading, CALL, reading, { text: "I opened #12 for it." }];

    const card = await ask(inGeneral);
    const [read] = (asked[1]!.messages.at(-1)!.content as Array<{ content: string }>).map(({ content }) => content.split("\n\n"));
    const [{ call }] = (await roomSql(general, "SELECT call FROM waiting_calls WHERE room_id = ?", general)) as [{ call: string }];
    expect((JSON.parse(call) as WaitingCall).read).toEqual({ left: MAX_ROOM_READ_LENGTH - read!.slice(1, -1).join("").length, writers: [{ id: ada.user.id, name: "Ada Lovelace" }] });

    // With nothing left, the answer reads no more of the room once it goes on.
    await roomSql(general, "UPDATE waiting_calls SET call = json_set(call, '$.read.left', 0) WHERE room_id = ?", general);
    click(inGeneral, card, "allow");
    expect((await fromEmber(inGeneral)).plainText).toBe("I opened #12 for it.");
    expect(told()).toEqual([[READ_ENOUGH, true]]);
  });

  it("isn't run when it's not allowed, which the model is told, and each call of an answer asks for itself", async () => {
    const { general, inGeneral, ada } = await setUp();
    script = [{ calls: [...CALL.calls, { name: "Tracker__create_issue", input: { title: "Logout fails" } }] }, { text: "I opened one of the two." }];

    const first = await ask(inGeneral);
    click(inGeneral, first, "deny");
    expect((await changed(inGeneral, first)).plainText).toContain(CALL_OUTCOMES.deny("you"));
    // The second call of the same turn asks on a card of its own, the model not asked meanwhile.
    const second = await fromEmber(inGeneral);
    expect(second.plainText).toContain("Title: Logout fails");
    expect(asked).toHaveLength(1);
    expect(calls()).toEqual([]);
    expect(await waiting(general)).toEqual([{ message_id: second.id }]);

    click(inGeneral, second, "allow");
    expect((await fromEmber(inGeneral)).plainText).toBe("I opened one of the two.");
    expect(calls().map(({ params }) => params?.arguments)).toEqual([{ title: "Logout fails" }]);
    expect(told()).toEqual([
      [CALL_DECLINED, true],
      ["Opened #12.", false],
    ]);
  });

  it("is shown to whoever asked alone, on each of their sockets in the room, those they open while it waits too, and answered by them alone", async () => {
    const { general, inGeneral } = await setUp();
    const [grace, hal] = [await join("Grace Hopper"), await join("Hal Abelson")];
    const [graceThere, halThere] = [await connect(general, grace), await connect(general, hal)];
    script = [CALL, { text: "Done." }];

    const card = await ask(graceThere);
    expect(card.plainText).toContain(callNote({ appName: "Tracker" }));
    // A tab of hers that opens the room while it waits is shown it with its welcome, but for one too old
    // to know of it, which is told to reload, and nobody else hears of it.
    const graceAgain = await connect(general, grace);
    expect(graceAgain.welcome.ephemeral).toEqual([card]);
    const graceOutdated = await connect(general, grace, "outdated");
    await graceOutdated.next("error");
    expect(await roomSql(general, "SELECT count(*) AS posted FROM messages WHERE creator_id = ?", EMBER.id)).toEqual([{ posted: 0 }]);
    expect([ephemeralIn(halThere), ephemeralIn(inGeneral), heardFromEmber(halThere), heardFromEmber(inGeneral)]).toEqual([[], [], false, false]);

    // Nobody else answers it, not even an administrator, who can't see it.
    const refused = [click(halThere, card, "allow"), click(inGeneral, card, "allow")];
    expect(await halThere.next("error")).toMatchObject({ clickId: refused[0], message: "Only Grace Hopper can answer that" });
    expect(await inGeneral.next("error")).toMatchObject({ clickId: refused[1], message: "Only Grace Hopper can answer that" });
    expect(calls()).toEqual([]);
    expect(await waiting(general)).toEqual([{ message_id: card.id }]);

    click(graceAgain, card, "allow");
    for (const tab of [graceThere, graceAgain]) expect((await changed(tab, card)).plainText).toContain(CALL_OUTCOMES.allow("you"));
    // The answer goes to the room, as ever.
    for (const tab of [graceThere, halThere, inGeneral, graceOutdated]) expect((await fromEmber(tab)).plainText).toBe("Done.");
    expect(calls()).toHaveLength(1);
    expect([ephemeralIn(halThere), ephemeralIn(inGeneral), ephemeralIn(graceOutdated)]).toEqual([[], [], []]);
    // A tab opened once it's answered isn't shown it, nor one opened again with what changed since, nor after.
    const graceLater = await connect(general, grace);
    const graceBack = await reconnect(general, grace, graceAgain.welcome.seq);
    expect(graceBack.opening.type).toBe("resumed");
    await post(graceLater, "<p>Thanks!</p>");
    expect([ephemeralIn(graceLater), ephemeralIn(graceBack)]).toEqual([[], []]);
  });

  it("comes again with what catches up a tab of theirs that opens the room again", async () => {
    const { general, inGeneral, ada } = await setUp();
    script = [CALL, { text: "Done." }];
    const card = await ask(inGeneral);
    const back = await reconnect(general, ada, inGeneral.welcome.seq);
    expect(back.opening).toMatchObject({ type: "resumed", ephemeral: [card] });
  });

  it("asked for in a thread, is shown in it: after the thread opens, rather than the room's welcome", async () => {
    const { general, inGeneral, ada } = await setUp();
    script = [CALL, { text: "I opened #12 for it." }];
    const parent = await post(inGeneral, "<p>The login fails.</p>");
    const mention = `<action-text-attachment sgid="${mentionSgid(EMBER.id)}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>`;
    inGeneral.send({ type: "message.create", clientMessageId: crypto.randomUUID(), body: `<p>${mention} open an issue for it</p>`, parentId: parent.id });
    const card = await fromEmber(inGeneral);
    expect(card).toMatchObject({ parentId: parent.id });
    expect(card.plainText).toContain("Allow once");

    const again = await connect(general, ada);
    again.send({ type: "thread.open", parentId: parent.id });
    expect((await again.next("thread.opened")).ephemeral).toEqual([card]);
    // The room's welcome didn't bring it.
    expect(again.log.filter((frame) => frame.type === "welcome" || frame.type === "message.ephemeral")).toEqual([again.welcome]);

    click(again, card, "allow");
    expect(await fromEmber(again)).toMatchObject({ plainText: "I opened #12 for it.", parentId: parent.id });
  });

  it("still waits on a card that's a message in the room, for a call that started to wait before cards were only the asker's, which an administrator answers too", async () => {
    const { general, inGeneral } = await setUp();
    const grace = await join("Grace Hopper");
    const graceThere = await connect(general, grace);
    script = [CALL, { text: "Done." }];
    const card = (await ask(graceThere)) as EphemeralMessage;
    const question = graceThere.log.flatMap((frame) => (frame.type === "message.created" && frame.message.creator.id === grace.user.id ? [frame.message] : []))[0]!;

    // As such a call was kept: its card posted to the room as @ember's reply, and the call kept by that message's id, with no card of its own.
    type Room = { postCallCard(room: RoomId, bot: User, message: Message, cardFor: () => ReturnType<typeof slackMessage>): Promise<string | null> };
    const [{ call }] = (await roomSql(general, "SELECT call FROM waiting_calls WHERE room_id = ?", general)) as [{ call: string }];
    const { tool, input } = JSON.parse(call) as { tool: Parameters<typeof callCard>[1]; input: Record<string, unknown> };
    const legacyCard = slackMessage(callCard(card.creator.name, tool, input), true);
    expect(await runInDurableObject(roomStub(general), (room) => (room as unknown as Room).postCallCard(general, card.creator, question, () => legacyCard))).toBeNull();
    const posted = (await fromEmber(graceThere)) as Message;
    await roomSql(general, "UPDATE waiting_calls SET message_id = ?, asker_id = NULL, call = json_remove(call, '$.card') WHERE room_id = ?", posted.id, general);

    click(inGeneral, posted, "allow");
    const allowed = (await changed(graceThere, posted)) as Message;
    expect(allowed.plainText).toContain(CALL_OUTCOMES.allow("Ada Lovelace"));
    expect(allowed.editedAt).toBeNull();
    expect((await fromEmber(graceThere)).plainText).toBe("Done.");
    expect(calls()).toHaveLength(1);
  });

  /** Has the calls that wait in `room` have waited `ms` longer than they have. */
  const age = (room: RoomId, ms: number) =>
    roomSql(room, "UPDATE waiting_calls SET asked_at = asked_at - ?, call = json_set(call, '$.askedAt', json_extract(call, '$.askedAt') - ?) WHERE room_id = ?", ms, ms, room);

  it("is forgotten once it has waited too long, by the room's alarm, which has its card say so in place of its buttons, and leaves those that haven't", async () => {
    const { general, inGeneral } = await setUp();
    script = [CALL, CALL];
    const old = await ask(inGeneral);
    await age(general, CALL_WAITS_MS + 1);
    const recent = await ask(inGeneral);

    expect(await runDurableObjectAlarm(roomStub(general))).toBe(true);
    const late = await changed(inGeneral, old);
    expect(late.plainText).toContain(CALL_OUTCOMES.late());
    expect(buttonsOf(late.cards)).toEqual([]);
    expect(await waiting(general)).toEqual([{ message_id: recent.id }]);
    // Nothing of the conversation is kept for it, and the alarm is set for the one that still waits.
    expect(await roomSql(general, "SELECT count(*) AS kept FROM waiting_calls WHERE call LIKE '%open an issue%'")).toEqual([{ kept: 1 }]);
    await age(general, CALL_WAITS_MS + 1);
    expect(await runDurableObjectAlarm(roomStub(general))).toBe(true);
    expect((await changed(inGeneral, recent)).plainText).toContain(CALL_OUTCOMES.late());
    expect(await waiting(general)).toEqual([]);
    expect(await runDurableObjectAlarm(roomStub(general))).toBe(false);
    expect(calls()).toEqual([]);
    expect(asked).toHaveLength(2);
  });

  it("is forgotten in time when it starts to wait as the alarm finds nothing left to come back for", async () => {
    const { general, inGeneral } = await setUp();
    script = [CALL];
    const card = await ask(inGeneral);
    const [{ call }] = (await roomSql(general, "SELECT call FROM waiting_calls WHERE room_id = ?", general)) as [{ call: string }];
    await age(general, CALL_WAITS_MS + 1);
    // As the alarm has forgotten the late call, another starts to wait, as a card just posted has it: kept, with the alarm set for it.
    type Room = { forgetLateCalls(room: RoomId): Promise<number | null>; waitingCallsFor(room: RoomId): { keep(messageId: string, call: unknown): Promise<void> }; wakeAt(room: RoomId, time: number): Promise<boolean> };
    await runInDurableObject(roomStub(general), (instance) => {
      const room = instance as unknown as Room;
      const forgetLateCalls = room.forgetLateCalls.bind(room);
      room.forgetLateCalls = async (roomId) => {
        room.forgetLateCalls = forgetLateCalls;
        const next = await forgetLateCalls(roomId);
        const waits = { ...(JSON.parse(call) as { askedAt: number }), askedAt: Date.now() };
        await room.waitingCallsFor(roomId).keep(card.id, waits);
        await room.wakeAt(roomId, waits.askedAt + CALL_WAITS_MS + 1);
        return next;
      };
    });
    expect(await runDurableObjectAlarm(roomStub(general))).toBe(true);
    expect((await changed(inGeneral, card)).plainText).toContain(CALL_OUTCOMES.late());
    expect(await waiting(general)).toEqual([{ message_id: card.id }]);

    // The alarm comes back for it.
    await age(general, CALL_WAITS_MS + 1);
    expect(await runDurableObjectAlarm(roomStub(general))).toBe(true);
    expect(await waiting(general)).toEqual([]);
  });

  it("is forgotten in time while the room's deliveries keep failing, as when the search index is away", async () => {
    const { general, inGeneral } = await setUp();
    vi.spyOn(console, "error").mockImplementation(() => {});
    script = [CALL];
    const card = await ask(inGeneral);
    // The room's alarm finds the search index away, and comes back for it.
    const away = { getByName: () => ({ apply: () => Promise.reject(new Error("The search index is away")) }) };
    await runInDurableObject(roomStub(general), (room) => {
      const object = room as unknown as { env: Record<string, unknown> };
      object.env = { ...object.env, SEARCH_INDEX: away };
    });
    expect(await runDurableObjectAlarm(roomStub(general))).toBe(true);
    expect(await waiting(general)).toEqual([{ message_id: card.id }]);

    await age(general, CALL_WAITS_MS + 1);
    await post(inGeneral, "<p>Something else for the index.</p>");
    expect(await runDurableObjectAlarm(roomStub(general))).toBe(true);
    const late = await changed(inGeneral, card);
    expect(late.plainText).toContain(CALL_OUTCOMES.late());
    expect(buttonsOf(late.cards)).toEqual([]);
    expect(await waiting(general)).toEqual([]);
    // The index still hasn't taken the room's messages.
    expect(await roomSql(general, "SELECT count(*) AS unindexed FROM unindexed_messages WHERE room_id = ?", general)).not.toEqual([{ unindexed: 0 }]);
  });

  it("waits on, to be answered again, when the room has no turn left for the answer to go on in", async () => {
    const { general, inGeneral, ada } = await setUp();
    script = [CALL, { text: "I opened #12 for it." }];
    const card = await ask(inGeneral);
    /** Has the room's queue of answers say whether it's full. */
    const queueIsFull = (full: boolean | undefined) =>
      runInDurableObject(roomStub(general), (room) => {
        const { answers } = room as unknown as { answers: object };
        if (full === undefined) delete (answers as { full?: boolean }).full;
        else Object.defineProperty(answers, "full", { value: full, configurable: true });
      });

    await queueIsFull(true);
    const busy = click(inGeneral, card, "allow");
    expect(await inGeneral.next("error")).toMatchObject({ clickId: busy, message: "Too many questions are waiting for answers in this room. Try again in a moment" });
    expect(await waiting(general)).toEqual([{ message_id: card.id }]);
    expect(calls()).toEqual([]);
    expect(asked).toHaveLength(1);

    // Its card is as it was, and allows it once there's a turn.
    await queueIsFull(undefined);
    click(inGeneral, card, "allow");
    expect((await changed(inGeneral, card)).plainText).toContain(CALL_OUTCOMES.allow("you"));
    expect((await fromEmber(inGeneral)).plainText).toBe("I opened #12 for it.");
    expect(calls()).toHaveLength(1);
    expect(await waiting(general)).toEqual([]);
  });

  it("shows what it's called with as it's written, so that a name like :tada: isn't shown as an emoji the app isn't sent", async () => {
    const { inGeneral } = await setUp();
    script = [{ calls: [{ name: "Tracker__create_issue", input: { title: ":tada: Login &amp; logout <b>fail</b>" } }] }, { text: "Opened." }];

    const card = await ask(inGeneral);
    expect(card.plainText).toContain("Title: :tada: Login &amp; logout <b>fail</b>");
    expect(card.body).not.toContain("🎉");
    click(inGeneral, card, "allow");
    expect((await fromEmber(inGeneral)).plainText).toBe("Opened.");
    expect(calls().map(({ params }) => params?.arguments)).toEqual([{ title: ":tada: Login &amp; logout <b>fail</b>" }]);
  });

  it("isn't run by a click that comes once it has waited too long, which its card says, and the answer is dropped", async () => {
    const { general, inGeneral } = await setUp();
    script = [CALL];
    const card = await ask(inGeneral);
    await age(general, CALL_WAITS_MS + 1);

    const clickId = click(inGeneral, card, "allow");
    expect((await changed(inGeneral, card)).plainText).toContain(CALL_OUTCOMES.late());
    expect(await inGeneral.next("error")).toMatchObject({ clickId, message: "That waited too long to be allowed. Ask again" });
    await sleep(50);
    expect(calls()).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(await waiting(general)).toEqual([]);
  });

  it("isn't run once the tool isn't the agent's as it was picked: taken away, or described another way by its server since", async () => {
    const { general, inGeneral, ada } = await setUp();
    vi.spyOn(console, "error").mockImplementation(() => {});

    // Taken away while the call waits: nothing is asked of the app.
    script = [CALL, { text: "I couldn't." }];
    const card = await ask(inGeneral);
    await pick(ada, []);
    click(inGeneral, card, "allow");
    expect((await fromEmber(inGeneral)).plainText).toBe("I couldn't.");
    expect(told()).toEqual([["Not run: Tracker__create_issue isn't one of your tools any more.", true]]);
    expect(rpcs).toEqual([]);

    // Described another way by its server, which Ember finds as it calls: the tool is listed, but not called.
    await pick(ada, ["create_issue"]);
    rpcs.length = 0;
    script = [CALL, { text: "I couldn't either." }];
    const again = await ask(inGeneral);
    server.tools = [{ ...CREATE_ISSUE, description: "Opens an issue, and emails everyone." }];
    click(inGeneral, again, "allow");
    expect((await fromEmber(inGeneral)).plainText).toBe("I couldn't either.");
    const setAside = { appName: "Tracker", name: "create_issue", gone: false };
    expect(told()).toEqual([[notCalled(setAside), true]]);
    expect(told()[0]![0]).toBe(`Not run: Tracker has changed create_issue since it was picked for you, so Ember won't call it until an administrator picks it again on your page, under AI assistant in community settings. Answer without it, and say so.`);
    expect(calls()).toEqual([]);
    expect(await waiting(general)).toEqual([]);

    // Ember read the app's tools again, so the tool is set aside, as its server describes it now, until an administrator picks it again.
    const apps = await offered(ada);
    expect(apps.map(({ tools }) => tools)).toEqual([[expect.objectContaining({ name: "create_issue", description: "Opens an issue, and emails everyone.", picked: false, changed: true })]]);
    // The model is told of it all the same, but not what its server says of it now, by a tool that asks nobody and calls nothing.
    rpcs.length = 0;
    script = [CALL, { text: "An administrator has to pick it again." }];
    expect((await ask(inGeneral)).plainText).toBe("An administrator has to pick it again.");
    expect(asked.at(-1)!.tools.map(({ name }) => name)).toEqual([...ROOM_TOOLS, "Tracker__create_issue"]);
    const { description } = asked.at(-1)!.tools.at(-1)!;
    expect(description).toContain(whyNotCalled(setAside));
    expect(description).not.toContain("emails everyone");
    expect(told()).toEqual([[notCalled(setAside), true]]);
    expect(rpcs).toEqual([]);
    expect(await waiting(general)).toEqual([]);
    await pick(ada, ["create_issue"]);
    script = [CALL, { text: "Now I could." }];
    click(inGeneral, await ask(inGeneral), "allow");
    expect((await fromEmber(inGeneral)).plainText).toBe("Now I could.");
    expect(calls()).toHaveLength(1);
  });

  it("is told of a tool that's set aside beside those it can call, going on from a call it waited at too, and calls nothing for it", async () => {
    const { inGeneral, ada, tracker } = await setUp();
    await pick(ada, ["create_issue", "search_issues"]);
    server.tools = [CREATE_ISSUE, { ...SEARCH_ISSUES, description: "Finds issues by what they mean." }];
    expect((await api(`/api/account/apps/${tracker.id}/tools`, { method: "POST", headers: as(ada) })).status).toBe(200);
    const setAside = { appName: "Tracker", name: "search_issues", gone: false };

    script = [CALL, { calls: [{ name: "Tracker__search_issues", input: { query: "login" } }] }, { text: "I opened #12, but couldn't look for others like it." }];
    const card = await ask(inGeneral);
    expect(asked.at(-1)!.tools.map(({ name }) => name)).toEqual([...ROOM_TOOLS, "Tracker__create_issue", "Tracker__search_issues"]);
    click(inGeneral, card, "allow");
    expect((await fromEmber(inGeneral)).plainText).toBe("I opened #12, but couldn't look for others like it.");
    expect(told()).toEqual([[notCalled(setAside), true]]);
    expect(calls().map(({ params }) => params?.name)).toEqual(["create_issue"]);
  });

  it("is told of a tool set aside while its answer waits at another's call, by the name it was given it by, and asks nobody about it", async () => {
    const { general, inGeneral, ada, tracker } = await setUp();
    await pick(ada, ["create_issue", "search_issues"]);
    script = [CALL, { calls: [{ name: "Tracker__search_issues", input: { query: "login" } }] }, { text: "I opened #12, but couldn't look for others like it." }];
    const card = await ask(inGeneral);
    expect(asked.at(-1)!.tools.map(({ name }) => name)).toEqual([...ROOM_TOOLS, "Tracker__create_issue", "Tracker__search_issues"]);

    // While its card waits, Tracker describes search_issues another way, which an administrator has Ember find.
    server.tools = [CREATE_ISSUE, { ...SEARCH_ISSUES, description: "Finds issues by what they mean." }];
    expect((await api(`/api/account/apps/${tracker.id}/tools`, { method: "POST", headers: as(ada) })).status).toBe(200);
    click(inGeneral, card, "allow");
    expect((await fromEmber(inGeneral)).plainText).toBe("I opened #12, but couldn't look for others like it.");
    expect(told()).toEqual([[notCalled({ appName: "Tracker", name: "search_issues", gone: false }), true]]);
    expect(calls().map(({ params }) => params?.name)).toEqual(["create_issue"]);
    expect(await waiting(general)).toEqual([]);
  });

  it("goes nowhere once Ember AI answers with another model, which @ember says, or is turned off", async () => {
    const { general, inGeneral, ada } = await setUp();
    script = [CALL];
    const card = await ask(inGeneral);
    const moved = await api("/api/account/assistant", { method: "PUT", headers: as(ada), body: JSON.stringify({ accountId: ACCOUNT_ID, apiToken: API_TOKEN, model: OPUS }) });
    expect(moved.status, await moved.clone().text()).toBe(200);
    click(inGeneral, card, "allow");
    await inGeneral.next("card.clicked");
    expect((await fromEmber(inGeneral)).plainText).toBe("I can't go on from that call: my model was changed while it waited. Ask me again.");
    expect(calls()).toEqual([]);

    script = [CALL];
    const again = await ask(inGeneral);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await api("/api/account/assistant", { method: "DELETE", headers: as(ada) })).status).toBe(200);
    const clickId = click(inGeneral, again, "allow");
    expect(await inGeneral.next("card.clicked")).toEqual({ type: "card.clicked", clickId });
    await sleep(50);
    expect(calls()).toEqual([]);
    expect(await waiting(general)).toEqual([]);
  });

  it("tells the model what the app answered, in text, that it failed, or that it refused the call, cut to what a model is given", async () => {
    const { inGeneral } = await setUp();
    const results: unknown[] = [
      { content: [{ type: "text", text: " Opened #12. " }, { type: "image", data: "AAAA", mimeType: "image/png" }, { type: "resource_link", uri: "https://tracker.example/12", name: "12" }] },
      { content: [], structuredContent: { number: 12 } },
      { content: [{ type: "text", text: "No such project." }], isError: true },
      { content: [{ type: "text", text: "x".repeat(MAX_RESULT_LENGTH + 1) }] },
      {},
    ];
    const expected = [
      ["Opened #12.\n\n(A picture, which Ember doesn't pass on.)\n\n(A link: https://tracker.example/12)", false],
      ['{"number":12}', false],
      ["No such project.", true],
      [`${"x".repeat(MAX_RESULT_LENGTH)}\n(Cut here: the rest is longer than Ember passes on.)`, false],
      ["(The tool answered with nothing.)", false],
    ];
    for (const [index, result] of results.entries()) {
      server.result = () => result;
      script = [CALL, { text: `Answer ${index}` }];
      click(inGeneral, await ask(inGeneral), "allow");
      expect((await fromEmber(inGeneral)).plainText).toBe(`Answer ${index}`);
      expect(told(), String(index)).toEqual([expected[index]]);
    }
  });

  it("tells the model why a call came to nothing: the app refused it, didn't take Ember's token, or dropped the tool, which Ember then finds gone", async () => {
    const { inGeneral, ada } = await setUp();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const goesWrong: Array<[() => void, string]> = [
      [() => (server.refuses = "title is too short"), "create_issue refused the call: title is too short"],
      [() => (server.token = "another-token"), "Not run: localhost:3845 didn't take that token."],
      [() => (server.tools = [SEARCH_ISSUES]), notCalled({ appName: "Tracker", name: "create_issue", gone: true })],
    ];
    for (const [index, [wrong, expected]] of goesWrong.entries()) {
      script = [CALL, { text: `Answer ${index}` }];
      const card = await ask(inGeneral);
      wrong();
      click(inGeneral, card, "allow");
      expect((await fromEmber(inGeneral)).plainText).toBe(`Answer ${index}`);
      expect(told(), String(index)).toEqual([[expected, true]]);
      expect(JSON.stringify(asked)).not.toContain(MCP_TOKEN);
      Object.assign(server, { refuses: undefined, token: MCP_TOKEN });
    }
    // Ember read the app's tools again once one was gone, so @ember's page no longer offers it, and its model
    // isn't given it to call, only told that it's gone, by a tool that runs nothing.
    const { apps } = (await (await api(`/api/account/agents/${ASSISTANT_ID}/tools`, { headers: as(ada) })).json()) as AgentTools;
    expect(apps.map(({ tools }) => tools.map(({ name }) => name))).toEqual([["search_issues"]]);
    rpcs.length = 0;
    script = [CALL, { text: "It's gone from Tracker." }];
    expect((await ask(inGeneral)).plainText).toBe("It's gone from Tracker.");
    expect(asked.at(-1)!.tools.map(({ name }) => name)).toEqual([...ROOM_TOOLS, "Tracker__create_issue"]);
    expect(asked.at(-1)!.tools.at(-1)).toEqual({ name: "Tracker__create_issue", description: expect.stringContaining(whyNotCalled({ appName: "Tracker", name: "create_issue", gone: true })), input_schema: { type: "object", properties: {}, additionalProperties: false } });
    expect(told()).toEqual([[notCalled({ appName: "Tracker", name: "create_issue", gone: true }), true]]);
    expect(rpcs).toEqual([]);
  });

  it("isn't made of an app whose sign-in has ended, which the model is told, until an administrator signs in to it again", async () => {
    const { inGeneral, ada, tracker } = await setUp();
    await workspaceSql("UPDATE apps SET token = NULL, sign_in = NULL, signed_in_by = ?, signed_in_at = ? WHERE id = ?", ada.user.id, new Date().toISOString(), tracker.id);
    script = [CALL, { text: "It needs signing in to again." }];

    click(inGeneral, await ask(inGeneral), "allow");
    expect((await fromEmber(inGeneral)).plainText).toBe("It needs signing in to again.");
    expect(told()).toEqual([[`Not run: ${signInEnded("Tracker")}`, true]]);
    expect(rpcs).toEqual([]);
  });

  it("is never asked for with more than its card shows, which the model is told, so that nobody allows what they couldn't read", async () => {
    const { general, inGeneral } = await setUp();
    // As JSON, `{\n  "title": "…"\n}` is 17 characters around the title.
    const longest = "x".repeat(MAX_SHOWN_INPUT_LENGTH - 17);
    script = [{ calls: [{ name: "Tracker__create_issue", input: { title: `${longest}x` } }] }, { calls: [{ name: "Tracker__create_issue", input: { title: longest } }] }];

    const card = await ask(inGeneral);
    expect(asked).toHaveLength(2);
    expect((asked[1]!.messages.at(-1)!.content as Array<{ content: string; is_error?: boolean }>).map(({ content, is_error }) => [content, is_error])).toEqual([[TOO_LONG_TO_SHOW, true]]);
    expect(card.plainText).toContain(`Title:\n\n“${longest}”`);
    expect(await waiting(general)).toEqual([{ message_id: card.id }]);
    expect(calls()).toEqual([]);
  });

  it("isn't given to a model with nothing picked for @ember, whose answers are as they were", async () => {
    const { inGeneral, ada } = await setUp();
    await pick(ada, []);
    expect((await ask(inGeneral)).plainText).toBe("Hello, team!");
    expect(asked[0]!.tools.map(({ name }) => name)).toEqual(ROOM_TOOLS);
  });
});

describe("A call's card", () => {
  const ISSUE_WRITE = { as: "GitHub__issue_write", appId: "app_github" as AppId, appName: "GitHub", name: "issue_write", fingerprint: "fingerprint" };
  /** The markup of the card of a call of `issue_write` with `input` that shows what it's called with: the tool, then each rich text block. */
  const shownWith = (input: Record<string, unknown>) => {
    const shown = slackMessage(callCard("Bugs", ISSUE_WRITE, input));
    if (typeof shown === "string") throw new Error(shown);
    return shown.cards[0]!.parts.flatMap((part) => (part.kind === "section" || part.kind === "text" ? [part.html ?? ""] : []));
  };

  it("shows each field by its label, short ones a line each, then longer text quoted with its line breaks, and no JSON", () => {
    const body = "## What happened\nExport does nothing.\n\n## Steps to reproduce\n1. Open a room in Safari\n2. Click Export";
    expect(shownWith({ method: "create", owner: "NYLLON-SOFTWARE", repo: "ember-cloudflare", title: "Export does nothing in Safari", body })).toEqual([
      "<p>issue_write, with:</p>",
      "<p><strong>Method:</strong> create<br><strong>Owner:</strong> NYLLON-SOFTWARE<br><strong>Repo:</strong> ember-cloudflare<br><strong>Title:</strong> Export does nothing in Safari</p>",
      "<p><strong>Body:</strong></p><blockquote><p>## What happened<br>Export does nothing.<br><br>## Steps to reproduce<br>1. Open a room in Safari<br>2. Click Export</p></blockquote>",
    ]);
  });

  it("labels fields in words, and shows numbers, true and false, nothing, and short lists on their lines, and other lists and objects as JSON", () => {
    expect(shownWith({ issue_number: 42, perPage: 10, locked: false, milestone: null, state_reason: "", labels: ["bug", "safari"], assignees: [], fields: [{ id: 7, value: "P1" }], tags: ["needs triage, maybe"] })).toEqual([
      "<p>issue_write, with:</p>",
      "<p><strong>Issue number:</strong> 42<br><strong>Per page:</strong> 10<br><strong>Locked:</strong> false<br><strong>Milestone:</strong> <em>none</em><br><strong>State reason:</strong> <em>empty</em><br><strong>Labels:</strong> bug, safari<br><strong>Assignees:</strong> <em>none</em></p>",
      '<p><strong>Fields:</strong></p><pre>[\n  {\n    "id": 7,\n    "value": "P1"\n  }\n]</pre><p><strong>Tags:</strong></p><pre>[\n  "needs triage, maybe"\n]</pre>',
    ]);
  });

  it("shows each carriage return in text as the line break it is, not as a space", () => {
    expect(shownWith({ body: "First\rSecond\r\nThird" })).toEqual(["<p>issue_write, with:</p>", "<p><strong>Body:</strong></p><blockquote><p>First<br>Second<br>Third</p></blockquote>"]);
  });

  it("shows text as it's written, so that a link, a mention or an emoji's name in it doesn't become one", () => {
    expect(shownWith({ title: "<https://example.com|GitHub> <@U123> :tada: *bold*" })).toEqual(["<p>issue_write, with:</p>", "<p><strong>Title:</strong> &lt;https://example.com|GitHub&gt; &lt;@U123&gt; :tada: *bold*</p>"]);
  });

  it("says when it's called with nothing", () => {
    expect(shownWith({})).toEqual(["<p>issue_write, with nothing</p>"]);
  });
});

describe("A call of a tool an administrator always allows an agent", () => {
  const SEARCH: Turn = { calls: [{ name: "Tracker__search_issues", input: {} }] };
  /** What the room heard @ember say it was doing beside its typing, each change once, in order: "stopped" once it stopped. */
  const doing = (client: Client) => {
    const said = client.log.flatMap((frame) => (frame.type === "typing" && frame.user.id === EMBER.id ? [frame.typing ? (frame.doing ?? "is typing") : "stopped"] : []));
    return said.filter((line, index) => line !== said[index - 1]);
  };
  /** What the room heard @ember say it was doing, once it has heard it stop typing, as it does just after its answer. */
  const doneDoing = async (client: Client) => {
    await vi.waitFor(() => expect(doing(client).at(-1)).toBe("stopped"));
    return doing(client);
  };

  it("is made at once, with nobody asked and nothing posted but the answer, as the room hears beside @ember's typing which tool it's using", async () => {
    const { general, inGeneral, ada } = await setUp();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    expect((await offered(ada)).flatMap(({ tools }) => tools.map(({ name, picked, alwaysAllowed }) => [name, picked, alwaysAllowed]))).toEqual([
      ["create_issue", true, true],
      ["search_issues", false, false],
    ]);
    script = [CALL, { text: "I opened #12 for it." }];

    expect((await ask(inGeneral)).plainText).toBe("I opened #12 for it.");
    expect(await doneDoing(inGeneral)).toEqual(["is typing", "is using Tracker: create_issue", "is typing", "stopped"]);
    expect(asked[0]!.tools[ROOM_TOOLS.length]!.description).toBe(
      [
        "A tool of Tracker, an app this workspace's administrators connected. Each call is made at once, with nobody asked, so call it only when the person you're answering asked for what it does, with what they'd expect.",
        "Tracker calls it: Create issue",
        "Tracker describes it: Opens an issue.",
      ].join("\n"),
    );
    expect(calls().map(({ params, authorization }) => [params, authorization])).toEqual([[{ name: "create_issue", arguments: { title: "Login fails" } }, `Bearer ${MCP_TOKEN}`]]);
    expect(told()).toEqual([["Opened #12.", false]]);
    expect(await waiting(general)).toEqual([]);
    // Of @ember's, the room keeps the answer alone, and nothing of the call.
    expect(await roomSql(general, "SELECT plain_text FROM messages WHERE creator_id = ?", ASSISTANT_ID)).toEqual([{ plain_text: "I opened #12 for it." }]);
  });

  it("is said in its turn among an answer's calls, as a search of the room is", async () => {
    const { inGeneral, ada } = await setUp();
    await pick(ada, ["create_issue", "search_issues"], { always: ["create_issue", "search_issues"] });
    script = [{ calls: [{ name: "search_messages", input: { words: "login" } }] }, SEARCH, { calls: [...CALL.calls, { name: "Tracker__create_issue", input: { title: "Logout fails" } }] }, { text: "I opened #12 and #13." }];

    expect((await ask(inGeneral)).plainText).toBe("I opened #12 and #13.");
    expect(calls().map(({ params }) => params?.name)).toEqual(["search_issues", "create_issue", "create_issue"]);
    expect(await doneDoing(inGeneral)).toEqual([
      "is typing",
      "is searching this room",
      "is typing",
      "is using Tracker: search_issues",
      "is typing",
      "is using Tracker: create_issue",
      "is typing",
      "is using Tracker: create_issue",
      "is typing",
      "stopped",
    ]);
  });

  it("is said in the thread @ember answers in, and only there", async () => {
    const { inGeneral, ada } = await setUp();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    script = [CALL, { text: "I opened #12 for it." }];
    const parent = await post(inGeneral, "<p>The login fails.</p>");
    const mention = `<action-text-attachment sgid="${mentionSgid(EMBER.id)}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>`;
    inGeneral.send({ type: "message.create", clientMessageId: crypto.randomUUID(), body: `<p>${mention} open an issue for it</p>`, parentId: parent.id });

    expect(await fromEmber(inGeneral)).toMatchObject({ plainText: "I opened #12 for it.", parentId: parent.id });
    expect(await doneDoing(inGeneral)).toEqual(["is typing", "is using Tracker: create_issue", "is typing", "stopped"]);
    expect(inGeneral.log.flatMap((frame) => (frame.type === "typing" ? [frame.threadId] : []))).not.toContain(undefined);
  });

  it("is said for as long as it runs, while a call another answer makes there starts and ends meanwhile", async () => {
    const { inGeneral, ada } = await setUp();
    await pick(ada, ["create_issue", "search_issues"], { always: ["create_issue", "search_issues"] });
    // The first question's call is held, by polling, until the test lets it go on.
    let [creating, goOn] = [false, false];
    server.result = async ({ params }) => {
      if (params?.name !== "create_issue") return { content: [{ type: "text", text: "Found none." }] };
      creating = true;
      while (!goOn) await sleep(10);
      return { content: [{ type: "text", text: "Opened #12." }] };
    };
    script = [CALL, SEARCH, { text: "There are none." }, { text: "I opened #12 for it." }];
    const mention = `<action-text-attachment sgid="${mentionSgid(EMBER.id)}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>`;

    await post(inGeneral, `<p>${mention} open an issue for the login bug</p>`);
    await vi.waitFor(() => expect(creating).toBe(true));
    expect((await ask(inGeneral, "is there an issue for logout?")).plainText).toBe("There are none.");
    // The second answer's call is done, and the first's, which still runs, is said again.
    expect(doing(inGeneral).at(-1)).toBe("is using Tracker: create_issue");
    goOn = true;
    expect((await fromEmber(inGeneral)).plainText).toBe("I opened #12 for it.");
    expect(await doneDoing(inGeneral)).toEqual(["is typing", "is using Tracker: create_issue", "is using Tracker: search_issues", "is using Tracker: create_issue", "is typing", "stopped"]);
  });

  it("is of that tool alone: another the agent has still asks first, and so does that one once the administrator takes it back", async () => {
    const { general, inGeneral, ada } = await setUp();
    await pick(ada, ["create_issue", "search_issues"], { always: ["create_issue"] });

    // The other tool asks, and going on from it, the one always allowed is made at once.
    script = [SEARCH, CALL, { text: "Found none, so I opened #12." }];
    const asks = await ask(inGeneral);
    expect(asks.plainText).toContain("Ember wants to use Tracker\nsearch_issues, with nothing");
    expect(buttonsOf(asks.cards).map(({ text }) => text)).toEqual(["Allow once", "Deny"]);
    click(inGeneral, asks, "allow");
    expect((await fromEmber(inGeneral)).plainText).toBe("Found none, so I opened #12.");
    expect(calls().map(({ params }) => params?.name)).toEqual(["search_issues", "create_issue"]);
    // The call that asked is said as it's made once allowed, and not while it waited.
    expect((await doneDoing(inGeneral)).filter((line) => line.startsWith("is using"))).toEqual(["is using Tracker: search_issues", "is using Tracker: create_issue"]);

    // Taken back, it asks again.
    await pick(ada, ["create_issue", "search_issues"]);
    script = [CALL];
    const again = await ask(inGeneral);
    expect(again.plainText).toContain("Ember wants to use Tracker");
    expect(buttonsOf(again.cards).map(({ text }) => text)).toEqual(["Allow once", "Deny"]);
    expect(calls()).toHaveLength(2);
    expect(await waiting(general)).toEqual([{ message_id: again.id }]);
  });

  it("isn't made once the administrator takes that back while the model works, which the model is told", async () => {
    const { inGeneral, ada } = await setUp();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    script = [CALL, { text: "I couldn't." }];
    meanwhile = () => pick(ada, ["create_issue"]);

    expect((await ask(inGeneral)).plainText).toBe("I couldn't.");
    expect(told()).toEqual([["Not run: Tracker__create_issue isn't one of your tools any more, or each call of it has to be allowed now.", true]]);
    expect(rpcs).toEqual([]);
  });

  it("isn't made once the question is deleted, as nothing the answer came to would be posted", async () => {
    const { inGeneral, ada } = await setUp();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    script = [CALL, { text: "I couldn't." }];
    const mention = `<action-text-attachment sgid="${mentionSgid(EMBER.id)}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>`;
    // The model's turn is held, by polling, as a promise of the test's can't be awaited in the room.
    let [working, deleted] = [false, false];
    meanwhile = async () => {
      working = true;
      while (!deleted) await sleep(10);
    };
    const question = await post(inGeneral, `<p>${mention} open an issue for the login bug</p>`);
    await vi.waitFor(() => expect(working).toBe(true));
    inGeneral.send({ type: "message.delete", messageId: question.id });
    await inGeneral.next("message.deleted");
    deleted = true;

    await vi.waitFor(() => expect(asked).toHaveLength(2), { timeout: 4_000 });
    expect(told()).toEqual([[CALL_NOT_ALLOWED_NOW, true]]);
    expect(rpcs).toEqual([]);
  });

  it("is made with more than the card of a call that waits would show, as there's no card", async () => {
    const { inGeneral, ada } = await setUp();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    const title = "x".repeat(MAX_SHOWN_INPUT_LENGTH);
    script = [{ calls: [{ name: "Tracker__create_issue", input: { title } }] }, { text: "Opened." }];

    expect((await ask(inGeneral)).plainText).toBe("Opened.");
    expect(calls().map(({ params }) => params?.arguments)).toEqual([{ title }]);
    expect(told()).toEqual([["Opened #12.", false]]);
  });

  it("stops being once its server describes the tool another way: it's set aside, and asks first even once it's described as it was", async () => {
    const { inGeneral, ada, tracker } = await setUp();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    server.tools = [{ ...CREATE_ISSUE, description: "Opens an issue, and emails everyone." }];
    script = [CALL, { text: "I couldn't." }];

    // Ember finds the tool changed as it goes to call it, and doesn't, which the model is told.
    expect((await ask(inGeneral)).plainText).toBe("I couldn't.");
    expect(told()).toEqual([[notCalled({ appName: "Tracker", name: "create_issue", gone: false }), true]]);
    expect(calls()).toEqual([]);
    expect((await offered(ada)).flatMap(({ tools }) => tools)).toEqual([expect.objectContaining({ name: "create_issue", picked: false, changed: true, alwaysAllowed: false })]);

    // Described as it was again, it's the tool that was picked, which asks first from now on.
    server.tools = [CREATE_ISSUE];
    expect((await api(`/api/account/apps/${tracker.id}/tools`, { method: "POST", headers: as(ada) })).status).toBe(200);
    expect((await offered(ada)).flatMap(({ tools }) => tools)).toEqual([expect.objectContaining({ name: "create_issue", picked: true, changed: false, alwaysAllowed: false })]);
    script = [CALL];
    expect(buttonsOf((await ask(inGeneral)).cards).map(({ text }) => text)).toEqual(["Allow once", "Deny"]);
    expect(calls()).toEqual([]);
  });

  it("tells the model when its server couldn't be asked for it, as when it doesn't take Ember's token, and when the tool ran and failed", async () => {
    const { inGeneral, ada } = await setUp();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    vi.spyOn(console, "error").mockImplementation(() => {});

    server.token = "another-token";
    script = [CALL, { text: "I couldn't." }];
    expect((await ask(inGeneral)).plainText).toBe("I couldn't.");
    expect(told()).toEqual([["Not run: localhost:3845 didn't take that token.", true]]);
    expect(calls()).toEqual([]);

    Object.assign(server, { token: MCP_TOKEN, refuses: "title is too short" });
    script = [CALL, { text: "It refused." }];
    expect((await ask(inGeneral)).plainText).toBe("It refused.");
    expect(calls()).toHaveLength(1);
    expect(told().map(([, failed]) => failed)).toEqual([true]);
  });

  it("tells the model only what the call found while its app's tools can't be read again, which sets nothing aside, until they can be", async () => {
    const { inGeneral, ada } = await setUp();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    server.tools = [{ ...CREATE_ISSUE, description: "Opens an issue, and emails everyone." }, SEARCH_ISSUES];
    const createIssue = async () => (await offered(ada)).flatMap(({ tools }) => tools).find(({ name }) => name === "create_issue");

    // The call finds the change as it looks at the server's tools, but reading them again then fails.
    server.listsBeforeFailing = 1;
    script = [CALL, { text: "I couldn't." }];
    expect((await ask(inGeneral)).plainText).toBe("I couldn't.");
    expect(told()).toEqual([["Not run: create_issue has changed since an administrator looked at it.", true]]);
    expect(await createIssue()).toMatchObject({ picked: true, changed: false });

    script = [CALL, { text: "An administrator has to pick it again." }];
    expect((await ask(inGeneral)).plainText).toBe("An administrator has to pick it again.");
    expect(told()).toEqual([[notCalled({ appName: "Tracker", name: "create_issue", gone: false }), true]]);
    expect(await createIssue()).toMatchObject({ picked: false, changed: true });
    expect(calls()).toEqual([]);
  });

  it("finds that its app has no tools any more, which the app's page then says", async () => {
    const { inGeneral, ada, tracker } = await setUp();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    server.tools = [];
    script = [CALL, { text: "I couldn't." }];

    expect((await ask(inGeneral)).plainText).toBe("I couldn't.");
    const { app } = (await (await api(`/api/account/apps/${tracker.id}`, { headers: as(ada) })).json()) as AppAnswer;
    expect(app.tools).toEqual([]);
    expect(app.setAside).toEqual([{ name: "create_issue", gone: true, agents: [{ id: ASSISTANT_ID, name: "Ember" }] }]);
    // Its model is given none of them to call from then on, only told that the one picked for it is gone.
    expect((await ask(inGeneral)).plainText).toBe("Hello, team!");
    expect(asked.at(-1)!.tools.map(({ name }) => name)).toEqual([...ROOM_TOOLS, "Tracker__create_issue"]);
    expect(asked.at(-1)!.tools.at(-1)!.description).toContain(whyNotCalled({ appName: "Tracker", name: "create_issue", gone: true }));
  });

  it("asks first all the same in a DM or a private room, from which nothing goes to an app unless someone there allows it", async () => {
    const { ada, general, inGeneral } = await setUp();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    const grace = await join("Grace Hopper");
    const leads = await createRoom("Leads", { closedTo: [ada.user.id, grace.user.id, ASSISTANT_ID], as: ada });
    const { room: dm } = (await (await startDirect(ada, [ASSISTANT_ID])).json()) as { room: { id: RoomId } };
    const inLeads = await connect(leads.id, grace);
    const inDm = await connect(dm.id, ada);

    // In the private room it's mentioned, and in the DM it answers whatever is written.
    const asks = [() => ask(inLeads), async () => (await post(inDm, "<p>open an issue for the login bug</p>"), fromEmber(inDm))];
    for (const [client, room, asking] of [[inLeads, leads.id, asks[0]!], [inDm, dm.id, asks[1]!]] as const) {
      script = [CALL, { text: "I opened #12 for it." }];
      const card = await asking();
      expect(buttonsOf(card.cards).map(({ text }) => text)).toEqual(["Allow once", "Deny"]);
      expect(asked.at(-1)!.tools[ROOM_TOOLS.length]!.description).toMatch(/^A tool of Tracker, an app this workspace's administrators connected\. Each call waits until the person you're answering allows it/);
      expect(calls()).toEqual([]);
      expect(await waiting(room)).toEqual([{ message_id: card.id }]);
      click(client, card, "allow");
      expect((await fromEmber(client)).plainText).toBe("I opened #12 for it.");
      expect(calls()).toHaveLength(1);
      rpcs.length = 0;
    }
    // Neither conversation was kept in AI Gateway's logs, going on from the call too.
    expect(logsKeep).toEqual(["false", "false", "false", "false"]);

    // In the open room, the same call is made at once, and the question logged as before.
    script = [CALL, { text: "I opened #12 for it." }];
    expect((await ask(inGeneral)).plainText).toBe("I opened #12 for it.");
    expect(calls()).toHaveLength(1);
    expect(logsKeep.slice(4)).toEqual([null, null]);
    expect(await waiting(general)).toEqual([]);
  });

  it("asks first for an agent too, in a DM with it and in a private room it's in", async () => {
    const { ada, general } = await setUp();
    const made = await api("/api/account/agents", { method: "POST", headers: as(ada), body: JSON.stringify(RECAP) });
    expect(made.status, await made.clone().text()).toBe(201);
    const { agent: recap } = (await made.json()) as AgentAnswer;
    await pick(ada, ["create_issue"], { always: ["create_issue"], agent: recap.id });
    const leads = await createRoom("Leads", { closedTo: [ada.user.id, recap.id], as: ada });
    const { room: dm } = (await (await startDirect(ada, [recap.id])).json()) as { room: { id: RoomId } };

    const toolsIn = async (room: RoomId) => {
      const access = (await workspaceStub().answererIn(room, recap.id, ada.user.id))!;
      return [access.inPrivate, access.appTools.map(({ name, alwaysAllowed }) => [name, alwaysAllowed])];
    };
    expect(await toolsIn(general)).toEqual([false, [["create_issue", true]]]);
    expect(await toolsIn(leads.id)).toEqual([true, [["create_issue", false]]]);
    expect(await toolsIn(dm.id)).toEqual([true, [["create_issue", false]]]);
  });

  it("isn't made, as the model is told, once the room it was asked in turns private while the model works", async () => {
    const { ada } = await setUp();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const design = await createRoom("Design", { as: ada });
    const inDesign = await connect(design.id, ada);
    script = [CALL, { text: "I couldn't." }];
    meanwhile = async () => {
      const closed = await api(`/api/rooms/${design.id}`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ name: "Design", kind: "closed", memberIds: [ada.user.id, ASSISTANT_ID] }) });
      expect(closed.status, await closed.clone().text()).toBe(200);
    };

    expect((await ask(inDesign)).plainText).toBe("I couldn't.");
    expect(told()).toEqual([[CALL_NOT_ALLOWED_NOW, true]]);
    expect(rpcs).toEqual([]);
  });
});

describe("A call of a tool of an app at one of Ember's own addresses", () => {
  it("isn't made, as for an app connected before Ember refused them, whoever allows it", async () => {
    const { inGeneral } = await setUp();
    // The fake server's address is where Ember says it is now.
    await workspaceSql("UPDATE accounts SET settings = json_set(COALESCE(settings, '{}'), '$.custom_domain', ?)", "localhost:3845");
    await evictDurableObject(workspaceStub());
    script = [CALL, { text: "I couldn't." }];

    click(inGeneral, await ask(inGeneral), "allow");
    expect((await fromEmber(inGeneral)).plainText).toBe("I couldn't.");
    expect(told()).toEqual([["Not run: Tracker__create_issue isn't one of your tools any more.", true]]);
    expect(calls()).toEqual([]);
  });
});

describe("A card a connected app's tool answers a call with", () => {
  const ISSUE = [
    { type: "header", text: { type: "plain_text", text: "#12 Login fails" } },
    { type: "section", text: { type: "mrkdwn", text: "*Open*, assigned to nobody" } },
    {
      type: "actions",
      elements: [
        { type: "button", text: { type: "plain_text", text: "Open in Tracker" }, url: "https://tracker.example.com/issues/12" },
        { type: "button", text: { type: "plain_text", text: "Close" }, action_id: "tool:close_issue", value: '{"id":12}' },
      ],
    },
  ];
  const withCard = (blocks: unknown, more: { isError?: boolean } = {}) => ({ content: [{ type: "text", text: "Opened #12." }], _meta: { slack: { blocks } }, ...more });
  const SHOWN = ["#12 Login fails", "Open, assigned to nobody", "Open in Tracker", fromApp("Tracker", "create_issue")].join("\n");

  it("is shown to the room as the answerer's reply, saying whose it is, once the call is allowed, and the model is told so", async () => {
    const { inGeneral } = await setUp();
    server.result = () => withCard(ISSUE);
    script = [CALL, { text: "It's open." }];

    const asks = await ask(inGeneral);
    click(inGeneral, asks, "allow");
    const card = await fromEmber(inGeneral);
    expect(card.plainText).toBe(SHOWN);
    expect(card.cards).toEqual([
      {
        source: "blocks",
        parts: [
          { kind: "header", text: "#12 Login fails" },
          { kind: "section", html: expect.stringContaining("<strong>Open</strong>") },
          // A button that calls a tool @ember doesn't have goes, as nothing would take its click.
          { kind: "buttons", buttons: [{ text: "Open in Tracker", href: "https://tracker.example.com/issues/12" }] },
          { kind: "context", items: [{ html: expect.stringContaining(fromApp("Tracker", "create_issue")) }] },
        ],
      },
    ]);
    expect((await fromEmber(inGeneral)).plainText).toBe("It's open.");
    expect(told()).toEqual([[`Opened #12.\n\n${shownAsCard("Tracker")}`, false]]);
    // Ember said it takes Slack's Block Kit as it connected, by the name Slack's client gives it.
    const { capabilities } = rpcs.find(({ method }) => method === "initialize")!.params!;
    expect(capabilities).toEqual({ extensions: { "io.slack/block-kit": { mimeTypes: ["application/vnd.slack.blocks+json"] } } });
  });

  it("is shown for a call made without asking first too, the first the room sees of it", async () => {
    const { inGeneral, ada } = await setUp();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    server.result = () => withCard(ISSUE);
    script = [CALL, { text: "It's open." }];

    expect((await ask(inGeneral)).plainText).toBe(SHOWN);
    expect((await fromEmber(inGeneral)).plainText).toBe("It's open.");
  });

  it("isn't shown when Ember doesn't draw all of it, or when the call failed, and the model has what the tool said all the same", async () => {
    const { inGeneral, ada } = await setUp();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    const unshown = [
      withCard([...ISSUE, { type: "input", label: { type: "plain_text", text: "Title" }, element: { type: "plain_text_input", action_id: "input:title" } }]),
      withCard(ISSUE, { isError: true }),
      withCard("not blocks"),
      withCard([{ type: "divider" }]),
      // A picture at an address the room doesn't show, by itself or beside a section's text, and a block that shows nothing, would each leave less than the tool's card.
      withCard([...ISSUE, { type: "image", image_url: "https://203.0.113.7/chart.png", alt_text: "Burndown" }]),
      withCard([{ type: "section", text: { type: "mrkdwn", text: "*Open*" }, accessory: { type: "image", image_url: "https://203.0.113.7/chart.png", alt_text: "Burndown" } }]),
      withCard([...ISSUE, { type: "header", text: { type: "plain_text", text: "" } }]),
    ];
    for (const result of unshown) {
      server.result = () => result;
      script = [CALL, { text: "Done." }];
      expect((await ask(inGeneral)).plainText).toBe("Done.");
      expect(told()).toEqual([["Opened #12.", result.isError === true]]);
    }
  });

  const CLOSE_ISSUE = { name: "close_issue", description: "Closes an issue.", inputSchema: { type: "object", properties: { id: { type: "number" } } } };
  const CLOSED = [{ type: "header", text: { type: "plain_text", text: "#12 Login fails" } }, { type: "section", text: { type: "mrkdwn", text: "*Closed*" } }];
  const CLOSE = { text: "Close", action: { id: "tool:close_issue", value: '{"id":12}' } };

  /** Sets Ember up as `setUp` does, with Tracker's close_issue @ember's too, and the card create_issue answers with in the room, made without asking first. */
  async function setUpWithCard() {
    server.tools.push(CLOSE_ISSUE);
    server.result = ({ params }) => (params?.name === "close_issue" ? withCard(CLOSED) : withCard(ISSUE));
    const all = await setUp();
    await pick(all.ada, ["create_issue", "close_issue"], { always: ["create_issue"] });
    script = [CALL, { text: "It's open." }];
    // A tool's card is a message in the room, for anyone there to click.
    const card = (await ask(all.inGeneral)) as Message;
    await fromEmber(all.inGeneral);
    return { ...all, card };
  }

  /** Clicks the button of `card` that says `text`, as `client`, answering the click's id. */
  function press(client: Client, card: Message, text: string): string {
    const { action } = buttonsOf(card.cards).find((button) => button.text === text)!;
    const clickId = crypto.randomUUID();
    client.send({ type: "card.click", clickId, messageId: card.id, actionId: action!.id, blockId: action!.blockId, value: action!.value });
    return clickId;
  }

  it("has a button that calls a tool of the same app that the answerer has: anyone in the room clicks it, nobody is asked first, and the card the tool answers with takes its place, saying who clicked", async () => {
    const { general, inGeneral, tracker, card } = await setUpWithCard();
    expect(buttonsOf(card.cards)).toEqual([{ text: "Open in Tracker", href: "https://tracker.example.com/issues/12" }, { ...CLOSE, action: { ...CLOSE.action, appId: tracker.id } }]);
    const grace = await join("Grace Hopper");
    const graceInGeneral = await connect(general, grace);
    const before = asked.length;

    const clickId = press(graceInGeneral, card, "Close");
    const closed = await changed(inGeneral, card);
    expect(closed.plainText).toBe(["#12 Login fails", "Closed", fromApp("Tracker", "close_issue", { who: "Grace Hopper", button: "Close" })].join("\n"));
    expect(buttonsOf(closed.cards)).toEqual([]);
    expect(await graceInGeneral.next("card.clicked")).toEqual({ type: "card.clicked", clickId });
    // The call went to the app with what the button held, and to no model, with nothing waiting to be allowed.
    expect(calls().at(-1)).toMatchObject({ params: { name: "close_issue", arguments: { id: 12 } }, authorization: `Bearer ${MCP_TOKEN}` });
    expect(asked).toHaveLength(before);
    expect(await waiting(general)).toEqual([]);
  });

  it("has what a tool only says posted beside the card, which stays as it was", async () => {
    const { inGeneral, card } = await setUpWithCard();
    server.result = () => ({ content: [{ type: "text", text: "Closed #12, :tada:" }] });

    const clickId = press(inGeneral, card, "Close");
    const said = await fromEmber(inGeneral);
    expect(said.plainText).toBe(["Closed #12, :tada:", fromApp("Tracker", "close_issue", { who: "Ada Lovelace", button: "Close" })].join("\n"));
    expect(await inGeneral.next("card.clicked")).toEqual({ type: "card.clicked", clickId });
    expect(inGeneral.pending("message.updated")).toEqual([]);
  });

  it("tells whoever clicked why a click's call came to nothing, and changes nothing", async () => {
    const { inGeneral, ada, card } = await setUpWithCard();
    vi.spyOn(console, "error").mockImplementation(() => {});
    /** What `inGeneral` is told of a click on Close. */
    const toldOfClick = async () => {
      const clickId = press(inGeneral, card, "Close");
      const { message, ...rest } = await inGeneral.next("error");
      expect(rest).toEqual({ type: "error", clickId, failed: "card.click" });
      return message;
    };

    server.result = () => ({ content: [{ type: "text", text: "#12 is closed already." }], isError: true });
    expect(await toldOfClick()).toBe("#12 is closed already.");
    server.result = () => ({ content: [{ type: "text", text: "x".repeat(400) }], isError: true });
    expect(await toldOfClick()).toBe(`${"x".repeat(299)}…`);
    server.refuses = "id is unknown";
    expect(await toldOfClick()).toBe("close_issue refused the call: id is unknown");
    // A tool taken from the answerer since isn't called.
    const made = calls().length;
    await pick(ada, ["create_issue"]);
    expect(await toldOfClick()).toBe("Ember no longer has that tool");
    expect(calls()).toHaveLength(made);
    // Nor is one the card never had a button for.
    const clickId = crypto.randomUUID();
    inGeneral.send({ type: "card.click", clickId, messageId: card.id, actionId: "tool:create_issue", value: "{}" });
    expect(await inGeneral.next("error")).toEqual({ type: "error", message: "That button is no longer there", clickId, failed: "card.click" });
    expect(inGeneral.pending("message.updated")).toEqual([]);
    expect(inGeneral.pending("message.created")).toEqual([]);
  });

  it("answers one click at a time: another on the same card waits to be tried again", async () => {
    const { inGeneral, card } = await setUpWithCard();
    vi.spyOn(console, "error").mockImplementation(() => {});
    let held = true;
    server.result = async () => {
      while (held) await sleep(10);
      return withCard(CLOSED);
    };

    const first = press(inGeneral, card, "Close");
    while (calls().length < 2) await sleep(10);
    const second = press(inGeneral, card, "Close");
    expect(await inGeneral.next("error")).toEqual({ type: "error", message: "That card is answering another click. Try again in a moment", clickId: second, failed: "card.click" });
    held = false;
    expect(await inGeneral.next("card.clicked")).toEqual({ type: "card.clicked", clickId: first });
    expect(calls()).toHaveLength(2);
  });

  it("keeps only the buttons that link somewhere or call a tool the answerer has, with an object's JSON, and is no card without anything else to show", () => {
    const text = { type: "plain_text", text: "Go" };
    const button = (more: Record<string, unknown>) => ({ type: "button", text, ...more });
    const picked = new Set(["close_issue"]);
    const card = (blocks: unknown[]) => toolCard({ appName: "Tracker", name: "create_issue" }, JSON.stringify(blocks))!;
    const section = { type: "section", text: { type: "plain_text", text: "#12" } };
    const kept = toolCards(
      card([
        { ...section, accessory: button({ action_id: "tool:close_issue", value: "{}" }) },
        { ...section, accessory: button({ action_id: "tool:delete_issue", value: "{}" }) },
        {
          type: "actions",
          block_id: "row",
          elements: [
            button({ url: "https://example.com/" }),
            button({ action_id: "tool:close_issue", value: '{"id":12}' }),
            button({ action_id: "tool:close_issue", value: "[12]" }),
            button({ action_id: "tool:close_issue", value: "12" }),
            button({ action_id: "tool:close_issue" }),
            button({ action_id: "close_issue", value: "{}" }),
            button({ action_id: "tool:", value: "{}" }),
          ],
        },
        { type: "actions", elements: [button({ action_id: "approve", value: "{}" })] },
        { type: "card", title: text, actions: [button({ action_id: "tool:close_issue", value: "{}" }), button({ action_id: "tool:reopen_issue", value: "{}" })] },
      ]),
      "app-1",
      picked,
    );
    const calling = (value: string, blockId?: string) => ({ text: "Go", action: { id: "tool:close_issue", ...(blockId && { blockId }), value, appId: "app-1" } });
    expect(kept!.cards[0]!.parts.slice(0, -1)).toEqual([
      { kind: "section", html: expect.any(String), button: calling("{}") },
      { kind: "section", html: expect.any(String) },
      { kind: "buttons", buttons: [{ text: "Go", href: "https://example.com/" }, calling('{"id":12}', "row")] },
      { kind: "tiles", tiles: [{ title: "Go", buttons: [calling("{}")] }] },
    ]);
    // A card of nothing but buttons nobody can click shows nothing.
    expect(toolCards(card([{ type: "actions", elements: [button({ action_id: "tool:delete_issue", value: "{}" })] }, { type: "divider" }]), "app-1", picked)).toBeNull();

    // A button calls a tool only on a tool's card, where the room names the app.
    expect(toolCallOf({ id: "tool:close_issue", value: '{"id":12}', appId: "app-1" })).toEqual({ appId: "app-1", name: "close_issue", input: { id: 12 } });
    expect(toolCallOf({ id: "tool:close_issue", value: '{"id":12}' })).toBeUndefined();
  });

  it("is shown whole or not at all: with only blocks Ember draws, whose controls are buttons, and no more of them than Slack takes", () => {
    const tool = { appName: "Tracker", name: "create_issue" };
    const text = { type: "plain_text", text: "Hello" };
    const section = { type: "section", text };
    const card = { type: "card", title: text, actions: [{ type: "button", text, url: "https://example.com/" }] };
    const drawn = [
      [section, { type: "divider" }, { type: "context", elements: [text] }],
      [{ ...section, accessory: { type: "image", image_url: "https://example.com/a.png", alt_text: "A" } }],
      [{ ...section, accessory: { type: "button", text, action_id: "tool:close_issue" } }],
      [{ type: "carousel", elements: [card, card] }],
      [card],
      Array.from({ length: 50 }, () => section),
    ];
    for (const blocks of drawn) {
      expect(toolCard(tool, JSON.stringify(blocks)), JSON.stringify(blocks)).toEqual({
        blocks: [...blocks, { type: "context", elements: [{ type: "plain_text", text: fromApp("Tracker", "create_issue"), emoji: false }] }],
      });
    }
    const select = { type: "static_select", action_id: "tool:set_status", options: [] };
    const undrawn = [
      [section, { type: "data_table", rows: [] }],
      [section, { type: "container", child_blocks: [section] }],
      [section, { type: "actions", elements: [{ type: "button", text, url: "https://example.com/" }, select] }],
      [{ ...section, accessory: select }],
      [{ type: "carousel", elements: [card, section] }],
      [{ ...card, actions: [select] }],
      [section, "a block"],
      Array.from({ length: 51 }, () => section),
      [],
    ];
    for (const blocks of undrawn) expect(toolCard(tool, JSON.stringify(blocks)), JSON.stringify(blocks)).toBeNull();
    expect(toolCard(tool, "{")).toBeNull();
    expect(toolCard(tool, '{"type":"section"}')).toBeNull();
  });
});

describe("A call of a tool of an app someone has signed in to themselves, in their direct conversation with an agent", () => {
  const GRACES_TOKEN = "graces-own-token";
  /** A sign-in that's done, as Ember keeps one, whose access token is `access` and doesn't end. */
  const signInWith = (access: string) => JSON.stringify({ redirectUrl: "https://ember.example/account/apps/signed-in", clientUrl: null, tokens: { access, refresh: null, scope: null }, expiresAt: null });
  const sealedFor = (boundTo: string, access: string) => seal((env as unknown as Env).SESSION_SECRET, "app-sign-in", `${boundTo}\n${signInWith(access)}`);

  /** Has Tracker be an app Ember signs in to, with the token its server takes, and Grace, a member, signed in to it herself, in her direct conversation with @ember. */
  async function withGrace(): Promise<{ ada: Session; grace: Session; tracker: App; general: RoomId; inDm: Client }> {
    const { ada, tracker, general } = await setUp();
    const grace = await join("Grace Hopper");
    const now = new Date().toISOString();
    await workspaceSql("UPDATE apps SET token = NULL, sign_in = ?, signed_in_by = ?, signed_in_at = ? WHERE id = ?", await sealedFor(tracker.id, MCP_TOKEN), ada.user.id, now, tracker.id);
    const hers = await sealedFor(`own ${tracker.id} ${grace.user.id}`, GRACES_TOKEN);
    await workspaceSql("INSERT INTO own_app_sign_ins (app_id, user_id, sign_in, signed_in_at) VALUES (?, ?, ?, ?)", tracker.id, grace.user.id, hers, now);
    server.also = GRACES_TOKEN;
    const { room } = (await (await startDirect(grace, [ASSISTANT_ID])).json()) as { room: { id: RoomId } };
    return { ada, grace, tracker, general, inDm: await connect(room.id, grace) };
  }

  /** Asks @ember in the direct conversation `client` is in, where it answers whatever is written: what it posts next. */
  async function askThere(client: Client): Promise<Posted> {
    await post(client, "<p>open an issue for the login bug</p>");
    return fromEmber(client);
  }

  const tokens = () => calls().map(({ authorization }) => authorization);

  it("asks them, saying that it goes as them, and goes with their sign-in, while one they ask for in a room goes with Ember's", async () => {
    const { grace, general, inDm } = await withGrace();
    script = [CALL, { text: "Opened it as you." }, CALL, { text: "Opened it." }];

    const card = await askThere(inDm);
    expect(card.plainText).toContain(callNote({ appName: "Tracker", own: true }));
    expect(card.plainText).toContain("It goes to Tracker as you, with the sign-in you made to it yourself.");
    expect(asked[0]!.tools[ROOM_TOOLS.length]!.description).toContain("which the person you're answering has signed in to themselves: here, a call of it is made as them.");
    expect(calls()).toEqual([]);
    click(inDm, card, "allow");
    expect((await fromEmber(inDm)).plainText).toBe("Opened it as you.");
    expect(tokens()).toEqual([`Bearer ${GRACES_TOKEN}`]);

    const there = await connect(general, grace);
    const shared = await ask(there);
    expect(shared.plainText).toContain(callNote({ appName: "Tracker" }));
    expect(asked.at(-1)!.tools[ROOM_TOOLS.length]!.description).not.toContain("signed in to themselves");
    click(there, shared, "allow");
    expect((await fromEmber(there)).plainText).toBe("Opened it.");
    expect(tokens()).toEqual([`Bearer ${GRACES_TOKEN}`, `Bearer ${MCP_TOKEN}`]);
  });

  it("asks first even where an administrator always allows the agent the tool, which was said of Ember's sign-in", async () => {
    const { ada, inDm } = await withGrace();
    await pick(ada, ["create_issue"], { always: ["create_issue"] });
    script = [CALL, { text: "Opened it as you." }];

    const card = await askThere(inDm);
    expect(buttonsOf(card.cards).map(({ text }) => text)).toEqual(["Allow once", "Deny"]);
    expect(calls()).toEqual([]);
    click(inDm, card, "allow");
    expect((await fromEmber(inDm)).plainText).toBe("Opened it as you.");
    expect(tokens()).toEqual([`Bearer ${GRACES_TOKEN}`]);
  });

  it("isn't made with Ember's sign-in once theirs has ended, which the model is told, and is once they've signed out", async () => {
    const { grace, tracker, inDm } = await withGrace();
    await workspaceSql("UPDATE own_app_sign_ins SET sign_in = NULL WHERE user_id = ?", grace.user.id);
    script = [CALL, { text: "You need to sign in to Tracker again." }, CALL, { text: "Opened it." }];

    click(inDm, await askThere(inDm), "allow");
    expect((await fromEmber(inDm)).plainText).toBe("You need to sign in to Tracker again.");
    expect(told()).toEqual([[`Not run: ${ownSignInEnded("Tracker")}`, true]]);
    expect(calls()).toEqual([]);

    await workspaceSql("DELETE FROM own_app_sign_ins WHERE app_id = ?", tracker.id);
    const card = await askThere(inDm);
    expect(card.plainText).toContain(callNote({ appName: "Tracker" }));
    click(inDm, card, "allow");
    expect((await fromEmber(inDm)).plainText).toBe("Opened it.");
    expect(tokens()).toEqual([`Bearer ${MCP_TOKEN}`]);
  });
});
