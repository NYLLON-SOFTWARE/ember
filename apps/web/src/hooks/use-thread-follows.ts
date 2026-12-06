import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from "react";
import type { Message, Room, RoomId, RoomThreadFollows, UserId } from "@ember/protocol";
import { fetchRoomThreadFollows, fetchThreadFollow, isSignedOut, setThreadFollow } from "@/lib/api";

/** What the follow action says when you aren't following a thread, matching Slack. */
export const FOLLOW_THREAD_LABEL = "Get notified about new replies";

/** What the follow action says when you are following a thread, matching Slack. */
export const UNFOLLOW_THREAD_LABEL = "Turn off notifications for replies";

/** The follow toggle label for a thread whose state is `following`. */
export const threadFollowLabel = (following: boolean) => (following ? UNFOLLOW_THREAD_LABEL : FOLLOW_THREAD_LABEL);

/** A change to whether this person follows a thread, from the workspace socket or a toggle in this tab. */
export interface ThreadFollowChange {
  roomId: RoomId;
  threadId: string;
  following: boolean;
}

/**
 * Broadcasts thread follow changes across the workspace so open rooms, thread panels, and the Threads
 * page stay in step with `thread.follow` frames and toggles made anywhere in this tab.
 */
export interface ThreadFollowBus {
  listen(listener: (change: ThreadFollowChange) => void): () => void;
  hear(change: ThreadFollowChange): void;
  /** How many changes to thread `threadId` of room `roomId` it has heard, for an answer to know it's been outdated. */
  heardOf(roomId: RoomId, threadId: string): number;
}

