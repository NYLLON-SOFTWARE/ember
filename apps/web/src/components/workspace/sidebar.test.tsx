import type { Account, DirectoryUser, Favorites, LiveHuddle, SidebarRoom, User, UserId } from "@ember/protocol";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountContext } from "@/hooks/use-account";
import { ActivePeople, PeopleContext } from "@/hooks/use-directory";
import { FOLDED_SECTIONS_KEY } from "@/hooks/use-folded-sections";
import { activeStore } from "@/lib/presence";
import type { DirectSidebarRoom } from "@/lib/room-list";
import { OpenSearchContext } from "./search-box";
import { Sidebar } from "./sidebar";

const rooms = [
  { id: "general", name: "general", kind: "open" as const, icon: null, unread: false, involvement: "mentions" as const },
  { id: "random", name: "random", kind: "open" as const, icon: null, unread: false, involvement: "mentions" as const },
];
const unstarred: Favorites = { rooms: [], version: 0 };
const HELP = "Hold a starred room to drag it, or press Alt and the up or down arrow to reorder your favorites. Other rooms follow the workspace order.";

type Props = ComponentProps<typeof Sidebar>;

/** An AI agent, as the people directory lists it. */
const agent = (id: string, name: string): DirectoryUser => ({ id, name, bio: null, role: "bot", status: "active", avatarUrl: `/users/${id}/avatar`, agent: true });

/** The workspace, as it's set up. */
const EMBER: Account = { name: "Ember", tagline: "", hideTranslationButtons: true, customStyles: "", restrictRoomCreation: false, restrictChannelMentions: false, restrictEveryoneMention: false, warnBeforeNotifying: true, joinMessages: true, logo: null, customDomain: null, joinLink: true, openSignUp: false, memberfulJoin: false, memberfulSignIn: false, ssoJoin: false, ssoSignIn: false, emailDomainSignUp: false, emailDomains: [], navigationIcons: {}, huddles: false, huddleCameras: true, huddleScreens: true, huddleVideo: "hd", theme: "ember" };

/**
 * The sidebar, with `props` in place of an unstarred one listing `rooms` with none open, in `account`'s
 * workspace, with the people directory listing `people`, and the workspace socket having said who's
 * `active`, if it has. `hearActive` has it say who is next, and `openSearch` is what opens the search box.
 */
function renderSidebar(props: Partial<Props> = {}, account = EMBER, people: readonly DirectoryUser[] = [], active: UserId[] | null = null) {
  const all: Props = {
    workspaceName: "Ember",
    meId: "u1",
    rooms,
    favorites: unstarred,
    sharedOrder: [],
    sections: [],
    huddles: {},
    onHuddles: false,
    loaded: true,
    currentRoomId: null,
    unreadOnly: false,
    agents: 0,
    agentsOpen: false,
    onSelect: vi.fn(),
    onNewDirect: vi.fn(),
    onOpenAgents: vi.fn(),
    onStarred: vi.fn(),
    onSessionChanged: vi.fn(),
    ...props,
  };
  const listed = new Map(people.map((person) => [person.id, person]));
  const heard = activeStore();
  const hearActive = (userIds: UserId[]) => heard.hear({ type: "presence", active: userIds, away: [] }, true);
  if (active) hearActive(active);
  const openSearch = vi.fn();
  const sidebar = (changes: Partial<Props>, shown: Account) => (
    <PeopleContext value={listed}>
      <ActivePeople value={heard}>
        <AccountContext value={shown}>
          <OpenSearchContext value={openSearch}>
            <Sidebar {...all} {...changes} />
          </OpenSearchContext>
        </AccountContext>
      </ActivePeople>
    </PeopleContext>
  );
  const view = render(sidebar({}, account));
  return {
    ...view,
    ...all,
    openSearch,
    rerender: (changes: Partial<Props>, changed = account) => view.rerender(sidebar(changes, changed)),
    hearActive: (userIds: UserId[]) => act(() => hearActive(userIds)),
  };
}

const [ada, grace, linus, alan, edsger, barbara]: User[] = ["Ada", "Grace", "Linus", "Alan", "Edsger", "Barbara"].map((name, i) => ({ id: `u${i + 1}`, name }));
/** `minutes` past noon, on the day these tests take place. */
const at = (minutes: number) => new Date(Date.UTC(2026, 9, 15, 12, minutes)).toISOString();
/** A DM between `members`, as the sidebar lists it to Ada, who's always in it, last active `activeAt`. */
const direct = (id: string, members: User[], unread = false, activeAt = at(0)): DirectSidebarRoom => ({ id, kind: "direct", members, activeAt, unread, involvement: "everything" });

/** The DM rows, top to bottom. */
const directRows = () => within(screen.getByRole("region", { name: "DMs" })).queryAllByRole("link", { name: /^Direct message with / });

/** The room rows, top to bottom. */
const rows = () => within(screen.getByRole("region", { name: "Rooms" })).queryAllByRole("link");
const listed = () => rows().map((row) => row.textContent);
const row = (name: string) => rows().find((link) => link.textContent === `#${name}`)!;

afterEach(() => vi.restoreAllMocks());

describe("Workspace tagline", () => {
  it("heads the list with the workspace's tagline in small type under its name, and nothing while it has none", () => {
    const tagline = "Engines for every occasion";
    const { rerender } = renderSidebar({ workspaceName: "Analytical Engines" }, { ...EMBER, tagline });
    const name = screen.getByRole("heading", { level: 2, name: "Analytical Engines" });
    // HTML's element for a heading and its tagline, which the drawer's close button stays clear of.
    const heading = name.closest("hgroup")!;
    expect(heading).toHaveClass("max-md:pr-10");
    expect([...heading.children].map((child) => [child.tagName, child.textContent])).toEqual([
      ["H2", "Analytical Engines"],
      ["P", tagline],
    ]);
    expect(screen.getByText(tagline)).toHaveClass("text-[13px]", "text-muted-foreground");

    rerender({}, EMBER);
    expect([...heading.children].map((child) => child.tagName)).toEqual(["H2"]);
  });

  it("sets the name 16px in and level with the rail's 36px logo, as Slack's is", () => {
    renderSidebar({ workspaceName: "Analytical Engines" });
    const heading = screen.getByRole("heading", { level: 2, name: "Analytical Engines" }).closest("hgroup")!;
    expect(heading).toHaveClass("px-2");
    // 10px down under the top bar, where the logo's 8px down, or 20px where the bar's left out and the logo's 16px down.
    expect(heading.parentElement).toHaveClass("px-2", "pt-2.5", "md:no-top-bar:pt-5");
  });
});

describe("Search in the drawer", () => {
  it("follows the workspace's name with a search field at 900px and below, where the top bar's left out, which opens the search box", async () => {
    const { openSearch } = renderSidebar({ workspaceName: "Analytical Engines" });
    const search = screen.getByRole("button", { name: "Search Analytical Engines" });
    expect(search.previousElementSibling?.tagName).toBe("HGROUP");
    expect(search).toHaveClass("md:hidden", "min-h-11", "text-base", "bg-field");
    expect(search.querySelector("svg")).toHaveClass("iconoir-search");
    await userEvent.click(search);
    expect(openSearch).toHaveBeenCalledExactlyOnceWith({ opener: search });
  });

  it("draws the icon an administrator chose for Search", () => {
    renderSidebar({}, { ...EMBER, navigationIcons: { search: "coffee" } });
    expect(screen.getByRole("button", { name: "Search Ember" }).querySelector("[data-icon]")).toHaveAttribute("data-icon", "coffee");
  });
});

