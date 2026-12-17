import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ASSISTANT_ID, CloseCode, startingInvolvement, type Account, type Bot, type DirectoryUser, type DirectRoom, type Me, type Message, type Room, type RoomId, type RoomSettings, type SharedRoom, type SidebarRoom, type TimelinePage, type WorkspaceServerFrame, type WorkspaceSettings } from "@ember/protocol";
import type { AgentSettings, AvailableAgent } from "@ember/protocol/agents";
import { THINKING_LEVELS, type AssistantSettings } from "@ember/protocol/assistant";
import { ALL_HANG_SOUNDS, CAMERAS_OFF, SCREENS_OFF, type HangSoundsChanged, type PastHang } from "@ember/protocol/hangs";
import { FlashProvider } from "@/components/flash";
import { AccountContext } from "@/hooks/use-account";
import { SHIPPED_MODELS } from "@/hooks/use-offered-models";
import { PushContext } from "@/hooks/use-push";
import { navigate } from "@/hooks/use-route";
import { joinHang } from "@/lib/hang";
import { INVITATION_RINGS_MS } from "@/lib/hang-invitations";
import { ringForHang } from "@/lib/hang-ring";
import { endHang, heardSounds, joinedHang, showHang, tellOfHang, type HangControls } from "@/lib/hang-store";
import { loadPage } from "@/lib/page";
import { badgeTheApp } from "@/test-badge";
import { inTheDesktopApp } from "@/test-desktop-app";
import { PUSH_ON } from "@/test-push";
import { startedWithout } from "./new-direct-dialog";
import { Workspace, loadPageAhead } from "./workspace";

vi.mock("@/lib/page", () => ({ loadPage: vi.fn() }));
// A hang's own tests join one. Here joining shows the tab as in the hang, as a test has it.
vi.mock("@/lib/hang", () => ({ joinHang: vi.fn() }));
// An invitation's ring has its own tests. Here the tests say whether the page rang.
vi.mock("@/lib/hang-ring", () => ({ ringForHang: vi.fn(() => () => {}) }));

const ada: Me = { id: "u1", name: "Ada", administrator: false };
const rooms: SharedRoom[] = [
  { id: "general", name: "general", kind: "open", icon: null },
  { id: "random", name: "random", kind: "open", icon: null },
];
/** When a message came that marks a room unread. */
const NOON = "2026-10-15T12:00:00.000Z";
/** Ada's DM with Grace. */
const withGrace: DirectRoom = { id: "d1", kind: "direct", members: [{ id: ada.id, name: ada.name }, { id: "u2", name: "Grace" }], activeAt: "2026-10-15T12:00:00.000Z" };
/** Her DM with herself, and the one with @ember, the AI assistant: neither has anyone to hang with. */
const withHerself: DirectRoom = { id: "d0", kind: "direct", members: [{ id: ada.id, name: ada.name }], activeAt: "2026-10-15T12:00:00.000Z" };
const withEmber: DirectRoom = { id: "d9", kind: "direct", members: [{ id: ada.id, name: ada.name }, { id: ASSISTANT_ID, name: "Ember" }], activeAt: "2026-10-15T12:00:00.000Z" };
/**
 * The sidebar's list of `listed`, read and at the level each starts at unless it says otherwise, with the
 * rooms starred in `favorites`, and the ones the shared order ranks in `sharedOrder`.
 */
const roomList = (listed: Room[], favorites: RoomId[] = [], sharedOrder: RoomId[] = []) => ({
  rooms: listed.map((room) => ({ unread: false, involvement: startingInvolvement(room), ...room })),
  favorites: { rooms: favorites, version: 0 },
  sharedOrder,
  invitation: null,
  huddles: {},
  blocks: { userIds: [], version: 0 },
});
const generalSettings: RoomSettings = { room: rooms[0]!, canAdminister: true, canChangeHuddles: true, canChangeChannelMentions: true, people: [{ ...ada, member: true }], section: null, sections: [] };
const workspaceSettings: WorkspaceSettings = {
  account: { name: "Analytical Engines", tagline: "", hideTranslationButtons: true, customStyles: "", restrictRoomCreation: false, restrictChannelMentions: false, restrictEveryoneMention: false, warnBeforeNotifying: true, joinMessages: true, logo: null, customDomain: null, joinLink: true, openSignUp: false, memberfulJoin: false, memberfulSignIn: false, ssoJoin: false, ssoSignIn: false, emailDomainSignUp: false, emailDomains: [], navigationIcons: {}, huddles: false, huddleCameras: true, huddleScreens: true, huddleVideo: "hd", theme: "ember" },
  joinCode: "aB3d-Ef5h-iJ7k",
  canAdminister: false,
  memberfulSite: null,
  memberfulWebhooks: false,
  sso: null,
  memberfulKeys: null,
  memberfulSiteKept: null,
  turnstile: null,
  assistant: null,
  huddles: null,
  outsideAi: false,
  cloudflareAccountId: null,
  email: { provider: "cloudflare", resendKey: null, cloudflare: true, from: null },
  invitations: [],
  emailDomains: [],
  blockedWords: [],
  addresses: { deployed: null, others: [] },
};

/**
 * Answers each request as `responses` says, by its method and path, such as "POST /api/rooms", with
 * the workspace's settings for "GET /api/account", nobody for "GET /api/users", no reports for
 * "GET /api/reports", and the room list for anything else.
 */
function serve(responses: Record<string, () => Response | Promise<Response>> = {}) {
  const answers: typeof responses = {
    "GET /api/account": () => Response.json(workspaceSettings),
    "GET /api/users": () => Response.json({ users: [] }),
    "GET /api/reports": () => Response.json({ open: [], handled: [] }),
    ...responses,
  };
  vi.mocked(fetch).mockImplementation(async (input, init) => (answers[`${init?.method ?? "GET"} ${String(input)}`] ?? (() => Response.json(roomList(rooms))))());
}

/** A socket that never connects: these tests are about the layout around the room. */
class QuietSocket {
  static readonly OPEN = 1;
  readyState = 0;
  send() {}
  close() {}
}

/** Sockets that every room lets Ada into, with nothing said yet, so its composer loads its editor. */
class OpenRoomSocket extends QuietSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(url: string) {
    super();
    if (!url.includes("/api/rooms/")) return;
    setTimeout(() => {
      this.readyState = QuietSocket.OPEN;
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ type: "welcome", you: ada, messages: [], present: [ada], hasMore: false }) });
    });
  }
}

/**
 * Sockets that `roomId`'s room closes as soon as they open, as it does for a room that's gone for this
 * person, after welcoming them with `messages` if there are any, as a room that goes while it's open does.
 */
function goneRoom(roomId: string, messages: Message[] = []) {
  return class extends QuietSocket {
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    constructor(url: string) {
      super();
      if (!url.includes(`/api/rooms/${roomId}/socket`)) return;
      setTimeout(() => {
        this.onopen?.();
        if (messages.length > 0) this.onmessage?.({ data: JSON.stringify({ type: "welcome", you: ada, messages, present: [ada], hasMore: false }) });
        this.onclose?.({ code: CloseCode.NotFound });
      });
    }
  };
}

/** The workspace socket, which welcomes Ada, then brings what a test has it bring. */
class WorkspaceSocket extends QuietSocket {
  static last: WorkspaceSocket | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(url: string) {
    super();
    if (!url.includes("/api/socket")) return;
    WorkspaceSocket.last = this;
    setTimeout(() => {
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ type: "welcome", you: ada }) });
    });
  }
}

/** The workspace at `path`, for `me`, in a workspace that's as one is before first run unless `account` says how it is. */
function showWorkspace(path = "/", me = ada, account?: Account, { emailConfigured = true }: { emailConfigured?: boolean } = {}) {
  const [onAccountChanged, onSignOut, onSessionChanged] = [vi.fn(), vi.fn(), vi.fn()];
  history.replaceState(null, "", path);
  const workspace = (
    <Workspace
      me={me}
      workspaceName="Analytical Engines"
      emailConfigured={emailConfigured}
      onAccountChanged={onAccountChanged}
      onSignOut={onSignOut}
      onDeleteAccount={vi.fn()}
      onSessionChanged={onSessionChanged}
    />
  );
  const page = (shown?: Account) => (
    <PushContext value={PUSH_ON}>
      <FlashProvider workspace>{shown ? <AccountContext value={shown}>{workspace}</AccountContext> : workspace}</FlashProvider>
    </PushContext>
  );
  const { unmount, rerender } = render(page(account));
  /** Shows the workspace as its account has become, where it was given one to begin with. */
  const showAccount = (changed: Account) => rerender(page(changed));
  return { onAccountChanged, onSignOut, onSessionChanged, unmount, showAccount, user: userEvent.setup() };
}

