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
    act(() => result.current.ensureLoaded!());
    act(() => result.current.ensureLoaded!());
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
});
