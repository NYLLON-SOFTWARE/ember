import { cookieHeader, editorField, openRoom, signInAs } from "../../fixtures";
import { expect, openKeyboard, test } from "./fixtures";

test.beforeEach(async ({ page, session }) => {
  await signInAs(page, session);
});

test("Enter starts a new line on a phone, and Send posts", async ({ page, room }) => {
  await openRoom(page, room);
  const composer = editorField(page, "Write a message");
  await composer.tap();
  // Phone keyboards have no Shift+Enter, so Enter has to start the new paragraph.
  await page.keyboard.type("First line");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Second line");
  await expect(composer.locator("p")).toHaveText(["First line", "Second line"]);
  await expect(page.getByRole("article")).toHaveCount(0);

  await page.getByRole("button", { name: "Send Message" }).tap();
  await expect(page.getByRole("article").filter({ hasText: "First line" })).toContainText("Second line");
  await expect(composer).toHaveText("");
});

test("sending keeps the keyboard up", async ({ page, room }) => {
  await openRoom(page, room);
  const composer = editorField(page, "Write a message");
  await composer.tap();
  await page.keyboard.type("Hello");
  // A blur would drop the keyboard and, with resizes-content, resize the whole page twice.
  await composer.evaluate((field) => field.addEventListener("blur", () => field.setAttribute("data-blurred", "")));
  await page.getByRole("button", { name: "Send Message" }).tap();
  await expect(page.getByRole("article").filter({ hasText: "Hello" })).toBeVisible();
  await expect(composer).toBeFocused();
  await expect(composer).not.toHaveAttribute("data-blurred");
});

test("the composer keeps its size as its editor loads, so the timeline doesn't move under a tap", async ({ page, room }) => {
  // The editor's code loads once the room has shown its messages. Holding it shows the composer without it.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/assets\/rich-text-editor-[^/]+\.js$/, async (route) => {
    await held;
    await route.continue();
  });
  await openRoom(page, room);
  const composer = editorField(page, "Write a message");
  const timeline = page.getByRole("log", { name: `Messages in ${room.name}` });
  await expect(composer).toHaveCount(0);
  const before = await timeline.boundingBox();

  release();
  await expect(composer).toBeVisible();
  expect(await timeline.boundingBox()).toEqual(before);
});

test("tapping anywhere in the text area of the composer focuses it", async ({ page, room }) => {
  await openRoom(page, room);
  const composer = editorField(page, "Write a message");
  const box = (await composer.boundingBox())!;
  await expect(composer).not.toBeFocused();
  await page.touchscreen.tap(box.x + 4, box.y + 4);
  await expect(composer).toBeFocused();
});

test("the composer and the newest message stay in view when the keyboard opens", async ({ page, room, participant, screenIsFine }) => {
  const ada = await participant("Ada");
  for (let i = 1; i <= 30; i++) await ada.say(`Message ${i}`);
  await openRoom(page, room);
  const newest = page.getByText("Message 30", { exact: true });
  await expect(newest).toBeInViewport();

  const composer = editorField(page, "Write a message");
  await composer.tap();
  await openKeyboard(page);

  await expect(composer).toBeFocused();
  await expect(composer).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Send Message" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("navigation", { name: "Page" })).toBeInViewport({ ratio: 1 });
  const { width, height } = page.viewportSize()!;
  // In landscape the keyboard leaves room for little more than the header and the composer.
  if (height > width) await expect(newest).toBeInViewport({ ratio: 1 });

  await page.keyboard.type("Sent with the keyboard up");
  await page.getByRole("button", { name: "Send Message" }).tap();
  const sent = page.getByRole("article").filter({ hasText: "Sent with the keyboard up" });
  if (height > width) await expect(sent).toBeInViewport({ ratio: 1 });
  await expect(composer).toBeFocused();
  await screenIsFine();
});

