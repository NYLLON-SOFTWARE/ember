import type { Locator, Page } from "@playwright/test";
import { cookieHeader, createSession, signInAsAdministrator, useOwnAddress } from "../../fixtures";
import { expect, test, unique } from "./fixtures";

const box = async (locator: Locator) => {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error("Not visible");
  return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
};

/** How far in from its left and right edges an element's content starts. */
const sides = (locator: Locator) => locator.evaluate((element) => [getComputedStyle(element).paddingLeft, getComputedStyle(element).paddingRight]);

/** How far the page scrolls sideways. */
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

/** Waits for the drawer to finish sliding in, before pressing outside it or measuring it. */
const slidIn = (drawer: Locator) => drawer.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));

test.describe("Workspace layout", () => {
  test("puts the top bar over the rail, the conversations and the room, side by side on a desktop", async ({ members, request }) => {
    const ada = await members.signIn("Ada", { context: { viewport: { width: 1280, height: 800 } } });
    const bar = ada.page.getByRole("banner");
    const rail = ada.page.getByRole("navigation", { name: "Workspace" });
    const rooms = ada.page.getByRole("region", { name: "Rooms" });
    const header = ada.page.getByRole("navigation", { name: "Page" });

    // At Slack's sizes: a 40px bar, a 70px rail.
    expect(await box(bar)).toMatchObject({ x: 0, y: 0, width: 1280, height: 40 });
    expect(await box(rail)).toMatchObject({ x: 0, y: 40, width: 70, height: 760 });
    expect(await box(ada.page.getByRole("complementary", { name: "Conversations" }))).toMatchObject({ x: 70, y: 40, width: 280, height: 760 });
    expect(await box(header)).toMatchObject({ x: 350, y: 40, height: 60, width: 930 });
    // Back, Forward and History end 12px short of the conversations' edge, and the search field fills the room's column but 12px.
    const history = await box(bar.getByRole("button", { name: "History" }));
    expect(history).toMatchObject({ y: 7, width: 26, height: 26 });
    expect(history.x + history.width).toBe(338);
    expect(await box(bar.getByRole("button", { name: /^Search / }))).toMatchObject({ x: 350, y: 6, width: 918, height: 28 });
    expect(await sides(header)).toEqual(["22px", "22px"]);
    const roomsBox = await box(rooms);
    expect(roomsBox.x).toBeGreaterThan(70);
    expect(roomsBox.x + roomsBox.width).toBeLessThanOrEqual(350);
    // Its rows are 28px apart, as Slack's are.
    const [first, second] = await Promise.all([0, 1].map(async (index) => box(rooms.getByRole("link").nth(index))));
    expect(first!.height).toBe(28);
    expect(second!.y - first!.y).toBe(28);
    // A DM's row is 28px tall too, with the other person's avatar, or a group's faces, 20px across.
    const [grace, linus] = await Promise.all(["Grace", "Linus"].map((name) => createSession(request, unique(name))));
    for (const others of [[grace!], [grace!, linus!]]) {
      const response = await request.post("/api/directs", { data: { userIds: others.map(({ user }) => user.id) }, headers: { Cookie: cookieHeader(ada.session) } });
      expect(response.status(), await response.text()).toBe(201);
    }
    const directs = ada.page.getByRole("region", { name: "DMs" }).getByRole("link", { name: /^Direct message with / });
    await expect(directs).toHaveCount(2);
    for (const row of await directs.all()) {
      expect((await box(row)).height).toBe(28);
      expect(await box(row.locator(":scope > span").first())).toMatchObject({ width: 20, height: 20 });
    }
    // The rail starts with the workspace's logo, 36px square, 8px under the bar, as Slack's starts with its
    // workspace's icon, and Home 26px under it, its icon in a 36px tile with its name under the tile. The
    // conversations' heading, the workspace's name, is 16px in and level with the logo, as Slack's is.
    await expect(bar.getByRole("link", { name: "Ember home" })).toHaveCount(0);
    expect(await box(rail.getByRole("link", { name: "Ember home" }))).toMatchObject({ x: 17, y: 48, width: 36, height: 36 });
    const home = rail.getByRole("link", { name: "Home", exact: true });
    expect(await box(home)).toMatchObject({ x: 9, y: 110, width: 52, height: 56 });
    expect(await box(home.locator("[data-item]"))).toMatchObject({ x: 17, y: 110, width: 36, height: 36 });
    const name = await box(ada.page.getByRole("complementary", { name: "Conversations" }).getByRole("heading", { level: 2 }).first());
    expect(name).toMatchObject({ x: 86, y: 50, height: 28 });
    await expect(ada.page.getByRole("button", { name: "Open conversations" })).toBeHidden();
    await expect(ada.composer()).toBeInViewport({ ratio: 1 });
  });

  test("keeps the desktop layout just above 900px wide", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: { viewport: { width: 901, height: 700 } } });
    await expect(ada.page.getByRole("navigation", { name: "Workspace" })).toBeVisible();
    await expect(ada.page.getByRole("button", { name: "Open conversations" })).toBeHidden();
  });

  test("narrows the conversations to 230px from 901 to 1100px wide, and tightens the page's sides", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: { viewport: { width: 1100, height: 700 } } });
    const conversations = ada.page.getByRole("complementary", { name: "Conversations" });
    const header = ada.page.getByRole("navigation", { name: "Page" });
    const composer = ada.page.locator("footer").filter({ has: ada.composer() });
    const search = ada.page.getByRole("banner").getByRole("button", { name: /^Search / });
    for (const width of [1100, 1000, 901]) {
      await ada.page.setViewportSize({ width, height: 700 });
      expect(await box(conversations), `${width}px`).toMatchObject({ x: 70, width: 230 });
      expect(await box(header), `${width}px`).toMatchObject({ x: 300, width: width - 300 });
      expect(await box(search), `${width}px`).toMatchObject({ x: 300, width: width - 312 });
      expect(await sides(header)).toEqual(["18px", "18px"]);
      expect(await sides(conversations.locator(":scope > div"))).toEqual(["8px", "8px"]);
      expect(await sides(composer)).toEqual(["16px", "16px"]);
    }

    await ada.page.setViewportSize({ width: 1101, height: 700 });
    expect(await box(conversations)).toMatchObject({ x: 70, width: 280 });
    expect(await sides(header)).toEqual(["22px", "22px"]);
    expect(await sides(conversations.locator(":scope > div"))).toEqual(["8px", "8px"]);
  });

  test("doesn't scroll sideways from 320 to 1440px wide, and keeps the composer on a short phone screen", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: { viewport: { width: 320, height: 640 } } });
    for (const width of [320, 390, 768, 900, 901, 1100, 1440]) {
      await ada.page.setViewportSize({ width, height: 800 });
      expect(await overflow(ada.page), `${width}px`).toBeLessThanOrEqual(0);
    }
    await ada.page.setViewportSize({ width: 390, height: 420 });
    await expect(ada.composer()).toBeInViewport({ ratio: 1 });
  });

  test("scrolls a long page's content but never the layout around it, also when the address's fragment changes", async ({ members }) => {
    const ada = await members.signIn("Ada", { administrator: true, context: { viewport: { width: 1280, height: 800 } } });
    const bar = ada.page.getByRole("banner");
    const header = ada.page.getByRole("navigation", { name: "Page" });
    const main = ada.page.getByRole("main");
    const membership = ada.page.getByRole("region", { name: "Membership" });
    // Both run past the window, with icon buttons far down them whose names only screen readers get:
    // the profile's ends with your sign-in link, and Membership's with the people, yourself among them.
    // Scrolling the page itself, as a mouse wheel over the header would, moves nothing, while a wheel
    // over their content scrolls it.
    for (const [path, shown] of [
      ["/users/me/profile", ada.page.getByRole("textbox", { name: "Use this link to login automatically on another device" })],
      ["/account/edit#membership-settings", membership.getByRole("link", { name: "My settings" })],
    ] as const) {
      await ada.page.goto(path);
      await expect(shown).toBeAttached();
      await ada.page.evaluate(() => window.scrollBy(0, 400));
      expect(await box(bar), path).toMatchObject({ y: 0 });
      expect(await box(header), path).toMatchObject({ y: 40 });
      await main.hover();
      await ada.page.mouse.wheel(0, 400);
      await expect.poll(() => main.evaluate((element) => element.scrollTop), { message: path }).toBeGreaterThan(0);
      expect(await box(bar), path).toMatchObject({ y: 0 });
      expect(await box(header), path).toMatchObject({ y: 40 });
    }

    // Going to another section by the address's fragment, as typing it in does, leaves the layout where it is too.
    await ada.page.evaluate(() => void (location.hash = "#community-settings"));
    await expect(ada.page.getByRole("heading", { name: "Basic community settings" })).toBeVisible();
    await ada.page.evaluate(() => void (location.hash = "#membership-settings"));
    await expect(membership).toBeVisible();
    await ada.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await box(bar)).toMatchObject({ y: 0 });
    expect(await box(header)).toMatchObject({ y: 40 });
  });

  test("uses Ember's palette and 14px text, light and dark, with Slack's 18px page title, 15px composer and rail names in the ink", async ({ members }) => {
    const palettes = {
      light: { canvas: "rgb(255, 255, 255)", surface: "rgb(250, 250, 250)", hover: "rgb(242, 242, 242)", border: "rgb(229, 229, 229)", muted: "rgb(115, 115, 115)", ink: "rgb(23, 23, 23)" },
      dark: { canvas: "rgb(23, 23, 23)", surface: "rgb(28, 28, 28)", hover: "rgb(40, 40, 40)", border: "rgb(52, 52, 52)", muted: "rgb(163, 163, 163)", ink: "rgb(245, 245, 245)" },
    };
    for (const [colorScheme, colors] of Object.entries(palettes) as [keyof typeof palettes, (typeof palettes)["light"]][]) {
      const { page } = await members.signIn(colorScheme === "light" ? "Ada" : "Grace", { context: { colorScheme, viewport: { width: 1280, height: 800 } } });
      const header = page.getByRole("navigation", { name: "Page" });
      await expect(page.locator("body")).toHaveCSS("font-size", "14px");
      await expect(page.locator("body")).toHaveCSS("line-height", "21px");
      await expect(page.locator("body")).toHaveCSS("background-color", colors.surface);
      await expect(header).toHaveCSS("background-color", colors.canvas);
      await expect(header).toHaveCSS("border-bottom-color", colors.border);
      await expect(header.getByRole("heading", { level: 1 })).toHaveCSS("color", colors.ink);
      await expect(header.getByRole("heading", { level: 1 })).toHaveCSS("font-size", "18px");
      await expect(page.locator("form.composer lexxy-editor")).toHaveCSS("font-size", "15px");
      // The rail's icons and names are in the ink, as Slack's are white, the page shown's and the others'.
      const rail = page.getByRole("navigation", { name: "Workspace" });
      await expect(rail.getByRole("link", { name: "Home", exact: true })).toHaveCSS("color", colors.ink);
      await expect(rail.getByRole("link", { name: "DMs", exact: true })).toHaveCSS("color", colors.ink);
      await expect(page.getByRole("region", { name: "Rooms" }).getByRole("link", { name: "general" })).toHaveCSS("background-color", colors.hover);
      await expect(page.getByRole("heading", { name: "DMs" })).toHaveCSS("color", colors.muted);
    }
  });

  test("sets its text in Lato, Slack's typeface, from Ember's own files, which the page fetches as it loads", async ({ members, browserName }) => {
    const { page } = await members.signIn("Ada", { context: { viewport: { width: 1280, height: 800 } } });
    await expect(page.locator("body")).toHaveCSS("font-family", /^"?Lato"?, -apple-system, /);
    // The regular, bold and black faces every page shows load: its text, the rail's names and the room's name.
    const loaded = () =>
      page.evaluate(async () => {
        await document.fonts.ready;
        const weights: Record<string, string> = { normal: "400", bold: "700" };
        return [...document.fonts].filter((face) => face.status === "loaded").map((face) => `${face.family.replaceAll('"', "")} ${weights[face.weight] ?? face.weight} ${face.style}`);
      });
    await expect.poll(loaded).toEqual(expect.arrayContaining(["Lato 400 normal", "Lato 700 normal", "Lato 900 normal"]));
    // index.html preloads them, and Chromium uses what it preloaded rather than fetching them again.
    const preloaded = await page.locator('link[rel="preload"][as="font"]').evaluateAll((links) => links.map((link) => (link as HTMLLinkElement).href));
    expect(preloaded).toHaveLength(3);
    for (const href of preloaded) {
      expect(new URL(href).pathname).toMatch(/^\/assets\/lato-latin-(400|700|900)-normal-[\w-]+\.woff2$/);
      if (browserName === "chromium") expect(await page.evaluate((url) => performance.getEntriesByName(url, "resource").length, href)).toBe(1);
    }
  });
});

