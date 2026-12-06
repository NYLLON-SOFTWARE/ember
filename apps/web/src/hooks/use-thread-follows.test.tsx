import type { DirectRoom, Message, RoomThreadFollows, SharedRoom, User } from "@ember/protocol";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isFollowingThread,
  NO_THREAD_FOLLOWS,
  ThreadFollowBusContext,
  threadFollowBus,
  useRoomThreadFollows,
  withThreadFollow,
} from "./use-thread-follows";

const ada: User = { id: "u1", name: "Ada" };
const grace: User = { id: "u2", name: "Grace" };
const linus: User = { id: "u3", name: "Linus" };

const general: SharedRoom = { id: "general", kind: "open", name: "general", icon: null };
const dmOneToOne: DirectRoom = { id: "dm1", kind: "direct", members: [ada, grace], activeAt: "2026-11-17T10:00:00.000Z" };
const dmGroup: DirectRoom = { id: "dm2", kind: "direct", members: [ada, grace, linus], activeAt: "2026-11-17T10:00:00.000Z" };

const message = (overrides: Partial<Message> = {}): Message => ({
  id: "m1",
  clientMessageId: "c1",
  roomId: "general",
  creator: grace,
  body: "<p>hi</p>",
  plainText: "hi",
  mentions: [],
  createdAt: "2026-11-17T10:00:00.000Z",
  updatedAt: "2026-11-17T10:00:00.000Z",
  editedAt: null,
  boosts: [],
  ...overrides,
});

afterEach(() => vi.restoreAllMocks());

describe("isFollowingThread", () => {
  it("applies Slack's defaults when no explicit follow row exists", () => {
    // Another person's message in a channel: not followed by default.
    expect(isFollowingThread(message(), ada.id, general, NO_THREAD_FOLLOWS)).toBe(false);
    // Parent author: followed by default.
    expect(isFollowingThread(message({ creator: ada }), ada.id, general, NO_THREAD_FOLLOWS)).toBe(true);
    // Directly @mentioned in parent: followed by default.
    expect(isFollowingThread(message({ mentions: [ada] }), ada.id, general, NO_THREAD_FOLLOWS)).toBe(true);
    // Replied to the thread: followed by default.
    expect(isFollowingThread(message({ thread: { count: 1, latestAt: "2026-11-17T10:05:00.000Z", people: [ada] } }), ada.id, general, NO_THREAD_FOLLOWS)).toBe(true);
    // 1:1 DM: every thread followed by default.
    expect(isFollowingThread(message({ roomId: dmOneToOne.id }), ada.id, dmOneToOne, NO_THREAD_FOLLOWS)).toBe(true);
    // Group DM (3+ members): not followed unless author/replier/mentioned/explicit.
    expect(isFollowingThread(message({ roomId: dmGroup.id }), ada.id, dmGroup, NO_THREAD_FOLLOWS)).toBe(false);
  });

  it("honors explicit follow and unfollow overrides over defaults", () => {
    const followed = withThreadFollow(NO_THREAD_FOLLOWS, "m1", true);
    expect(isFollowingThread(message(), ada.id, general, followed)).toBe(true);

    const unfollowed = withThreadFollow(followed, "m1", false);
    expect(isFollowingThread(message({ creator: ada }), ada.id, general, unfollowed)).toBe(false);
    expect(isFollowingThread(message({ roomId: dmOneToOne.id }), ada.id, dmOneToOne, unfollowed)).toBe(false);
  });
});