describe("Conversations sidebar", () => {
  it("lists the rooms under the workspace name and marks the one you're in", () => {
    renderSidebar({ workspaceName: "Analytical Engines", currentRoomId: "random" });
    expect(screen.getByRole("heading", { level: 2, name: "Analytical Engines" })).toBeInTheDocument();
    expect(rows().map((link) => [link.textContent, link.getAttribute("href"), link.getAttribute("aria-current")])).toEqual([
      ["#general", "/rooms/general", null],
      ["#random", "/rooms/random", "page"],
    ]);
  });

  it("switches rooms in place, but leaves modified clicks to the browser", async () => {
    const { onSelect } = renderSidebar({ currentRoomId: "general" });
    await userEvent.click(screen.getByRole("link", { name: /random/ }));
    expect(onSelect).toHaveBeenCalledWith("random");

    vi.mocked(onSelect).mockClear();
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }]) {
      const click = fireEvent.click(screen.getByRole("link", { name: /random/ }), modifier);
      expect(click).toBe(true); // not prevented, so the browser opens a tab or window
    }
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("Room icons", () => {
  it("shows each room's icon before its name, or `#`", () => {
    renderSidebar({ rooms: [{ ...rooms[0]!, icon: "coffee" }, rooms[1]!], currentRoomId: "general" });
    const [coffee, random] = rows();
    expect(coffee).toHaveAccessibleName("general");
    expect(coffee!.querySelector('[data-icon="coffee"]')).toHaveStyle({ width: "19px", height: "19px" });
    expect(random).toHaveTextContent("#random");
  });
});

describe("Unread rooms", () => {
  it("makes an unread room's row bold, with a dot, and says so to screen readers", () => {
    renderSidebar({ rooms: [{ ...rooms[0]!, unread: true }, rooms[1]!] });
    const [general, random] = rows();
    expect(general).toHaveClass("font-[650]");
    expect(general).toHaveAccessibleName("general");
    expect(general).toHaveAccessibleDescription(`Unread ${HELP}`);
    expect(general!.lastElementChild).toHaveAttribute("aria-hidden", "true");
    expect(general!.lastElementChild).toHaveClass("ml-auto", "size-[7px]", "rounded-full", "bg-foreground");

    expect(random).not.toHaveClass("font-[650]");
    expect(random).toHaveAccessibleDescription(HELP);
    expect(random!.querySelector(".rounded-full")).toBeNull();
  });

  it("never marks the room the tab shows, nor counts its mentions", () => {
    renderSidebar({ rooms: [{ ...rooms[0]!, unread: true, mentionCount: 3 }, rooms[1]!], currentRoomId: "general" });
    const general = screen.getByRole("link", { current: "page" });
    expect(general).not.toHaveClass("font-[650]");
    expect(general).toHaveAccessibleDescription(HELP);
    expect(general.querySelector(".rounded-full")).toBeNull();
  });

  it("marks the room the tab shows, with its mentions, once its person marks it unread from a message", () => {
    renderSidebar({ rooms: [{ ...rooms[0]!, unread: true, unreadFrom: "m1", mentionCount: 2 }, rooms[1]!], currentRoomId: "general" });
    const general = screen.getByRole("link", { current: "page" });
    expect(general).toHaveClass("font-[650]");
    expect(general).toHaveAccessibleDescription(`Unread 2 mentions ${HELP}`);
  });

  it("counts the mentions in an unread room on a pill in the mention color in place of its dot, past 99 as 99+, saying how many to screen readers", () => {
    const design = { id: "design", name: "design", kind: "open" as const, icon: null, unread: true, mentionCount: 1, involvement: "mentions" as const };
    renderSidebar({ rooms: [{ ...rooms[0]!, unread: true, mentionCount: 2 }, { ...rooms[1]!, unread: true, mentionCount: 120 }, design] });
    const [general, random, one] = rows();
    expect(general).toHaveClass("font-[650]");
    expect(general).toHaveAccessibleName("general");
    expect(general).toHaveAccessibleDescription(`Unread 2 mentions ${HELP}`);
    const count = within(general!).getByText("2");
    expect(count).toHaveAttribute("aria-hidden", "true");
    expect(count).toHaveClass("ml-auto", "rounded-full", "bg-mention", "text-mention-foreground", "tabular-nums");
    expect(general!.querySelector(".size-\\[7px\\]")).toBeNull();
    expect(within(random!).getByText("99+")).toHaveClass("rounded-full", "bg-mention");
    expect(random).toHaveAccessibleDescription(`Unread 120 mentions ${HELP}`);
    expect(one).toHaveAccessibleDescription(`Unread 1 mention ${HELP}`);
  });
});

describe("Activity filter", () => {
  const marked = [{ ...rooms[0]!, unread: true }, rooms[1]!, { id: "design", name: "design", kind: "open" as const, icon: null, unread: true, involvement: "mentions" as const }];

  it("shows only the rows marked unread", () => {
    const { rerender } = renderSidebar({ rooms: [...marked, direct("d1", [ada!, grace!], true), direct("d2", [ada!, linus!])], unreadOnly: true });
    expect(listed()).toEqual(["#general", "#design"]);
    expect(directRows()).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "DMs" })).toBeInTheDocument();
    expect(screen.queryByText("You’re all caught up. No unread conversations.")).not.toBeInTheDocument();

    rerender({ unreadOnly: false });
    expect(listed()).toEqual(["#general", "#random", "#design"]);
    expect(directRows()).toHaveLength(2);
  });

  it("leaves out the room the tab shows, which is never marked", () => {
    renderSidebar({ rooms: marked, currentRoomId: "general", unreadOnly: true });
    expect(listed()).toEqual(["#design"]);
  });

  it("says everything's read when nothing is marked", () => {
    renderSidebar({ currentRoomId: "general", unreadOnly: true });
    expect(listed()).toEqual([]);
    expect(screen.getByText("You’re all caught up. No unread conversations.")).toHaveClass("text-[13px]", "text-muted-foreground");
  });
});

describe("Sidebar sections", () => {
  const open = (id: string, unread = false) => ({ id, name: id, kind: "open" as const, icon: null, unread, involvement: "mentions" as const });
  // In the order Ada was put in them.
  const listedRooms = [open("general"), open("backend", true), open("random"), open("frontend"), open("leads"), open("ops"), open("sales")];
  const sections = [
    { id: "s1", name: "Software engineering", roomIds: ["frontend", "ops", "backend"] },
    { id: "s2", name: "Revenue", roomIds: ["sales", "gone"] },
    { id: "s3", name: "Empty", roomIds: [] },
  ];
  const divider = (name: string) => screen.getByRole("button", { name });
  const dividers = () => within(screen.getByRole("region", { name: "Rooms" })).queryAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
  const roomsUnder = (name: string) => within(screen.getByRole("group", { name })).queryAllByRole("link").map((link) => link.textContent);

  beforeEach(() => localStorage.clear());

  it("lists the rooms in no section first, then each section's rooms set in under its name, on a line across the sidebar", () => {
    renderSidebar({ rooms: listedRooms, sections });
    expect(listed()).toEqual(["#general", "#random", "#leads", "#backend", "#frontend", "#ops", "#sales"]);
    // A section with none of your rooms isn't there.
    expect(dividers()).toEqual(["Software engineering", "Revenue"]);
    expect(roomsUnder("Software engineering")).toEqual(["#backend", "#frontend", "#ops"]);
    expect(roomsUnder("Revenue")).toEqual(["#sales"]);
    const name = divider("Software engineering");
    expect(name).toHaveAttribute("aria-expanded", "true");
    expect(name).toHaveClass("uppercase", "text-[11px]", "tracking-[0.07em]", "text-muted-foreground");
    expect(row("backend")).toHaveClass("ml-3");
    expect(row("general")).not.toHaveClass("ml-3");
  });

  it("keeps your starred rooms at the top, out of their sections, as the shared order ranks the rest in each", () => {
    renderSidebar({ rooms: listedRooms, sections, favorites: { rooms: ["frontend", "sales"], version: 1 }, sharedOrder: ["ops", "backend"] });
    expect(listed()).toEqual(["#frontend", "#sales", "#general", "#random", "#leads", "#ops", "#backend"]);
    expect(dividers()).toEqual(["Software engineering"]);
    expect(roomsUnder("Software engineering")).toEqual(["#ops", "#backend"]);
  });

  it("folds a section by its arrow, leaving its rooms marked unread and the one open, and unfolds it", async () => {
    renderSidebar({ rooms: listedRooms, sections, currentRoomId: "ops" });
    const name = divider("Software engineering");
    const arrow = name.querySelector("svg")!;
    expect(arrow).not.toHaveClass("-rotate-90");

    await userEvent.click(name);
    expect(name).toHaveAttribute("aria-expanded", "false");
    expect(arrow).toHaveClass("-rotate-90");
    expect(roomsUnder("Software engineering")).toEqual(["#backend", "#ops"]);
    expect(roomsUnder("Revenue")).toEqual(["#sales"]);

    await userEvent.click(name);
    expect(name).toHaveAttribute("aria-expanded", "true");
    expect(roomsUnder("Software engineering")).toEqual(["#backend", "#frontend", "#ops"]);
  });

  it("keeps a section folded in every tab of the browser, and after it's loaded again", async () => {
    const { unmount } = renderSidebar({ rooms: listedRooms, sections });
    await userEvent.click(divider("Revenue"));
    expect(localStorage.getItem(FOLDED_SECTIONS_KEY)).toBe(JSON.stringify(["s2"]));
    unmount();

    const { unmount: unmountAgain } = renderSidebar({ rooms: listedRooms, sections });
    expect(divider("Revenue")).toHaveAttribute("aria-expanded", "false");
    expect(roomsUnder("Revenue")).toEqual([]);
    // Another tab unfolds it.
    localStorage.removeItem(FOLDED_SECTIONS_KEY);
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key: FOLDED_SECTIONS_KEY })));
    expect(divider("Revenue")).toHaveAttribute("aria-expanded", "true");
    unmountAgain();

    // Where storage is refused, a section still folds, in that tab.
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Refused", "SecurityError");
    });
    renderSidebar({ rooms: listedRooms, sections });
    await userEvent.click(divider("Revenue"));
    expect(divider("Revenue")).toHaveAttribute("aria-expanded", "false");
  });

  it("folds a section in every sidebar drawn at once, as the drawer's is beside the one a wider window shows", async () => {
    renderSidebar({ rooms: listedRooms, sections });
    renderSidebar({ rooms: listedRooms, sections });
    const [shown, drawer] = screen.getAllByRole("button", { name: "Revenue" });
    await userEvent.click(drawer!);
    expect(drawer).toHaveAttribute("aria-expanded", "false");
    expect(shown).toHaveAttribute("aria-expanded", "false");
  });

  it("lists only the sections with a room Activity shows", () => {
    renderSidebar({ rooms: listedRooms, sections, unreadOnly: true });
    expect(listed()).toEqual(["#backend"]);
    expect(dividers()).toEqual(["Software engineering"]);
  });
});