const roomHeading = () => screen.findByRole("heading", { level: 1 });
/** The rooms in the sidebar, in order. */
/** The sidebar's rooms by name, with a ★ after each starred one. */
const sidebarRooms = () =>
  within(within(screen.getByRole("complementary", { name: "Conversations" })).getByRole("region", { name: "Rooms" }))
    .getAllByRole("link")
    .map((link) => link.textContent!.replace(/^#/, "") + (within(link).queryByRole("img", { name: "Favorite" }) ? "★" : ""));
/** The top bar's search field. */
const topBarSearch = () => within(screen.getByRole("banner")).getByRole("button", { name: "Search Analytical Engines" });
/** The rail's links for the page shown, if any. */
const railCurrent = () =>
  within(screen.getByRole("navigation", { name: "Workspace" }))
    .queryAllByRole("link", { current: "page" })
    .map((link) => link.getAttribute("aria-label") ?? link.textContent);
/** How many times the room list was asked for. */
const roomListRequests = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === "/api/sidebar").length;
/** Community settings' heading for the section of workspace settings that's shown first. */
const communitySettings = () => screen.findByRole("heading", { level: 1, name: "Basic community settings" });

/** Has the workspace socket bring `frame`, once it has welcomed Ada and asked for her rooms again. */
async function workspaceSends(frame: WorkspaceServerFrame) {
  await waitFor(() => expect(roomListRequests()).toBe(2));
  act(() => WorkspaceSocket.last!.onmessage?.({ data: JSON.stringify(frame) }));
}

// The pages few visits need show at once here, as they do once they've loaded soon after the workspace
// shows. pages.test.tsx tests them loading.
beforeAll(() => loadPageAhead("/searches"));

beforeEach(() => {
  vi.stubGlobal("WebSocket", QuietSocket);
  vi.spyOn(globalThis, "fetch");
  serve();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  history.replaceState(null, "", "/");
});

describe("Open a room", () => {
  it("opens the room in the address, named in the tab", async () => {
    showWorkspace("/rooms/random");
    expect(await roomHeading()).toHaveTextContent("random");
    await waitFor(() => expect(document.title).toBe("random"));
  });

  it("goes home with an alert from a room you can't see, once the list, asked again, hasn't got it either", async () => {
    showWorkspace("/rooms/secret");
    expect(await screen.findByRole("alert")).toHaveTextContent("Room not found or inaccessible");
    expect(await roomHeading()).toHaveTextContent("general");
    expect(location.pathname).toBe("/rooms/general");
    expect(roomListRequests()).toBe(2);
  });

  it("opens a room made since the list came, which the list asked again has", async () => {
    const design: Room = { id: "design", name: "Design", kind: "open", icon: null };
    const lists = [roomList(rooms), roomList([...rooms, design])];
    serve({ "GET /api/sidebar": () => Response.json(lists.shift()) });
    showWorkspace("/rooms/design");
    expect(await roomHeading()).toHaveTextContent("Design");
    expect(sidebarRooms()).toEqual(["general", "random", "Design"]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("asks for the list again each time the address names a room it hasn't got", async () => {
    const { user } = showWorkspace("/rooms/secret");
    await screen.findByRole("alert");
    await roomHeading();
    act(() => navigate("/rooms/secret"));
    await waitFor(() => expect(roomListRequests()).toBe(3));
    expect(await roomHeading()).toHaveTextContent("general");
    // A room it has asks nothing.
    await user.click(within(screen.getByRole("region", { name: "Rooms" })).getByRole("link", { name: /random/ }));
    expect(await roomHeading()).toHaveTextContent("random");
    expect(roomListRequests()).toBe(3);
  });

  it("stays at a room's address, saying Ember can't be reached, when the list can't be asked for again", async () => {
    const answers = [() => Response.json(roomList(rooms)), () => Promise.reject(new TypeError("Failed to fetch"))];
    serve({ "GET /api/sidebar": () => answers.shift()!() });
    showWorkspace("/rooms/design");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't reach Ember. Check your connection and try again.");
    // In the page, where it stays while the page does, rather than in an alert that fades.
    expect(screen.getByRole("main")).toContainElement(alert);
    // For trying again, and with the header's way to the other rooms.
    expect(location.pathname).toBe("/rooms/design");
    expect(screen.getByRole("button", { name: "Open conversations" })).toBeInTheDocument();
  });

  it("asks for the list again when you try again, once it couldn't be asked for", async () => {
    const design: Room = { id: "design", name: "Design", kind: "open", icon: null };
    const answers = [() => Response.json(roomList(rooms)), () => Promise.reject(new TypeError("Failed to fetch")), () => Response.json(roomList([...rooms, design]))];
    serve({ "GET /api/sidebar": () => answers.shift()!() });
    const { user } = showWorkspace("/rooms/design");
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await roomHeading()).toHaveTextContent("Design");
    expect(roomListRequests()).toBe(3);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("asks for the list again only once the list it last asked for has come", async () => {
    const design: Room = { id: "design", name: "Design", kind: "open", icon: null };
    let answer = (_: Response) => {};
    const answers = [() => Response.json(roomList(rooms)), () => new Promise<Response>((resolve) => (answer = resolve)), () => Response.json(roomList([...rooms, design]))];
    serve({ "GET /api/sidebar": () => answers.shift()!() });
    showWorkspace("/rooms/secret");
    await waitFor(() => expect(roomListRequests()).toBe(2));
    act(() => navigate("/rooms/design"));
    // So an older list can't take the place of a newer one, losing changes made since it was asked for.
    expect(roomListRequests()).toBe(2);
    await act(async () => answer(Response.json(roomList(rooms))));
    expect(await roomHeading()).toHaveTextContent("Design");
    expect(roomListRequests()).toBe(3);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("Go back to the last room", () => {
  it("goes from / to the room visited last", async () => {
    showWorkspace("/rooms/random");
    await roomHeading();
    act(() => navigate("/"));
    expect(await roomHeading()).toHaveTextContent("random");
    expect(location.pathname).toBe("/rooms/random");
  });

  it("goes from / to the room you were put in first when you haven't visited one, which the sidebar lists first, whatever its name", async () => {
    const zebra: Room = { id: "zebra", name: "Zebra", kind: "closed", icon: null };
    serve({ "GET /api/sidebar": () => Response.json(roomList([zebra, ...rooms])) });
    showWorkspace("/");
    expect(await roomHeading()).toHaveTextContent("Zebra");
    expect(location.pathname).toBe("/rooms/zebra");
    expect(sidebarRooms()).toEqual(["Zebra", "general", "random"]);
  });

  it("says there are no rooms yet, with your name for screen readers, under Home", async () => {
    serve({ "GET /api/sidebar": () => Response.json(roomList([])) });
    showWorkspace("/");
    await waitFor(() => expect(document.title).toBe("No rooms yet"));
    expect(screen.getByRole("main")).toHaveTextContent("Ada");
    expect(screen.getByRole("main").querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(location.pathname).toBe("/");
    expect(railCurrent()).toEqual(["Ember home", "Home"]);
  });

  it("goes back from workspace settings to the room visited last, by way of a room's settings", async () => {
    serve({ "GET /api/rooms/general/settings": () => Response.json(generalSettings) });
    const { user } = showWorkspace("/rooms/random");
    await roomHeading();
    act(() => navigate("/rooms/opens/general/edit"));
    await screen.findByRole("textbox", { name: "Room name" });
    // To Rooms and permissions.
    await user.click(screen.getByRole("link", { name: "Go Back" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Room order and permissions" })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Go Back" }));
    expect(await roomHeading()).toHaveTextContent("random");
    expect(location.pathname).toBe("/rooms/random");
  });

  it("goes back home from workspace settings when you have no rooms", async () => {
    serve({ "GET /api/sidebar": () => Response.json(roomList([])) });
    showWorkspace("/account/edit");
    await waitFor(() => expect(screen.getByRole("link", { name: "Go Back" })).toHaveAttribute("href", "/"));
  });
});

describe("Room addresses", () => {
  it("goes from /rooms to the room made most recently", async () => {
    showWorkspace("/rooms");
    expect(await roomHeading()).toHaveTextContent("random");
    expect(location.pathname).toBe("/rooms/random");
  });

  it("passes over the DM that welcomed you, which waits for a message to be listed, going from /rooms", async () => {
    const welcome: DirectRoom = { ...withGrace, joined: { userId: ada.id, at: withGrace.activeAt } };
    serve({ "GET /api/sidebar": () => Response.json(roomList([...rooms, welcome])) });
    showWorkspace("/rooms");
    expect(await roomHeading()).toHaveTextContent("random");
    expect(location.pathname).toBe("/rooms/random");
  });

  it("goes from /rooms home when you have no rooms", async () => {
    serve({ "GET /api/sidebar": () => Response.json(roomList([])) });
    showWorkspace("/rooms");
    await waitFor(() => expect(location.pathname).toBe("/"));
    expect(document.title).toBe("No rooms yet");
  });

  it("goes from a room's address for its kind to the room's own, and remembers it", async () => {
    showWorkspace("/rooms/opens/random");
    expect(await roomHeading()).toHaveTextContent("random");
    expect(location.pathname).toBe("/rooms/random");
    act(() => navigate("/"));
    await waitFor(() => expect(location.pathname).toBe("/rooms/random"));
  });

  it("goes home with the alert from the address for a kind of room you can't see", async () => {
    showWorkspace("/rooms/closeds/secret");
    expect(await screen.findByRole("alert")).toHaveTextContent("Room not found or inaccessible");
    await waitFor(() => expect(location.pathname).toBe("/rooms/general"));
  });

  it("goes from a direct message's address to the room's own without looking, which then looks", async () => {
    showWorkspace("/rooms/directs/random");
    expect(await roomHeading()).toHaveTextContent("random");
    expect(location.pathname).toBe("/rooms/random");
  });

  it("reads /rooms/opens as a room's id", async () => {
    showWorkspace("/rooms/opens");
    expect(await screen.findByRole("alert")).toHaveTextContent("Room not found or inaccessible");
    await waitFor(() => expect(location.pathname).toBe("/rooms/general"));
  });
});

describe("Create an open room", () => {
  it("makes a room from workspace settings, lists it below every other room, whatever its name, and opens it", async () => {
    const design: Room = { id: "design", name: "Design", kind: "open", icon: null };
    serve({
      "GET /api/rooms/new": () => Response.json({ people: [ada], sections: [] }),
      "POST /api/rooms": () => Response.json({ room: design }, { status: 201 }),
    });
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(screen.getByRole("link", { name: "Workspace" }));
    expect(await communitySettings()).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Rooms and permissions" }));
    await user.click(screen.getByRole("link", { name: "New room" }));
    const name = await screen.findByRole("textbox", { name: "Room name" });
    await user.clear(name);
    await user.type(name, "Design{Enter}");

    await waitFor(() => expect(location.pathname).toBe("/rooms/design"));
    expect(await roomHeading()).toHaveTextContent("Design");
    expect(sidebarRooms()).toEqual(["general", "random", "Design"]);
  });

  it("lists a room made before the room list arrived, which the list may not have yet", async () => {
    const design: Room = { id: "design", name: "Design", kind: "open", icon: null };
    let answer = (_: Response) => {};
    serve({
      "GET /api/sidebar": () => new Promise((resolve) => (answer = resolve)),
      "GET /api/rooms/new": () => Response.json({ people: [ada], sections: [] }),
      "POST /api/rooms": () => Response.json({ room: design }, { status: 201 }),
    });
    const { user } = showWorkspace("/rooms/opens/new");
    await user.type(await screen.findByRole("textbox", { name: "Room name" }), "{Enter}");
    await waitFor(() => expect(location.pathname).toBe("/rooms/design"));
    // The list answers as it was before the room was made.
    await act(async () => answer(Response.json(roomList(rooms))));
    expect(await roomHeading()).toHaveTextContent("Design");
    expect(sidebarRooms()).toEqual(["general", "random", "Design"]);
  });
});

describe("Room settings page", () => {
  it("opens a room's settings from its header, and shows the room again under the name saved", async () => {
    serve({
      "GET /api/rooms/general/settings": () => Response.json(generalSettings),
      "PATCH /api/rooms/general": () => Response.json({ room: { ...rooms[0], name: "lobby" } }),
    });
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(screen.getByRole("link", { name: "Settings for this room" }));
    expect(location.pathname).toBe("/rooms/opens/general/edit");
    const name = await screen.findByRole("textbox", { name: "Room name" });
    expect(screen.getByRole("heading", { level: 1, name: "Room settings" })).toBeInTheDocument();
    // Part of community settings, whose links take the sidebar's place.
    expect(screen.queryByRole("complementary", { name: "Conversations" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("navigation", { name: "Community settings" })).getByRole("link", { current: "page" })).toHaveTextContent("Rooms and permissions");
    await user.clear(name);
    await user.type(name, "lobby{Enter}");

    await waitFor(() => expect(location.pathname).toBe("/rooms/general"));
    expect(await roomHeading()).toHaveTextContent("lobby");
    expect(sidebarRooms()).toEqual(["lobby", "random"]);
  });

  it("keeps a room opened to you since the list came where it was made, once you save its settings", async () => {
    const older: Room = { id: "older", name: "older", kind: "closed", icon: null };
    const lists = [roomList(rooms)];
    serve({
      "GET /api/sidebar": () => Response.json(lists.shift() ?? roomList([older, ...rooms])),
      "GET /api/rooms/older/settings": () => Response.json({ room: older, canAdminister: true, people: [{ ...ada, member: true }], section: null, sections: [] }),
      "PATCH /api/rooms/older": () => Response.json({ room: { ...older, name: "elder" } }),
    });
    const { user } = showWorkspace("/rooms/closeds/older/edit");
    const name = await screen.findByRole("textbox", { name: "Room name" });
    await user.clear(name);
    await user.type(name, "elder{Enter}");
    expect(await roomHeading()).toHaveTextContent("elder");
    // The room made last is still the newest.
    act(() => navigate("/rooms"));
    expect(await roomHeading()).toHaveTextContent("random");
  });

  it("goes back to Rooms and permissions, wherever it was opened from", async () => {
    serve({ "GET /api/rooms/random/settings": () => Response.json({ ...generalSettings, room: rooms[1] }) });
    const { user } = showWorkspace("/rooms/random");
    await user.click(await screen.findByRole("link", { name: "Settings for this room" }));
    await screen.findByRole("textbox", { name: "Room name" });
    await user.click(screen.getByRole("link", { name: "Go Back" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Room order and permissions" })).toBeInTheDocument();
    expect(location.pathname + location.hash).toBe("/account/edit#channel-settings");
  });
});

describe("Who can change a room", () => {
  it("goes home with an alert from the settings of a room that isn't there, or isn't yours", async () => {
    serve({ "GET /api/rooms/secret/settings": () => Response.json({ error: "Room not found or inaccessible" }, { status: 404 }) });
    showWorkspace("/rooms/opens/secret/edit");
    expect(await screen.findByRole("alert")).toHaveTextContent("Room not found or inaccessible");
    expect(await roomHeading()).toHaveTextContent("general");
    expect(location.pathname).toBe("/rooms/general");
  });
});

describe("Add and remove private room members", () => {
  it("goes home with an alert when you save a room without yourself, and it leaves the sidebar", async () => {
    const leadsRoom: Room = { id: "leads", name: "Leads", kind: "closed", icon: null };
    serve({
      "GET /api/sidebar": () => Response.json(roomList([...rooms, leadsRoom])),
      "GET /api/rooms/leads/settings": () => Response.json({ room: leadsRoom, canAdminister: true, people: [{ ...ada, member: true }], section: null, sections: [] }),
      "PATCH /api/rooms/leads": () => Response.json({ room: leadsRoom }),
    });
    const { user } = showWorkspace("/rooms/closeds/leads/edit");
    await user.click(await screen.findByRole("switch", { name: "Give Ada access to this room" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Room not found or inaccessible");
    expect(await roomHeading()).toHaveTextContent("general");
    expect(location.pathname).toBe("/rooms/general");
    expect(sidebarRooms()).toEqual(["general", "random"]);
  });
});

describe("Only members see a room", () => {
  it("keeps a room that's gone on screen, saying it was deleted, and takes it out of the sidebar", async () => {
    vi.stubGlobal("WebSocket", goneRoom("random"));
    serve({ "GET /api/me": () => Response.json({ user: ada }) });
    const { user } = showWorkspace("/rooms/random");
    await waitFor(() => expect(sidebarRooms()).toEqual(["general"]));
    expect(screen.getByRole("alert")).toHaveTextContent("This room was deleted.");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("random");
    expect(screen.queryByRole("textbox", { name: "Write a message" })).not.toBeInTheDocument();

    vi.stubGlobal("WebSocket", OpenRoomSocket);
    await user.click(within(screen.getByRole("region", { name: "Rooms" })).getByRole("link", { name: /general/ }));
    expect(await roomHeading()).toHaveTextContent("general");
    expect(await screen.findByRole("textbox", { name: "Write a message" })).toHaveAttribute("placeholder", "Message #general");
  });

  it("leaves the messages of a room that's gone with nothing to do to them", async () => {
    const said: Message = { id: "m1", clientMessageId: "c1", roomId: "random", creator: ada, body: "<p>Before it went</p>", plainText: "Before it went", mentions: [], createdAt: "2026-10-14T08:00:00.000Z", updatedAt: "2026-10-14T08:00:00.000Z", editedAt: null, boosts: [] };
    vi.stubGlobal("WebSocket", goneRoom("random", [said]));
    serve({ "GET /api/me": () => Response.json({ user: ada }) });
    showWorkspace("/rooms/random");
    await waitFor(() => expect(sidebarRooms()).toEqual(["general"]));
    expect(screen.getByRole("alert")).toHaveTextContent("This room was deleted.");
    const article = screen.getByText("Before it went").closest("article")!;
    expect(within(article).queryByRole("button", { name: "Message options" })).not.toBeInTheDocument();
  });

  it("keeps a room / went to on screen when it goes, without asking for the list again", async () => {
    vi.stubGlobal("WebSocket", goneRoom("general"));
    serve({ "GET /api/me": () => Response.json({ user: ada }) });
    showWorkspace("/");
    await waitFor(() => expect(sidebarRooms()).toEqual(["random"]));
    expect(screen.getByRole("alert")).toHaveTextContent("This room was deleted.");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("general");
    expect(location.pathname).toBe("/rooms/general");
    expect(roomListRequests()).toBe(1);
  });
});

describe("Link to a message", () => {
  /** A room's socket, which keeps what it's sent, and which the test lets in. */
  class RoomSocket {
    static readonly OPEN = 1;
    static last: RoomSocket | null = null;
    readyState = 0;
    sent: unknown[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    constructor(readonly url: string) {
      if (url.includes("/api/rooms/")) RoomSocket.last = this;
    }
    send(data: string) {
      this.sent.push(JSON.parse(data));
    }
    close() {}
    letIn(page: Partial<TimelinePage> = {}) {
      act(() => {
        this.readyState = RoomSocket.OPEN;
        this.onopen?.();
        this.onmessage?.({ data: JSON.stringify({ type: "welcome", you: ada, messages: [], present: [ada], hasMore: false, hasNewer: false, around: null, seq: 0, ...page }) });
      });
    }
  }

  beforeEach(() => {
    RoomSocket.last = null;
  });

  /** The socket of the room that shows, once the room has opened it, which it does in an effect that can run after its heading shows. */
  const roomSocket = () => waitFor(() => RoomSocket.last ?? expect.fail("The room hasn't opened its socket"));

  it("goes to the message whose permalink is followed while the room is away, once the room lets the page in", async () => {
    vi.stubGlobal("WebSocket", RoomSocket);
    showWorkspace("/rooms/general");
    await roomHeading();
    const room = await roomSocket();
    act(() => navigate("/rooms/general/@m1"));
    expect(room.sent).toEqual([]);
    room.letIn();
    expect(room.sent).toContainEqual({ type: "history.around", messageId: "m1" });
  });

  it("leaves the room at the message whose permalink it opened at as a thread opens there, rather than going to the newest", async () => {
    vi.stubGlobal("WebSocket", RoomSocket);
    showWorkspace("/rooms/general/@m1");
    await roomHeading();
    const room = await roomSocket();
    const linked: Message = { id: "m1", clientMessageId: "c1", roomId: "general", creator: ada, body: "<p>Linked</p>", plainText: "Linked", mentions: [], createdAt: "2026-10-14T08:00:00.000Z", updatedAt: "2026-10-14T08:00:00.000Z", editedAt: null, boosts: [] };
    room.letIn({ messages: [linked], hasNewer: true, around: "m1" });

    act(() => navigate("/rooms/general/threads/m1"));
    expect(await screen.findByRole("complementary", { name: "Thread" })).toBeInTheDocument();
    // The thread opens in an effect, which can run after the panel shows.
    await waitFor(() => expect(room.sent).toContainEqual({ type: "thread.open", parentId: "m1" }));
    expect(room.sent).not.toContainEqual({ type: "history.around" });
  });

  it("says what the room has to over a thread that covers it, as why it refused something done in the thread", async () => {
    vi.stubGlobal("WebSocket", RoomSocket);
    vi.stubGlobal("matchMedia", (media: string) => ({ matches: media === "(width < 73.75rem)", media, addEventListener() {}, removeEventListener() {} }));
    showWorkspace("/rooms/general/threads/m1");
    await roomHeading();
    const thread = screen.getByRole("complementary", { name: "Thread" });
    const room = await roomSocket();
    room.letIn();
    act(() => room.onmessage?.({ data: JSON.stringify({ type: "error", message: "You can only edit your own messages", failed: "message.update" }) }));
    expect(within(thread).getByRole("alert")).toHaveTextContent("You can only edit your own messages");
    await userEvent.click(within(thread).getByRole("button", { name: "Dismiss" }));
    expect(within(thread).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("goes from a message's own address to its permalink, which opens the room around it", async () => {
    vi.stubGlobal("WebSocket", RoomSocket);
    showWorkspace("/rooms/general/messages/m1");
    expect(await roomHeading()).toHaveTextContent("general");
    expect(location.pathname).toBe("/rooms/general/@m1");
    expect((await roomSocket()).url).toContain("&around=m1");
    expect(railCurrent()).toEqual(["Home"]);
  });

  it("goes from the address of a message with a malformed id to its room, and from one in a room you can't see home with the alert", async () => {
    showWorkspace("/rooms/random/messages/%FF");
    expect(await roomHeading()).toHaveTextContent("random");
    expect(location.pathname).toBe("/rooms/random");

    act(() => navigate("/rooms/secret/messages/m1"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Room not found or inaccessible");
    await waitFor(() => expect(location.pathname).toBe("/rooms/random"));
  });
});

describe("Group DMs and DM names", () => {
  it("names a DM for the others in it, in its header, the tab, its messages and the composer", async () => {
    vi.stubGlobal("WebSocket", OpenRoomSocket);
    serve({ "GET /api/sidebar": () => Response.json(roomList([...rooms, withGrace])) });
    showWorkspace("/rooms/d1");
    expect(await roomHeading()).toHaveTextContent(/^Direct message with Grace$/);
    await waitFor(() => expect(document.title).toBe("Grace"));
    expect(screen.getByRole("log", { name: "Messages with Grace" })).toBeInTheDocument();
    expect(await screen.findByRole("textbox", { name: "Write a message" })).toHaveAttribute("placeholder", "Message Grace");
  });
});

describe("Delete a direct message", () => {
  it("deletes a DM from the settings its header opens, going home without an alert", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    serve({
      "GET /api/sidebar": () => Response.json(roomList([...rooms, withGrace])),
      "DELETE /api/rooms/d1": () => new Response(null, { status: 204 }),
    });
    const { user } = showWorkspace("/rooms/d1");
    await roomHeading();
    await user.click(screen.getByRole("link", { name: "Settings for this Ping" }));
    expect(location.pathname).toBe("/rooms/directs/d1/edit");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Edit settings for Grace");
    await user.click(screen.getByRole("button", { name: "Delete Ping" }));

    expect(await roomHeading()).toHaveTextContent("general");
    expect(location.pathname).toBe("/rooms/general");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "DMs" })).queryAllByRole("link", { name: /^Direct message with / })).toEqual([]);
  });

  it("goes home without an alert when the workspace socket tells of the deletion before it answers", async () => {
    vi.stubGlobal("WebSocket", WorkspaceSocket);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    let answer = (_: Response) => {};
    serve({
      "GET /api/sidebar": () => Response.json(roomList([...rooms, withGrace])),
      "DELETE /api/rooms/d1": () => new Promise<Response>((resolve) => (answer = resolve)),
    });
    const { user } = showWorkspace("/rooms/directs/d1/edit");
    await user.click(await screen.findByRole("button", { name: "Delete Ping" }));
    await workspaceSends({ type: "room.gone", roomId: "d1" });
    // The page stays as it was until its deletion answers.
    expect(screen.getByRole("button", { name: "Delete Ping" })).toBeDisabled();
    expect(location.pathname).toBe("/rooms/directs/d1/edit");

    await act(async () => answer(new Response(null, { status: 204 })));
    expect(await roomHeading()).toHaveTextContent("general");
    expect(location.pathname).toBe("/rooms/general");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the settings of a DM someone else deletes on screen, going home with the alert once Delete finds it gone", async () => {
    vi.stubGlobal("WebSocket", WorkspaceSocket);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    serve({
      "GET /api/sidebar": () => Response.json(roomList([...rooms, withGrace])),
      "DELETE /api/rooms/d1": () => Response.json({ error: "Room not found or inaccessible" }, { status: 404 }),
    });
    const { user } = showWorkspace("/rooms/directs/d1/edit");
    await screen.findByRole("button", { name: "Delete Ping" });
    await workspaceSends({ type: "room.gone", roomId: "d1" });
    expect(within(screen.getByRole("region", { name: "DMs" })).queryAllByRole("link", { name: /^Direct message with / })).toEqual([]);
    expect(location.pathname).toBe("/rooms/directs/d1/edit");

    await user.click(screen.getByRole("button", { name: "Delete Ping" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Room not found or inaccessible");
    expect(await roomHeading()).toHaveTextContent("general");
  });

  it("goes home with an alert from the settings of a DM you aren't in, or of a room that isn't a DM", async () => {
    showWorkspace("/rooms/directs/d9/edit");
    expect(await screen.findByRole("alert")).toHaveTextContent("Room not found or inaccessible");
    expect(await roomHeading()).toHaveTextContent("general");
    expect(roomListRequests()).toBe(2);

    act(() => navigate("/rooms/directs/random/edit"));
    await waitFor(() => expect(location.pathname).toBe("/rooms/general"));
    expect(screen.getAllByRole("alert").at(-1)).toHaveTextContent("Room not found or inaccessible");
  });
});

describe("New direct message dialog", () => {
  const people: DirectoryUser[] = [ada, withGrace.members[1]!].map(({ id, name }) => ({ id, name, bio: null, role: "member", status: "active", avatarUrl: `/users/${id}/avatar` }));
  const newDirect = () => screen.queryByRole("dialog", { name: "New direct message" });
  const dms = () => within(screen.getByRole("navigation", { name: "Workspace", hidden: true })).getByRole("link", { name: "DMs", hidden: true });

  beforeEach(() => serve({ "GET /api/users": () => Response.json({ users: people }), "POST /api/directs": () => Response.json({ room: withGrace }, { status: 201 }) }));

  it("opens over the page from the rail's DMs and the sidebar's New direct message, turning Activity off, and closes back on the link", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(screen.getByRole("button", { name: "Activity" }));
    await user.click(dms());
    expect(newDirect()).toBeInTheDocument();
    expect(location.pathname).toBe("/rooms/general");
    expect(screen.getByRole("button", { name: "Activity", hidden: true })).toHaveAttribute("aria-pressed", "false");
    expect(await screen.findByRole("option", { name: "Grace" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(newDirect()).not.toBeInTheDocument());
    expect(dms()).toHaveFocus();

    const link = within(screen.getByRole("region", { name: "DMs" })).getByRole("link", { name: "New direct message" });
    await user.click(link);
    expect(newDirect()).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(link).toHaveFocus());
  });

  it("opens over the last room visited at its address, which leaves no entry in the history", async () => {
    const { user } = showWorkspace("/rooms/directs/new");
    const length = history.length;
    expect(newDirect()).toBeInTheDocument();
    await waitFor(() => expect(location.pathname).toBe("/rooms/general"));
    expect(screen.getByRole("heading", { level: 1, hidden: true })).toHaveTextContent("general");
    expect(history.length).toBe(length);
    expect(await screen.findByRole("option", { name: "Grace" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(newDirect()).not.toBeInTheDocument());
    expect(location.pathname).toBe("/rooms/general");
  });

  it("closes the drawer as it opens on a phone, and gives focus to the drawer's toggle once it closes", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(screen.getByRole("button", { name: "Open conversations" }));
    await user.click(within(screen.getByRole("dialog", { name: "Conversations" })).getByRole("link", { name: "New direct message" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Conversations" })).not.toBeInTheDocument());
    expect(screen.getByRole("combobox", { name: "Search people" })).toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(newDirect()).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Open conversations" })).toHaveFocus();
  });

  it("starts a DM with the people picked and opens it, listed in the sidebar, for its composer to take focus", async () => {
    vi.stubGlobal("WebSocket", OpenRoomSocket);
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(dms());
    await user.click(await screen.findByRole("option", { name: "Grace" }));
    await user.click(screen.getByRole("button", { name: "Start conversation" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Direct message with Grace" })).toBeInTheDocument();
    expect(location.pathname).toBe("/rooms/d1");
    expect(newDirect()).not.toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith("/api/directs", expect.objectContaining({ method: "POST", body: JSON.stringify({ userIds: ["u2"] }) }));
    expect(within(screen.getByRole("region", { name: "DMs" })).getByRole("link", { name: "Direct message with Grace" })).toHaveAttribute("aria-current", "page");
    expect(await screen.findByRole("textbox", { name: "Write a message" })).toHaveFocus();
  });

  it("gives focus to the composer of the DM shown when that's the one started, which stays as it is", async () => {
    vi.stubGlobal("WebSocket", OpenRoomSocket);
    serve({
      "GET /api/sidebar": () => Response.json(roomList([...rooms, withGrace])),
      "GET /api/users": () => Response.json({ users: people }),
      "POST /api/directs": () => Response.json({ room: withGrace }, { status: 201 }),
    });
    const { user } = showWorkspace("/rooms/d1");
    const composer = await screen.findByRole("textbox", { name: "Write a message" });
    await user.click(dms());
    await user.click(await screen.findByRole("option", { name: "Grace" }));
    await user.click(screen.getByRole("button", { name: "Start conversation" }));
    await waitFor(() => expect(newDirect()).not.toBeInTheDocument());
    expect(location.pathname).toBe("/rooms/d1");
    expect(screen.getByRole("textbox", { name: "Write a message" })).toBe(composer);
    await waitFor(() => expect(composer).toHaveFocus());
  });

  it("tells an administrator that a DM started without an agent only available in admin DMs, which was picked with someone who isn't one", async () => {
    vi.stubGlobal("WebSocket", OpenRoomSocket);
    const steward: DirectoryUser = { id: "a9", name: "Steward", bio: null, role: "bot", status: "active", avatarUrl: "/users/a9/avatar", agent: true, adminsOnly: true };
    serve({ "GET /api/users": () => Response.json({ users: [...people, steward] }), "POST /api/directs": () => Response.json({ room: withGrace }, { status: 201 }) });
    const { user } = showWorkspace("/rooms/general", { ...ada, administrator: true });
    await roomHeading();
    await user.click(dms());
    await user.click(await screen.findByRole("option", { name: "Steward Agent" }));
    await user.click(screen.getByRole("option", { name: "Grace" }));
    await user.click(screen.getByRole("button", { name: "Start conversation" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(startedWithout(["Steward"]));
    expect(await screen.findByRole("heading", { level: 1, name: "Direct message with Grace" })).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith("/api/directs", expect.objectContaining({ method: "POST", body: JSON.stringify({ userIds: ["a9", "u2"] }) }));
  });

  it("asks before leaving a room's unsaved settings for the DM, keeping the people picked to come back to", async () => {
    serve({
      "GET /api/users": () => Response.json({ users: people }),
      "GET /api/rooms/general/settings": () => Response.json(generalSettings),
      "POST /api/directs": () => Response.json({ room: withGrace }, { status: 201 }),
    });
    const { user } = showWorkspace("/rooms/opens/general/edit");
    await user.type(await screen.findByRole("textbox", { name: "Room name" }), "s");
    await user.click(dms());
    await user.click(await screen.findByRole("option", { name: "Grace" }));
    await user.click(screen.getByRole("button", { name: "Start conversation" }));
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("button", { name: "Remove Grace" })).toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input) === "/api/directs")).toBe(false);

    await user.click(screen.getByRole("button", { name: "Start conversation" }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Direct message with Grace" })).toBeInTheDocument();
    expect(location.pathname).toBe("/rooms/d1");
  });
});

describe("Available Agents", () => {
  /** An AI agent as the people directory lists it, which anyone can ask unless `agent` says. */
  const listed = (id: string, name: string, agent: Partial<DirectoryUser> = {}): DirectoryUser => ({ id, name, bio: null, role: "bot", status: "active", avatarUrl: `/users/${id}/avatar?v=1`, agent: true, ...agent });
  const ember = listed("ember", "Ember");
  const recap = listed("a1", "Recap");
  const herald = listed("a2", "Herald", { adminsOnly: true });
  const grace: DirectoryUser = { ...withGrace.members[1]!, bio: null, role: "member", status: "active", avatarUrl: "/users/u2/avatar" };
  /** An agent as the list has it, in every room and for everyone to ask unless `agent` says. */
  const available = (agent: DirectoryUser, more: Partial<AvailableAgent> = {}): AvailableAgent => ({ ...agent, description: `${agent.name} does one thing well.`, access: "everyone", rooms: null, ...more });
  const withRecap: DirectRoom = { id: "d2", kind: "direct", members: [{ id: ada.id, name: ada.name }, { id: recap.id, name: recap.name }], activeAt: NOON };
  const row = () => within(screen.getByRole("complementary", { name: "Conversations", hidden: true })).queryByRole("button", { name: /^Available Agents/, hidden: true });
  const list = () => screen.queryByRole("dialog", { name: "Available Agents" });
  const tabs = async () => (await within(list()!).findAllByRole("tab")).map((tab) => tab.textContent);

  beforeEach(() =>
    serve({
      "GET /api/users": () => Response.json({ users: [grace, ember, recap, herald] }),
      "GET /api/agents": () => Response.json({ agents: [available(ember), available(recap)] }),
      "POST /api/directs": () => Response.json({ room: withRecap }, { status: 201 }),
    }),
  );

  it("says in the sidebar how many agents this person can ask, and opens the list of them over the page, closing back on its row", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await waitFor(() => expect(row()).toHaveAccessibleName("Available Agents, 2 to ask"));
    expect(row()).toHaveAttribute("aria-expanded", "false");

    await user.click(row()!);
    expect(await tabs()).toEqual(["Ember", "Recap"]);
    expect(location.pathname).toBe("/rooms/general");
    expect(row()).toHaveAttribute("aria-expanded", "true");
    expect(fetch).toHaveBeenCalledWith("/api/agents", expect.anything());

    await user.keyboard("{Escape}");
    await waitFor(() => expect(list()).not.toBeInTheDocument());
    expect(row()).toHaveFocus();
    expect(row()).toHaveAttribute("aria-expanded", "false");
  });

  it("counts the agents kept for administrators for an administrator alone", async () => {
    showWorkspace("/rooms/general", { ...ada, administrator: true });
    await roomHeading();
    await waitFor(() => expect(row()).toHaveAccessibleName("Available Agents, 3 to ask"));
  });

  it("has no row while there's no agent to ask, as while Ember AI is off, nor while Activity shows only what's unread", async () => {
    serve({ "GET /api/users": () => Response.json({ users: [grace, { ...ember, status: "deactivated" }, { ...recap, status: "deactivated" }] }) });
    const { user, unmount } = showWorkspace("/rooms/general");
    await roomHeading();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input) === "/api/users")).toBe(true));
    expect(row()).not.toBeInTheDocument();
    unmount();

    serve({ "GET /api/users": () => Response.json({ users: [grace, ember, recap] }) });
    showWorkspace("/rooms/general");
    await waitFor(() => expect(row()).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Activity" }));
    expect(row()).not.toBeInTheDocument();
  });

  it("follows the people directory as agents come, go and are kept for administrators", async () => {
    WorkspaceSocket.last = null;
    vi.stubGlobal("WebSocket", WorkspaceSocket);
    showWorkspace("/rooms/general");
    await roomHeading();
    await waitFor(() => expect(row()).toHaveAccessibleName("Available Agents, 2 to ask"));

    await workspaceSends({ type: "user.updated", user: listed("a3", "Scout") });
    expect(row()).toHaveAccessibleName("Available Agents, 3 to ask");
    await workspaceSends({ type: "user.updated", user: { ...recap, adminsOnly: true } });
    expect(row()).toHaveAccessibleName("Available Agents, 2 to ask");
    await workspaceSends({ type: "user.gone", userId: "a3" });
    expect(row()).toHaveAccessibleName("Available Agents, 1 to ask");
    await workspaceSends({ type: "user.updated", user: { ...ember, status: "deactivated" } });
    expect(row()).not.toBeInTheDocument();
  });

  it("closes the drawer as it opens on a phone, and gives focus to the drawer's toggle once it closes", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(screen.getByRole("button", { name: "Open conversations" }));
    await user.click(await within(screen.getByRole("dialog", { name: "Conversations" })).findByRole("button", { name: /^Available Agents/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Conversations" })).not.toBeInTheDocument());
    expect(await tabs()).toEqual(["Ember", "Recap"]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(list()).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Open conversations" })).toHaveFocus();
  });

  it("starts a DM with the agent picked and opens it, listed in the sidebar, for its composer to take focus", async () => {
    vi.stubGlobal("WebSocket", OpenRoomSocket);
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await waitFor(() => expect(row()).toBeInTheDocument());
    await user.click(row()!);
    await user.click(await within(list()!).findByRole("tab", { name: "Recap" }));
    await user.click(within(list()!).getByRole("button", { name: "Message Recap" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Direct message with Recap" })).toBeInTheDocument();
    expect(location.pathname).toBe("/rooms/d2");
    expect(list()).not.toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith("/api/directs", expect.objectContaining({ method: "POST", body: JSON.stringify({ userIds: [recap.id] }) }));
    expect(await screen.findByRole("textbox", { name: "Write a message" })).toHaveFocus();
  });

  it("gives focus to the composer of the DM shown when that's the one started, which stays as it is", async () => {
    vi.stubGlobal("WebSocket", OpenRoomSocket);
    serve({
      "GET /api/sidebar": () => Response.json(roomList([...rooms, withRecap])),
      "GET /api/users": () => Response.json({ users: [grace, ember, recap] }),
      "GET /api/agents": () => Response.json({ agents: [available(ember), available(recap)] }),
      "POST /api/directs": () => Response.json({ room: withRecap }, { status: 201 }),
    });
    const { user } = showWorkspace("/rooms/d2");
    const composer = await screen.findByRole("textbox", { name: "Write a message" });
    await waitFor(() => expect(row()).toBeInTheDocument());
    await user.click(row()!);
    await user.click(await within(list()!).findByRole("tab", { name: "Recap" }));
    await user.click(within(list()!).getByRole("button", { name: "Message Recap" }));
    await waitFor(() => expect(list()).not.toBeInTheDocument());
    expect(location.pathname).toBe("/rooms/d2");
    expect(screen.getByRole("textbox", { name: "Write a message" })).toBe(composer);
    await waitFor(() => expect(composer).toHaveFocus());
  });

  it("closes, saying why, when its agents can't load", async () => {
    serve({
      "GET /api/users": () => Response.json({ users: [grace, ember, recap] }),
      "GET /api/agents": () => Promise.reject(new TypeError("Failed to fetch")),
    });
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await waitFor(() => expect(row()).toBeInTheDocument());
    await user.click(row()!);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't reach Ember. Check your connection and try again.");
    await waitFor(() => expect(list()).not.toBeInTheDocument());
  });
});

describe("Rename the workspace", () => {
  it("passes on the workspace's name as its settings load it, which another administrator may have changed", async () => {
    serve({ "GET /api/account": () => Response.json({ ...workspaceSettings, account: { name: "Difference Engines" } }) });
    const { onAccountChanged } = showWorkspace("/account/edit");
    await waitFor(() => expect(onAccountChanged).toHaveBeenCalledExactlyOnceWith({ name: "Difference Engines" }));
  });
});

describe("Saved notices", () => {
  it("alerts with what the server said when something fails", async () => {
    serve({
      "GET /api/rooms/new": () => Response.json({ people: [ada], sections: [] }),
      "POST /api/rooms": () => Response.json({ error: "Name must be 1 to 100 characters" }, { status: 422 }),
    });
    const { user } = showWorkspace("/rooms/opens/new");
    await user.click(await screen.findByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Name must be 1 to 100 characters");
  });

  it("says when Ember can't be reached", async () => {
    serve({ "GET /api/rooms/new": () => Promise.reject(new TypeError("Failed to fetch")) });
    showWorkspace("/rooms/closeds/new");
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't reach Ember. Check your connection and try again.");
  });

  it("shows the same alert again when it comes again", async () => {
    serve({
      "GET /api/rooms/new": () => Response.json({ people: [ada], sections: [] }),
      "POST /api/rooms": () => Response.json({ error: "Name must be 1 to 100 characters" }, { status: 422 }),
    });
    const { user } = showWorkspace("/rooms/opens/new");
    const save = await screen.findByRole("button", { name: "Save" });
    await user.click(save);
    const first = await screen.findByRole("alert");
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    await waitFor(() => expect(screen.getByRole("alert")).not.toBe(first));
  });
});

describe("Rail", () => {
  it("titles the logo with the workspace's name", async () => {
    showWorkspace("/rooms/general");
    await roomHeading();
    expect(screen.getByRole("link", { name: "Ember home" })).toHaveAttribute("title", "Analytical Engines");
  });

  it("marks Home on a room's page, and Workspace on community settings' pages, a room's settings among them", async () => {
    serve({ "GET /api/rooms/general/settings": () => Response.json(generalSettings) });
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    expect(railCurrent()).toEqual(["Home"]);
    await user.click(screen.getByRole("link", { name: "Workspace" }));
    expect(railCurrent()).toEqual(["Workspace"]);
    await user.click(screen.getByRole("link", { name: "Go Back" }));
    expect(railCurrent()).toEqual(["Home"]);
    await user.click(await screen.findByRole("link", { name: "Settings for this room" }));
    expect(railCurrent()).toEqual(["Workspace"]);
  });

  it("has Search in the drawer on community settings' pages, where it holds the rail alone, without the conversations' search field", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    const search = () => within(screen.getByRole("navigation", { name: "Workspace" })).getByRole("link", { name: "Search" });
    expect(search()).not.toHaveClass("max-md:flex");
    await user.click(screen.getByRole("link", { name: "Workspace" }));
    expect(search()).toHaveClass("max-md:flex");
  });
});

describe("New releases", () => {
  const NOTES = "https://github.com/NYLLON-SOFTWARE/ember/releases/tag/v0.2.0";
  const asAdministrator = { ...ada, administrator: true };
  /** How many times the release check was asked for, and afresh, as opening Admin asks for it. */
  const releaseChecks = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === "/api/account/release").length;
  const afreshChecks = () => vi.mocked(fetch).mock.calls.filter(([input, init]) => String(input) === "/api/account/release_checks" && init?.method === "POST").length;
  // Unmounted while what it calls on the way out is still stubbed.
  afterEach(cleanup);

  /** The browser's idle callbacks, which run when a test says. */
  function idleCallbacks() {
    const idle: Array<() => void> = [];
    vi.stubGlobal("requestIdleCallback", (run: () => void) => idle.push(run));
    vi.stubGlobal("cancelIdleCallback", () => {});
    return idle;
  }

  it("asks, for an administrator, whether a newer release is out once the rooms have loaded and the browser is idle, marking Admin while one is", async () => {
    const idle = idleCallbacks();
    serve({
      "GET /api/account": () => Response.json({ ...workspaceSettings, canAdminister: true }),
      "GET /api/account/release": () => Response.json({ release: "0.1", beta: false, newest: { release: "0.2", version: "0.2.0", notes: NOTES, newer: true }, newestBeta: null, copy: null }),
    });
    const { user } = showWorkspace("/rooms/random", asAdministrator);
    expect(await roomHeading()).toHaveTextContent("random");
    // With the pages few visits need.
    await vi.waitFor(() => expect(idle).toHaveLength(2));
    expect(releaseChecks()).toBe(0);
    act(() => idle.forEach((run) => run()));
    const admin = screen.getByRole("link", { name: "Admin" });
    await waitFor(() => expect(admin).toHaveAccessibleDescription("Ember 0.2 is available"));

    // General says so too, as the release check answered, before opening Admin has it asked afresh.
    await user.click(admin);
    expect(await screen.findByRole("heading", { level: 2, name: "Ember 0.2 is available" })).toBeInTheDocument();
    expect([releaseChecks(), afreshChecks()]).toEqual([1, 0]);
  });

  it("asks afresh each time an administrator opens Admin, once the browser is idle, but not for going on within it, or leaving", async () => {
    const idle = idleCallbacks();
    let newest = "0.2";
    const answer = () => Response.json({ release: "0.1", beta: false, newest: { release: newest, version: `${newest}.0`, notes: NOTES, newer: true }, newestBeta: null, copy: null });
    serve({
      "GET /api/account": () => Response.json({ ...workspaceSettings, canAdminister: true }),
      "GET /api/account/release": answer,
      "POST /api/account/release_checks": answer,
    });
    const { user } = showWorkspace("/rooms/random", asAdministrator);
    await roomHeading();
    await vi.waitFor(() => expect(idle).toHaveLength(2));
    act(() => idle.splice(0).forEach((run) => run()));
    const admin = screen.getByRole("link", { name: "Admin" });
    await waitFor(() => expect(admin).toHaveAccessibleDescription("Ember 0.2 is available"));

    // GitHub has published another since, which General and the rail say once the check made afresh answers.
    newest = "0.3";
    await user.click(admin);
    expect(await screen.findByRole("heading", { level: 2, name: "Ember 0.2 is available" })).toBeInTheDocument();
    await vi.waitFor(() => expect(idle).toHaveLength(1));
    expect(afreshChecks()).toBe(0);
    act(() => idle.splice(0).forEach((run) => run()));
    expect(await screen.findByRole("heading", { level: 2, name: "Ember 0.3 is available" })).toBeInTheDocument();
    expect(admin).toHaveAccessibleDescription("Ember 0.3 is available");
    expect([releaseChecks(), afreshChecks()]).toEqual([1, 1]);

    // Going on to Membership, then home, asks nothing, but opening Admin again asks afresh again.
    await user.click(screen.getByRole("link", { name: "Membership" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Membership" })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Home" }));
    await waitFor(() => expect(railCurrent()).toEqual(["Home"]));
    expect(idle).toEqual([]);

    await user.click(admin);
    await communitySettings();
    await vi.waitFor(() => expect(idle).toHaveLength(1));
    act(() => idle.splice(0).forEach((run) => run()));
    await waitFor(() => expect(afreshChecks()).toBe(2));
    expect(releaseChecks()).toBe(1);
  });

  it("leaves Admin unmarked while this is the newest release, or GitHub didn't say, as General says", async () => {
    for (const [newest, says] of [
      [{ release: "0.1", version: "0.1.0", notes: NOTES, newer: false }, "You are current with the latest public released build."],
      [null, "GitHub didn't say whether a newer release is out."],
    ] as const) {
      const idle = idleCallbacks();
      // Asked afresh alone, as the page opens in Admin.
      serve({
        "GET /api/account": () => Response.json({ ...workspaceSettings, canAdminister: true }),
        "POST /api/account/release_checks": () => Response.json({ release: "0.1", beta: false, newest, newestBeta: null, copy: null }),
      });
      const { unmount } = showWorkspace("/account/edit", asAdministrator);
      await communitySettings();
      await vi.waitFor(() => expect(idle).toHaveLength(2));
      act(() => idle.forEach((run) => run()));
      expect(await screen.findByRole("region", { name: "Ember 0.1" })).toHaveTextContent(says);
      expect(screen.getByRole("link", { name: "Admin" })).not.toHaveAccessibleDescription();
      expect([releaseChecks(), afreshChecks()]).toEqual([0, 1]);
      unmount();
      vi.mocked(fetch).mockClear();
    }
  });

  it("marks Admin for the beta after a beta's own, which Update Ember brings, but not for a beta a release could try", async () => {
    const betaNotes = "https://github.com/NYLLON-SOFTWARE/ember/releases/tag/v0.2.0-beta.2";
    const newestBeta = { release: "0.2 beta 2", version: "0.2.0-beta.2", notes: betaNotes, newer: true };
    for (const [check, card, mark] of [
      [{ release: "0.2 beta 1", beta: true, newest: { release: "0.1", version: "0.1.0", notes: NOTES, newer: false }, newestBeta, copy: null }, "Ember 0.2 beta 2 is available", "Ember 0.2 beta 2 is available"],
      [{ release: "0.1", beta: false, newest: { release: "0.1", version: "0.1.0", notes: NOTES, newer: false }, newestBeta, copy: null }, "Ember 0.1", null],
    ] as const) {
      const idle = idleCallbacks();
      serve({
        "GET /api/account": () => Response.json({ ...workspaceSettings, canAdminister: true }),
        "POST /api/account/release_checks": () => Response.json(check),
      });
      const { unmount } = showWorkspace("/account/edit", asAdministrator);
      await communitySettings();
      await vi.waitFor(() => expect(idle).toHaveLength(2));
      act(() => idle.forEach((run) => run()));
      expect(await screen.findByRole("region", { name: card })).toBeInTheDocument();
      const admin = screen.getByRole("link", { name: "Admin" });
      if (mark) expect(admin).toHaveAccessibleDescription(mark);
      else expect(admin).not.toHaveAccessibleDescription();
      unmount();
      vi.mocked(fetch).mockClear();
    }
  });

  it("asks afresh at once for General's Check for updates, marking Admin once the Worker hears of a newer release", async () => {
    const idle = idleCallbacks();
    let newest = { release: "0.1", version: "0.1.0", notes: NOTES, newer: false };
    serve({
      "GET /api/account": () => Response.json({ ...workspaceSettings, canAdminister: true }),
      "POST /api/account/release_checks": () => Response.json({ release: "0.1", beta: false, newest, checkedAt: new Date().toISOString(), newestBeta: null, copy: null }),
    });
    const { user } = showWorkspace("/account/edit", asAdministrator);
    await communitySettings();
    await vi.waitFor(() => expect(idle).toHaveLength(2));
    act(() => idle.splice(0).forEach((run) => run()));
    const card = await screen.findByRole("region", { name: "Ember 0.1" });
    const admin = screen.getByRole("link", { name: "Admin" });
    expect(admin).not.toHaveAccessibleDescription();

    // GitHub has published 0.2 since, which Check for updates hears of without waiting for the browser to be idle.
    newest = { release: "0.2", version: "0.2.0", notes: NOTES, newer: true };
    await user.click(within(card).getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Ember 0.2 is available" })).toBeInTheDocument();
    expect(admin).toHaveAccessibleDescription("Ember 0.2 is available");
    expect(idle).toEqual([]);
    expect([releaseChecks(), afreshChecks()]).toEqual([0, 2]);
  });

  it("asks nothing for anyone else, even as they open Workspace", async () => {
    const idle = idleCallbacks();
    const { user } = showWorkspace("/rooms/random");
    await roomHeading();
    await vi.waitFor(() => expect(idle).toHaveLength(1));
    act(() => idle.splice(0).forEach((run) => run()));
    await import("./pages");
    await user.click(screen.getByRole("link", { name: "Workspace" }));
    await communitySettings();
    expect(idle).toEqual([]);
    expect([releaseChecks(), afreshChecks()]).toEqual([0, 0]);
  });
});

describe("Search box", () => {
  /** What a search answers when it finds nothing. */
  const nothing = { search: null, matches: [], next: null, rooms: [], recent: [] };
  const searchBox = () => screen.queryByRole("dialog", { name: "Search" });
  const searchField = () => screen.getByRole("combobox", { name: "Search" });
  /** What the search box's tokens say. */
  const boxTokens = () =>
    within(searchBox()!)
      .queryAllByRole("button", { name: /^Remove / })
      .map((button) => button.getAttribute("aria-label")!.slice("Remove ".length));

  beforeEach(() =>
    serve({
      "GET /api/searches?q=": () => Response.json(nothing),
      "GET /api/searches?q=eel&has=link": () => Response.json({ ...nothing, search: { q: "eel", hasLink: true } }),
      "POST /api/searches": () => Response.json({ ...nothing, search: { q: "eel", in: "random" } }),
    }),
  );

  it("opens over the room from the top bar's field, for everything, and from the room's header, in the room, giving focus back to what opened it as it closes", async () => {
    const { user } = showWorkspace("/rooms/random");
    await roomHeading();
    const bar = topBarSearch();
    await user.click(bar);
    expect(searchField()).toHaveFocus();
    expect(boxTokens()).toEqual([]);
    expect(location.pathname).toBe("/rooms/random");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(searchBox()).not.toBeInTheDocument());
    expect(bar).toHaveFocus();

    const header = screen.getByRole("link", { name: "Search messages" });
    await user.click(header);
    expect(boxTokens()).toEqual(["in:random"]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(searchBox()).not.toBeInTheDocument());
    expect(header).toHaveFocus();
  });

  it("closes the drawer as it opens on a phone, and gives focus to the drawer's toggle once it closes", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(screen.getByRole("button", { name: "Open conversations" }));
    await user.click(within(screen.getByRole("dialog", { name: "Conversations" })).getByRole("button", { name: "Search Analytical Engines" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Conversations" })).not.toBeInTheDocument());
    expect(searchField()).toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(searchBox()).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Open conversations" })).toHaveFocus();
  });

  it("opens on Ctrl+F in the room shown, and with the search the results page shows, leaving the key to the browser in a dialog", async () => {
    const { user } = showWorkspace("/rooms/random");
    await roomHeading();
    await user.keyboard("{Control>}f{/Control}");
    expect(boxTokens()).toEqual(["in:random"]);
    expect(searchField()).toHaveFocus();
    // Pressed again, it finds in the page.
    expect(fireEvent.keyDown(searchField(), { key: "f", ctrlKey: true })).toBe(true);
    await waitFor(() => expect(searchBox()).not.toBeInTheDocument());

    act(() => navigate("/searches?q=eel&has=link"));
    expect(await screen.findByRole("heading", { name: "No messages found" })).toBeVisible();
    await user.keyboard("{Control>}f{/Control}");
    expect(searchField()).toHaveValue("eel");
    expect(boxTokens()).toEqual(["Has a link"]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(searchBox()).not.toBeInTheDocument());

    await user.click(screen.getByRole("link", { name: "DMs" }));
    expect(fireEvent.keyDown(screen.getByRole("combobox", { name: "Search people" }), { key: "f", ctrlKey: true })).toBe(true);
    expect(searchBox()).not.toBeInTheDocument();
  });

  it("opens on Ctrl+F in the room the address names before the sidebar has listed it", async () => {
    let answer = (_: Response) => {};
    serve({
      "GET /api/searches?q=": () => Response.json(nothing),
      "GET /api/sidebar": () => new Promise((resolve) => (answer = resolve)),
    });
    const { user } = showWorkspace("/rooms/random");
    await waitFor(() => expect(roomListRequests()).toBe(1));
    await user.keyboard("{Control>}f{/Control}");
    expect(boxTokens()).toEqual(["in:an unknown room"]);
    await act(async () => answer(Response.json(roomList(rooms))));
    expect(boxTokens()).toEqual(["in:random"]);
  });

  it("goes to what a search finds, which the top bar shows, marking Search, with Exit back to the room visited last", async () => {
    const { user } = showWorkspace("/rooms/random");
    await roomHeading();
    await user.click(screen.getByRole("link", { name: "Search messages" }));
    await user.keyboard("eel{Enter}");
    expect(await screen.findByRole("heading", { name: "No messages found" })).toHaveFocus();
    expect(location.pathname + location.search).toBe("/searches?q=eel&in=random");
    expect(searchBox()).not.toBeInTheDocument();
    // The rail's Search, on a phone in landscape.
    expect(railCurrent()).toEqual(["Search"]);
    expect(document.title).toBe("Search");
    expect(within(screen.getByRole("group", { name: "Search filters" })).getByRole("button", { name: "Remove in:random" })).toBeInTheDocument();

    // The top bar's search opens the box with it, to change it.
    await user.click(within(screen.getByRole("banner")).getByRole("button", { name: "Change search: in:random eel" }));
    expect(searchField()).toHaveValue("eel");
    expect(boxTokens()).toEqual(["in:random"]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(searchBox()).not.toBeInTheDocument());

    await user.click(screen.getByRole("link", { name: "Exit search" }));
    expect(await roomHeading()).toHaveTextContent("random");
    expect(railCurrent()).toEqual(["Home"]);
  });
});

describe("Top bar", () => {
  const ember: DirectoryUser = { id: ASSISTANT_ID, name: "Ember", bio: null, role: "bot", status: "active", avatarUrl: "/assistant-avatar.svg", agent: true };
  const bar = () => screen.getByRole("banner");
  const openHistory = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(within(bar()).getByRole("button", { name: "History" }));
    return screen.findByRole("menu", { name: "History" });
  };

  it("lists the pages shown lately in History, newest first, the one shown aside, each going back to it", async () => {
    const { user } = showWorkspace("/rooms/random");
    await roomHeading();
    act(() => navigate("/hangs"));
    act(() => navigate("/rooms/general"));
    expect(await roomHeading()).toHaveTextContent("general");
    const menu = await openHistory(user);
    expect(within(menu).getAllByRole("menuitem").map((item) => [item.getAttribute("href"), item.querySelector("time")?.textContent])).toEqual([
      ["/hangs", "Just now"],
      ["/rooms/random", "Just now"],
    ]);
    await user.click(within(menu).getByRole("menuitem", { name: /random/ }));
    expect(await roomHeading()).toHaveTextContent("random");
    expect(within(await openHistory(user)).getAllByRole("menuitem").map((item) => item.getAttribute("href"))).toEqual(["/rooms/general", "/hangs"]);
  });

  it("ends with Ask @ember while Ember AI is on and you can ask it, which opens your DM with it", async () => {
    serve({
      "GET /api/users": () => Response.json({ users: [ember] }),
      "POST /api/directs": () => Response.json({ room: withEmber }, { status: 201 }),
    });
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(await within(bar()).findByRole("button", { name: "Ask @ember" }));
    await waitFor(() => expect(location.pathname).toBe("/rooms/d9"));
    expect(fetch).toHaveBeenCalledWith("/api/directs", expect.objectContaining({ method: "POST", body: JSON.stringify({ userIds: [ASSISTANT_ID] }) }));
    await waitFor(async () => expect(await roomHeading()).toHaveTextContent("Ember"));
  });

  it("asks before leaving a room's unsaved settings for your DM with @ember, which it starts only once you go", async () => {
    serve({
      "GET /api/users": () => Response.json({ users: [ember] }),
      "GET /api/rooms/general/settings": () => Response.json(generalSettings),
      "POST /api/directs": () => Response.json({ room: withEmber }, { status: 201 }),
    });
    const { user } = showWorkspace("/rooms/opens/general/edit");
    await user.type(await screen.findByRole("textbox", { name: "Room name" }), "s");
    // Found by its name alone: jsdom counts the page heading's header as a banner too, though it's inside main.
    const ask = await screen.findByRole("button", { name: "Ask @ember" });
    await user.click(ask);
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(location.pathname).toBe("/rooms/opens/general/edit");
    expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input) === "/api/directs")).toBe(false);

    await user.click(ask);
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(location.pathname).toBe("/rooms/d9"));
    expect(fetch).toHaveBeenCalledWith("/api/directs", expect.objectContaining({ method: "POST", body: JSON.stringify({ userIds: [ASSISTANT_ID] }) }));
  });

  it("has no Ask @ember while Ember AI is off, nor where @ember is kept for administrators", async () => {
    serve({ "GET /api/users": () => Response.json({ users: [{ ...ember, status: "deactivated" }] }) });
    const { unmount } = showWorkspace("/rooms/general");
    await roomHeading();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input) === "/api/users")).toBe(true));
    expect(within(bar()).queryByRole("button", { name: "Ask @ember" })).not.toBeInTheDocument();
    unmount();

    serve({ "GET /api/users": () => Response.json({ users: [{ ...ember, adminsOnly: true }] }) });
    showWorkspace("/rooms/general");
    await roomHeading();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input) === "/api/users")).toBe(true));
    expect(within(bar()).queryByRole("button", { name: "Ask @ember" })).not.toBeInTheDocument();
  });

  it("comes first after the skip link, over the rail, the sidebar and the page, which it shares the columns of", async () => {
    showWorkspace("/rooms/general");
    await roomHeading();
    const layout = bar().parentElement!;
    expect([...layout.children].slice(0, 2)).toEqual([screen.getByRole("link", { name: /^Skip to/ }), bar()]);
    expect(layout).toHaveClass("flex", "h-dvh", "flex-col");
    // The desktop app's title bar, in its place where it's left out.
    const titleBar = bar().nextElementSibling!;
    expect(titleBar).toHaveAttribute("aria-hidden", "true");
    expect(titleBar).toHaveClass("hidden", "h-title-bar", "no-top-bar:block");
    expect(titleBar.nextElementSibling).toHaveClass("grid", "min-h-0", "flex-1");
  });
});

describe("Edit your profile", () => {
  it("shows your profile from the rail's avatar, marking it, with Go Back to the page it was opened from", async () => {
    serve({ "GET /api/users/me/profile": () => Response.json({ profile: { name: "Ada", emailAddress: "ada@example.com", bio: null, apps: [], outsideAi: null } }) });
    const { user } = showWorkspace("/rooms/random");
    await roomHeading();
    await user.click(screen.getByRole("link", { name: "Your profile" }));
    expect(screen.getByRole("heading", { level: 1, name: "Your profile" })).toBeInTheDocument();
    expect(location.pathname).toBe("/users/me/profile");
    expect(railCurrent()).toEqual(["Your profile"]);
    await waitFor(() => expect(screen.getByLabelText("Email address")).toHaveValue("ada@example.com"));

    await user.click(screen.getByRole("link", { name: "Go Back" }));
    expect(await roomHeading()).toHaveTextContent("random");
  });

  it("logs out from your profile", async () => {
    serve({ "GET /api/users/me/profile": () => Response.json({ profile: { name: "Ada", emailAddress: "ada@example.com", bio: null, apps: [], outsideAi: null } }) });
    const { onSignOut, user } = showWorkspace("/users/me/profile");
    await user.click(screen.getByRole("button", { name: "Log out" }));
    expect(onSignOut).toHaveBeenCalledOnce();
  });
});

describe("Connect Memberful", () => {
  const address = () => `${location.pathname}${location.search}${location.hash}`;

  it("flashes that your Memberful account is connected, once, taking it out of the address", async () => {
    const memberful = { membersOnly: true, connected: { name: "Ada Lovelace", emailAddress: "ada@example.com" } };
    serve({ "GET /api/users/me/profile": () => Response.json({ profile: { name: "Ada", emailAddress: "ada@example.com", bio: null, membershipNeeded: true, memberful, apps: [], outsideAi: null } }) });
    const { unmount } = showWorkspace("/users/me/profile?memberful=connected#top");
    expect(await screen.findByRole("alert")).toHaveTextContent("Your Memberful account is connected.");
    expect(address()).toBe("/users/me/profile#top");

    unmount();
    showWorkspace(address());
    expect(await screen.findByRole("region", { name: "Memberful" })).toHaveTextContent("Connected as Ada Lovelace (ada@example.com). You sign in with Memberful.");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("flashes what went wrong, on whatever page connecting it was started from", async () => {
    showWorkspace("/rooms/random?memberful=claimed");
    expect(await screen.findByRole("alert")).toHaveTextContent("That Memberful account is connected to someone else here.");
    expect(await roomHeading()).toHaveTextContent("random");
    expect(address()).toBe("/rooms/random");
  });
});

describe("Connect single sign-on", () => {
  const address = () => `${location.pathname}${location.search}${location.hash}`;

  it("flashes that your account at the provider is connected, taking it out of the address", async () => {
    serve({ "GET /api/users/me/profile": () => Response.json({ profile: { name: "Ada", emailAddress: "ada@example.com", bio: null, membershipNeeded: true, memberful: null, sso: null, apps: [], outsideAi: null } }) });
    showWorkspace("/users/me/profile?sso=connected#top");
    expect(await screen.findByRole("alert")).toHaveTextContent("Single sign-on connected.");
    expect(address()).toBe("/users/me/profile#top");
  });

  it("flashes what went wrong, on whatever page connecting it was started from", async () => {
    showWorkspace("/rooms/random?sso=claimed");
    expect(await screen.findByRole("alert")).toHaveTextContent("This account is already connected to another member.");
    expect(address()).toBe("/rooms/random");
  });
});

describe("Someone's profile page", () => {
  const grace: DirectoryUser = { ...withGrace.members[1]!, bio: "Wrote the first compiler", role: "member", status: "active", avatarUrl: "/users/t2/avatar?v=1" };

  it("shows someone's page at their address, marking nothing on the rail, and starts a DM with them from it", async () => {
    vi.stubGlobal("WebSocket", OpenRoomSocket);
    serve({
      "GET /api/users/u2": () => Response.json({ person: grace }),
      "POST /api/directs": () => Response.json({ room: withGrace }, { status: 201 }),
    });
    const { user } = showWorkspace("/users/u2");
    expect(await screen.findByRole("heading", { level: 1, name: "Grace" })).toBeInTheDocument();
    expect(railCurrent()).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Ping Grace" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Direct message with Grace" })).toBeInTheDocument();
    expect(location.pathname).toBe("/rooms/d1");
    expect(fetch).toHaveBeenCalledWith("/api/directs", expect.objectContaining({ method: "POST", body: JSON.stringify({ userIds: [grace.id] }) }));
    expect(within(screen.getByRole("region", { name: "DMs" })).getByRole("link", { name: "Direct message with Grace" })).toHaveAttribute("aria-current", "page");
  });

  it("stays on a page the person goes to while the DM starts, listing the DM", async () => {
    let answer = (_: Response) => {};
    serve({
      "GET /api/users/u2": () => Response.json({ person: grace }),
      "POST /api/directs": () => new Promise<Response>((resolve) => (answer = resolve)),
    });
    const { user } = showWorkspace("/users/u2");
    await user.click(await screen.findByRole("button", { name: "Ping Grace" }));
    await user.click(within(screen.getByRole("region", { name: "Rooms" })).getByRole("link", { name: /random/ }));
    expect(await roomHeading()).toHaveTextContent("random");

    await act(async () => answer(Response.json({ room: withGrace }, { status: 201 })));
    expect(location.pathname).toBe("/rooms/random");
    expect(within(screen.getByRole("region", { name: "DMs" })).getByRole("link", { name: "Direct message with Grace" })).not.toHaveAttribute("aria-current");
  });

  it("says why a DM didn't start, keeping the page", async () => {
    serve({
      "GET /api/users/u2": () => Response.json({ person: grace }),
      "POST /api/directs": () => Promise.reject(new TypeError("Failed to fetch")),
    });
    const { user } = showWorkspace("/users/u2");
    await user.click(await screen.findByRole("button", { name: "Ping Grace" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't reach Ember. Check your connection and try again.");
    expect(location.pathname).toBe("/users/u2");
    expect(screen.getByRole("button", { name: "Ping Grace" })).not.toHaveAttribute("aria-disabled");
  });

  it("loads the page again when nobody has the id, for the Worker to answer Campfire's 404 page", async () => {
    vi.mocked(loadPage).mockClear();
    serve({ "GET /api/users/nobody": () => Response.json({ error: "Not found" }, { status: 404 }) });
    showWorkspace("/users/nobody");
    await waitFor(() => expect(loadPage).toHaveBeenCalledExactlyOnceWith("/users/nobody"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("Activity filter", () => {
  const marked: SidebarRoom[] = [
    { ...rooms[0]!, unread: true, involvement: "mentions" },
    { ...rooms[1]!, unread: true, involvement: "mentions" },
    { id: "design", name: "Design", kind: "open", icon: null, unread: false, involvement: "mentions" },
  ];
  const activity = () => screen.getByRole("button", { name: "Activity" });
  // The sidebar's rooms, which workspace settings has a section named for too.
  const sidebarRooms = () =>
    within(within(screen.getByRole("complementary", { name: "Conversations" })).getByRole("region", { name: "Rooms" }))
      .getAllByRole("link")
      .map((link) => link.textContent!.replace(/^#/, "") + (within(link).queryByRole("img", { name: "Favorite" }) ? "★" : ""));
  const roomLink = (name: RegExp) => within(screen.getByRole("complementary", { name: "Conversations" })).getByRole("link", { name });

  /** A workspace socket that welcomes Ada, then says random has been marked unread for her. */
  class MarkingSocket extends QuietSocket {
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    constructor(url: string) {
      super();
      if (!url.includes("/api/socket")) return;
      setTimeout(() => {
        this.onopen?.();
        this.onmessage?.({ data: JSON.stringify({ type: "welcome", you: ada }) });
        this.onmessage?.({ data: JSON.stringify({ type: "room.unread", roomId: "random", at: NOON }) });
      });
    }
  }

  it("counts the conversations marked unread but the one shown, and shows only them while it's on", async () => {
    serve({ "GET /api/sidebar": () => Response.json(roomList(marked)) });
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await waitFor(() => expect(activity()).toHaveAccessibleDescription("1 unread"));
    await user.click(activity());
    expect(activity()).toHaveAttribute("aria-pressed", "true");
    expect(sidebarRooms()).toEqual(["random"]);
    expect(railCurrent()).toEqual([]);

    await user.click(activity());
    expect(activity()).toHaveAttribute("aria-pressed", "false");
    expect(sidebarRooms()).toEqual(["general", "random", "Design"]);
    expect(railCurrent()).toEqual(["Home"]);
  });

  it("counts a room as it's marked", async () => {
    vi.stubGlobal("WebSocket", MarkingSocket);
    showWorkspace("/rooms/general");
    await roomHeading();
    await waitFor(() => expect(activity()).toHaveAccessibleDescription("1 unread"));
  });

  it("leaves out a room you've muted, but for one with a mention of you", async () => {
    const muted: SidebarRoom[] = [
      { ...rooms[0]!, unread: true, involvement: "nothing" },
      { ...rooms[1]!, unread: true, involvement: "nothing" },
      { id: "design", name: "Design", kind: "open", icon: null, unread: true, mentionCount: 1, involvement: "nothing" },
    ];
    serve({ "GET /api/sidebar": () => Response.json(roomList(muted)) });
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await waitFor(() => expect(activity()).toHaveAccessibleDescription("1 unread"));
    await user.click(activity());
    // By its room's id, since its count's words are part of its text.
    const rows = within(within(screen.getByRole("complementary", { name: "Conversations" })).getByRole("region", { name: "Rooms" })).getAllByRole("link");
    expect(rows.map((row) => row.dataset.roomId)).toEqual(["design"]);
  });

  it("turns off when you follow a rail or sidebar link, and stays on through other navigation", async () => {
    serve({
      "GET /api/sidebar": () => Response.json(roomList(marked)),
      "GET /api/searches?q=": () => Response.json({ search: null, matches: [], next: null, rooms: [], recent: [] }),
    });
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(activity());
    act(() => navigate("/account/edit"));
    expect(await communitySettings()).toBeInTheDocument();
    expect(activity()).toHaveAttribute("aria-pressed", "true");
    act(() => navigate("/searches"));
    expect(await screen.findByRole("heading", { name: "Find a conversation" })).toBeInTheDocument();
    // With no room shown, general counts too.
    expect(sidebarRooms()).toEqual(["general", "random"]);

    await user.click(roomLink(/random/));
    expect(await roomHeading()).toHaveTextContent("random");
    expect(activity()).toHaveAttribute("aria-pressed", "false");

    await user.click(activity());
    await user.click(screen.getByRole("link", { name: "Workspace" }));
    expect(activity()).toHaveAttribute("aria-pressed", "false");
  });

  it("stays on when a link opens somewhere else", async () => {
    serve({ "GET /api/sidebar": () => Response.json(roomList(marked)) });
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(activity());
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }]) {
      // Keeps jsdom, which can't open a tab, from following the link once the page has had the click.
      document.addEventListener("click", (event) => event.preventDefault(), { once: true });
      fireEvent.click(roomLink(/random/), init);
    }
    expect(activity()).toHaveAttribute("aria-pressed", "true");
    expect(location.pathname).toBe("/rooms/general");
  });

  it("stays on while unsaved changes keep you on the page, and turns off once they let you go", async () => {
    serve({ "GET /api/sidebar": () => Response.json(roomList(marked)), "GET /api/rooms/general/settings": () => Response.json(generalSettings) });
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(activity());
    const changeSettings = async () => {
      act(() => navigate("/rooms/opens/general/edit"));
      await user.type(await screen.findByRole("textbox", { name: "Room name" }), "s");
    };
    await changeSettings();

    await user.click(screen.getByRole("link", { name: "Workspace" }));
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(location.pathname).toBe("/rooms/opens/general/edit");
    expect(activity()).toHaveAttribute("aria-pressed", "true");
    // Going elsewhere afterwards some other way leaves it on.
    await user.click(screen.getByRole("link", { name: "Go Back" }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Room order and permissions" })).toBeInTheDocument();
    expect(activity()).toHaveAttribute("aria-pressed", "true");

    await changeSettings();
    await user.click(screen.getByRole("link", { name: "Home" }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    expect(await roomHeading()).toHaveTextContent("general");
    expect(activity()).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps the drawer open on a phone, turning on or off, and filters the drawer's rooms", async () => {
    serve({ "GET /api/sidebar": () => Response.json(roomList(marked)) });
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(screen.getByRole("button", { name: "Open conversations" }));
    const drawer = screen.getByRole("dialog", { name: "Conversations" });
    await user.click(within(drawer).getByRole("button", { name: "Activity" }));
    expect(screen.getByRole("dialog", { name: "Conversations" })).toBe(drawer);
    expect(within(drawer).getAllByRole("link", { name: /random|general|Design/ }).map((link) => link.textContent)).toEqual(["#random"]);
    await user.click(within(drawer).getByRole("button", { name: "Activity" }));
    expect(screen.getByRole("dialog", { name: "Conversations" })).toBe(drawer);
    expect(within(drawer).getByRole("button", { name: "Activity" })).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps the drawer open on a phone as Activity, pressed there on community settings' pages, goes home, filtering its conversations", async () => {
    serve({ "GET /api/sidebar": () => Response.json(roomList(marked)) });
    const { user } = showWorkspace("/account/edit");
    await communitySettings();
    await user.click(screen.getByRole("button", { name: "Open navigation", expanded: false }));
    await user.click(within(screen.getByRole("dialog", { name: "Navigation" })).getByRole("button", { name: "Activity" }));
    // Home goes on to the last room, which shows under the drawer.
    await waitFor(() => expect(location.pathname).toMatch(/^\/rooms\/\w+$/));
    const drawer = await screen.findByRole("dialog", { name: "Conversations" });
    expect(within(drawer).getByRole("button", { name: "Activity" })).toHaveAttribute("aria-pressed", "true");
    // The room home went on to is read, so Activity leaves it out.
    const unread = within(drawer).getAllByRole("link", { name: /random|general|Design/ });
    expect(unread).toHaveLength(1);

    // Going on to another page closes it, as ever.
    await user.click(unread[0]!);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});

describe("Conversations sidebar", () => {
  it("switches rooms from the sidebar and puts the room in the address", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    const sidebar = screen.getAllByRole("region", { name: "Rooms" })[0]!;
    await user.click(within(sidebar).getByRole("link", { name: /random/ }));
    expect(await roomHeading()).toHaveTextContent("random");
    expect(location.pathname).toBe("/rooms/random");
  });

  it("marks the room a link to one of its messages opens", async () => {
    showWorkspace("/rooms/random/@m1");
    expect(await roomHeading()).toHaveTextContent("random");
    const sidebar = screen.getAllByRole("region", { name: "Rooms" })[0]!;
    expect(within(sidebar).getByRole("link", { name: /random/ })).toHaveAttribute("aria-current", "page");
  });
});

describe("Live sidebar updates", () => {
  beforeEach(() => {
    WorkspaceSocket.last = null;
    vi.stubGlobal("WebSocket", WorkspaceSocket);
  });

  it("shows rooms as they're made and changed anywhere, the one shown included", async () => {
    showWorkspace("/rooms/general");
    await roomHeading();
    await workspaceSends({ type: "room.saved", room: { id: "design", name: "Design", kind: "open", icon: null } });
    expect(sidebarRooms()).toEqual(["general", "random", "Design"]);

    await workspaceSends({ type: "room.saved", room: { ...rooms[0]!, name: "plans" } });
    expect(sidebarRooms()).toEqual(["plans", "random", "Design"]);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("plans");
    expect(await screen.findByRole("textbox", { name: "Write a message" })).toHaveAttribute("placeholder", "Message #plans");
  });

  it("keeps the room shown on screen, saying it was deleted, when the workspace socket says it's gone before the room's own does", async () => {
    showWorkspace("/rooms/random");
    await roomHeading();
    await workspaceSends({ type: "room.gone", roomId: "random" });
    expect(sidebarRooms()).toEqual(["general"]);
    expect(screen.getByRole("alert")).toHaveTextContent("This room was deleted.");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("random");
    expect(screen.queryByRole("textbox", { name: "Write a message" })).not.toBeInTheDocument();
    expect(location.pathname).toBe("/rooms/random");
  });

  it("shows a room said to be gone as it is once the workspace socket brings it back, as when someone is put back in it", async () => {
    showWorkspace("/rooms/random");
    await roomHeading();
    await workspaceSends({ type: "room.gone", roomId: "random" });
    expect(screen.getByRole("alert")).toHaveTextContent("This room was deleted.");

    await workspaceSends({ type: "room.saved", room: rooms[1]! });
    expect(sidebarRooms()).toEqual(["general", "random"]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(await screen.findByRole("textbox", { name: "Write a message" })).toHaveAttribute("placeholder", "Message #random");
  });

  it("connects again to a room its own socket found gone once the workspace socket brings it back", async () => {
    // The room's first socket finds it gone, as when Ada has been taken out of it, and the next lets her in.
    let roomSockets = 0;
    class ReturningRoom extends WorkspaceSocket {
      onclose: ((event: { code: number }) => void) | null = null;
      constructor(url: string) {
        super(url);
        if (!url.includes("/api/rooms/random/socket")) return;
        const first = ++roomSockets === 1;
        setTimeout(() => {
          this.onopen?.();
          if (first) this.onclose?.({ code: CloseCode.NotFound });
          else this.onmessage?.({ data: JSON.stringify({ type: "welcome", you: ada, messages: [], present: [ada], hasMore: false }) });
        });
      }
    }
    vi.stubGlobal("WebSocket", ReturningRoom);
    serve({ "GET /api/me": () => Response.json({ user: ada }) });
    showWorkspace("/rooms/random");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("This room was deleted."));
    // The page takes the room out of the sidebar in an effect, just after it says so.
    await waitFor(() => expect(sidebarRooms()).toEqual(["general"]));

    await workspaceSends({ type: "room.saved", room: rooms[1]! });
    expect(await screen.findByRole("textbox", { name: "Write a message" })).toHaveAttribute("placeholder", "Message #random");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(sidebarRooms()).toEqual(["general", "random"]);
    expect(roomSockets).toBe(2);
  });

  it("takes a room that's gone out of the sidebar, leaving the room shown as it is", async () => {
    showWorkspace("/rooms/general");
    await roomHeading();
    await workspaceSends({ type: "room.gone", roomId: "random" });
    expect(sidebarRooms()).toEqual(["general"]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(await screen.findByRole("textbox", { name: "Write a message" })).toHaveAttribute("placeholder", "Message #general");
  });
});

describe("Star rooms", () => {
  const design: Room = { id: "design", name: "Design", kind: "open", icon: null };
  const star = () => screen.getByRole("button", { name: "Favorite room" });

  it("lists your starred rooms first, and stars the room shown from its header, moving it up", async () => {
    const answered = { rooms: ["random", "design"], version: 2 };
    serve({
      "GET /api/sidebar": () => Response.json(roomList([...rooms, design], ["random"])),
      "PUT /api/rooms/design/favorite": () => Response.json({ favorites: answered }),
    });
    const { user } = showWorkspace("/rooms/design");
    expect(await roomHeading()).toHaveTextContent("Design");
    expect(sidebarRooms()).toEqual(["random★", "general", "Design"]);
    expect(star()).toHaveAttribute("aria-pressed", "false");

    await user.click(star());
    expect(star()).toHaveAttribute("aria-pressed", "true");
    expect(sidebarRooms()).toEqual(["random★", "Design★", "general"]);
  });

  it("keeps the room where it was when its star isn't saved", async () => {
    serve({ "PUT /api/rooms/random/favorite": () => Response.json({ error: "You can't star that room" }, { status: 403 }) });
    const { user } = showWorkspace("/rooms/random");
    await roomHeading();

    await user.click(star());
    expect(star().nextElementSibling).toHaveRole("status");
    expect(star().nextElementSibling).toHaveTextContent("Couldn’t save your favorite. Please try again.");
    expect(star()).toHaveAttribute("aria-pressed", "false");
    expect(sidebarRooms()).toEqual(["general", "random"]);
  });
});

describe("Move between rooms with Alt and an arrow", () => {
  const design: Room = { id: "design", name: "Design", kind: "open", icon: null };
  /** Presses Alt and `key`, and Shift too when `shift` says so, on whatever has the focus. */
  const altArrow = (key: "ArrowUp" | "ArrowDown", shift = false) => fireEvent.keyDown(document.activeElement ?? document.body, { key, altKey: true, shiftKey: shift });

  it("opens the room or DM above or below the one shown, in the sidebar's order, stopping at either end", async () => {
    serve({ "GET /api/sidebar": () => Response.json(roomList([...rooms, design, withGrace], ["random"])) });
    showWorkspace("/rooms/random");
    expect(await roomHeading()).toHaveTextContent("random");
    expect(sidebarRooms()).toEqual(["random★", "general", "Design"]);

    altArrow("ArrowUp");
    expect(location.pathname).toBe("/rooms/random");
    for (const room of ["general", "design", "d1"]) {
      expect(altArrow("ArrowDown")).toBe(false);
      await waitFor(() => expect(location.pathname).toBe(`/rooms/${room}`));
    }
    altArrow("ArrowDown");
    expect(location.pathname).toBe("/rooms/d1");
    altArrow("ArrowUp");
    await waitFor(() => expect(location.pathname).toBe("/rooms/design"));
  });

  it("opens the nearest room marked unread with Shift too, and does nothing when there's none that way", async () => {
    const list = roomList([...rooms, design, withGrace]);
    serve({ "GET /api/sidebar": () => Response.json({ ...list, rooms: list.rooms.map((room) => ({ ...room, unread: room.id === withGrace.id })) }) });
    showWorkspace("/rooms/design");
    expect(await roomHeading()).toHaveTextContent("Design");

    altArrow("ArrowUp", true);
    expect(location.pathname).toBe("/rooms/design");
    altArrow("ArrowDown", true);
    await waitFor(() => expect(location.pathname).toBe("/rooms/d1"));
  });

  it("still moves a focused starred row with Shift held too, as before", async () => {
    serve({
      "GET /api/sidebar": () => Response.json(roomList([...rooms, design], ["design", "random"])),
      "PUT /api/sidebar/order": () => Response.json({ favorites: { rooms: ["random", "design"], version: 1 } }),
    });
    showWorkspace("/rooms/design");
    expect(await roomHeading()).toHaveTextContent("Design");

    within(screen.getByRole("region", { name: "Rooms" })).getByRole("link", { name: /Design/ }).focus();
    expect(altArrow("ArrowDown", true)).toBe(false);
    await waitFor(() => expect(sidebarRooms()).toEqual(["random★", "Design★", "general"]));
    expect(location.pathname).toBe("/rooms/design");
  });

  it("goes by the rooms Activity shows while it's on", async () => {
    const list = roomList([...rooms, design], []);
    serve({ "GET /api/sidebar": () => Response.json({ ...list, rooms: list.rooms.map((room) => ({ ...room, unread: room.id === "design" })) }) });
    showWorkspace("/rooms/general");
    expect(await roomHeading()).toHaveTextContent("general");
    await userEvent.click(screen.getByRole("button", { name: "Activity" }));

    // random sits between general and Design in the full list, but Activity leaves it out.
    altArrow("ArrowDown");
    await waitFor(() => expect(location.pathname).toBe("/rooms/design"));
  });

  it("moves a focused starred room's row instead, and leaves the keys to a dialog", async () => {
    serve({
      "GET /api/sidebar": () => Response.json(roomList([...rooms, design], ["random", "design"])),
      "PUT /api/sidebar/order": () => Response.json({ favorites: { rooms: ["design", "random"], version: 1 } }),
    });
    const { user } = showWorkspace("/rooms/random");
    await roomHeading();
    const row = within(screen.getByRole("region", { name: "Rooms" })).getByRole("link", { name: /Design/ });
    row.focus();
    altArrow("ArrowUp");
    await waitFor(() => expect(sidebarRooms()).toEqual(["Design★", "random★", "general"]));
    expect(location.pathname).toBe("/rooms/random");

    await user.click(screen.getByRole("link", { name: "DMs" }));
    const dialog = await screen.findByRole("combobox", { name: "Search people" });
    expect(fireEvent.keyDown(dialog, { key: "ArrowDown", altKey: true })).toBe(true);
    expect(location.pathname).toBe("/rooms/random");
  });

  it("leaves the keys to a native dialog, like the image viewer's", async () => {
    showWorkspace("/rooms/random");
    await roomHeading();
    const viewer = document.body.appendChild(document.createElement("dialog"));
    const close = viewer.appendChild(document.createElement("button"));
    try {
      expect(fireEvent.keyDown(close, { key: "ArrowDown", altKey: true })).toBe(true);
      expect(location.pathname).toBe("/rooms/random");
    } finally {
      viewer.remove();
    }
  });
});

describe("New line over the messages that came while a room was unread", () => {
  const grace = { id: "u2", name: "Grace" };
  const said: Message = { id: "m1", clientMessageId: "m1", roomId: "random", creator: grace, body: "Morning", plainText: "Morning", mentions: [], createdAt: NOON, updatedAt: NOON, editedAt: null, boosts: [] };
  /** The workspace socket, and rooms' sockets, which welcome Ada into random with Grace's message, and into any other room with none. */
  class RandomSocket extends WorkspaceSocket {
    constructor(url: string) {
      super(url);
      if (!url.includes("/api/rooms/")) return;
      setTimeout(() => {
        this.readyState = QuietSocket.OPEN;
        this.onopen?.();
        const messages = url.includes("/api/rooms/random/") ? [said] : [];
        this.onmessage?.({ data: JSON.stringify({ type: "welcome", you: ada, messages, present: [ada], hasMore: false }) });
      });
    }
  }
  const newLine = () => screen.queryByRole("separator", { name: "New messages" });

  it("draws New over the first message in a room opened while it's marked unread, but not once it's read and opened again", async () => {
    vi.stubGlobal("WebSocket", RandomSocket);
    const list = roomList(rooms);
    serve({ "GET /api/sidebar": () => Response.json({ ...list, rooms: list.rooms.map((room) => (room.id === "random" ? { ...room, unread: true, unreadSince: NOON } : room)) }) });
    showWorkspace("/rooms/general");
    await roomHeading();
    expect(newLine()).not.toBeInTheDocument();

    act(() => navigate("/rooms/random"));
    expect(await screen.findByRole("separator", { name: "New messages" })).toBeVisible();

    // Opening it read it, as the server tells the tab.
    await workspaceSends({ type: "room.read", roomId: "random" });
    expect(newLine()).toBeVisible();
    act(() => navigate("/rooms/general"));
    await waitFor(() => expect(newLine()).not.toBeInTheDocument());
    act(() => navigate("/rooms/random"));
    expect(await screen.findByText("Morning")).toBeVisible();
    expect(newLine()).not.toBeInTheDocument();
  });
});

describe("Keyboard shortcuts", () => {
  const shortcuts = () => screen.queryByRole("dialog", { name: "Keyboard shortcuts" });

  it("opens on Ctrl+/ from the composer, closes on Escape, handing focus back, and stays shut over another dialog", async () => {
    vi.stubGlobal("WebSocket", OpenRoomSocket);
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    const composer = await screen.findByRole("textbox", { name: "Write a message" });
    await user.click(composer);
    expect(fireEvent.keyDown(composer, { key: "/", ctrlKey: true })).toBe(false);
    expect(await screen.findByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(shortcuts()).not.toBeInTheDocument());
    await waitFor(() => expect(composer).toHaveFocus());

    await user.click(screen.getByRole("link", { name: "DMs" }));
    expect(fireEvent.keyDown(screen.getByRole("combobox", { name: "Search people" }), { key: "/", ctrlKey: true })).toBe(true);
    expect(shortcuts()).not.toBeInTheDocument();
  });

  it("stays shut over a native modal dialog, which has no role attribute", async () => {
    vi.stubGlobal("WebSocket", OpenRoomSocket);
    showWorkspace("/rooms/general");
    await roomHeading();
    const modal = document.createElement("dialog");
    const button = document.createElement("button");
    button.textContent = "Allow";
    modal.append(button);
    document.body.append(modal);
    modal.showModal();
    try {
      expect(fireEvent.keyDown(button, { key: "/", ctrlKey: true })).toBe(true);
      expect(shortcuts()).not.toBeInTheDocument();
    } finally {
      modal.remove();
    }
  });
});

describe("Welcome card for administrators, until they dismiss it", () => {
  const invited = { ...roomList(rooms), invitation: { roomId: "general", joinCode: "aB3d-Ef5h-iJ7k" } };
  const card = () => screen.queryByRole("heading", { name: "Welcome to Ember" });
  /** Shows general with the welcome card, its dismissal answered by `answer`. */
  async function showCard(answer: () => Response) {
    vi.stubGlobal("WebSocket", OpenRoomSocket);
    serve({ "GET /api/sidebar": () => Response.json(invited), "DELETE /api/sidebar/invitation": answer });
    const shown = showWorkspace("/rooms/general");
    return { ...shown, dismiss: await screen.findByRole("button", { name: "Dismiss welcome card" }) };
  }

  it("takes the welcome card away once its × has saved that it's dismissed", async () => {
    const { dismiss, user } = await showCard(() => new Response(null, { status: 204 }));
    await user.click(dismiss);
    await waitFor(() => expect(card()).not.toBeInTheDocument());
    expect(vi.mocked(fetch).mock.calls.filter(([input, init]) => String(input) === "/api/sidebar/invitation" && init?.method === "DELETE")).toHaveLength(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the card when the dismissal isn't saved, saying why", async () => {
    const { dismiss, user } = await showCard(() => Response.json({ error: "Workspace unavailable" }, { status: 503 }));
    await user.click(dismiss);
    expect(await screen.findByRole("alert")).toHaveTextContent("Workspace unavailable");
    expect(card()).toBeInTheDocument();
    expect(dismiss).not.toHaveAttribute("aria-disabled");
  });

  it("goes to sign in when the dismissal finds the session gone", async () => {
    const { dismiss, onSessionChanged, user } = await showCard(() => Response.json({ error: "Not signed in" }, { status: 401 }));
    await user.click(dismiss);
    await waitFor(() => expect(onSessionChanged).toHaveBeenCalledWith(null));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("Shared room order", () => {
  /** The rooms `order` lists, top to bottom, by the names of their links to their settings. */
  const roomsIn = (order: HTMLElement) => within(order).getAllByRole("link").map((link) => link.getAttribute("aria-label")!.replace("Settings for ", ""));

  it("puts the sidebar's rooms in the order an administrator saves on workspace settings, after their stars", async () => {
    const design: Room = { id: "design", name: "Design", kind: "open", icon: null };
    let sharedOrder: RoomId[] = ["general"];
    serve({
      "GET /api/sidebar": () => Response.json(roomList([...rooms, design], ["random"], sharedOrder)),
      "GET /api/account": () => Response.json({ ...workspaceSettings, canAdminister: true }),
      "PUT /api/account/room_order": () => Response.json({ sharedOrder: (sharedOrder = ["design", "general", "random"]) }),
    });
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    expect(sidebarRooms()).toEqual(["random★", "general", "Design"]);
    act(() => navigate("/account/edit#channel-settings"));
    const order = await screen.findByRole("list", { name: "Room order" });
    expect(roomsIn(order)).toEqual(["general", "random", "Design"]);

    // Design up to the top.
    const designRow = within(order).getAllByRole("listitem")[2]!;
    for (let moves = 0; moves < 2; moves++) fireEvent.keyDown(designRow, { key: "ArrowUp", altKey: true });
    expect(roomsIn(order)).toEqual(["Design", "general", "random"]);
    await user.click(screen.getByRole("button", { name: "Save order" }));
    expect(await screen.findByText("Room order saved for everyone.")).toBeInTheDocument();
    expect(roomsIn(order)).toEqual(["Design", "general", "random"]);
    await user.click(screen.getByRole("link", { name: "Go Back" }));
    await roomHeading();
    expect(sidebarRooms()).toEqual(["random★", "Design", "general"]);
  });

  it("loads the rooms again once a save is answered, so an answer that comes after a newer order has loaded doesn't stay", async () => {
    WorkspaceSocket.last = null;
    vi.stubGlobal("WebSocket", WorkspaceSocket);
    // So a new order loads at once, rather than at a random time up to 5 seconds later.
    vi.spyOn(Math, "random").mockReturnValue(0);
    const design: Room = { id: "design", name: "Design", kind: "open", icon: null };
    let sharedOrder: RoomId[] = [];
    let answer = (_: Response) => {};
    serve({
      "GET /api/sidebar": () => Response.json(roomList([...rooms, design], [], sharedOrder)),
      "GET /api/account": () => Response.json({ ...workspaceSettings, canAdminister: true }),
      "PUT /api/account/room_order": () => new Promise((resolve) => (answer = resolve)),
    });
    const { user } = showWorkspace("/account/edit#channel-settings");
    const order = await screen.findByRole("list", { name: "Room order" });
    await waitFor(() => expect(roomListRequests()).toBe(2));
    fireEvent.keyDown(within(order).getAllByRole("listitem")[1]!, { key: "ArrowUp", altKey: true });
    await user.click(screen.getByRole("button", { name: "Save order" }));

    // Another administrator saves after this one, and their order loads before this one's answer comes.
    sharedOrder = ["random", "general", "design"];
    act(() => WorkspaceSocket.last!.onmessage?.({ data: JSON.stringify({ type: "rooms.reordered" }) }));
    await waitFor(() => expect(roomListRequests()).toBe(3));
    await act(async () => answer(Response.json({ sharedOrder: ["general", "design", "random"] })));
    await waitFor(() => expect(roomListRequests()).toBe(4));
    await user.click(screen.getByRole("link", { name: "Go Back" }));
    await roomHeading();
    await waitFor(() => expect(sidebarRooms()).toEqual(["random", "general", "Design"]));
  });

  it("says nothing when the rooms don't load again after a save, whose answer has put its order in place", async () => {
    let sidebar = () => Response.json(roomList(rooms));
    serve({
      "GET /api/sidebar": () => sidebar(),
      "GET /api/account": () => Response.json({ ...workspaceSettings, canAdminister: true }),
      "PUT /api/account/room_order": () => Response.json({ sharedOrder: ["random", "general"], sections: [] }),
    });
    const { user } = showWorkspace("/account/edit#channel-settings");
    const order = await screen.findByRole("list", { name: "Room order" });
    sidebar = () => Response.json({ error: "Workspace unavailable" }, { status: 503 });
    fireEvent.keyDown(within(order).getAllByRole("listitem")[1]!, { key: "ArrowUp", altKey: true });
    await user.click(screen.getByRole("button", { name: "Save order" }));
    expect(await screen.findByText("Room order saved for everyone.")).toBeInTheDocument();
    await waitFor(() => expect(roomListRequests()).toBe(2));
    expect(roomsIn(order)).toEqual(["random", "general"]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("Sidebar sections", () => {
  it("says why when the sidebar doesn't load again once a section is made, as workspace settings list its sections", async () => {
    let sidebar = () => Response.json(roomList(rooms));
    serve({
      "GET /api/sidebar": () => sidebar(),
      "GET /api/account": () => Response.json({ ...workspaceSettings, canAdminister: true }),
      "POST /api/account/sections": () => Response.json({ section: { id: "s1", name: "Engineering" } }, { status: 201 }),
    });
    const { user } = showWorkspace("/account/edit#channel-settings");
    await screen.findByRole("list", { name: "Room order" });
    sidebar = () => Response.json({ error: "Workspace unavailable" }, { status: 503 });
    await user.click(screen.getByRole("button", { name: "New section" }));
    const dialog = screen.getByRole("dialog", { name: "New section" });
    await user.type(within(dialog).getByRole("textbox", { name: "Section name" }), "Engineering");
    await user.click(within(dialog).getByRole("button", { name: "Create section" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Workspace unavailable");
    expect(roomListRequests()).toBe(2);
  });
});

describe("Stay signed in, per device", () => {
  it("goes back to sign-in when the server no longer accepts the session", async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ error: "Not signed in" }, { status: 401 }));
    const { onSignOut, onSessionChanged } = showWorkspace();
    await waitFor(() => expect(onSessionChanged).toHaveBeenCalledWith(null));
    // The session is already gone, so there's nothing to sign out of.
    expect(onSignOut).not.toHaveBeenCalled();
  });

  it("goes back to sign-in when asking for the list again finds the session gone", async () => {
    const answers = [Response.json(roomList(rooms)), Response.json({ error: "Not signed in" }, { status: 401 })];
    serve({ "GET /api/sidebar": () => answers.shift()! });
    const { onSessionChanged } = showWorkspace("/rooms/secret");
    await waitFor(() => expect(onSessionChanged).toHaveBeenCalledWith(null));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    ["a room's settings", "/rooms/opens/general/edit", "GET /api/rooms/general/settings"],
    ["workspace settings", "/account/edit", "GET /api/account"],
  ])("goes back to sign-in when %s find the session gone", async (_, path, request) => {
    serve({ [request]: () => Response.json({ error: "Not signed in" }, { status: 401 }) });
    const { onSessionChanged } = showWorkspace(path);
    await waitFor(() => expect(onSessionChanged).toHaveBeenCalledWith(null));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("goes back to sign-in when a page that was left finds the session gone", async () => {
    let answer = (_: Response) => {};
    serve({ "GET /api/rooms/new": () => Response.json({ people: [ada], sections: [] }), "POST /api/rooms": () => new Promise((resolve) => (answer = resolve)) });
    const { onSessionChanged, user } = showWorkspace("/rooms/opens/new");
    await user.type(await screen.findByRole("textbox", { name: "Room name" }), "{Enter}");
    act(() => navigate("/account/edit"));
    await act(async () => answer(Response.json({ error: "Not signed in" }, { status: 401 })));
    expect(onSessionChanged).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("says nothing more once another person's workspace has taken its place", async () => {
    let answer = (_: Response) => {};
    serve({ "GET /api/rooms/new": () => Response.json({ people: [ada], sections: [] }), "POST /api/rooms": () => new Promise((resolve) => (answer = resolve)) });
    const { onSessionChanged, unmount, user } = showWorkspace("/rooms/opens/new");
    await user.type(await screen.findByRole("textbox", { name: "Room name" }), "{Enter}");
    // As App replaces it when another tab signs in as someone else.
    unmount();
    await act(async () => answer(Response.json({ error: "Not signed in" }, { status: 401 })));
    expect(onSessionChanged).not.toHaveBeenCalled();
  });

  it("says nothing of the list asked again once another person's workspace has taken its place", async () => {
    let answer = (_: Response) => {};
    const answers = [() => Response.json(roomList(rooms)), () => new Promise<Response>((resolve) => (answer = resolve))];
    serve({ "GET /api/sidebar": () => answers.shift()!() });
    const { onSessionChanged, unmount } = showWorkspace("/rooms/secret");
    await waitFor(() => expect(roomListRequests()).toBe(2));
    unmount();
    await act(async () => answer(Response.json({ error: "Not signed in" }, { status: 401 })));
    expect(onSessionChanged).not.toHaveBeenCalled();
  });
});

describe("Conversations drawer on phones", () => {
  it("opens the rail and rooms in a drawer, and closes it after you pick a room", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(screen.getByRole("button", { name: "Open conversations" }));
    const drawer = screen.getByRole("dialog", { name: "Conversations" });
    expect(within(drawer).getByRole("navigation", { name: "Workspace" })).toBeInTheDocument();
    expect(within(drawer).getByRole("complementary", { name: "Conversations" })).toBeInTheDocument();
    await user.click(within(drawer).getByRole("link", { name: /random/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await roomHeading()).toHaveTextContent("random");
  });

  it("names its button for what it does next, and focuses Close conversations when it opens", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    const open = screen.getByRole("button", { name: "Open conversations", expanded: false });
    await user.click(open);
    const drawer = screen.getByRole("dialog", { name: "Conversations" });
    // The header's button now closes it, and the drawer hides it from screen readers with the rest of the page.
    expect(open).toHaveAttribute("aria-label", "Close conversations");
    expect(open).toHaveAttribute("aria-expanded", "true");
    expect(drawer).not.toContainElement(open);
    await waitFor(() => expect(open).toHaveAttribute("aria-hidden", "true"));
    const close = within(drawer).getByRole("button", { name: "Close conversations" });
    expect(close).toHaveFocus();
    // Iconoir's menu and xmark.
    expect(open.querySelector("svg")).toHaveClass("iconoir-menu", "size-[22px]");
    expect(close.querySelector("svg")).toHaveClass("iconoir-xmark", "size-5");
  });

  it("puts its close button first in the conversations' tab order", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(screen.getByRole("button", { name: "Open conversations" }));
    const drawer = screen.getByRole("dialog");
    await user.tab();
    expect(within(drawer).getByRole("button", { name: "Search Analytical Engines" })).toHaveFocus();
    await user.tab();
    expect(within(drawer).getByRole("link", { name: "Threads" })).toHaveFocus();
    await user.tab();
    expect(within(drawer).getByRole("link", { name: /general/ })).toHaveFocus();
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(within(drawer).getByRole("link", { name: "Your profile" })).toHaveFocus();
  });

  it("closes when a rail link shows another page", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(screen.getByRole("button", { name: "Open conversations" }));
    const drawer = screen.getByRole("dialog", { name: "Conversations" });
    await user.click(within(drawer).getByRole("link", { name: "Workspace" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await communitySettings()).toBeInTheDocument();
  });

  it("closes when you follow a link to the page shown", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(screen.getByRole("button", { name: "Open conversations" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("link", { name: /general/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await user.click(screen.getByRole("link", { name: "Workspace" }));
    await user.click(screen.getByRole("button", { name: "Open navigation" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("link", { name: "Workspace" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(location.pathname).toBe("/account/edit");
  });

  it("stays open when a link to the page shown opens somewhere else", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    const openElsewhere = (name: string | RegExp, init: MouseEventInit) => {
      // Keeps jsdom, which can't open a tab, from following the link once the page has had the click.
      document.addEventListener("click", (event) => event.preventDefault(), { once: true });
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("link", { name }), init);
    };
    await user.click(screen.getByRole("button", { name: "Open conversations" }));
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }]) openElsewhere(/general/, init);
    expect(screen.getByRole("dialog", { name: "Conversations" })).toBeInTheDocument();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.click(screen.getByRole("link", { name: "Workspace" }));
    await user.click(screen.getByRole("button", { name: "Open navigation" }));
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) openElsewhere("Workspace", init);
    expect(screen.getByRole("dialog", { name: "Navigation" })).toBeInTheDocument();
  });

  it("leaves Escape to the appearance menu while it's open over the drawer", async () => {
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    await user.click(screen.getByRole("button", { name: "Open conversations" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Appearance: System" }));
    expect(screen.getByRole("dialog", { name: "Appearance" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Appearance" })).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "Conversations" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("closes on Escape, giving focus back to its button", async () => {
    const { user } = showWorkspace();
    await roomHeading();
    await user.click(screen.getByRole("button", { name: "Open conversations" }));
    expect(screen.getByRole("dialog", { name: "Conversations" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Open conversations" })).toHaveFocus());
  });
});

describe("Landmarks and names", () => {
  it("skips to the main content from the first thing Tab reaches, leaving the address as it is", async () => {
    vi.stubGlobal("WebSocket", OpenRoomSocket);
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();
    // The room's composer takes focus as it opens. From the top of the page, Tab reaches the link first.
    (await screen.findByRole("textbox", { name: "Write a message" })).blur();
    await user.tab();
    const skip = screen.getByRole("link", { name: "Skip to main content" });
    expect(skip).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("main")).toHaveFocus();
    expect(location.pathname + location.hash).toBe("/rooms/general");
    // Tab goes on from there into it.
    await user.tab();
    expect(screen.getByRole("main")).toContainElement(document.activeElement as HTMLElement);
  });

  it("names the landmarks: the rail and the header as navigation, the conversations, and the main content", async () => {
    showWorkspace("/rooms/general");
    await roomHeading();
    expect(screen.getByRole("navigation", { name: "Workspace" })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Page" })).toContainElement(screen.getByRole("heading", { level: 1 }));
    expect(screen.getByRole("complementary", { name: "Conversations" })).toContainElement(screen.getByRole("region", { name: "Rooms" }));
    expect(screen.getByRole("main")).toHaveAttribute("id", "main-content");
  });

  it("names the rail, the rooms, the DMs, the messages and the composer", async () => {
    vi.stubGlobal("WebSocket", OpenRoomSocket);
    showWorkspace("/rooms/general");
    await roomHeading();
    expect(screen.getByRole("navigation", { name: "Workspace" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Rooms" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "DMs" })).toBeInTheDocument();
    expect(screen.getByRole("main")).toContainElement(screen.getByRole("log", { name: "Messages in general" }));
    expect(await screen.findByRole("textbox", { name: "Write a message" })).toBeInTheDocument();
  });

  it("gives every button and link a name, icon-only ones included", async () => {
    showWorkspace("/rooms/general");
    await roomHeading();
    for (const control of [...screen.getAllByRole("button"), ...screen.getAllByRole("link")]) {
      expect(control).toHaveAccessibleName();
    }
  });
});

describe("Notification levels", () => {
  it("keeps a level another tab saves while the bell's answer is on its way", async () => {
    vi.stubGlobal("WebSocket", WorkspaceSocket);
    let answer = (_: Response) => {};
    serve({
      "GET /api/sidebar": () => Response.json(roomList(rooms)),
      "PUT /api/rooms/general/involvement": () => new Promise<Response>((resolve) => (answer = resolve)),
    });
    const { user } = showWorkspace("/rooms/general");
    await user.click(await screen.findByRole("checkbox", { name: "Notifying about @ mentions" }));
    // The socket brings the level this tab saved, then the next, which another tab saved before the answer.
    await workspaceSends({ type: "room.involvement", roomId: "general", involvement: "everything" });
    await workspaceSends({ type: "room.involvement", roomId: "general", involvement: "nothing" });
    await act(async () => answer(Response.json({ involvement: "everything" })));
    expect(screen.getByRole("checkbox", { name: "Notifications are off" })).not.toHaveAttribute("aria-disabled");
  });
});

describe("Hide a room", () => {
  const activity = () => screen.getByRole("button", { name: "Activity" });

  it("takes the room shown out of the sidebar once its bell hides it, keeping it open, and puts it back once it's shown again", async () => {
    const listed: SidebarRoom[] = [
      { ...rooms[0]!, unread: false, involvement: "nothing" },
      { ...rooms[1]!, unread: false, involvement: "mentions" },
    ];
    const levels = ["invisible", "mentions"];
    serve({
      "GET /api/sidebar": () => Response.json(roomList(listed)),
      "PUT /api/rooms/general/involvement": () => Response.json({ involvement: levels.shift() }),
    });
    const { user } = showWorkspace("/rooms/general");
    expect(await roomHeading()).toHaveTextContent("general");
    expect(sidebarRooms()).toEqual(["general", "random"]);

    await user.click(screen.getByRole("checkbox", { name: "Notifications are off" }));
    await waitFor(() => expect(sidebarRooms()).toEqual(["random"]));
    expect(screen.getByRole("checkbox", { name: "Notifications are off and room invisible in sidebar" })).toBeInTheDocument();
    expect(await roomHeading()).toHaveTextContent("general");

    await user.click(screen.getByRole("checkbox", { name: "Notifications are off and room invisible in sidebar" }));
    await waitFor(() => expect(sidebarRooms()).toEqual(["general", "random"]));
  });

  it("leaves the rooms you've hidden out of Activity's count", async () => {
    const listed: SidebarRoom[] = [
      { ...rooms[0]!, unread: false, involvement: "mentions" },
      { ...rooms[1]!, unread: true, involvement: "invisible" },
    ];
    serve({ "GET /api/sidebar": () => Response.json(roomList(listed)) });
    showWorkspace("/rooms/general");
    await roomHeading();
    expect(sidebarRooms()).toEqual(["general"]);
    expect(activity()).not.toHaveAccessibleDescription(/\d unread/);
  });
});

describe("Push subscriptions page", () => {
  it("shows your push subscriptions at their address, or at anyone's id in place of me, marking nothing on the rail, with Go Back to the last room visited", async () => {
    serve({ "GET /api/push-subscriptions": () => Response.json({ subscriptions: [{ id: 1, endpoint: "https://web.push.apple.com/abc", browser: "Safari", version: "18.0", platform: "iPhone" }] }) });
    const { user } = showWorkspace("/rooms/random");
    expect(await roomHeading()).toHaveTextContent("random");

    for (const path of ["/users/me/push_subscriptions", "/users/u2/push_subscriptions"]) {
      act(() => navigate(path));
      expect(await screen.findByRole("heading", { level: 1, name: "Push Notification Subscriptions" })).toBeInTheDocument();
      expect(await screen.findByText("Safari 18.0 on iPhone")).toBeInTheDocument();
      expect(document.title).toBe("Push notification subscriptions");
      expect(railCurrent()).toEqual([]);
    }
    await user.click(screen.getByRole("link", { name: "Go Back" }));
    expect(await roomHeading()).toHaveTextContent("random");
  });
});

describe("Chat bots page", () => {
  const bot: Bot = { id: "b1", name: "Build Bot", bio: null, role: "bot", status: "active", avatarUrl: "/users/b0t/avatar?v=1", key: "b1-Ab3dEf5hiJ7k", rooms: [] };

  it("shows the bot pages at their addresses, marking Workspace on the rail, with Go Back to the bots page, and from there to workspace settings", async () => {
    serve({
      "GET /api/account/bots": () => Response.json({ bots: [bot] }),
      "GET /api/account/bots/b1": () => Response.json({ bot: { ...bot, webhookUrl: null } }),
    });
    const { user } = showWorkspace("/account/bots");
    expect(await screen.findByRole("heading", { level: 1, name: "Chat bots" })).toBeInTheDocument();
    expect(railCurrent()).toEqual(["Workspace"]);

    await user.click(await screen.findByRole("link", { name: "Edit Build Bot" }));
    expect(await screen.findByRole("textbox", { name: "Bot name" })).toHaveValue("Build Bot");
    expect(document.title).toBe("Edit bot");
    expect(railCurrent()).toEqual(["Workspace"]);
    await user.click(screen.getByRole("link", { name: "Go Back" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Chat bots" })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Go Back" }));
    expect(await communitySettings()).toBeInTheDocument();
  });

  it("loads a bot's settings again when no active bot has the id, for the Worker to answer Campfire's 404 page", async () => {
    vi.mocked(loadPage).mockClear();
    serve({ "GET /api/account/bots/nobody": () => Response.json({ error: "Not found" }, { status: 404 }) });
    showWorkspace("/account/bots/nobody/edit");
    await waitFor(() => expect(loadPage).toHaveBeenCalledExactlyOnceWith("/account/bots/nobody/edit"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("sends a member from Add a chat bot to workspace settings, saying why", async () => {
    showWorkspace("/account/bots/new");
    expect(await screen.findByRole("alert")).toHaveTextContent("Only administrators can manage bots");
    expect(location.pathname).toBe("/account/edit");
    expect(await communitySettings()).toBeInTheDocument();
  });
});

describe("Agent pages", () => {
  const asAdministrator: Me = { ...ada, administrator: true };
  /** Ember AI on GLM-4.7 Flash. */
  const assistant: AssistantSettings = {
    accountId: "0123456789abcdef0123456789abcdef",
    model: "@cf/zai-org/glm-4.7-flash",
    models: [{ id: "@cf/zai-org/glm-4.7-flash", name: "GLM-4.7 Flash", format: "chat" }],
    most: { thinking: "high", length: "long" },
    webTools: null,
    instructions: "",
    promptTemplate: null,
    welcomes: true,
    avatarUrl: "/users/ember.abc/avatar?v=20261101120000",
    avatar: false,
    avatarResized: false,
  };
  const recap: AgentSettings = {
    id: "a1",
    name: "Recap",
    bio: null,
    role: "bot",
    status: "active",
    avatarUrl: "/users/a1/avatar?v=1",
    description: "Sums up threads into decisions and to-dos.",
    model: assistant.model,
    modelName: "GLM-4.7 Flash",
    webTools: [],
    access: "everyone",
    rooms: null,
    instructions: "Sum up the conversation so far.",
    promptTemplate: null,
    format: "chat",
    levels: { thinking: "low", length: "medium" },
    thinkingLevels: [...THINKING_LEVELS],
    avatar: false,
    avatarResized: false,
    changedBy: { id: ada.id, name: ada.name },
    changedAt: "2026-11-09T12:00:00.000Z",
  };
  /** A connected app, as its page shows it. */
  const linear = {
    id: "p1",
    name: "Linear",
    url: "https://mcp.linear.example/mcp",
    hasToken: false,
    serverName: null,
    tools: [{ name: "create_issue", title: null, description: "Creates an issue." }],
    setAside: [],
    toolsLeftOut: 0,
    toolsReadAt: "2026-11-13T10:30:00.000Z",
    connectedBy: { id: ada.id, name: ada.name },
    signIn: null,
  };
  /** What an administrator's workspace answers while Ember AI is on. */
  const withAgents = (responses: Parameters<typeof serve>[0] = {}) =>
    serve({
      "GET /api/account": () => Response.json({ ...workspaceSettings, canAdminister: true, assistant }),
      "GET /api/account/agents": () => Response.json({ agents: [recap] }),
      "GET /api/account/apps": () => Response.json({ apps: [{ id: linear.id, name: linear.name, url: linear.url, toolCount: linear.tools.length, setAside: 0, signInEnded: false, wantsAccess: false }] }),
      "POST /api/account/assistant/offered": () => Response.json(SHIPPED_MODELS),
      // The Tools card of each agent's page.
      "GET /api/account/agents/a1/tools": () => Response.json({ apps: [], outsideAi: null }),
      "GET /api/account/agents/ember/tools": () => Response.json({ apps: [], outsideAi: null }),
      ...responses,
    });
  const sectionMarked = () => within(screen.getByRole("navigation", { name: "Community settings" })).getByRole("link", { current: "page" });

  it("shows the agents' pages at their addresses from the AI assistant tab, marking it, and Admin on the rail, with Go Back to it", async () => {
    withAgents({ "GET /api/account/agents/a1": () => Response.json({ agent: recap }) });
    const { user } = showWorkspace("/account/edit#assistant-settings", asAdministrator);
    await user.click(await screen.findByRole("link", { name: "Edit Recap" }));
    expect(await screen.findByRole("textbox", { name: "Name" })).toHaveValue("Recap");
    expect(document.title).toBe("Edit agent");
    expect(railCurrent()).toEqual(["Admin"]);
    expect(sectionMarked()).toHaveTextContent("AI assistant");

    await user.click(screen.getByRole("link", { name: "Go Back" }));
    await user.click(await screen.findByRole("link", { name: "Edit Ember" }));
    expect(await screen.findByRole("region", { name: "@ember" })).toBeInTheDocument();
    expect(railCurrent()).toEqual(["Admin"]);
    expect(sectionMarked()).toHaveTextContent("AI assistant");

    await user.click(screen.getByRole("link", { name: "Go Back" }));
    await user.click(await screen.findByRole("link", { name: "New agent" }));
    expect(await screen.findByRole("heading", { level: 1, name: "New agent" })).toBeInTheDocument();
    expect(document.title).toBe("New agent");
    await user.click(screen.getByRole("link", { name: "Go Back" }));
    expect(await screen.findByRole("region", { name: "Agents" })).toBeInTheDocument();
  });

  it("shows the apps' pages at their addresses from the AI assistant tab, marking it, and Admin on the rail, with Go Back to it", async () => {
    withAgents({ "GET /api/account/apps/p1": () => Response.json({ app: linear }) });
    const { user } = showWorkspace("/account/edit#assistant-settings", asAdministrator);
    await user.click(await screen.findByRole("link", { name: "Edit Linear" }));
    expect(await screen.findByRole("textbox", { name: "Name" })).toHaveValue("Linear");
    expect(location.pathname).toBe("/account/apps/p1/edit");
    expect(document.title).toBe("Edit app");
    expect(railCurrent()).toEqual(["Admin"]);
    expect(sectionMarked()).toHaveTextContent("AI assistant");

    await user.click(screen.getByRole("link", { name: "Go Back" }));
    await user.click(await screen.findByRole("link", { name: "Connect an app" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Connect an app" })).toBeInTheDocument();
    expect(location.pathname).toBe("/account/apps/new");
    expect(document.title).toBe("Connect an app");
    expect(sectionMarked()).toHaveTextContent("AI assistant");
    await user.click(screen.getByRole("link", { name: "Go Back" }));
    expect(await screen.findByRole("region", { name: "Apps" })).toBeInTheDocument();
  });

  it("loads an app's page again when no app has the id, for the Worker to answer the 404 page", async () => {
    vi.mocked(loadPage).mockClear();
    withAgents({ "GET /api/account/apps/nothing": () => Response.json({ error: "Not found" }, { status: 404 }) });
    showWorkspace("/account/apps/nothing/edit", asAdministrator);
    await waitFor(() => expect(loadPage).toHaveBeenCalledExactlyOnceWith("/account/apps/nothing/edit"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("loads an agent's settings again when no agent has the id, for the Worker to answer the 404 page", async () => {
    vi.mocked(loadPage).mockClear();
    withAgents({ "GET /api/account/agents/nobody": () => Response.json({ error: "Not found" }, { status: 404 }) });
    showWorkspace("/account/agents/nobody/edit", asAdministrator);
    await waitFor(() => expect(loadPage).toHaveBeenCalledExactlyOnceWith("/account/agents/nobody/edit"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("sends a member from New agent, or @ember's page, to workspace settings, saying why", async () => {
    for (const path of ["/account/agents/new", "/account/agents/ember/edit"]) {
      const { unmount } = showWorkspace(path);
      expect(await screen.findByRole("alert")).toHaveTextContent("Only administrators can set up agents");
      expect(location.pathname).toBe("/account/edit");
      expect(await communitySettings()).toBeInTheDocument();
      unmount();
    }
  });
});

describe("Who's active", () => {
  it("marks the people in your DMs active or away as the workspace socket says", async () => {
    vi.stubGlobal("WebSocket", WorkspaceSocket);
    serve({ "GET /api/sidebar": () => Response.json(roomList([...rooms, withGrace])) });
    showWorkspace("/rooms/general");
    await roomHeading();
    const presence = () => screen.getByRole("link", { name: "Direct message with Grace" }).querySelector("[data-presence]")?.getAttribute("data-presence");
    expect(presence()).toBeUndefined();
    await workspaceSends({ type: "presence", active: [ada.id, "u2"], away: [] });
    expect(presence()).toBe("active");
    await workspaceSends({ type: "presence", active: [], away: ["u2"] });
    expect(presence()).toBe("away");
  });
});

describe("App icon badge", () => {
  it("badges the app with Activity's count, the conversations marked unread but the one shown, as it changes, and clears the badge at none", async () => {
    const badges = badgeTheApp();
    vi.stubGlobal("WebSocket", WorkspaceSocket);
    serve({ "GET /api/sidebar": () => Response.json(roomList([...rooms, withGrace])) });
    showWorkspace("/rooms/general");
    await roomHeading();
    await waitFor(() => expect(badges).toEqual(["cleared"]));

    await workspaceSends({ type: "room.unread", roomId: "random", at: NOON });
    await workspaceSends({ type: "room.unread", roomId: withGrace.id, at: NOON });
    // The room shown counts as read.
    await workspaceSends({ type: "room.unread", roomId: "general", at: NOON });
    await workspaceSends({ type: "room.read", roomId: "random" });
    await workspaceSends({ type: "room.read", roomId: withGrace.id });
    expect(badges).toEqual(["cleared", 1, 2, 1, "cleared"]);
  });

  it("hands the count to the desktop app, which shows notifications itself, and opens the page of one clicked there", async () => {
    const app = inTheDesktopApp();
    vi.stubGlobal("WebSocket", WorkspaceSocket);
    serve({ "GET /api/sidebar": () => Response.json(roomList(rooms)) });
    showWorkspace("/rooms/general");
    await roomHeading();
    await waitFor(() => expect(app.badges).toEqual([0]));
    await workspaceSends({ type: "room.unread", roomId: "random", at: NOON });
    expect(app.badges).toEqual([0, 1]);

    act(() => app.open("/rooms/random"));
    expect(await roomHeading()).toHaveTextContent("random");
    expect(location.pathname).toBe("/rooms/random");
  });

  it("closes the notifications of a room once it's read, here or on another device, and not before", async () => {
    const shown = (path: string) => {
      const notification = { data: { path, badge: 1 }, closed: false, close: () => void (notification.closed = true) };
      return notification;
    };
    const [random, design] = [shown("/rooms/random"), shown("/rooms/design")];
    Object.defineProperty(navigator, "serviceWorker", { value: { getRegistration: async () => ({ getNotifications: async () => [random, design] }) }, configurable: true });
    try {
      vi.stubGlobal("WebSocket", WorkspaceSocket);
      serve({ "GET /api/sidebar": () => Response.json(roomList(rooms.map((r) => (r.id === "random" ? { ...r, unread: true, unreadSince: NOON } : r)))) });
      showWorkspace("/rooms/general");
      await roomHeading();
      await workspaceSends({ type: "room.unread", roomId: "general", at: NOON });
      expect(random.closed).toBe(false);

      // Read on the laptop, it goes from the phone's notifications too.
      await workspaceSends({ type: "room.read", roomId: "random" });
      await waitFor(() => expect(random.closed).toBe(true));
      expect(design.closed).toBe(false);
    } finally {
      Reflect.deleteProperty(navigator, "serviceWorker");
    }
  });

  it("leaves the badge as it is until the list has come, as a push may have set it", async () => {
    const badges = badgeTheApp();
    serve({ "GET /api/sidebar": () => new Promise<Response>(() => {}) });
    showWorkspace("/rooms/general");
    await waitFor(() => expect(roomListRequests()).toBe(1));
    expect(badges).toEqual([]);
  });

  it("leaves the badge as it is when the list fails to come, which says nothing of what's unread", async () => {
    const badges = badgeTheApp();
    serve({ "GET /api/sidebar": () => Promise.reject(new TypeError("Failed to fetch")) });
    showWorkspace("/rooms/general");
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't reach Ember");
    expect(badges).toEqual([]);
  });
});

describe("Community settings page", () => {
  const settingsNavigation = () => screen.getByRole("navigation", { name: "Community settings" });
  const sectionMarked = () => within(settingsNavigation()).getByRole("link", { current: "page" });
  const settingsRequests = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === "/api/account").length;

  it("puts community settings' links in the sidebar's place, under a header titled Community settings, in the order they show", async () => {
    showWorkspace("/account/edit");
    expect(await communitySettings()).toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "Conversations" })).not.toBeInTheDocument();
    const header = screen.getByRole("navigation", { name: "Page" });
    expect(within(header).getByRole("heading", { level: 1, name: "Community settings" })).toBeInTheDocument();
    expect(sectionMarked()).toHaveTextContent("General");
    // Ada isn't an administrator.
    expect(within(settingsNavigation()).getAllByRole("link").map((link) => link.textContent)).toEqual(["General", "Rooms and permissions", "Membership"]);
    // The header, the links, then the page, as they show.
    const following = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(following(header, settingsNavigation())).toBe(true);
    expect(following(settingsNavigation(), screen.getByRole("main"))).toBe(true);
  });

  it("shows the section a link picks in place, marking it, without loading the settings again", async () => {
    const { user } = showWorkspace("/account/edit");
    await communitySettings();
    await user.click(screen.getByRole("link", { name: "Membership" }));
    expect(location.pathname + location.hash).toBe("/account/edit#membership-settings");
    expect(sectionMarked()).toHaveTextContent("Membership");
    expect(screen.getByRole("heading", { level: 1, name: "Membership" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1, name: "Basic community settings" })).not.toBeInTheDocument();
    expect(settingsRequests()).toBe(1);
    expect(document.title).toBe("Community settings");
  });

  it("starts a section at its top", async () => {
    const { user } = showWorkspace("/account/edit");
    await communitySettings();
    const main = screen.getByRole("main");
    main.scrollTop = 400;
    await user.click(screen.getByRole("link", { name: "Rooms and permissions" }));
    expect(main.scrollTop).toBe(0);
  });

  it("shows the room forms as part of Rooms and permissions", async () => {
    serve({ "GET /api/rooms/new": () => Response.json({ people: [ada], sections: [] }) });
    showWorkspace("/rooms/opens/new");
    await screen.findByRole("textbox", { name: "Room name" });
    expect(sectionMarked()).toHaveTextContent("Rooms and permissions");
    expect(screen.queryByRole("complementary", { name: "Conversations" })).not.toBeInTheDocument();
    expect(railCurrent()).toEqual(["Workspace"]);
  });

  it("shows settings notifications across Admin tabs when email isn't set up, and hides them for members", async () => {
    const admin = { ...ada, administrator: true };
    serve({
      "GET /api/account": () => Response.json({ ...workspaceSettings, canAdminister: true }),
      "GET /api/bots": () => Response.json({ bots: [] }),
    });
    const { user, unmount } = showWorkspace("/account/edit", admin, undefined, { emailConfigured: false });
    const notifications = await screen.findByRole("region", { name: "Settings notifications" });
    expect(notifications).toHaveTextContent("Email isn't set up");
    expect(within(notifications).getByRole("link", { name: "Set up email" })).toHaveAttribute("href", "/account/edit#email-settings");

    await user.click(within(settingsNavigation()).getByRole("link", { name: "Chat bots" }));
    const onBots = await screen.findByRole("region", { name: "Settings notifications" });
    expect(onBots).toHaveTextContent("Email isn't set up");
    await user.click(within(onBots).getByRole("link", { name: "Set up email" }));
    expect(location.pathname + location.hash).toBe("/account/edit#email-settings");
    expect(within(screen.getByRole("region", { name: "Settings notifications" })).queryByRole("link", { name: "Set up email" })).not.toBeInTheDocument();
    unmount();

    // Non-admin members never see the administrator settings notifications strip.
    showWorkspace("/account/edit", ada, undefined, { emailConfigured: false });
    await communitySettings();
    expect(screen.queryByRole("region", { name: "Settings notifications" })).not.toBeInTheDocument();
  });
});

describe("Activity filter", () => {
  it("goes home from community settings' pages with Activity, which turns on there, as they've no conversations to show", async () => {
    const { user } = showWorkspace("/account/edit");
    await communitySettings();
    await user.click(screen.getByRole("button", { name: "Activity" }));
    expect(await roomHeading()).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Activity" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("complementary", { name: "Conversations" })).toBeInTheDocument();
  });
});

describe("Conversations drawer on phones", () => {
  it("holds the rail alone on community settings' pages, named for navigation, focusing its first link as it opens", async () => {
    const { user } = showWorkspace("/account/edit");
    await communitySettings();
    await user.click(screen.getByRole("button", { name: "Open navigation", expanded: false }));
    const drawer = screen.getByRole("dialog", { name: "Navigation" });
    expect(within(drawer).getByRole("navigation", { name: "Workspace" })).toBeInTheDocument();
    expect(within(drawer).queryByRole("complementary")).not.toBeInTheDocument();
    expect(within(drawer).getByRole("link", { name: "Ember home" })).toHaveFocus();
    expect(drawer).not.toContainElement(screen.getByRole("button", { name: "Close navigation", expanded: true, hidden: true }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Open navigation" })).toHaveFocus());
  });
});

describe("Hangs", () => {
  const HANGS_ON: Account = { ...workspaceSettings.account, huddles: true };
  const preview = () => screen.queryByRole("dialog", { name: /hang (in|with)/ });
  /** The tab's hang where it shows, opened over the page or minimized to its bar. */
  const shown = () => screen.queryByRole("region", { name: /^Hang/ });
  const opened = () => (shown()?.id === "hang" ? shown() : null);
  const bar = () => (shown()?.id === "hang" ? null : shown());
  /** What the tab's hang is asked to do: opening and minimizing it show it so. */
  const controls = {
    leave: vi.fn(() => showHang(null)),
    setMuted: vi.fn(),
    setCamera: vi.fn(),
    setScreen: vi.fn(),
    setOpen: vi.fn((open: boolean) => showHang({ ...joinedHang()!, open })),
    setThread: vi.fn(),
    setDevice: vi.fn(),
    setCameraSize: vi.fn(),
    switchCamera: vi.fn(),
    invite: vi.fn(() => true),
    setSticker: vi.fn(),
    react: vi.fn(),
  } satisfies HangControls;
  /** The tab's camera, on: one that doesn't say which way it faces, as a computer's doesn't. */
  const CAMERA = { getVideoTracks: () => [] } as unknown as MediaStream;
  /** The screen the tab shares. */
  const SCREEN = { getVideoTracks: () => [] } as unknown as MediaStream;
  /** Joins `roomId`'s hang as the preview would, without a microphone or a camera. */
  const join = (roomId: string) => act(() => joinHang({ roomId, muted: false, microphone: null, camera: null, speakerId: "" }));
  /** Serves `sidebar` as this person's rooms, and a search that finds nothing, as the search box and its page ask, and whatever `more` answers. */
  const serveRooms = (sidebar: object = roomList(rooms), more: Parameters<typeof serve>[0] = {}) =>
    serve({
      "GET /api/sidebar": () => Response.json(sidebar),
      "GET /api/searches?q=": () => Response.json({ search: null, matches: [], next: null, rooms: [], recent: [] }),
      ...more,
    });

  beforeEach(() => {
    vi.stubGlobal("WebSocket", WorkspaceSocket);
    serveRooms();
    for (const control of Object.values(controls)) control.mockClear();
    // Joining lets the tab into the hang at once, alone, and shows it opened.
    vi.mocked(joinHang).mockImplementation(({ roomId, muted }) =>
      showHang(
        { roomId, connected: true, you: ada, people: [{ user: ada, muted, audio: false, video: false, screen: false }], muted, sticker: null, unstable: false, microphone: true, microphoneId: "", speakerId: "", camera: null, watched: new Map(), screen: null, screens: new Map(), open: true, thread: true },
        controls,
      ),
    );
  });

  afterEach(() => {
    act(() => showHang(null));
    vi.mocked(joinHang).mockReset();
  });

  /** What a room's row in the sidebar says of the hang going on in it, or nothing with none. */
  const inSidebar = (room: string) => within(screen.getByRole("region", { name: "Rooms" })).getByRole("link", { name: room }).querySelector("[title]");

  it("has no hang button until hangs are on, nor a sidebar that says a hang is going on", async () => {
    serveRooms({ ...roomList(rooms), huddles: { general: { startedAt: "2026-11-10T09:00:00.000Z", userIds: ["u2"] } } });
    showWorkspace("/rooms/general");
    await roomHeading();
    expect(screen.queryByRole("button", { name: /hang/i })).not.toBeInTheDocument();
    expect(inSidebar("general")).toBeNull();
  });

  it("starts a DM's hang with the other person in it, whom the hang is told to invite", async () => {
    serveRooms(roomList([...rooms, withGrace]));
    const { user } = showWorkspace("/rooms/d1", ada, HANGS_ON);
    expect(await roomHeading()).toHaveTextContent("Grace");
    await user.click(screen.getByRole("button", { name: "Start hang" }));
    expect(await screen.findByRole("dialog", { name: "Start a hang with Grace" })).toHaveAccessibleDescription("Grace is invited once it starts.");
    await user.click(screen.getByRole("button", { name: "Start Hang" }));
    expect(joinHang).toHaveBeenCalledExactlyOnceWith({ roomId: "d1", muted: false, microphone: null, camera: null, speakerId: "", invite: ["u2"] });
    expect(opened()).toHaveAccessibleName("Hang with Grace");
  });

  describe("from someone's card", () => {
    /** Ada's DM with Linus. */
    const withLinus: DirectRoom = { id: "d3", kind: "direct", members: [{ id: ada.id, name: ada.name }, { id: "u3", name: "Linus" }], activeAt: NOON };
    const [grace, linus] = [withGrace.members[1]!, withLinus.members[1]!];
    const said = (creator: Message["creator"]): Message => ({ id: `m-${creator.id}`, clientMessageId: `c-${creator.id}`, roomId: "general", creator, body: "<p>Hello</p>", plainText: "Hello", mentions: [], createdAt: NOON, updatedAt: NOON, editedAt: null, boosts: [] });
    /** The workspace's socket, and every room's, which lets Ada in with a message from each of `authors`. */
    const talkingIn = (authors: Message["creator"][]) =>
      class extends WorkspaceSocket {
        constructor(url: string) {
          super(url);
          if (!url.includes("/api/rooms/")) return;
          setTimeout(() => {
            this.readyState = QuietSocket.OPEN;
            this.onopen?.();
            this.onmessage?.({ data: JSON.stringify({ type: "welcome", you: ada, messages: authors.map(said), present: [ada], hasMore: false }) });
          });
        }
      };
    /** Chooses Start hang in the card of `name`, tapped open from their avatar over what they said. */
    async function startHangFromCardOf(name: string) {
      const [avatar] = await screen.findAllByRole("link", { name });
      fireEvent.pointerDown(avatar!, { pointerType: "touch", button: 0 });
      fireEvent.click(avatar!);
      const card = await screen.findByRole("dialog", { name });
      fireEvent.pointerDown(within(card).getByRole("button", { name: `Hang with ${name}` }), { pointerType: "mouse", button: 0 });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Start hang" }));
    }
    /** Answers POST /api/directs with `found` in turn, the first only once the function it returns is called. */
    function findDirects(...found: DirectRoom[]) {
      let answerFirst = (_: Response) => {};
      const answers = found.map((room, index) =>
        index === 0 ? () => new Promise<Response>((resolve) => (answerFirst = resolve)) : async () => Response.json({ room }, { status: 201 }),
      );
      serveRooms(roomList([...rooms, withGrace, withLinus]), { "POST /api/directs": () => answers.shift()!() });
      return () => answerFirst(Response.json({ room: found[0] }, { status: 201 }));
    }
    /** Lets an answer that has come be taken in. */
    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    it("opens the preview of the hang in the DM with them, but not once the person has gone to another page by the time the DM is found", async () => {
      vi.stubGlobal("WebSocket", talkingIn([grace]));
      const found = findDirects(withGrace, withGrace);
      showWorkspace("/rooms/general", ada, HANGS_ON);
      await startHangFromCardOf("Grace");
      act(() => navigate("/rooms/random"));
      found();
      await settle();
      expect(preview()).toBeNull();

      await startHangFromCardOf("Grace");
      expect(await screen.findByRole("dialog", { name: "Start a hang with Grace" })).toBeInTheDocument();
    });

    it("shows the preview of the last hang asked for, rather than one that a slower answer brings after it", async () => {
      vi.stubGlobal("WebSocket", talkingIn([grace, linus]));
      const found = findDirects(withGrace, withLinus);
      showWorkspace("/rooms/general", ada, HANGS_ON);
      await startHangFromCardOf("Grace");
      await startHangFromCardOf("Linus");
      expect(await screen.findByRole("dialog", { name: "Start a hang with Linus" })).toBeInTheDocument();
      found();
      await settle();
      expect(preview()).toHaveAccessibleName("Start a hang with Linus");
    });

    it("shows the preview of a room's hang opened from its header since, rather than the one a slower answer to the card brings", async () => {
      vi.stubGlobal("WebSocket", talkingIn([grace]));
      const found = findDirects(withGrace);
      const { user } = showWorkspace("/rooms/general", ada, HANGS_ON);
      await startHangFromCardOf("Grace");
      await user.click(screen.getByRole("button", { name: "Start hang" }));
      expect(await screen.findByRole("dialog", { name: "Start a hang in general" })).toBeInTheDocument();
      found();
      await settle();
      expect(preview()).toHaveAccessibleName("Start a hang in general");
    });
  });

  it("has no hang button in a DM with nobody to hang with, their own or one with an AI agent alone", async () => {
    serveRooms(roomList([...rooms, withHerself, withEmber]));
    showWorkspace("/rooms/d0", ada, HANGS_ON);
    expect(await roomHeading()).toHaveTextContent("Ada");
    expect(screen.queryByRole("button", { name: /hang/i })).not.toBeInTheDocument();
    act(() => navigate("/rooms/d9"));
    await waitFor(async () => expect(await roomHeading()).toHaveTextContent("Ember"));
    expect(screen.queryByRole("button", { name: /hang/i })).not.toBeInTheDocument();
  });

  it("starts a room's hang from its header by the preview, and opens it over the page, which leaves nothing of itself to reach", async () => {
    const { user } = showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    // First of the room's actions, where Slack's is.
    const start = screen.getByRole("button", { name: "Start hang" });
    expect(start.compareDocumentPosition(screen.getByRole("link", { name: "Search messages" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(start);
    expect(await screen.findByRole("dialog", { name: "Start a hang in general" })).toBeVisible();
    expect(shown()).not.toBeInTheDocument();
    expect(screen.getByRole("main").closest("[inert]")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Start Hang" }));
    expect(joinHang).toHaveBeenCalledExactlyOnceWith({ roomId: "general", muted: false, microphone: null, camera: null, speakerId: "", invite: [] });
    expect(preview()).not.toBeInTheDocument();
    expect(opened()).toHaveAccessibleName("Hang in general");
    expect(within(opened()!).getByRole("list", { name: "In the hang" })).toHaveTextContent("Ada (you)");
    expect(screen.getByRole("main").closest("[inert]")).not.toBeNull();
    // The conversations stay beside it.
    expect(screen.getByRole("complementary", { name: "Conversations" }).closest("[inert]")).toBeNull();

    await user.click(within(opened()!).getByRole("button", { name: "Leave" }));
    expect(controls.leave).toHaveBeenCalledTimes(1);
    expect(shown()).not.toBeInTheDocument();
    expect(screen.getByRole("main").closest("[inert]")).toBeNull();
    expect(screen.getByRole("button", { name: "Start hang" })).toBeInTheDocument();
  });

  it("minimizes the hang to a bar under every page, and opens it again from the bar", async () => {
    const { user } = showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    join("general");
    await user.click(within(opened()!).getAllByRole("button", { name: "Minimize hang" })[0]!);
    expect(opened()).not.toBeInTheDocument();
    expect(bar()).toHaveAccessibleName("Hang in general");
    expect(screen.getByRole("main").closest("[inert]")).toBeNull();
    expect(screen.getByRole("button", { name: "Leave hang" })).toBeInTheDocument();
    // The button that minimized it went with it, so the one that opens it again has the focus.
    const open = within(bar()!).getByRole("button", { name: /^Hang in general/ });
    expect(open).toHaveFocus();

    // On another room's page, and a page that isn't a room's.
    act(() => navigate("/rooms/random"));
    expect(await roomHeading()).toHaveTextContent("random");
    expect(bar()).toHaveAccessibleName("Hang in general");
    expect(screen.getByRole("button", { name: "Start hang" })).toBeInTheDocument();
    act(() => navigate("/searches"));
    expect(await screen.findByRole("heading", { name: "Find a conversation" })).toBeInTheDocument();
    await user.click(within(bar()!).getByRole("button", { name: "Open hang" }));
    expect(opened()).toHaveAccessibleName("Hang in general");
    expect(opened()).toHaveFocus();
    expect(bar()).not.toBeInTheDocument();
    expect(location.pathname).toBe("/searches");

    await user.click(within(opened()!).getByRole("button", { name: "Leave" }));
    expect(controls.leave).toHaveBeenCalledTimes(1);
    expect(shown()).not.toBeInTheDocument();
  });

  it("minimizes the hang on going to a page, the one shown included", async () => {
    showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    join("general");
    expect(opened()).toBeInTheDocument();
    act(() => navigate("/rooms/random"));
    expect(await roomHeading()).toHaveTextContent("random");
    expect(bar()).toHaveAccessibleName("Hang in general");

    act(() => controls.setOpen(true));
    expect(opened()).toBeInTheDocument();
    act(() => navigate("/rooms/random"));
    expect(bar()).toBeInTheDocument();
    expect(screen.getByRole("main").closest("[inert]")).toBeNull();
  });

  it("skips to the hang opened, which covers the main content", async () => {
    const { user } = showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    join("general");
    act(() => (document.activeElement as HTMLElement).blur());
    await user.tab();
    const skip = screen.getByRole("link", { name: "Skip to main content" });
    expect(skip).toHaveFocus();
    expect(skip).toHaveAttribute("href", "#hang");
    await user.keyboard("{Enter}");
    expect(opened()).toHaveFocus();
    expect(location.pathname + location.hash).toBe("/rooms/general");

    act(() => controls.setOpen(false));
    expect(skip).toHaveAttribute("href", "#main-content");
  });

  it("leaves from the header's button while the tab is in the room's hang", async () => {
    const { user } = showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    join("general");
    act(() => controls.setOpen(false));
    await user.click(screen.getByRole("button", { name: "Leave hang" }));
    expect(controls.leave).toHaveBeenCalledTimes(1);
    expect(preview()).not.toBeInTheDocument();
  });

  it("invites whoever is ticked in Invite people, from the hang opened, and says who's invited", async () => {
    serveRooms(roomList([...rooms, withGrace]));
    const { user } = showWorkspace("/rooms/d1", ada, HANGS_ON);
    expect(await roomHeading()).toHaveTextContent("Grace");
    join("d1");
    const invite = within(opened()!).getByRole("button", { name: "Invite people" });
    await user.click(invite);
    const list = await screen.findByRole("dialog", { name: "Invite people" });
    // The only other person in the DM, who isn't in the hang.
    expect(within(list).getByRole("checkbox", { name: "Grace" })).toBeChecked();
    await user.click(within(list).getByRole("button", { name: "Send Invite" }));
    expect(controls.invite).toHaveBeenCalledExactlyOnceWith(["u2"]);
    expect(list).not.toBeInTheDocument();
    expect(await screen.findByRole("alert")).toHaveTextContent("Grace is invited.");
    await waitFor(() => expect(invite).toHaveFocus());
  });

  it("goes to sign in when the session has ended by the time Invite people asks who's in the room", async () => {
    serveRooms(roomList(rooms), { "GET /api/rooms/general/settings": () => Response.json({ error: "Not signed in" }, { status: 401 }) });
    const { onSessionChanged, user } = showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    join("general");
    await user.click(within(opened()!).getByRole("button", { name: "Invite people" }));
    await waitFor(() => expect(onSessionChanged).toHaveBeenCalledExactlyOnceWith(null));
  });

  it("offers to join a hang the workspace socket says is going on, with how many are in it", async () => {
    const { user } = showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    await workspaceSends({ type: "room.huddle", roomId: "general", huddle: { startedAt: "2026-11-10T09:00:00.000Z", userIds: ["u2", "u3"] } });
    await user.click(await screen.findByRole("button", { name: "Join hang, 2 in it" }));
    expect(await screen.findByRole("dialog", { name: "Join the hang in general" })).toHaveAccessibleDescription("2 people are in it now.");
    // It follows the hang while it's open.
    await workspaceSends({ type: "room.huddle", roomId: "general", huddle: null });
    expect(await screen.findByRole("dialog", { name: "Start a hang in general" })).toBeVisible();
  });

  it("lists the hangs going on as the sidebar loads them, in the room's header and at the end of its row in the sidebar", async () => {
    serveRooms({ ...roomList(rooms), huddles: { random: { startedAt: "2026-11-10T09:00:00.000Z", userIds: ["u2"] } } });
    showWorkspace("/rooms/random", ada, HANGS_ON);
    expect(await screen.findByRole("button", { name: "Join hang, 1 in it" })).toBeInTheDocument();
    expect(inSidebar("random")).toHaveTextContent(/^1/);
    expect(inSidebar("general")).toBeNull();

    // The row follows the hang as the workspace socket tells of it.
    await workspaceSends({ type: "room.huddle", roomId: "random", huddle: { startedAt: "2026-11-10T09:00:00.000Z", userIds: ["u2", "u3"] } });
    await waitFor(() => expect(inSidebar("random")).toHaveTextContent(/^2/));
    await workspaceSends({ type: "room.huddle", roomId: "general", huddle: { startedAt: "2026-11-10T09:05:00.000Z", userIds: ["u1"] } });
    await waitFor(() => expect(inSidebar("general")).toHaveAttribute("title", "Just you in the hang"));
    await workspaceSends({ type: "room.huddle", roomId: "random", huddle: null });
    await waitFor(() => expect(inSidebar("random")).toBeNull());
  });

  it("opens the preview from a hang's link, and leaves the room's address in its place", async () => {
    vi.mocked(loadPage).mockClear();
    showWorkspace("/rooms/random/hang", ada, HANGS_ON);
    expect(await screen.findByRole("dialog", { name: "Start a hang in random" })).toBeVisible();
    // The room is under the preview, which hides it from screen readers meanwhile.
    expect(screen.getByRole("heading", { level: 1, hidden: true })).toHaveTextContent("random");
    expect(location.pathname).toBe("/rooms/random");
    expect(loadPage).not.toHaveBeenCalled();
  });

  it("shows the room at its hang's link, and says so, while hangs are off", async () => {
    showWorkspace("/rooms/random/hang");
    expect(await screen.findByRole("alert")).toHaveTextContent("Hangs are turned off.");
    expect(await roomHeading()).toHaveTextContent("random");
    expect(location.pathname).toBe("/rooms/random");
    expect(preview()).not.toBeInTheDocument();
  });

  it("opens the preview from the link of a DM's hang too", async () => {
    serveRooms(roomList([...rooms, withGrace]));
    showWorkspace("/rooms/d1/hang", ada, HANGS_ON);
    expect(await screen.findByRole("dialog", { name: "Start a hang with Grace" })).toBeVisible();
    expect(location.pathname).toBe("/rooms/d1");
  });

  it("opens the hang the tab is in at its link, over its room, and only shows the room at the link of a DM with nobody to hang with", async () => {
    serveRooms(roomList([...rooms, withHerself, withEmber]));
    showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    join("random");
    act(() => controls.setOpen(false));
    act(() => navigate("/rooms/random/hang"));
    expect(await roomHeading()).toHaveTextContent("random");
    await waitFor(() => expect(location.pathname).toBe("/rooms/random"));
    await waitFor(() => expect(opened()).toHaveAccessibleName("Hang in random"));
    expect(preview()).not.toBeInTheDocument();

    act(() => navigate("/rooms/d0/hang"));
    expect(await roomHeading()).toHaveTextContent("Ada");
    await waitFor(() => expect(location.pathname).toBe("/rooms/d0"));
    expect(bar()).toHaveAccessibleName("Hang in random");
    expect(preview()).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Nor at the link of one with a bot alone, which joins no hang.
    act(() => navigate("/rooms/d9/hang"));
    await waitFor(async () => expect(await roomHeading()).toHaveTextContent("Ember"));
    await waitFor(() => expect(location.pathname).toBe("/rooms/d9"));
    expect(preview()).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("goes home from the hang's link of a room that isn't this person's", async () => {
    showWorkspace("/rooms/secret/hang", ada, HANGS_ON);
    expect(await screen.findByRole("alert")).toHaveTextContent("Room not found or inaccessible");
    expect(preview()).not.toBeInTheDocument();
  });

  it("starts, joins and leaves on Ctrl+Alt+Shift+H, which a dialog keeps", async () => {
    const { user } = showWorkspace("/rooms/random", ada, HANGS_ON);
    await roomHeading();
    const toggle = (target: Element = document.body) => fireEvent.keyDown(target, { key: "H", code: "KeyH", ctrlKey: true, altKey: true, shiftKey: true });
    expect(toggle()).toBe(false);
    const dialog = await screen.findByRole("dialog", { name: "Start a hang in random" });
    // In the preview, as in any dialog, the keys do nothing.
    expect(toggle(within(dialog).getByRole("button", { name: "Start Hang" }))).toBe(true);
    expect(joinHang).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Start Hang" }));
    expect(opened()).toHaveAccessibleName("Hang in random");

    // Wherever the tab is, they leave the hang it's in.
    act(() => navigate("/rooms/general"));
    expect(await roomHeading()).toHaveTextContent("general");
    expect(toggle()).toBe(false);
    expect(controls.leave).toHaveBeenCalledTimes(1);
    expect(shown()).not.toBeInTheDocument();
    expect(preview()).not.toBeInTheDocument();
  });

  it("starts a DM's hang on Ctrl+Alt+Shift+H too", async () => {
    serveRooms(roomList([...rooms, withGrace]));
    showWorkspace("/rooms/d1", ada, HANGS_ON);
    expect(await roomHeading()).toHaveTextContent("Grace");
    expect(fireEvent.keyDown(document.body, { key: "H", code: "KeyH", ctrlKey: true, altKey: true, shiftKey: true })).toBe(false);
    expect(await screen.findByRole("dialog", { name: "Start a hang with Grace" })).toBeVisible();
  });

  it("leaves the hang's keys alone where there's no hang to start: with hangs off, in a DM with nobody to hang with, and off a room's page", async () => {
    serveRooms(roomList([...rooms, withHerself, withEmber]));
    const toggle = () => fireEvent.keyDown(document.body, { key: "H", code: "KeyH", ctrlKey: true, altKey: true, shiftKey: true });
    const off = showWorkspace("/rooms/general");
    await roomHeading();
    expect(toggle()).toBe(true);
    off.unmount();

    showWorkspace("/rooms/d0", ada, HANGS_ON);
    expect(await roomHeading()).toHaveTextContent("Ada");
    expect(toggle()).toBe(true);
    // A bot joins no hang, so a DM with one alone has nobody to hang with either.
    act(() => navigate("/rooms/d9"));
    await waitFor(async () => expect(await roomHeading()).toHaveTextContent("Ember"));
    expect(toggle()).toBe(true);
    act(() => navigate("/searches"));
    expect(toggle()).toBe(true);
    expect(preview()).not.toBeInTheDocument();
  });

  it("mutes and unmutes on Ctrl+Shift+Space while the tab is in a hang, even from a dialog, and leaves the keys alone otherwise", async () => {
    const { user } = showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    const mute = (target: Element = document.body) => fireEvent.keyDown(target, { key: " ", code: "Space", ctrlKey: true, shiftKey: true });
    expect(mute()).toBe(true);
    expect(controls.setMuted).not.toHaveBeenCalled();

    join("general");
    expect(mute()).toBe(false);
    expect(controls.setMuted).toHaveBeenLastCalledWith(true);
    act(() => showHang({ ...joinedHang()!, muted: true }));
    await user.click(screen.getByRole("link", { name: "Search messages" }));
    expect(mute(screen.getByRole("combobox", { name: "Search" }))).toBe(false);
    expect(controls.setMuted).toHaveBeenLastCalledWith(false);
  });

  it("counts the hang's keys once however long they're held: muting stays, and leaving starts nothing", async () => {
    showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    const mute = { key: " ", code: "Space", ctrlKey: true, shiftKey: true };
    const toggle = { key: "H", code: "KeyH", ctrlKey: true, altKey: true, shiftKey: true };
    /** The keys pressed and held, as the browser repeats them: whether it was left any of them to act on. */
    const held = (keys: KeyboardEventInit) => [fireEvent.keyDown(document.body, keys), fireEvent.keyDown(document.body, { ...keys, repeat: true }), fireEvent.keyDown(document.body, { ...keys, repeat: true })].some(Boolean);

    join("general");
    expect(held(mute)).toBe(false);
    expect(controls.setMuted).toHaveBeenCalledExactlyOnceWith(true);

    expect(held(toggle)).toBe(false);
    expect(controls.leave).toHaveBeenCalledTimes(1);
    expect(shown()).not.toBeInTheDocument();
    expect(preview()).not.toBeInTheDocument();
  });

  it("says why the room ended the tab's hang", async () => {
    showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    join("general");
    expect(opened()).toBeInTheDocument();
    act(() => endHang("Hangs have been turned off."));
    expect(await screen.findByRole("alert")).toHaveTextContent("Hangs have been turned off.");
    expect(shown()).not.toBeInTheDocument();
  });

  it("says why the tab's camera stays off, and stays in the hang", async () => {
    showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    join("general");
    act(() => tellOfHang("Ember has no camera to use."));
    expect(await screen.findByRole("alert")).toHaveTextContent("Ember has no camera to use.");
    expect(opened()).toBeInTheDocument();
  });

  it("turns the tab's camera off, and says why, once an administrator turns cameras off", async () => {
    const { showAccount } = showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    join("general");
    act(() => showHang({ ...joinedHang()!, camera: CAMERA }));
    expect(within(opened()!).getByRole("button", { name: "Turn off camera" })).toBeInTheDocument();
    controls.setCamera.mockImplementationOnce(() => showHang({ ...joinedHang()!, camera: null }));

    showAccount({ ...HANGS_ON, huddleCameras: false });
    expect(controls.setCamera.mock.calls).toEqual([[false]]);
    expect(await screen.findByRole("alert")).toHaveTextContent(CAMERAS_OFF);
    // They stay in the hang, which has no camera button now.
    expect(within(opened()!).queryByRole("button", { name: /camera/ })).not.toBeInTheDocument();
    expect(within(opened()!).getByRole("button", { name: "Mute microphone" })).toBeInTheDocument();
  });

  it("stops the tab's sharing of its screen, and says why, once an administrator turns screen sharing off, leaving its camera on", async () => {
    const { showAccount } = showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    join("general");
    act(() => showHang({ ...joinedHang()!, camera: CAMERA, screen: SCREEN }));
    expect(within(opened()!).getByRole("button", { name: "Stop sharing screen" })).toBeInTheDocument();
    controls.setScreen.mockImplementationOnce(() => showHang({ ...joinedHang()!, screen: null }));

    showAccount({ ...HANGS_ON, huddleScreens: false });
    expect(controls.setScreen.mock.calls).toEqual([[false]]);
    expect(controls.setCamera).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent(SCREENS_OFF);
    // They stay in the hang, with their camera on, and with no button to share a screen now.
    expect(within(opened()!).queryByRole("button", { name: /screen/ })).not.toBeInTheDocument();
    expect(within(opened()!).getByRole("button", { name: "Turn off camera" })).toBeInTheDocument();
  });

  it("has nothing to say of screen sharing turned off to a tab that shares none", async () => {
    const { showAccount } = showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    join("general");
    showAccount({ ...HANGS_ON, huddleScreens: false });
    expect(controls.setScreen).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("has nothing to say of cameras turned off to a tab whose camera is off, and gives its button back once they're on again", async () => {
    const { showAccount } = showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    join("general");
    expect(within(opened()!).getByRole("button", { name: "Turn on camera" })).toBeInTheDocument();
    showAccount({ ...HANGS_ON, huddleCameras: false });
    expect(within(opened()!).queryByRole("button", { name: /camera/ })).not.toBeInTheDocument();
    expect(controls.setCamera).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    showAccount(HANGS_ON);
    expect(within(opened()!).getByRole("button", { name: "Turn on camera" })).toBeInTheDocument();
  });

  it("closes the preview of a room that stops being this person's, for good", async () => {
    const { user } = showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    await user.click(screen.getByRole("button", { name: "Start hang" }));
    expect(await screen.findByRole("dialog", { name: "Start a hang in general" })).toBeVisible();
    await workspaceSends({ type: "room.gone", roomId: "general" });
    await waitFor(() => expect(preview()).not.toBeInTheDocument());
    await workspaceSends({ type: "room.saved", room: rooms[0]! });
    await waitFor(() => expect(sidebarRooms()).toContain("general"));
    expect(preview()).not.toBeInTheDocument();
  });

  describe("In a room whose settings don't allow them", () => {
    /** Random, once its settings don't allow hangs. */
    const QUIET: SharedRoom = { ...rooms[1]!, huddles: false };
    const toggle = () => fireEvent.keyDown(document.body, { key: "H", code: "KeyH", ctrlKey: true, altKey: true, shiftKey: true });

    it("has no hang button, and leaves the hang's keys alone, while the other rooms keep theirs", async () => {
      serveRooms(roomList([rooms[0]!, QUIET]));
      showWorkspace("/rooms/random", ada, HANGS_ON);
      expect(await roomHeading()).toHaveTextContent("random");
      expect(screen.queryByRole("button", { name: /hang/i })).not.toBeInTheDocument();
      expect(toggle()).toBe(true);
      expect(preview()).not.toBeInTheDocument();

      act(() => navigate("/rooms/general"));
      expect(await screen.findByRole("button", { name: "Start hang" })).toBeInTheDocument();
    });

    it("shows the room at its hang's link, and says so", async () => {
      serveRooms(roomList([rooms[0]!, QUIET]));
      showWorkspace("/rooms/random/hang", ada, HANGS_ON);
      expect(await screen.findByRole("alert")).toHaveTextContent("Hangs are turned off in this room.");
      expect(await roomHeading()).toHaveTextContent("random");
      expect(location.pathname).toBe("/rooms/random");
      expect(preview()).not.toBeInTheDocument();
    });

    it("takes the hang button from the room's header, and closes its preview, once its settings are saved without hangs, and gives the button back once they allow them again", async () => {
      const { user } = showWorkspace("/rooms/random", ada, HANGS_ON);
      await roomHeading();
      await user.click(screen.getByRole("button", { name: "Start hang" }));
      expect(await screen.findByRole("dialog", { name: "Start a hang in random" })).toBeVisible();
      await workspaceSends({ type: "room.saved", room: QUIET });
      await waitFor(() => expect(preview()).not.toBeInTheDocument());
      expect(screen.queryByRole("button", { name: /hang/i })).not.toBeInTheDocument();
      expect(toggle()).toBe(true);

      await workspaceSends({ type: "room.saved", room: rooms[1]! });
      expect(await screen.findByRole("button", { name: "Start hang" })).toBeInTheDocument();
      expect(preview()).not.toBeInTheDocument();
    });

    it("leaves the hang the tab is in there, and says why, once the room's settings are saved without hangs", async () => {
      showWorkspace("/rooms/general", ada, HANGS_ON);
      await roomHeading();
      join("random");
      act(() => controls.setOpen(false));
      // Another room's settings leave it be.
      await workspaceSends({ type: "room.saved", room: { ...rooms[0]!, huddles: false } });
      await waitFor(() => expect(screen.queryByRole("button", { name: "Start hang" })).not.toBeInTheDocument());
      expect(bar()).toHaveAccessibleName("Hang in random");
      expect(controls.leave).not.toHaveBeenCalled();

      await workspaceSends({ type: "room.saved", room: QUIET });
      expect(await screen.findByRole("alert")).toHaveTextContent("Hangs have been turned off in this room.");
      expect(controls.leave).toHaveBeenCalledTimes(1);
      expect(shown()).not.toBeInTheDocument();
    });

    it("stays in a hang whose room is saved with hangs allowed, or in a direct message's", async () => {
      serveRooms(roomList([...rooms, withGrace]));
      showWorkspace("/rooms/general", ada, HANGS_ON);
      await roomHeading();
      join("random");
      await workspaceSends({ type: "room.saved", room: { ...rooms[1]!, name: "banter" } });
      await waitFor(() => expect(opened()).toHaveAccessibleName("Hang in banter"));
      act(() => controls.leave());
      join("d1");
      await workspaceSends({ type: "room.saved", room: withGrace });
      expect(opened()).toHaveAccessibleName("Hang with Grace");
      expect(controls.leave).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  it("leaves the hang as the workspace goes, as when someone else signs in", async () => {
    const { unmount } = showWorkspace("/rooms/general", ada, HANGS_ON);
    await roomHeading();
    join("general");
    unmount();
    expect(controls.leave).toHaveBeenCalledTimes(1);
  });

  describe("Its sounds, which each person turns on or off on their profile", () => {
    const NO_MUSIC = { ...ALL_HANG_SOUNDS, music: false };
    const profile = { "GET /api/users/me/profile": () => Response.json({ profile: { name: "Ada", emailAddress: "ada@example.com", bio: null, apps: [], outsideAi: null } }) };
    const sounds = () => screen.queryByRole("region", { name: "Hang sounds" });
    /** Whether each of the profile's three switches is on: the music, the sounds of joining and leaving, and the ring. */
    const switched = () => within(sounds()!).getAllByRole("switch").map((each) => each.getAttribute("aria-checked") === "true");

    it("has the tab's hang play those this person hears, all of them until their rooms say otherwise, and as any of their tabs changes them", async () => {
      serveRooms({ ...roomList(rooms), huddleSounds: NO_MUSIC });
      showWorkspace("/rooms/general", ada, HANGS_ON);
      expect(heardSounds()).toEqual(ALL_HANG_SOUNDS);
      await roomHeading();
      expect(heardSounds()).toEqual(NO_MUSIC);
      await workspaceSends({ type: "huddle.sounds", sounds: { ...NO_MUSIC, chimes: false } });
      expect(heardSounds()).toEqual({ music: false, chimes: false, ring: true });
      await workspaceSends({ type: "huddle.sounds", sounds: ALL_HANG_SOUNDS });
      expect(heardSounds()).toEqual(ALL_HANG_SOUNDS);
    });

    it("starts the next person signed in here with them all, whatever the last had turned off", async () => {
      serveRooms({ ...roomList(rooms), huddleSounds: NO_MUSIC });
      const { unmount } = showWorkspace("/rooms/general", ada, HANGS_ON);
      await roomHeading();
      expect(heardSounds()).toEqual(NO_MUSIC);
      unmount();
      serveRooms();
      showWorkspace("/rooms/general", { id: "u2", name: "Grace", administrator: false }, HANGS_ON);
      expect(heardSounds()).toEqual(ALL_HANG_SOUNDS);
    });

    it("shows a switch for each on Your profile once their rooms have come, as any of their tabs leaves them, while hangs are on", async () => {
      serveRooms({ ...roomList(rooms), huddleSounds: NO_MUSIC }, profile);
      const { showAccount } = showWorkspace("/users/me/profile", ada, HANGS_ON);
      await waitFor(() => expect(sounds()).toBeInTheDocument());
      expect(switched()).toEqual([false, true, true]);
      await workspaceSends({ type: "huddle.sounds", sounds: { ...NO_MUSIC, ring: false } });
      expect(switched()).toEqual([false, true, false]);
      await workspaceSends({ type: "huddle.sounds", sounds: ALL_HANG_SOUNDS });
      expect(switched()).toEqual([true, true, true]);

      showAccount(workspaceSettings.account);
      expect(sounds()).not.toBeInTheDocument();
    });

    it("shows none on Your profile until their rooms have come, which say which they hear", async () => {
      let answer!: (response: Response) => void;
      serveRooms(undefined, { ...profile, "GET /api/sidebar": () => new Promise<Response>((resolve) => (answer = resolve)) });
      showWorkspace("/users/me/profile", ada, HANGS_ON);
      expect(await screen.findByRole("heading", { level: 1, name: "Your profile" })).toBeVisible();
      expect(sounds()).not.toBeInTheDocument();
      await act(async () => answer(Response.json({ ...roomList(rooms), huddleSounds: NO_MUSIC })));
      await waitFor(() => expect(sounds()).toBeInTheDocument());
      expect(switched()).toEqual([false, true, true]);
    });

    it("keeps the sounds a switch saves, for the page and the tab's hang to go by, before the workspace socket brings them", async () => {
      serveRooms(roomList(rooms), { ...profile, "PATCH /api/users/me/huddle-sounds": () => Response.json({ sounds: { ...ALL_HANG_SOUNDS, chimes: false } } satisfies HangSoundsChanged) });
      const { user } = showWorkspace("/users/me/profile", ada, HANGS_ON);
      await waitFor(() => expect(sounds()).toBeInTheDocument());
      await waitFor(() => expect(roomListRequests()).toBe(2));
      await user.click(within(sounds()!).getByRole("switch", { name: "Play a sound when someone joins or leaves" }));
      await waitFor(() => expect(heardSounds()).toEqual({ music: true, chimes: false, ring: true }));
      expect(switched()).toEqual([true, false, true]);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  describe("An invitation into one", () => {
    /** The hang Grace has started in her DM with Ada. */
    const GOING = { startedAt: "2026-11-16T09:00:00.000Z", userIds: ["u2"] };
    const INVITED: WorkspaceServerFrame = { type: "huddle.invited", roomId: "d1", by: "u2" };
    const invitation = () => screen.queryByRole("group", { name: /invites you to a hang/ });
    /** How many times the page has told the Workspace that this person answered the invitation into `roomId`'s hang. */
    const answers = (roomId: string) => vi.mocked(fetch).mock.calls.filter(([input, init]) => String(input) === `/api/rooms/${roomId}/huddle/invitation` && init?.method === "DELETE").length;
    /** The workspace on general's page, with Ada's DM with Grace among her rooms, where hangs are on unless `account` has them off. */
    async function withDirect(account = HANGS_ON) {
      serveRooms(roomList([...rooms, withGrace]));
      const workspace = showWorkspace("/rooms/general", ada, account);
      await roomHeading();
      return workspace;
    }

    beforeEach(() => void vi.mocked(ringForHang).mockClear());
    afterEach(() => void vi.useRealTimers());

    it("says who invites, and rings, as the workspace socket brings it, over whatever page shows", async () => {
      await withDirect();
      expect(ringForHang).not.toHaveBeenCalled();
      await workspaceSends(INVITED);
      expect(await screen.findByRole("group", { name: "Grace invites you to a hang" })).toBeVisible();
      expect(ringForHang).toHaveBeenCalledTimes(1);
      expect(await roomHeading()).toHaveTextContent("general");
    });

    it("opens the hang's preview on Join, on the page that shows, and tells the Workspace it's answered", async () => {
      const { user } = await withDirect();
      await workspaceSends({ type: "room.huddle", roomId: "d1", huddle: GOING });
      await workspaceSends(INVITED);
      await user.click(within(await screen.findByRole("group", { name: "Grace invites you to a hang" })).getByRole("button", { name: "Join" }));
      expect(await screen.findByRole("dialog", { name: "Join the hang with Grace" })).toHaveAccessibleDescription("1 person is in it now.");
      expect(invitation()).not.toBeInTheDocument();
      expect(answers("d1")).toBe(1);
      expect(location.pathname).toBe("/rooms/general");
      // Joining goes by the preview, so the tab is in no hang yet.
      expect(joinHang).not.toHaveBeenCalled();
    });

    it("goes on Decline, which tells the Workspace it's answered and opens nothing", async () => {
      const { user } = await withDirect();
      await workspaceSends(INVITED);
      await user.click(within(await screen.findByRole("group", { name: "Grace invites you to a hang" })).getByRole("button", { name: "Decline" }));
      expect(invitation()).not.toBeInTheDocument();
      expect(answers("d1")).toBe(1);
      expect(preview()).not.toBeInTheDocument();
      expect(joinHang).not.toHaveBeenCalled();
    });

    it("goes from this tab though the Workspace couldn't be told it's answered, of which nothing is said, and goes to sign in when that finds the session gone", async () => {
      const { onSessionChanged, user } = await withDirect();
      let answer = (_: Response) => {};
      const served = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation((input, init) => (init?.method === "DELETE" ? new Promise((resolve) => (answer = resolve)) : served(input, init)));
      const decline = async () => user.click(within(await screen.findByRole("group", { name: "Grace invites you to a hang" })).getByRole("button", { name: "Decline" }));

      await workspaceSends(INVITED);
      await decline();
      await act(async () => answer(Response.json({ error: "Workspace unavailable" }, { status: 503 })));
      expect(invitation()).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(onSessionChanged).not.toHaveBeenCalled();

      await workspaceSends(INVITED);
      await decline();
      await act(async () => answer(Response.json({ error: "Not signed in" }, { status: 401 })));
      expect(onSessionChanged).toHaveBeenCalledExactlyOnceWith(null);
    });

    it("goes once another of this person's tabs has answered it, of which this one tells the Workspace nothing", async () => {
      await withDirect();
      await workspaceSends(INVITED);
      expect(await screen.findByRole("group", { name: "Grace invites you to a hang" })).toBeVisible();
      await workspaceSends({ type: "huddle.answered", roomId: "d1" });
      expect(invitation()).not.toBeInTheDocument();
      expect(answers("d1")).toBe(0);
    });

    it("goes once its hang is over, and once this person is in it on another device", async () => {
      await withDirect();
      await workspaceSends(INVITED);
      await workspaceSends({ type: "room.huddle", roomId: "d1", huddle: GOING });
      expect(invitation()).toBeInTheDocument();
      await workspaceSends({ type: "room.huddle", roomId: "d1", huddle: null });
      expect(invitation()).not.toBeInTheDocument();

      await workspaceSends({ type: "room.huddle", roomId: "d1", huddle: GOING });
      await workspaceSends(INVITED);
      expect(invitation()).toBeInTheDocument();
      await workspaceSends({ type: "room.huddle", roomId: "d1", huddle: { ...GOING, userIds: ["u2", "u1"] } });
      expect(invitation()).not.toBeInTheDocument();
      expect(answers("d1")).toBe(0);
    });

    it("goes once this tab is in its hang, however it joined", async () => {
      await withDirect();
      await workspaceSends(INVITED);
      expect(invitation()).toBeInTheDocument();
      join("d1");
      expect(invitation()).not.toBeInTheDocument();
    });

    it("goes with the room, once that's no longer this person's", async () => {
      await withDirect();
      await workspaceSends(INVITED);
      expect(invitation()).toBeInTheDocument();
      await workspaceSends({ type: "room.gone", roomId: "d1" });
      expect(invitation()).not.toBeInTheDocument();
    });

    it("goes with a room said to be gone before this tab's rooms had it, as one made and deleted while it connected again", async () => {
      // Ada's rooms as they were before Grace started a DM with her.
      showWorkspace("/rooms/general", ada, HANGS_ON);
      await roomHeading();
      await workspaceSends(INVITED);
      expect(await screen.findByRole("group", { name: "Someone invites you to a hang" })).toBeInTheDocument();
      expect(ringForHang).toHaveBeenCalledTimes(1);
      await workspaceSends({ type: "room.gone", roomId: "d1" });
      expect(invitation()).not.toBeInTheDocument();
    });

    it("rings into a room this tab's rooms don't have yet, as one made while it wasn't connected, and opens its preview on Join once they've been asked for again", async () => {
      // Ada's rooms as they were before Grace started a DM with her.
      const { user } = showWorkspace("/rooms/general", ada, HANGS_ON);
      await roomHeading();
      await workspaceSends(INVITED);
      const join = within(await screen.findByRole("group", { name: "Someone invites you to a hang" })).getByRole("button", { name: "Join" });
      expect(ringForHang).toHaveBeenCalledTimes(1);

      serveRooms(roomList([...rooms, withGrace]));
      const asked = roomListRequests();
      await user.click(join);
      expect(await screen.findByRole("dialog", { name: "Start a hang with Grace" })).toBeVisible();
      expect(roomListRequests()).toBe(asked + 1);
      expect(invitation()).not.toBeInTheDocument();
      expect(answers("d1")).toBe(1);
    });

    it("says why, and opens nothing, when Join can't ask again for the rooms that would have its room", async () => {
      const { user } = showWorkspace("/rooms/general", ada, HANGS_ON);
      await roomHeading();
      await workspaceSends(INVITED);
      const join = within(await screen.findByRole("group", { name: "Someone invites you to a hang" })).getByRole("button", { name: "Join" });
      serve({ "GET /api/sidebar": () => Response.json({ error: "Workspace unavailable" }, { status: 503 }) });
      await user.click(join);
      expect(await screen.findByRole("alert")).toHaveTextContent("Workspace unavailable");
      expect(preview()).not.toBeInTheDocument();
      expect(invitation()).not.toBeInTheDocument();
    });

    it("gives up once it has rung for half a minute, unanswered, and tells the Workspace nothing", async () => {
      await withDirect();
      await workspaceSends({ type: "room.huddle", roomId: "d1", huddle: GOING });
      // The clock too, by which the invitation knows when it came.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      act(() => WorkspaceSocket.last!.onmessage?.({ data: JSON.stringify(INVITED) }));
      act(() => void vi.advanceTimersByTime(INVITATION_RINGS_MS - 1));
      expect(invitation()).toBeInTheDocument();
      act(() => void vi.advanceTimersByTime(1));
      expect(invitation()).not.toBeInTheDocument();
      expect(answers("d1")).toBe(0);
    });

    it("shows without its ring to someone in a hang already", async () => {
      await withDirect();
      join("general");
      await workspaceSends(INVITED);
      expect(invitation()).toBeInTheDocument();
      expect(ringForHang).not.toHaveBeenCalled();
    });

    it("shows without its ring to someone in a hang on another device, and rings once they've left that one", async () => {
      await withDirect();
      await workspaceSends({ type: "room.huddle", roomId: "general", huddle: { ...GOING, userIds: ["u1"] } });
      await workspaceSends(INVITED);
      expect(invitation()).toBeInTheDocument();
      expect(ringForHang).not.toHaveBeenCalled();
      await workspaceSends({ type: "room.huddle", roomId: "general", huddle: null });
      expect(invitation()).toBeInTheDocument();
      expect(ringForHang).toHaveBeenCalledTimes(1);
    });

    it("shows without its ring to someone who has turned the ring off, rings once they turn it on, in any of their tabs, and stops as they turn it off", async () => {
      serveRooms({ ...roomList([...rooms, withGrace]), huddleSounds: { ...ALL_HANG_SOUNDS, ring: false } });
      showWorkspace("/rooms/general", ada, HANGS_ON);
      await roomHeading();
      const stop = vi.fn();
      vi.mocked(ringForHang).mockReturnValueOnce(stop);
      await workspaceSends(INVITED);
      expect(await screen.findByRole("group", { name: "Grace invites you to a hang" })).toBeVisible();
      expect(ringForHang).not.toHaveBeenCalled();

      await workspaceSends({ type: "huddle.sounds", sounds: ALL_HANG_SOUNDS });
      expect(ringForHang).toHaveBeenCalledTimes(1);
      // The music and the sounds of joining and leaving are other sounds, which leave it ringing.
      await workspaceSends({ type: "huddle.sounds", sounds: { music: false, chimes: false, ring: true } });
      expect(stop).not.toHaveBeenCalled();
      await workspaceSends({ type: "huddle.sounds", sounds: { music: false, chimes: false, ring: false } });
      expect(stop).toHaveBeenCalledOnce();
      expect(ringForHang).toHaveBeenCalledTimes(1);
      expect(invitation()).toBeInTheDocument();
    });

    describe("while this person's notifications are paused", () => {
      /** Ada as the people directory lists her, paused until `pausedUntil` if it's given. */
      const listedAda = (pausedUntil?: string): DirectoryUser => ({ id: ada.id, name: ada.name, bio: null, role: "member", status: "active", avatarUrl: `/users/${ada.id}/avatar`, ...(pausedUntil && { pausedUntil }) });
      /** The workspace on general's page, with Ada's DM with Grace among her rooms, once it lists Ada's notifications paused until `until`. */
      async function pausedUntil(until: string) {
        serveRooms(roomList([...rooms, withGrace]), { "GET /api/users": () => Response.json({ users: [listedAda(until)] }) });
        showWorkspace("/rooms/general", ada, HANGS_ON);
        expect(await screen.findByRole("button", { name: /^Notifications paused until/ })).toBeInTheDocument();
      }

      it("shows without its ring, and rings once they resume them, in any of their tabs", async () => {
        await pausedUntil(new Date(Date.now() + 60 * 60_000).toISOString());
        await workspaceSends(INVITED);
        expect(await screen.findByRole("group", { name: "Grace invites you to a hang" })).toBeVisible();
        expect(ringForHang).not.toHaveBeenCalled();
        await workspaceSends({ type: "user.updated", user: listedAda() });
        expect(ringForHang).toHaveBeenCalledTimes(1);
        expect(invitation()).toBeInTheDocument();
      });

      it("stays quiet until the people directory has come, which says whether they've paused them, and rings then if they haven't", async () => {
        let answer!: (response: Response) => void;
        serveRooms(roomList([...rooms, withGrace]), { "GET /api/users": () => new Promise<Response>((resolve) => (answer = resolve)) });
        showWorkspace("/rooms/general", ada, HANGS_ON);
        await roomHeading();
        await workspaceSends(INVITED);
        expect(await screen.findByRole("group", { name: "Grace invites you to a hang" })).toBeVisible();
        expect(ringForHang).not.toHaveBeenCalled();
        await act(async () => answer(Response.json({ users: [listedAda()] })));
        await waitFor(() => expect(ringForHang).toHaveBeenCalledTimes(1));
      });

      it("rings when the people directory couldn't load, which leaves whether they've paused them unknown", async () => {
        serveRooms(roomList([...rooms, withGrace]), { "GET /api/users": () => Response.json({ error: "Workspace unavailable" }, { status: 503 }) });
        showWorkspace("/rooms/general", ada, HANGS_ON);
        await roomHeading();
        await workspaceSends(INVITED);
        expect(await screen.findByRole("group", { name: "Grace invites you to a hang" })).toBeVisible();
        await waitFor(() => expect(ringForHang).toHaveBeenCalledTimes(1));
      });

      it("stays quiet once the people directory comes, saying they've paused them", async () => {
        let answer!: (response: Response) => void;
        serveRooms(roomList([...rooms, withGrace]), { "GET /api/users": () => new Promise<Response>((resolve) => (answer = resolve)) });
        showWorkspace("/rooms/general", ada, HANGS_ON);
        await roomHeading();
        await workspaceSends(INVITED);
        expect(await screen.findByRole("group", { name: "Grace invites you to a hang" })).toBeVisible();
        await act(async () => answer(Response.json({ users: [listedAda(new Date(Date.now() + 60 * 60_000).toISOString())] })));
        expect(await screen.findByRole("button", { name: /^Notifications paused until/ })).toBeInTheDocument();
        expect(ringForHang).not.toHaveBeenCalled();
        expect(invitation()).toBeInTheDocument();
      });

      it("rings once the pause ends, while the invitation still shows", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
        const ends = Date.now() + INVITATION_RINGS_MS / 2;
        await pausedUntil(new Date(ends).toISOString());
        await workspaceSends(INVITED);
        expect(await screen.findByRole("group", { name: "Grace invites you to a hang" })).toBeVisible();
        act(() => void vi.advanceTimersByTime(ends - Date.now() - 1));
        expect(ringForHang).not.toHaveBeenCalled();
        act(() => void vi.advanceTimersByTime(1));
        expect(ringForHang).toHaveBeenCalledTimes(1);
        expect(invitation()).toBeInTheDocument();
      });
    });

    it("rings only once this person's rooms have come, which say whether they hear the ring", async () => {
      let answer!: (response: Response) => void;
      serveRooms(undefined, { "GET /api/sidebar": () => new Promise<Response>((resolve) => (answer = resolve)) });
      showWorkspace("/rooms/general", ada, HANGS_ON);
      await waitFor(() => expect(roomListRequests()).toBe(1));
      act(() => WorkspaceSocket.last!.onmessage?.({ data: JSON.stringify(INVITED) }));
      await waitFor(() => expect(invitation()).toBeInTheDocument());
      expect(ringForHang).not.toHaveBeenCalled();
      await act(async () => answer(Response.json(roomList([...rooms, withGrace]))));
      await waitFor(() => expect(ringForHang).toHaveBeenCalledTimes(1));
    });

    it("shows nothing while hangs are off, and keeps nothing for when they're on again", async () => {
      const { showAccount } = await withDirect(workspaceSettings.account);
      await workspaceSends(INVITED);
      expect(invitation()).not.toBeInTheDocument();
      expect(ringForHang).not.toHaveBeenCalled();
      showAccount(HANGS_ON);
      expect(invitation()).not.toBeInTheDocument();

      // One that rings as hangs are turned off is over too.
      await workspaceSends(INVITED);
      expect(invitation()).toBeInTheDocument();
      showAccount(workspaceSettings.account);
      expect(invitation()).not.toBeInTheDocument();
      showAccount(HANGS_ON);
      expect(invitation()).not.toBeInTheDocument();
    });
  });

  describe("Their page", () => {
    /** A hang in general that's over, which Ada and Grace were in, whose thread has two replies. */
    const OVER: PastHang = { roomId: "general", messageId: "m7", startedAt: "2026-11-10T09:00:00.000Z", endedAt: "2026-11-10T09:24:00.000Z", userIds: ["u1", "u2"], replies: 2 };
    /** A hang Grace is in, as the sidebar hears of it. */
    const GOING = { startedAt: "2026-11-10T10:00:00.000Z", userIds: ["u2"] };
    /** What the server answers with the hangs that are over `hangs`. */
    const listing = (...hangs: PastHang[]) => () => Response.json({ huddles: hangs });
    /** Serves the hangs that are over as `over` answers each time they're asked for, and `sidebar` as this person's rooms. */
    const serveHangs = (over: () => Response, sidebar: object = roomList(rooms)) => serveRooms(sidebar, { "GET /api/huddles": over });
    /** How many times the hangs that are over were asked for. */
    const hangsRequests = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === "/api/huddles").length;
    /** Hangs, over the rooms in the sidebar. */
    const hangsRow = () => within(screen.getByRole("complementary", { name: "Conversations" })).queryByRole("link", { name: /^Hangs/ });
    const pageHeading = () => screen.findByRole("heading", { level: 1, name: "Hangs" });
    /** Where each row of the hangs that are over goes, in order. */
    const recent = () =>
      within(screen.getByRole("region", { name: "Recent hangs" }))
        .queryAllByRole("link")
        .map((row) => row.getAttribute("href"));
    /** The rooms of the hangs going on, in order. */
    const goingOn = () => {
      const region = screen.queryByRole("region", { name: "Happening now" });
      return region ? within(region).getAllByRole("link").map((room) => room.textContent) : [];
    };

    it("opens from Hangs, over the rooms in the sidebar, which is marked in place of a room while it shows, as Home is on the rail", async () => {
      serveHangs(listing(OVER));
      const { user } = showWorkspace("/rooms/general", ada, HANGS_ON);
      await roomHeading();
      expect(hangsRow()).not.toHaveAttribute("aria-current");
      expect(hangsRequests()).toBe(0);

      await user.click(hangsRow()!);
      expect(await pageHeading()).toBeInTheDocument();
      expect(location.pathname).toBe("/hangs");
      expect(document.title).toBe("Hangs");
      expect(hangsRow()).toHaveAttribute("aria-current", "page");
      expect(within(screen.getByRole("region", { name: "Rooms" })).queryAllByRole("link", { current: "page" })).toEqual([]);
      expect(railCurrent()).toEqual(["Home"]);
      await waitFor(() => expect(recent()).toEqual(["/rooms/general/threads/m7"]));

      // A row goes to its hang's thread, beside its room.
      await user.click(within(screen.getByRole("region", { name: "Recent hangs" })).getByRole("link"));
      expect(location.pathname).toBe("/rooms/general/threads/m7");
      expect(await screen.findByRole("complementary", { name: "Thread" })).toBeInTheDocument();
      expect(await roomHeading()).toHaveTextContent("general");
      expect(hangsRow()).not.toHaveAttribute("aria-current");
    });

    it("shows at its address as the workspace opens, and asks for its hangs again as the workspace socket says they've changed", async () => {
      let over = [OVER];
      serveHangs(() => Response.json({ huddles: over }));
      showWorkspace("/hangs", ada, HANGS_ON);
      expect(await pageHeading()).toBeInTheDocument();
      await waitFor(() => expect(recent()).toEqual(["/rooms/general/threads/m7"]));
      expect(hangsRow()).toHaveAttribute("aria-current", "page");

      over = [{ ...OVER, roomId: "random", messageId: "m9" }, OVER];
      await workspaceSends({ type: "room.unread", roomId: "random", at: NOON });
      const asked = hangsRequests();
      await workspaceSends({ type: "huddles.changed" });
      await waitFor(() => expect(recent()).toEqual(["/rooms/random/threads/m9", "/rooms/general/threads/m7"]));
      expect(hangsRequests()).toBe(asked + 1);
    });

    it("lists the hangs going on as the sidebar hears of them, which Hangs in the sidebar counts, each with Join, which opens that hang's preview", async () => {
      serveHangs(listing(), { ...roomList(rooms), huddles: { random: GOING } });
      const { user } = showWorkspace("/hangs", ada, HANGS_ON);
      await pageHeading();
      await waitFor(() => expect(goingOn()).toEqual(["random"]));
      expect(hangsRow()).toHaveAccessibleName("Hangs, 1 happening now");

      await workspaceSends({ type: "room.huddle", roomId: "general", huddle: { ...GOING, startedAt: "2026-11-10T10:05:00.000Z" } });
      await waitFor(() => expect(goingOn()).toEqual(["general", "random"]));
      expect(hangsRow()).toHaveAccessibleName("Hangs, 2 happening now");
      await workspaceSends({ type: "room.huddle", roomId: "random", huddle: null });
      await waitFor(() => expect(goingOn()).toEqual(["general"]));
      expect(hangsRow()).toHaveAccessibleName("Hangs, 1 happening now");

      await user.click(screen.getByRole("button", { name: "Join the hang in general" }));
      expect(await screen.findByRole("dialog", { name: "Join the hang in general" })).toHaveAccessibleDescription("1 person is in it now.");
      expect(location.pathname).toBe("/hangs");
    });

    it("has no Hangs in the sidebar while hangs are off, nor any hang going on, though its address still lists the ones that are over", async () => {
      serveHangs(listing(OVER), { ...roomList(rooms), huddles: { random: GOING } });
      showWorkspace("/hangs");
      await pageHeading();
      await waitFor(() => expect(recent()).toEqual(["/rooms/general/threads/m7"]));
      expect(hangsRow()).toBeNull();
      expect(goingOn()).toEqual([]);
    });

    it("goes to sign in when the session has ended by the time it asks for its hangs", async () => {
      serveHangs(() => Response.json({ error: "Not signed in" }, { status: 401 }));
      const { onSessionChanged } = showWorkspace("/hangs", ada, HANGS_ON);
      await waitFor(() => expect(onSessionChanged).toHaveBeenCalledWith(null));
    });

    it("says why its hangs didn't load", async () => {
      serveHangs(() => Response.json({ error: "Something went wrong" }, { status: 500 }));
      showWorkspace("/hangs", ada, HANGS_ON);
      expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong");
      expect(await pageHeading()).toBeInTheDocument();
    });
  });
});

describe("Threads", () => {
  const threadsRow = () => within(screen.getByRole("complementary", { name: "Conversations" })).getByRole("link", { name: /^Threads/ });
  const activityButton = () => within(screen.getByRole("navigation", { name: "Workspace" })).getByRole("button", { name: "Activity" });

  it("opens /threads from the sidebar Threads row and with Cmd/Ctrl+Shift+T (ignoring dialogs)", async () => {
    vi.stubGlobal("WebSocket", WorkspaceSocket);
    serve({
      "GET /api/threads": () => Response.json({ threads: [], next: null }),
      "GET /api/searches?q=": () => Response.json({ search: null, matches: [], next: null, rooms: [], recent: [] }),
    });
    const { user } = showWorkspace("/rooms/general");
    await roomHeading();

    // Clicking Threads opens /threads and marks Threads current and Home on the rail.
    await user.click(threadsRow());
    expect(location.pathname).toBe("/threads");
    expect(await screen.findByRole("heading", { level: 1, name: "Threads" })).toBeInTheDocument();
    expect(threadsRow()).toHaveAttribute("aria-current", "page");
    expect(railCurrent()).toEqual(["Home"]);

    // Go back to a room, then press Ctrl+Shift+T (on non-Mac) to open Threads.
    act(() => navigate("/rooms/general"));
    await roomHeading();
    vi.stubGlobal("navigator", { ...navigator, platform: "Win32" });
    fireEvent.keyDown(window, { key: "T", code: "KeyT", ctrlKey: true, shiftKey: true });
    expect(location.pathname).toBe("/threads");
    expect(await screen.findByRole("heading", { level: 1, name: "Threads" })).toBeInTheDocument();

    // Cmd+Shift+T works on Mac too, and is ignored inside a dialog.
    act(() => navigate("/rooms/general"));
    await roomHeading();
    vi.stubGlobal("navigator", { ...navigator, platform: "MacIntel" });
    await user.click(topBarSearch());
    const dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(dialog, { key: "T", code: "KeyT", metaKey: true, shiftKey: true });
    expect(location.pathname).toBe("/rooms/general");
    await user.keyboard("{Escape}");
    fireEvent.keyDown(window, { key: "T", code: "KeyT", metaKey: true, shiftKey: true });
    expect(location.pathname).toBe("/threads");
  });

  it("includes badgeUnreadThreads in Activity unread count and useAppBadge, and refreshes /threads on threads.changed", async () => {
    vi.stubGlobal("WebSocket", WorkspaceSocket);
    const badges = badgeTheApp();
    let threadRequests = 0;
    const initial = roomList(rooms);
    serve({
      "GET /api/sidebar": () =>
        Response.json({
          ...initial,
          rooms: initial.rooms.map((r, i) => (i === 0 ? { ...r, unread: true } : r)),
          unreadThreads: 2,
          threadMentions: 0,
          badgeUnreadThreads: 1,
        }),
      "GET /api/threads": () => {
        threadRequests++;
        return Response.json({ threads: [], next: null });
      },
    });

    showWorkspace("/threads");
    await screen.findByRole("heading", { level: 1, name: "Threads" });

    // 1 unread room (#general) + 1 badgeUnreadThreads = 2 in Activity and app badge.
    // Sidebar Threads is bold with no pill because threadMentions is 0.
    await waitFor(() => expect(activityButton()).toHaveAccessibleDescription("2 unread"));
    expect(badges.at(-1)).toBe(2);
    expect(threadsRow()).toHaveClass("font-[650]");
    expect(threadsRow()).toHaveAccessibleName("Threads, unread");

    // threads.changed updates counts live and reloads /threads.
    const before = threadRequests;
    await workspaceSends({ type: "threads.changed", unread: 3, mentions: 2, badgeUnread: 3 });
    await waitFor(() => expect(activityButton()).toHaveAccessibleDescription("4 unread"));
    expect(badges.at(-1)).toBe(4);
    expect(threadsRow()).toHaveAccessibleName("Threads, 2 mentions");
    await waitFor(() => expect(threadRequests).toBeGreaterThan(before));

    // Count-less threads.changed ping still reloads /threads.
    const afterCounts = threadRequests;
    await workspaceSends({ type: "threads.changed" });
    await waitFor(() => expect(threadRequests).toBe(afterCounts + 1));
  });
});
