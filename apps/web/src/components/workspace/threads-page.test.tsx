import {
  MAX_MESSAGE_LENGTH,
  MESSAGE_TOO_LONG,
  type DirectoryUser,
  type FollowedThread,
  type FollowedThreads,
  type Me,
  type Message,
  type SidebarRoom,
  type ThreadRepliesPage,
  type ThreadReplyBody,
  type ThreadReplyCreated,
  type User,
} from "@ember/protocol";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sheet } from "@/components/ui/sheet";
import { BlockingContext } from "@/hooks/use-blocking";
import { PeopleContext } from "@/hooks/use-directory";
import { ThreadFollowBusContext, threadFollowBus, UNFOLLOW_THREAD_LABEL } from "@/hooks/use-thread-follows";
import { resetThreadOutbox, threadOutboxKey } from "@/lib/thread-outbox";
import { READ_DWELL_MS, ThreadsPage } from "./threads-page";

const ada: Me = { id: "ada", name: "Ada Lovelace", administrator: false };
const grace: User = { id: "grace", name: "Grace Hopper" };
const linus: User = { id: "linus", name: "Linus Torvalds" };

const listed = (user: User): DirectoryUser => ({
  ...user,
  bio: null,
  role: "member",
  status: "active",
  avatarUrl: `/users/${user.id}/avatar`,
});

const general: SidebarRoom = { id: "general", kind: "open", name: "general", icon: null, unread: false, involvement: "mentions" };
const design: SidebarRoom = { id: "design", kind: "closed", name: "Design", icon: null, unread: false, involvement: "mentions" };
const hiddenRoom: SidebarRoom = { id: "noise", kind: "open", name: "Noise", icon: null, unread: false, involvement: "invisible" };
const withGrace: SidebarRoom = {
  id: "dm-grace",
  kind: "direct",
  members: [{ id: ada.id, name: ada.name }, grace],
  activeAt: "2026-11-17T10:00:00.000Z",
  unread: false,
  involvement: "everything",
};

const msg = (id: string, text: string, overrides: Partial<Message> = {}): Message => ({
  id,
  clientMessageId: `c-${id}`,
  roomId: "general",
  creator: ada,
  body: `<p>${text}</p>`,
  plainText: text,
  mentions: [],
  createdAt: "2026-11-17T10:00:00.000Z",
  updatedAt: "2026-11-17T10:00:00.000Z",
  editedAt: null,
  boosts: [],
  ...overrides,
});

const unreadThread: FollowedThread = {
  roomId: "general",
  parent: msg("m1", "Deploy checklist?", {
    creator: ada,
    thread: { count: 2, latestAt: "2026-11-17T10:05:00.000Z", people: [grace] },
  }),
  replies: [
    msg("r1", "Tests are green", { creator: grace, parentId: "m1", alsoSent: false, createdAt: "2026-11-17T10:01:00.000Z" }),
    msg("r2", "Ready to ship", { creator: grace, parentId: "m1", alsoSent: false, createdAt: "2026-11-17T10:05:00.000Z" }),
  ],
  hasMore: false,
  unread: 1,
  mentions: 0,
  unreadAt: "2026-11-17T10:05:00.000Z",
  unreadMessageId: "r2",
  repliedAt: "2026-11-17T10:05:00.000Z",
};

const readThread: FollowedThread = {
  roomId: "design",
  parent: msg("m2", "New icon set", {
    roomId: "design",
    creator: linus,
    thread: { count: 1, latestAt: "2026-11-17T09:30:00.000Z", people: [ada] },
  }),
  replies: [
    msg("r3", "Looks sharp!", { roomId: "design", creator: ada, parentId: "m2", alsoSent: false, createdAt: "2026-11-17T09:30:00.000Z" }),
  ],
  hasMore: false,
  unread: 0,
  mentions: 0,
  unreadAt: null,
  unreadMessageId: null,
  repliedAt: "2026-11-17T09:30:00.000Z",
};

const hiddenThread: FollowedThread = {
  roomId: "noise",
  parent: msg("m-hidden", "Secret noise", { roomId: "noise", creator: grace }),
  replies: [msg("r-hidden", "Should not show", { roomId: "noise", creator: linus, parentId: "m-hidden", alsoSent: false })],
  hasMore: false,
  unread: 1,
  mentions: 0,
  unreadAt: "2026-11-17T11:00:00.000Z",
  unreadMessageId: "r-hidden",
  repliedAt: "2026-11-17T11:00:00.000Z",
};

/** Controllable IntersectionObserver so tests can move individual thread cards in and out of view. */
class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  observed = new Set<Element>();
  constructor(private readonly callback: IntersectionObserverCallback) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(element: Element) {
    this.observed.add(element);
  }
  unobserve(element: Element) {
    this.observed.delete(element);
  }
  disconnect() {
    this.observed.clear();
  }
  static intersect(element: Element, isIntersecting: boolean) {
    act(() => {
      for (const instance of FakeIntersectionObserver.instances) {
        if (!instance.observed.has(element)) continue;
        instance.callback([{ target: element, isIntersecting } as IntersectionObserverEntry], instance as unknown as IntersectionObserver);
      }
    });
  }
}

interface RequestHandler {
  (input: string, init?: RequestInit): Response | Promise<Response>;
}

function serve(handlers: Record<string, RequestHandler> = {}) {
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const method = init?.method ?? "GET";
    const path = String(input);
    const exact = handlers[`${method} ${path}`];
    if (exact) return exact(path, init);
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  return fetchMock;
}

interface ShowOptions {
  rooms?: SidebarRoom[] | null;
  unreadThreads?: number;
  changes?: number;
  blocked?: string[];
}

/** What shows the Threads page, which a page loaded again loads afresh. */
const PAGE_MODULES = { ThreadsPage, ThreadFollowBusContext, threadFollowBus, PeopleContext, BlockingContext, Sheet };

/** What a page loaded again shows the Threads page with, keeping nothing but what this browser stored. */
async function reloadedModules(): Promise<typeof PAGE_MODULES> {
  vi.resetModules();
  const [threadsPage, follows, directory, blocking, sheet] = await Promise.all([
    import("./threads-page"),
    import("@/hooks/use-thread-follows"),
    import("@/hooks/use-directory"),
    import("@/hooks/use-blocking"),
    import("@/components/ui/sheet"),
  ]);
  return { ...threadsPage, ...follows, ...directory, ...blocking, ...sheet };
}

function showPage(initial: ShowOptions = {}, modules = PAGE_MODULES) {
  const onFailed = vi.fn();
  const bus = modules.threadFollowBus();
  const directory = new Map([ada, grace, linus].map((user) => [user.id, listed(user)]));
  let current: Required<ShowOptions> = { rooms: [general, design, hiddenRoom, withGrace], unreadThreads: 0, changes: 0, blocked: [], ...initial };

  function Page({ rooms, unreadThreads, changes, blocked }: Required<ShowOptions>) {
    return (
      <modules.PeopleContext value={directory}>
        <modules.ThreadFollowBusContext value={bus}>
          <modules.BlockingContext value={{ blocked: new Set(blocked), setBlocked: async () => true }}>
            <modules.Sheet>
              <modules.ThreadsPage me={ada} rooms={rooms} unreadThreads={unreadThreads} changes={changes} onFailed={onFailed} />
            </modules.Sheet>
          </modules.BlockingContext>
        </modules.ThreadFollowBusContext>
      </modules.PeopleContext>
    );
  }

  const view = render(<Page {...current} />);
  const show = (next: ShowOptions) => view.rerender(<Page {...(current = { ...current, ...next })} />);
  return { ...view, show, onFailed, bus, user: userEvent.setup() };
}

beforeEach(() => {
  FakeIntersectionObserver.instances = [];
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  resetThreadOutbox();
  localStorage.clear();
  history.replaceState(null, "", "/threads");
});

afterEach(() => {
  resetThreadOutbox();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  history.replaceState(null, "", "/");
  document.title = "";
});