test.describe("Conversations drawer on phones", () => {
  const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };

  test("moves the conversations into a drawer at 900px wide and below, opened from a 56px header", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: { viewport: { width: 900, height: 700 } } });
    await expect(ada.page.getByRole("navigation", { name: "Workspace" })).toBeHidden();
    await expect(ada.page.getByRole("complementary", { name: "Conversations" })).toBeHidden();
    const header = ada.page.getByRole("navigation", { name: "Page" });
    expect(await box(header)).toMatchObject({ x: 0, y: 0, height: 56, width: 900 });
    expect(await sides(header)).toEqual(["8px", "8px"]);
    // Its 44px buttons sit in the middle of it, the menu button first.
    expect(await box(ada.page.getByRole("button", { name: "Open conversations" }))).toMatchObject({ x: 8, y: 6, width: 44, height: 44 });
    expect(await box(header.getByRole("link", { name: "Settings for this room" }))).toMatchObject({ x: 848, y: 6, width: 44, height: 44 });
    await expect(header.getByRole("heading", { level: 1 })).toHaveCSS("font-size", "16px");
  });

  test("opens the drawer from the header and closes it on choosing a room", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: phone });
    const open = ada.page.getByRole("button", { name: "Open conversations" });
    await expect(open).toHaveAttribute("aria-expanded", "false");
    await open.click();
    const drawer = ada.page.getByRole("dialog", { name: "Conversations" });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole("navigation", { name: "Workspace" })).toBeVisible();
    await expect(drawer.getByRole("complementary", { name: "Conversations" })).toBeVisible();
    // Opening it focuses its close button. Everything behind it is hidden from assistive tech, the
    // menu button too, which is named for closing it.
    await expect(drawer.getByRole("button", { name: "Close conversations" })).toBeFocused();
    await expect(ada.page.getByRole("button", { name: "Close conversations", expanded: true, includeHidden: true })).toBeAttached();
    // The backdrop dims the page behind it.
    await expect(ada.page.locator("[data-slot=sheet-overlay]")).toHaveCSS("background-color", "rgba(0, 0, 0, 0.4)");

    await drawer.getByRole("region", { name: "Rooms" }).getByRole("link", { name: /random/ }).click();
    await expect(drawer).toHaveCount(0);
    await expect(ada.page.getByRole("heading", { level: 1 })).toHaveText("random");
    // Focus goes to the new page's menu button.
    await expect(ada.page.getByRole("button", { name: "Open conversations" })).toBeFocused();
  });

  test("closes the drawer with Escape, the close button or a tap outside, giving focus back to its button", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: phone });
    const open = ada.page.getByRole("button", { name: "Open conversations" });
    const drawer = ada.page.getByRole("dialog", { name: "Conversations" });

    await open.click();
    await expect(drawer).toBeVisible();
    await ada.page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(open).toBeFocused();

    await open.click();
    await drawer.getByRole("button", { name: "Close conversations" }).click();
    await expect(drawer).toHaveCount(0);
    await expect(open).toBeFocused();

    await open.click();
    await expect(drawer).toBeVisible();
    // Radix starts listening for presses outside a moment after the drawer appears, so press once it
    // has slid in, as a person would.
    await slidIn(drawer);
    await ada.page.mouse.click(380, 400);
    await expect(drawer).toHaveCount(0);
    await expect(open).toBeFocused();
  });

  test("closes the drawer when the window widens past 900px, leaving the page usable", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: { viewport: { width: 900, height: 700 } } });
    await ada.page.getByRole("button", { name: "Open conversations" }).click();
    await expect(ada.page.getByRole("dialog", { name: "Conversations" })).toBeVisible();

    await ada.page.setViewportSize({ width: 1000, height: 700 });
    await expect(ada.page.getByRole("dialog", { name: "Conversations" })).toHaveCount(0);
    await expect(ada.page.locator("[data-slot=sheet-overlay]")).toHaveCount(0);
    await ada.composer().click();
    await expect(ada.composer()).toBeFocused();

    // Narrowing again doesn't bring it back.
    await ada.page.setViewportSize({ width: 900, height: 700 });
    await expect(ada.page.getByRole("button", { name: "Open conversations" })).toHaveAttribute("aria-expanded", "false");
    await expect(ada.page.getByRole("dialog", { name: "Conversations" })).toHaveCount(0);
  });

  test("keeps keyboard focus inside the open drawer", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: phone });
    await ada.page.getByRole("button", { name: "Open conversations" }).click();
    const drawer = ada.page.getByRole("dialog", { name: "Conversations" });
    await expect(drawer).toBeVisible();
    for (const key of [...Array<string>(20).fill("Tab"), ...Array<string>(20).fill("Shift+Tab")]) {
      await ada.page.keyboard.press(key);
      expect(await ada.page.evaluate(() => document.activeElement?.closest("[role=dialog]") != null), key).toBe(true);
    }
  });

  test("slides the drawer in over 180ms, unless reduced motion is asked for", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: phone });
    await ada.page.getByRole("button", { name: "Open conversations" }).click();
    const drawer = ada.page.getByRole("dialog", { name: "Conversations" });
    await expect(drawer).toHaveCSS("animation-duration", "0.18s");
    await expect(drawer).toHaveCSS("animation-timing-function", "ease");

    const still = await members.signIn("Grace", { context: { ...phone, reducedMotion: "reduce" } });
    await still.page.getByRole("button", { name: "Open conversations" }).click();
    await expect(still.page.getByRole("dialog", { name: "Conversations" })).toHaveCSS("animation-name", "none");
  });

  test("closes the drawer on following a link to the page shown, but not on opening it in a new tab", async ({ members, rooms }) => {
    const ada = await members.signIn("Ada", { context: phone });
    await ada.page.getByRole("button", { name: "Open conversations" }).click();
    const drawer = ada.page.getByRole("dialog", { name: "Conversations" });
    const general = drawer.getByRole("link", { name: "general" });

    const tab = ada.page.context().waitForEvent("page");
    await general.click({ modifiers: ["ControlOrMeta"] });
    await (await tab).close();
    // Still open, where one sliding out would still show: its button still offers to close it.
    await expect(ada.page.getByRole("button", { name: "Close conversations", expanded: true, includeHidden: true })).toBeAttached();

    await general.click();
    await expect(drawer).toHaveCount(0);
    await expect(ada.page).toHaveURL(new RegExp(`/rooms/${rooms.general.id}$`));
  });

  test("keeps the room, the drawer and the settings pages on screen at 320, 390 and 768px wide", async ({ members, rooms }) => {
    const ada = await members.signIn("Ada", { context: phone });
    const drawer = ada.page.getByRole("dialog", { name: "Conversations" });
    for (const width of [320, 390, 768]) {
      await ada.page.setViewportSize({ width, height: 844 });
      await ada.page.goto(`/rooms/${rooms.general.id}`);
      await expect(ada.composer()).toBeInViewport({ ratio: 1 });
      expect(await overflow(ada.page), `${width}px room`).toBeLessThanOrEqual(0);

      await ada.page.getByRole("button", { name: "Open conversations" }).click();
      await slidIn(drawer);
      const bounds = await box(drawer);
      expect(bounds.x, `${width}px drawer`).toBe(0);
      expect(bounds.x + bounds.width, `${width}px drawer`).toBeLessThanOrEqual(width - 16);
      expect(await overflow(ada.page), `${width}px drawer`).toBeLessThanOrEqual(0);

      for (const [path, title] of [
        ["/account/edit", "Basic community settings"],
        ["/rooms/opens/new", "New room"],
      ] as const) {
        await ada.page.goto(path);
        await expect(ada.page.getByRole("heading", { level: 1, name: title })).toBeVisible();
        expect(await overflow(ada.page), `${width}px ${path}`).toBeLessThanOrEqual(0);
        expect((await box(ada.page.getByRole("main"))).width, `${width}px ${path}`).toBeLessThanOrEqual(width);
      }
    }
  });

  test("makes every row and button in the drawer at least 44px tall", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: phone });
    await ada.page.getByRole("button", { name: "Open conversations" }).click();
    const drawer = ada.page.getByRole("dialog", { name: "Conversations" });
    await expect(drawer).toBeVisible();
    const controls = await drawer.locator("a, button").filter({ visible: true }).all();
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) {
      const name = (await control.getAttribute("aria-label")) ?? (await control.innerText());
      expect((await box(control)).height, name).toBeGreaterThanOrEqual(44);
    }
  });
});

