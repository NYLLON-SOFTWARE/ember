import { searchPath, type Account, type DirectoryUser, type Me, type Room } from "@ember/protocol";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountContext } from "@/hooks/use-account";
import { OpenSearchContext } from "./search-box";
import { TopBar } from "./top-bar";

const ada: Me = { id: "u1", name: "Ada Lovelace", administrator: false };
const general: Room = { id: "general", name: "general", kind: "open", icon: null };
const ember: DirectoryUser = { id: "ember", name: "Ember", bio: null, role: "bot", status: "active", avatarUrl: "/assistant-avatar.svg", agent: true };
const account: Account = {
  name: "Analytical Engines",
  tagline: "",
  hideTranslationButtons: true,
  customStyles: "",
  restrictRoomCreation: false,
  restrictChannelMentions: false,
  restrictEveryoneMention: false,
  warnBeforeNotifying: true,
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

/** The top bar, as Ada sees it on the page at `address`, home or not, with @ember to ask while `asked` is. */
function showBar({ address = "/rooms/general", home = false, asked = null as DirectoryUser | null, workspace = account } = {}) {
  history.replaceState(null, "", address);
  const field = createRef<HTMLButtonElement>();
  const openSearch = vi.fn();
  const onAskEmber = vi.fn();
  const onLogoClick = vi.fn();
  render(
    <AccountContext value={workspace}>
      <OpenSearchContext value={openSearch}>
        <TopBar me={ada} workspaceName={workspace.name} home={home} onLogoClick={onLogoClick} rooms={[general]} field={field} ember={asked} onAskEmber={onAskEmber} />
      </OpenSearchContext>
    </AccountContext>,
  );
  return { bar: screen.getByRole("banner"), field, openSearch, onAskEmber, onLogoClick, user: userEvent.setup() };
}

/** What the bar has to press, in order, each by its name. */
const controls = (bar: HTMLElement) => within(bar).getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent);

afterEach(() => history.replaceState(null, "", "/"));

describe("Top bar", () => {
  it("puts the workspace's logo over the rail, Back, Forward and History at the end of the sidebar's column, and the search field across the page's", () => {
    const { bar } = showBar();
    expect(controls(bar)).toEqual(["Back", "Forward", "History", "Search Analytical Engines"]);
    expect(bar).toHaveClass("h-top-bar", "grid-rows-1", "bg-surface", "grid-cols-[calc(var(--spacing-rail)+env(safe-area-inset-left))_var(--spacing-sidebar)_minmax(0,1fr)]");
    const [overRail, arrows, across] = bar.children;
    expect(overRail).toContainElement(screen.getByRole("link", { name: "Ember home" }));
    expect(overRail).toHaveClass("justify-center", "pl-[env(safe-area-inset-left)]");
    expect(arrows).toContainElement(screen.getByRole("button", { name: "History" }));
    expect(arrows).toHaveClass("justify-end");
    expect(across).toContainElement(screen.getByRole("button", { name: "Search Analytical Engines" }));
    expect(screen.getByRole("button", { name: "Search Analytical Engines" })).toHaveClass("flex-1", "rounded-[9px]", "bg-field");
    // The line under the bar starts beside the logo, which reaches below it, in the bar's color for lines.
    expect(bar).not.toHaveClass("border-b");
    expect(overRail).not.toHaveClass("border-b");
    for (const cell of [arrows, across]) expect(cell).toHaveClass("self-stretch", "border-b", "border-inherit");
  });

  it("is left out at 900px and below and on a phone in landscape, where the drawer or the rail has Search, and leaves out Back and Forward for fingers, which have their own way back", () => {
    const { bar } = showBar();
    expect(bar).toHaveClass("no-top-bar:hidden");
    const arrows = screen.getByRole("button", { name: "Back" }).parentElement!;
    expect(arrows).toContainElement(screen.getByRole("button", { name: "Forward" }));
    expect(arrows).toHaveClass("touch:hidden");
  });

  it("draws Iconoir's arrows, the Clock for History, and Search's icon in the field, which an administrator can choose", () => {
    const { bar } = showBar();
    const icons = Object.fromEntries(within(bar).getAllByRole("button").map((button) => [button.getAttribute("aria-label") ?? button.textContent, button.querySelector("svg")?.classList[0]]));
    expect(icons).toEqual({ Back: "iconoir-arrow-left", Forward: "iconoir-arrow-right", History: "iconoir-clock", "Search Analytical Engines": "iconoir-search" });
  });

  it("links the logo home, as big as at the top of the rail, level with the bar's buttons and over the rail, with the workspace's name, marked at home", () => {
    showBar();
    const logo = screen.getByRole("link", { name: "Ember home" });
    expect(logo).toHaveAttribute("href", "/");
    expect(logo).toHaveAttribute("title", "Analytical Engines");
    expect(logo).not.toHaveAttribute("aria-current");
    expect(logo).toHaveClass("size-14", "rounded-[10px]", "relative", "z-[1]");
    // From the top of the bar's buttons: 32px in its 44px, or 44px in its 52px for fingers.
    expect(logo.parentElement).toHaveClass("self-stretch", "pt-1.5", "touch:pt-1");
    expect(screen.getByRole("button", { name: "History" })).toHaveClass("size-8", "touch:size-11");
    cleanup();

    showBar({ address: "/", home: true });
    expect(screen.getByRole("link", { name: "Ember home" })).toHaveAttribute("aria-current", "page");
  });

  it("passes a click on the logo on once its link has followed it in place, as the rail's links pass theirs", async () => {
    const { onLogoClick, user } = showBar();
    await user.click(screen.getByRole("link", { name: "Ember home" }));
    expect(location.pathname).toBe("/");
    expect(onLogoClick).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ defaultPrevented: true }));
  });

  it("shows Ember's flame for the logo, or the workspace's own", () => {
    showBar();
    expect(screen.getByRole("link", { name: "Ember home" }).querySelector("img")).toHaveAttribute("src", "/ember-icon.png");
    cleanup();

    showBar({ workspace: { ...account, logo: "/account/logo?v=20261017120000" } });
    const logo = screen.getByRole("link", { name: "Ember home" }).querySelector("img");
    expect(logo).toHaveAttribute("src", "/account/logo?v=20261017120000");
    expect(logo).toHaveClass("size-full", "rounded-[inherit]", "object-cover");
  });

  it("draws the icon an administrator chose for Search in the field", () => {
    showBar({ workspace: { ...account, navigationIcons: { search: "iconoir:solid:heart" } } });
    const icon = screen.getByRole("button", { name: "Search Analytical Engines" }).querySelector("[data-icon]");
    expect(icon).toHaveStyle({ maskImage: "url(/iconoir/icons/solid/heart.svg)", width: "17px", height: "17px" });
  });
});

