import { THEME_NAMES } from "@ember/protocol";
import { cookieHeader, editorField, openRoom, SAME_ORIGIN, signInAs } from "../../fixtures";
import { expect, hasDrawerLayout, REACTION_PILLS, test } from "./fixtures";

// The other phone specs look at the workspace's Basic (first-run/setup.spec.ts). These look at Ember's
// theme, which a new workspace has, chosen as the person's own.
test.beforeEach(async ({ page, request, session }) => {
  const chosen = await request.put("/api/users/me/theme", { data: { theme: "ember" }, headers: { Cookie: cookieHeader(session), ...SAME_ORIGIN } });
  expect(chosen.status(), await chosen.text()).toBe(200);
  await signInAs(page, session);
});

test("a room fits the phone in Ember's theme, and so does its drawer", async ({ page, room, participant, screenIsFine }) => {
  const ada = await participant("Ada");
  const parent = await ada.say("Who's bringing snacks?");
  await ada.reply(parent.id, "I'll bring fruit");
  await ada.say("And someone bring napkins, please");
  await openRoom(page, room);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "ember");
  await screenIsFine({ denseTargets: [REACTION_PILLS] });

  if (hasDrawerLayout(page)) {
    await page.getByRole("button", { name: "Open conversations" }).tap();
    await expect(page.getByRole("dialog", { name: "Conversations" })).toBeVisible();
    await screenIsFine();
  }
});

test("a thread fits the phone in Ember's theme", async ({ page, room, participant, screenIsFine }) => {
  const ada = await participant("Ada");
  const parent = await ada.say("Who's bringing snacks?");
  await ada.reply(parent.id, "I'll bring fruit");
  await openRoom(page, room);

  await page.getByRole("article").filter({ hasText: "Who's bringing snacks?" }).getByRole("link", { name: /^1 reply\b/ }).tap();
  const thread = page.getByRole("complementary", { name: "Thread" });
  await expect(thread.getByRole("article").filter({ hasText: "I'll bring fruit" })).toBeVisible();
  await expect(editorField(thread, "Write a reply")).toBeVisible();
  await screenIsFine();
});

test("the themes on Your profile fit the phone, two to a row, each shown at once as it's chosen", async ({ page, screenIsFine }) => {
  await page.goto("/users/me/profile");
  const themes = page.getByRole("group", { name: "Theme" }).getByRole("radio");
  await expect(themes).toHaveCount(THEME_NAMES.length);
  await themes.first().scrollIntoViewIfNeeded();
  const [basic, ember] = await Promise.all([themes.nth(0).boundingBox(), themes.nth(1).boundingBox()]);
  expect(ember!.y).toBe(basic!.y);
  await screenIsFine();

  const neon = page.getByRole("radio", { name: "Neon" });
  await neon.scrollIntoViewIfNeeded();
  await neon.tap();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "neon");
  await expect(neon).toBeChecked();
  await screenIsFine();
});