test("the people @ lists show above the text, fit the phone, each big enough to tap, and a tap mentions one", async ({ page, request, room, participant, screenIsFine }) => {
  // A word only this test's people have in their names, as everyone is in the room.
  const tag = crypto.randomUUID().slice(0, 8);
  const bea = await participant(`Bea ${tag}`);
  // With a username nearly as long as one can be, which the list shows after her name.
  const username = `beatrice_${tag}_hq`;
  const changed = await request.patch("/api/users/me/profile", { data: { username }, headers: { Cookie: cookieHeader(bea.session) } });
  expect(changed.status(), await changed.text()).toBe(200);
  await participant(`Cy ${tag}`);
  await openRoom(page, room);
  const composer = editorField(page, "Write a message");
  await composer.tap();
  await page.keyboard.type(`Hi @${tag}`);
  const people = page.getByRole("listbox").getByRole("option");
  await expect(people).toHaveText([`Bea ${tag} @${username}`, `Cy ${tag}`]);
  // Above the line being written: two would fit under it, where the keyboard and the home indicator cover them.
  const line = (await composer.locator("p").first().boundingBox())!;
  const list = (await page.getByRole("listbox").boundingBox())!;
  expect(list.y + list.height).toBeLessThan(line.y + line.height);
  await screenIsFine();

  await people.filter({ hasText: "Cy" }).tap();
  await expect(page.getByRole("listbox")).toBeHidden();
  await expect(composer.getByText(`Cy ${tag}`, { exact: true })).toBeVisible();
  await expect(composer).toBeFocused();

  // Sent, the mention's avatar links to Cy's page, as small as the line it sits in, as a link in a sentence is.
  await page.getByRole("button", { name: "Send Message" }).tap();
  const mention = page.getByRole("article").getByRole("link", { name: `Cy ${tag}` });
  await expect(mention).toBeVisible();
  await screenIsFine();
});

test("Manage drafts is beside Send where the row has room for it, and in + on narrow phones, the buttons keeping to one line", async ({ page, room, screenIsFine }) => {
  await openRoom(page, room);
  const composer = editorField(page, "Write a message");
  await composer.tap();
  await page.keyboard.type("A thought");
  const button = (name: string) => page.locator("form.composer").getByRole("button", { name, exact: true, includeHidden: true });
  const compact = page.viewportSize()!.width <= 400;
  await expect(button("Manage drafts")).toBeVisible({ visible: !compact });
  const tools = compact ? "Message tools" : "Show formatting";
  for (const name of ["Attach", ...(compact ? [] : ["Run shortcut", "Manage drafts"]), "Send Message"]) {
    expect((await button(name).boundingBox())!.y, name).toBe((await button(tools).boundingBox())!.y);
  }
  await screenIsFine();

  await button(compact ? "Attach" : "Manage drafts").tap();
  await expect(page.getByRole("group", { name: "Drafts in this room" }).getByRole("menuitemradio")).toHaveText(["A thought"]);
  await screenIsFine();
  await page.getByRole("menuitem", { name: "Save as draft" }).tap();
  await expect(composer).toHaveText("");
  await expect(page.getByRole("button", { name: "Send Message" })).toHaveAttribute("data-empty");
});

test("Manage drafts keeps its place beside Send in a card as narrow as fingers' seven buttons, as their row has no lines", async ({ page, room }) => {
  await page.setViewportSize({ width: 430, height: 700 });
  await openRoom(page, room);
  await editorField(page, "Write a message").tap();
  await page.keyboard.type("A thought");
  const button = (name: string) => page.locator("form.composer").getByRole("button", { name, exact: true, includeHidden: true });
  // A card 323px across inside has room for seven fingertip-sized buttons, 320px, though a mouse's row, with lines
  // between its nine, gives Manage drafts way under 326px.
  await page.locator("form.composer").evaluate((form) => {
    const card = getComputedStyle(form.querySelector(".\\@container")!);
    const sides = [card.paddingLeft, card.paddingRight, card.borderLeftWidth, card.borderRightWidth].reduce((sum, side) => sum + parseFloat(side), 0);
    form.style.inlineSize = `${323 + sides}px`;
  });
  await expect(button("Manage drafts")).toBeVisible();
  for (const name of ["Attach", "Run shortcut", "Manage drafts", "Send Message"]) {
    expect((await button(name).boundingBox())!.y, name).toBe((await button("Show formatting").boundingBox())!.y);
  }
});