describe("Room order", () => {
  it("lists your starred rooms first, in the order you starred them, then the rest in the order you were put in them", () => {
    const more = [...rooms, { id: "design", name: "Design", kind: "open" as const, icon: null, unread: false, involvement: "mentions" as const }, { id: "ops", name: "ops", kind: "open" as const, icon: null, unread: false, involvement: "mentions" as const }];
    renderSidebar({ rooms: more, favorites: { rooms: ["random", "ops"], version: 2 } });
    expect(listed()).toEqual(["#random", "#ops", "#general", "#Design"]);
  });

  it("lists a room you've just been put in below every other room, whatever its name", () => {
    const { rerender } = renderSidebar();
    rerender({ rooms: [...rooms, { id: "annex", name: "Annex", kind: "open", icon: null, unread: false, involvement: "mentions" }] });
    expect(listed()).toEqual(["#general", "#random", "#Annex"]);
  });
});

describe("Shared room order", () => {
  it("lists the rooms the shared order ranks after your stars, in its order, then the rest in the order you were put in them", () => {
    const more = [...rooms, { id: "design", name: "Design", kind: "open" as const, icon: null, unread: false, involvement: "mentions" as const }, { id: "ops", name: "ops", kind: "open" as const, icon: null, unread: false, involvement: "mentions" as const }];
    renderSidebar({ rooms: more, favorites: { rooms: ["ops"], version: 1 }, sharedOrder: ["random", "ops", "gone", "general"] });
    expect(listed()).toEqual(["#ops", "#random", "#general", "#Design"]);
  });

  it("moves only the starred rows, which stay above the rest", () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ favorites: { rooms: ["general"], version: 2 } }));
    renderSidebar({ favorites: { rooms: ["general"], version: 1 }, sharedOrder: ["random", "general"] });
    expect(listed()).toEqual(["#general", "#random"]);
    for (const [name, key] of [["random", "ArrowUp"], ["general", "ArrowDown"]] as const) fireEvent.keyDown(row(name), { key, altKey: true });
    expect(listed()).toEqual(["#general", "#random"]);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Star rooms", () => {
  it("ends a starred room's row with a star, after its unread dot, which screen readers hear as Favorite", () => {
    renderSidebar({ rooms: [rooms[0]!, { ...rooms[1]!, unread: true }], favorites: { rooms: ["general", "random"], version: 2 } });
    const [general, random] = rows();
    const star = within(general!).getByRole("img", { name: "Favorite" });
    expect(star).toHaveClass("iconoir-star-solid");
    // Faded.
    expect(star).toHaveClass("ml-auto", "size-3.5", "text-muted-foreground/65");
    expect(general!.lastElementChild).toBe(star);
    // With no grip before it.
    expect(star.previousElementSibling).toHaveTextContent(/^general$/);
    expect([...general!.querySelectorAll("svg")]).toEqual([star]);

    // The dot takes the space before the star.
    const [name, dot, marker] = Array.from(random!.children).slice(-3);
    expect(name).toHaveTextContent(/^random$/);
    expect(dot).toHaveClass("ml-auto", "rounded-full");
    expect(marker).toHaveAccessibleName("Favorite");
    expect(marker).not.toHaveClass("ml-auto");
  });

  it("leaves the other rows without one", () => {
    renderSidebar({ favorites: { rooms: ["random"], version: 1 }, currentRoomId: "general" });
    expect(within(row("general")).queryByRole("img")).not.toBeInTheDocument();
    expect(row("general").querySelector("svg")).toBeNull();
    expect(within(row("random")).getByRole("img", { name: "Favorite" })).toBeInTheDocument();
  });
});

describe("Rooms with a huddle", () => {
  /** Someone as the people directory lists them. */
  const inDirectory = (user: User): DirectoryUser => ({ ...user, bio: null, role: "member", status: "active", avatarUrl: `/users/${user.id}/avatar` });
  const everyone = [ada!, grace!, linus!, alan!].map(inDirectory);
  /** A huddle with those people in it, in the order they joined. */
  const huddleOf = (...people: User[]): LiveHuddle => ({ startedAt: at(0), userIds: people.map(({ id }) => id) });
  /** What a room's row ends with while a huddle is going on in it. */
  const mark = (row: HTMLElement) => row.querySelector<HTMLElement>("[title]");
  const faces = (row: HTMLElement) => [...mark(row)!.querySelectorAll("img")].map((face) => face.getAttribute("src"));

  it("ends the row with the faces of the first two people in it, the headphones and how many are in it, in green", () => {
    renderSidebar({ huddles: { general: huddleOf(grace!, linus!, alan!) } }, EMBER, everyone);
    const [general, random] = rows();
    // Nothing shows after it: the words that follow it are hidden.
    expect(mark(general!)!.nextElementSibling).toBe(general!.lastElementChild);
    expect(general!.lastElementChild).not.toBeVisible();
    expect(mark(general!)).toHaveClass("ml-auto", "shrink-0", "text-positive");
    expect(faces(general!)).toEqual(["/users/u2/avatar", "/users/u3/avatar"]);
    for (const face of mark(general!)!.querySelectorAll("img")) expect(face).toHaveClass("size-4", "rounded-full", "ring-1", "ring-surface");
    expect(mark(general!)!.querySelector("svg")).toHaveClass("iconoir-headset", "size-3.5");
    expect(within(mark(general!)!).getByText("3")).toHaveClass("tabular-nums");

    expect(mark(random!)).toBeNull();
    expect(random!.querySelector("svg")).toBeNull();
  });

  it("says who's in it under a pointer, and to screen readers as the row's description, calling you you", () => {
    const { rerender } = renderSidebar({ huddles: { general: huddleOf(grace!, linus!) } }, EMBER, everyone);
    const general = () => rows()[0]!;
    expect(mark(general())).toHaveAttribute("title", "Grace and Linus are in the huddle");
    // The mark is the eye's, and the row keeps its room's name.
    expect(mark(general())).toHaveAttribute("aria-hidden", "true");
    expect(general()).toHaveAccessibleName("general");
    expect(general()).toHaveAccessibleDescription(`Grace and Linus are in the huddle ${HELP}`);
    expect(rows()[1]).toHaveAccessibleDescription(HELP);

    rerender({ huddles: { general: huddleOf(grace!, ada!) } });
    expect(mark(general())).toHaveAttribute("title", "Grace and you are in the huddle");
    expect(general()).toHaveAccessibleDescription(`Grace and you are in the huddle ${HELP}`);
    expect(faces(general())).toEqual(["/users/u2/avatar", "/users/u1/avatar"]);

    rerender({ huddles: { general: huddleOf(ada!) } });
    expect(mark(general())).toHaveAttribute("title", "Just you in the huddle");
    expect(within(mark(general())!).getByText("1")).toBeInTheDocument();
  });

  it("counts the people the directory doesn't list, whose faces it can't show", () => {
    const { rerender } = renderSidebar({ huddles: { general: huddleOf(linus!, grace!, alan!) } }, EMBER, [inDirectory(grace!)]);
    const general = () => rows()[0]!;
    expect(mark(general())).toHaveAttribute("title", "Grace and 2 others are in the huddle");
    expect(faces(general())).toEqual(["/users/u2/avatar"]);
    expect(within(mark(general())!).getByText("3")).toBeInTheDocument();

    // With you in it, everyone is counted.
    rerender({ huddles: { general: huddleOf(linus!, ada!) } });
    expect(mark(general())).toHaveAttribute("title", "2 people are in the huddle");
    expect(faces(general())).toEqual([]);
  });

  it("comes before the row's unread dot and its star, and takes the space before them", () => {
    const starred: Favorites = { rooms: ["general", "random"], version: 2 };
    renderSidebar({ rooms: [{ ...rooms[0]!, unread: true }, rooms[1]!], favorites: starred, huddles: { general: huddleOf(grace!), random: huddleOf(linus!) } }, EMBER, everyone);
    const [general, random] = rows();
    const [first, words, dot, star] = Array.from(general!.children).slice(-4);
    expect(first).toBe(mark(general!));
    expect(first).toHaveClass("ml-auto");
    expect(words).not.toBeVisible();
    expect(dot).toHaveClass("size-[7px]", "rounded-full");
    expect(dot).not.toHaveClass("ml-auto");
    expect(star).toHaveAccessibleName("Favorite");
    expect(star).not.toHaveClass("ml-auto");
    expect(general).toHaveAccessibleDescription(`Grace is in the huddle Unread ${HELP}`);

    const [its, , itsStar] = Array.from(random!.children).slice(-3);
    expect(its).toBe(mark(random!));
    expect(its).toHaveClass("ml-auto");
    expect(itsStar).toHaveAccessibleName("Favorite");
    expect(itsStar).not.toHaveClass("ml-auto");
  });

  it("follows the huddle as people join and leave it, and goes when it ends", () => {
    const { rerender } = renderSidebar({ huddles: { random: huddleOf(grace!) } }, EMBER, everyone);
    const random = () => rows()[1]!;
    /** How many it says are in it, and who under a pointer. */
    const says = () => [mark(random())!.textContent, mark(random())!.title];
    expect(says()).toEqual(["1", "Grace is in the huddle"]);

    rerender({ huddles: { random: huddleOf(grace!, linus!, alan!) } });
    expect(says()).toEqual(["3", "Grace, Linus, and Alan are in the huddle"]);
    rerender({ huddles: { random: huddleOf(linus!) } });
    expect(says()).toEqual(["1", "Linus is in the huddle"]);
    expect(faces(random())).toEqual(["/users/u3/avatar"]);

    // The row is as it was, its words gone with its mark.
    rerender({ huddles: {} });
    expect(mark(random())).toBeNull();
    expect(random()).toHaveAccessibleDescription(HELP);
    expect(listed()).toEqual(["#general", "#random"]);
  });

  it("ends a DM's row with it too, before its unread dot, and says who's in its huddle", () => {
    const withGrace = direct("d1", [ada!, grace!], true);
    const { rerender } = renderSidebar({ rooms: [...rooms, withGrace], huddles: { d1: huddleOf(grace!, ada!) } }, EMBER, everyone);
    const row = () => directRows()[0]!;
    const [its, words, dot] = Array.from(row().children).slice(-3);
    expect(its).toBe(mark(row()));
    expect(its).toHaveAttribute("title", "Grace and you are in the huddle");
    expect(its).toHaveClass("shrink-0", "text-positive");
    expect(faces(row())).toEqual(["/users/u2/avatar", "/users/u1/avatar"]);
    expect(its!.querySelector("svg")).toHaveClass("iconoir-headset", "size-3.5");
    expect(within(its as HTMLElement).getByText("2")).toHaveClass("tabular-nums");
    expect(words).not.toBeVisible();
    expect(dot).toHaveClass("size-[7px]", "rounded-full");
    expect(row()).toHaveAccessibleDescription("Grace and you are in the huddle Unread");

    // The row is as it was once the huddle has ended.
    rerender({ rooms: [...rooms, withGrace], huddles: {} });
    expect(mark(row())).toBeNull();
    expect(row()).toHaveAccessibleDescription("Unread");
    rerender({ rooms: [...rooms, { ...withGrace, unread: false }], huddles: {} });
    expect(row()).not.toHaveAttribute("aria-describedby");
  });
});

