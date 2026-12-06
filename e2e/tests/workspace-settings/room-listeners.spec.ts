import type { APIRequestContext, Page } from "@playwright/test";
import { administratorSession, cookieHeader, editorField, expect, SAME_ORIGIN, signInAsAdministrator, test, useOwnAddress, type TestRoom } from "../../fixtures";
import { AI_GATEWAY_ACCOUNT } from "../../projects/workspace-settings";
import { ANTHROPIC_PATH, JOIN_IN_QUESTION, JOINED_IN, startFakeGateway, takesTurn, type FakeGateway } from "./fake-gateway";

// AI in the conversation, on a room's settings: the AI agent an administrator picks there, @ember here,
// reads every message people write in the room, and once the conversation goes quiet, joins in when it
// can help, without anyone mentioning it, on the second test server, through the AI Gateway this spec
// fakes. Each test starts with Ember AI on Claude Sonnet 5.5, and leaves it off, as a new workspace has it.

const SONNET = "anthropic/claude-sonnet-5.5";

/** Long enough for a room's conversation to go quiet, which takes three seconds, and for @ember to take its turn there. */
const TURN_TAKEN = { timeout: 20_000 };

let gateway: FakeGateway;
test.beforeAll(async () => void (gateway = await startFakeGateway()));
test.afterAll(() => gateway.close());
test.beforeEach(async ({ request }) => {
  const saved = await request.put("/api/account/assistant", { data: { ...AI_GATEWAY_ACCOUNT, model: SONNET }, headers: await asAdministrator(request) });
  expect(saved.status(), await saved.text()).toBe(200);
});
test.afterEach(async ({ request }) => {
  const forgotten = await request.delete("/api/account/assistant", { headers: await asAdministrator(request) });
  expect(forgotten.status(), await forgotten.text()).toBe(200);
});

/** The administrator's session's headers, for the API. */
const asAdministrator = async (request: APIRequestContext) => ({ Cookie: cookieHeader(await administratorSession(request)), ...SAME_ORIGIN });

/** An open room of the test's own, which @ember is in, as everyone active is in an open room. */
async function roomOfItsOwn(request: APIRequestContext): Promise<TestRoom> {
  const created = await request.post("/api/rooms", { data: { kind: "open", name: `Beta ${crypto.randomUUID().slice(0, 8)}` }, headers: await asAdministrator(request) });
  expect(created.status(), await created.text()).toBe(201);
  return ((await created.json()) as { room: TestRoom }).room;
}

/** The turns @ember has taken in rooms' conversations, as AI Gateway was asked them, in order. */
const turnsTaken = () => gateway.asked.filter(({ body }) => takesTurn(body));

/** AI in the conversation, on the room's settings `page` shows, which is a menu for an administrator. */
const listenerField = (page: Page) => page.getByRole("button", { name: "AI in the conversation" });

/** Picks `name` in AI in the conversation, on the room's settings `page` shows. */
async function pickListener(page: Page, name: string): Promise<void> {
  await listenerField(page).click();
  await page.getByRole("menu").getByRole("menuitemradio", { name }).click();
}

/** Writes `text` in the room `page` shows, and sends it. */
async function write(page: Page, text: string): Promise<void> {
  const composer = editorField(page, "Write a message");
  await composer.pressSequentially(text);
  await composer.press("Enter");
}

test.describe("AI in the conversation", () => {
  test("an administrator makes @ember part of a room's conversation in its settings, where it reads every message, and once the room goes quiet joins in when it can help and says nothing otherwise, until they pick nobody", async ({ page, request }) => {
    const room = await roomOfItsOwn(request);
    await useOwnAddress(page);
    await page.goto(`/rooms/opens/${room.id}/edit`);
    await signInAsAdministrator(page);

    // Nobody's in the room's conversation, and Ada, an administrator, can pick nobody or @ember, the one AI agent in the room.
    const field = listenerField(page);
    await expect(field).toHaveText("Nobody");
    await expect(field).toHaveAccessibleDescription("Pick an AI agent to read every message in this room and join in when it can help.");
    await field.click();
    await expect(page.getByRole("menu").getByRole("menuitemradio")).toHaveText(["Nobody", "Ember"]);
    await page.getByRole("menu").getByRole("menuitemradio", { name: "Ember" }).click();
    await expect(field).toHaveText("Ember");
    await expect(field).toHaveAccessibleDescription("Ember reads every message in this room and joins in when it can help.");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // Saved, the room's header says @ember joins in.
    await expect(page.getByRole("heading", { level: 1, name: room.name })).toBeVisible();
    const joinsIn = page.getByRole("navigation", { name: "Page" }).getByText("Ember joins in");
    await expect(joinsIn).toBeVisible();

    // Ada says good morning, which @ember reads once the room has gone quiet, and has nothing to add to.
    await write(page, "Morning, everyone!");
    await expect.poll(() => turnsTaken().length, TURN_TAKEN).toBe(1);

    // She asks something it can help with, which it answers once the room's quiet again, though nobody mentioned it.
    await write(page, JOIN_IN_QUESTION);
    const answer = page.getByRole("article").last();
    await expect(answer).toContainText(JOINED_IN, TURN_TAKEN);
    await expect(answer.getByRole("heading", { level: 3 })).toHaveText(/^Ember/);
    // It said nothing to her good morning, so the room has her two messages and its answer.
    await expect(page.getByRole("article")).toHaveCount(3);
    const turn = turnsTaken().at(-1)!;
    expect(turn).toMatchObject({ path: ANTHROPIC_PATH, body: { model: "claude-sonnet-5-5" } });
    expect(turn.body.system).toContain(`You're part of the conversation in the room "${room.name}"`);
    expect((turn.body.messages as Array<{ role: string; content: string }>).at(-1)).toEqual({ role: "user", content: `Ada Lovelace: Morning, everyone!\n\nAda Lovelace: ${JOIN_IN_QUESTION}` });

    // Ada picks nobody, and the header no longer says @ember joins in.
    await page.goto(`/rooms/opens/${room.id}/edit`);
    await expect(field).toHaveText("Ember");
    await pickListener(page, "Nobody");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: room.name })).toBeVisible();
    await expect(joinsIn).toHaveCount(0);
  });
});
