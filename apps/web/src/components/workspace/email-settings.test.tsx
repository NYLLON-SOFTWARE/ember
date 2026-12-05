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
  type ResendDomains,
} from "@ember/protocol";
import { ApiError } from "@/lib/api";
import {
  AGENT_SETUP_PROMPTS,
  CONFIRM_STOP_EMAIL,
  EMAIL_SENDING_DASHBOARD,
  EmailSettings,
  WORKERS_PLANS,
} from "./email-settings";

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
const DEFAULT_DOMAINS: ResendDomains = {
  domains: [
    { name: "example.com", status: "verified" },
    { name: "mail.example.com", status: "verified" },
    { name: "pending.example.com", status: "pending" },
  ],
  restricted: false,
};

interface Answers {
  keySaved?: () => Response | Promise<Response>;
  keyForgotten?: () => Response | Promise<Response>;
  fromSaved?: () => Response | Promise<Response>;
  domainChecked?: () => Response | Promise<Response>;
  resendDomains?: (body?: { apiKey: string }) => Response | Promise<Response>;
  testSent?: () => Response | Promise<Response>;
}

/** Answers the Email tab's requests as the server would, or as `answers` says. */
function serve(start: Email, { keySaved, keyForgotten, fromSaved, domainChecked, resendDomains, testSent }: Answers = {}) {
  let email = start;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const method = init?.method ?? "GET";
    switch (`${method} ${String(input)}`) {
      case "PUT /api/account/resend_api_key":
        if (keySaved) return keySaved();
        email = { ...email, provider: "resend", resendKey: "saved" };
        return Response.json(email);
      case "DELETE /api/account/resend_api_key":
        if (keyForgotten) return keyForgotten();
        email = { ...email, provider: email.cloudflare ? "cloudflare" : null, resendKey: null };
        return Response.json(email);
      case "GET /api/account/resend_domains":
        return resendDomains ? resendDomains() : Response.json(DEFAULT_DOMAINS);
      case "POST /api/account/resend_domains":
        return resendDomains ? resendDomains(JSON.parse(String(init?.body)) as { apiKey: string }) : Response.json(DEFAULT_DOMAINS);
      case "PATCH /api/account":
        if (fromSaved) return fromSaved();
        email = { ...email, from: (JSON.parse(String(init?.body)) as AccountChanges).emailFrom ?? null };
        return Response.json({ account: EMBER });
      case "POST /api/account/sending_domain_checks":
        return domainChecked ? domainChecked() : Response.json({ onboarded: true });
      case "POST /api/account/test_email":
        return testSent ? testSent() : Response.json({ to: "ada@example.com" });
      default:
        throw new Error(`Unexpected request for ${method} ${String(input)}`);
    }
  });
}

/** What the component asked of the server, in order, with what it sent. */
const asked = () =>
  vi
    .mocked(fetch)
    .mock.calls.map(([input, init]) => [`${init?.method ?? "GET"} ${String(input)}`, init?.body === undefined ? undefined : JSON.parse(String(init.body))]);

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
const domainSelect = () => screen.getByRole("combobox", { name: "Verified Resend domain" });
const customNameField = () => screen.getByRole("textbox", { name: "Custom sender name" });
const saveButton = () => screen.getByRole("button", { name: /^(Save changes|Checking…|Saving…)$/ });
const testButton = () => screen.queryByRole("button", { name: "Send me a test email" });
const stopButton = () => screen.queryByRole("button", { name: "Stop sending email" });
const domainNote = () => within(sendingCard()).getByRole("status");
const testStatus = () => within(testCard()!).getByRole("status");
const noted = (text: string) => waitFor(() => expect(domainNote()).toHaveTextContent(text), { timeout: 3000 });
const activeKeyBadge = () => screen.queryByRole("img", { name: "Active Resend API key saved" });

