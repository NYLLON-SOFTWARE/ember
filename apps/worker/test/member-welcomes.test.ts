import { ASSISTANT_ID, ASSISTANT_NAME, type Me, type Message, type NewWorkspace, type RoomId, type Sidebar, type User, type WorkspaceSettings } from "@ember/protocol";
import { ASSISTANT_FORBIDDEN, WELCOMES_REFUSED, type AssistantChanged } from "@ember/protocol/assistant";
import { mentionSgid } from "@ember/richtext";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, connect, cookieOf, freshDeploy, settle, shown, signIn, workspaceSql, type Client, type Session } from "./support";

// @ember's welcome to someone who joins: a message in the workspace's first room, general, that mentions
// them, so that everyone there can say hello, while Ember AI is on and Welcome new members, on @ember's
// page, is. A fake AI Gateway stands behind `fetch`, whose model is Claude.

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const API_TOKEN = "an-api-token-with-ai-gateway-run_0123456";
const CLAUDE = "anthropic/claude-sonnet-5.5";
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

/** Turns Ember AI on as `administrator`, answering with Claude, as Set up Ember AI does. */
async function turnOn(administrator: Session): Promise<void> {
  const on = await api("/api/account/assistant", { method: "PUT", headers: as(administrator), body: JSON.stringify({ accountId: ACCOUNT_ID, apiToken: API_TOKEN, model: CLAUDE }) });
  expect(on.status, await on.clone().text()).toBe(200);
}

/** Turns Ember AI off as `administrator`. */
const turnOff = async (administrator: Session) => expect((await api("/api/account/assistant", { method: "DELETE", headers: as(administrator) })).status).toBe(200);

/** What changing Welcome new members to `welcomes` as `session` answers, as its switch on @ember's page sends it. */
const changeWelcomes = (session: Session, welcomes: unknown) => api("/api/account/assistant", { method: "PATCH", headers: as(session), body: JSON.stringify({ welcomes }) });

/** Turns Welcome new members `on` or off as `administrator`, which has to work. */
async function turnWelcomes(administrator: Session, on: boolean): Promise<void> {
  const changed = await changeWelcomes(administrator, on);
  expect(changed.status, await changed.clone().text()).toBe(200);
  expect(((await changed.json()) as AssistantChanged).assistant.welcomes).toBe(on);
}

/** Whether @ember welcomes the people who join, as the AI assistant tab shows Ember AI to `administrator`. */
const welcomesShown = async (administrator: Session) => ((await (await api("/api/account", { headers: as(administrator) })).json()) as WorkspaceSettings).assistant?.welcomes;

/**
 * Sets Ember up with Ada as its administrator, Ember AI on unless `assistant` is false, answering her,
 * the general room, and a socket of hers that's open in it, to hear what's posted there.
 */
async function setUp({ assistant = true } = {}): Promise<{ ada: Session; general: RoomId; watching: Client }> {
  const response = await api("/api/first_run", { method: "POST", body: JSON.stringify({ name: "Ada Lovelace", emailAddress: "ada@example.com", password: "analytical engine" }) });
  expect(response.status).toBe(201);
  const ada = { user: shown(((await response.json()) as NewWorkspace).user), cookie: cookieOf(response) };
  if (assistant) await turnOn(ada);
  const [{ id: general }] = (await workspaceSql("SELECT id FROM rooms WHERE name = 'general'")) as [{ id: RoomId }];
  return { ada, general, watching: await connect(general, ada) };
}

/** Someone called `name` joins with the join link, as a member, signed in. */
async function join(name: string): Promise<Session> {
  const [{ join_code: joinCode }] = (await workspaceSql("SELECT join_code FROM accounts")) as [{ join_code: string }];
  const person = { name, emailAddress: `${name.split(" ")[0]!.toLowerCase()}@example.com`, password: "correct horse battery" };
  const response = await api(`/api/join/${joinCode}`, { method: "POST", body: JSON.stringify(person) });
  expect(response.status, await response.clone().text()).toBe(201);
  return { user: shown(((await response.json()) as { user: Me }).user), cookie: cookieOf(response) };
}

/** The next message @ember posts that `client` hears of. */
async function nextFromEmber(client: Client): Promise<Message> {
  for (;;) {
    const { message } = await client.next("message.created");
    if (message.creator.id === ASSISTANT_ID) return message;
  }
}

/** Whom each of the next `count` messages @ember posts that `client` hears of mentions, then that it heard of no more. */
async function welcomed(client: Client, count: number): Promise<User[][]> {
  const mentioned: User[][] = [];
  for (let n = 0; n < count; n++) mentioned.push((await nextFromEmber(client)).mentions);
  await settle(client);
  expect(client.pending("message.created")).toEqual([]);
  return mentioned;
}