test.describe("Landmarks and names", () => {
  test("starts Tab at Skip to main content, shown under the page header's start, which focuses the main content", async ({ members, rooms }) => {
    // The composer takes focus as its editor's code arrives, unless you've moved it, so Tab would start there
    // when the code came first. Holding the code until Tab has moved focus keeps that from racing the test.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const ada = await members.signIn("Ada", {
      context: { viewport: { width: 1280, height: 800 } },
      beforeOpen: async (page) => {
        await page.route(/\/assets\/rich-text-editor-[^/]+\.js$/, async (route) => {
          await held;
          await route.continue();
        });
      },
    });
    const skip = ada.page.getByRole("link", { name: "Skip to main content" });
    expect((await box(skip)).width).toBeLessThanOrEqual(1);
    await ada.page.keyboard.press("Tab");
    await expect(skip).toBeFocused();
    release();
    await expect(ada.composer()).toBeVisible();
    await expect(skip).toBeFocused();
    expect(await box(skip)).toMatchObject({ y: 104 });
    await expect(skip).toBeInViewport({ ratio: 1 });

    await ada.page.keyboard.press("Enter");
    await expect(ada.page.getByRole("main")).toBeFocused();
    await expect(ada.page).toHaveURL(new RegExp(`/rooms/${rooms.general.id}$`));
    await ada.page.keyboard.press("Tab");
    expect(await ada.page.evaluate(() => document.activeElement?.closest("main") != null)).toBe(true);
  });
});

