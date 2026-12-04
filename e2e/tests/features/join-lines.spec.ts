import type { Me } from "@ember/protocol";
import type { APIRequestContext, Browser } from "@playwright/test";
import { cookieHeader, createSession, invitation, newAddress, SAME_ORIGIN, type Session, type TestRoom } from "../../fixtures";
import { expect, test, unique } from "./fixtures";

// First run left Show a message when people join rooms off on this server, so the open rooms every test
// makes stay quiet as people join with the link. A private room shows who joins it all the same.

/** Creates a private room through the API as `session`'s person, for just them. */
async function createPrivateRoom(request: APIRequestContext, session: Session, name: string): Promise<TestRoom> {
  const response = await request.post("/api/rooms", { data: { kind: "closed", name, memberIds: [session.user.id] }, headers: { Cookie: cookieHeader(session) } });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { room: TestRoom }).room;
}

/**
 * Has someone new named `name` join with the join link, from a browser of their own, as people who sign in
 * with just a name have no join lines, and answers who they are.
 */
async function joinWithLink(browser: Browser, baseURL: string, joinCode: string, name: string): Promise<Me> {
  const context = await browser.newContext({ baseURL });
  try {
    const joined = await context.request.post(`/api/join/${joinCode}`, {
      data: { name, emailAddress: `${crypto.randomUUID()}@example.com`, password: "compiler error" },
      headers: { "CF-Connecting-IP": newAddress(), ...SAME_ORIGIN },
    });
    expect(joined.status(), await joined.text()).toBe(201);
    return ((await joined.json()) as { user: Me }).user;
  } finally {
    await context.close();
  }
}

test.describe("Join lines", () => {
  test("someone added to a private room has a line there saying they joined, at once, but someone who signed in with just a name doesn't", async ({ browser, baseURL, members, request, session }) => {
    const ada = await members.signIn(unique("Ada"), { serverRooms: true });
    const leads = await createPrivateRoom(request, ada.session, unique("Leads"));
    const grace = await joinWithLink(browser, baseURL!, (await invitation(request, session)).joinCode, unique("Grace"));
    const linus = await createSession(request, unique("Linus"));
    await ada.page.goto(`/rooms/${leads.id}`);
    await expect(ada.page.getByRole("heading", { level: 1 })).toHaveText(leads.name);
    await ada.connected();

    // From the room's settings, in another tab.
    const settings = await ada.page.context().newPage();
    await settings.goto(`/rooms/closeds/${leads.id}/edit`);
    await settings.getByRole("switch", { name: `Give ${grace.name} access to this room` }).click();
    await settings.getByRole("switch", { name: `Give ${linus.user.name} access to this room` }).click();
    await settings.getByRole("button", { name: "Save" }).click();
    await expect(settings).toHaveURL(new RegExp(`/rooms/${leads.id}$`));

    const line = ada.message(`joined #${leads.name}`);
    await expect(line).toHaveCount(1);
    await expect(line).toContainText(grace.name);
    // Theirs, with their avatar, which links to their profile.
    await expect(line.locator(`a[href="/users/${grace.id}"]`).first()).toBeVisible();
    // The line is the room's history too.
    await ada.page.reload();
    await ada.connected();
    await expect(line).toHaveCount(1);
    await expect(line).toContainText(grace.name);
    await expect(ada.message(linus.user.name)).toHaveCount(0);
  });
});
