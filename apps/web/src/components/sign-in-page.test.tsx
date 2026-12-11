import {
  CANT_EMAIL_CODES,
  JOINING_PROBLEMS,
  MAX_PASSWORD_LENGTH,
  MEMBERFUL_CODE_NO_MEMBER,
  MEMBERFUL_CODE_UNCHECKED,
  MEMBERFUL_SIGN_IN_NEEDED,
  MEMBERFUL_SIGN_IN_PROBLEMS,
  PASSWORD_RESET_CODE_WRONG,
  SIGN_IN_LIMITED,
  SIGN_IN_REJECTED,
  signInSaying,
  TURNSTILE_CHECK_PATH,
  TURNSTILE_FAILED,
  type Bootstrap,
} from "@ember/protocol";
import { SSO_SIGN_IN_NEEDED, SSO_SIGN_IN_PROBLEMS } from "@ember/protocol/sso";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPage } from "@/lib/page";
import { returnPath } from "@/lib/return-path";
import { CHROME_MAC } from "@/test-platforms";
import { FlashProvider } from "./flash";
import { TURNSTILE_UNAVAILABLE } from "./join-page";
import { SignInPage } from "./sign-in-page";

vi.mock("@/lib/page", async (original) => ({ ...(await original<typeof import("@/lib/page")>()), loadPage: vi.fn() }));

const ada = { id: "u1", name: "Ada" };
const workspace: Omit<Bootstrap, "user"> = {
  setup: "complete",
  setupAccess: "link",
  setupPlaceholders: { name: "Kevin Rose", emailAddress: "kevin@kevinrose.com" },
  guestSignIn: false,
  signInWithMemberful: false,
  memberfulCodes: false,
  signInWithSso: null,
  turnstileSiteKey: null,
  passwordResetCodes: false,
  account: { name: "Ember", tagline: "", hideTranslationButtons: true, customStyles: "", restrictRoomCreation: false, restrictChannelMentions: false, restrictEveryoneMention: false, warnBeforeNotifying: true, joinMessages: true, logo: null, customDomain: null, joinLink: true, openSignUp: false, memberfulJoin: false, memberfulSignIn: false, ssoJoin: false, ssoSignIn: false, emailDomainSignUp: false, emailDomains: [], navigationIcons: {}, huddles: false, huddleCameras: true, huddleScreens: true, huddleVideo: "hd", theme: "ember" },
  version: "0.1",
  vapidPublicKey: null,
  apnsPush: false,
  nativeSignIn: true,
  platform: CHROME_MAC,
};

const respond = (status: number, body: unknown) => vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(body, { status }));

/** Types an email address and password and submits them. */
async function signIn(password: string) {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Email address"), "ada@example.com");
  await user.type(screen.getByLabelText("Password"), `${password}{Enter}`);
}

const card = () => screen.getByRole("heading", { name: "Sign in to Ember" }).closest("section")!;

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(loadPage).mockClear();
  history.replaceState(null, "", "/");
  sessionStorage.clear();
});

describe("Sign in with email and password", () => {
  it("asks for an email address and password", () => {
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(document.title).toBe("Sign in");
    expect(screen.getByRole("img", { name: "Ember" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Sign in to Ember" })).toBeInTheDocument();
    expect(screen.getByText("Welcome back. Pick up the conversation.")).toBeInTheDocument();

    const emailAddress = screen.getByLabelText("Email address");
    expect(emailAddress).toHaveFocus();
    expect(emailAddress).toHaveAttribute("type", "email");
    expect(emailAddress).toHaveAttribute("autocomplete", "username");
    expect(emailAddress).toHaveAttribute("placeholder", "Enter your email address");
    const password = screen.getByLabelText("Password");
    expect(password).toHaveAttribute("type", "password");
    expect(password).toHaveAttribute("autocomplete", "current-password");
    expect(password).toHaveAttribute("placeholder", "Enter your password");
    expect(password).toHaveAttribute("maxlength", String(MAX_PASSWORD_LENGTH));
    expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
  });

  it("names the workspace", () => {
    render(<SignInPage workspace={{ ...workspace, account: { ...workspace.account, name: "Analytical Engines" } }} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("heading", { name: "Sign in to Analytical Engines" })).toBeInTheDocument();
  });

  it("fills in the email address its link gives", () => {
    history.replaceState(null, "", "/session/new?email_address=ada%40example.com");
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByLabelText("Email address")).toHaveValue("ada@example.com");
  });

  it("signs in with them", async () => {
    const fetch = respond(201, { user: ada });
    const onSignedIn = vi.fn();
    render(<SignInPage workspace={workspace} onSignedIn={onSignedIn} />, { wrapper: FlashProvider });
    await signIn("correct horse");

    const credentials = { emailAddress: "ada@example.com", password: "correct horse" };
    expect(fetch).toHaveBeenCalledWith("/api/session", expect.objectContaining({ method: "POST", body: JSON.stringify(credentials) }));
    expect(onSignedIn).toHaveBeenCalledWith(ada);
  });

  it("shakes, says at the top of the form that the email or password is wrong, and empties the password when it's refused", async () => {
    respond(401, { error: SIGN_IN_REJECTED });
    const onSignedIn = vi.fn();
    render(<SignInPage workspace={workspace} onSignedIn={onSignedIn} />, { wrapper: FlashProvider });
    await signIn("wrong horse");

    // At the top of the form, in place of a flash.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Incorrect email or password. Please try again.");
    expect(alert).toHaveAttribute("id", "sign-in-error");
    expect(alert.closest("form")!.firstElementChild).toBe(alert);
    expect(alert).toHaveClass("border-auth-error-border", "bg-auth-error-background", "text-auth-error", "text-[14px]");
    expect(card()).toHaveClass("motion-safe:animate-shake");
    expect(screen.getByLabelText("Email address")).toHaveValue("ada@example.com");
    expect(screen.getByLabelText("Password")).toHaveValue("");
    expect(screen.getByLabelText("Password")).toHaveFocus();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
    expect(onSignedIn).not.toHaveBeenCalled();

    // The card shakes once, and what went wrong stays said until the next try.
    fireEvent.animationEnd(card());
    expect(card()).not.toHaveClass("motion-safe:animate-shake");
    fireEvent.animationEnd(alert);
    expect(screen.getByRole("alert")).toBe(alert);
  });

  it("says it afresh for each refusal, for screen readers to hear again", async () => {
    respond(401, { error: SIGN_IN_REJECTED });
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await signIn("wrong horse");
    const first = await screen.findByRole("alert");

    await userEvent.type(screen.getByLabelText("Password"), "still wrong{Enter}");
    await waitFor(() => expect(screen.getByRole("alert")).not.toBe(first));
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("says when Ember can't be reached, keeping what was typed", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await signIn("correct horse");

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't reach Ember. Check your connection and try again.");
    expect(screen.getByLabelText("Password")).toHaveValue("correct horse");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
    expect(card()).not.toHaveClass("motion-safe:animate-shake");
  });

  it.each([
    ["the Worker's own failure", () => respond(500, { error: "Something went wrong" })],
    ["an answer from in front of it with nothing in it", () => vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 502 }))],
  ])("says Ember couldn't sign them in, rather than that the password is wrong, keeping what was typed, at %s", async (_, answer) => {
    answer();
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await signIn("correct horse");

    expect(await screen.findByRole("alert")).toHaveTextContent("Ember couldn't sign you in just now. Please try again.");
    expect(card()).not.toContainElement(screen.getByRole("alert"));
    expect(screen.getByLabelText("Password")).toHaveValue("correct horse");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
    expect(card()).not.toHaveClass("motion-safe:animate-shake");
  });
});