test.describe("Community settings page", () => {
  test("puts community settings' links in a 244px column beside the page, in a strip under the header at 900px and below, and each icon over its label at 500px and below", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await useOwnAddress(page);
    await page.goto("/account/edit");
    await signInAsAdministrator(page);
    const links = page.getByRole("navigation", { name: "Community settings" });
    const membership = links.getByRole("link", { name: "Membership" });
    const [icon, label] = [membership.locator("svg"), membership.getByText("Membership")];

    // Where the conversations would be, under the header, which spans both, under the top bar, whose search field starts past them.
    expect(await box(page.getByRole("navigation", { name: "Page" }))).toMatchObject({ x: 70, y: 40, width: 1210, height: 60 });
    expect(await box(links)).toMatchObject({ x: 70, y: 100, width: 244, height: 700 });
    expect(await box(page.getByRole("main"))).toMatchObject({ x: 314, y: 100, width: 966 });
    expect(await box(page.getByRole("banner").getByRole("button", { name: /^Search / }))).toMatchObject({ x: 314, y: 6 });

    for (const width of [900, 501, 500, 320]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await box(links), `${width}px`).toMatchObject({ x: 0, width });
      // The strip scrolls sideways when its links don't fit, and the page doesn't.
      expect(await overflow(page), `${width}px`).toBeLessThanOrEqual(0);
      const [iconBox, labelBox] = [await box(icon), await box(label)];
      if (width > 500) expect(iconBox.x + iconBox.width, `${width}px`).toBeLessThanOrEqual(labelBox.x);
      else expect(iconBox.y + iconBox.height, `${width}px`).toBeLessThanOrEqual(labelBox.y);
    }
  });
});

test.describe("Empty room", () => {
  test("welcomes people to a room nobody has written in", async ({ members }) => {
    const ada = await members.signIn("Ada");
    await expect(ada.page.getByRole("heading", { name: "Welcome to #general" })).toBeVisible();
    await expect(ada.page.getByText("This is the very beginning of the room. Say hello!")).toBeVisible();
  });
});
