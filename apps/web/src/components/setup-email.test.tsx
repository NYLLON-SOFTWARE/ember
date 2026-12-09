import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMAIL_FROM_REFUSED, RESEND_API_KEY_REFUSED, type AccountChanges, type EmailSettings as Email, type HostInfo } from "@ember/protocol";
import { HostContext } from "@/hooks/use-host";
import { EMAIL_QUESTION, SetupEmail } from "./setup-email";

const NEW_EMAIL: Email = { provider: "cloudflare", resendKey: null, cloudflare: true, from: null };
const RESEND_KEY = "re_123456789_abcdefghijklmnop";

type Answer = (init?: RequestInit) => Response | Promise<Response>;

/** Answers as the server would to the administrator Ember was just set up by, or as `answers` say. */
function serve(start: Email = NEW_EMAIL, answers: Record<string, Answer> = {}) {
  let email = start;
  const served: Record<string, Answer> = {
    "GET /api/account": () => Response.json({ email }),
    "PUT /api/account/resend_api_key": () => {
      email = { ...email, provider: "resend", resendKey: "saved" };
      return Response.json(email);
    },
    "PATCH /api/account": (init) => {
      const { emailFrom } = JSON.parse(String(init?.body)) as AccountChanges;
      email = { ...email, from: emailFrom ?? null };
      return Response.json({ account: { name: "Ember" } });
    },
    "POST /api/account/sending_domain_checks": () => Response.json({ onboarded: true }),
    "POST /api/account/test_email": () => Response.json({ to: "ada@example.com" }),
    ...answers,
  };
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const answer = served[`${init?.method ?? "GET"} ${String(input)}`];
    if (!answer) throw new Error(`Unexpected request for ${init?.method ?? "GET"} ${String(input)}`);
    return answer(init);
  });
}

function held(response: () => Response) {
  let answer = () => {};
  const answered = new Promise<Response>((resolve) => (answer = () => resolve(response())));
  return { answered: () => answered, answer: () => act(async () => answer()) };
}

function showEmailStep({ last = false, host }: { last?: boolean; host?: HostInfo } = {}) {
  const onSaved = vi.fn();
  const onContinue = vi.fn();
  const onSignedOut = vi.fn();
  const element = <SetupEmail last={last} onSaved={onSaved} onContinue={onContinue} onSignedOut={onSignedOut} />;
  render(host ? <HostContext value={host}>{element}</HostContext> : element);
  return { onSaved, onContinue, onSignedOut, user: userEvent.setup() };
}

const title = (name: string) => screen.getByRole("heading", { level: 1, name });
const button = (name: string) => screen.getByRole("button", { name });

afterEach(() => vi.restoreAllMocks());

