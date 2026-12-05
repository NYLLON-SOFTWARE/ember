import { THEME_NAMES, type ThemeName } from "@ember/protocol";
import type { Page } from "@playwright/test";
import { expect, test, type Member } from "./fixtures";

// The main test server's workspace has Basic (first-run/setup.spec.ts), so each person here sees it until
// they choose their own. The workspace's own theme is changed on the second server
// (workspace-settings/themes.spec.ts).

const html = (page: Page) => page.locator("html");
const themeColors = (page: Page) => page.locator('meta[name="theme-color"]').evaluateAll((metas) => metas.map((meta) => (meta as HTMLMetaElement).content));
const themes = (page: Page) => page.getByRole("group", { name: "Theme" });

/** How far the page scrolls sideways. */
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

/** Chooses `theme` as `member`'s own, as Your profile does, and waits for their page to show it. */
async function choose(member: Member, theme: ThemeName) {
  const status = await member.page.evaluate(
    async (theme) => (await fetch("/api/users/me/theme", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ theme }) })).status,
    theme,
  );
  expect(status).toBe(200);
  if (theme === "basic") await expect(html(member.page)).not.toHaveAttribute("data-theme");
  else await expect(html(member.page)).toHaveAttribute("data-theme", theme);
}

test.describe("Themes", () => {
  test("each person chooses their own on their profile, which every tab of theirs shows at once, and the next visit from its first paint", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: { colorScheme: "light" } });
    const otherTab = await ada.page.context().newPage();
    await otherTab.goto("/");
    await expect(otherTab.getByRole("navigation", { name: "Workspace" })).toBeVisible();
    await expect(html(otherTab)).not.toHaveAttribute("data-theme");

    await ada.page.goto("/users/me/profile");
    const basic = themes(ada.page).getByRole("radio", { name: "Basic" });
    await expect(themes(ada.page).getByRole("radio")).toHaveCount(THEME_NAMES.length);
    await expect(basic).toBeChecked();
    await expect(basic).toHaveAccessibleDescription("Workspace default");

    await themes(ada.page).getByRole("radio", { name: "Lagoon" }).check();
    await expect(html(ada.page)).toHaveAttribute("data-theme", "lagoon");
    expect(await themeColors(ada.page)).toEqual(["#d9f0f6", "#d9f0f6"]);
    await expect(html(otherTab)).toHaveAttribute("data-theme", "lagoon");

    // With the app's scripts blocked, only the inline script in index.html can show it.
    await otherTab.route("**/assets/*.js", (route) => route.abort());
    await otherTab.reload();
    await expect(otherTab.locator("#root")).toBeEmpty();
    await expect(html(otherTab)).toHaveAttribute("data-theme", "lagoon");
    expect(await themeColors(otherTab)).toEqual(["#d9f0f6", "#d9f0f6"]);

    // A browser that has never shown it shows it once it knows who's signed in, as it's kept with their account.
    const elsewhere = await (await ada.page.context().browser()!.newContext({ baseURL: new URL(ada.page.url()).origin })).newPage();
    await elsewhere.context().addCookies([ada.session.cookie]);
    await elsewhere.goto("/users/me/profile");
    await expect(html(elsewhere)).toHaveAttribute("data-theme", "lagoon");
    await expect(themes(elsewhere).getByRole("radio", { name: "Lagoon" })).toBeChecked();

    // Choosing the workspace's puts them back on it, to follow it from then on.
    const saved = ada.page.waitForRequest((request) => request.url().endsWith("/api/users/me/theme"));
    await basic.check();
    expect((await saved).postDataJSON()).toEqual({ theme: null });
    await expect(html(ada.page)).not.toHaveAttribute("data-theme");
    await expect(html(elsewhere)).not.toHaveAttribute("data-theme");
    expect(await themeColors(ada.page)).toEqual(["#ffffff", "#ffffff"]);
    await elsewhere.context().close();
  });

  test("goes through the themes with the arrow keys, showing each, and keeps the last", async ({ members }) => {
    const ada = await members.signIn("Ada");
    await ada.page.goto("/users/me/profile");
    const basic = themes(ada.page).getByRole("radio", { name: "Basic" });
    await basic.focus();
    await ada.page.keyboard.press("ArrowRight");
    await expect(html(ada.page)).toHaveAttribute("data-theme", "ember");
    await ada.page.keyboard.press("ArrowRight");
    await ada.page.keyboard.press("ArrowRight");
    await expect(themes(ada.page).getByRole("radio", { name: "Lilac" })).toBeFocused();
    await expect(html(ada.page)).toHaveAttribute("data-theme", "lilac");

    await ada.page.reload();
    await expect(themes(ada.page).getByRole("radio", { name: "Lilac" })).toBeChecked();
    await expect(html(ada.page)).toHaveAttribute("data-theme", "lilac");
  });

  // A test for each, since all of them take WebKit longer than a test may.
  for (const theme of THEME_NAMES) {
    test(`${theme} doesn't scroll the page sideways from 320 to 1440px wide, in light or dark, and keeps the composer on screen`, async ({ members }) => {
      const ada = await members.signIn("Ada", { context: { colorScheme: "light", viewport: { width: 1280, height: 800 } } });
      await choose(ada, theme);
      for (const colorScheme of ["light", "dark"] as const) {
        await ada.page.emulateMedia({ colorScheme });
        for (const width of [320, 390, 900, 901, 1180, 1440]) {
          await ada.page.setViewportSize({ width, height: 800 });
          expect(await overflow(ada.page), `${colorScheme}, ${width}px`).toBeLessThanOrEqual(0);
          await expect(ada.composer(), `${colorScheme}, ${width}px`).toBeInViewport({ ratio: 1 });
        }
      }
    });
  }

  test("sets the page as a card inset from the window's edges, its header rounded, on the frame's gradient", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: { colorScheme: "light", viewport: { width: 1280, height: 800 } } });
    await choose(ada, "ember");
    const header = ada.page.getByRole("navigation", { name: "Page" });
    const rect = (await header.boundingBox())!;
    // 8px short of the window's right edge, as the card is, which starts beside the conversations.
    expect(Math.round(rect.x)).toBe(350);
    expect(Math.round(rect.x + rect.width)).toBe(1272);
    await expect(header).toHaveCSS("border-top-left-radius", "12px");
    await expect(ada.page.getByRole("banner")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    expect(await ada.page.locator("[data-frame]").first().evaluate((frame) => getComputedStyle(frame).backgroundImage)).toContain("gradient");
  });
});
