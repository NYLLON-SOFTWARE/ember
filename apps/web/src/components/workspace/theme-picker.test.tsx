import { THEME_NAMES, type Account, type Me, type ThemeName, type UserId } from "@ember/protocol";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountContext } from "@/hooks/use-account";
import { THEME_LABELS } from "@/lib/theme";
import { YourTheme, WorkspaceTheme } from "./theme-picker";

const ada: Me = { id: "u1" as UserId, name: "Ada Lovelace", administrator: true };
const lagoon: Account = { name: "Analytical Engines", tagline: "", hideTranslationButtons: true, customStyles: "", restrictRoomCreation: false, restrictChannelMentions: false, restrictEveryoneMention: false, warnBeforeNotifying: true, joinMessages: true, logo: null, customDomain: null, joinLink: true, openSignUp: false, memberfulJoin: false, memberfulSignIn: false, ssoJoin: false, ssoSignIn: false, emailDomainSignUp: false, emailDomains: [], navigationIcons: {}, huddles: false, huddleCameras: true, huddleScreens: true, huddleVideo: "hd", theme: "lagoon" };

/** Each request made, as method, path and the body sent. */
const requests = () => vi.mocked(fetch).mock.calls.map(([path, init]) => [init?.method, String(path), JSON.parse(String(init?.body))]);

/** Answers each choice with the theme chosen, and each change to the workspace with the workspace changed, once `held` is let go. */
let held: Promise<void> | null;
function answer(path: RequestInfo | URL, init?: RequestInit) {
  const body = JSON.parse(String(init?.body)) as { theme: ThemeName | null };
  const answered = () => (String(path) === "/api/account" ? Response.json({ account: { ...lagoon, theme: body.theme } }) : Response.json({ theme: body.theme }));
  return held ? held.then(answered) : Promise.resolve(answered());
}

/** Holds the answers until the function it returns is called. */
function holdAnswers() {
  let release!: () => void;
  held = new Promise((resolve) => (release = resolve));
  return release;
}

const themes = () => screen.getAllByRole("radio");
const checked = () => themes().find((radio) => (radio as HTMLInputElement).checked);

