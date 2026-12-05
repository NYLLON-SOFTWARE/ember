import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CANT_SEND_EMAIL,
  EMAIL_FROM_REFUSED,
  RESEND_API_KEY_REFUSED,
  type Account,
  type AccountChanges,
  type EmailSettings as Email,
} from "@ember/protocol";
import { ApiError } from "@/lib/api";
import { CONFIRM_STOP_EMAIL, EMAIL_SENDING_DASHBOARD, EmailSettings, WORKERS_PLANS } from "./email-settings";

const EMBER: Account = {
  name: "Ember",
  tagline: "",
  hideTranslationButtons: true,
  customStyles: "",
  restrictRoomCreation: false,
  restrictChannelMentions: false,
  restrictEveryoneMention: false,
  warnBeforeNotifying: true,
  joinMessages: true,
  logo: null,
  customDomain: null,
  joinLink: true,
  openSignUp: false,
  memberfulJoin: false,
  memberfulSignIn: false,
  ssoJoin: false,
  ssoSignIn: false,
  emailDomainSignUp: false,
  emailDomains: [],
  navigationIcons: {},
  huddles: false,
  huddleCameras: true,
  huddleScreens: true,
  huddleVideo: "hd",
  theme: "ember",
};

/** How a new workspace sends email: with the binding wrangler.jsonc declares, from no address yet. */
const NEW_EMAIL: Email = { provider: "cloudflare", resendKey: null, cloudflare: true, from: null };
const RESEND_KEY = "re_123456789_abcdefghijklmnop";

interface Answers {
  keySaved?: () => Response | Promise<Response>;
  keyForgotten?: () => Response | Promise<Response>;
  fromSaved?: () => Response | Promise<Response>;
  domainChecked?: () => Response | Promise<Response>;
  testSent?: () => Response | Promise<Response>;
}

/** Answers the Email tab's requests as the server would, or as `answers` says. */
function serve(start: Email, { keySaved, keyForgotten, fromSaved, domainChecked, testSent }: Answers = {}) {
  let email = start;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    switch (`${init?.method} ${String(input)}`) {
      case "PUT /api/account/resend_api_key":
        if (keySaved) return keySaved();
        email = { ...email, provider: "resend", resendKey: "saved" };
        return Response.json(email);
      case "DELETE /api/account/resend_api_key":
        if (keyForgotten) return keyForgotten();
        email = { ...email, provider: email.cloudflare ? "cloudflare" : null, resendKey: null };
        return Response.json(email);
      case "PATCH /api/account":
        if (fromSaved) return fromSaved();
        email = { ...email, from: (JSON.parse(String(init?.body)) as AccountChanges).emailFrom ?? null };
        return Response.json({ account: EMBER });
      case "POST /api/account/sending_domain_checks":
        return domainChecked ? domainChecked() : Response.json({ onboarded: true });
      case "POST /api/account/test_email":
        return testSent ? testSent() : Response.json({ to: "ada@example.com" });
      default:
        throw new Error(`Unexpected request for ${init?.method} ${String(input)}`);
    }
  });
}

/** What the component asked of the server, in order, with what it sent. */
const asked = () =>
  vi
    .mocked(fetch)
    .mock.calls.map(([input, init]) => [`${init?.method} ${String(input)}`, init?.body === undefined ? undefined : JSON.parse(String(init.body))]);

/** A response the test lets through when it says, with `answer` letting it through. */
function held(response: () => Response) {
  let answer = () => {};
  const answered = new Promise<Response>((resolve) => (answer = () => resolve(response())));
  return { answered: () => answered, answer: () => act(async () => answer()) };
}