describe("Threads, over the rooms", () => {
  const WITH_HUDDLES: Account = { ...EMBER, huddles: true };
  const threadsRow = () => screen.queryByRole("link", { name: /^Threads/ });

  afterEach(() => history.replaceState(null, "", "/"));

  it("sits flush above Huddles with data-item, MessageText icon, and goes to /threads", async () => {
    renderSidebar({}, WITH_HUDDLES);
    const row = threadsRow()!;
    const huddles = screen.getByRole("link", { name: /^Huddles/ });
    expect(row).toHaveAttribute("href", "/threads");
    expect(row).toHaveAttribute("data-item");
    expect(row).toHaveAccessibleName("Threads");
    expect(row.querySelector("svg")).toHaveClass("iconoir-message-text", "text-muted-foreground");
    expect(row).not.toHaveAttribute("aria-current");
    expect(row).not.toHaveClass("font-[650]");
    expect(row).toHaveClass("min-h-7", "text-[15px]", "touch:min-h-11");
    // Grouped flush above Huddles in a flex-col container between Search and Rooms.
    expect(row.parentElement).toHaveClass("flex", "flex-col");
    expect(row.nextElementSibling).toBe(huddles);
    expect(row.parentElement?.previousElementSibling).toBe(screen.getByRole("button", { name: "Search Ember" }));
    expect(row.parentElement?.nextElementSibling).toBe(screen.getByRole("region", { name: "Rooms" }));

    await userEvent.click(row);
    expect(location.pathname).toBe("/threads");
  });

  it("turns bold with NO count pill for ordinary unread thread replies, and adds a mention pill only when threadMentions > 0", () => {
    const { rerender } = renderSidebar({ unreadThreads: 3, threadMentions: 0 });
    const row = threadsRow()!;
    expect(row).toHaveClass("font-[650]");
    expect(row).toHaveAccessibleName("Threads, unread");
    expect(row.querySelector(".rounded-full")).toBeNull();

    rerender({ unreadThreads: 3, threadMentions: 1 });
    expect(row).toHaveClass("font-[650]");
    expect(row).toHaveAccessibleName("Threads, 1 mention");
    const one = within(row).getByText("1");
    expect(one).toHaveAttribute("aria-hidden", "true");
    expect(one).toHaveClass("ml-auto", "rounded-full", "bg-mention", "text-mention-foreground", "tabular-nums");

    rerender({ unreadThreads: 5, threadMentions: 120 });
    expect(row).toHaveAccessibleName("Threads, 120 mentions");
    expect(within(row).getByText("99+")).toHaveClass("bg-mention", "text-mention-foreground");
  });

  it("is marked as current page while on /threads", () => {
    const { rerender } = renderSidebar({ onThreads: true });
    expect(threadsRow()).toHaveAttribute("aria-current", "page");
    rerender({ onThreads: false });
    expect(threadsRow()).not.toHaveAttribute("aria-current");
  });

  it("shows Threads in Activity filter only when unreadThreads > 0, and suppresses the all-caught-up empty state while unreadThreads > 0", () => {
    const { rerender } = renderSidebar({ unreadOnly: true, unreadThreads: 0 });
    expect(threadsRow()).toBeNull();
    expect(screen.getByText("You’re all caught up. No unread conversations.")).toBeInTheDocument();

    rerender({ unreadOnly: true, unreadThreads: 2 });
    expect(threadsRow()).toHaveAccessibleName("Threads, unread");
    expect(threadsRow()).toHaveClass("font-[650]");
    expect(screen.queryByText("You’re all caught up. No unread conversations.")).not.toBeInTheDocument();
  });
});

describe("Huddles, over the rooms", () => {
  const WITH_HUDDLES: Account = { ...EMBER, huddles: true };
  /** A huddle with Grace in it. */
  const huddle: LiveHuddle = { startedAt: at(0), userIds: ["u2"] };
  const huddlesRow = () => screen.queryByRole("link", { name: /^Huddles/ });

  afterEach(() => history.replaceState(null, "", "/"));

  it("is a row between the workspace's name and the rooms, where huddles are on, with the headphones, which goes to the Huddles page", async () => {
    renderSidebar({}, WITH_HUDDLES);
    const row = huddlesRow()!;
    expect(row).toHaveAttribute("href", "/huddles");
    expect(row).toHaveAccessibleName("Huddles");
    expect(row.querySelector("svg")).toHaveClass("iconoir-headset", "text-muted-foreground");
    expect(row).not.toHaveAttribute("aria-current");
    // Flush under Threads, in the top nav group between the drawer's search field and Rooms.
    expect(row.previousElementSibling).toBe(screen.getByRole("link", { name: "Threads" }));
    expect(row.parentElement?.previousElementSibling).toBe(screen.getByRole("button", { name: "Search Ember" }));
    expect(row.parentElement?.previousElementSibling?.previousElementSibling?.tagName).toBe("HGROUP");
    expect(row.parentElement?.nextElementSibling).toBe(screen.getByRole("region", { name: "Rooms" }));
    // As a room's row is: 28px tall with 15px words, as Slack's are, and 44px for a fingertip.
    expect(row).toHaveClass("min-h-7", "text-[15px]", "touch:min-h-11");

    await userEvent.click(row);
    expect(location.pathname).toBe("/huddles");
  });

  it("isn't there where huddles are off, whatever huddles the sidebar has heard of, nor while Activity lists only what's unread", () => {
    const { rerender } = renderSidebar({ huddles: { general: huddle } });
    expect(huddlesRow()).toBeNull();
    rerender({ huddles: { general: huddle } }, WITH_HUDDLES);
    expect(huddlesRow()).toBeInTheDocument();
    rerender({ huddles: { general: huddle }, unreadOnly: true }, WITH_HUDDLES);
    expect(huddlesRow()).toBeNull();
  });

  it("is marked as the page that's open while the Huddles page is", () => {
    const { rerender } = renderSidebar({ onHuddles: true }, WITH_HUDDLES);
    expect(huddlesRow()).toHaveAttribute("aria-current", "page");
    expect(huddlesRow()).toHaveClass("aria-[current=page]:bg-hover", "aria-[current=page]:font-semibold");
    rerender({ onHuddles: false });
    expect(huddlesRow()).not.toHaveAttribute("aria-current");
  });

  it("ends with how many huddles are going on in your rooms and DMs, on green, which its name says too, and with nothing while none is", () => {
    const withGrace = direct("d1", [ada!, grace!]);
    const { rerender } = renderSidebar({ rooms: [...rooms, withGrace], huddles: { general: huddle, d1: huddle } }, WITH_HUDDLES);
    expect(huddlesRow()).toHaveAccessibleName("Huddles, 2 happening now");
    const count = huddlesRow()!.lastElementChild!;
    expect(count).toHaveTextContent(/^2$/);
    expect(count).toHaveClass("ml-auto", "rounded-full", "bg-positive", "text-white", "tabular-nums");
    // The name says what the number counts, so the number itself is the eye's.
    expect(count).toHaveAttribute("aria-hidden", "true");

    rerender({ rooms: [...rooms, withGrace], huddles: { d1: huddle } });
    expect(huddlesRow()).toHaveAccessibleName("Huddles, 1 happening now");
    expect(huddlesRow()!.lastElementChild).toHaveTextContent(/^1$/);

    rerender({ rooms: [...rooms, withGrace], huddles: {} });
    expect(huddlesRow()).toHaveAccessibleName("Huddles");
    expect(huddlesRow()).not.toHaveAttribute("aria-label");
    expect(Array.from(huddlesRow()!.children).map((child) => child.textContent)).toEqual(["", "Huddles"]);
  });

  it("counts neither the huddle of a room you've hidden nor one of a room the sidebar doesn't list", () => {
    const hidden = { ...rooms[1]!, involvement: "invisible" as const };
    renderSidebar({ rooms: [rooms[0]!, hidden], huddles: { general: huddle, random: huddle, elsewhere: huddle } }, WITH_HUDDLES);
    expect(huddlesRow()).toHaveAccessibleName("Huddles, 1 happening now");
    expect(huddlesRow()!.lastElementChild).toHaveTextContent(/^1$/);
  });

  it("counts as far as 99 huddles, shows 99+ past that, and still says how many there are", () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ ...rooms[0]!, id: `room-${i}`, name: `room ${i}` }));
    const goingOnIn = (listed: SidebarRoom[]) => Object.fromEntries(listed.map((room) => [room.id, huddle]));
    const { rerender } = renderSidebar({ rooms: many, huddles: goingOnIn(many.slice(0, 99)) }, WITH_HUDDLES);
    expect(huddlesRow()!.lastElementChild).toHaveTextContent(/^99$/);
    rerender({ rooms: many, huddles: goingOnIn(many) });
    expect(huddlesRow()!.lastElementChild).toHaveTextContent(/^99\+$/);
    expect(huddlesRow()).toHaveAccessibleName("Huddles, 100 happening now");
  });
});