test("a cover screen keeps the field and controls on one line and above a visual-only keyboard", async ({ page, room }) => {
  const viewport = page.viewportSize()!;
  test.skip(viewport.width > viewport.height, "Exercises the portrait cover screen");
  await page.setViewportSize({ width: 280, height: 510 });
  await page.addInitScript(() => localStorage.setItem("composer-formatting", "shown"));
  await openRoom(page, room);
  const field = editorField(page, "Write a message");
  const tools = page.getByRole("button", { name: "Message tools" });
  const send = page.getByRole("button", { name: "Send Message" });
  await expect(tools).toBeEnabled();
  await expect(page.getByRole("toolbar", { name: "Formatting" })).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(280);
  await field.tap();
  await tools.tap();
  const menu = page.getByRole("dialog", { name: "Message tools" });
  for (const name of ["Emoji", "Mention someone", "Run shortcut", "Bold"]) {
    await expect(menu.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
  }
  await menu.getByRole("button", { name: "Mention someone" }).tap();
  await expect(menu).toBeHidden();
  await expect(field).toHaveText("@");
  await field.fill("");
  await tools.tap();
  await menu.getByRole("button", { name: "Emoji", exact: true }).tap();
  const emoji = page.getByRole("dialog", { name: "Emoji", exact: true });
  await emoji.getByRole("searchbox", { name: "Search all emoji" }).fill("party popper");
  await expect(emoji).toBeInViewport({ ratio: 1 });
  await emoji.getByRole("gridcell", { name: "Party popper", exact: true }).tap();
  await expect(field).toHaveText("🎉");
  await expect(field).toBeFocused();
  await field.fill("");
  await tools.tap();
  await menu.getByRole("button", { name: "Bold", exact: true }).tap();
  await expect(field).toBeFocused();
  await page.keyboard.type("Hello");
  await expect(field.locator("strong,b")).toHaveText("Hello");

  await page.locator("form.composer input[type=file]").setInputFiles({ name: "preview.txt", mimeType: "text/plain", buffer: Buffer.from("preview") });
  // Safari can reduce and pan the visible area while leaving the layout viewport unchanged.
  await page.evaluate(() => {
    Object.defineProperties(visualViewport!, {
      height: { configurable: true, value: 190 },
      offsetTop: { configurable: true, value: 25 },
    });
    visualViewport!.dispatchEvent(new Event("resize"));
  });
  expect((await page.getByRole("navigation", { name: "Page" }).boundingBox())!.y).toBe(25);
  const box = (await field.boundingBox())!;
  for (const control of [page.getByRole("button", { name: "Attach", exact: true }), tools, send]) {
    const button = (await control.boundingBox())!;
    expect(button.y).toBe(box.y);
    expect(button.y + button.height).toBeLessThanOrEqual(215);
  }
  const file = page.getByRole("button", { name: "Remove preview.txt" });
  expect((await file.boundingBox())!.y).toBeGreaterThanOrEqual(25);
  await file.tap();
  await send.tap();
  await expect(page.getByRole("article").filter({ hasText: "Hello" })).toBeVisible();
  await page.evaluate(() => {
    Reflect.deleteProperty(visualViewport!, "height");
    Reflect.deleteProperty(visualViewport!, "offsetTop");
    visualViewport!.dispatchEvent(new Event("resize"));
  });
  expect((await send.boundingBox())!.y).toBeGreaterThan(400);
});

test("long attachment names leave the remove icon visible on a cover screen", async ({ page, room }) => {
  await page.setViewportSize({ width: 280, height: 510 });
  await openRoom(page, room);
  const upload = page.locator("form.composer input[type=file]");
  for (const name of ["project-notes-".repeat(12) + ".txt", "export." + "a".repeat(120)]) {
    await upload.setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from("preview") });
    const chip = page.getByRole("button", { name: `Remove ${name}`, exact: true });
    const removeIcon = chip.locator("svg").last();
    await expect(removeIcon).toBeInViewport({ ratio: 1 });
    expect(await chip.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await removeIcon.tap();
    await expect(chip).toHaveCount(0);
  }
});