/** The Email tab's settings, keeping what it saves as workspace settings does. */
function showSettings(start: Email, { shown = true } = {}) {
  const callbacks = {
    onAccountChanged: vi.fn(),
    onEmailChanged: vi.fn(),
    onFromSaved: vi.fn(),
    onSaved: vi.fn(),
    onFailed: vi.fn(),
  };
  function Harness({ visible }: { visible: boolean }) {
    const [email, setEmail] = useState(start);
    const [askForAccount] = useState(() => () => callbacks.onAccountChanged);
    return (
      <EmailSettings
        email={email}
        shown={visible}
        askForAccount={askForAccount}
        onEmailChanged={(changed) => {
          callbacks.onEmailChanged(changed);
          setEmail(changed);
        }}
        onFromSaved={(from) => {
          callbacks.onFromSaved(from);
          setEmail((current) => ({ ...current, from }));
        }}
        onSaved={callbacks.onSaved}
        onFailed={callbacks.onFailed}
      />
    );
  }
  const { rerender, unmount } = render(<Harness visible={shown} />);
  return {
    ...callbacks,
    setShown: (visible: boolean) => rerender(<Harness visible={visible} />),
    unmount,
    user: userEvent.setup(),
  };
}

const sendingCard = () => screen.getByRole("region", { name: "Sending email" });
const testCard = () => screen.queryByRole("region", { name: "Test email" });
const choice = (name: string) => screen.getByRole("radio", { name });
const keyField = () => screen.getByRole("textbox", { name: "API key" });
const fromField = () => screen.getByRole("textbox", { name: "From" });
const saveButton = () => screen.getByRole("button", { name: /^(Save changes|Checking…|Saving…)$/ });
const testButton = () => screen.queryByRole("button", { name: "Send me a test email" });
const stopButton = () => screen.queryByRole("button", { name: "Stop sending email" });
const domainNote = () => within(sendingCard()).getByRole("status");
const testStatus = () => within(testCard()!).getByRole("status");
const noted = (text: string) => waitFor(() => expect(domainNote()).toHaveTextContent(text), { timeout: 3000 });

/** Hides the page, as another of the browser's tabs in front of it does, or shows it again. */
const showPage = (state: DocumentVisibilityState) =>
  act(() => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });

afterEach(() => vi.restoreAllMocks());