describe("@ember's welcome", () => {
  it("is posted in general as someone joins with the join link, mentioning them, as everyone there hears at once", async () => {
    const { general, watching } = await setUp();
    const grace = await join("Grace Hopper");
    const welcome = await nextFromEmber(watching);
    expect(welcome).toMatchObject({ roomId: general, creator: EMBER, mentions: [grace.user], plainText: "Please welcome @Grace Hopper, who just joined Ember! 👋" });
    expect(welcome.body).toContain(`sgid="${mentionSgid(grace.user.id)}"`);
    // Grace's sidebar says she's mentioned there, as for any mention.
    await vi.waitFor(async () => {
      const { rooms } = (await (await api("/api/sidebar", { headers: as(grace) })).json()) as Sidebar;
      expect(rooms.find((room) => room.id === general)).toMatchObject({ unread: true, mentionCount: 1 });
    });
  });

  it("is posted in the workspace's first room whatever it's called now, naming the workspace as it's called now", async () => {
    const { ada, general, watching } = await setUp();
    const renamed = await api(`/api/rooms/${general}`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ name: "lobby" }) });
    expect(renamed.status, await renamed.clone().text()).toBe(200);
    const named = await api("/api/account", { method: "PATCH", headers: as(ada), body: JSON.stringify({ name: "Fernwood & Co." }) });
    expect(named.status, await named.clone().text()).toBe(200);
    await join("Grace Hopper");
    const welcome = await nextFromEmber(watching);
    expect(welcome).toMatchObject({ roomId: general, plainText: "Please welcome @Grace Hopper, who just joined Fernwood & Co.! 👋" });
    expect(welcome.body).toContain("Fernwood &amp; Co.!");
  });

  it("welcomes nobody while Ember AI is off, as @ember is away", async () => {
    const { ada, watching } = await setUp({ assistant: false });
    await join("Grace Hopper");
    await turnOn(ada);
    const lin = await join("Lin Wei");
    await turnOff(ada);
    await join("Mary Jackson");
    await turnOn(ada);
    const katherine = await join("Katherine Johnson");
    expect(await welcomed(watching, 2)).toEqual([[lin.user], [katherine.user]]);
  });

  it("welcomes nobody while Welcome new members is off, which stays off while Ember AI is", async () => {
    const { ada, watching } = await setUp();
    expect(await welcomesShown(ada)).toBe(true);
    await turnWelcomes(ada, false);
    expect(await welcomesShown(ada)).toBe(false);
    await join("Grace Hopper");
    await turnOff(ada);
    await turnOn(ada);
    expect(await welcomesShown(ada)).toBe(false);
    await join("Mary Jackson");
    await turnWelcomes(ada, true);
    const lin = await join("Lin Wei");
    expect(await welcomed(watching, 1)).toEqual([[lin.user]]);
  });

  it("welcomes no guest, who signs in by name alone", async () => {
    const { watching } = await setUp();
    await signIn("Visiting Grace");
    const lin = await join("Lin Wei");
    expect(await welcomed(watching, 1)).toEqual([[lin.user]]);
  });

  it("welcomes nobody while the first room is private, as not everyone who joins is in it", async () => {
    const { ada, general, watching } = await setUp();
    const closed = await api(`/api/rooms/${general}`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ kind: "closed", memberIds: [ada.user.id, ASSISTANT_ID] }) });
    expect(closed.status, await closed.clone().text()).toBe(200);
    await join("Grace Hopper");
    const opened = await api(`/api/rooms/${general}`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ kind: "open" }) });
    expect(opened.status, await opened.clone().text()).toBe(200);
    const lin = await join("Lin Wei");
    expect(await welcomed(watching, 1)).toEqual([[lin.user]]);
  });
});

describe("Welcome new members", () => {
  it("is refused when it's neither on nor off, changing nothing", async () => {
    const { ada } = await setUp();
    const refused = await changeWelcomes(ada, "off");
    expect([refused.status, await refused.json()]).toEqual([422, { error: WELCOMES_REFUSED }]);
    expect(await welcomesShown(ada)).toBe(true);
  });

  it("is administrators' to change", async () => {
    const { ada } = await setUp();
    const grace = await join("Grace Hopper");
    const refused = await changeWelcomes(grace, false);
    expect([refused.status, await refused.json()]).toEqual([403, { error: ASSISTANT_FORBIDDEN }]);
    expect(await welcomesShown(ada)).toBe(true);
  });
});