describe("Landmarks and names", () => {
  it("starts with Skip to main content, which focuses the main content", async () => {
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    const skip = screen.getByRole("link", { name: "Skip to main content" });
    expect(document.body.querySelector("a[href], button, input")).toBe(skip);
    await userEvent.click(skip);
    expect(screen.getByRole("main")).toHaveFocus();
  });
});

describe("Sign-in attempt limit", () => {
  it("says to wait after too many attempts, shaking the card as for a wrong password", async () => {
    respond(429, { error: SIGN_IN_LIMITED });
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await signIn("correct horse");
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many sign-in attempts. Please wait a few minutes and try again.");
    expect(card()).toHaveClass("motion-safe:animate-shake");
  });
});

describe("Version", () => {
  it("shows Ember's version under the card", () => {
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(card().nextElementSibling).toHaveTextContent(/^Ember version 0\.1$/);
    expect(screen.queryByRole("link", { name: /@/ })).not.toBeInTheDocument();
  });
});

describe("Sign in with a display name", () => {
  it("offers joining with just a name when the workspace allows it, and back", async () => {
    const user = userEvent.setup();
    render(<SignInPage workspace={{ ...workspace, guestSignIn: true }} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await user.click(screen.getByRole("button", { name: "Join with just a name" }));
    expect(screen.getByRole("heading", { name: "Welcome to Ember" })).toBeInTheDocument();
    expect(screen.getByLabelText("Your name")).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByRole("heading", { name: "Sign in to Ember" })).toBeInTheDocument();
  });

  it("only asks for a password when it doesn't", () => {
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.queryByRole("button", { name: "Join with just a name" })).not.toBeInTheDocument();
  });

  it("keeps either card from switching while it's signing in, so only one sign-in is on its way", async () => {
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => {}));
    const user = userEvent.setup();
    render(<SignInPage workspace={{ ...workspace, guestSignIn: true }} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await signIn("correct horse");
    expect(screen.getByRole("button", { name: "Join with just a name" })).toBeDisabled();

    cleanup();
    render(<SignInPage workspace={{ ...workspace, guestSignIn: true }} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await user.click(screen.getByRole("button", { name: "Join with just a name" }));
    await user.type(screen.getByLabelText("Your name"), "Ada{Enter}");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
  });
});

