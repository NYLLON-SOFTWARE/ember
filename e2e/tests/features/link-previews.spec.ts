import type { LinkPreview } from "@ember/protocol";
import type { Locator } from "@playwright/test";
import { editorField } from "../../fixtures";
import { expect, paste, pasteInto, test, type Member } from "./fixtures";

const basecamp: LinkPreview = {
  title: "Basecamp",
  url: "https://basecamp.com/",
  image: "https://basecamp.com/og.png",
  description: "The calm, organized way to manage projects",
};

/** A one-pixel PNG, for the preview's image. */
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

/** Answers the links `member` pastes with `preview`, and serves its pictures. */
async function previewWith(member: Member, preview: LinkPreview) {
  await member.page.route("**/api/unfurl", (route) => route.fulfill({ json: preview }));
  await servePictures(member, preview);
}

/** The address of the icon a card shows for the site of `preview`'s page. */
const iconOf = (preview: LinkPreview) => new URL("/favicon.ico", preview.url).href;

/**
 * Serves `member` the image of `preview` and its site's icon, so the test doesn't reach the Internet. Playwright
 * turns away every request a page makes for a /favicon.ico, so a card here shows its site's name without its
 * icon, as it does for a site that has none, and message-body.test.tsx checks the icon instead.
 */
async function servePictures(member: Member, preview: LinkPreview) {
  for (const address of [preview.image!, iconOf(preview)]) await member.page.route(address, (route) => route.fulfill({ contentType: "image/png", body: PIXEL }));
}

/**
 * Answers the links `member` writes with `preview` only once the function it answers is called, as a
 * page that takes seconds to answer does, and serves its pictures.
 */
async function slowPreviewWith(member: Member, preview: LinkPreview): Promise<() => void> {
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  await member.page.route("**/api/unfurl", async (route) => {
    await answered;
    await route.fulfill({ json: preview });
  });
  await servePictures(member, preview);
  return answer;
}

const box = async (locator: Locator) => {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error("Not visible");
  return rect;
};

/** The image of Basecamp's page in a preview, rather than its site's icon. */
const PREVIEW_IMAGE = `img[src="${basecamp.image}"]`;

/** The image of Basecamp's page in its preview in `locator`. */
const previewImage = (locator: Locator) => locator.locator(PREVIEW_IMAGE);

/** Basecamp's preview in the content of a message in `locator`. */
const cardIn = (locator: Locator) => locator.locator(".message-content > div").filter({ has: locator.page().locator(PREVIEW_IMAGE) });

/** Whether the image of Basecamp's preview in `card` is at the end of its title, level with it, as Slack's card has it. */
async function imageBesideTitle(card: Locator): Promise<boolean> {
  const title = await box(card.getByRole("link", { name: "Basecamp", exact: true }));
  const image = await box(previewImage(card));
  return image.x > title.x + title.width && image.y < title.y + title.height && image.y + image.height > title.y;
}

/** Expects `card` to be the size Slack's is, with its image a square at its end, as tall as it is inside its edge. */
async function expectSlacksSize(card: Locator, width: number) {
  const [outside, image] = [await box(card), await box(previewImage(card))];
  expect(outside.width).toBeCloseTo(width, 0);
  expect(outside.height).toBeCloseTo(108, 0);
  expect([image.width, image.height]).toEqual([106, 106]);
  expect(image.x + image.width).toBeCloseTo(outside.x + outside.width - 1, 0);
}