beforeEach(() => {
  held = null;
  vi.stubGlobal("fetch", vi.fn(answer));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Theme on your profile", () => {
  /** Ada's profile in the workspace, and what has an administrator change its theme. */
  function showYourTheme(me: Me = ada) {
    const [answered, onFailed] = [vi.fn(), vi.fn()];
    const profile = (account: Account) => (
      <AccountContext value={account}>
        <YourTheme me={me} askForTheme={() => answered} onFailed={onFailed} />
      </AccountContext>
    );
    const { rerender } = render(profile(lagoon));
    const workspaceThemeChanged = (theme: ThemeName) => rerender(profile({ ...lagoon, theme }));
    return { answered, onFailed, workspaceThemeChanged, user: userEvent.setup() };
  }

  it("offers every theme, Basic first, each a window in small, calling the workspace's its default", () => {
    showYourTheme();
    expect(screen.getByRole("group", { name: "Theme" })).toHaveAccessibleDescription("Choose how Ember looks for you, in light and dark. Your choice applies everywhere you're signed in.");
    expect(themes().map((radio) => radio.getAttribute("value"))).toEqual([...THEME_NAMES]);
    for (const theme of THEME_NAMES) expect(screen.getByRole("radio", { name: THEME_LABELS[theme] })).toHaveAttribute("value", theme);
    expect(screen.getByRole("radio", { name: "Lagoon" })).toHaveAccessibleDescription("Workspace default");
    expect(screen.getByRole("radio", { name: "Ember" })).not.toHaveAccessibleDescription();
    expect([...document.querySelectorAll("[data-theme-swatch]")].map((swatch) => swatch.getAttribute("data-theme-swatch"))).toEqual([...THEME_NAMES]);
    // Until she chooses, she sees the workspace's.
    expect(checked()).toHaveAttribute("value", "lagoon");
  });

  it("shows the one she chose", () => {
    showYourTheme({ ...ada, theme: "neon" });
    expect(checked()).toHaveAttribute("value", "neon");
  });

  it("saves a theme at once, wherever she's signed in, and has the page show the one the server answers", async () => {
    const { answered, user } = showYourTheme();
    await user.click(screen.getByRole("radio", { name: "Moss" }));
    await waitFor(() => expect(answered).toHaveBeenCalledWith("moss"));
    expect(requests()).toEqual([["PUT", "/api/users/me/theme", { theme: "moss" }]]);
  });

  it("puts her back on the workspace's as she chooses it, following it from then", async () => {
    const { answered, user } = showYourTheme({ ...ada, theme: "neon" });
    await user.click(screen.getByRole("radio", { name: "Lagoon" }));
    await waitFor(() => expect(answered).toHaveBeenCalledWith(null));
    expect(requests()).toEqual([["PUT", "/api/users/me/theme", { theme: null }]]);
  });

  it("puts her back on the workspace's as she chooses it again, when the one she chose became the workspace's", async () => {
    const { answered, user } = showYourTheme({ ...ada, theme: "lagoon" });
    expect(checked()).toHaveAttribute("value", "lagoon");
    await user.click(screen.getByRole("radio", { name: "Lagoon" }));
    await waitFor(() => expect(answered).toHaveBeenCalledWith(null));
    expect(requests()).toEqual([["PUT", "/api/users/me/theme", { theme: null }]]);
  });

  it("asks nothing as she chooses again a theme she has, the workspace's she follows or her own", async () => {
    const { user } = showYourTheme();
    await user.click(screen.getByRole("radio", { name: "Lagoon" }));
    await user.keyboard(" ");
    cleanup();

    showYourTheme({ ...ada, theme: "neon" });
    await user.click(screen.getByRole("radio", { name: "Neon" }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("saves a theme chosen while another's saved as the page was as she chose it, though the workspace's changed since", async () => {
    const { answered, workspaceThemeChanged, user } = showYourTheme();
    const release = holdAnswers();
    await user.click(screen.getByRole("radio", { name: "Ember" }));
    // An administrator makes Moss the workspace's, and she chooses it, to follow the workspace's from then.
    workspaceThemeChanged("moss");
    expect(screen.getByRole("radio", { name: "Moss" })).toHaveAccessibleDescription("Workspace default");
    await user.click(screen.getByRole("radio", { name: "Moss" }));
    release();
    await waitFor(() => expect(answered).toHaveBeenLastCalledWith(null));
    expect(requests()).toEqual([
      ["PUT", "/api/users/me/theme", { theme: "ember" }],
      ["PUT", "/api/users/me/theme", { theme: null }],
    ]);
  });

  it("saves only the last of the themes chosen while one's saved, as going through them with the arrow keys does", async () => {
    const { answered, user } = showYourTheme();
    const release = holdAnswers();
    await user.click(screen.getByRole("radio", { name: "Ember" }));
    await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
    // Each shows chosen as it's gone to, and keeps focus.
    expect(checked()).toHaveAttribute("value", "moss");
    expect(screen.getByRole("radio", { name: "Moss" })).toHaveFocus();
    release();
    await waitFor(() => expect(answered).toHaveBeenLastCalledWith("moss"));
    expect(requests()).toEqual([
      ["PUT", "/api/users/me/theme", { theme: "ember" }],
      ["PUT", "/api/users/me/theme", { theme: "moss" }],
    ]);
  });

  it("says why saving failed, leaving the theme as saved", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "Theme must be one of Ember's themes" }, { status: 422 }));
    const { answered, onFailed, user } = showYourTheme();
    await user.click(screen.getByRole("radio", { name: "Dusk" }));
    await waitFor(() => expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ message: "Theme must be one of Ember's themes" })));
    expect(answered).not.toHaveBeenCalled();
    expect(checked()).toHaveAttribute("value", "lagoon");
  });
});

describe("Theme in Custom styles", () => {
  function showWorkspaceTheme(props: { yours?: ThemeName; loading?: boolean } = {}) {
    const [answered, onFailed] = [vi.fn(), vi.fn()];
    render(
      <AccountContext value={lagoon}>
        <WorkspaceTheme askForAccount={() => answered} onFailed={onFailed} {...props} />
      </AccountContext>,
    );
    return { answered, onFailed, user: userEvent.setup() };
  }

  it("saves the theme everyone sees until they choose their own, at once, for every page to show", async () => {
    const { answered, user } = showWorkspaceTheme();
    expect(screen.getByRole("heading", { name: "Theme" })).toBeInTheDocument();
    expect(screen.getByText("Choose the theme everyone sees until they choose their own on their profile.")).toBeInTheDocument();
    expect(checked()).toHaveAttribute("value", "lagoon");
    // No theme is called the default here, where it's chosen.
    expect(screen.queryByText("Workspace default")).not.toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: "Basic" }));
    await waitFor(() => expect(answered).toHaveBeenCalledWith({ ...lagoon, theme: "basic" }));
    expect(requests()).toEqual([["PATCH", "/api/account", { theme: "basic" }]]);
  });

  it("tells an administrator who chose their own theme that they see it", () => {
    showWorkspaceTheme({ yours: "sand" });
    expect(screen.getByText(/You see Sand, which you chose on yours\./)).toBeInTheDocument();
  });

  it("can't be changed until the page knows whoever's looking may change it", () => {
    showWorkspaceTheme({ loading: true });
    for (const radio of themes()) expect(radio).toBeDisabled();
    expect(screen.getByRole("region", { name: "Theme" })).toHaveAttribute("aria-busy", "true");
  });
});