describe("Reorder starred rooms", () => {
  const team = [...rooms, { id: "design", name: "design", kind: "open" as const, icon: null, unread: false, involvement: "mentions" as const }, { id: "ops", name: "ops", kind: "open" as const, icon: null, unread: false, involvement: "mentions" as const }];
  const stars: Favorites = { rooms: ["general", "random", "design"], version: 3 };
  const status = () => screen.getByRole("status");
  /** What was sent to save an order, as the JSON it was sent as. */
  const sent = () => vi.mocked(fetch).mock.calls.map(([input, init]) => [String(input), init?.method, JSON.parse(String(init?.body))]);

  beforeEach(() => {
    vi.spyOn(globalThis, "fetch");
  });

  // jsdom lays nothing out, so each row is 36px tall, in the order the list draws them, and the list
  // scrolls in a box too tall for a drag to scroll it.
  function layOutRows() {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (!this.dataset.roomId) return DOMRect.fromRect({ x: 0, y: -1000, width: 280, height: 3000 });
      return DOMRect.fromRect({ x: 0, y: Array.prototype.indexOf.call(this.parentElement!.children, this) * 36, width: 280, height: 36 });
    });
  }

  /** Holds `name`'s row down with the mouse until it can be dragged. */
  function hold(name: string) {
    fireEvent.pointerDown(row(name), { pointerType: "mouse", button: 0, clientX: 20, clientY: rows().indexOf(row(name)) * 36 + 18 });
    act(() => vi.advanceTimersByTime(400));
  }

  const dragTo = (clientY: number) => fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 20, clientY });

  it("says how the stars are reordered on every row, and gives starred rows the keys that do it", () => {
    renderSidebar({ rooms: team, favorites: stars });
    for (const link of rows()) expect(link).toHaveAccessibleDescription(HELP);
    expect(rows().map((link) => link.getAttribute("aria-keyshortcuts"))).toEqual([
      "Alt+ArrowUp Alt+ArrowDown",
      "Alt+ArrowUp Alt+ArrowDown",
      "Alt+ArrowUp Alt+ArrowDown",
      null,
    ]);
    expect(row("ops")).not.toHaveClass("cursor-grab");
    expect(row("general")).toHaveClass("cursor-grab", "[-webkit-touch-callout:none]");
    expect(row("general")).toHaveAttribute("draggable", "false");
  });

  it("moves a starred row past the one above or below it with Alt and an arrow, saving the order, and keeps it focused", async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ favorites: { rooms: ["random", "general", "design"], version: 4 } }));
    const { onStarred } = renderSidebar({ rooms: team, favorites: stars });
    row("random").focus();

    fireEvent.keyDown(row("random"), { key: "ArrowUp", altKey: true });
    expect(listed()).toEqual(["#random", "#general", "#design", "#ops"]);
    expect(status()).toHaveTextContent("Saving room order…");
    expect(status()).toHaveClass("sr-only");
    expect(row("random")).toHaveFocus();
    await act(async () => {});
    expect(sent()).toEqual([["/api/sidebar/order", "PUT", { roomIds: ["random", "general", "design"] }]]);
    expect(onStarred).toHaveBeenCalledWith({ rooms: ["random", "general", "design"], version: 4 });
    expect(status()).toHaveTextContent("Starred room order saved.");
  });

  it("moves down past the next starred row shown, keeping the places of the stars Activity hides, and goes no further than the last", async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ favorites: { rooms: ["design", "general", "random"], version: 4 } }));
    const unread = team.map((room) => (room.id === "random" ? room : { ...room, unread: true }));
    renderSidebar({ rooms: unread, favorites: stars, unreadOnly: true });
    expect(listed()).toEqual(["#general", "#design", "#ops"]);

    fireEvent.keyDown(row("general"), { key: "ArrowDown", altKey: true });
    await act(async () => {});
    expect(sent()).toEqual([["/api/sidebar/order", "PUT", { roomIds: ["design", "general", "random"] }]]);

    // Only starred rows move, and not past the end of them, or with the arrow alone.
    for (const [name, key, altKey] of [["ops", "ArrowUp", true], ["design", "ArrowUp", false]] as const) fireEvent.keyDown(row(name), { key, altKey });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  describe("dragged", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      layOutRows();
    });
    afterEach(() => vi.useRealTimers());

    it("lifts a starred row held for 400ms, moves it past the rows whose middle it passes, and saves where it's let go", async () => {
      vi.mocked(fetch).mockResolvedValue(Response.json({ favorites: { rooms: ["random", "design", "general"], version: 4 } }));
      const { onSelect, onStarred } = renderSidebar({ rooms: team, favorites: stars });

      hold("general");
      expect(status()).toHaveTextContent("Moving general. Release to save, or press Escape to cancel.");
      expect(row("general")).toHaveClass("cursor-grabbing", "bg-background!", "shadow-[0_4px_14px_var(--color-drag-shadow)]", "outline");
      expect(row("general").parentElement).toHaveClass("select-none");

      // Below the middle of design's row, the third, is after every star but never past the unstarred rows.
      dragTo(3 * 36 + 30);
      expect(listed()).toEqual(["#random", "#design", "#general", "#ops"]);
      fireEvent.pointerUp(window);
      expect(row("general")).not.toHaveClass("cursor-grabbing");
      expect(row("general")).toHaveFocus();
      expect(status()).toHaveTextContent("Saving room order…");
      // Letting go doesn't open the room.
      fireEvent.click(row("general"));
      expect(onSelect).not.toHaveBeenCalled();

      await act(async () => {});
      expect(sent()).toEqual([["/api/sidebar/order", "PUT", { roomIds: ["random", "design", "general"] }]]);
      expect(onStarred).toHaveBeenCalledWith({ rooms: ["random", "design", "general"], version: 4 });
      act(() => vi.advanceTimersByTime(500));
      fireEvent.click(row("general"));
      expect(onSelect).toHaveBeenCalledWith("general");
    });

    it("saves where a row is let go without a starred room that went meanwhile, deleted or no longer theirs", async () => {
      vi.mocked(fetch).mockResolvedValue(Response.json({ favorites: { rooms: ["design", "general"], version: 4 } }));
      const { rerender } = renderSidebar({ rooms: team, favorites: stars });
      hold("design");
      dragTo(0);
      // The list drops a room that's gone, and its star, with no news that the stars changed.
      rerender({ rooms: team.filter((room) => room.id !== "random"), favorites: { rooms: ["general", "design"], version: 3 } });
      expect(row("design")).toHaveClass("cursor-grabbing");

      fireEvent.pointerUp(window);
      await act(async () => {});
      expect(sent()).toEqual([["/api/sidebar/order", "PUT", { roomIds: ["design", "general"] }]]);
    });

    it("puts a dragged row back on Escape wherever the focus is, saving nothing", () => {
      renderSidebar({ rooms: team, favorites: stars });
      hold("design");
      dragTo(0);
      expect(listed()).toEqual(["#design", "#general", "#random", "#ops"]);

      // Safari leaves the focus where it was when a row is clicked, in the composer, say. Escape is
      // taken as it's pressed, so it closes nothing else, but only while a row is dragged.
      expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
      expect(listed()).toEqual(["#general", "#random", "#design", "#ops"]);
      expect(status()).toHaveTextContent("Room move canceled.");
      fireEvent.pointerUp(window);
      expect(fetch).not.toHaveBeenCalled();
      expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
    });

    it("ignores Alt and an arrow while a row is held, saving only where a dragged one is let go", async () => {
      vi.mocked(fetch).mockResolvedValue(Response.json({ favorites: { rooms: ["design", "general", "random"], version: 4 } }));
      renderSidebar({ rooms: team, favorites: stars });
      // Before the hold has lifted the row, and once it's dragged.
      fireEvent.pointerDown(row("design"), { pointerType: "mouse", button: 0, clientX: 20, clientY: 2 * 36 + 18 });
      fireEvent.keyDown(row("random"), { key: "ArrowUp", altKey: true });
      act(() => vi.advanceTimersByTime(400));
      dragTo(0);
      fireEvent.keyDown(row("random"), { key: "ArrowUp", altKey: true });
      expect(listed()).toEqual(["#design", "#general", "#random", "#ops"]);

      fireEvent.pointerUp(window);
      await act(async () => {});
      expect(sent()).toEqual([["/api/sidebar/order", "PUT", { roomIds: ["design", "general", "random"] }]]);
    });

    it("lets go of a row that moves 8px before the hold ends, a click, an unstarred row, and a lone starred one", () => {
      const { onSelect, rerender } = renderSidebar({ rooms: team, favorites: stars });
      fireEvent.pointerDown(row("general"), { pointerType: "mouse", button: 0, clientX: 20, clientY: 18 });
      fireEvent.pointerMove(window, { pointerType: "mouse", clientX: 20, clientY: 27 });
      act(() => vi.advanceTimersByTime(400));
      expect(status()).toBeEmptyDOMElement();

      fireEvent.pointerDown(row("general"), { pointerType: "mouse", button: 0, clientX: 20, clientY: 18 });
      fireEvent.pointerUp(window);
      fireEvent.click(row("general"));
      expect(onSelect).toHaveBeenCalledWith("general");
      act(() => vi.advanceTimersByTime(400));
      expect(status()).toBeEmptyDOMElement();

      hold("ops");
      expect(status()).toBeEmptyDOMElement();
      rerender({ favorites: { rooms: ["general"], version: 4 } });
      hold("general");
      expect(status()).toBeEmptyDOMElement();
    });

    it("says on screen when an order can't be saved, putting the stars back as they were", async () => {
      vi.mocked(fetch).mockResolvedValue(Response.json({ error: "Those aren't the rooms you've starred" }, { status: 403 }));
      renderSidebar({ rooms: team, favorites: stars });
      hold("design");
      dragTo(0);
      fireEvent.pointerUp(window);
      expect(listed()).toEqual(["#design", "#general", "#random", "#ops"]);

      await act(async () => {});
      expect(listed()).toEqual(["#general", "#random", "#design", "#ops"]);
      expect(status()).toHaveTextContent("Couldn’t save room order. Please try again.");
      expect(status()).toHaveClass("mx-[9px]", "my-1", "text-xs", "leading-normal", "text-negative", "wrap-anywhere");
      expect(status()).not.toHaveClass("sr-only");
    });

    it("signs out when the session has expired", async () => {
      vi.mocked(fetch).mockResolvedValue(Response.json({ error: "Not signed in" }, { status: 401 }));
      const { onSessionChanged } = renderSidebar({ rooms: team, favorites: stars });
      hold("design");
      dragTo(0);
      fireEvent.pointerUp(window);
      await act(async () => {});
      expect(onSessionChanged).toHaveBeenCalledWith(null);
    });

    it("drags with a finger held 400ms, which until then scrolls the list as usual", () => {
      renderSidebar({ rooms: team, favorites: stars });
      const touchmove = () => fireEvent.touchMove(window, { touches: [{ clientX: 20, clientY: 0 }] });
      fireEvent.touchStart(row("design"), { touches: [{ clientX: 20, clientY: 2 * 36 + 18 }] });
      // A tap goes to the row as usual, and a pointer's events from the finger change nothing.
      fireEvent.pointerDown(row("design"), { pointerType: "touch", button: 0, clientX: 20, clientY: 2 * 36 + 18 });
      act(() => vi.advanceTimersByTime(400));
      expect(status()).toHaveTextContent("Moving design.");
      expect(touchmove()).toBe(false); // prevented, so the page doesn't scroll
      expect(listed()).toEqual(["#design", "#general", "#random", "#ops"]);
      fireEvent.touchCancel(window);
      expect(listed()).toEqual(["#general", "#random", "#design", "#ops"]);
      expect(status()).toHaveTextContent("Room move canceled.");
    });
  });
});