describe("useRoomThreadFollows", () => {
  it("defers fetch until ensureLoaded, keeps context identity stable (zero timeline re-renders), notifies subscribers, and refreshes on reconnect", async () => {
    const bus = threadFollowBus();
    const wrapper = ({ children }: { children: ReactNode }) => <ThreadFollowBusContext value={bus}>{children}</ThreadFollowBusContext>;
    let serverFollows: RoomThreadFollows = { following: ["m-pre"], unfollowed: ["m-muted"] };
    let gets = 0;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = `${init?.method ?? "GET"} ${String(input)}`;
      if (request === "GET /api/rooms/general/thread-follows") {
        gets++;
        return Response.json(serverFollows);
      }
      if (request === "PUT /api/rooms/general/threads/m-other/follow") {
        const { following } = JSON.parse(String(init?.body)) as { following: boolean };
        return Response.json({ following });
      }
      throw new Error(`Unexpected ${request}`);
    });

    const onFailed = vi.fn();
    const { result, rerender } = renderHook(
      ({ connections }) => useRoomThreadFollows(general, ada.id, connections, onFailed),
      { initialProps: { connections: 0 }, wrapper },
    );
    const initialActions = result.current;

    // Neither mount nor initial room welcome fires a request — zero LCP contention.
    rerender({ connections: 1 });
    expect(fetchMock).not.toHaveBeenCalled();

    const subscriber = vi.fn();
    const unsubscribe = result.current.subscribe!(subscriber);

    // First message-menu interaction triggers lazy fetch once.
    act(() => result.current.ensureLoaded!(message({ id: "m-pre" })));
    act(() => result.current.ensureLoaded!(message({ id: "m-pre" })));
    expect(gets).toBe(1);
    await waitFor(() => expect(result.current.isFollowing(message({ id: "m-pre" }))).toBe(true));
    expect(result.current.isFollowing(message({ id: "m-muted", creator: ada }))).toBe(false);
    expect(subscriber).toHaveBeenCalled();
    // Referentially stable context value: loading never forces MessageItem rows to re-render!
    expect(result.current).toBe(initialActions);

    // Live thread.follow frame from another tab updates immediately and notifies subscribers.
    subscriber.mockClear();
    act(() => bus.hear({ roomId: "general", threadId: "m-pre", following: false }));
    expect(result.current.isFollowing(message({ id: "m-pre" }))).toBe(false);
    expect(subscriber).toHaveBeenCalledTimes(1);
    expect(result.current).toBe(initialActions);

    // Toggling calls PUT, notifies subscribers, and broadcasts on the bus.
    const heard = vi.fn();
    bus.listen(heard);
    await act(() => result.current.setFollowing("m-other", true));
    expect(result.current.isFollowing(message({ id: "m-other" }))).toBe(true);
    expect(heard).toHaveBeenCalledWith({ roomId: "general", threadId: "m-other", following: true });
    expect(result.current).toBe(initialActions);

    // Reconnect refreshes once follows have been loaded.
    serverFollows = { following: ["m-reconnected"], unfollowed: [] };
    rerender({ connections: 2 });
    await waitFor(() => expect(result.current.isFollowing(message({ id: "m-reconnected" }))).toBe(true));
    expect(gets).toBe(2);

    unsubscribe();
    expect(onFailed).not.toHaveBeenCalled();
  });

  it("knows a thread's state once the room's follows have come, asking Ember of one with replies that none name", async () => {
    const bus = threadFollowBus();
    const wrapper = ({ children }: { children: ReactNode }) => <ThreadFollowBusContext value={bus}>{children}</ThreadFollowBusContext>;
    let answerFollows!: (follows: RoomThreadFollows) => void;
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = `${init?.method ?? "GET"} ${String(input)}`;
      if (request === "GET /api/rooms/general/thread-follows") return new Promise((resolve) => (answerFollows = (follows) => resolve(Response.json(follows))));
      if (request === "GET /api/rooms/general/threads/m-old/follow") {
        asked.push("m-old");
        return Response.json({ following: true });
      }
      throw new Error(`Unexpected ${request}`);
    });
    const { result } = renderHook(() => useRoomThreadFollows(general, ada.id, 1, vi.fn()), { wrapper });

    // Ada started this thread, but unfollowed it: until the room's follows come, its toggle can't know.
    const muted = message({ id: "m-muted", creator: ada });
    // Ada replied here, before the four newest repliers its message shows.
    const old = message({ id: "m-old", thread: { count: 6, latestAt: "2026-11-17T10:05:00.000Z", people: [grace, linus, { id: "u4", name: "Max" }, { id: "u5", name: "Sam" }] } });
    const quiet = message({ id: "m-quiet" });
    act(() => result.current.ensureLoaded!(muted));
    act(() => result.current.ensureLoaded!(old));
    act(() => result.current.ensureLoaded!(quiet));
    expect(result.current.isKnown!(muted)).toBe(false);
    await waitFor(() => expect(result.current.isFollowing(old)).toBe(true));
    expect(asked).toEqual(["m-old"]);

    act(() => answerFollows({ following: [], unfollowed: ["m-muted"] }));
    await waitFor(() => expect(result.current.isKnown!(muted)).toBe(true));
    expect(result.current.isFollowing(muted)).toBe(false);
    expect(result.current.isKnown!(old)).toBe(true);
    expect(result.current.isFollowing(old)).toBe(true);
    // No replies, no follow: nothing more to ask.
    expect(result.current.isKnown!(quiet)).toBe(true);
    expect(result.current.isFollowing(quiet)).toBe(false);
    act(() => result.current.ensureLoaded!(quiet));
    expect(asked).toEqual(["m-old"]);
  });

  it("asks Ember again each time, as an edit that mentions you in a reply changes its answer with no follow saying so", async () => {
    const bus = threadFollowBus();
    const wrapper = ({ children }: { children: ReactNode }) => <ThreadFollowBusContext value={bus}>{children}</ThreadFollowBusContext>;
    let mentioned = false;
    let asks = 0;
    let answer!: (response: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = `${init?.method ?? "GET"} ${String(input)}`;
      if (request === "GET /api/rooms/general/thread-follows") return Response.json({ following: [], unfollowed: [] } satisfies RoomThreadFollows);
      if (request === "GET /api/rooms/general/threads/m-busy/follow") {
        asks++;
        if (!mentioned) return Response.json({ following: false });
        return new Promise<Response>((resolve) => (answer = resolve));
      }
      throw new Error(`Unexpected ${request}`);
    });
    const { result } = renderHook(() => useRoomThreadFollows(general, ada.id, 1, vi.fn()), { wrapper });

    const busy = message({ id: "m-busy", thread: { count: 9, latestAt: "2026-11-17T10:05:00.000Z", people: [grace, linus, { id: "u4", name: "Max" }, { id: "u5", name: "Sam" }] } });
    act(() => result.current.ensureLoaded!(busy));
    await waitFor(() => expect(result.current.isKnown!(busy)).toBe(true));
    expect(result.current.isFollowing(busy)).toBe(false);

    // Grace edits her reply to mention Ada, which follows the thread for Ada with no follow of hers saying so.
    mentioned = true;
    act(() => result.current.ensureLoaded!(busy));
    // Asked again, once while it's asked, the menu goes by the last answer until the next comes.
    act(() => result.current.ensureLoaded!(busy));
    await waitFor(() => expect(asks).toBe(2));
    expect(result.current.isKnown!(busy)).toBe(true);
    expect(result.current.isFollowing(busy)).toBe(false);
    await act(async () => answer(Response.json({ following: true })));
    await waitFor(() => expect(result.current.isFollowing(busy)).toBe(true));
  });

  it("goes by what a message shows when the room's follows or Ember's answer don't come, until it's asked again", async () => {
    const bus = threadFollowBus();
    const wrapper = ({ children }: { children: ReactNode }) => <ThreadFollowBusContext value={bus}>{children}</ThreadFollowBusContext>;
    const requests: Array<{ path: string; answer: (response: Response) => void }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => new Promise<Response>((answer) => requests.push({ path: String(input), answer })));
    const busy = () => Response.json({ error: "Server busy" }, { status: 503 });
    const { result } = renderHook(() => useRoomThreadFollows(general, ada.id, 1, vi.fn()), { wrapper });
    const changed = vi.fn();
    result.current.subscribe!(changed);

    // Ada started this thread, but unfollowed it; and she replied in this one, before the faces its message shows.
    const muted = message({ id: "m-muted", creator: ada });
    const old = message({ id: "m-old", thread: { count: 6, latestAt: "2026-11-17T10:05:00.000Z", people: [grace, linus, { id: "u4", name: "Max" }, { id: "u5", name: "Sam" }] } });
    act(() => result.current.ensureLoaded!(muted));
    act(() => result.current.ensureLoaded!(old));
    expect(requests.map(({ path }) => path)).toEqual(["/api/rooms/general/thread-follows", "/api/rooms/general/threads/m-old/follow"]);
    await act(async () => requests.forEach(({ answer }) => answer(busy())));

    // Neither came, so each toggle goes by what its message shows rather than staying held.
    await waitFor(() => expect(result.current.isKnown!(muted) && result.current.isKnown!(old)).toBe(true));
    expect(changed).toHaveBeenCalled();
    expect(result.current.isFollowing(muted)).toBe(true);
    expect(result.current.isFollowing(old)).toBe(false);

    // Opened again, the menu asks again, and its toggle waits for the answers.
    changed.mockClear();
    act(() => result.current.ensureLoaded!(muted));
    act(() => result.current.ensureLoaded!(old));
    expect(requests).toHaveLength(4);
    expect(result.current.isKnown!(muted)).toBe(false);
    expect(result.current.isKnown!(old)).toBe(false);
    expect(changed).toHaveBeenCalled();
    await act(async () => {
      requests[2]!.answer(Response.json({ following: [], unfollowed: ["m-muted"] } satisfies RoomThreadFollows));
      requests[3]!.answer(Response.json({ following: true }));
    });
    await waitFor(() => expect(result.current.isFollowing(old)).toBe(true));
    expect(result.current.isKnown!(old)).toBe(true);
    expect(result.current.isKnown!(muted)).toBe(true);
    expect(result.current.isFollowing(muted)).toBe(false);
  });

  it("keeps a change heard while a toggle was saved, which is newer than the toggle's answer", async () => {
    const bus = threadFollowBus();
    const wrapper = ({ children }: { children: ReactNode }) => <ThreadFollowBusContext value={bus}>{children}</ThreadFollowBusContext>;
    let answer!: (response: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (`${init?.method} ${String(input)}` === "PUT /api/rooms/general/threads/m1/follow") return new Promise((resolve) => (answer = resolve));
      throw new Error(`Unexpected ${String(input)}`);
    });
    const { result } = renderHook(() => useRoomThreadFollows(general, ada.id, 1, vi.fn()), { wrapper });
    const heard = vi.fn();
    bus.listen(heard);

    let saving!: Promise<void>;
    act(() => void (saving = result.current.setFollowing("m1", false)));
    // Another tab follows it again, which the workspace's socket tells of before this answer comes.
    act(() => bus.hear({ roomId: "general", threadId: "m1", following: true }));
    await act(async () => {
      answer(Response.json({ following: false }));
      await saving;
    });
    expect(result.current.isFollowing(message())).toBe(true);
    expect(heard).toHaveBeenCalledExactlyOnceWith({ roomId: "general", threadId: "m1", following: true });
  });
});