/** Waits until the Resend domain picker has loaded and enabled the From local-part input. */
const waitForResendDomains = () => waitFor(() => expect(fromField()).toBeEnabled());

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
    expect(screen.queryByRole("button", { name: /Onboard your agent/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manual setup instructions" })).not.toBeInTheDocument();
    expect(fromField()).toHaveValue("");
    expect(saveButton()).toBeDisabled();
    expect(testCard()).not.toBeInTheDocument();
  });

  it("shows agent onboarding and manual setup buttons for both providers, copying the exact prompt and transitioning to Paste to your agent with no cancel X", async () => {
    serve(NEW_EMAIL);
    const { user } = showSettings(NEW_EMAIL);
    const writeText = vi.spyOn(navigator.clipboard, "writeText");

    await user.click(choice("Resend"));
    // No inline numbered instructions cluttering the main card.
    expect(within(sendingCard()).queryByRole("list")).not.toBeInTheDocument();

    const resendOnboard = screen.getByRole("button", { name: "Onboard your agent to use Resend" });
    const manualBtn = screen.getByRole("button", { name: "Manual setup instructions" });
    expect(resendOnboard).toHaveClass("rounded-[9px]");
    expect(resendOnboard).not.toHaveClass("rounded-full");
    expect(manualBtn).toHaveClass("rounded-[9px]");
    expect(manualBtn).not.toHaveClass("rounded-full");

    await user.click(resendOnboard);
    expect(writeText).toHaveBeenCalledWith(AGENT_SETUP_PROMPTS.resend);
    expect(resendOnboard).toHaveAccessibleName("Paste to your agent");
    expect(within(resendOnboard).getByText("Paste to your agent")).toHaveClass("paste-shimmer");
    // No dismiss X button in the waiting state.
    expect(screen.queryByRole("button", { name: /cancel|dismiss|reset/i })).not.toBeInTheDocument();

    // Clicking again re-copies cleanly.
    await user.click(resendOnboard);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(resendOnboard).toHaveAccessibleName("Paste to your agent");

    // Switching to Cloudflare resets the button back to the default Cloudflare label and copies Cloudflare's URL.
    await user.click(choice("Cloudflare Email Service"));
    const cfOnboard = screen.getByRole("button", { name: "Onboard your agent to use Cloudflare" });
    expect(within(sendingCard()).queryByRole("list")).not.toBeInTheDocument();
    await user.click(cfOnboard);
    expect(writeText).toHaveBeenLastCalledWith(AGENT_SETUP_PROMPTS.cloudflare);
    expect(cfOnboard).toHaveAccessibleName("Paste to your agent");

    // Switching back to Resend resets it again.
    await user.click(choice("Resend"));
    expect(screen.getByRole("button", { name: "Onboard your agent to use Resend" })).toBeInTheDocument();
  });

  it("opens Manual setup instructions in a modal dialog for both Resend and Cloudflare", async () => {
    serve(NEW_EMAIL);
    const { user } = showSettings(NEW_EMAIL);

    await user.click(choice("Resend"));
    await user.click(screen.getByRole("button", { name: "Manual setup instructions" }));
    const resendDialog = screen.getByRole("dialog", { name: "Manual setup for Resend" });
    const resendSteps = within(resendDialog).getAllByRole("listitem");
    expect(resendSteps).toHaveLength(3);
    expect(within(resendSteps[0]!).getByRole("link", { name: "Open Resend's domains" })).toHaveAttribute("href", "https://resend.com/domains");
    expect(resendSteps[1]).toHaveTextContent("Full access");
    expect(within(resendSteps[1]!).getByRole("link", { name: "Open Resend's API keys" })).toHaveAttribute("href", "https://resend.com/api-keys");
    await user.click(within(resendDialog).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(choice("Cloudflare Email Service"));
    await user.click(screen.getByRole("button", { name: "Manual setup instructions" }));
    const cfDialog = screen.getByRole("dialog", { name: "Manual setup for Cloudflare Email Service" });
    const cfSteps = within(cfDialog).getAllByRole("listitem");
    expect(cfSteps).toHaveLength(3);
    expect(within(cfSteps[0]!).getByRole("link", { name: "Open Workers plans" })).toHaveAttribute("href", WORKERS_PLANS);
    expect(within(cfSteps[1]!).getByRole("link", { name: "Open Email Sending in the Cloudflare dashboard" })).toHaveAttribute("href", EMAIL_SENDING_DASHBOARD);
    await user.click(within(cfDialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("sets up Resend by loading verified domains for the typed API key, picking a domain with an optional sender name, saving, and sending a test email", async () => {
    serve(NEW_EMAIL);
    const { user, onEmailChanged, onFromSaved, onAccountChanged, onSaved } = showSettings(NEW_EMAIL);
    await user.click(choice("Resend"));
    expect(keyField()).toHaveAttribute("placeholder", "re_…");
    expect(activeKeyBadge()).not.toBeInTheDocument();
    // First-time setup disables From until an API key loads verified domains.
    expect(fromField()).toBeDisabled();
    expect(domainSelect()).toBeDisabled();
    expect(sendingCard()).toHaveTextContent("Enter a Resend API key to load your verified domains.");
    expect(saveButton()).toBeDisabled();

    await user.type(keyField(), ` ${RESEND_KEY} `);
    await waitForResendDomains();

    // Verified domains are selectable; pending domains are shown disabled.
    const options = within(domainSelect()).getAllByRole<HTMLOptionElement>("option");
    expect(options.map((o) => [o.value, o.textContent, o.disabled])).toEqual([
      ["example.com", "example.com", false],
      ["mail.example.com", "mail.example.com", false],
      ["pending.example.com", "pending.example.com (pending verification)", true],
    ]);
    expect(domainSelect()).toHaveValue("example.com");

    await user.type(fromField(), "chat");
    await user.selectOptions(domainSelect(), "mail.example.com");
    await user.click(screen.getByRole("button", { name: "+ Use a custom sender name" }));
    await user.type(customNameField(), "  Ember Team  ");
    expect(sendingCard()).toHaveTextContent("Email will appear from Ember Team <chat@mail.example.com>.");

    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(onEmailChanged).toHaveBeenCalledExactlyOnceWith({ ...NEW_EMAIL, provider: "resend", resendKey: "saved" });
    expect(onFromSaved).toHaveBeenCalledExactlyOnceWith("Ember Team <chat@mail.example.com>");
    expect(onAccountChanged).toHaveBeenCalledWith(EMBER);
    expect(keyField()).toHaveValue("");
    expect(keyField()).toHaveAttribute("placeholder", "Paste a new key to replace (re_…)");
    expect(activeKeyBadge()).toBeInTheDocument();
    expect(sendingCard()).not.toHaveTextContent("Ember has a Resend API key already");
    expect(fromField()).toHaveValue("chat");
    expect(domainSelect()).toHaveValue("mail.example.com");
    expect(customNameField()).toHaveValue("Ember Team");
    expect(sendingCard()).toHaveTextContent("Ember sends email from Ember Team <chat@mail.example.com> with Resend.");
    expect(saveButton()).toBeDisabled();
    expect(testButton()).toBeEnabled();

    await user.click(testButton()!);
    expect(await within(testCard()!).findByText("Sent to ada@example.com. If it isn't in your inbox, look in spam.")).toBeInTheDocument();
    expect(asked()).toEqual([
      ["POST /api/account/resend_domains", { apiKey: RESEND_KEY }],
      ["PUT /api/account/resend_api_key", { apiKey: RESEND_KEY }],
      ["PATCH /api/account", { emailFrom: "Ember Team <chat@mail.example.com>" }],
      ["POST /api/account/test_email", undefined],
    ]);
  });

  it("refuses invalid Resend API keys when checking the key or saving, without calling PATCH /api/account", async () => {
    const refusal = "Resend doesn't take this API key. Copy it again from API Keys in Resend, or make another.";
    serve(NEW_EMAIL, {
      resendDomains: () => Response.json({ error: refusal }, { status: 422 }),
    });
    const { user, onFailed, onFromSaved } = showSettings(NEW_EMAIL);
    await user.click(choice("Resend"));

    await user.type(keyField(), "sk_live_123");
    await user.click(screen.getByRole("button", { name: "Check key" }));
    expect(screen.getByRole("alert")).toHaveTextContent(RESEND_API_KEY_REFUSED);
    expect(keyField()).toHaveAttribute("aria-invalid", "true");
    expect(asked()).toEqual([]);

    await user.clear(keyField());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.type(keyField(), RESEND_KEY);
    await user.click(screen.getByRole("button", { name: "Check key" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(refusal);
    expect(keyField()).toHaveValue(RESEND_KEY);
    expect(fromField()).toBeDisabled();
    expect(saveButton()).toBeDisabled();
    expect(onFromSaved).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
    expect(asked()).toEqual([["POST /api/account/resend_domains", { apiKey: RESEND_KEY }]]);
  });

  it("blocks saving when Resend returns 0 verified domains, listing pending domains and offering Refresh domains", async () => {
    let checks = 0;
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: null };
    serve(email, {
      resendDomains: () =>
        ++checks === 1
          ? Response.json({ domains: [{ name: "test.com", status: "pending" }], restricted: false })
          : Response.json({ domains: [{ name: "test.com", status: "verified" }], restricted: false }),
    });
    const { user } = showSettings(email);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("No verified domains found in Resend.");
    expect(alert).toHaveTextContent("test.com is still pending DNS verification.");
    expect(within(alert).getByRole("link", { name: "Open Resend's domains" })).toHaveAttribute("href", "https://resend.com/domains");
    expect(fromField()).toBeDisabled();
    expect(domainSelect()).toBeDisabled();
    expect(saveButton()).toBeDisabled();

    // Refreshing domains after DNS verifies unlocks the picker.
    await user.click(screen.getByRole("button", { name: "Refresh domains" }));
    await waitForResendDomains();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(domainSelect()).toHaveValue("test.com");
    expect(asked()).toEqual([
      ["GET /api/account/resend_domains", undefined],
      ["GET /api/account/resend_domains", undefined],
    ]);
  });

  it("shows a caution banner and blocks saving for a Sending-only (restricted) key, recovering when a Full-access key is checked", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "ember@example.com" };
    serve(email, {
      resendDomains: (body) =>
        body?.apiKey === RESEND_KEY
          ? Response.json({ domains: [{ name: "example.com", status: "verified" }], restricted: false })
          : Response.json({ domains: [], restricted: true }),
    });
    const { user, onSaved } = showSettings(email);

    const banner = await screen.findByRole("alert");
    expect(banner).toHaveClass("bg-caution-background", "border-caution-border");
    expect(banner).toHaveTextContent("This API key only has Sending access");
    expect(banner).toHaveTextContent("Full access");
    expect(within(banner).getByRole("link", { name: "Resend's API keys" })).toHaveAttribute("href", "https://resend.com/api-keys");
    expect(fromField()).toBeDisabled();
    expect(saveButton()).toBeDisabled();

    // Pasting a Full-access key and clicking Check key loads verified domains and lets the admin save.
    await user.type(keyField(), RESEND_KEY);
    await user.click(screen.getByRole("button", { name: "Check key" }));
    await waitForResendDomains();
    expect(screen.queryByText("This API key only has Sending access")).not.toBeInTheDocument();
    expect(saveButton()).toBeEnabled();

    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(asked()).toEqual([
      ["GET /api/account/resend_domains", undefined],
      ["POST /api/account/resend_domains", { apiKey: RESEND_KEY }],
      ["PUT /api/account/resend_api_key", { apiKey: RESEND_KEY }],
    ]);
  });

  it("prevents saving a legacy From address on an unverified domain, switching the picker to a verified domain with an alert", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "ember@test.com" };
    serve(email, {
      resendDomains: () =>
        Response.json({
          domains: [
            { name: "nyllon.com", status: "verified" },
            { name: "test.com", status: "pending" },
          ],
          restricted: false,
        }),
    });
    const { user, onSaved } = showSettings(email);
    await waitForResendDomains();

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Your current domain test.com isn't verified in Resend.");
    expect(domainSelect()).toHaveValue("nyllon.com");
    expect(saveButton()).toBeEnabled();

    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(asked()).toEqual([
      ["GET /api/account/resend_domains", undefined],
      ["PATCH /api/account", { emailFrom: "ember@nyllon.com" }],
    ]);
  });

  it("shows an inline error with Refresh domains retry when loading Resend domains fails with 502 or 422", async () => {
    let calls = 0;
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "ember@example.com" };
    serve(email, {
      resendDomains: () =>
        ++calls === 1
          ? Response.json({ error: "Ember couldn't reach Resend just now." }, { status: 502 })
          : Response.json(DEFAULT_DOMAINS),
    });
    const { user, onFailed } = showSettings(email);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Ember couldn't reach Resend just now.");
    expect(onFailed).not.toHaveBeenCalled();
    expect(fromField()).toBeDisabled();
    expect(saveButton()).toBeDisabled();

    await user.click(within(alert).getByRole("button", { name: "Refresh domains" }));
    await waitForResendDomains();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the Resend API key out of its field's value attribute, where custom CSS could read it", async () => {
    serve(NEW_EMAIL);
    const { user } = showSettings(NEW_EMAIL);
    await user.click(choice("Resend"));
    await user.type(keyField(), RESEND_KEY);
    expect(keyField()).toHaveValue(RESEND_KEY);
    expect(keyField()).not.toHaveAttribute("value");
  });

  it("updates From and resets a custom sender name without requiring re-entry of a saved Resend API key", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "Acme <chat@example.com>" };
    serve(email);
    const { user, onSaved } = showSettings(email);
    await waitForResendDomains();

    expect(choice("Resend")).toBeChecked();
    expect(keyField()).toHaveValue("");
    expect(keyField()).toHaveAttribute("placeholder", "Paste a new key to replace (re_…)");
    expect(activeKeyBadge()).toBeInTheDocument();
    expect(sendingCard()).not.toHaveTextContent("Ember has a Resend API key already");
    expect(fromField()).toHaveValue("chat");
    expect(domainSelect()).toHaveValue("example.com");
    // Custom sender name auto-expands when saved From includes a display name.
    expect(customNameField()).toHaveValue("Acme");
    expect(saveButton()).toBeDisabled();

    await user.clear(fromField());
    await user.type(fromField(), "ember");
    await user.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.queryByRole("textbox", { name: "Custom sender name" })).not.toBeInTheDocument();
    // Unsaved edits disable test email with a reminder.
    expect(testButton()).toBeDisabled();
    expect(testCard()).toHaveTextContent("Save your changes before sending a test email.");

    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(asked()).toEqual([
      ["GET /api/account/resend_domains", undefined],
      ["PATCH /api/account", { emailFrom: "ember@example.com" }],
    ]);
    expect(sendingCard()).toHaveTextContent("Ember sends email from ember@example.com with Resend.");
    expect(testButton()).toBeEnabled();
  });

  it("replaces a saved Resend API key without changing From", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "chat@example.com" };
    const answer = held(() => Response.json(email));
    serve(email, { keySaved: answer.answered });
    const { user, onSaved } = showSettings(email);
    await waitForResendDomains();

    await user.type(keyField(), RESEND_KEY);
    await user.click(saveButton());
    expect(screen.getByRole("button", { name: "Checking…" })).toBeDisabled();

    await answer.answer();
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(keyField()).toHaveValue("");
    expect(asked().filter(([req]) => req !== "GET /api/account/resend_domains")).toEqual([["PUT /api/account/resend_api_key", { apiKey: RESEND_KEY }]]);
  });

  it("defers loading Resend domains while hidden until the Email tab is shown", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "chat@example.com" };
    serve(email);
    const { setShown } = showSettings(email, { shown: false });
    expect(asked()).toEqual([]);

    setShown(true);
    await waitForResendDomains();
    expect(asked()).toEqual([["GET /api/account/resend_domains", undefined]]);
  });

  it("switches from Resend to Cloudflare only on Save, forgetting the saved Resend key while preserving From", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "chat@example.com" };
    serve(email);
    const { user, onEmailChanged, onSaved } = showSettings(email);
    await waitForResendDomains();

    await user.click(choice("Cloudflare Email Service"));
    expect(sendingCard()).toHaveTextContent("Ember will stop sending with Resend, and forget its API key.");
    expect(fromField()).toHaveValue("chat@example.com");
    // Selecting Cloudflare does not delete the key yet.
    expect(asked().filter(([req]) => !["GET /api/account/resend_domains", "POST /api/account/sending_domain_checks"].includes(String(req)))).toEqual([]);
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
    expect(asked().filter(([req]) => !["GET /api/account/resend_domains", "POST /api/account/sending_domain_checks"].includes(String(req)))).toEqual([
      ["DELETE /api/account/resend_api_key", undefined],
    ]);
    expect(sendingCard()).toHaveTextContent("Ember sends email from chat@example.com with Cloudflare Email Service.");
    expect(sendingCard()).not.toHaveTextContent("forget its API key");
  });

  it("disables Cloudflare when EMAIL binding is missing, pre-selecting Resend", () => {
    const email: Email = { provider: null, resendKey: null, cloudflare: false, from: null };
    serve(email);
    showSettings(email);
    expect(choice("Cloudflare Email Service")).toBeDisabled();
    expect(choice("Cloudflare Email Service")).toHaveAccessibleDescription("This Worker has no EMAIL binding, which Cloudflare Email Service sends with.");
    expect(choice("Resend")).toBeChecked();
    expect(keyField()).toBeInTheDocument();
  });

  it("checks Cloudflare sending domain DNS once typing stops, only while shown", async () => {
    const check = held(() => Response.json({ onboarded: true }));
    serve(NEW_EMAIL, { domainChecked: check.answered });
    const { user, setShown } = showSettings(NEW_EMAIL, { shown: false });
    await user.click(choice("Cloudflare Email Service"));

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

  it("hides provider choices and API key while RESEND_API_KEY is a Worker secret, still enforcing verified Resend domains", async () => {
    const email: Email = { provider: "resend", resendKey: "secret", cloudflare: true, from: null };
    serve(email);
    const { user, onSaved } = showSettings(email);
    await waitForResendDomains();

    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "API key" })).not.toBeInTheDocument();
    expect(sendingCard()).toHaveTextContent("RESEND_API_KEY");
    expect(within(sendingCard()).getByRole("link", { name: "Open Resend's domains" })).toHaveAttribute("href", "https://resend.com/domains");

    await user.type(fromField(), "ember");
    await user.click(screen.getByRole("button", { name: "+ Use a custom sender name" }));
    await user.type(customNameField(), "Ember");
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(sendingCard()).toHaveTextContent("Ember sends email from Ember <ember@example.com> with Resend, with the API key in RESEND_API_KEY.");
    expect(asked()).toEqual([
      ["GET /api/account/resend_domains", undefined],
      ["PATCH /api/account", { emailFrom: "Ember <ember@example.com>" }],
    ]);
  });

  it("refuses an invalid From address without saving, until it's edited", async () => {
    const email: Email = { provider: "resend", resendKey: "secret", cloudflare: true, from: null };
    serve(email);
    const { user, onFromSaved } = showSettings(email);
    await waitForResendDomains();

    await user.type(fromField(), "bad local");
    await user.click(saveButton());
    expect(screen.getByRole("alert")).toHaveTextContent(EMAIL_FROM_REFUSED);
    expect(fromField()).toHaveAttribute("aria-invalid", "true");
    expect(fromField()).toHaveAccessibleDescription(EMAIL_FROM_REFUSED);
    expect(onFromSaved).not.toHaveBeenCalled();
    expect(asked()).toEqual([["GET /api/account/resend_domains", undefined]]);

    await user.clear(fromField());
    await user.type(fromField(), "ember");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fromField()).toHaveAttribute("aria-invalid", "false");
  });

  it("takes the From address away once the administrator confirms Stop sending email, keeping any saved Resend key", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "Ember <ember@example.com>" };
    const answer = held(() => Response.json({ account: EMBER }));
    const fetchSpy = serve(email, { fromSaved: answer.answered });
    const sure = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const { user, onAccountChanged, onFromSaved } = showSettings(email);
    await waitForResendDomains();
    fetchSpy.mockClear();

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
    expect(activeKeyBadge()).toBeInTheDocument();
  });

  it("leaves unexpected save and stop failures to the page's alerts", async () => {
    const email: Email = { provider: "resend", resendKey: "secret", cloudflare: true, from: "Ember <ember@example.com>" };
    serve(email, { fromSaved: () => Response.json({ error: "Only administrators can change the workspace" }, { status: 403 }) });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user, onFailed, onFromSaved } = showSettings(email);
    await waitForResendDomains();

    await user.clear(fromField());
    await user.type(fromField(), "chat");
    await user.click(saveButton());
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(new ApiError(403, "Only administrators can change the workspace")));
    expect(fromField()).toHaveValue("chat");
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
    await waitForResendDomains();

    await user.click(testButton()!);
    expect(testStatus()).toHaveTextContent("Sending a test email…");
    expect(testButton()).toBeDisabled();

    await answer.answer();
    expect(testStatus()).toHaveTextContent("Sent to ada@example.com. If it isn't in your inbox, look in spam.");
    expect(testButton()).toBeEnabled();

    // Changing and saving From clears the previous test result.
    await user.clear(fromField());
    await user.type(fromField(), "ember");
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
    await waitForResendDomains();

    await user.click(testButton()!);
    expect(await within(testCard()!).findByText(error, { selector: "[role=status]" })).toBeInTheDocument();
    expect(onFailed).not.toHaveBeenCalled();
  });

  it("leaves a test email that failed for another reason to the page's alerts", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "chat@example.com" };
    serve(email, { testSent: () => Response.json({ error: "Only administrators can change the workspace" }, { status: 403 }) });
    const { user, onFailed } = showSettings(email);
    await waitForResendDomains();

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
    await waitForResendDomains();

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
    await waitForResendDomains();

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
    await waitForResendDomains();

    await user.type(fromField(), "ember");
    await user.click(saveButton());

    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(new ApiError(500, "Server error")));
    expect(onSaved).not.toHaveBeenCalled();
    expect(keyField()).toHaveValue("");
    expect(activeKeyBadge()).toBeInTheDocument();
    expect(fromField()).toHaveValue("ember");
    expect(domainSelect()).toHaveValue("example.com");

    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(asked()).toEqual([
      ["POST /api/account/resend_domains", { apiKey: RESEND_KEY }],
      ["PUT /api/account/resend_api_key", { apiKey: RESEND_KEY }],
      ["PATCH /api/account", { emailFrom: "ember@example.com" }],
      ["PATCH /api/account", { emailFrom: "ember@example.com" }],
    ]);
  });

  it("keeps UI consistent when forgetting a Resend key succeeds but saving From fails, retrying only PATCH /api/account", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: null };
    let fromAttempts = 0;
    serve(email, {
      fromSaved: () => (++fromAttempts === 1 ? Response.json({ error: "Server error" }, { status: 500 }) : Response.json({ account: EMBER })),
    });
    const { user, onFailed, onSaved } = showSettings(email);
    await waitForResendDomains();

    await user.click(choice("Cloudflare Email Service"));
    await user.type(fromField(), "Ember <ember@example.com>");
    await user.click(saveButton());

    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(new ApiError(500, "Server error")));
    expect(onSaved).not.toHaveBeenCalled();
    expect(choice("Cloudflare Email Service")).toBeChecked();
    expect(fromField()).toHaveValue("Ember <ember@example.com>");

    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(asked().filter(([req]) => !["GET /api/account/resend_domains", "POST /api/account/sending_domain_checks"].includes(String(req)))).toEqual([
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
    await waitForResendDomains();

    await user.clear(fromField());
    await user.type(fromField(), "unsaved");

    await user.click(stopButton()!);
    await waitFor(() => expect(testCard()).not.toBeInTheDocument());
    expect(fromField()).toHaveValue("");
    expect(choice("Resend")).toBeChecked();

    await user.type(fromField(), "resumed");
    await user.click(saveButton());
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(asked()).toEqual([
      ["GET /api/account/resend_domains", undefined],
      ["PATCH /api/account", { emailFrom: null }],
      ["PATCH /api/account", { emailFrom: "resumed@example.com" }],
    ]);
  });

  it("does not save or fire onSaved when submitting a clean form", async () => {
    const email: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "chat@example.com" };
    serve(email);
    const { user, onSaved } = showSettings(email);
    await waitForResendDomains();

    await user.type(fromField(), "{Enter}");
    expect(onSaved).not.toHaveBeenCalled();
    expect(asked()).toEqual([["GET /api/account/resend_domains", undefined]]);
  });

  it("finishes saving From if EmailSettings unmounts while saving a Resend API key", async () => {
    const key = held(() => Response.json({ provider: "resend", resendKey: "saved", cloudflare: true, from: null }));
    serve(NEW_EMAIL, { keySaved: key.answered });
    const { user, unmount, onAccountChanged, onFromSaved, onSaved } = showSettings(NEW_EMAIL);
    await user.click(choice("Resend"));
    await user.type(keyField(), RESEND_KEY);
    await waitForResendDomains();

    await user.type(fromField(), "ember");
    await user.click(saveButton());

    unmount();
    await key.answer();
    await waitFor(() => expect(onFromSaved).toHaveBeenCalledWith("ember@example.com"));
    expect(onAccountChanged).toHaveBeenCalledWith(EMBER);
    expect(onSaved).not.toHaveBeenCalled();
    expect(asked()).toEqual([
      ["POST /api/account/resend_domains", { apiKey: RESEND_KEY }],
      ["PUT /api/account/resend_api_key", { apiKey: RESEND_KEY }],
      ["PATCH /api/account", { emailFrom: "ember@example.com" }],
    ]);
  });

  it("finishes saving From if EmailSettings unmounts while forgetting a Resend API key", async () => {
    const start: Email = { provider: "resend", resendKey: "saved", cloudflare: true, from: "old@example.com" };
    const forgot = held(() => Response.json({ provider: "cloudflare", resendKey: null, cloudflare: true, from: "old@example.com" }));
    serve(start, { keyForgotten: forgot.answered });
    const { user, unmount, onAccountChanged, onFromSaved, onSaved } = showSettings(start);
    await waitForResendDomains();

    await user.click(choice("Cloudflare Email Service"));
    await user.clear(fromField());
    await user.type(fromField(), "new@example.com");
    await user.click(saveButton());

    unmount();
    await forgot.answer();
    await waitFor(() => expect(onFromSaved).toHaveBeenCalledWith("new@example.com"));
    expect(onAccountChanged).toHaveBeenCalledWith(EMBER);
    expect(onSaved).not.toHaveBeenCalled();
    expect(asked().filter(([req]) => !["GET /api/account/resend_domains", "POST /api/account/sending_domain_checks"].includes(String(req)))).toEqual([
      ["DELETE /api/account/resend_api_key", undefined],
      ["PATCH /api/account", { emailFrom: "new@example.com" }],
    ]);
  });
});