describe("Background sidebar reloads keep your place", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch");
  });
  afterEach(() => vi.useRealTimers());

  it("keeps a drag going through a reload of the list, but ends it when the stars have changed elsewhere", () => {
    const stars: Favorites = { rooms: ["general", "random"], version: 2 };
    const more: SidebarRoom[] = [...rooms, { id: "design", name: "design", kind: "open", icon: null, unread: true, involvement: "mentions" }];
    const { rerender } = renderSidebar({ favorites: stars });
    fireEvent.pointerDown(row("random"), { pointerType: "mouse", button: 0, clientX: 20, clientY: 54 });
    act(() => vi.advanceTimersByTime(400));
    expect(screen.getByRole("status")).toHaveTextContent("Moving random.");

    rerender({ rooms: more, favorites: { ...stars } });
    expect(row("random")).toHaveClass("cursor-grabbing");
    rerender({ rooms: more, favorites: { rooms: ["random"], version: 3 } });
    expect(row("random")).not.toHaveClass("cursor-grabbing");
    expect(screen.getByRole("status")).toHaveTextContent("Room move canceled.");
    fireEvent.pointerUp(window);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Group DMs and DM names", () => {
  it("names the others in each DM, or you in your DM with yourself, saying whom it's with to screen readers", () => {
    renderSidebar({ rooms: [...rooms, direct("d1", [ada!, grace!], false, at(3)), direct("d2", [ada!, grace!, linus!], false, at(2)), direct("d3", [ada!], false, at(1))] });
    expect(directRows().map((row) => [row.textContent, row.getAttribute("href")])).toEqual([
      ["Direct message with Grace", "/rooms/d1"],
      ["Direct message with Grace, Linus", "/rooms/d2"],
      ["Direct message with Ada (you)", "/rooms/d3"],
    ]);
    expect(directRows()[1]).toHaveAccessibleName("Direct message with Grace, Linus");
    expect(listed()).toEqual(["#general", "#random"]);
  });

  it("shows the other person's avatar at 20px, or up to four of a group's at 12px, which keep the row 28px tall, and at 24px or 14px for fingers", () => {
    renderSidebar({ rooms: [direct("d1", [ada!, grace!], false, at(2)), direct("d2", [ada!, grace!, linus!, alan!, edsger!, barbara!], false, at(1))] });
    const [one, group] = directRows();
    expect([...one!.querySelectorAll("img")]).toHaveLength(1);
    expect(one!.querySelector("img")).toHaveClass("size-5", "touch:size-6");
    const faces = [...group!.querySelectorAll("img")];
    expect(faces).toHaveLength(4);
    // Each round at its full size, in columns sized to them, which the grid centers on the single avatar's 20px.
    for (const face of faces) expect(face).toHaveClass("size-3", "max-w-none", "touch:size-3.5");
    expect(faces[0]!.parentElement).toHaveAttribute("aria-hidden", "true");
    expect(faces[0]!.parentElement).toHaveClass("size-5", "touch:size-6", "grid-cols-[repeat(2,min-content)]", "place-content-center");
  });

  it("names people as the people directory lists them now, which follows a rename", () => {
    const renamed: DirectoryUser = { ...grace!, name: "Grace Hopper", bio: null, role: "member", status: "active", avatarUrl: "/users/u2/avatar" };
    render(
      <PeopleContext value={new Map([[renamed.id, renamed]])}>
        <Sidebar
          {...{ workspaceName: "Ember", meId: ada!.id, loaded: true, favorites: unstarred, sharedOrder: [], sections: [], huddles: {}, onHuddles: false, currentRoomId: null, unreadOnly: false }}
          {...{ agents: 0, agentsOpen: false, onSelect: vi.fn(), onNewDirect: vi.fn(), onOpenAgents: vi.fn(), onStarred: vi.fn(), onSessionChanged: vi.fn() }}
          rooms={[direct("d1", [ada!, grace!])]}
        />
      </PeopleContext>,
    );
    expect(directRows()[0]).toHaveAccessibleName("Direct message with Grace Hopper");
  });

  it("badges a DM with @ember alone as an agent's after its name, but not a group DM it's in", () => {
    const ember: User = { id: "ember", name: "Ember" };
    renderSidebar({ rooms: [direct("d1", [ada!, ember], false, at(2)), direct("d2", [ada!, ember, grace!], false, at(1))] });
    const [alone, group] = directRows();
    expect(alone).toHaveAccessibleName("Direct message with Ember Agent");
    expect(within(alone!).getByText("Agent")).toHaveAttribute("data-slot", "badge");
    expect(group).toHaveAccessibleName("Direct message with Ember, Grace");
  });

  it("badges a DM with any agent alone, as the people directory lists it, but not one with another bot", () => {
    const recap = agent("u8", "Recap");
    const bot: DirectoryUser = { id: "u9", name: "Build Bot", bio: null, role: "bot", status: "active", avatarUrl: "/users/u9/avatar" };
    renderSidebar({ rooms: [direct("d1", [ada!, recap], false, at(2)), direct("d2", [ada!, bot], false, at(1))] }, EMBER, [recap, bot]);
    const [withAgent, withBot] = directRows();
    expect(withAgent).toHaveAccessibleName("Direct message with Recap Agent");
    expect(within(withAgent!).getByText("Agent")).toHaveAttribute("data-slot", "badge");
    expect(withBot).toHaveAccessibleName("Direct message with Build Bot");
  });
});