describe("Sending email", () => {
  it("shows provider choices and From directly on the page on a fresh deploy, with neither provider chosen yet", () => {
    serve(NEW_EMAIL);
    showSettings(NEW_EMAIL);
    expect(sendingCard()).toHaveTextContent(
      "Ember can't send email yet, so it can't email invitations, the links people at your email domains join with, or codes to reset a forgotten password or sign in.",
    );
    expect(choice("Resend")).not.toBeChecked();
    expect(choice("Resend")).toHaveAccessibleDescription(
      "Free for up to 100 emails a day, and 3,000 a month, whatever your Cloudflare plan. It takes a Resend account, and a domain to send from.",
    );
    expect(choice("Cloudflare Email Service")).not.toBeChecked();
    expect(choice("Cloudflare Email Service")).toBeEnabled();
    expect(choice("Cloudflare Email Service")).toHaveAccessibleDescription(
      "Needs the Workers Paid plan ($5 a month) on the Cloudflare account that runs Ember.",
    );
    expect(fromField()).toHaveValue("");
    expect(saveButton()).toBeDisabled();
    expect(testCard()).not.toBeInTheDocument();
  });

  it("sets up Resend with an API key Ember checks and a From address in one save, then allows sending a test email", async () => {
    serve(NEW_EMAIL);
    const { user, onEmailChanged, onFromSaved, onAccountChanged, onSaved } = showSettings(NEW_EMAIL);
    await user.click(choice("Resend"));
    const [domainStep, keyStep] = within(screen.getByRole("list", { name: "Steps to send email with Resend" })).getAllByRole("listitem");
    expect(within(domainStep!).getByRole("link", { name: "Open Resend's domains" })).toHaveAttribute("href", "https://resend.com/domains");
    expect(within(keyStep!).getByRole("link", { name: "Open Resend's API keys" })).toHaveAttribute("href", "https://resend.com/api-keys");
    expect(keyField()).toHaveAttribute("placeholder", "re_…");

    await user.type(keyField(), ` ${RESEND_KEY} `);
    await user.type(fromField(), "  Ember Team   <chat@example.com> ");
    await user.click(saveButton());

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(onEmailChanged).toHaveBeenCalledExactlyOnceWith({ ...NEW_EMAIL, provider: "resend", resendKey: "saved" });
    expect(onFromSaved).toHaveBeenCalledExactlyOnceWith("Ember Team <chat@example.com>");
    expect(onAccountChanged).toHaveBeenCalledWith(EMBER);
    expect(keyField()).toHaveValue("");
    expect(fromField()).toHaveValue("Ember Team <chat@example.com>");
    expect(sendingCard()).toHaveTextContent("Ember sends email from Ember Team <chat@example.com> with Resend.");
    expect(saveButton()).toBeDisabled();
    expect(testButton()).toBeEnabled();

    await user.click(testButton()!);
    expect(await within(testCard()!).findByText("Sent to ada@example.com. If it isn't in your inbox, look in spam.")).toBeInTheDocument();
    expect(asked()).toEqual([
      ["PUT /api/account/resend_api_key", { apiKey: RESEND_KEY }],
      ["PATCH /api/account", { emailFrom: "Ember Team <chat@example.com>" }],
      ["POST /api/account/test_email", undefined],
    ]);
  });

  it("refuses a missing or invalid Resend API key before saving From so Cloudflare is never silently activated", async () => {
    const refusal = "Resend doesn't take this API key. Copy it again from API Keys in Resend, or make another.";
    serve(NEW_EMAIL, { keySaved: () => Response.json({ error: refusal }, { status: 422 }) });
    const { user, onFailed, onFromSaved } = showSettings(NEW_EMAIL);
    await user.click(choice("Resend"));
    await user.type(fromField(), "ember@example.com");
    await user.click(saveButton());
    expect(screen.getByRole("alert")).toHaveTextContent(RESEND_API_KEY_REFUSED);
    expect(keyField()).toHaveAttribute("aria-invalid", "true");
    expect(asked()).toEqual([]);

    await user.type(keyField(), "sk_live_123");
    await user.click(saveButton());
    expect(screen.getByRole("alert")).toHaveTextContent(RESEND_API_KEY_REFUSED);
    expect(asked()).toEqual([]);

    await user.clear(keyField());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.type(keyField(), RESEND_KEY);
    await user.click(saveButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(refusal);
    expect(keyField()).toHaveValue(RESEND_KEY);
    expect(onFromSaved).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
    // Resend rejected the key, so PATCH /api/account was never called.
    expect(asked()).toEqual([["PUT /api/account/resend_api_key", { apiKey: RESEND_KEY }]]);
  });

  it("keeps the Resend API key out of its field's value attribute, where custom CSS could read it", async () => {
    serve(NEW_EMAIL);
    const { user } = showSettings(NEW_EMAIL);
    await user.click(choice("Resend"));
    await user.type(keyField(), RESEND_KEY);
    expect(keyField()).toHaveValue(RESEND_KEY);
    expect(keyField()).not.toHaveAttribute("value");
  });

  it("updates From without requiring re-entry of an already-saved Resend API key", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "chat@example.com" };
    serve(email);
    const { user, onSaved } = showSettings(email);
    expect(choice("Resend")).toBeChecked();
    expect(keyField()).toHaveValue("");
    expect(keyField()).toHaveAccessibleDescription("Ember has a Resend API key already. Paste another to send with it instead.");
    expect(fromField()).toHaveValue("chat@example.com");
    expect(saveButton()).toBeDisabled();

    await user.clear(fromField());
    await user.type(fromField(), "Ember <ember@example.com>");
    // Unsaved edits disable test email with a reminder.
    expect(testButton()).toBeDisabled();
    expect(testCard()).toHaveTextContent("Save your changes before sending a test email.");

    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(asked()).toEqual([["PATCH /api/account", { emailFrom: "Ember <ember@example.com>" }]]);
    expect(sendingCard()).toHaveTextContent("Ember sends email from Ember <ember@example.com> with Resend.");
    expect(testButton()).toBeEnabled();
  });

  it("replaces a saved Resend API key without changing From", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "chat@example.com" };
    const answer = held(() => Response.json(email));
    serve(email, { keySaved: answer.answered });
    const { user, onSaved } = showSettings(email);
    await user.type(keyField(), RESEND_KEY);
    await user.click(saveButton());
    expect(screen.getByRole("button", { name: "Checking…" })).toBeDisabled();

    await answer.answer();
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(keyField()).toHaveValue("");
    expect(asked()).toEqual([["PUT /api/account/resend_api_key", { apiKey: RESEND_KEY }]]);
  });

  it("switches from Resend to Cloudflare only on Save, forgetting the saved Resend key while preserving From", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "chat@example.com" };
    serve(email);
    const { user, onEmailChanged, onSaved } = showSettings(email);
    await user.click(choice("Cloudflare Email Service"));
    expect(sendingCard()).toHaveTextContent("Ember will stop sending with Resend, and forget its API key.");
    // Selecting Cloudflare does not delete the key yet.
    expect(asked().filter(([req]) => req !== "POST /api/account/sending_domain_checks")).toEqual([]);
    expect(testButton()).toBeDisabled();

    // Switching back cancels cleanly with no network write.
    await user.click(choice("Resend"));
    expect(testButton()).toBeEnabled();
    expect(saveButton()).toBeDisabled();

    // Switching to Cloudflare and saving forgets the key and keeps From.
    await user.click(choice("Cloudflare Email Service"));
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(onEmailChanged).toHaveBeenCalledExactlyOnceWith({ ...email, provider: "cloudflare", resendKey: null });
    expect(asked().filter(([req]) => req !== "POST /api/account/sending_domain_checks")).toEqual([["DELETE /api/account/resend_api_key", undefined]]);
    expect(sendingCard()).toHaveTextContent("Ember sends email from chat@example.com with Cloudflare Email Service.");
    expect(sendingCard()).not.toHaveTextContent("forget its API key");
  });

  it("shows Cloudflare setup steps and disables Cloudflare when EMAIL binding is missing, pre-selecting Resend", () => {
    const email: Email = { provider: null, resendKey: null, cloudflare: false, from: null };
    serve(email);
    showSettings(email);
    expect(choice("Cloudflare Email Service")).toBeDisabled();
    expect(choice("Cloudflare Email Service")).toHaveAccessibleDescription("This Worker has no EMAIL binding, which Cloudflare Email Service sends with.");
    expect(choice("Resend")).toBeChecked();
    expect(keyField()).toBeInTheDocument();
  });

  it("shows Cloudflare steps with dashboard links and checks sending domain DNS once typing stops, only while shown", async () => {
    const check = held(() => Response.json({ onboarded: true }));
    serve(NEW_EMAIL, { domainChecked: check.answered });
    const { user, setShown } = showSettings(NEW_EMAIL, { shown: false });
    await user.click(choice("Cloudflare Email Service"));
    const [plan, domainStep] = within(screen.getByRole("list", { name: "Steps to send email with Cloudflare" })).getAllByRole("listitem");
    expect(within(plan!).getByRole("link", { name: "Open Workers plans" })).toHaveAttribute("href", WORKERS_PLANS);
    expect(within(domainStep!).getByRole("link", { name: "Open Email Sending in the Cloudflare dashboard" })).toHaveAttribute("href", EMAIL_SENDING_DASHBOARD);

    await user.type(fromField(), "Ember <ember@Mail.Example.com>");
    // While hidden, no DNS check fires.
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(asked()).toEqual([]);

    // Once shown, the DNS check runs after the debounce.
    setShown(true);
    await noted("Checking that mail.example.com is onboarded to Cloudflare Email Sending…");
    await check.answer();
    await noted("mail.example.com is onboarded to Cloudflare Email Sending.");
    expect(domainNote()).toHaveClass("text-positive");
    expect(fromField()).toHaveAccessibleDescription("mail.example.com is onboarded to Cloudflare Email Sending.");
    expect(asked()).toEqual([["POST /api/account/sending_domain_checks", { domain: "mail.example.com" }]]);
  });

  it("says when a domain isn't onboarded to Cloudflare Email Sending without blocking Save, and handles lookup failures", async () => {
    let calls = 0;
    serve(NEW_EMAIL, { domainChecked: () => Response.json({ onboarded: ++calls === 1 ? false : null }) });
    const { user, onSaved } = showSettings(NEW_EMAIL);
    await user.click(choice("Cloudflare Email Service"));
    await user.type(fromField(), "ember@example.org");
    await noted("example.org isn't onboarded to Cloudflare Email Sending yet, as its DNS doesn't have the records Onboard Domain adds.");
    expect(domainNote()).toHaveClass("text-negative");
    expect(within(domainNote()).getByRole("link", { name: "Open Email Sending in the Cloudflare dashboard" })).toHaveAttribute("href", EMAIL_SENDING_DASHBOARD);
    expect(saveButton()).toBeEnabled();

    await user.clear(fromField());
    await user.type(fromField(), "ember@example.net");
    await noted("Ember couldn't look up example.net just now. The test email will say whether Cloudflare sends from it.");
    expect(domainNote()).not.toHaveClass("text-positive", "text-negative");

    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(asked()).toEqual([
      ["POST /api/account/sending_domain_checks", { domain: "example.org" }],
      ["POST /api/account/sending_domain_checks", { domain: "example.net" }],
      ["PATCH /api/account", { emailFrom: "ember@example.net" }],
    ]);
  });

  it("checks a domain again once the page is shown again, as after onboarding it in the Cloudflare dashboard's tab", async () => {
    const before = held(() => Response.json({ onboarded: false }));
    const after = held(() => Response.json({ onboarded: true }));
    const checks = [before, after];
    serve(NEW_EMAIL, { domainChecked: () => checks.shift()!.answered() });
    const { user } = showSettings(NEW_EMAIL);
    await user.click(choice("Cloudflare Email Service"));
    await user.type(fromField(), "ember@example.org");
    await noted("Checking that example.org is onboarded to Cloudflare Email Sending…");
    await before.answer();
    await noted("example.org isn't onboarded to Cloudflare Email Sending yet");

    // Typing the address again while the page stays in sight asks nothing more.
    await user.clear(fromField());
    await user.type(fromField(), "ember@example.org");
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(asked()).toHaveLength(1);

    // The administrator onboards it in the Cloudflare dashboard's tab, then comes back.
    await showPage("hidden");
    await showPage("visible");
    await noted("Checking that example.org is onboarded to Cloudflare Email Sending…");
    await after.answer();
    await noted("example.org is onboarded to Cloudflare Email Sending.");
    expect(asked()).toEqual([
      ["POST /api/account/sending_domain_checks", { domain: "example.org" }],
      ["POST /api/account/sending_domain_checks", { domain: "example.org" }],
    ]);
  });

  it("checks a domain again once the Email tab is opened again", async () => {
    let onboarded = false;
    serve(NEW_EMAIL, { domainChecked: () => Response.json({ onboarded }) });
    const { user, setShown } = showSettings(NEW_EMAIL);
    await user.click(choice("Cloudflare Email Service"));
    await user.type(fromField(), "ember@example.org");
    await noted("example.org isn't onboarded to Cloudflare Email Sending yet");

    setShown(false);
    onboarded = true;
    setShown(true);
    await noted("example.org is onboarded to Cloudflare Email Sending.");
    expect(asked()).toEqual([
      ["POST /api/account/sending_domain_checks", { domain: "example.org" }],
      ["POST /api/account/sending_domain_checks", { domain: "example.org" }],
    ]);
  });

  it("lets go of a check answered once the page was left, as the domain may have been onboarded since", async () => {
    const before = held(() => Response.json({ onboarded: false }));
    const after = held(() => Response.json({ onboarded: true }));
    const checks = [before, after];
    serve(NEW_EMAIL, { domainChecked: () => checks.shift()!.answered() });
    const { user } = showSettings(NEW_EMAIL);
    await user.click(choice("Cloudflare Email Service"));
    await user.type(fromField(), "ember@example.org");
    await noted("Checking that example.org is onboarded to Cloudflare Email Sending…");

    await showPage("hidden");
    await showPage("visible");
    await waitFor(() => expect(asked()).toHaveLength(2), { timeout: 3000 });
    await after.answer();
    await noted("example.org is onboarded to Cloudflare Email Sending.");
    await before.answer();
    expect(domainNote()).toHaveTextContent("example.org is onboarded to Cloudflare Email Sending.");
  });

  it("hides provider choices and API key while RESEND_API_KEY is a Worker secret, allowing direct From edits", async () => {
    const email: Email = { provider: "resend", resendKey: "secret", cloudflare: true, from: null };
    serve(email);
    const { user, onSaved } = showSettings(email);
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "API key" })).not.toBeInTheDocument();
    expect(sendingCard()).toHaveTextContent("RESEND_API_KEY");

    await user.type(fromField(), "Ember <ember@example.com>");
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(sendingCard()).toHaveTextContent("Ember sends email from Ember <ember@example.com> with Resend, with the API key in RESEND_API_KEY.");
    expect(asked()).toEqual([["PATCH /api/account", { emailFrom: "Ember <ember@example.com>" }]]);
  });

  it("refuses a From address that isn't one without saving, until it's edited", async () => {
    const email: Email = { provider: "resend", resendKey: "secret", cloudflare: true, from: null };
    serve(email);
    const { user, onFromSaved } = showSettings(email);
    await user.type(fromField(), "Ember");
    await user.click(saveButton());
    expect(screen.getByRole("alert")).toHaveTextContent(EMAIL_FROM_REFUSED);
    expect(fromField()).toHaveAttribute("aria-invalid", "true");
    expect(fromField()).toHaveAccessibleDescription(EMAIL_FROM_REFUSED);
    expect(onFromSaved).not.toHaveBeenCalled();
    expect(asked()).toEqual([]);

    await user.type(fromField(), " <ember@example.com>");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fromField()).toHaveAttribute("aria-invalid", "false");
  });

  it("takes the From address away once the administrator confirms Stop sending email, keeping any saved Resend key", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "Ember <ember@example.com>" };
    const answer = held(() => Response.json({ account: EMBER }));
    const fetchSpy = serve(email, { fromSaved: answer.answered });
    const sure = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const { user, onAccountChanged, onFromSaved } = showSettings(email);
    await user.click(stopButton()!);
    expect(sure).toHaveBeenCalledWith(CONFIRM_STOP_EMAIL);
    expect(fetchSpy).not.toHaveBeenCalled();

    await user.click(stopButton()!);
    expect(fetchSpy).toHaveBeenCalledWith("/api/account", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ emailFrom: null }) }));
    expect(stopButton()).toBeDisabled();
    await answer.answer();
    expect(onAccountChanged).toHaveBeenCalledWith(EMBER);
    expect(onFromSaved).toHaveBeenCalledWith(null);
    expect(testCard()).not.toBeInTheDocument();
    expect(fromField()).toHaveValue("");
    expect(choice("Resend")).toBeChecked();
    expect(keyField()).toHaveAccessibleDescription("Ember has a Resend API key already. Paste another to send with it instead.");
  });

  it("leaves unexpected save and stop failures to the page's alerts", async () => {
    const email: Email = { provider: "resend", resendKey: "secret", cloudflare: true, from: "Ember <ember@example.com>" };
    serve(email, { fromSaved: () => Response.json({ error: "Only administrators can change the workspace" }, { status: 403 }) });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user, onFailed, onFromSaved } = showSettings(email);

    await user.clear(fromField());
    await user.type(fromField(), "chat@example.com");
    await user.click(saveButton());
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(new ApiError(403, "Only administrators can change the workspace")));
    expect(fromField()).toHaveValue("chat@example.com");
    expect(onFromSaved).not.toHaveBeenCalled();

    await user.click(stopButton()!);
    await waitFor(() => expect(onFailed).toHaveBeenCalledTimes(2));
    expect(stopButton()).toBeEnabled();
  });

  it("sends a test email, forgets stale results when From changes, and surfaces provider refusals inline", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "chat@example.com" };
    const answer = held(() => Response.json({ to: "ada@example.com" }));
    serve(email, { testSent: answer.answered });
    const { user } = showSettings(email);
    await user.click(testButton()!);
    expect(testStatus()).toHaveTextContent("Sending a test email…");
    expect(testButton()).toBeDisabled();

    await answer.answer();
    expect(testStatus()).toHaveTextContent("Sent to ada@example.com. If it isn't in your inbox, look in spam.");
    expect(testButton()).toBeEnabled();

    // Changing and saving From clears the previous test result.
    await user.clear(fromField());
    await user.type(fromField(), "ember@example.com");
    await user.click(saveButton());
    await waitFor(() => expect(testStatus()).toHaveTextContent(""));
  });

  it.each([
    [502, "Resend refused it: The example.com domain is not verified."],
    [503, CANT_SEND_EMAIL],
    [422, "Give Ember a From address first."],
  ])("says why the test email wasn't sent when the server answers %i", async (status, error) => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "Ember <ember@example.com>" };
    serve(email, { testSent: () => Response.json({ error }, { status }) });
    const { user, onFailed } = showSettings(email);
    await user.click(testButton()!);
    expect(await within(testCard()!).findByText(error, { selector: "[role=status]" })).toBeInTheDocument();
    expect(onFailed).not.toHaveBeenCalled();
  });

  it("leaves a test email that failed for another reason to the page's alerts", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "chat@example.com" };
    serve(email, { testSent: () => Response.json({ error: "Only administrators can change the workspace" }, { status: 403 }) });
    const { user, onFailed } = showSettings(email);
    await user.click(testButton()!);
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(new ApiError(403, "Only administrators can change the workspace")));
    expect(testStatus()).toHaveTextContent("");
    expect(testButton()).toBeEnabled();
  });

  it("resets a prior test email refusal when rotating a saved Resend API key without changing From", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "chat@example.com" };
    serve(email, {
      testSent: () =>
        Response.json(
          { error: "Resend doesn't take Ember's API key anymore. Make another under API Keys in Resend, and give it to Ember under Email in Admin." },
          { status: 502 },
        ),
    });
    const { user, onSaved } = showSettings(email);
    await user.click(testButton()!);
    expect(await within(testCard()!).findByText(/Resend doesn't take Ember's API key anymore/, { selector: "[role=status]" })).toBeInTheDocument();

    await user.type(keyField(), RESEND_KEY);
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(testStatus()).toHaveTextContent("");
    expect(keyField()).toHaveValue("");
  });

  it("clears an abandoned draft Resend API key when switching to Cloudflare and saving", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "chat@example.com" };
    serve(email);
    const { user, onSaved } = showSettings(email);
    await user.type(keyField(), RESEND_KEY);
    await user.click(choice("Cloudflare Email Service"));
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());

    await user.click(choice("Resend"));
    expect(keyField()).toHaveValue("");
  });

  it("keeps UI consistent when saving a Resend key succeeds but saving From fails, retrying only PATCH /api/account", async () => {
    let fromAttempts = 0;
    serve(NEW_EMAIL, {
      fromSaved: () => (++fromAttempts === 1 ? Response.json({ error: "Server error" }, { status: 500 }) : Response.json({ account: EMBER })),
    });
    const { user, onFailed, onSaved } = showSettings(NEW_EMAIL);
    await user.click(choice("Resend"));
    await user.type(keyField(), RESEND_KEY);
    await user.type(fromField(), "Ember <ember@example.com>");
    await user.click(saveButton());

    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(new ApiError(500, "Server error")));
    expect(onSaved).not.toHaveBeenCalled();
    expect(keyField()).toHaveValue("");
    expect(keyField()).toHaveAccessibleDescription("Ember has a Resend API key already. Paste another to send with it instead.");
    expect(fromField()).toHaveValue("Ember <ember@example.com>");

    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(asked()).toEqual([
      ["PUT /api/account/resend_api_key", { apiKey: RESEND_KEY }],
      ["PATCH /api/account", { emailFrom: "Ember <ember@example.com>" }],
      ["PATCH /api/account", { emailFrom: "Ember <ember@example.com>" }],
    ]);
  });

  it("keeps UI consistent when forgetting a Resend key succeeds but saving From fails, retrying only PATCH /api/account", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: null };
    let fromAttempts = 0;
    serve(email, {
      fromSaved: () => (++fromAttempts === 1 ? Response.json({ error: "Server error" }, { status: 500 }) : Response.json({ account: EMBER })),
    });
    const { user, onFailed, onSaved } = showSettings(email);
    await user.click(choice("Cloudflare Email Service"));
    await user.type(fromField(), "Ember <ember@example.com>");
    await user.click(saveButton());

    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(new ApiError(500, "Server error")));
    expect(onSaved).not.toHaveBeenCalled();
    expect(choice("Cloudflare Email Service")).toBeChecked();
    expect(fromField()).toHaveValue("Ember <ember@example.com>");

    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(asked().filter(([req]) => req !== "POST /api/account/sending_domain_checks")).toEqual([
      ["DELETE /api/account/resend_api_key", undefined],
      ["PATCH /api/account", { emailFrom: "Ember <ember@example.com>" }],
      ["PATCH /api/account", { emailFrom: "Ember <ember@example.com>" }],
    ]);
  });

  it("clears unsaved From edits on Stop sending email, keeps Resend selected, and resumes sending with only PATCH /api/account", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "old@example.com" };
    serve(email);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user, onSaved } = showSettings(email);
    await user.clear(fromField());
    await user.type(fromField(), "unsaved@example.com");

    await user.click(stopButton()!);
    await waitFor(() => expect(testCard()).not.toBeInTheDocument());
    expect(fromField()).toHaveValue("");
    expect(choice("Resend")).toBeChecked();

    await user.type(fromField(), "resumed@example.com");
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(asked()).toEqual([
      ["PATCH /api/account", { emailFrom: null }],
      ["PATCH /api/account", { emailFrom: "resumed@example.com" }],
    ]);
  });

  it("does not save or fire onSaved when submitting a clean form", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "chat@example.com" };
    serve(email);
    const { user, onSaved } = showSettings(email);
    await user.type(fromField(), "{Enter}");
    expect(onSaved).not.toHaveBeenCalled();
    expect(asked()).toEqual([]);
  });

  it("finishes saving From if EmailSettings unmounts while saving a Resend API key", async () => {
    const key = held(() => Response.json({ provider: "resend", resendKey: "saved", cloudflare: true, from: null }));
    serve(NEW_EMAIL, { keySaved: key.answered });
    const { user, unmount, onAccountChanged, onFromSaved, onSaved } = showSettings(NEW_EMAIL);
    await user.click(choice("Resend"));
    await user.type(keyField(), RESEND_KEY);
    await user.type(fromField(), "Ember <ember@example.com>");
    await user.click(saveButton());

    unmount();
    await key.answer();
    await waitFor(() => expect(onFromSaved).toHaveBeenCalledWith("Ember <ember@example.com>"));
    expect(onAccountChanged).toHaveBeenCalledWith(EMBER);
    expect(onSaved).not.toHaveBeenCalled();
    expect(asked()).toEqual([
      ["PUT /api/account/resend_api_key", { apiKey: RESEND_KEY }],
      ["PATCH /api/account", { emailFrom: "Ember <ember@example.com>" }],
    ]);
  });

  it("finishes saving From if EmailSettings unmounts while forgetting a Resend API key", async () => {
    const start: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "old@example.com" };
    const forgot = held(() => Response.json({ provider: "cloudflare", resendKey: null, cloudflare: true, from: "old@example.com" }));
    serve(start, { keyForgotten: forgot.answered });
    const { user, unmount, onAccountChanged, onFromSaved, onSaved } = showSettings(start);
    await user.click(choice("Cloudflare Email Service"));
    await user.clear(fromField());
    await user.type(fromField(), "new@example.com");
    await user.click(saveButton());

    unmount();
    await forgot.answer();
    await waitFor(() => expect(onFromSaved).toHaveBeenCalledWith("new@example.com"));
    expect(onAccountChanged).toHaveBeenCalledWith(EMBER);
    expect(onSaved).not.toHaveBeenCalled();
    expect(asked().filter(([req]) => req !== "POST /api/account/sending_domain_checks")).toEqual([
      ["DELETE /api/account/resend_api_key", undefined],
      ["PATCH /api/account", { emailFrom: "new@example.com" }],
    ]);
  });
});