describe("First run's question about email", () => {
  it("asks whether to set up email, starting at the question, explaining password reset codes, needs, and costs", () => {
    serve();
    showEmailStep();
    expect(EMAIL_QUESTION).toBe("Would you like to set up email?");
    expect(title(EMAIL_QUESTION)).toHaveFocus();
    const card = screen.getByRole("region", { name: EMAIL_QUESTION });
    expect(card).toHaveTextContent("Password reset codes, invitations, and email-domain links need email.");
    const facts = within(card)
      .getAllByRole("term")
      .map((term) => [term.textContent, term.nextElementSibling?.textContent]);
    expect(facts).toEqual([
      ["What it does", "Emails password reset codes, workspace invitations, and links for people at your email domains to join."],
      ["What it needs", "Resend (with an API key) or Cloudflare Email Service, plus a domain to send from."],
      ["What it costs", "Resend is free for up to 100 emails a day (3,000 a month). Cloudflare Email Service needs Workers Paid ($5 a month)."],
    ]);
    expect(card).toHaveTextContent("You can also set it up later, in Admin under Email.");
    expect(within(card).getAllByRole("button").map((answer) => answer.textContent?.trim())).toEqual(["Not now", "Set up email"]);
    expect(screen.getByRole("link", { name: "Skip to main content" })).toBeInTheDocument();
  });

  it("omits Cloudflare Email Service copy when the host has nativeEmail set to false", async () => {
    serve({ provider: null, resendKey: null, cloudflare: false, from: null });
    const { user } = showEmailStep({ host: { name: "Example Cloud", nativeEmail: false } });
    const card = screen.getByRole("region", { name: EMAIL_QUESTION });
    expect(card).not.toHaveTextContent(/Cloudflare/i);
    await user.click(button("Set up email"));
    expect(await screen.findByLabelText("API key")).toBeInTheDocument();
    expect(screen.queryByText(/Cloudflare/i)).not.toBeInTheDocument();
  });

  it("advances from Not now without changing email settings", async () => {
    const fetch = serve();
    const { user, onContinue, onSaved } = showEmailStep();
    await user.click(button("Not now"));
    expect(onContinue).toHaveBeenCalledOnce();
    expect(onSaved).not.toHaveBeenCalled();
    expect(fetch.mock.calls.filter(([, init]) => init?.method && init.method !== "GET")).toEqual([]);
  });

  it("configures Resend with an API key and From address, offers a test email, and continues", async () => {
    const saveKey = held(() => Response.json({ ...NEW_EMAIL, provider: "resend", resendKey: "saved" }));
    const fetch = serve(NEW_EMAIL, { "PUT /api/account/resend_api_key": saveKey.answered });
    const { user, onSaved, onContinue } = showEmailStep();
    await user.click(button("Set up email"));

    expect(title("Set up email")).toHaveFocus();
    expect(button("Save and continue")).toBeDisabled();

    await user.click(screen.getByRole("radio", { name: "Resend" }));
    const keyField = screen.getByLabelText("API key");
    const fromField = screen.getByLabelText("From");
    await user.type(keyField, RESEND_KEY);
    // API key stays uncontrolled so custom CSS cannot read it via [value].
    expect(keyField).not.toHaveAttribute("value");
    expect(button("Save and continue")).toBeDisabled();

    await user.type(fromField, "Ember <chat@acme.example>");
    expect(button("Save and continue")).toBeEnabled();
    await user.click(button("Save and continue"));

    expect(button("Checking…")).toBeDisabled();
    expect(button("Back")).toBeDisabled();
    await saveKey.answer();

    await waitFor(() => expect(title("Email is on")).toHaveFocus());
    expect(onSaved).toHaveBeenCalledOnce();
    expect(onContinue).not.toHaveBeenCalled();
    const card = screen.getByRole("region", { name: "Email is on" });
    expect(card).toHaveTextContent("Ember sends email from Ember <chat@acme.example> with Resend.");
    expect(card.querySelector("svg.iconoir-mail")).toBeInTheDocument();

    // Test email works right from the confirmation screen.
    await user.click(button("Send me a test email"));
    expect(await screen.findByRole("status")).toHaveTextContent("Sent to ada@example.com. If it isn't in your inbox, look in spam.");
    expect(fetch.mock.calls.some(([path, init]) => path === "/api/account/test_email" && init?.method === "POST")).toBe(true);

    await user.click(button("Continue"));
    expect(onContinue).toHaveBeenCalledOnce();
  });

  it("names the confirmation button Open Ember when this is the last setup step", async () => {
    serve();
    const { user, onContinue } = showEmailStep({ last: true });
    await user.click(button("Set up email"));
    await user.click(screen.getByRole("radio", { name: "Cloudflare Email Service" }));
    await user.type(screen.getByLabelText("From"), "chat@acme.example");
    await user.click(button("Save and continue"));

    await waitFor(() => expect(title("Email is on")).toHaveFocus());
    expect(screen.getByRole("region", { name: "Email is on" })).toHaveTextContent("Ember sends email from chat@acme.example with Cloudflare Email Service.");
    await user.click(button("Open Ember"));
    expect(onContinue).toHaveBeenCalledOnce();
  });

  it("shows format and provider refusals inline on their fields", async () => {
    let attempts = 0;
    serve(NEW_EMAIL, {
      "PUT /api/account/resend_api_key": () => {
        attempts++;
        if (attempts === 1) return Response.json({ error: "Resend doesn't take this API key." }, { status: 422 });
        return Response.json({ ...NEW_EMAIL, provider: "resend", resendKey: "saved" });
      },
    });
    const { user } = showEmailStep();
    await user.click(button("Set up email"));
    await user.click(screen.getByRole("radio", { name: "Resend" }));

    await user.type(screen.getByLabelText("API key"), "not-a-key");
    await user.type(screen.getByLabelText("From"), "Acme");
    await user.click(button("Save and continue"));
    expect(screen.getByLabelText("API key")).toHaveAccessibleDescription(RESEND_API_KEY_REFUSED);
    expect(screen.getByLabelText("From")).toHaveAccessibleDescription(EMAIL_FROM_REFUSED);

    await user.clear(screen.getByLabelText("API key"));
    await user.type(screen.getByLabelText("API key"), RESEND_KEY);
    await user.clear(screen.getByLabelText("From"));
    await user.type(screen.getByLabelText("From"), "chat@acme.example");
    await user.click(button("Save and continue"));
    expect(await screen.findByText("Resend doesn't take this API key.")).toBeInTheDocument();
    expect(screen.getByLabelText("API key")).toHaveAttribute("aria-invalid", "true");

    await user.click(button("Save and continue"));
    await waitFor(() => expect(title("Email is on")).toBeInTheDocument());
  });

  it("asks only for From when RESEND_API_KEY is already set as a deployment secret", async () => {
    const fetch = serve({ provider: "resend", resendKey: "secret", cloudflare: true, from: null });
    const { user, onSaved } = showEmailStep();
    await user.click(button("Set up email"));

    expect(screen.queryByLabelText("API key")).not.toBeInTheDocument();
    expect(screen.getByText("RESEND_API_KEY")).toBeInTheDocument();
    await user.type(screen.getByLabelText("From"), "chat@acme.example");
    await user.click(button("Save and continue"));

    await waitFor(() => expect(title("Email is on")).toHaveFocus());
    expect(onSaved).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.some(([path]) => path === "/api/account/resend_api_key")).toBe(false);
  });

  it("retries loading settings when GET /api/account fails transiently", async () => {
    let calls = 0;
    serve(NEW_EMAIL, {
      "GET /api/account": () => {
        calls++;
        if (calls === 1) return Promise.reject(new TypeError("Failed to fetch"));
        return Response.json({ email: NEW_EMAIL });
      },
    });
    const { user } = showEmailStep();
    await user.click(button("Set up email"));

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't reach Ember. Check your connection and try again.");
    await user.click(button("Try again"));
    expect(await screen.findByRole("radio", { name: "Resend" })).toBeInTheDocument();
  });

  it("opens Ember to sign in when the session expires during loading or saving", async () => {
    serve(NEW_EMAIL, {
      "PATCH /api/account": () => Response.json({ error: "Not signed in" }, { status: 401 }),
    });
    const { user, onSignedOut, onContinue } = showEmailStep();
    await user.click(button("Set up email"));
    await user.click(screen.getByRole("radio", { name: "Cloudflare Email Service" }));
    await user.type(screen.getByLabelText("From"), "chat@acme.example");
    await user.click(button("Save and continue"));

    await waitFor(() => expect(onSignedOut).toHaveBeenCalledOnce());
    expect(onContinue).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