describe("Conversations sidebar", () => {
  it("lists DMs under DMs, marks the one you're in, and opens one in place", async () => {
    const { onSelect } = renderSidebar({ rooms: [direct("d1", [ada!, grace!], false, at(2)), ...rooms, direct("d2", [ada!, linus!], false, at(1))], currentRoomId: "d2" });
    expect(directRows().map((row) => row.getAttribute("aria-current"))).toEqual([null, "page"]);
    await userEvent.click(directRows()[0]!);
    expect(onSelect).toHaveBeenCalledWith("d1");
    expect(fireEvent.click(directRows()[0]!, { metaKey: true })).toBe(true);
    expect(onSelect).toHaveBeenCalledOnce();
  });
});

describe("Conversations sidebar", () => {
  it("says it found no conversations once the list has come with nothing in it", () => {
    const { rerender } = renderSidebar({ rooms: [], loaded: false });
    expect(screen.queryByText("No conversations found.")).not.toBeInTheDocument();
    rerender({ loaded: true });
    expect(screen.getByText("No conversations found.")).toHaveClass("text-[13px]", "text-muted-foreground");
    rerender({ rooms: [direct("d1", [ada!, grace!])] });
    expect(screen.queryByText("No conversations found.")).not.toBeInTheDocument();
  });
});

describe("DM order", () => {
  it("lists DMs by their latest message, or when they started until one comes, latest first", () => {
    const listing = (d1: string) => [direct("d1", [ada!, grace!], false, d1), direct("d2", [ada!, linus!], false, at(3)), ...rooms, direct("d3", [ada!, alan!], false, at(2))];
    const { rerender } = renderSidebar({ rooms: listing(at(1)) });
    expect(directRows().map((row) => row.getAttribute("href"))).toEqual(["/rooms/d2", "/rooms/d3", "/rooms/d1"]);
    rerender({ rooms: listing(at(4)) });
    expect(directRows().map((row) => row.getAttribute("href"))).toEqual(["/rooms/d1", "/rooms/d2", "/rooms/d3"]);
  });
});

describe("DMs", () => {
  it("lists only the DMs you're in, with nobody else to start one with, however many people there are", () => {
    renderSidebar({ rooms: [...rooms, direct("d1", [ada!, grace!])] }, EMBER, [linus!, alan!].map((person) => ({ ...person, bio: null, role: "member", status: "active", avatarUrl: `/users/${person.id}/avatar` })));
    const dms = screen.getByRole("region", { name: "DMs" });
    expect(within(dms).getAllByRole("link").map((link) => link.getAttribute("aria-label") ?? link.textContent)).toEqual(["New direct message", "Direct message with Grace"]);
    expect(within(dms).queryAllByRole("button")).toEqual([]);
  });
});

describe("New direct message dialog", () => {
  it("opens New direct message in place from the DMs heading's link, which a click with a modifier key leaves to the browser", async () => {
    const { onNewDirect } = renderSidebar();
    const link = within(screen.getByRole("region", { name: "DMs" })).getByRole("link", { name: "New direct message" });
    expect(link).toHaveAttribute("href", "/rooms/directs/new");
    expect(link).toHaveAttribute("title", "New direct message");
    await userEvent.click(link);
    expect(onNewDirect).toHaveBeenCalledExactlyOnceWith(link);
    expect(fireEvent.click(link, { shiftKey: true })).toBe(true);
    expect(onNewDirect).toHaveBeenCalledOnce();
  });
});

describe("Unread rooms", () => {
  it("makes an unread DM's row bold, with a dot, and says so to screen readers, unless the tab shows it", () => {
    const { rerender } = renderSidebar({ rooms: [direct("d1", [ada!, grace!], true, at(2)), direct("d2", [ada!, linus!], false, at(1))] });
    const [unread, read] = directRows();
    expect(unread).toHaveClass("font-[650]");
    expect(unread).toHaveAccessibleDescription("Unread");
    expect(unread!.lastElementChild).toHaveClass("size-[7px]", "rounded-full", "bg-foreground");
    expect(read).not.toHaveClass("font-[650]");
    expect(read).toHaveAccessibleDescription("");

    rerender({ currentRoomId: "d1" });
    expect(directRows()[0]).not.toHaveClass("font-[650]");
    expect(directRows()[0]).toHaveAccessibleDescription("");
  });
});

describe("Unread rooms", () => {
  it("counts the messages that have come in an unread DM on a pill in place of its dot, past 99 as 99+, saying how many to screen readers", () => {
    const counted = (room: SidebarRoom, unreadCount: number): SidebarRoom => ({ ...room, unreadCount });
    renderSidebar({ rooms: [counted(direct("d1", [ada!, grace!], true, at(3)), 1), counted(direct("d2", [ada!, linus!], true, at(2)), 120), direct("d3", [ada!, alan!], true, at(1))] });
    const [one, many, uncounted] = directRows();
    expect(within(one!).getByText("1")).toHaveClass("rounded-full", "bg-badge", "text-badge-foreground", "tabular-nums");
    expect(one).toHaveClass("font-[650]");
    expect(one).toHaveAccessibleDescription("1 unread message");
    expect(within(many!).getByText("99+")).toHaveClass("rounded-full");
    expect(many).toHaveAccessibleDescription("120 unread messages");
    // A DM marked before it counted shows the dot.
    expect(uncounted!.lastElementChild).toHaveClass("size-[7px]", "rounded-full", "bg-foreground");
    expect(uncounted).toHaveAccessibleDescription("Unread");
  });
});

describe("Who's active", () => {
  /** What the dot at each DM row's avatar says of the person in it, top to bottom, or null for none. */
  const presences = () => directRows().map((row) => row.querySelector("[data-presence]")?.getAttribute("data-presence") ?? null);

  it("marks the other person in a DM with a green dot at their avatar's corner while they're active, or a ring while they're away, saying which to screen readers", () => {
    renderSidebar({ rooms: [direct("d1", [ada!, grace!], false, at(2)), direct("d2", [ada!, linus!], true, at(1))] }, EMBER, [], [grace!.id]);
    const [withGrace, withLinus] = directRows();
    expect(presences()).toEqual(["active", "away"]);
    expect(withGrace!.querySelector("[data-presence]")).toHaveClass("absolute", "rounded-full", "bg-positive", "ring-2", "ring-surface");
    expect(withGrace!.querySelector("[data-presence]")!.parentElement!.firstElementChild).toHaveClass("size-5");
    expect(withGrace).toHaveAccessibleDescription("Active");
    expect(withLinus!.querySelector("[data-presence]")).toHaveClass("border-muted-foreground", "bg-surface", "ring-surface");
    expect(withLinus).toHaveAccessibleDescription("Away Unread");
  });

  it("follows who's active as the workspace socket says, marking nobody until it has", () => {
    const { hearActive } = renderSidebar({ rooms: [direct("d1", [ada!, grace!])] });
    expect(presences()).toEqual([null]);
    expect(directRows()[0]).toHaveAccessibleDescription("");
    hearActive([grace!.id]);
    expect(presences()).toEqual(["active"]);
    hearActive([]);
    expect(presences()).toEqual(["away"]);
  });

  it("marks someone who has paused their notifications with a half-moon in place of their dot, green while they're active, until the pause ends", () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const until = new Date(Date.now() + 60_000).toISOString();
    const listed = (person: User, pausedUntil?: string): DirectoryUser => ({ ...person, bio: null, role: "member", status: "active", avatarUrl: `/users/${person.id}/avatar`, ...(pausedUntil && { pausedUntil }) });
    const listing = [direct("d1", [ada!, grace!], false, at(3)), direct("d2", [ada!, linus!], false, at(2)), direct("d3", [ada!, alan!], false, at(1))];
    renderSidebar({ rooms: listing }, EMBER, [listed(grace!, until), listed(linus!, until), listed(alan!)], [grace!.id]);
    const [withGrace, withLinus, withAlan] = directRows();
    const moon = (row: HTMLElement) => row.querySelector("[data-paused] svg");
    expect(presences()).toEqual([null, null, "away"]);
    expect(moon(withGrace!)).toHaveClass("iconoir-half-moon", "text-positive");
    expect(withGrace!.querySelector("[data-paused]")).toHaveClass("absolute", "rounded-full", "bg-surface", "ring-2", "ring-surface");
    expect(withGrace).toHaveAccessibleDescription("Active, notifications paused");
    expect(moon(withLinus!)).toHaveClass("text-muted-foreground");
    expect(withLinus).toHaveAccessibleDescription("Away, notifications paused");
    expect(moon(withAlan!)).toBeNull();

    act(() => vi.advanceTimersByTime(60_000));
    expect(presences()).toEqual(["active", "away", "away"]);
    expect(moon(withGrace!)).toBeNull();
    expect(withGrace).toHaveAccessibleDescription("Active");
    vi.useRealTimers();
  });

  it("marks nobody in a group DM, or in a DM with an AI agent or a bot, which have no presence", () => {
    const recap = agent("u8", "Recap");
    const bot: DirectoryUser = { id: "u9", name: "Build Bot", bio: null, role: "bot", status: "active", avatarUrl: "/users/u9/avatar" };
    const listing = [direct("d1", [ada!, grace!, linus!], false, at(3)), direct("d2", [ada!, recap], false, at(2)), direct("d3", [ada!, bot], false, at(1))];
    renderSidebar({ rooms: listing }, EMBER, [recap, bot], [grace!.id, linus!.id, recap.id, bot.id]);
    expect(presences()).toEqual([null, null, null]);
  });
});

