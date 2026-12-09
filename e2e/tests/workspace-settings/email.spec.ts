import { EMAIL_FROM_REFUSED } from "@ember/protocol";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "../../fixtures";
import { ADMINISTRATOR, administratorSession, cookieHeader, SAME_ORIGIN, signInAsAdministrator, useOwnAddress } from "../../fixtures";
import { RESEND_KEY } from "../../projects/workspace-settings";
import { forgetResendKey, giveResendKey, startFakeResend, type FakeResend } from "./fake-resend";

// The Email tab in Admin, on the second test server, which sends email with the Resend API this spec
// fakes once it's given the key that API takes. Each test leaves the workspace as a new one is: no
// Resend API key and no From address.

let resend: FakeResend;
test.beforeAll(async () => void (resend = await startFakeResend()));
test.afterAll(() => resend.close());
test.afterEach(async ({ request }) => {
  await forgetResendKey(request);
  await giveFrom(request, null);
});

/** Gives the workspace the From address `emailFrom`, as the administrator. */
async function giveFrom(request: APIRequestContext, emailFrom: string | null): Promise<void> {
  const administrator = await administratorSession(request);
  const response = await request.patch("/api/account", { data: { emailFrom }, headers: { Cookie: cookieHeader(administrator), ...SAME_ORIGIN } });
  expect(response.status(), await response.text()).toBe(200);
}

/** Opens the Email tab in Admin as the administrator, answering its panel. */
async function openEmail(page: Page) {
  await useOwnAddress(page);
  await page.goto("/account/edit#email-settings");
  await signInAsAdministrator(page);
  return page.getByRole("region", { name: "Email", exact: true });
}

test.describe("Sending email", () => {
  test("the administrator sets up Resend with an API key Ember checks, edits From directly, sends a test email, and stops sending", async ({ page, baseURL }) => {
    await useOwnAddress(page);
    await page.goto("/account/edit");
    await signInAsAdministrator(page);

    // Before email is configured, the settings notifications strip appears across Admin tabs with a deep-link to Email.
    const notifications = page.getByRole("region", { name: "Settings notifications" });
    await expect(notifications).toContainText("Email isn't set up");
    await expect(notifications.getByRole("link", { name: "Set up email" })).toHaveAttribute("href", "/account/edit#email-settings");
    await page.getByRole("navigation", { name: "Community settings" }).getByRole("link", { name: "Chat bots" }).click();
    await expect(notifications).toContainText("Email isn't set up");
    await notifications.getByRole("link", { name: "Set up email" }).click();

    const email = page.getByRole("region", { name: "Email", exact: true });
    await expect(notifications).toContainText("Email isn't set up");
    await expect(notifications.getByRole("link", { name: "Set up email" })).toHaveCount(0);
    await expect(email).toContainText(
      "Ember can't send email yet, so it can't email invitations, the links people at your email domains join with, or codes to reset a forgotten password or sign in.",
    );
    await email.getByRole("radio", { name: "Resend" }).check();

    // A key Resend doesn't have is refused, as Resend says, without saving From.
    const key = email.getByRole("textbox", { name: "API key" });
    const from = email.getByRole("textbox", { name: "From" });
    await key.fill("re_not_one_resend_has");
    await from.fill("Acme, Inc. <chat@acme.example>");
    await email.getByRole("button", { name: "Save changes" }).click();
    await expect(email.getByRole("alert")).toHaveText("Resend doesn't take this API key. Copy it again from API Keys in Resend, or make another.");

    await key.fill(RESEND_KEY);
    await email.getByRole("button", { name: "Save changes" }).click();
    await expect(email).toContainText('Ember sends email from "Acme, Inc." <chat@acme.example> with Resend.');
    await expect(notifications).toHaveCount(0);

    // Send me a test email sends from the saved From address.
    const sent = resend.sent.length;
    const testCard = email.getByRole("region", { name: "Test email" });
    await testCard.getByRole("button", { name: "Send me a test email" }).click();
    await expect(testCard.getByRole("status")).toHaveText(`Sent to ${ADMINISTRATOR.emailAddress}. If it isn't in your inbox, look in spam.`);
    expect(resend.sent.slice(sent)).toEqual([
      expect.objectContaining({
        from: '"Acme, Inc." <chat@acme.example>',
        to: [ADMINISTRATOR.emailAddress],
        subject: expect.stringMatching(/^Test email from /) as unknown,
      }),
    ]);
    expect(resend.sent.at(-1)!.text).toContain(`, at ${baseURL}. Since it reached your inbox, your workspace is ready to send email.`);
    expect(resend.sent.at(-1)!.html).toContain(`href="${baseURL}"`);
    expect(resend.sent.at(-1)!.html).toContain(`>${baseURL}</a>`);

    // Changing From directly keeps the saved Resend API key without re-entering it.
    await from.fill("Acme Support <support@acme.example>");
    await email.getByRole("button", { name: "Save changes" }).click();
    await expect(email).toContainText("Ember sends email from Acme Support <support@acme.example> with Resend.");

    // Reloading shows what Ember kept, and keeps settings notifications clear.
    await page.reload();
    const kept = page.getByRole("region", { name: "Email", exact: true });
    await expect(kept).toContainText("Ember sends email from Acme Support <support@acme.example> with Resend.");
    await expect(notifications).toHaveCount(0);

    // Stop sending email takes the From address away, once it's confirmed, and brings the notification back.
    page.once("dialog", (dialog) => void dialog.accept());
    await kept.getByRole("button", { name: "Stop sending email" }).click();
    await expect(kept).toContainText("Ember can't send email yet");
    await expect(notifications).toContainText("Email isn't set up");
    await page.reload();
    await expect(page.getByRole("region", { name: "Email", exact: true })).toContainText("Ember can't send email yet");
    await expect(notifications).toContainText("Email isn't set up");
  });

  test("the Email tab refuses a From address that isn't one, and says why Resend refused a test email", async ({ page, request }) => {
    await giveResendKey(request);
    const email = await openEmail(page);
    // Ember has a key, so Resend is chosen already and needs no other.
    await expect(email.getByRole("radio", { name: "Resend" })).toBeChecked();
    await expect(email.getByRole("textbox", { name: "API key" })).toHaveAccessibleDescription(
      "Ember has a Resend API key already. Paste another to send with it instead.",
    );
    await email.getByRole("textbox", { name: "From" }).fill("Acme");
    await email.getByRole("button", { name: "Save changes" }).click();
    await expect(email.getByRole("alert")).toHaveText(EMAIL_FROM_REFUSED);
    await expect(email).toContainText("Ember can't send email yet");

    await giveFrom(request, "chat@acme.example");
    await page.reload();
    resend.refuseNext({
      status: 403,
      name: "validation_error",
      message: "The acme.example domain is not verified. Please, add and verify your domain on https://resend.com/domains",
    });
    const sent = resend.sent.length;
    const testCard = page.getByRole("region", { name: "Email", exact: true }).getByRole("region", { name: "Test email" });
    await testCard.getByRole("button", { name: "Send me a test email" }).click();
    await expect(testCard.getByRole("status")).toHaveText(
      "Resend refused it: The acme.example domain is not verified. Please, add and verify your domain on https://resend.com/domains",
    );
    expect(resend.sent).toHaveLength(sent);
  });
});
