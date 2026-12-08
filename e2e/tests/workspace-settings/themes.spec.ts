import { THEME_NAMES } from "@ember/protocol";
import type { Page } from "@playwright/test";
import { expect, test } from "../../fixtures";
import { SAME_ORIGIN, signInAsAdministrator, useOwnAddress } from "../../fixtures";
import { join } from "./fixtures";

const html = (page: Page) => page.locator("html");

test.describe("The workspace's theme", () => {
  test("the administrator chooses it in Custom styles, which everyone who hasn't chosen their own sees at once, sign-in included", async ({ page, browser, baseURL }) => {
    await useOwnAddress(page);
    await page.goto("/account/edit#membership-settings");
    await signInAsAdministrator(page);
    const joinLink = await page.getByRole("textbox", { name: "Share to invite more people" }).inputValue();
    const grace = await join(browser, baseURL!, joinLink, "Grace Hopper");
    const linus = await join(browser, baseURL!, joinLink, "Linus Torvalds");
    // Linus chooses his own, which the workspace's doesn't change.
    const chosen = await linus.evaluate(
      async () => (await fetch("/api/users/me/theme", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ theme: "neon" }) })).status,
    );
    expect(chosen).toBe(200);
    await expect(html(linus)).toHaveAttribute("data-theme", "neon");
    await expect(html(grace)).not.toHaveAttribute("data-theme");

    try {
      await page.getByRole("navigation", { name: "Community settings" }).getByRole("link", { name: "Custom styles" }).click();
      const themes = page.getByRole("region", { name: "Theme" }).getByRole("radio");
      await expect(themes).toHaveCount(THEME_NAMES.length);
      await expect(page.getByRole("region", { name: "Theme" }).getByRole("radio", { name: "Basic" })).toBeChecked();

      await page.getByRole("region", { name: "Theme" }).getByRole("radio", { name: "Sand" }).check();
      await expect(html(page)).toHaveAttribute("data-theme", "sand");
      await expect(html(grace)).toHaveAttribute("data-theme", "sand");
      await expect(html(linus)).toHaveAttribute("data-theme", "neon");

      // Grace's profile calls it the workspace's default.
      await grace.goto("/users/me/profile");
      const sand = grace.getByRole("group", { name: "Theme" }).getByRole("radio", { name: "Sand" });
      await expect(sand).toBeChecked();
      await expect(sand).toHaveAccessibleDescription("Workspace default");

      // Signed out, the sign-in page has it too.
      const signedOut = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
      const signIn = await signedOut.newPage();
      await signIn.goto("/");
      await expect(signIn.getByRole("heading", { level: 1 })).toHaveText(/^Sign in to /);
      await expect(html(signIn)).toHaveAttribute("data-theme", "sand");
      await signedOut.close();
    } finally {
      // Back to Basic, as the other suites expect the workspace (first-run/setup.spec.ts).
      const basic = await page.request.patch("/api/account", { headers: SAME_ORIGIN, data: { theme: "basic" } });
      expect(basic.status(), await basic.text()).toBe(200);
    }
    await expect(html(grace)).not.toHaveAttribute("data-theme");
    await expect(html(linus)).toHaveAttribute("data-theme", "neon");
    await grace.context().close();
    await linus.context().close();
  });
});
