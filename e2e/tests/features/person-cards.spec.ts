import type { ProfileChanges } from "@ember/protocol";
import { MENTION_CONTENT_TYPE, mentionSgid } from "@ember/richtext";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { cookieHeader, type Session } from "../../fixtures";
import { expect, test, unique } from "./fixtures";

// Slack-style cards of people, which a message's avatar, its author's name and a mention open after a
// mouse has rested on them a moment, and a tap opens at once (tests/mobile/people.spec.ts). Huddle's
// is in tests/workspace-settings/huddles.spec.ts, as huddles need an SFU.

const BIO = "Wrote the first compiler";

/** How long a card waits once the mouse has left it and what it opened from, and a little more. */
const PAST_CLOSING_MS = 500;

/** Gives `session`'s person a bio through the API, as their profile page does. */
async function giveBio(request: APIRequestContext, session: Session, bio: string): Promise<void> {
  const changes: ProfileChanges = { bio };
  const response = await request.patch("/api/users/me/profile", { data: changes, headers: { Cookie: cookieHeader(session) } });
  expect(response.status(), await response.text()).toBe(200);
}

/** A message that mentions `person`, then says `text`, as the composer sends one. */
const mentioning = (person: Session, text: string) =>
  `<p><action-text-attachment sgid="${mentionSgid(person.user.id)}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>${text}</p>`;

/** The card of `name` open on `page`. */
const cardOf = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });

/** The author's name over a message, which links to their page. */
const authorOf = (message: Locator, name: string) => message.getByRole("heading", { level: 3 }).getByRole("link", { name, exact: true });

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  if (!found) throw new Error("Not visible");
  return found;
}

test.describe("Someone's card", () => {
  test("opens once the mouse has rested on a message's avatar, under it, saying who they are and offering Message, and closes once the mouse leaves", async ({ members, participant, request }) => {
    const grace = await participant(unique("Grace"));
    const name = grace.session.user.name;
    await giveBio(request, grace.session, BIO);
    await grace.say("Ask me anything");
    const ada = await members.signIn(unique("Ada"));
    const { page } = ada;

    const avatar = ada.message("Ask me anything").getByRole("link", { name: `${name} – ${BIO}` });
    await avatar.hover();
    const card = cardOf(page, name);
    await expect(card).toBeVisible();
    await expect(card).toContainText(BIO);
    // Huddles are off on this server, and Ember has no VIPs.
    await expect(card.getByRole("button")).toHaveText(["Message"]);
    await expect(card.getByRole("link", { name, exact: true })).toHaveAttribute("href", `/users/${grace.session.user.id}`);
    // Its left edge in line with the avatar's, 12px under it, as Slack's is.
    const [under, shown] = [await box(avatar), await box(card)];
    expect(Math.round(shown.x)).toBe(Math.round(under.x));
    expect(Math.round(shown.y - (under.y + under.height))).toBe(12);
    expect(shown.width).toBe(340);
    // A mouse doesn't take focus into it.
    await expect(card.locator(":focus")).toHaveCount(0);

    await page.getByRole("heading", { level: 1 }).hover();
    await expect(card).toBeHidden();
  });

  test("opens from the author's name too, stays while the mouse is on it, and starts the DM with them from Message", async ({ members, participant }) => {
    const grace = await participant(unique("Grace"));
    const name = grace.session.user.name;
    await grace.say("Ask me anything");
    const ada = await members.signIn(unique("Ada"));
    const { page } = ada;

    await authorOf(ada.message("Ask me anything"), name).hover();
    const card = cardOf(page, name);
    await expect(card).toBeVisible();
    const message = card.getByRole("button", { name: `Message ${name}` });
    await message.hover();
    await page.waitForTimeout(PAST_CLOSING_MS);
    await expect(card).toBeVisible();

    await message.click();
    await expect(card).toBeHidden();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Direct message with ${name}`);
    await ada.connected();
  });

  test("opens from a mention, whose name in the card goes to their page", async ({ members, participant, request }) => {
    const grace = await participant(unique("Grace"));
    const linus = await participant(unique("Linus"));
    const name = linus.session.user.name;
    await giveBio(request, linus.session, "Wrote a kernel");
    await grace.post(mentioning(linus.session, " can you review this?"));
    const ada = await members.signIn(unique("Ada"));
    const { page } = ada;

    await ada.message("can you review this?").getByRole("paragraph").getByText(name, { exact: true }).hover();
    const card = cardOf(page, name);
    await expect(card).toContainText("Wrote a kernel");
    await card.getByRole("link", { name, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/users/${linus.session.user.id}$`));
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText(name);
    await expect(card).toBeHidden();
  });

  test("follows the author's name to their page on a click, rather than opening their card", async ({ members, participant }) => {
    const grace = await participant(unique("Grace"));
    const name = grace.session.user.name;
    await grace.say("Ask me anything");
    const ada = await members.signIn(unique("Ada"));
    const { page } = ada;

    await authorOf(ada.message("Ask me anything"), name).click();
    await expect(page).toHaveURL(new RegExp(`/users/${grace.session.user.id}$`));
    await page.waitForTimeout(PAST_CLOSING_MS);
    await expect(cardOf(page, name)).toHaveCount(0);
  });

  test("says (you) on your own card, which offers Edit profile, and closes on Escape", async ({ members }) => {
    const ada = await members.signIn(unique("Ada"));
    const { page } = ada;
    await ada.send("Morning");

    await authorOf(ada.message("Morning"), ada.name).hover();
    const card = cardOf(page, ada.name);
    await expect(card).toContainText(`${ada.name} (you)`);
    await expect(card.getByRole("button")).toHaveCount(0);
    await expect(card.getByRole("link", { name: "Edit profile" })).toHaveAttribute("href", "/users/me/profile");

    await page.keyboard.press("Escape");
    await expect(card).toBeHidden();
  });
});