describe("Search field", () => {
  it("opens the search box over itself", async () => {
    const { field, openSearch, user } = showBar();
    const search = screen.getByRole("button", { name: "Search Analytical Engines" });
    expect(field.current).toBe(search);
    await user.click(search);
    expect(openSearch).toHaveBeenCalledExactlyOnceWith({ opener: search });
    expect(location.pathname).toBe("/rooms/general");
  });

  it("shows the search the results page shows, and opens the search box with it, to change it", async () => {
    const { openSearch, user } = showBar({ address: searchPath({ q: "eel", in: "general", hasLink: true }, "oldest") });
    const search = screen.getByRole("button", { name: "Change search: in:general Has a link eel" });
    expect(search).toHaveTextContent("in:generalHas a linkeel");
    await user.click(search);
    expect(openSearch).toHaveBeenCalledExactlyOnceWith({ opener: search, search: { q: "eel", in: "general", hasLink: true }, sort: "oldest" });
  });

  it("says what it searches on the results page without a search, opening the search box as it's sorted", async () => {
    const { openSearch, user } = showBar({ address: "/searches" });
    const search = screen.getByRole("button", { name: "Search Analytical Engines" });
    await user.click(search);
    expect(openSearch).toHaveBeenCalledExactlyOnceWith({ opener: search, search: { q: "" }, sort: "newest" });
  });
});

describe("Ask @ember", () => {
  it("ends the bar with @ember's face while you can ask it, which opens your DM with it", async () => {
    const { bar, onAskEmber, user } = showBar({ asked: ember });
    expect(controls(bar)).toEqual(["Back", "Forward", "History", "Search Analytical Engines", "Ask @ember"]);
    const ask = screen.getByRole("button", { name: "Ask @ember" });
    expect(ask.querySelector("img")).toHaveAttribute("src", "/assistant-avatar.svg");
    expect(ask).toHaveClass("size-[34px]", "border", "touch:size-11");
    await user.click(ask);
    expect(onAskEmber).toHaveBeenCalledOnce();
  });
});