test.describe("Link previews while writing", () => {
  test("adds a pasted link's preview below it, which goes with the message", async ({ members }) => {
    const ada = await members.signIn("Ada");
    const grace = await members.signIn("Grace");
    await previewWith(ada, basecamp);
    await servePictures(grace, basecamp);
    await paste(ada, "https://basecamp.com/");
    const card = ada.composer().locator("action-text-attachment .og-embed");
    await expect(card.getByRole("link", { name: "Basecamp", exact: true })).toHaveAttribute("href", "https://basecamp.com/");
    await expect(card).toContainText("The calm, organized way to manage projects");
    // Slack's card, as the message will show it, not Lexxy's small round image for an attachment.
    await expect(previewImage(card)).toBeVisible();
    await expectSlacksSize(card, 716);

    await ada.composer().press("Enter");
    await expect(grace.message("Basecamp").getByRole("link", { name: "Basecamp", exact: true })).toHaveAttribute("href", "https://basecamp.com/");
  });

  test("keeps a message's preview while it's edited", async ({ members }) => {
    const ada = await members.signIn("Ada");
    await previewWith(ada, basecamp);
    await paste(ada, "https://basecamp.com/");
    await expect(ada.composer().locator("action-text-attachment")).toHaveCount(1);
    await ada.composer().press("Enter");

    await (await ada.actions("Basecamp")).getByRole("button", { name: "Edit" }).click();
    await expect(ada.editor().locator("action-text-attachment .og-embed")).toContainText("Basecamp");
    await ada.editor().locator("p").first().click();
    await ada.page.keyboard.press("End");
    await ada.page.keyboard.type(" is calm");
    await ada.editor().press("ControlOrMeta+Enter");
    const message = ada.message("is calm");
    await expect(message).toContainText("(edited)");
    await expect(message.getByRole("link", { name: "https://basecamp.com/" })).toBeVisible();
    await expect(message.getByRole("link", { name: "Basecamp", exact: true })).toBeVisible();
  });
});

test.describe("Link previews after sending", () => {
  test("adds a pasted link's preview that comes once the message has gone, for everyone, without marking it edited", async ({ members }) => {
    const ada = await members.signIn("Ada");
    const grace = await members.signIn("Grace");
    const answer = await slowPreviewWith(ada, basecamp);
    await servePictures(grace, basecamp);
    await paste(ada, "https://basecamp.com/");
    await ada.page.keyboard.type(" is calm");
    await ada.composer().press("Enter");
    const message = grace.message("is calm");
    await expect(message.getByRole("link", { name: "https://basecamp.com/" })).toBeVisible();
    await expect(message.getByRole("link", { name: "Basecamp", exact: true })).toHaveCount(0);

    answer();
    await expect(message.getByRole("link", { name: "Basecamp", exact: true })).toHaveAttribute("href", "https://basecamp.com/");
    await expect(message).toContainText("The calm, organized way to manage projects");
    await expect(message).not.toContainText("(edited)");
    await expect(ada.message("is calm").getByRole("link", { name: "Basecamp", exact: true })).toBeVisible();
    await expect(ada.composer().locator("action-text-attachment")).toHaveCount(0);
  });

  test("adds the preview of a link typed rather than pasted once the message has gone, as Slack does", async ({ members }) => {
    const ada = await members.signIn("Ada");
    const grace = await members.signIn("Grace");
    await previewWith(ada, basecamp);
    await servePictures(grace, basecamp);
    await ada.send("We moved to https://basecamp.com/ today");
    const message = grace.message("We moved to");
    await expect(message.getByRole("link", { name: "Basecamp", exact: true })).toHaveAttribute("href", "https://basecamp.com/");
    await expect(message.getByRole("link", { name: "https://basecamp.com/" })).toBeVisible();
    await expect(message).not.toContainText("(edited)");
  });
});

test.describe("Keep drafts", () => {
  test("keeps a pasted link's preview in what's written", async ({ members }) => {
    const ada = await members.signIn("Ada");
    await previewWith(ada, basecamp);
    await paste(ada, "https://basecamp.com/");
    await expect(ada.composer().locator("action-text-attachment")).toHaveCount(1);

    await ada.page.reload();
    await ada.connected();
    await expect(ada.composer().locator("action-text-attachment .og-embed")).toContainText("Basecamp");
    await ada.composer().press("Enter");
    await expect(ada.message("Basecamp").getByRole("link", { name: "Basecamp", exact: true })).toBeVisible();
  });
});

