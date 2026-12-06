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
    const email = await openEmail(page);
    await expect(email).toContainText(
      "Ember can't send email yet, so it can't email invitations, the links people at your email domains join with, or codes to reset a forgotten password or sign in.",
    );
    await email.getByRole("radio", { name: "Resend" }).check();

    // A key Resend doesn't have is refused, as Resend says, without saving From.
    const key = email.getByRole("textbox", { name: "API key" });
    const from = email.getByRole("textbox", { name: "From" });
    await key.fill("re_not_one_resend_has");
    await expect(email.getByRole("alert")).toHaveText("Resend doesn't take this API key. Copy it again from API Keys in Resend, or make another.");
    await expect(from).toBeDisabled();

    await key.fill(RESEND_KEY);
    await expect(from).toBeEnabled();
    await expect(email.getByRole("combobox", { name: "Verified Resend domain" })).toHaveValue("acme.example");
    await from.fill("chat");
    await email.getByRole("button", { name: "+ Use a custom sender name" }).click();
    const senderName = email.getByRole("textbox", { name: "Custom sender name" });
    await senderName.fill("Acme, Inc.");
    await email.getByRole("button", { name: "Save changes" }).click();
    await expect(email).toContainText('Ember sends email from "Acme, Inc." <chat@acme.example> with Resend.');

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
    await from.fill("support");
    await senderName.fill("Acme Support");
    await email.getByRole("button", { name: "Save changes" }).click();
    await expect(email).toContainText("Ember sends email from Acme Support <support@acme.example> with Resend.");

    // Reloading shows what Ember kept.
    await page.reload();
    const kept = page.getByRole("region", { name: "Email", exact: true });
    await expect(kept).toContainText("Ember sends email from Acme Support <support@acme.example> with Resend.");

    // Stop sending email takes the From address away, once it's confirmed.
    page.once("dialog", (dialog) => void dialog.accept());
    await kept.getByRole("button", { name: "Stop sending email" }).click();
    await expect(kept).toContainText("Ember can't send email yet");
    await page.reload();
    await expect(page.getByRole("region", { name: "Email", exact: true })).toContainText("Ember can't send email yet");
  });

  test("the Email tab refuses a From address that isn't one, and says why Resend refused a test email", async ({ page, request }) => {
    await giveResendKey(request);
    const email = await openEmail(page);
    // Ember has a key, so Resend is chosen already and needs no other.
    await expect(email.getByRole("radio", { name: "Resend" })).toBeChecked();
    await expect(email.getByRole("img", { name: "Active Resend API key saved" })).toBeVisible();
    const from = email.getByRole("textbox", { name: "From" });
    await expect(from).toBeEnabled();
    await from.fill("bad local");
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