export function threadFollowBus(): ThreadFollowBus {
  const listeners = new Set<(change: ThreadFollowChange) => void>();
  const heard = new Map<string, number>();
  const keyOf = (roomId: RoomId, threadId: string) => `${roomId}:${threadId}`;
  return {
    listen(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    hear(change) {
      const key = keyOf(change.roomId, change.threadId);
      heard.set(key, (heard.get(key) ?? 0) + 1);
      for (const listener of listeners) listener(change);
    },
    heardOf: (roomId, threadId) => heard.get(keyOf(roomId, threadId)) ?? 0,
  };
}

const NO_THREAD_FOLLOW_BUS: ThreadFollowBus = { listen: () => () => {}, hear() {}, heardOf: () => 0 };

export const ThreadFollowBusContext = createContext<ThreadFollowBus>(NO_THREAD_FOLLOW_BUS);

/**
 * Saves whether you follow thread `threadId` of room `roomId`, answering what was saved, or null when
 * `bus` heard of a change to the thread before the answer came, which is newer: the workspace's socket
 * tells every tab of each change Ember saves, this one's too, and another tab's can follow it.
 */
export async function saveThreadFollow(bus: ThreadFollowBus, roomId: RoomId, threadId: string, following: boolean): Promise<boolean | null> {
  const heard = bus.heardOf(roomId, threadId);
  const saved = await setThreadFollow(roomId, threadId, following);
  return bus.heardOf(roomId, threadId) === heard ? saved : null;
}

/** The threads in one room with an explicit follow or unfollow row for this person. */
export interface RoomThreadFollowState {
  following: ReadonlySet<string>;
  unfollowed: ReadonlySet<string>;
}

export const NO_THREAD_FOLLOWS: RoomThreadFollowState = { following: new Set(), unfollowed: new Set() };

/** `state` updated with `threadId` set to `following`. */
export function withThreadFollow(state: RoomThreadFollowState, threadId: string, following: boolean): RoomThreadFollowState {
  const nextFollowing = new Set(state.following);
  const nextUnfollowed = new Set(state.unfollowed);
  if (following) {
    nextFollowing.add(threadId);
    nextUnfollowed.delete(threadId);
  } else {
    nextFollowing.delete(threadId);
    nextUnfollowed.add(threadId);
  }
  return { following: nextFollowing, unfollowed: nextUnfollowed };
}

/**
 * Whether `meId` is effectively following `message`'s thread in `room`: an explicit row in `state` wins,
 * otherwise Slack's defaults apply (every thread in a 1:1 DM, threads you started, threads that directly
 * `@mention` you, or threads you've replied to, as far as the newest repliers its message shows tell).
 */
export function isFollowingThread(
  message: Message,
  meId: UserId,
  room: Pick<Room, "kind"> & { members?: { id: UserId }[] },
  state: RoomThreadFollowState,
): boolean {
  if (state.following.has(message.id)) return true;
  if (state.unfollowed.has(message.id)) return false;
  if (room.kind === "direct" && (room.members?.length ?? 0) <= 2) return true;
  if (message.creator.id === meId) return true;
  if (message.mentions.some((person) => person.id === meId)) return true;
  if (message.thread?.people.some((person) => person.id === meId)) return true;
  return false;
}

/** Follow state and toggle for top-level messages inside a room or thread panel. */
export interface ThreadFollowActions {
  isFollowing: (message: Message) => boolean;
  /** Whether `isFollowing` can say of `message`'s thread, once `ensureLoaded` has loaded what settles it, or guesses as that didn't come. Always, if left out. */
  isKnown?: (message: Message) => boolean;
  setFollowing: (threadId: string, following: boolean) => Promise<void>;
  /** Loads explicit follow overrides for the room on demand, and `message`'s thread's state if they can't settle it, so initial room paint does no extra request. */
  ensureLoaded?: (message: Message) => void;
  /** Watches follow-state updates without re-rendering every message in the timeline. */
  subscribe?: (listener: () => void) => () => void;
}

/** Outside a room or thread panel, messages don't offer a follow toggle. */
export const ThreadFollowContext = createContext<ThreadFollowActions | null>(null);

function stateOf(data: RoomThreadFollows | null | undefined): RoomThreadFollowState {
  return {
    following: new Set(Array.isArray(data?.following) ? data.following : []),
    unfollowed: new Set(Array.isArray(data?.unfollowed) ? data.unfollowed : []),
  };
}

/**
 * Keeps this person's explicit thread follows for `room` in a ref-backed store so loading or toggling a
 * thread's follow state never re-renders the whole message timeline, and fetches lazily on first message
 * menu interaction (`ensureLoaded`) rather than competing with initial room LCP. Once loaded, reconnects
 * (`connections` advancing) refresh it automatically, and `thread.follow` frames keep it live. A thread
 * with replies that no follow names, and whose message doesn't show you among them, it asks Ember about,
 * as Ember follows it for you if you wrote a reply its message's faces leave out, or one mentions you,
 * each time `ensureLoaded` is called for it, as an edit that mentions you in a reply, or no longer does,
 * changes that with no follow saying so. Should the room's follows, or Ember's answer, not come, a thread
 * goes by what its message shows until `ensureLoaded` asks again.
 */
export function useRoomThreadFollows(room: Room, meId: UserId, connections: number, onFailed: (error: unknown) => void): ThreadFollowActions {
  const bus = useContext(ThreadFollowBusContext);
  const stateRef = useRef<RoomThreadFollowState>(NO_THREAD_FOLLOWS);
  const listenersRef = useRef(new Set<() => void>());
  const requestedRef = useRef(false);
  const fetchIdRef = useRef(0);
  const roomRef = useRef(room);
  roomRef.current = room;
  const onFailedRef = useRef(onFailed);
  onFailedRef.current = onFailed;
  // Changes heard while a fetch is in flight are replayed on top of its answer so newer toggles aren't undone.
  const pendingRef = useRef<ThreadFollowChange[] | null>(null);
  const loadedRef = useRef(false);
  // What Ember last answered of threads no follow names, by their message's id, or "failed" when no answer
  // came, which leaves the thread to the guess until it's asked again; and which it's being asked about now.
  const answersRef = useRef(new Map<string, boolean | "failed">());
  const askingRef = useRef(new Set<string>());
  // Whether the room's follows didn't come, which leaves its threads to the guess until they're asked again.
  const loadFailedRef = useRef(false);

  const notify = useCallback(() => {
    for (const listener of listenersRef.current) listener();
  }, []);

  const load = useCallback(() => {
    const id = ++fetchIdRef.current;
    const queued: ThreadFollowChange[] = [];
    pendingRef.current = queued;
    if (loadFailedRef.current) {
      loadFailedRef.current = false;
      notify();
    }
    fetchRoomThreadFollows(room.id).then(
      (data) => {
        if (fetchIdRef.current !== id) return;
        pendingRef.current = null;
        loadedRef.current = true;
        stateRef.current = queued.reduce((acc, change) => withThreadFollow(acc, change.threadId, change.following), stateOf(data));
        notify();
      },
      (error: unknown) => {
        if (fetchIdRef.current !== id) return;
        pendingRef.current = null;
        requestedRef.current = false;
        loadFailedRef.current = true;
        notify();
        if (isSignedOut(error)) onFailedRef.current(error);
      },
    );
  }, [room.id, notify]);

  // Reset store cleanly if the room changes.
  useEffect(() => {
    stateRef.current = NO_THREAD_FOLLOWS;
    requestedRef.current = false;
    loadedRef.current = false;
    loadFailedRef.current = false;
    answersRef.current = new Map();
    askingRef.current = new Set();
    pendingRef.current = null;
    fetchIdRef.current++;
    notify();
    return () => {
      fetchIdRef.current++;
      pendingRef.current = null;
    };
  }, [room.id, notify]);

  // Refresh on reconnect only if this room's follows have already been requested.
  useEffect(() => {
    if (connections > 1 && requestedRef.current) load();
  }, [connections, load]);

  useEffect(() => {
    return bus.listen((change) => {
      if (change.roomId !== room.id) return;
      pendingRef.current?.push(change);
      stateRef.current = withThreadFollow(stateRef.current, change.threadId, change.following);
      notify();
    });
  }, [bus, room.id, notify]);

  /** Whether no follow names `message`'s thread, which has replies, and its message doesn't show you following it. */
  const unsettled = useCallback(
    (message: Message) => {
      const { following, unfollowed } = stateRef.current;
      if (following.has(message.id) || unfollowed.has(message.id) || (message.thread?.count ?? 0) === 0) return false;
      return !isFollowingThread(message, meId, roomRef.current, stateRef.current);
    },
    [meId],
  );

  const ask = useCallback(
    (threadId: string) => {
      const answers = answersRef.current;
      const asking = askingRef.current;
      asking.add(threadId);
      notify();
      fetchThreadFollow(room.id, threadId).then(
        (following) => {
          asking.delete(threadId);
          answers.set(threadId, following);
          notify();
        },
        (error: unknown) => {
          asking.delete(threadId);
          if (typeof answers.get(threadId) !== "boolean") answers.set(threadId, "failed");
          notify();
          if (isSignedOut(error)) onFailedRef.current(error);
        },
      );
    },
    [room.id, notify],
  );

  const ensureLoaded = useCallback(
    (message: Message) => {
      if (!requestedRef.current) {
        requestedRef.current = true;
        load();
      }
      if (!askingRef.current.has(message.id) && unsettled(message)) ask(message.id);
    },
    [load, unsettled, ask],
  );

  const subscribe = useCallback((listener: () => void) => {
    listenersRef.current.add(listener);
    return () => void listenersRef.current.delete(listener);
  }, []);

  const isFollowing = useCallback(
    (message: Message) => (unsettled(message) ? answersRef.current.get(message.id) === true : isFollowingThread(message, meId, roomRef.current, stateRef.current)),
    [meId, unsettled],
  );

  const isKnown = useCallback(
    (message: Message) => {
      const { following, unfollowed } = stateRef.current;
      if (following.has(message.id) || unfollowed.has(message.id)) return true;
      // An answer stands while it's asked again, but the guess a failure left only until then.
      const answer = answersRef.current.get(message.id);
      const answered = typeof answer === "boolean" || (answer === "failed" && !askingRef.current.has(message.id));
      return (loadedRef.current || loadFailedRef.current) && (!unsettled(message) || answered);
    },
    [unsettled],
  );

  const setFollowing = useCallback(
    async (threadId: string, following: boolean) => {
      try {
        const saved = await saveThreadFollow(bus, room.id, threadId, following);
        if (saved === null) return;
        pendingRef.current?.push({ roomId: room.id, threadId, following: saved });
        stateRef.current = withThreadFollow(stateRef.current, threadId, saved);
        notify();
        bus.hear({ roomId: room.id, threadId, following: saved });
      } catch (error) {
        onFailedRef.current(error);
      }
    },
    [room.id, bus, notify],
  );

  return useMemo(() => ({ isFollowing, isKnown, setFollowing, ensureLoaded, subscribe }), [isFollowing, isKnown, setFollowing, ensureLoaded, subscribe]);
}