describe("ThreadsPage", () => {
  it("renders expanded cards in order, filters hidden rooms, and places NewSeparator above unreadMessageId", async () => {
    serve({
      "GET /api/threads": () => Response.json({ threads: [unreadThread, hiddenThread, readThread], next: null } satisfies FollowedThreads),
    });

    showPage({ unreadThreads: 1 });
    expect(document.title).toBe("Threads");
    const heading = screen.getByRole("heading", { level: 1, name: "Threads" });
    expect(heading).toHaveClass("text-[18px]", "font-extrabold");
    expect(heading.previousElementSibling?.tagName).toBe("svg");

    const cards = await screen.findAllByRole("listitem");
    expect(cards).toHaveLength(2);
    // Unread thread first, hidden room's thread excluded (Greptile P2 #4), read thread second.
    expect(cards[0]).toHaveAttribute("data-thread-card", "m1");
    expect(cards[1]).toHaveAttribute("data-thread-card", "m2");
    expect(screen.queryByText("Secret noise")).not.toBeInTheDocument();

    // First card has room link, participants, Open in room link, parent, replies, and NewSeparator above r2.
    expect(within(cards[0]!).getByRole("link", { name: "general" })).toHaveAttribute("href", "/rooms/general");
    expect(within(cards[0]!).getByText("Ada Lovelace, Grace Hopper")).toBeInTheDocument();
    expect(within(cards[0]!).getByRole("link", { name: "Open in room" })).toHaveAttribute("href", "/rooms/general/threads/m1");
    expect(within(cards[0]!).getByText("Deploy checklist?")).toBeInTheDocument();
    expect(within(cards[0]!).getByText("Tests are green")).toBeInTheDocument();
    expect(within(cards[0]!).getByText("Ready to ship")).toBeInTheDocument();

    const separator = within(cards[0]!).getByRole("separator", { name: "New messages" });
    expect(separator.closest("[data-message-id]")).toHaveAttribute("data-message-id", "r2");
    expect(within(cards[1]!).queryByRole("separator", { name: "New messages" })).toBeNull();
  });

  it("renders DeletedMessage and BlockedMessage parents cleanly without leaking a deleted author's name", async () => {
    const deletedParent: FollowedThread = {
      ...readThread,
      roomId: "general",
      parent: msg("m-del", "", { creator: linus, deleted: true, body: "", plainText: "", thread: { count: 1, latestAt: "2026-11-17T10:00:00.000Z", people: [grace] } }),
      replies: [msg("r-del", "Still here", { creator: grace, parentId: "m-del", alsoSent: false })],
    };
    const blockedParent: FollowedThread = {
      ...readThread,
      roomId: "design",
      parent: msg("m-blk", "Blocked parent body", { roomId: "design", creator: linus }),
      replies: [msg("r-blk", "Reply to blocked", { roomId: "design", creator: grace, parentId: "m-blk", alsoSent: false })],
    };
    serve({
      "GET /api/threads": () => Response.json({ threads: [deletedParent, blockedParent], next: null } satisfies FollowedThreads),
    });

    showPage({ blocked: [linus.id] });
    const cards = await screen.findAllByRole("listitem");
    expect(within(cards[0]!).getByText("This message was deleted.")).toBeInTheDocument();
    // Deleted parent's author (Linus) must NOT leak in either the header participants or body.
    expect(within(cards[0]!).queryByText(/Linus/)).not.toBeInTheDocument();
    expect(within(cards[1]!).getByRole("button", { name: "Message from someone you blocked" })).toBeInTheDocument();
    expect(within(cards[1]!).queryByText("Blocked parent body")).not.toBeInTheDocument();
  });

  it("mounts Composer on demand behind a collapsed Reply… button, peeks local draft, and posts an inline reply over HTTP", async () => {
    localStorage.setItem("composer-draft-ada-general/threads/m1", "<p>Saved draft</p>");
    let postedBody: unknown;
    serve({
      "GET /api/threads": () => Response.json({ threads: [unreadThread, readThread], next: null } satisfies FollowedThreads),
      "POST /api/rooms/general/threads/m1/replies": async (_path, init) => {
        postedBody = JSON.parse(String(init?.body));
        const { clientMessageId, body, alsoSend } = postedBody as { clientMessageId: string; body: string; alsoSend: boolean };
        const created = msg("r-new", "Shipped it!", {
          clientMessageId,
          body,
          creator: ada,
          parentId: "m1",
          alsoSent: alsoSend,
          createdAt: "2026-11-17T10:10:00.000Z",
        });
        return Response.json(
          {
            message: created,
            parent: { ...unreadThread.parent, thread: { count: 3, latestAt: created.createdAt, people: [grace, ada] } },
          } satisfies ThreadReplyCreated,
          { status: 201 },
        );
      },
    });

    const { user } = showPage({ unreadThreads: 1 });
    const cards = await screen.findAllByRole("listitem");
    // No Lexical editors mounted upfront for any card!
    expect(screen.queryByRole("textbox", { name: "Write a reply" })).not.toBeInTheDocument();
    // Collapsed button shows the local draft indicator for card 1, not card 2.
    expect(within(cards[0]!).getByRole("button", { name: /Reply…/ })).toHaveTextContent("Draft");
    expect(within(cards[1]!).getByRole("button", { name: /Reply…/ })).not.toHaveTextContent("Draft");

    await user.click(within(cards[0]!).getByRole("button", { name: /Reply…/ }));
    const box = await within(cards[0]!).findByRole("textbox", { name: "Write a reply" });
    // Inline composer sits inside a div, not a room footer landmark.
    expect(cards[0]!.querySelector("footer")).toBeNull();
    expect(box).toHaveValue("Saved draft");

    await user.clear(box);
    await user.click(within(cards[0]!).getByRole("checkbox", { name: "Also send to #general" }));
    await user.type(box, "Shipped it!{Enter}");

    expect(within(cards[0]!).getByText("Shipped it!")).toBeInTheDocument();
    expect(box).toHaveValue("");
    await waitFor(() => expect(within(cards[0]!).getByText("3 replies")).toBeInTheDocument());
    expect(postedBody).toMatchObject({ body: "<p>Shipped it!</p>", alsoSend: true });
  });

  it("keeps a card whose unfollow was answered after a newer follow of its thread was heard", async () => {
    let answer!: (response: Response) => void;
    serve({
      "GET /api/threads": () => Response.json({ threads: [readThread], next: null } satisfies FollowedThreads),
      "PUT /api/rooms/design/threads/m2/follow": () => new Promise<Response>((resolve) => (answer = resolve)),
    });

    const { user, bus } = showPage();
    const card = await screen.findByRole("listitem");
    const heard = vi.fn();
    bus.listen(heard);
    await user.click(within(card).getByRole("button", { name: "Thread options" }));
    await user.click(await screen.findByRole("menuitem", { name: UNFOLLOW_THREAD_LABEL }));
    // Another tab follows it again, which the workspace's socket tells of before this answer comes.
    act(() => bus.hear({ roomId: "design", threadId: "m2", following: true }));
    await act(async () => answer(Response.json({ following: false })));

    expect(screen.getByRole("listitem")).toHaveAttribute("data-thread-card", "m2");
    expect(heard).toHaveBeenCalledExactlyOnceWith({ roomId: "design", threadId: "m2", following: true });
  });

  it("loads earlier replies when Show earlier replies is clicked and preserves them across refreshes", async () => {
    const truncated: FollowedThread = {
      ...readThread,
      roomId: "general",
      parent: msg("m1", "Long discussion", { thread: { count: 4, latestAt: "2026-11-17T10:05:00.000Z", people: [grace] } }),
      replies: [msg("r3", "Third", { creator: grace, parentId: "m1", alsoSent: false }), msg("r4", "Fourth", { creator: grace, parentId: "m1", alsoSent: false })],
      hasMore: true,
    };
    let fetches = 0;
    serve({
      "GET /api/threads": () => {
        fetches++;
        return Response.json({ threads: [truncated], next: null } satisfies FollowedThreads);
      },
      "GET /api/rooms/general/threads/m1/replies?before=r3": () =>
        Response.json({
          messages: [msg("r1", "First", { creator: grace, parentId: "m1", alsoSent: false }), msg("r2", "Second", { creator: grace, parentId: "m1", alsoSent: false })],
          hasMore: false,
        } satisfies ThreadRepliesPage),
    });

    const { user, show } = showPage();
    const button = await screen.findByRole("button", { name: "Show earlier replies" });
    await user.click(button);

    await waitFor(() => expect(screen.getByText("First")).toBeInTheDocument());
    expect(screen.getByText("Second")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show earlier replies" })).not.toBeInTheDocument();

    // Refreshing on changes keeps the expanded earlier replies.
    show({ changes: 1 });
    await waitFor(() => expect(fetches).toBe(2));
    expect(screen.getByText("First")).toBeInTheDocument();
    expect(screen.getByText("Fourth")).toBeInTheDocument();
  });

  it("unfollows a thread from the card options menu and removes it from the list", async () => {
    let putPayload: unknown;
    serve({
      "GET /api/threads": () => Response.json({ threads: [unreadThread, readThread], next: null } satisfies FollowedThreads),
      "PUT /api/rooms/general/threads/m1/follow": async (_path, init) => {
        putPayload = JSON.parse(String(init?.body));
        return Response.json({ following: false });
      },
    });

    const { user, bus } = showPage({ unreadThreads: 1 });
    const heard = vi.fn();
    bus.listen(heard);

    const cards = await screen.findAllByRole("listitem");
    await user.click(within(cards[0]!).getByRole("button", { name: "Thread options" }));
    await user.click(await screen.findByRole("menuitem", { name: UNFOLLOW_THREAD_LABEL }));

    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
    expect(putPayload).toEqual({ following: false });
    expect(heard).toHaveBeenCalledWith({ roomId: "general", threadId: "m1", following: false });
    expect(screen.queryByText("Deploy checklist?")).not.toBeInTheDocument();
  });

  it("auto-marks an unread card read after dwell while visible and keeps NewSeparator during the visit", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    let markedPayload: unknown;
    let unreadNow = true;
    serve({
      "GET /api/threads": () =>
        Response.json({
          threads: [unreadNow ? unreadThread : { ...unreadThread, unread: 0, unreadAt: null, unreadMessageId: null }],
          next: null,
        } satisfies FollowedThreads),
      "POST /api/rooms/general/threads/m1/read": async (_path, init) => {
        markedPayload = JSON.parse(String(init?.body));
        unreadNow = false;
        return new Response(null, { status: 204 });
      },
    });

    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const { show } = showPage({ unreadThreads: 1 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const card = screen.getByRole("listitem");
    const marker = card.querySelector("[data-thread-read-marker]")!;
    expect(marker).not.toBeNull();
    expect(within(card).getByRole("separator", { name: "New messages" })).toBeInTheDocument();

    // Intersecting only the outer card (e.g. card header peeking into view while unread replies are off-screen) does NOT mark read.
    visibility.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    FakeIntersectionObserver.intersect(card, true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_DWELL_MS + 500);
    });
    expect(markedPayload).toBeUndefined();

    // Intersecting the end-of-replies marker while tab is hidden does NOT mark read.
    visibility.mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    FakeIntersectionObserver.intersect(marker, true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_DWELL_MS + 500);
    });
    expect(markedPayload).toBeUndefined();

    // Becoming visible starts the dwell timer; leaving before READ_DWELL_MS cancels it.
    visibility.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_DWELL_MS - 200);
    });
    FakeIntersectionObserver.intersect(marker, false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(markedPayload).toBeUndefined();

    // Dwelling for full READ_DWELL_MS with the end-of-replies marker visible marks read with { upTo: thread.repliedAt } and keeps NewSeparator!
    FakeIntersectionObserver.intersect(marker, true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_DWELL_MS);
    });
    expect(markedPayload).toEqual({ upTo: unreadThread.repliedAt });
    expect(within(card).getByRole("separator", { name: "New messages" })).toBeInTheDocument();

    // Even after threads.changed refreshes /threads with unread: 0, the red New line stays as a visit bookmark!
    show({ unreadThreads: 0, changes: 1 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(within(screen.getByRole("listitem")).getByRole("separator", { name: "New messages" })).toBeInTheDocument();
  });

  it("offers Mark all read in the header when unread threads exist and paginates with Load more", async () => {
    let markAllCalled = 0;
    serve({
      "GET /api/threads": () => Response.json({ threads: [unreadThread], next: "cursor-2" } satisfies FollowedThreads),
      "GET /api/threads?cursor=cursor-2": () => Response.json({ threads: [readThread], next: null } satisfies FollowedThreads),
      "POST /api/threads/read": () => {
        markAllCalled++;
        return new Response(null, { status: 204 });
      },
    });

    const { user } = showPage({ unreadThreads: 1 });
    await screen.findByText("Deploy checklist?");

    // Load page 2 via cursor.
    await user.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("New icon set");
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();

    // Mark all read clears header button.
    const markAll = screen.getByRole("button", { name: "Mark all read" });
    await user.click(markAll);
    await waitFor(() => expect(markAllCalled).toBe(1));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument());
  });

  it("shows empty state when no followed threads exist", async () => {
    serve({
      "GET /api/threads": () => Response.json({ threads: [], next: null } satisfies FollowedThreads),
    });

    showPage();
    expect(await screen.findByText("No threads yet. Threads you start, reply to, or follow show up here.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument();
  });

  it("offers Load more, not the empty state, when a page shows no cards but more pages follow", async () => {
    serve({
      "GET /api/threads": () => Response.json({ threads: [hiddenThread], next: "cursor-2" } satisfies FollowedThreads),
      "GET /api/threads?cursor=cursor-2": () => Response.json({ threads: [readThread], next: null } satisfies FollowedThreads),
    });

    const { user } = showPage();
    await user.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByText("New icon set")).toBeInTheDocument();
    expect(screen.queryByText(/No threads yet/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("keeps an older unread card at index 0 with its NewSeparator and open inline Composer intact after auto-mark-read reorders page 1", async () => {
    const newerRead: FollowedThread = {
      ...readThread,
      repliedAt: "2026-11-17T12:00:00.000Z",
    };
    const nowReadU1: FollowedThread = {
      ...unreadThread,
      unread: 0,
      unreadAt: null,
      unreadMessageId: null,
    };
    let page: FollowedThreads = { threads: [unreadThread, newerRead], next: null };
    serve({
      "GET /api/threads": () => Response.json(page),
      "POST /api/rooms/general/threads/m1/read": () => new Response(null, { status: 204 }),
    });

    const { user, show } = showPage({ unreadThreads: 1 });
    const initialCards = await screen.findAllByRole("listitem");
    expect(initialCards.map((c) => c.getAttribute("data-thread-card"))).toEqual(["m1", "m2"]);

    // Open the inline composer on U1 and start typing.
    await user.click(within(initialCards[0]!).getByRole("button", { name: /Reply…/ }));
    const box = await within(initialCards[0]!).findByRole("textbox", { name: "Write a reply" });
    await user.type(box, "Draft in progress");

    // Server marks U1 read and now returns [newerRead, nowReadU1] (reordered by repliedAt).
    page = { threads: [newerRead, nowReadU1], next: null };
    show({ unreadThreads: 0, changes: 1 });

    await waitFor(() => expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument());
    const afterCards = screen.getAllByRole("listitem");
    expect(afterCards.map((c) => c.getAttribute("data-thread-card"))).toEqual(["m1", "m2"]);
    expect(within(afterCards[0]!).getByRole("separator", { name: "New messages" })).toBeInTheDocument();
    expect(within(afterCards[0]!).getByRole("textbox", { name: "Write a reply" })).toHaveValue("Draft in progress");
  });

  it("keeps an already-shown card mounted at index 0 when next !== null pushes it off page 1, appends shifted read tail, and prepends genuinely new unread threads", async () => {
    const newerRead: FollowedThread = {
      ...readThread,
      repliedAt: "2026-11-17T12:00:00.000Z",
    };
    const olderReadSlidingUp: FollowedThread = {
      roomId: "design",
      parent: msg("m3", "Older design thread", { roomId: "design", creator: linus }),
      replies: [msg("r-old", "Earlier note", { roomId: "design", creator: grace, parentId: "m3", alsoSent: false })],
      hasMore: false,
      unread: 0,
      mentions: 0,
      unreadAt: null,
      unreadMessageId: null,
      repliedAt: "2026-11-17T08:00:00.000Z",
    };
    const brandNewUnread: FollowedThread = {
      roomId: "general",
      parent: msg("m4", "Fresh incident", { creator: grace }),
      replies: [msg("r-inc", "Investigating now", { creator: linus, parentId: "m4", alsoSent: false, createdAt: "2026-11-17T13:00:00.000Z" })],
      hasMore: false,
      unread: 1,
      mentions: 0,
      unreadAt: "2026-11-17T13:00:00.000Z",
      unreadMessageId: "r-inc",
      repliedAt: "2026-11-17T13:00:00.000Z",
    };

    let page: FollowedThreads = { threads: [unreadThread, newerRead], next: "cursor-2" };
    serve({
      "GET /api/threads": () => Response.json(page),
      "POST /api/rooms/general/threads/m1/read": () => new Response(null, { status: 204 }),
    });

    const { user, show } = showPage({ unreadThreads: 1 });
    const initialCards = await screen.findAllByRole("listitem");
    expect(initialCards.map((c) => c.getAttribute("data-thread-card"))).toEqual(["m1", "m2"]);

    // Open inline composer on m1 and type while reading.
    await user.click(within(initialCards[0]!).getByRole("button", { name: /Reply…/ }));
    const box = await within(initialCards[0]!).findByRole("textbox", { name: "Write a reply" });
    await user.type(box, "Still typing");

    // m1 is marked read and pushed off page 1 (next !== null), while m3 slides into the tail of page 1.
    page = { threads: [newerRead, olderReadSlidingUp], next: "cursor-3" };
    show({ unreadThreads: 0, changes: 1 });

    await screen.findByText("Older design thread");
    const afterPushOff = screen.getAllByRole("listitem");
    // m1 stays at index 0 (not vanished!), m2 at index 1, and shifted tail m3 appends at the end (not prepended!).
    expect(afterPushOff.map((c) => c.getAttribute("data-thread-card"))).toEqual(["m1", "m2", "m3"]);
    expect(within(afterPushOff[0]!).getByRole("separator", { name: "New messages" })).toBeInTheDocument();
    expect(within(afterPushOff[0]!).getByRole("textbox", { name: "Write a reply" })).toHaveValue("Still typing");
    expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument();

    // A genuinely new unread thread arriving on refresh DOES prepend at index 0.
    page = { threads: [brandNewUnread, newerRead], next: "cursor-4" };
    show({ unreadThreads: 1, changes: 2 });

    await screen.findByText("Fresh incident");
    const afterNewUnread = screen.getAllByRole("listitem");
    expect(afterNewUnread.map((c) => c.getAttribute("data-thread-card"))).toEqual(["m4", "m1", "m2", "m3"]);
    expect(within(afterNewUnread[1]!).getByRole("textbox", { name: "Write a reply" })).toHaveValue("Still typing");
  });

  it("shows an optimistic bubble immediately on Send, clears composer and draft at 0ms, and confirms on 201", async () => {
    const draftKey = "composer-draft-ada-general/threads/m1";
    const outboxKey = threadOutboxKey("ada", "general", "m1");
    let posted!: ThreadReplyBody;
    let resolvePost!: (response: Response) => void;
    serve({
      "GET /api/threads": () => Response.json({ threads: [unreadThread], next: null } satisfies FollowedThreads),
      "POST /api/rooms/general/threads/m1/replies": (_path, init) => {
        posted = JSON.parse(String(init?.body)) as ThreadReplyBody;
        return new Promise<Response>((resolve) => {
          resolvePost = resolve;
        });
      },
    });

    const { user } = showPage({ unreadThreads: 1 });
    const card = await screen.findByRole("listitem");
    await user.click(within(card).getByRole("button", { name: /Reply…/ }));
    const box = await within(card).findByRole("textbox", { name: "Write a reply" });
    const alsoSend = within(card).getByRole("checkbox", { name: "Also send to #general" });
    await user.click(alsoSend);
    await user.type(box, "Optimistic reply");
    expect(localStorage.getItem(draftKey)).toBe("<p>Optimistic reply</p>");

    // Optimistic bubble appears immediately while composer, draft, and alsoSend clear at 0ms.
    await user.keyboard("{Enter}");
    expect(box).toHaveValue("");
    expect(alsoSend).not.toBeChecked();
    expect(localStorage.getItem(draftKey)).toBeNull();
    expect(localStorage.getItem(outboxKey)).not.toBeNull();

    const optimisticArticle = within(card).getByText("Optimistic reply").closest("article")!;
    expect(optimisticArticle).toHaveAttribute("aria-busy", "true");
    expect(optimisticArticle).toHaveClass("opacity-60");
    // Pending bubbles do not disturb NewSeparator or the dwell read marker.
    expect(within(card).getByRole("separator", { name: "New messages" }).closest("[data-message-id]")).toHaveAttribute("data-message-id", "r2");
    expect(card.querySelector("[data-thread-read-marker]")).not.toBeNull();

    // Confirming with 201 replaces the optimistic bubble in place and removes the outbox key.
    const confirmed = msg("r-confirmed", "Optimistic reply", {
      clientMessageId: posted.clientMessageId,
      body: posted.body,
      creator: ada,
      parentId: "m1",
      alsoSent: true,
      createdAt: "2026-11-17T10:10:00.000Z",
    });
    const updatedParent = { ...unreadThread.parent, thread: { count: 3, latestAt: confirmed.createdAt, people: [grace, ada] } };
    act(() => resolvePost(Response.json({ message: confirmed, parent: updatedParent } satisfies ThreadReplyCreated, { status: 201 })));

    await waitFor(() => expect(within(card).getByText("3 replies")).toBeInTheDocument());
    const confirmedArticle = within(card).getByText("Optimistic reply").closest("article")!;
    expect(confirmedArticle).not.toHaveAttribute("aria-busy");
    expect(confirmedArticle).not.toHaveClass("opacity-60");
    expect(confirmedArticle.closest("[data-message-id]")).toHaveAttribute("data-message-id", "r-confirmed");
    expect(localStorage.getItem(outboxKey)).toBeNull();
  });

  it("refuses a too-long reply synchronously without clearing the composer or queuing an outbox entry", async () => {
    const fetchMock = serve({
      "GET /api/threads": () => Response.json({ threads: [readThread], next: null } satisfies FollowedThreads),
    });

    const { user } = showPage();
    const card = await screen.findByRole("listitem");
    await user.click(within(card).getByRole("button", { name: /Reply…/ }));
    const box = await within(card).findByRole("textbox", { name: "Write a reply" });
    const tooLong = "x".repeat(MAX_MESSAGE_LENGTH + 1);
    await user.click(box);
    await user.paste(tooLong);
    await user.keyboard("{Enter}");

    expect(within(card).getByRole("alert")).toHaveTextContent(MESSAGE_TOO_LONG);
    expect(box).toHaveValue(tooLong);
    expect(localStorage.getItem(threadOutboxKey("ada", "design", "m2"))).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows Retry and Discard on transient failure, retries with the exact same clientMessageId, and clears localStorage on 201", async () => {
    const sent: ThreadReplyBody[] = [];
    serve({
      "GET /api/threads": () => Response.json({ threads: [readThread], next: null } satisfies FollowedThreads),
      "POST /api/rooms/design/threads/m2/replies": async (_path, init) => {
        const reply = JSON.parse(String(init?.body)) as ThreadReplyBody;
        sent.push(reply);
        if (sent.length === 1) throw new TypeError("Failed to fetch");
        if (sent.length === 2) return Response.json({ error: "Server busy" }, { status: 503 });
        const created = msg(`r-${sent.length}`, "Reply", {
          roomId: "design",
          clientMessageId: reply.clientMessageId,
          body: reply.body,
          plainText: "On it",
          parentId: "m2",
          alsoSent: reply.alsoSend,
          createdAt: "2026-11-17T10:10:00.000Z",
        });
        return Response.json({ message: created, parent: readThread.parent } satisfies ThreadReplyCreated, { status: 201 });
      },
    });

    const { user } = showPage();
    const card = await screen.findByRole("listitem");
    await user.click(within(card).getByRole("button", { name: /Reply…/ }));
    const box = await within(card).findByRole("textbox", { name: "Write a reply" });
    await user.click(within(card).getByRole("checkbox", { name: "Also send to #Design" }));
    await user.type(box, "On it{Enter}");
    expect(box).toHaveValue("");

    // Network error keeps optimistic bubble with reason + Retry & Discard.
    await waitFor(() => expect(within(card).getByRole("alert")).toHaveTextContent("Couldn't reach Ember."));
    expect(within(card).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Discard" })).toBeInTheDocument();

    // First Retry hits 503 -> still retryable with the server reason.
    await user.click(within(card).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(within(card).getByRole("alert")).toHaveTextContent("Server busy"));

    // Second Retry succeeds with 201 -> replaces bubble, clears localStorage, reuses exact clientMessageId & alsoSend.
    await user.click(within(card).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(within(card).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument());
    expect(within(card).getByText("On it").closest("[data-message-id]")).toHaveAttribute("data-message-id", "r-3");
    expect(sent.map(({ clientMessageId, alsoSend }) => [clientMessageId, alsoSend])).toEqual([
      [sent[0]!.clientMessageId, true],
      [sent[0]!.clientMessageId, true],
      [sent[0]!.clientMessageId, true],
    ]);
    expect(localStorage.getItem(threadOutboxKey("ada", "design", "m2"))).toBeNull();

    // The next reply gets a fresh clientMessageId.
    await user.type(box, "On it{Enter}");
    await waitFor(() => expect(sent).toHaveLength(4));
    expect(sent[3]!.clientMessageId).not.toBe(sent[0]!.clientMessageId);
  });

  it("shows refusal reason and Discard only (no Retry) on permanent 4xx errors and clears localStorage on Discard", async () => {
    serve({
      "GET /api/threads": () => Response.json({ threads: [readThread], next: null } satisfies FollowedThreads),
      "POST /api/rooms/design/threads/m2/replies": () => Response.json({ error: "This thread was deleted." }, { status: 404 }),
    });

    const { user } = showPage();
    const card = await screen.findByRole("listitem");
    await user.click(within(card).getByRole("button", { name: /Reply…/ }));
    const box = await within(card).findByRole("textbox", { name: "Write a reply" });
    await user.type(box, "Too late{Enter}");

    await waitFor(() => expect(within(card).getByRole("alert")).toHaveTextContent("This thread was deleted."));
    expect(within(card).getByText("Too late")).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    const discard = within(card).getByRole("button", { name: "Discard" });
    expect(localStorage.getItem(threadOutboxKey("ada", "design", "m2"))).not.toBeNull();

    await user.click(discard);
    expect(within(card).queryByText("Too late")).not.toBeInTheDocument();
    expect(localStorage.getItem(threadOutboxKey("ada", "design", "m2"))).toBeNull();
  });

  it("keeps a reply safe in user-scoped localStorage and notifies onFailed on 401 signed out", async () => {
    serve({
      "GET /api/threads": () => Response.json({ threads: [readThread], next: null } satisfies FollowedThreads),
      "POST /api/rooms/design/threads/m2/replies": () => Response.json({ error: "Please sign in." }, { status: 401 }),
    });

    const { user, onFailed } = showPage();
    const card = await screen.findByRole("listitem");
    await user.click(within(card).getByRole("button", { name: /Reply…/ }));
    const box = await within(card).findByRole("textbox", { name: "Write a reply" });
    await user.type(box, "Draft before expiry{Enter}");

    await waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1));
    expect(within(card).getByRole("alert")).toHaveTextContent("Please sign in.");
    expect(within(card).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(localStorage.getItem(threadOutboxKey("ada", "design", "m2"))).not.toBeNull();
  });

  it("handles navigating away during an in-flight POST: auto-reconciles confirmed replies, keeps failures for Retry, and updates live if still in flight", async () => {
    const outboxKey = threadOutboxKey("ada", "design", "m2");
    const sent: ThreadReplyBody[] = [];
    let currentThread: FollowedThread = readThread;
    let resolvePost!: (response: Response) => void;
    serve({
      "GET /api/threads": () => Response.json({ threads: [currentThread], next: null } satisfies FollowedThreads),
      "POST /api/rooms/design/threads/m2/replies": (_path, init) => {
        sent.push(JSON.parse(String(init?.body)) as ThreadReplyBody);
        return new Promise<Response>((resolve) => {
          resolvePost = resolve;
        });
      },
    });

    // (a) Server already saved the reply and GET /api/threads returns it on remount -> auto-reconciles with zero duplicates.
    const first = showPage();
    const card1 = await screen.findByRole("listitem");
    await first.user.click(within(card1).getByRole("button", { name: /Reply…/ }));
    await first.user.type(await within(card1).findByRole("textbox", { name: "Write a reply" }), "Saved on server{Enter}");
    const firstClientId = sent[0]!.clientMessageId;
    first.unmount();

    const savedOnServer = msg("r-saved", "Saved on server", {
      roomId: "design",
      clientMessageId: firstClientId,
      creator: ada,
      parentId: "m2",
      alsoSent: false,
      createdAt: "2026-11-17T10:10:00.000Z",
    });
    currentThread = { ...readThread, replies: [...readThread.replies, savedOnServer], repliedAt: savedOnServer.createdAt };
    const second = showPage();
    const card2 = await screen.findByRole("listitem");
    expect(within(card2).getAllByText("Saved on server")).toHaveLength(1);
    await waitFor(() => expect(localStorage.getItem(outboxKey)).toBeNull());
    second.unmount();

    // (b) POST fails while away -> remount shows Retry/Discard and retries with original clientMessageId.
    const third = showPage();
    const card3 = await screen.findByRole("listitem");
    await third.user.click(within(card3).getByRole("button", { name: /Reply…/ }));
    await third.user.type(await within(card3).findByRole("textbox", { name: "Write a reply" }), "Failed while away{Enter}");
    const failedClientId = sent[1]!.clientMessageId;
    third.unmount();

    act(() => resolvePost(Response.json({ error: "Server busy" }, { status: 503 })));
    await waitFor(() => expect(JSON.parse(localStorage.getItem(outboxKey)!)[0].error).toBe("Server busy"));

    const fourth = showPage();
    const card4 = await screen.findByRole("listitem");
    expect(within(card4).getByText("Failed while away")).toBeInTheDocument();
    expect(within(card4).getByRole("alert")).toHaveTextContent("Server busy");
    await fourth.user.click(within(card4).getByRole("button", { name: "Retry" }));
    expect(sent[2]!.clientMessageId).toBe(failedClientId);
    // Remounting while that retry is STILL in flight shows it as sending (not failed!) and updates live on 201.
    fourth.unmount();

    const fifth = showPage();
    const card5 = await screen.findByRole("listitem");
    const sendingArticle = within(card5).getByText("Failed while away").closest("article")!;
    expect(sendingArticle).toHaveAttribute("aria-busy", "true");
    expect(within(card5).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();

    const retriedConfirmed = msg("r-retried", "Failed while away", {
      roomId: "design",
      clientMessageId: failedClientId,
      creator: ada,
      parentId: "m2",
      alsoSent: false,
      createdAt: "2026-11-17T10:15:00.000Z",
    });
    act(() => resolvePost(Response.json({ message: retriedConfirmed, parent: readThread.parent } satisfies ThreadReplyCreated, { status: 201 })));
    await waitFor(() => expect(within(card5).getByText("Failed while away").closest("[data-message-id]")).toHaveAttribute("data-message-id", "r-retried"));
    expect(localStorage.getItem(outboxKey)).toBeNull();
  });

  it("flips an orphaned mid-flight outbox reply to retryable Not sent after a page reload and retries with the same clientMessageId", async () => {
    const sent: ThreadReplyBody[] = [];
    serve({
      "GET /api/threads": () => Response.json({ threads: [readThread], next: null } satisfies FollowedThreads),
      "POST /api/rooms/design/threads/m2/replies": async (_path, init) => {
        const reply = JSON.parse(String(init?.body)) as ThreadReplyBody;
        sent.push(reply);
        if (sent.length === 1) return new Promise<Response>(() => {});
        const created = msg("r-reloaded", "After reload", {
          roomId: "design",
          clientMessageId: reply.clientMessageId,
          body: reply.body,
          parentId: "m2",
          alsoSent: reply.alsoSend,
          createdAt: "2026-11-17T10:10:00.000Z",
        });
        return Response.json({ message: created, parent: readThread.parent } satisfies ThreadReplyCreated, { status: 201 });
      },
    });

    const first = showPage();
    const card = await screen.findByRole("listitem");
    await first.user.click(within(card).getByRole("button", { name: /Reply…/ }));
    await first.user.click(within(card).getByRole("checkbox", { name: "Also send to #Design" }));
    await first.user.type(await within(card).findByRole("textbox", { name: "Write a reply" }), "After reload{Enter}");
    expect(sent).toHaveLength(1);
    first.unmount();

    // Full page reload clears module-level inFlight while localStorage retains the unconfirmed entry.
    const { user } = showPage({}, await reloadedModules());
    const reloaded = await screen.findByRole("listitem");
    expect(within(reloaded).getByText("After reload")).toBeInTheDocument();
    expect(within(reloaded).getByRole("alert")).toHaveTextContent("Not sent");
    await user.click(within(reloaded).getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(within(reloaded).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument());
    expect(sent.map(({ clientMessageId, alsoSend }) => [clientMessageId, alsoSend])).toEqual([
      [sent[0]!.clientMessageId, true],
      [sent[0]!.clientMessageId, true],
    ]);
    expect(localStorage.length).toBe(0);
  });

  it("falls back to in-memory outbox when storage is full so Retry still reuses the original clientMessageId", async () => {
    const sent: string[] = [];
    serve({
      "GET /api/threads": () => Response.json({ threads: [readThread], next: null } satisfies FollowedThreads),
      "POST /api/rooms/design/threads/m2/replies": async (_path, init) => {
        const { clientMessageId, body, alsoSend } = JSON.parse(String(init?.body)) as ThreadReplyBody;
        sent.push(clientMessageId);
        if (sent.length === 1) throw new TypeError("Failed to fetch");
        const created = msg("r-quota", "Done", {
          roomId: "design",
          clientMessageId,
          body,
          parentId: "m2",
          alsoSent: alsoSend,
          createdAt: "2026-11-17T10:10:00.000Z",
        });
        return Response.json({ message: created, parent: readThread.parent } satisfies ThreadReplyCreated, { status: 201 });
      },
    });

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    });

    const { user } = showPage();
    const card = await screen.findByRole("listitem");
    await user.click(within(card).getByRole("button", { name: /Reply…/ }));
    await user.type(await within(card).findByRole("textbox", { name: "Write a reply" }), "Done{Enter}");
    await waitFor(() => expect(within(card).getByRole("alert")).toHaveTextContent("Couldn't reach Ember."));

    await user.click(within(card).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(within(card).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument());
    expect(sent).toEqual([sent[0], sent[0]]);
  });

  it("keeps multiple rapid replies in the same thread ordered and independent when one fails and retries", async () => {
    const resolvers: Array<{ body: ThreadReplyBody; resolve: (response: Response) => void }> = [];
    serve({
      "GET /api/threads": () => Response.json({ threads: [readThread], next: null } satisfies FollowedThreads),
      "POST /api/rooms/design/threads/m2/replies": (_path, init) => {
        const body = JSON.parse(String(init?.body)) as ThreadReplyBody;
        return new Promise<Response>((resolve) => {
          resolvers.push({ body, resolve });
        });
      },
    });

    const { user } = showPage();
    const card = await screen.findByRole("listitem");
    await user.click(within(card).getByRole("button", { name: /Reply…/ }));
    const box = await within(card).findByRole("textbox", { name: "Write a reply" });

    await user.type(box, "First rapid{Enter}");
    await user.type(box, "Second rapid{Enter}");
    await user.type(box, "Third rapid{Enter}");
    expect(resolvers).toHaveLength(3);
    expect([...card.querySelectorAll("[data-message-id]")].map((el) => el.getAttribute("data-message-id"))).toEqual([
      "r3",
      resolvers[0]!.body.clientMessageId,
      resolvers[1]!.body.clientMessageId,
      resolvers[2]!.body.clientMessageId,
    ]);

    // First and third succeed while second fails independently.
    const firstConfirmed = msg("r-first", "First rapid", {
      roomId: "design",
      clientMessageId: resolvers[0]!.body.clientMessageId,
      parentId: "m2",
      alsoSent: false,
      createdAt: "2026-11-17T10:11:00.000Z",
    });
    const thirdConfirmed = msg("r-third", "Third rapid", {
      roomId: "design",
      clientMessageId: resolvers[2]!.body.clientMessageId,
      parentId: "m2",
      alsoSent: false,
      createdAt: "2026-11-17T10:13:00.000Z",
    });
    act(() => {
      resolvers[0]!.resolve(Response.json({ message: firstConfirmed, parent: readThread.parent } satisfies ThreadReplyCreated, { status: 201 }));
      resolvers[1]!.resolve(Response.json({ error: "Temporary outage" }, { status: 503 }));
      resolvers[2]!.resolve(Response.json({ message: thirdConfirmed, parent: readThread.parent } satisfies ThreadReplyCreated, { status: 201 }));
    });

    await waitFor(() => expect(within(card).getByRole("alert")).toHaveTextContent("Temporary outage"));
    expect(within(card).getByText("First rapid").closest("[data-message-id]")).toHaveAttribute("data-message-id", "r-first");
    expect(within(card).getByText("Third rapid").closest("[data-message-id]")).toHaveAttribute("data-message-id", "r-third");

    // Retrying only the second reply sends its exact clientMessageId and settles cleanly.
    await user.click(within(card).getByRole("button", { name: "Retry" }));
    expect(resolvers).toHaveLength(4);
    expect(resolvers[3]!.body.clientMessageId).toBe(resolvers[1]!.body.clientMessageId);
    const secondConfirmed = msg("r-second", "Second rapid", {
      roomId: "design",
      clientMessageId: resolvers[1]!.body.clientMessageId,
      parentId: "m2",
      alsoSent: false,
      createdAt: "2026-11-17T10:12:00.000Z",
    });
    act(() => resolvers[3]!.resolve(Response.json({ message: secondConfirmed, parent: readThread.parent } satisfies ThreadReplyCreated, { status: 201 })));

    await waitFor(() => expect(within(card).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument());
    expect([...card.querySelectorAll("[data-message-id]")].map((el) => el.getAttribute("data-message-id"))).toEqual([
      "r3",
      "r-first",
      "r-second",
      "r-third",
    ]);
  });

  it("keeps a card with queued or failed outbox replies mounted during a background refresh even when its composer is closed", async () => {
    const outboxKey = threadOutboxKey("ada", "design", "m2");
    localStorage.setItem(
      outboxKey,
      JSON.stringify([
        {
          clientMessageId: "c-failed-closed",
          roomId: "design",
          parentId: "m2",
          body: "<p>Unsent after reload</p>",
          alsoSend: false,
          createdAt: "2026-11-17T10:10:00.000Z",
          error: "Server busy",
          retryable: true,
        },
      ]),
    );
    let page: FollowedThreads = { threads: [readThread], next: null };
    serve({
      "GET /api/threads": () => Response.json(page),
    });

    const { user, show } = showPage();
    const card = await screen.findByRole("listitem");
    expect(within(card).queryByRole("textbox", { name: "Write a reply" })).not.toBeInTheDocument();
    expect(within(card).getByText("Unsent after reload")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Retry" })).toBeInTheDocument();

    // Background refresh omits m2 (e.g. thread deleted/emptied/shifted): card must stay mounted while outbox entry exists.
    page = { threads: [], next: null };
    show({ changes: 1 });
    await act(async () => {});
    expect(screen.getByRole("listitem")).toHaveAttribute("data-thread-card", "m2");
    expect(screen.getByText("Unsent after reload")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Discard" })).toBeInTheDocument();

    // Once discarded, the next background refresh drops the vanished card cleanly.
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(localStorage.getItem(outboxKey)).toBeNull();
    show({ changes: 2 });
    expect(await screen.findByText("No threads yet. Threads you start, reply to, or follow show up here.")).toBeInTheDocument();
  });

  it("keeps a newer reply unread when a refresh brings it before the card's own reply is answered", async () => {
    const newer = msg("r-newer", "Newer from Grace", { creator: grace, parentId: "m1", alsoSent: false, createdAt: "2026-11-17T10:12:00.000Z" });
    let page: FollowedThreads = { threads: [{ ...unreadThread, unread: 0, unreadAt: null, unreadMessageId: null }], next: null };
    let postedClientId!: string;
    let answer!: (response: Response) => void;
    serve({
      "GET /api/threads": () => Response.json(page),
      "POST /api/rooms/general/threads/m1/replies": (_path, init) => {
        postedClientId = (JSON.parse(String(init?.body)) as ThreadReplyBody).clientMessageId;
        return new Promise<Response>((resolve) => (answer = resolve));
      },
    });

    const { user, show } = showPage();
    const card = await screen.findByRole("listitem");
    await user.click(within(card).getByRole("button", { name: /Reply…/ }));
    const box = await within(card).findByRole("textbox", { name: "Write a reply" });
    await user.type(box, "Mine{Enter}");

    // While it goes, a refresh brings it (matching clientMessageId) with Grace's newer reply, unread.
    const mine = msg("r-mine", "Mine", {
      clientMessageId: postedClientId,
      creator: ada,
      parentId: "m1",
      alsoSent: false,
      createdAt: "2026-11-17T10:10:00.000Z",
    });
    page = {
      threads: [
        {
          ...unreadThread,
          parent: { ...unreadThread.parent, thread: { count: 4, latestAt: newer.createdAt, people: [grace, ada] } },
          replies: [...unreadThread.replies, mine, newer],
          unreadAt: newer.createdAt,
          unreadMessageId: newer.id,
          repliedAt: newer.createdAt,
        },
      ],
      next: null,
    };
    show({ changes: 1 });
    await within(card).findByText("Newer from Grace");
    expect(screen.getByRole("button", { name: "Mark all read" })).toBeInTheDocument();
    // Auto-reconciled immediately with no duplicate optimistic bubble.
    expect([...card.querySelectorAll("[data-message-id]")].map((reply) => reply.getAttribute("data-message-id"))).toEqual(["r1", "r2", "r-mine", "r-newer"]);

    const parent = { ...unreadThread.parent, thread: { count: 3, latestAt: mine.createdAt, people: [grace, ada] } };
    act(() => answer(Response.json({ message: mine, parent } satisfies ThreadReplyCreated, { status: 201 })));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Mark all read" })).toBeInTheDocument();
    expect([...card.querySelectorAll("[data-message-id]")].map((reply) => reply.getAttribute("data-message-id"))).toEqual(["r1", "r2", "r-mine", "r-newer"]);
  });

  it("refreshes the full paginated range and cursor after Load more, leaving no gaps and dropping deleted cards", async () => {
    const makeRead = (id: string, title: string, at: string): FollowedThread => ({
      roomId: "design",
      parent: msg(id, title, { roomId: "design", creator: linus }),
      replies: [msg(`r-${id}`, `Reply ${id}`, { roomId: "design", creator: grace, parentId: id, alsoSent: false, createdAt: at })],
      hasMore: false,
      unread: 0,
      mentions: 0,
      unreadAt: null,
      unreadMessageId: null,
      repliedAt: at,
    });
    const makeUnread = (id: string, title: string, at: string): FollowedThread => ({
      ...makeRead(id, title, at),
      roomId: "general",
      parent: msg(id, title, { roomId: "general", creator: grace }),
      unread: 1,
      unreadAt: at,
      unreadMessageId: `r-${id}`,
    });

    const r1 = makeRead("r1", "Read 1", "2026-11-17T10:00:00.000Z");
    const r2 = makeRead("r2", "Read 2", "2026-11-17T09:00:00.000Z");
    const r3 = makeRead("r3", "Read 3", "2026-11-17T08:00:00.000Z");
    const r4 = makeRead("r4", "Read 4", "2026-11-17T07:00:00.000Z");
    const r5 = makeRead("r5", "Read 5", "2026-11-17T06:00:00.000Z");
    const u1 = makeUnread("u1", "Unread 1", "2026-11-17T13:00:00.000Z");
    const u2 = makeUnread("u2", "Unread 2", "2026-11-17T12:00:00.000Z");
    const u3 = makeUnread("u3", "Unread 3", "2026-11-17T11:00:00.000Z");

    let pages: Record<string, FollowedThreads> = {
      "": { threads: [r1, r2], next: "p2" },
      p2: { threads: [r3, r4], next: "p3" },
      p3: { threads: [r5], next: null },
    };

    serve({
      "GET /api/threads": () => Response.json(pages[""]!),
      "GET /api/threads?cursor=p2": () => Response.json(pages.p2!),
      "GET /api/threads?cursor=p3": () => Response.json(pages.p3!),
      "GET /api/threads?cursor=c2": () => Response.json(pages.c2!),
      "GET /api/threads?cursor=c3": () => Response.json(pages.c3!),
      "GET /api/threads?cursor=c4": () => Response.json(pages.c4!),
    });

    const { user, show } = showPage();
    await screen.findByText("Read 1");

    // Load page 2 so 4 read threads are loaded (2 pages).
    await user.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("Read 4");
    expect(screen.getAllByRole("listitem").map((c) => c.getAttribute("data-thread-card"))).toEqual(["r1", "r2", "r3", "r4"]);

    // 3 unlisted threads become unread (spanning >1 page), and r1 is deleted!
    pages = {
      "": { threads: [u1, u2], next: "c2" },
      c2: { threads: [u3, r2], next: "c3" },
      c3: { threads: [r3, r4], next: "c4" },
      c4: { threads: [r5], next: null },
    };
    show({ unreadThreads: 3, changes: 1 });

    // Refresh walks both loaded pages, prepending ALL 3 unread threads (no gap!) and dropping deleted r1 (whose repliedAt > r2's tail)!
    await screen.findByText("Unread 3");
    expect(screen.getAllByRole("listitem").map((c) => c.getAttribute("data-thread-card"))).toEqual(["u1", "u2", "u3", "r2", "r3", "r4"]);

    // Clicking Load more now advances seamlessly past already-shown r3/r4 to load r5 in one click!
    await user.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("Read 5");
    expect(screen.getAllByRole("listitem").map((c) => c.getAttribute("data-thread-card"))).toEqual(["u1", "u2", "u3", "r2", "r3", "r4", "r5"]);
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();

    // If all threads are later deleted/emptied (empty complete list), every card disappears instead of lingering forever!
    pages = { "": { threads: [], next: null } };
    show({ unreadThreads: 0, changes: 2 });
    expect(await screen.findByText("No threads yet. Threads you start, reply to, or follow show up here.")).toBeInTheDocument();
  });

  it("removes deleted replies on complete thread refreshes and refreshes expanded earlier replies when partial", async () => {
    let completeThread: FollowedThread = {
      ...readThread,
      roomId: "general",
      parent: msg("m-complete", "Complete thread", { thread: { count: 3, latestAt: "2026-11-17T10:05:00.000Z", people: [grace] } }),
      replies: [
        msg("r1", "Deleted first reply", { creator: grace, parentId: "m-complete", alsoSent: false }),
        msg("r2", "Second reply", { creator: grace, parentId: "m-complete", alsoSent: false }),
        msg("r3", "Third reply", { creator: grace, parentId: "m-complete", alsoSent: false }),
      ],
      hasMore: false,
    };
    let partialThread: FollowedThread = {
      ...readThread,
      roomId: "design",
      parent: msg("m-partial", "Partial thread", { roomId: "design", thread: { count: 4, latestAt: "2026-11-17T10:05:00.000Z", people: [grace] } }),
      replies: [
        msg("p3", "Partial third", { roomId: "design", creator: grace, parentId: "m-partial", alsoSent: false }),
        msg("p4", "Partial fourth", { roomId: "design", creator: grace, parentId: "m-partial", alsoSent: false }),
      ],
      hasMore: true,
    };
    let earlierPage: ThreadRepliesPage = {
      messages: [
        msg("p1", "Partial first", { roomId: "design", creator: grace, parentId: "m-partial", alsoSent: false }),
        msg("p2", "Partial second", { roomId: "design", creator: grace, parentId: "m-partial", alsoSent: false }),
      ],
      hasMore: false,
    };

    serve({
      "GET /api/threads": () => Response.json({ threads: [completeThread, partialThread], next: null } satisfies FollowedThreads),
      "GET /api/rooms/design/threads/m-partial/replies?before=p3": () => Response.json(earlierPage),
    });

    const { user, show } = showPage();
    await screen.findByText("Deleted first reply");
    await user.click(screen.getByRole("button", { name: "Show earlier replies" }));
    await screen.findByText("Partial first");

    // First reply is deleted in complete thread (!hasMore), and p1 is deleted + p2 edited in expanded partial thread (hasMore: true).
    completeThread = {
      ...completeThread,
      parent: { ...completeThread.parent, thread: { count: 2, latestAt: "2026-11-17T10:05:00.000Z", people: [grace] } },
      replies: completeThread.replies.slice(1),
    };
    partialThread = {
      ...partialThread,
      parent: { ...partialThread.parent, thread: { count: 3, latestAt: "2026-11-17T10:05:00.000Z", people: [grace] } },
    };
    earlierPage = {
      messages: [msg("p2", "Partial second (edited)", { roomId: "design", creator: grace, parentId: "m-partial", alsoSent: false })],
      hasMore: false,
    };

    show({ changes: 1 });
    await waitFor(() => expect(screen.queryByText("Deleted first reply")).not.toBeInTheDocument());
    expect(screen.getByText("Second reply")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Partial second (edited)")).toBeInTheDocument());
    expect(screen.queryByText("Partial first")).not.toBeInTheDocument();
  });

  it("keeps already-shown replies when an unread card shrinks to 3 preview replies after being marked read, while still dropping deleted older replies", async () => {
    const replies = [1, 2, 3, 4, 5].map((n) =>
      msg(`r${n}`, `Reply ${n}`, { creator: grace, parentId: "m-long", alsoSent: false, createdAt: `2026-11-17T10:0${n}:00.000Z` }),
    );
    let current: FollowedThread = {
      roomId: "general",
      parent: msg("m-long", "Long unread thread", { thread: { count: 5, latestAt: "2026-11-17T10:05:00.000Z", people: [grace] } }),
      replies,
      hasMore: false,
      unread: 5,
      mentions: 0,
      unreadAt: "2026-11-17T10:01:00.000Z",
      unreadMessageId: "r1",
      repliedAt: "2026-11-17T10:05:00.000Z",
    };

    serve({
      "GET /api/threads": () => Response.json({ threads: [current], next: null } satisfies FollowedThreads),
    });

    const { show } = showPage({ unreadThreads: 1 });
    await screen.findByText("Reply 1");
    expect(screen.getByText("Reply 5")).toBeInTheDocument();

    // Card is marked read so server now sends only the 3 newest preview replies with hasMore: true (total count still 5).
    current = {
      ...current,
      replies: replies.slice(2),
      hasMore: true,
      unread: 0,
      unreadAt: null,
      unreadMessageId: null,
    };
    show({ unreadThreads: 0, changes: 1 });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument());
    expect(screen.getByText("Reply 1")).toBeInTheDocument();
    expect(screen.getByText("Reply 2")).toBeInTheDocument();
    expect(screen.getByText("Reply 5")).toBeInTheDocument();

    // If Reply 1 is subsequently deleted (total count drops to 4), stale older replies are dropped instead of lingering.
    current = {
      ...current,
      parent: { ...current.parent, thread: { count: 4, latestAt: "2026-11-17T10:05:00.000Z", people: [grace] } },
    };
    show({ changes: 2 });
    await waitFor(() => expect(screen.queryByText("Reply 1")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Show earlier replies" })).toBeInTheDocument();
  });

  it("refreshes retained older replies on background refresh after an unread card shrinks from >3 to 3 replies on mark-read", async () => {
    const replies = [1, 2, 3, 4, 5].map((n) =>
      msg(`r${n}`, `Reply ${n}`, { creator: grace, parentId: "m-long", alsoSent: false, createdAt: `2026-11-17T10:0${n}:00.000Z` }),
    );
    let current: FollowedThread = {
      roomId: "general",
      parent: msg("m-long", "Long unread thread", { thread: { count: 5, latestAt: "2026-11-17T10:05:00.000Z", people: [grace] } }),
      replies,
      hasMore: false,
      unread: 5,
      mentions: 0,
      unreadAt: "2026-11-17T10:01:00.000Z",
      unreadMessageId: "r1",
      repliedAt: "2026-11-17T10:05:00.000Z",
    };
    let olderPage: ThreadRepliesPage = {
      messages: [replies[0]!, msg("r2", "Reply 2 (edited)", { creator: grace, parentId: "m-long", alsoSent: false, editedAt: "2026-11-17T10:06:00.000Z" })],
      hasMore: false,
    };

    serve({
      "GET /api/threads": () => Response.json({ threads: [current], next: null } satisfies FollowedThreads),
      "GET /api/rooms/general/threads/m-long/replies?before=r3&limit=2": () => Response.json(olderPage),
    });

    const { show } = showPage({ unreadThreads: 1 });
    await screen.findByText("Reply 1");
    expect(screen.getByText("Reply 2")).toBeInTheDocument();

    // Card is marked read and Reply 2 was edited in the retained older range (total count stays 5).
    current = {
      ...current,
      replies: replies.slice(2),
      hasMore: true,
      unread: 0,
      unreadAt: null,
      unreadMessageId: null,
    };
    show({ unreadThreads: 0, changes: 1 });
    await screen.findByText("Reply 2 (edited)");
    expect(screen.getByText("Reply 1")).toBeInTheDocument();
    expect(screen.getByText("Reply 5")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show earlier replies" })).not.toBeInTheDocument();

    // If Reply 1 is then deleted, the next background refresh drops Reply 1 while keeping the edited Reply 2 in place.
    olderPage = { messages: [olderPage.messages[1]!], hasMore: false };
    current = {
      ...current,
      parent: { ...current.parent, thread: { count: 4, latestAt: "2026-11-17T10:05:00.000Z", people: [grace] } },
    };
    show({ changes: 2 });
    await waitFor(() => expect(screen.queryByText("Reply 1")).not.toBeInTheDocument());
    expect(await screen.findByText("Reply 2 (edited)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show earlier replies" })).not.toBeInTheDocument();
  });

  it("does not let an in-flight background earlier-replies refresh discard a newer Show earlier replies page", async () => {
    const partialThread: FollowedThread = {
      ...readThread,
      roomId: "general",
      parent: msg("m-deep", "Deep thread", { thread: { count: 6, latestAt: "2026-11-17T10:06:00.000Z", people: [grace] } }),
      replies: [
        msg("r5", "Reply 5", { creator: grace, parentId: "m-deep", alsoSent: false }),
        msg("r6", "Reply 6", { creator: grace, parentId: "m-deep", alsoSent: false }),
      ],
      hasMore: true,
    };
    let resolveBgRefresh!: (response: Response) => void;
    let beforeR5Calls = 0;

    serve({
      "GET /api/threads": () => Response.json({ threads: [partialThread], next: null } satisfies FollowedThreads),
      "GET /api/rooms/general/threads/m-deep/replies?before=r5": () => {
        beforeR5Calls++;
        const page: ThreadRepliesPage = {
          messages: [
            msg("r3", "Reply 3", { creator: grace, parentId: "m-deep", alsoSent: false }),
            msg("r4", "Reply 4", { creator: grace, parentId: "m-deep", alsoSent: false }),
          ],
          hasMore: true,
        };
        if (beforeR5Calls === 1) return Response.json(page);
        return new Promise<Response>((resolve) => (resolveBgRefresh = resolve));
      },
      "GET /api/rooms/general/threads/m-deep/replies?before=r3": () =>
        Response.json({
          messages: [
            msg("r1", "Reply 1", { creator: grace, parentId: "m-deep", alsoSent: false }),
            msg("r2", "Reply 2", { creator: grace, parentId: "m-deep", alsoSent: false }),
          ],
          hasMore: false,
        } satisfies ThreadRepliesPage),
    });

    const { user, show } = showPage();
    await user.click(await screen.findByRole("button", { name: "Show earlier replies" }));
    await screen.findByText("Reply 3");

    // Refresh starts a 1-page background refresh for before=r5; before it resolves, the user clicks Show earlier replies again.
    show({ changes: 1 });
    await waitFor(() => expect(beforeR5Calls).toBe(2));
    await user.click(screen.getByRole("button", { name: "Show earlier replies" }));
    await screen.findByText("Reply 1");
    expect(screen.queryByRole("button", { name: "Show earlier replies" })).not.toBeInTheDocument();

    // Resolving the stale 1-page background refresh must NOT wipe Reply 1 / Reply 2 or restore hasMore.
    act(() =>
      resolveBgRefresh(
        Response.json({
          messages: [
            msg("r3", "Reply 3", { creator: grace, parentId: "m-deep", alsoSent: false }),
            msg("r4", "Reply 4", { creator: grace, parentId: "m-deep", alsoSent: false }),
          ],
          hasMore: true,
        } satisfies ThreadRepliesPage),
      ),
    );
    await act(async () => {});
    expect(screen.getByText("Reply 1")).toBeInTheDocument();
    expect(screen.getByText("Reply 2")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show earlier replies" })).not.toBeInTheDocument();
  });

  it("does not clear newer unread replies that arrived while Mark all read was in flight", async () => {
    let resolveMarkAll!: (response: Response) => void;
    let currentThread: FollowedThread = unreadThread;

    serve({
      "GET /api/threads": () => Response.json({ threads: [currentThread], next: null } satisfies FollowedThreads),
      "POST /api/threads/read": () => new Promise<Response>((resolve) => (resolveMarkAll = resolve)),
    });

    const { user, show } = showPage({ unreadThreads: 1 });
    await screen.findByText("Deploy checklist?");

    await user.click(screen.getByRole("button", { name: "Mark all read" }));

    // While POST /api/threads/read is pending, a brand new reply arrives on m1 and refreshes the page.
    const newerReply = msg("r-newer", "Wait hold deploy!", {
      creator: grace,
      parentId: "m1",
      alsoSent: false,
      createdAt: "2026-11-17T10:15:00.000Z",
    });
    currentThread = {
      ...unreadThread,
      replies: [...unreadThread.replies, newerReply],
      unread: 1,
      unreadAt: newerReply.createdAt,
      unreadMessageId: newerReply.id,
      repliedAt: newerReply.createdAt,
    };
    show({ unreadThreads: 1, changes: 1 });
    await screen.findByText("Wait hold deploy!");

    // Now the older Mark all read resolves: m1's newer unread reply must stay unread and Mark all read stays visible.
    act(() => resolveMarkAll(new Response(null, { status: 204 })));
    await waitFor(() => expect(screen.getByRole("button", { name: "Mark all read" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Mark all read" })).toBeInTheDocument();
  });
});
