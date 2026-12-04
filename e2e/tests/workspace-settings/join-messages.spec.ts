import { JOIN_LINE_ROOM_SIZE } from "@ember/protocol";
import type { Page } from "@playwright/test";
import { expect, test } from "../../fixtures";
import { signInAsAdministrator, useOwnAddress } from "../../fixtures";
import { join } from "./fixtures";

const JOIN_MESSAGES = "Show a message when people join rooms";

/** Turns Show a message when people join rooms on or off in General settings, which `page` shows, and saves it. */
async function showJoinMessages(page: Page, on: boolean): Promise<void> {
  const show = page.getByRole("switch", { name: JOIN_MESSAGES });
  await expect(show).toBeVisible();
  if ((await show.isChecked()) === on) return;
  await show.click();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("alert")).toHaveText("Changes saved.");
  await expect(show).toBeChecked({ checked: on });
}

test.describe("Show a message when people join rooms (setting)", () => {
  test("the administrator turns it on, and someone who joins with the link has a line in general that everyone there sees", async ({ page, browser, baseURL }) => {
    await useOwnAddress(page);
    await page.goto("/account/edit#membership-settings");
    await signInAsAdministrator(page);
    const link = await page.getByRole("textbox", { name: "Share to invite more people" }).inputValue();
    await page.getByRole("navigation", { name: "Community settings" }).getByRole("link", { name: "General", exact: true }).click();
    // First run turned it off for the other suites, though a server kept from an earlier run may have it on still.
    const show = page.getByRole("switch", { name: JOIN_MESSAGES });
    await expect(show).toHaveAccessibleDescription(`Post a line in each room as someone joins it. When it's off, only private rooms and rooms of ${JOIN_LINE_ROOM_SIZE} people or fewer do.`);

    try {
      await showJoinMessages(page, true);
      // Saved, so it's on after a reload too.
      await page.reload();
      await expect(show).toBeChecked();

      await page.getByRole("link", { name: "Home", exact: true }).click();
      await page.getByRole("complementary", { name: "Conversations" }).getByRole("link", { name: "general" }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("general");
      await expect(page.getByRole("log", { name: "Messages in general" })).not.toHaveAttribute("aria-busy");
      const name = `Grace ${crypto.randomUUID().slice(0, 8)}`;
      const grace = await join(browser, baseURL!, link, name);

      // At once, without being loaded again, under their name.
      const lineIn = (tab: Page) => tab.getByRole("article").filter({ hasText: name }).filter({ hasText: "joined #general" });
      await expect(lineIn(page)).toHaveCount(1);
      // In general for them too, which is home for them.
      await expect(grace.getByRole("heading", { level: 1 })).toHaveText("general");
      await expect(lineIn(grace)).toHaveCount(1);
      await grace.context().close();
    } finally {
      await page.goto("/account/edit");
      await showJoinMessages(page, false);
    }
  });
});
