import { JOIN_LINE_ROOM_SIZE, type Account, type Bootstrap } from "@ember/protocol";
import { APP_SECRET_UNKNOWN } from "@ember/protocol/hangs";
import type { Page } from "@playwright/test";
import { expect, test } from "../../fixtures";
import { ADMINISTRATOR, createSession, drawnPicture, SAME_ORIGIN, shownPicture, variantType } from "../../fixtures";
import { SETUP_TOKEN } from "../../projects/first-run";
import { AI_GATEWAY_ACCOUNT, RESEND_KEY, SETTINGS_FIRST_RUN, SFU_APP } from "../../projects/workspace-settings";
import { startFakeResend } from "../workspace-settings/fake-resend";
import { startFakeSfu } from "../workspace-settings/fake-sfu";

// Each test server starts empty, so this sets it up through the Set up Ember page before any other suite
// runs; they then find the workspace, its general and random rooms, and its administrator there. The
// server has a setup token, as a deployed Worker has, so the page takes the setup link that carries it,
// which `wrangler dev` on localhost without one wouldn't ask for.
//
// Setup asks whether to set up email and whether to turn hangs on before it opens Ember. The main test
// server has no Resend API or SFU of the tests' to ask, so there both answers are Not now. The second asks
// the Resend API and Realtime SFU the workspace-settings specs fake, so there setup configures both, and
// the test turns them off again once it has seen them on, which leaves the workspace as the other suites
// expect a new one: email and hangs off.
//
// A new workspace has Ember's theme. The other suites measure the layout and colors Ember has without
// one, so once the test has seen it, it gives the workspace Basic, as an administrator can in Custom
// styles, and the themes' own specs choose the themes they look at.
//
// A new workspace also posts a line in each room someone joins. Every open room takes in everyone, so
// someone joining with the link, as a few specs do, would have a line in every other test's rooms while
// they run. So once the test has seen that on, it turns it off, as an administrator can in General
// settings, which leaves the lines to private rooms and rooms of JOIN_LINE_ROOM_SIZE people or fewer.
// On the main server, where the other suites run side by side, it signs that many people in with just
// a name too, as their tests do, so no open room there is ever that small. The join lines' spec on the
// second server turns them on again while it looks at them.

