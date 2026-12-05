import { MAX_WEBSITE_LENGTH, websiteLabelOf } from "@ember/protocol";
import { cookieHeader, createSession, openRoom, signInAs, signInAsAdministrator, useOwnAddress } from "../../fixtures";
import { expect, test } from "./fixtures";

/** A name as long as the server takes, with a run that only breaks anywhere. */
const LONG_NAME = "Augusta-Ada-King-Noel-Countess-of-Lovelace-Byron";
/** A bio as long as the server takes, all one run, as a pasted link is. */
const LONG_BIO = `https://example.com/${"analytical-engine-".repeat(10)}`.padEnd(200, "x");
/** A website as long as the server keeps, which a phone's card cuts short and someone's page wraps. */
const LONG_WEBSITE = `https://engine.example/${"analytical-engine-".repeat(10)}`.slice(0, MAX_WEBSITE_LENGTH);

// Asking for the test's room makes it the only one in the sidebar, which wider phones show beside the page.
test.beforeEach(async ({ page, session, room: _ }) => {
  await signInAs(page, session);
});

test("someone's page, with a long name, bio and website, fits the phone with its DM button easy to tap", async ({ page, request, screenIsFine }) => {
  const person = await createSession(request, LONG_NAME);
  const response = await request.patch("/api/users/me/profile", { data: { bio: LONG_BIO, website: LONG_WEBSITE }, headers: { Cookie: cookieHeader(person) } });
  expect(response.status(), await response.text()).toBe(200);

  await page.goto(`/users/${person.user.id}`);
  await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText(LONG_NAME);
  await expect(page.getByRole("main").getByRole("link", { name: websiteLabelOf(LONG_WEBSITE) })).toHaveAttribute("href", LONG_WEBSITE);
  await expect(page.getByRole("button", { name: `Ping ${LONG_NAME}` })).toBeVisible();
  await screenIsFine();
});

test("your own page fits the phone with the pencil to your profile in the top bar", async ({ page, session, screenIsFine }) => {
  await page.goto(`/users/${session.user.id}`);
  await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText(session.user.name);
  await expect(page.getByRole("navigation", { name: "Page" }).getByRole("link", { name: "Edit my profile" })).toBeVisible();
  await screenIsFine();
});

test("an administrator's view of someone's page fits the phone, down to their sign-in link and Ban", async ({ page, request, screenIsFine }) => {
  const person = await createSession(request, LONG_NAME);
  await useOwnAddress(page);
  await page.goto("/session/new");
  await signInAsAdministrator(page);
  await expect(page).not.toHaveURL(/\/session\/new$/);

  await page.goto(`/users/${person.user.id}`);
  const link = page.getByRole("textbox", { name: "Share to get them back into their account" });
  await link.scrollIntoViewIfNeeded();
  await expect(link).toBeInViewport();
  await screenIsFine();
  const ban = page.getByRole("button", { name: `Ban ${LONG_NAME}` });
  await ban.scrollIntoViewIfNeeded();
  await expect(ban).toBeInViewport();
  await screenIsFine();
});

test("someone's card opens on a tap of their avatar in a message, in place of their page, fits the phone with Message easy to tap, and a tap outside closes it", async ({ page, participant, request, room, screenIsFine }) => {
  const person = await participant(LONG_NAME);
  const response = await request.patch("/api/users/me/profile", { data: { bio: LONG_BIO, website: LONG_WEBSITE }, headers: { Cookie: cookieHeader(person.session) } });
  expect(response.status(), await response.text()).toBe(200);
  await person.say("Hello from the engine room");
  await openRoom(page, room);

  const message = page.getByRole("article").filter({ hasText: "Hello from the engine room" });
  await message.getByRole("link", { name: `${LONG_NAME} – ${LONG_BIO}` }).tap();
  const card = page.getByRole("dialog", { name: LONG_NAME });
  await expect(card).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/rooms/${room.id}$`));
  // A tap takes focus into it, as into a dialog.
  await expect(card.getByRole("button", { name: `Message ${LONG_NAME}` })).toBeFocused();
  await expect(card.getByRole("link", { name: websiteLabelOf(LONG_WEBSITE) })).toHaveAttribute("href", LONG_WEBSITE);
  await screenIsFine();

  // A tap outside it, above it or else below it, closes it, as the page under it takes no taps meanwhile.
  const shown = (await card.boundingBox())!;
  await page.touchscreen.tap(shown.x + shown.width / 2, shown.y > 60 ? shown.y - 30 : shown.y + shown.height + 30);
  await expect(card).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/rooms/${room.id}$`));
});