describe("Welcome someone who joins", () => {
  /** A DM started as `newcomer` joined, at noon, last active `activeAt`. */
  const welcome = (id: string, members: User[], newcomer: User, activeAt = at(0)): SidebarRoom => ({ ...direct(id, members, false, activeAt), joined: { userId: newcomer.id, at: at(0) } });

  it("lists the DM that welcomed you once a message comes in it, or while it's open, but the one you're welcoming someone in at once", () => {
    const { rerender } = renderSidebar({ rooms: [welcome("d1", [ada!, grace!], ada!), welcome("d2", [ada!, linus!], linus!)] });
    expect(directRows().map((row) => row.getAttribute("href"))).toEqual(["/rooms/d2"]);
    rerender({ currentRoomId: "d1" });
    expect(directRows().map((row) => row.getAttribute("href"))).toEqual(["/rooms/d2", "/rooms/d1"]);
    rerender({ currentRoomId: null, rooms: [welcome("d1", [ada!, grace!], ada!, at(5)), welcome("d2", [ada!, linus!], linus!)] });
    expect(directRows().map((row) => row.getAttribute("href"))).toEqual(["/rooms/d1", "/rooms/d2"]);
  });

  it("lists the DM that welcomed you while a huddle is going on in it, as someone in it invites you into the huddle", () => {
    const { rerender } = renderSidebar({ rooms: [welcome("d1", [ada!, grace!], ada!)], huddles: { d1: { startedAt: at(0), userIds: [grace!.id] } } });
    expect(directRows().map((row) => row.getAttribute("href"))).toEqual(["/rooms/d1"]);
    rerender({ huddles: {} });
    expect(directRows()).toEqual([]);
  });
});

describe("Activity filter", () => {
  it("shows only the DMs marked unread, and says everything's read only once no room or DM is", () => {
    const { rerender } = renderSidebar({ rooms: [...rooms, direct("d1", [ada!, grace!], true), direct("d2", [ada!, linus!])], unreadOnly: true });
    expect(listed()).toEqual([]);
    expect(directRows().map((row) => row.getAttribute("href"))).toEqual(["/rooms/d1"]);
    expect(screen.queryByText("You’re all caught up. No unread conversations.")).not.toBeInTheDocument();

    rerender({ currentRoomId: "d1" });
    expect(directRows()).toEqual([]);
    expect(screen.getByText("You’re all caught up. No unread conversations.")).toBeInTheDocument();
  });
});

describe("Available Agents", () => {
  const row = () => screen.queryByRole("button", { name: /^Available Agents/ });

  it("says how many AI agents there are to ask, under the DMs, and opens the list of them from its row", async () => {
    const { onOpenAgents, rerender } = renderSidebar({ rooms: [...rooms, direct("d1", [ada!, grace!])], agents: 6 });
    expect(row()).toHaveAccessibleName("Available Agents, 6 to ask");
    expect(within(screen.getByRole("region", { name: "Agents" })).getByText("6")).toHaveAttribute("aria-hidden", "true");
    expect(row()).toHaveAttribute("aria-haspopup", "dialog");
    expect(row()).toHaveAttribute("aria-expanded", "false");
    // After the DMs.
    expect(screen.getByRole("region", { name: "DMs" }).compareDocumentPosition(row()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await userEvent.click(row()!);
    expect(onOpenAgents).toHaveBeenCalledExactlyOnceWith(row());
    rerender({ agents: 6, agentsOpen: true });
    expect(row()).toHaveAttribute("aria-expanded", "true");
  });

  it("isn't there while there are none to ask, as while Ember AI is off, nor while Activity shows only what's unread", () => {
    const { rerender } = renderSidebar();
    expect(row()).toBeNull();
    rerender({ agents: 2, unreadOnly: true });
    expect(row()).toBeNull();
    rerender({ agents: 2 });
    expect(row()).toHaveAccessibleName("Available Agents, 2 to ask");
  });
});

describe("Mute a room", () => {
  /** The classes that dim a muted row's name, but under the pointer and while it's open. */
  const DIMMED = ["text-muted-foreground", "hover:text-foreground", "aria-[current=page]:text-foreground"];
  const muted = <T extends SidebarRoom>(listed: T): T => ({ ...listed, involvement: "nothing" });

  afterEach(() => localStorage.clear());

  it("dims the row of a room you've muted, never bold, with no dot for its messages, saying so to screen readers", () => {
    renderSidebar({ rooms: [muted({ ...rooms[0]!, unread: true }), rooms[1]!] });
    const [general, random] = rows();
    expect(general).toHaveClass(...DIMMED);
    expect(general).not.toHaveClass("text-foreground", "font-[650]");
    expect(general).toHaveAccessibleDescription(`Muted ${HELP}`);
    expect(general!.querySelector(".rounded-full")).toBeNull();

    expect(random).toHaveClass("text-foreground");
    expect(random).not.toHaveClass("text-muted-foreground");
  });

  it("counts the mentions of you in a room you've muted, as Slack still badges them, leaving its row dimmed and not bold", () => {
    renderSidebar({ rooms: [muted({ ...rooms[0]!, unread: true, mentionCount: 2 }), rooms[1]!] });
    const general = rows()[0]!;
    expect(general).toHaveClass(...DIMMED);
    expect(general).not.toHaveClass("font-[650]");
    expect(within(general).getByText("2")).toHaveClass("rounded-full", "bg-mention", "text-mention-foreground");
    expect(general).toHaveAccessibleDescription(`Unread 2 mentions Muted ${HELP}`);
  });

  it("shows a room you've muted in Activity, and in a folded section, only once a message mentions you", () => {
    localStorage.setItem(FOLDED_SECTIONS_KEY, JSON.stringify(["s1"]));
    const sections = [{ id: "s1", name: "Product", roomIds: ["design"] }];
    const quiet = muted({ id: "design", name: "design", kind: "open" as const, icon: null, unread: true, involvement: "mentions" as const });
    const unmentioned = [muted({ ...rooms[0]!, unread: true }), rooms[1]!, quiet];
    const mentioned = [muted({ ...rooms[0]!, unread: true }), rooms[1]!, { ...quiet, mentionCount: 1 }];
    // The rows by their rooms' ids, since a count's words are part of a row's text.
    const shown = () => rows().map((row) => row.dataset.roomId);
    const { rerender } = renderSidebar({ rooms: unmentioned, sections });
    expect(shown()).toEqual(["general", "random"]);
    rerender({ unreadOnly: true });
    expect(shown()).toEqual([]);
    expect(screen.getByText("You’re all caught up. No unread conversations.")).toBeInTheDocument();

    rerender({ rooms: mentioned });
    expect(shown()).toEqual(["general", "random", "design"]);
    rerender({ rooms: mentioned, unreadOnly: true });
    expect(shown()).toEqual(["design"]);
  });

  it("dims the row of a DM you've muted, its avatars too, never bold, still counting its messages, as Slack badges a muted DM", () => {
    const quiet: SidebarRoom = { ...muted(direct("d1", [ada!, grace!], true, at(2))), unreadCount: 2 };
    renderSidebar({ rooms: [quiet, muted(direct("d2", [ada!, grace!, linus!], false, at(1))), direct("d3", [ada!, alan!])] });
    const [one, group, other] = directRows();
    expect(one).toHaveClass(...DIMMED);
    expect(one).not.toHaveClass("font-[650]");
    expect(within(one!).getByText("2")).toHaveClass("rounded-full", "bg-badge");
    expect(one).toHaveAccessibleDescription("2 unread messages Muted");
    expect(one!.querySelector("img")!.parentElement).toHaveClass("opacity-50", "group-hover:opacity-100", "group-aria-[current=page]:opacity-100");
    expect(group!.querySelector("img")!.parentElement).toHaveClass("grid-cols-[repeat(2,min-content)]", "opacity-50");
    expect(group).toHaveAccessibleDescription("Muted");

    expect(other).not.toHaveClass("text-muted-foreground");
    expect(other!.querySelector("img")!.parentElement).not.toHaveClass("opacity-50");
  });
});

describe("Hide a room", () => {
  it("leaves out the rooms and DMs you've hidden, even the one open", () => {
    const hidden = { id: "design", name: "design", kind: "open" as const, icon: null, unread: true, involvement: "invisible" as const };
    const hiddenDirect: SidebarRoom = { ...direct("d2", [ada!, linus!], true), involvement: "invisible" };
    renderSidebar({ rooms: [...rooms, hidden, direct("d1", [ada!, grace!]), hiddenDirect], currentRoomId: "design" });
    expect(listed()).toEqual(["#general", "#random"]);
    expect(directRows().map((row) => row.textContent)).toEqual(["Direct message with Grace"]);
  });
});