/** Answers setup's email question by configuring Resend against the faked Resend API, sending a test email, and continuing. */
async function setUpEmail(page: Page) {
  const resend = await startFakeResend();
  try {
    await page.getByRole("button", { name: "Set up email" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Set up email" })).toBeFocused();
    await page.getByRole("radio", { name: "Resend" }).check();
    const [key, from] = [page.getByRole("textbox", { name: "API key" }), page.getByRole("textbox", { name: "From" })];
    const save = page.getByRole("button", { name: "Save and continue" });
    await expect(save).toBeDisabled();

    // A key Resend doesn't have comes back to its field without saving From.
    await key.fill("re_not_one_resend_has");
    await from.fill("Ember <chat@acme.example>");
    await save.click();
    await expect(page.getByRole("alert")).toHaveText("Resend doesn't take this API key. Copy it again from API Keys in Resend, or make another.");

    await key.fill(RESEND_KEY);
    await save.click();
    await expect(page.getByRole("heading", { level: 1, name: "Email is on" })).toBeFocused();
    await expect(page.getByRole("region", { name: "Email is on" })).toContainText("Ember sends email from Ember <chat@acme.example> with Resend.");

    await page.getByRole("button", { name: "Send me a test email" }).click();
    await expect(page.getByRole("status")).toHaveText(`Sent to ${ADMINISTRATOR.emailAddress}. If it isn't in your inbox, look in spam.`);
    expect(resend.sent).toEqual([
      expect.objectContaining({
        from: "Ember <chat@acme.example>",
        to: [ADMINISTRATOR.emailAddress],
        subject: expect.stringMatching(/^Test email from /) as unknown,
      }),
    ]);

    await expect(page).toHaveURL(/\/first_run$/);
    await page.getByRole("button", { name: "Continue" }).click();
  } finally {
    await resend.close();
  }
}

/** Answers setup's question by setting hangs up: the two steps, with the app's keys the faked SFU knows, and on to Ember. */
async function setUpHangs(page: Page) {
  const sfu = await startFakeSfu();
  try {
    await page.getByRole("button", { name: "Set up hangs" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Set up hangs" })).toBeFocused();
    // The dashboard opens at the account Ember is deployed to.
    await expect(page.getByRole("link", { name: "Open Cloudflare's dashboard" })).toHaveAttribute("href", `https://dash.cloudflare.com/${AI_GATEWAY_ACCOUNT.accountId}/realtime/sfu`);
    const [appId, appSecret] = [page.getByRole("textbox", { name: "App ID" }), page.getByRole("textbox", { name: "App Secret" })];
    await expect(appSecret).toHaveCSS("-webkit-text-security", "disc");
    const save = page.getByRole("button", { name: "Save and continue" });
    await expect(save).toBeDisabled();

    // A secret that isn't the app's comes back to its field, once Cloudflare has been asked.
    await appId.fill(SFU_APP.appId);
    await appSecret.fill("f".repeat(64));
    await save.click();
    await expect(page.getByRole("alert")).toHaveText(APP_SECRET_UNKNOWN);
    await expect(appSecret).toHaveAccessibleDescription(APP_SECRET_UNKNOWN);

    await appSecret.fill(SFU_APP.appSecret);
    await save.click();
    await expect(page.getByRole("heading", { level: 1, name: "Hangs are on" })).toBeFocused();
    expect(sfu.asked.at(-1)).toEqual({ method: "POST", path: `/v1/apps/${SFU_APP.appId}/sessions/new`, authorization: `Bearer ${SFU_APP.appSecret}` });
    await expect(page).toHaveURL(/\/first_run$/);
    await page.getByRole("button", { name: "Open Ember" }).click();
  } finally {
    await sfu.close();
  }
}

test.describe("Set up the workspace", () => {
  test("whoever has the setup link sets up Ember and lands in general as its administrator", async ({ page, request }) => {
    const { setup, setupAccess } = (await (await request.get("/api/bootstrap")).json()) as Bootstrap;
    test.skip(setup === "complete", "The test server was set up by an earlier run, which reuseExistingServer kept");
    expect(setupAccess).toBe("link");

    // Without the link, the page says to open it, and the form's post is refused before it's read.
    await page.goto("/");
    await expect(page).toHaveURL(/\/first_run$/);
    await expect(page).toHaveTitle("Set up Ember");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Set up Ember");
    await expect(page.getByText("Ember is waiting for its administrator.")).toBeVisible();
    await expect(page.getByText(`${new URL(page.url()).origin}/first_run#token=…`)).toBeVisible();
    await expect(page.getByLabel("Name")).toHaveCount(0);
    // Sent as the app's own page would send it, since over HTTPS a write that doesn't say so is refused as cross-site.
    const withoutLink = await request.post("/api/first_run", {
      headers: { "Sec-Fetch-Site": "same-origin" },
      data: { name: "Mallory", emailAddress: "mallory@example.com", password: "12345678" },
    });
    expect(withoutLink.status()).toBe(403);
    expect(await withoutLink.json()).toEqual({ error: "Open the setup link the deploy printed to set up Ember" });

    // The link's token leaves the address as the page opens, and goes with the form instead.
    await page.goto(`/first_run#token=${SETUP_TOKEN}`);
    await expect(page.getByLabel("Name")).toBeFocused();
    await expect(page).toHaveURL(/\/first_run$/);
    // The test server names no placeholders of its own, so the form suggests the defaults.
    await expect(page.getByLabel("Name")).toHaveAttribute("placeholder", "Kevin Rose");
    await expect(page.getByLabel("Email address")).toHaveAttribute("placeholder", "kevin@kevinrose.com");
    // With no header to show it under, Skip to main content shows at the page's top left, as basecoat's does.
    const skip = page.getByRole("link", { name: "Skip to main content" });
    await skip.focus();
    expect(await skip.boundingBox()).toMatchObject({ x: 8, y: 8 });
    await page.keyboard.press("Enter");
    await expect(page.getByRole("main")).toBeFocused();

    const password = page.getByLabel("Password", { exact: true });
    const preview = page.getByRole("img", { name: "Avatar preview" });
    await page.getByLabel("Upload profile image (optional)").setInputFiles(await drawnPicture(page, "portrait.png", 640, 960));
    await expect(preview).toHaveAttribute("src", /^blob:/);
    await page.getByLabel("Name").fill(ADMINISTRATOR.name);
    await page.getByLabel("Email address").fill(ADMINISTRATOR.emailAddress);
    // Eight UTF-16 units satisfy the browser's minlength, but the server counts four characters.
    await password.fill("🔐🔐🔐🔐");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("alert")).toHaveText("Password must be at least 8 characters.");
    await expect(password).toBeFocused();
    await expect(password).toHaveValue("");
    await expect(password).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByLabel("Name")).toHaveValue(ADMINISTRATOR.name);
    // The photo stays chosen too.
    await expect(preview).toHaveAttribute("src", /^blob:/);

    await password.fill(ADMINISTRATOR.password);
    await page.getByRole("button", { name: "Show password" }).click();
    await expect(password).toHaveAttribute("type", "text");
    const length = await page.evaluate(() => history.length);
    await page.getByRole("button", { name: "Continue" }).click();

    // The workspace is made, and before it opens, setup asks about email and then hangs, still at its own address.
    await expect(page.getByRole("heading", { level: 1, name: "Would you like to set up email?" })).toBeFocused();
    await expect(page).toHaveURL(/\/first_run$/);
    await expect(page).toHaveTitle("Set up Ember");
    const withExtras = test.info().project.name === SETTINGS_FIRST_RUN;
    if (withExtras) await setUpEmail(page);
    else await page.getByRole("button", { name: "Not now" }).click();

    await expect(page.getByRole("heading", { level: 1, name: "Would you like to enable audio and video chat?" })).toBeFocused();
    await expect(page).toHaveURL(/\/first_run$/);
    await expect(page).toHaveTitle("Set up Ember");
    if (withExtras) await setUpHangs(page);
    else await page.getByRole("button", { name: "Not now" }).click();

    await expect(page.getByRole("heading", { level: 1 })).toHaveText("general");
    await expect(page).toHaveURL(/\/rooms\/[^/]+$/);
    await expect(page.getByRole("link", { name: "Your profile" })).toHaveAttribute("title", ADMINISTRATOR.name);
    // general's header has the hang button only where setup turned hangs on, and bootstrap reflects email setup.
    const startHang = page.getByRole("button", { name: "Start hang", exact: true });
    if (withExtras) {
      await expect(startHang).toBeVisible();
      const afterBootstrap = (await (await page.request.get("/api/bootstrap")).json()) as Bootstrap;
      expect(afterBootstrap.passwordResetCodes).toBe(true);
      const forgotten = await page.request.delete("/api/account/huddles", { headers: SAME_ORIGIN });
      expect(forgotten.status(), await forgotten.text()).toBe(200);
      const forgottenKey = await page.request.delete("/api/account/resend_api_key", { headers: SAME_ORIGIN });
      expect(forgottenKey.status(), await forgottenKey.text()).toBe(200);
      const clearedFrom = await page.request.patch("/api/account", { headers: SAME_ORIGIN, data: { emailFrom: null } });
      expect(clearedFrom.status(), await clearedFrom.text()).toBe(200);
    }
    await expect(startHang).toHaveCount(0);
    const html = page.locator("html");
    await expect(html).toHaveAttribute("data-theme", "ember");
    const basic = await page.request.patch("/api/account", { headers: SAME_ORIGIN, data: { theme: "basic" } });
    expect(basic.status(), await basic.text()).toBe(200);
    await expect(html).not.toHaveAttribute("data-theme");
    expect(((await basic.json()) as { account: Account }).account.joinMessages).toBe(true);
    const quiet = await page.request.patch("/api/account", { headers: SAME_ORIGIN, data: { settings: { joinMessages: false } } });
    expect(quiet.status(), await quiet.text()).toBe(200);
    expect(((await quiet.json()) as { account: Account }).account.joinMessages).toBe(false);
    if (!withExtras) for (let signedIn = 0; signedIn < JOIN_LINE_ROOM_SIZE; signedIn++) await createSession(request, "Test Person");
    // Their avatar is the variant their browser made of the photo, within 512×512.
    expect(await shownPicture(page.getByRole("link", { name: "Your profile" }).locator("img"))).toEqual({ type: await variantType(page), width: 341, height: 512 });
    // Setup made the rooms general and random, and nothing else.
    const rooms = page.getByRole("region", { name: "Rooms" }).getByRole("link");
    await expect(rooms).toHaveCount(2);
    await expect(rooms).toContainText(["general", "random"]);
    // general, the first room, welcomes them with the link that invites everyone else.
    await expect(page.getByRole("heading", { level: 2, name: "Welcome to Ember" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Share to invite more people" })).toHaveValue(/\/join\/[A-Za-z\d]{4}-[A-Za-z\d]{4}-[A-Za-z\d]{4}$/);
    // Setup took the page's place, so Back doesn't return to it.
    expect(await page.evaluate(() => history.length)).toBe(length);

    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("general");
    // Once it's set up, setup sends everyone home.
    await page.goto("/first_run");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("general");
    expect(new URL(page.url()).pathname).not.toBe("/first_run");
    // The link is spent: with its token the form is told Ember is set up, and without it nothing more.
    const again = await request.post("/api/first_run", {
      headers: { "Sec-Fetch-Site": "same-origin", Authorization: `Bearer ${SETUP_TOKEN}` },
      data: { name: "Mallory", emailAddress: "mallory@example.com", password: "12345678" },
    });
    expect(again.status()).toBe(409);
    const withoutLinkAgain = await request.post("/api/first_run", {
      headers: { "Sec-Fetch-Site": "same-origin" },
      data: { name: "Mallory", emailAddress: "mallory@example.com", password: "12345678" },
    });
    expect(withoutLinkAgain.status()).toBe(403);
  });
});