test.describe("Link previews in messages", () => {
  test("shows a message that's only a link as its preview, as Slack shows one: the page's title, linked, its description, its site and its image", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: { viewport: { width: 1280, height: 800 } } });
    await previewWith(ada, basecamp);
    await paste(ada, "https://basecamp.com/");
    await expect(ada.composer().locator("action-text-attachment")).toHaveCount(1);
    await ada.composer().press("Enter");

    const message = ada.message("Basecamp");
    await expect(message).not.toHaveAttribute("aria-busy");
    const title = message.getByRole("link", { name: "Basecamp", exact: true });
    await expect(title).toHaveAttribute("target", "_blank");
    await expect(message.getByText("The calm, organized way to manage projects")).toBeVisible();
    await expect(message.getByText("basecamp.com", { exact: true })).toBeVisible();
    // The link written is all there is to the message, so only its preview shows.
    await expect(message.getByRole("link", { name: "https://basecamp.com/" })).toHaveCount(0);
    await expect(previewImage(message)).toBeVisible();
    await expectSlacksSize(cardIn(message), 716);
    expect(await imageBesideTitle(message)).toBe(true);
  });

  test("loads a preview's image without a referrer, so its site doesn't learn which Ember shows it", async ({ members }) => {
    const ada = await members.signIn("Ada");
    const grace = await members.signIn("Grace");
    await previewWith(ada, basecamp);
    await servePictures(grace, basecamp);
    const image = grace.page.waitForRequest(basecamp.image!);
    await paste(ada, "https://basecamp.com/");
    await expect(ada.composer().locator("action-text-attachment")).toHaveCount(1);
    await ada.composer().press("Enter");

    await expect(previewImage(grace.message("Basecamp"))).toBeVisible();
    expect(await (await image).headerValue("referer")).toBeNull();
  });

  test("opens the page from anywhere on its card, in a new tab, as from its title", async ({ members }) => {
    const ada = await members.signIn("Ada");
    await previewWith(ada, basecamp);
    // The page the new tab opens, so the test doesn't reach the Internet.
    await ada.page.context().route(basecamp.url, (route) => route.fulfill({ contentType: "text/html", body: "<title>Basecamp</title>" }));
    await paste(ada, "https://basecamp.com/");
    await expect(ada.composer().locator("action-text-attachment")).toHaveCount(1);
    await ada.composer().press("Enter");

    const content = ada.message("Basecamp").locator(".message-content");
    // The title is the one link to the page a keyboard or screen reader reaches.
    await expect(content.getByRole("link")).toHaveCount(1);
    for (const part of [previewImage(content), content.getByText("The calm, organized way to manage projects"), content.getByText("basecamp.com", { exact: true })]) {
      const opened = ada.page.waitForEvent("popup");
      const { x, y, width, height } = await box(part);
      await ada.page.mouse.click(x + width / 2, y + height / 2);
      const page = await opened;
      await expect(page).toHaveURL(basecamp.url);
      await page.close();
    }
  });

  test("keeps a preview's image beside its title in a narrow card, as Slack does in a thread beside the room, leaving out its description", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: { viewport: { width: 1280, height: 800 } } });
    await previewWith(ada, basecamp);
    await ada.send("Who has the keys?");
    await (await ada.actions("Who has the keys?")).getByRole("link", { name: "Reply in thread" }).click();
    const thread = ada.page.getByRole("complementary", { name: "Thread" });
    const reply = editorField(thread, "Write a reply");
    await pasteInto(reply, "https://basecamp.com/");

    // In the reply as it's written, and once it's sent.
    const draft = thread.locator("action-text-attachment .og-embed");
    await expect(previewImage(draft)).toBeVisible();
    expect(await imageBesideTitle(draft)).toBe(true);
    await expect(draft.getByText("The calm, organized way to manage projects")).toBeHidden();
    await reply.press("Enter");
    const message = thread.getByRole("article").filter({ hasText: "Basecamp" });
    await expect(previewImage(message)).toBeVisible();
    expect(await imageBesideTitle(message)).toBe(true);
    await expect(message.getByText("The calm, organized way to manage projects")).toBeHidden();
    await expect(message.getByText("basecamp.com", { exact: true })).toBeVisible();
  });

  test("keeps a preview's image beside its title on a phone, as Slack does, leaving out its description", async ({ members }) => {
    const ada = await members.signIn("Ada", { context: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } });
    await previewWith(ada, basecamp);
    await paste(ada, "https://basecamp.com/");
    await expect(ada.composer().locator("action-text-attachment")).toHaveCount(1);
    await ada.page.getByRole("button", { name: "Send Message" }).click();

    const message = ada.message("Basecamp");
    await expect(previewImage(message)).toBeVisible();
    expect(await imageBesideTitle(message)).toBe(true);
    await expect(message.getByText("The calm, organized way to manage projects")).toBeHidden();
    // As wide as the message's text can be, and as tall as on a wide screen.
    const card = await box(cardIn(message));
    expect(card.width).toBeLessThan(390 - 36);
    expect(card.height).toBeCloseTo(108, 0);
  });
});