describe("Workspace logo", () => {
  const logo = "/account/logo?v=20261017120000";
  const withLogo = { ...workspace, account: { ...workspace.account, logo }, guestSignIn: true };

  it("shows the workspace's logo in place of Ember's flame", () => {
    render(<SignInPage workspace={withLogo} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("img", { name: "Account logo" })).toHaveAttribute("src", logo);
    expect(screen.queryByRole("img", { name: "Ember" })).toBeNull();
  });

  it("shows it over joining with just a name too", async () => {
    render(<SignInPage workspace={withLogo} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await userEvent.click(screen.getByRole("button", { name: "Join with just a name" }));
    expect(screen.getByRole("heading", { name: "Welcome to Ember" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Account logo" })).toHaveAttribute("src", logo);
  });
});

describe("Custom CSS", () => {
  it("keeps the password typed out of its field's value attribute, where custom CSS could read it", async () => {
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    const password = screen.getByLabelText("Password");
    await userEvent.type(password, "correct horse");
    expect(password).toHaveValue("correct horse");
    expect(password).not.toHaveAttribute("value");
  });
});

describe("Sign in with Memberful", () => {
  const withMemberful = { ...workspace, signInWithMemberful: true, account: { ...workspace.account, memberfulJoin: true, memberfulSignIn: true } };

  it("offers Sign in with Memberful in place of the password form while Memberful is members only, coming back to the page this tab was sent from", async () => {
    // As the app remembers the page it was on before it sends a tab to sign in.
    sessionStorage.setItem("ember:return-to", "/rooms/abc?tab=pins");
    history.replaceState(null, "", "/session/new");
    render(<SignInPage workspace={withMemberful} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    const memberful = screen.getByRole("link", { name: "Sign in with Memberful" });
    expect(memberful).toHaveAttribute("href", "/auth/memberful?return_to=%2Frooms%2Fabc%3Ftab%3Dpins");
    expect(screen.queryByLabelText("Email address")).not.toBeInTheDocument();
    expect(screen.getByText("Have a password?")).toBeInTheDocument();

    // The Worker opens that page once it's signed in, and this tab keeps it, for another try if Memberful
    // sends it back here, or an administrator's password. jsdom can't follow the link.
    document.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await userEvent.click(memberful);
    expect(returnPath()).toBe("/rooms/abc?tab=pins");
  });

  it("goes home once signed in when this tab came to sign in itself", () => {
    render(<SignInPage workspace={withMemberful} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("link", { name: "Sign in with Memberful" })).toHaveAttribute("href", "/auth/memberful");
  });

  it("lets someone sign in with a password instead, and back", async () => {
    const user = userEvent.setup();
    render(<SignInPage workspace={withMemberful} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await user.click(screen.getByRole("button", { name: "Sign in with a password" }));
    expect(screen.getByLabelText("Email address")).toHaveFocus();
    expect(screen.queryByRole("link", { name: "Sign in with Memberful" })).not.toBeInTheDocument();
    expect(screen.getByText("Member?")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Sign in with Memberful" }));
    expect(screen.getByRole("link", { name: "Sign in with Memberful" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  });

  it("says what the server says when a member signs in with a password", async () => {
    respond(403, { error: MEMBERFUL_SIGN_IN_NEEDED });
    render(<SignInPage workspace={withMemberful} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await userEvent.click(screen.getByRole("button", { name: "Sign in with a password" }));
    await signIn("compiler");
    expect(await screen.findByRole("alert")).toHaveTextContent(MEMBERFUL_SIGN_IN_NEEDED);
    expect(card()).toHaveClass("motion-safe:animate-shake");
  });

  it("says why signing in with Memberful didn't work, once, taking it out of the address", () => {
    history.replaceState(null, "", "/session/new?memberful=membership&email_address=ada%40example.com#top");
    render(<SignInPage workspace={withMemberful} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("alert")).toHaveTextContent("Your Memberful account has no active membership.");
    expect(`${location.pathname}${location.search}${location.hash}`).toBe("/session/new?email_address=ada%40example.com#top");

    cleanup();
    render(<SignInPage workspace={withMemberful} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says nothing of a problem it doesn't know", () => {
    history.replaceState(null, "", "/session/new?memberful=toString");
    render(<SignInPage workspace={withMemberful} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(location.search).toBe("");
  });

  it("offers it under the password form while Memberful lets its members in beside everyone else, coming back to the page this tab was sent from", () => {
    sessionStorage.setItem("ember:return-to", "/rooms/abc?tab=pins");
    const alongside = { ...workspace, signInWithMemberful: true, account: { ...workspace.account, memberfulJoin: true } };
    render(<SignInPage workspace={alongside} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByLabelText("Email address")).toBeInTheDocument();
    expect(screen.getByText("Member?")).toBeInTheDocument();
    const memberful = screen.getByRole("link", { name: "Sign in with Memberful" });
    expect(memberful).toHaveAttribute("href", "/auth/memberful?return_to=%2Frooms%2Fabc%3Ftab%3Dpins");
    expect(screen.getByRole("button", { name: "Sign in" }).compareDocumentPosition(memberful)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.queryByRole("button", { name: "Sign in with a password" })).not.toBeInTheDocument();
  });

  it("offers it while anyone here signs in with Memberful, as those who joined with it do once it's off", () => {
    render(<SignInPage workspace={{ ...workspace, signInWithMemberful: true }} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByLabelText("Email address")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sign in with Memberful" })).toHaveAttribute("href", "/auth/memberful");
  });

  it("asks only for a password while nobody here signs in with Memberful", () => {
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.queryByRole("link", { name: "Sign in with Memberful" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in with Memberful" })).not.toBeInTheDocument();
    expect(screen.queryByText("Member?")).not.toBeInTheDocument();
    expect(screen.queryByText("Have a password?")).not.toBeInTheDocument();
  });
});

describe("Sign up without a link", () => {
  const open = { ...workspace, account: { ...workspace.account, openSignUp: true }, guestSignIn: true };

  it("offers Create an account while anyone may sign up, before joining with just a name", () => {
    render(<SignInPage workspace={open} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByText("New here?")).toBeInTheDocument();
    const create = screen.getByRole("link", { name: "Create an account" });
    expect(create).toHaveAttribute("href", "/join");
    expect(create.compareDocumentPosition(screen.getByRole("button", { name: "Join with just a name" }))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("doesn't while it's off, or Memberful is members only", () => {
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.queryByRole("link", { name: "Create an account" })).not.toBeInTheDocument();
    cleanup();
    render(<SignInPage workspace={{ ...open, account: { ...open.account, memberfulJoin: true, memberfulSignIn: true } }} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.queryByRole("link", { name: "Create an account" })).not.toBeInTheDocument();
  });
});

describe("Join with an email domain", () => {
  const atDomains = { ...workspace, account: { ...workspace.account, emailDomainSignUp: true, emailDomains: ["example.org", "example.com"] } };
  const joinWithIt = () => screen.queryByRole("link", { name: "Join with it" });

  it("offers joining with an address at the email domains, naming them, while Email domain lets people in", () => {
    render(<SignInPage workspace={atDomains} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(joinWithIt()).toHaveAttribute("href", "/join/email");
    expect(joinWithIt()!.parentElement).toHaveTextContent("Have an address at example.org or example.com? Join with it");
  });

  it("offers Create an account in its place while Open lets anyone in, and neither while Memberful is members only", () => {
    render(<SignInPage workspace={{ ...atDomains, account: { ...atDomains.account, openSignUp: true } }} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("link", { name: "Create an account" })).toBeInTheDocument();
    expect(joinWithIt()).not.toBeInTheDocument();
    cleanup();
    render(<SignInPage workspace={{ ...atDomains, account: { ...atDomains.account, memberfulJoin: true, memberfulSignIn: true } }} onSignedIn={vi.fn()} />, {
      wrapper: FlashProvider,
    });
    expect(joinWithIt()).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Create an account" })).not.toBeInTheDocument();
  });

  it("doesn't while it's off", () => {
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(joinWithIt()).not.toBeInTheDocument();
  });
});

describe("Ways to join", () => {
  it.each(Object.entries(JOINING_PROBLEMS))("says why a way to join sent the browser here, once, taking it out of the address: %s", (problem, says) => {
    history.replaceState(null, "", `${signInSaying(problem as keyof typeof JOINING_PROBLEMS)}&email_address=ada%40example.com#top`);
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("alert")).toHaveTextContent(says);
    expect(`${location.pathname}${location.search}${location.hash}`).toBe("/session/new?email_address=ada%40example.com#top");

    cleanup();
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says nothing of a problem it doesn't know", () => {
    history.replaceState(null, "", "/session/new?joining=constructor");
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(location.search).toBe("");
  });
});

describe("Connect Memberful", () => {
  const withMemberful = { ...workspace, signInWithMemberful: true, account: { ...workspace.account, memberfulJoin: true, memberfulSignIn: true } };
  /** Where the Memberful site signs someone in to connect their account there. */
  const MEMBERFUL_OAUTH = "https://example.memberful.com/oauth?response_type=code&client_id=ember&state=s7a7e";

  it("asks a member whose password checks out to connect their Memberful account, to come back to the page this tab was sent from", async () => {
    sessionStorage.setItem("ember:return-to", "/rooms/abc?tab=pins");
    const fetch = respond(202, { memberfulConnection: MEMBERFUL_OAUTH });
    const onSignedIn = vi.fn();
    render(<SignInPage workspace={withMemberful} onSignedIn={onSignedIn} />, { wrapper: FlashProvider });
    await userEvent.click(screen.getByRole("button", { name: "Sign in with a password" }));
    await signIn("correct horse");

    const credentials = { emailAddress: "ada@example.com", password: "correct horse", returnTo: "/rooms/abc?tab=pins" };
    expect(fetch).toHaveBeenCalledWith("/api/session", expect.objectContaining({ method: "POST", body: JSON.stringify(credentials) }));
    expect(await screen.findByText("This workspace now uses Memberful. Connect your Memberful account to keep signing in.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Connect Memberful" })).toHaveAttribute("href", MEMBERFUL_OAUTH);
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it.each([
    ["is members only", withMemberful],
    ["lets its members in beside everyone else", { ...withMemberful, account: { ...withMemberful.account, memberfulSignIn: false } }],
  ])("asks for a password at once when someone here has the Memberful email address already, while Memberful %s", (_, workspace) => {
    history.replaceState(null, "", "/session/new?memberful=taken");
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("alert")).toHaveTextContent(MEMBERFUL_SIGN_IN_PROBLEMS.taken);
    expect(screen.getByLabelText("Email address")).toHaveFocus();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
  });

  it("says nothing of a connection, which only a page of the workspace says", () => {
    history.replaceState(null, "", "/session/new?memberful=connected");
    render(<SignInPage workspace={withMemberful} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(location.search).toBe("");
  });
});

describe("Sign in with single sign-on", () => {
  const ssoOnly = { ...workspace, signInWithSso: "Acme", account: { ...workspace.account, ssoJoin: true, ssoSignIn: true } };
  /** Where the provider signs someone in to connect their account there. */
  const SSO_AUTHORIZE = "https://example.zitadel.cloud/oauth/v2/authorize?client_id=ember&state=s7a7e";

  it("offers Sign in with the provider in place of the password form while SSO only is on, coming back to the page this tab was sent from", () => {
    sessionStorage.setItem("ember:return-to", "/rooms/abc?tab=pins");
    render(<SignInPage workspace={ssoOnly} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("link", { name: "Sign in with Acme" })).toHaveAttribute("href", "/auth/sso?return_to=%2Frooms%2Fabc%3Ftab%3Dpins");
    expect(screen.queryByLabelText("Email address")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Sign in with Memberful" })).not.toBeInTheDocument();
    expect(screen.getByText("Have a password?")).toBeInTheDocument();
  });

  it("lets someone sign in with a password instead, and back", async () => {
    const user = userEvent.setup();
    render(<SignInPage workspace={ssoOnly} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await user.click(screen.getByRole("button", { name: "Sign in with a password" }));
    expect(screen.getByLabelText("Email address")).toHaveFocus();
    expect(screen.getByText("Use single sign-on?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Sign in with Acme" }));
    expect(screen.getByRole("link", { name: "Sign in with Acme" })).toHaveAttribute("href", "/auth/sso");
  });

  it("offers it under the password form while it's offered beside the password, and beside Memberful", () => {
    render(<SignInPage workspace={{ ...workspace, signInWithMemberful: true, signInWithSso: "Acme" }} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByLabelText("Email address")).toBeInTheDocument();
    expect(screen.getByText("Use single sign-on?")).toBeInTheDocument();
    const sso = screen.getByRole("link", { name: "Sign in with Acme" });
    expect(sso).toHaveAttribute("href", "/auth/sso");
    expect(screen.getByRole("link", { name: "Sign in with Memberful" }).compareDocumentPosition(sso)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("offers nothing of it while it isn't offered", () => {
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.queryByText("Use single sign-on?")).not.toBeInTheDocument();
  });

  it("says what the server says when a member signs in with a password", async () => {
    respond(403, { error: SSO_SIGN_IN_NEEDED });
    render(<SignInPage workspace={ssoOnly} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await userEvent.click(screen.getByRole("button", { name: "Sign in with a password" }));
    await signIn("compiler");
    expect(await screen.findByRole("alert")).toHaveTextContent(SSO_SIGN_IN_NEEDED);
  });

  it("says why signing in with single sign-on didn't work, once, taking it out of the address", () => {
    history.replaceState(null, "", "/session/new?sso=membership#top");
    render(<SignInPage workspace={ssoOnly} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("alert")).toHaveTextContent(SSO_SIGN_IN_PROBLEMS.membership);
    expect(`${location.pathname}${location.search}${location.hash}`).toBe("/session/new#top");
  });

  it("asks for a password at once when someone here has the provider's email address already", () => {
    history.replaceState(null, "", "/session/new?sso=taken");
    render(<SignInPage workspace={ssoOnly} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("alert")).toHaveTextContent(SSO_SIGN_IN_PROBLEMS.taken);
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
  });

  it("asks a member whose password checks out to connect their account at the provider", async () => {
    respond(202, { ssoConnection: SSO_AUTHORIZE });
    const onSignedIn = vi.fn();
    render(<SignInPage workspace={ssoOnly} onSignedIn={onSignedIn} />, { wrapper: FlashProvider });
    await userEvent.click(screen.getByRole("button", { name: "Sign in with a password" }));
    await signIn("correct horse");
    expect(await screen.findByText("This workspace now uses Acme. Connect your Acme account to keep signing in.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Connect Acme" })).toHaveAttribute("href", SSO_AUTHORIZE);
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  describe("while Members only is on too", () => {
    const eitherOnly = { ...ssoOnly, signInWithMemberful: true, account: { ...ssoOnly.account, memberfulJoin: true, memberfulSignIn: true } };
    const MEMBERFUL_AUTHORIZE = "https://example.memberful.com/oauth?client_id=ember&state=m3m";

    it("offers Sign in with the provider in place of the password form, and Sign in with Memberful under it", () => {
      render(<SignInPage workspace={eitherOnly} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
      const sso = screen.getByRole("link", { name: "Sign in with Acme" });
      expect(sso).toHaveAttribute("href", "/auth/sso");
      expect(sso.compareDocumentPosition(screen.getByRole("link", { name: "Sign in with Memberful" }))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(screen.queryByLabelText("Email address")).not.toBeInTheDocument();
      expect(screen.getByText("Have a password?")).toBeInTheDocument();
    });

    it("goes back to both from the password form", async () => {
      const user = userEvent.setup();
      render(<SignInPage workspace={eitherOnly} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
      await user.click(screen.getByRole("button", { name: "Sign in with a password" }));
      await user.click(screen.getByRole("button", { name: "Sign in with Acme or Memberful" }));
      expect(screen.getByRole("link", { name: "Sign in with Acme" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Sign in with Memberful" })).toBeInTheDocument();
    });

    it("offers single sign-on alone while Memberful signs nobody in, as without its site's keys", async () => {
      const user = userEvent.setup();
      render(<SignInPage workspace={{ ...eitherOnly, signInWithMemberful: false }} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
      expect(screen.getByRole("link", { name: "Sign in with Acme" })).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Sign in with Memberful" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Sign in with a password" }));
      expect(screen.getByRole("button", { name: "Sign in with Acme" })).toBeInTheDocument();
      expect(screen.queryByText(/Memberful/)).not.toBeInTheDocument();
    });

    it("asks a member whose password checks out to connect their account at either", async () => {
      respond(202, { memberfulConnection: MEMBERFUL_AUTHORIZE, ssoConnection: SSO_AUTHORIZE });
      render(<SignInPage workspace={eitherOnly} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
      await userEvent.click(screen.getByRole("button", { name: "Sign in with a password" }));
      await signIn("correct horse");
      expect(await screen.findByText("This workspace now uses Memberful and Acme. Connect your account at either to keep signing in.")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Connect Memberful" })).toHaveAttribute("href", MEMBERFUL_AUTHORIZE);
      expect(screen.getByRole("link", { name: "Connect Acme" })).toHaveAttribute("href", SSO_AUTHORIZE);
    });
  });
});

describe("Sign in with a code Ember emails a Memberful member", () => {
  const codes = { ...workspace, signInWithMemberful: true, memberfulCodes: true, account: { ...workspace.account, memberfulJoin: true, memberfulSignIn: true } };
  const SITE_KEY = "1x00000000000000000000AA";

  /** Answers the card's requests with `answers`, one each, in order. */
  function serve(...answers: Array<() => Response>) {
    const fetch = vi.spyOn(globalThis, "fetch");
    for (const answer of answers) fetch.mockImplementationOnce(async () => answer());
    return fetch;
  }
  const asked = () => Response.json({}, { status: 202 });
  const answered = (body: unknown) => () => Response.json(body, { status: 201 });
  const refused = (error: string, field?: string, status = 422) => () => Response.json({ error, field }, { status });
  /** What the card asked of the server, in order, with what it sent. */
  const sent = (fetch: ReturnType<typeof serve>) => fetch.mock.calls.map(([input, init]) => [`${init?.method} ${String(input)}`, JSON.parse(String(init?.body))]);

  const emailField = () => screen.getByRole("textbox", { name: "Email address" });
  const emailMe = () => screen.getByRole("button", { name: "Email me a code" });
  const codeField = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Code" });
  const codeCard = () => screen.getByRole("heading", { name: "Check your email" }).closest("section")!;
  const frame = () => screen.getByTitle<HTMLIFrameElement>("Turnstile's check");

  /** Has the check page in the frame say `said` of the check, as its script tells the page that framed it. */
  const checkSays = (said: unknown) =>
    act(() => void window.dispatchEvent(new MessageEvent("message", { data: { turnstileCheck: said }, origin: location.origin, source: frame().contentWindow })));

  /** Asks for a code for `emailAddress`, then waits for the step that takes it. */
  async function ask(user: ReturnType<typeof userEvent.setup>, emailAddress = "ada@example.com") {
    await user.type(emailField(), emailAddress);
    await user.click(emailMe());
    await screen.findByRole("heading", { level: 1, name: "Check your email" });
  }

  it("asks for the address a Memberful account has on the card itself while Memberful is members only, linking to Memberful's page under it", () => {
    sessionStorage.setItem("ember:return-to", "/rooms/abc?tab=pins");
    render(<SignInPage workspace={codes} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("heading", { name: "Sign in to Ember" })).toBeInTheDocument();
    expect(emailField()).toHaveFocus();
    expect(emailField()).toHaveAttribute("placeholder", "Enter your Memberful email address");
    expect(emailField()).toHaveAttribute("autocomplete", "username");
    expect(emailMe()).toBeEnabled();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByTitle("Turnstile's check")).not.toBeInTheDocument();

    const memberful = screen.getByRole("link", { name: "Continue with Memberful" });
    expect(memberful).toHaveAttribute("href", "/auth/memberful?return_to=%2Frooms%2Fabc%3Ftab%3Dpins");
    expect(memberful.parentElement).toHaveTextContent("Prefer Memberful's page? Continue with Memberful");
    expect(emailMe().compareDocumentPosition(memberful)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.queryByRole("link", { name: "Sign in with Memberful" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in with a password" })).toBeInTheDocument();
  });

  it("emails a code to the address given, then signs in as its member with the code", async () => {
    const fetch = serve(asked, answered({ user: ada }));
    const onSignedIn = vi.fn();
    const user = userEvent.setup();
    render(<SignInPage workspace={codes} onSignedIn={onSignedIn} />, { wrapper: FlashProvider });
    await ask(user);
    expect(
      screen.getByText("If a Memberful account has ada@example.com, Ember emailed it a code that works for 15 minutes. If it hasn't arrived soon, look in your spam folder."),
    ).toBeInTheDocument();
    expect(codeField()).toHaveFocus();
    expect(codeField()).toHaveAttribute("autocomplete", "one-time-code");
    expect(codeField()).toHaveAttribute("inputmode", "numeric");
    expect(codeField()).toHaveAttribute("placeholder", "8-digit code");
    expect(screen.getByRole("link", { name: "Continue with Memberful" })).toHaveAttribute("href", "/auth/memberful");
    expect(screen.queryByRole("button", { name: "Sign in with a password" })).not.toBeInTheDocument();

    await user.type(codeField(), "1234 5678{Enter}");
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledExactlyOnceWith(ada));
    expect(sent(fetch)).toEqual([
      ["POST /api/memberful_codes", { emailAddress: "ada@example.com" }],
      ["PUT /api/memberful_codes", { emailAddress: "ada@example.com", code: "1234 5678" }],
    ]);
    // Uncontrolled, as the password's field is, so custom CSS can't read it.
    expect(codeField()).not.toHaveAttribute("value");
    expect(loadPage).not.toHaveBeenCalled();
  });

  it("sends someone new on to the welcome page, to come back to the page this tab was sent from", async () => {
    sessionStorage.setItem("ember:return-to", "/rooms/abc?tab=pins");
    serve(asked, answered({ joined: true }));
    const onSignedIn = vi.fn();
    const user = userEvent.setup();
    render(<SignInPage workspace={codes} onSignedIn={onSignedIn} />, { wrapper: FlashProvider });
    await ask(user);
    await user.type(codeField(), "12345678{Enter}");
    await waitFor(() => expect(loadPage).toHaveBeenCalledExactlyOnceWith("/welcome?return_to=%2Frooms%2Fabc%3Ftab%3Dpins"));
    expect(onSignedIn).not.toHaveBeenCalled();
    expect(returnPath()).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
  });

  it("says at the top of the form why a code doesn't work, shaking the card, with the code selected to type again", async () => {
    serve(asked, refused(PASSWORD_RESET_CODE_WRONG, "code"), refused(MEMBERFUL_CODE_NO_MEMBER, "emailAddress"), refused(SIGN_IN_LIMITED, undefined, 429));
    const onSignedIn = vi.fn();
    const user = userEvent.setup();
    render(<SignInPage workspace={codes} onSignedIn={onSignedIn} />, { wrapper: FlashProvider });
    await ask(user);
    await user.type(codeField(), "12345678{Enter}");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(PASSWORD_RESET_CODE_WRONG);
    expect(alert.closest("form")!.firstElementChild).toBe(alert);
    expect(codeCard()).toHaveClass("motion-safe:animate-shake");
    expect(codeField()).toHaveFocus();
    expect(codeField()).toHaveValue("12345678");
    expect([codeField().selectionStart, codeField().selectionEnd]).toEqual([0, 8]);
    expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();

    fireEvent.animationEnd(codeCard());
    await user.type(codeField(), "87654321{Enter}");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(MEMBERFUL_CODE_NO_MEMBER));
    await user.type(codeField(), "87654321{Enter}");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(SIGN_IN_LIMITED));
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it("goes back for another code with the address kept, and asks for the code still when the page loads again", async () => {
    serve(asked);
    const user = userEvent.setup();
    render(<SignInPage workspace={codes} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await ask(user);
    expect(history.state).toMatchObject({ memberfulCodeAsked: "ada@example.com" });

    // As a phone may load it again once someone has been to their email.
    cleanup();
    render(<SignInPage workspace={codes} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("heading", { name: "Check your email" })).toBeInTheDocument();
    expect(screen.getByText(/ada@example\.com/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Send another code" }));
    expect(screen.getByRole("heading", { name: "Sign in to Ember" })).toBeInTheDocument();
    expect(emailField()).toHaveValue("ada@example.com");
    expect(history.state).toMatchObject({ memberfulCodeAsked: null });

    // But not once Ember stops emailing codes.
    cleanup();
    history.replaceState({ ...history.state, memberfulCodeAsked: "ada@example.com" }, "");
    render(<SignInPage workspace={{ ...codes, memberfulCodes: false }} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("link", { name: "Sign in with Memberful" })).toHaveAttribute("href", "/auth/memberful");
  });

  it("asks someone here with the address already for their password, which connects their Memberful account", async () => {
    serve(asked, refused(MEMBERFUL_SIGN_IN_PROBLEMS.taken, "password", 403));
    const user = userEvent.setup();
    render(<SignInPage workspace={codes} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await ask(user);
    await user.type(codeField(), "12345678{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(MEMBERFUL_SIGN_IN_PROBLEMS.taken);
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(emailField()).toHaveValue("ada@example.com");
    expect(history.state).toMatchObject({ memberfulCodeAsked: null });
  });

  it("says over the card when Ember can't email a code or reach Memberful, keeping the form", async () => {
    serve(refused(CANT_EMAIL_CODES, undefined, 503), asked, refused(MEMBERFUL_CODE_UNCHECKED, undefined, 503), () => {
      throw new TypeError("Failed to fetch");
    });
    const user = userEvent.setup();
    render(<SignInPage workspace={codes} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await user.type(emailField(), "ada@example.com");
    await user.click(emailMe());
    expect(await screen.findByRole("alert")).toHaveTextContent(CANT_EMAIL_CODES);
    expect(card()).not.toContainElement(screen.getByRole("alert"));
    expect(card()).not.toHaveClass("motion-safe:animate-shake");

    await user.click(emailMe());
    await screen.findByRole("heading", { level: 1, name: "Check your email" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.type(codeField(), "12345678{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(MEMBERFUL_CODE_UNCHECKED);
    expect(codeCard()).not.toContainElement(screen.getByRole("alert"));
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn't reach Ember. Check your connection and try again."));
    expect(codeField()).toHaveValue("12345678");
  });

  it("waits for Turnstile's check, drawn in a frame, while Ember has a widget's keys, drawing it afresh for each ask", async () => {
    const fetch = serve(refused(TURNSTILE_FAILED, "turnstile"), asked);
    const user = userEvent.setup();
    render(<SignInPage workspace={{ ...codes, turnstileSiteKey: SITE_KEY }} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    // jsdom lays nothing out, so the form is narrower than the check draws at its flexible size.
    expect(frame()).toHaveAttribute("src", `${TURNSTILE_CHECK_PATH}#site_key=${SITE_KEY}&theme=light&size=compact`);
    await user.type(emailField(), "ada@example.com");
    expect(emailMe()).toBeDisabled();
    checkSays({ token: "passed-token" });
    expect(emailMe()).toBeEnabled();
    // A token that expires is no longer good, until Turnstile checks again by itself.
    checkSays({ expired: true });
    expect(emailMe()).toBeDisabled();
    checkSays({ token: "passed-token" });

    await user.click(emailMe());
    expect(await screen.findByRole("alert")).toHaveTextContent(TURNSTILE_FAILED);
    expect(emailMe()).toBeDisabled();
    checkSays({ token: "another-token" });
    await user.click(emailMe());
    await screen.findByRole("heading", { level: 1, name: "Check your email" });
    expect(sent(fetch)).toEqual([
      ["POST /api/memberful_codes", { emailAddress: "ada@example.com", turnstileToken: "passed-token" }],
      ["POST /api/memberful_codes", { emailAddress: "ada@example.com", turnstileToken: "another-token" }],
    ]);
  });

  it("hears nothing from frames but its check's, and says when Turnstile's script doesn't load", async () => {
    render(<SignInPage workspace={{ ...codes, turnstileSiteKey: SITE_KEY }} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await userEvent.type(emailField(), "ada@example.com");
    act(() => void window.dispatchEvent(new MessageEvent("message", { data: { turnstileCheck: { token: "forged" } }, origin: location.origin, source: window })));
    act(() => void window.dispatchEvent(new MessageEvent("message", { data: { turnstileCheck: { token: "forged" } }, origin: "https://elsewhere.example", source: frame().contentWindow })));
    expect(emailMe()).toBeDisabled();
    checkSays({ unavailable: true });
    expect(screen.getByRole("alert")).toHaveTextContent(TURNSTILE_UNAVAILABLE);
  });

  it("offers it under the password form while Memberful lets its members in beside everyone else, and back", async () => {
    const alongside = { ...codes, passwordResetCodes: true, account: { ...codes.account, memberfulSignIn: false } };
    const user = userEvent.setup();
    render(<SignInPage workspace={alongside} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Reset it" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Sign in with Memberful" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Sign in with Memberful" }));
    expect(emailField()).toHaveFocus();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Reset it" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Continue with Memberful" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Sign in with a password" }));
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in with Memberful" })).toBeInTheDocument();
  });

  it("goes from the password form back to it while Memberful is members only, forgetting why the password was refused", async () => {
    respond(401, { error: SIGN_IN_REJECTED });
    const user = userEvent.setup();
    render(<SignInPage workspace={codes} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await user.click(screen.getByRole("button", { name: "Sign in with a password" }));
    await signIn("wrong horse");
    expect(await screen.findByRole("alert")).toHaveTextContent(SIGN_IN_REJECTED);

    await user.click(screen.getByRole("button", { name: "Sign in with Memberful" }));
    expect(emailMe()).toBeInTheDocument();
    expect(emailField()).toHaveValue("ada@example.com");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("offers it under single sign-on's button while both are the only ways in, with single sign-on's link under its form", async () => {
    const eitherOnly = { ...codes, signInWithSso: "Acme", account: { ...codes.account, ssoJoin: true, ssoSignIn: true } };
    const user = userEvent.setup();
    render(<SignInPage workspace={eitherOnly} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(screen.getByRole("link", { name: "Sign in with Acme" })).toHaveAttribute("href", "/auth/sso");
    expect(screen.queryByLabelText("Email address")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Sign in with Memberful" }));
    expect(emailField()).toHaveFocus();
    const sso = screen.getByRole("link", { name: "Sign in with Acme" });
    expect(sso.parentElement).toHaveTextContent("Use single sign-on? Sign in with Acme");
    expect(screen.getByRole("link", { name: "Continue with Memberful" }).compareDocumentPosition(sso)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByRole("button", { name: "Sign in with a password" })).toBeInTheDocument();
  });

  it("keeps the card from switching while a code is on its way, so only one sign-in is, then keeps to the address it asked for", async () => {
    let answer = (_: Response) => {};
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
    const user = userEvent.setup();
    render(<SignInPage workspace={codes} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await user.type(emailField(), "ada@example.com");
    await user.click(emailMe());
    expect(emailMe()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Sign in with a password" })).toBeDisabled();
    await user.type(emailField(), ".uk");
    await act(async () => answer(asked()));
    await screen.findByRole("heading", { level: 1, name: "Check your email" });
    expect(screen.getByText(/If a Memberful account has ada@example\.com,/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Send another code" }));
    expect(emailField()).toHaveValue("ada@example.com");
  });

  it("asks for the password of the address it asked for a code for, whatever the field said meanwhile", async () => {
    let answer = (_: Response) => {};
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)))
      .mockImplementationOnce(async () => refused(MEMBERFUL_SIGN_IN_PROBLEMS.taken, "password", 403)());
    const user = userEvent.setup();
    render(<SignInPage workspace={codes} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    await user.type(emailField(), "ada@example.com");
    await user.click(emailMe());
    await user.type(emailField(), ".uk");
    await act(async () => answer(asked()));
    await user.type(await screen.findByRole("textbox", { name: "Code" }), "12345678{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(MEMBERFUL_SIGN_IN_PROBLEMS.taken);
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(emailField()).toHaveValue("ada@example.com");
  });
});

describe("Reset a forgotten password with an emailed code", () => {
  const sendsEmail = { ...workspace, passwordResetCodes: true };
  const resetIt = () => screen.queryByRole("link", { name: "Reset it" });

  it("offers to reset a forgotten password under the form while Ember can send email, with the address typed", async () => {
    render(<SignInPage workspace={sendsEmail} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(resetIt()).toHaveAttribute("href", "/passwords/new");
    expect(resetIt()!.parentElement).toHaveTextContent("Forgot your password? Reset it");
    expect(screen.getByRole("button", { name: "Sign in" }).compareDocumentPosition(resetIt()!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    await userEvent.type(screen.getByLabelText("Email address"), "ada@example.com");
    expect(resetIt()).toHaveAttribute("href", "/passwords/new?email_address=ada%40example.com");
  });

  it("doesn't while Ember can't send email, or while the card offers Memberful in place of the password form", async () => {
    render(<SignInPage workspace={workspace} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(resetIt()).not.toBeInTheDocument();
    cleanup();
    const membersOnly = { ...sendsEmail, signInWithMemberful: true, account: { ...workspace.account, memberfulJoin: true, memberfulSignIn: true } };
    render(<SignInPage workspace={membersOnly} onSignedIn={vi.fn()} />, { wrapper: FlashProvider });
    expect(resetIt()).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Sign in with a password" }));
    expect(resetIt()).toBeInTheDocument();
  });
});
