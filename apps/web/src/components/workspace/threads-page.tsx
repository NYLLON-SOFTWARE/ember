import { useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { HISTORY_PAGE_SIZE, MESSAGE_TOO_LONG, type FollowedThread, type Me, type Message, type RoomId, type SidebarRoom, type User } from "@ember/protocol";
import { writtenBody } from "@ember/richtext/dom";
import { BellOff, CheckCircle, MessageText, MoreHoriz, NavArrowRight } from "@/components/icons/iconoir";
import { MainContent } from "@/components/main-content";
import { PageLink } from "@/components/page-link";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useNameOf } from "@/hooks/use-directory";
import { isTooLong, pendingMessage } from "@/hooks/use-room";
import { roomPath, threadPath } from "@/hooks/use-route";
import { saveThreadFollow, ThreadFollowBusContext, UNFOLLOW_THREAD_LABEL } from "@/hooks/use-thread-follows";
import { useTitle } from "@/hooks/use-title";
import { ApiError, fetchThreadReplies, fetchThreads, isSignedOut, markAllThreadsRead, markThreadRead, postThreadReply } from "@/lib/api";
import { roomName } from "@/lib/directs";
import { isHidden } from "@/lib/involvement";
import { timeline } from "@/lib/messages";
import type { PendingMessage, Typist } from "@/lib/room-state";
import { UPLOAD_FAILED, UploadError, uploadFile } from "@/lib/uploads";
import { Composer, hasThreadDraft } from "./composer";
import { MessageItem, repliesLabel, type MessageEditors, type ThreadPlace } from "./message-item";
import { firstUnreadMessage, NewSeparator } from "./message-list";
import { PageHeader } from "./page-header";
import { RoomMark } from "./search-box";

/** How long an unread thread card's replies must stay visible in a shown tab before auto-marking read. */
export const READ_DWELL_MS = 1_500;

/** Cards on /threads don't open inline message editors. */
const NO_EDITORS: MessageEditors = { open() {}, close() {}, returnFocus() {}, attach() {}, reply() {} };
const NO_TYPISTS: Typist[] = [];

/** Stable key for a thread across rooms. */
const threadKey = (roomId: RoomId, threadId: string) => `${roomId}:${threadId}`;

/**
 * An inline reply sent without Ember answering, as a lost connection leaves one, which the room may have
 * posted. Sent again the same way, it's the same reply; sent to the room too, or no longer, it's another,
 * which the room posts as asked.
 */
interface UnconfirmedReply {
  body: string;
  alsoSend: boolean;
  clientMessageId: string;
}

/**
 * Where `userId`'s unanswered reply in thread `threadId` of room `roomId` is kept in this browser, beside
 * the draft its composer keeps, so sending the draft again after a reload goes as the same reply.
 */
const unconfirmedKey = (userId: string, roomId: RoomId, threadId: string) => `composer-unconfirmed-${userId}-${roomId}/threads/${threadId}`;

/**
 * Unanswered replies by their `unconfirmedKey` that this browser couldn't keep, as where storage is
 * unavailable or full, for as long as the page is open: newer than any it kept, until it keeps one again.
 */
const unconfirmedReplies = new Map<string, UnconfirmedReply>();

const isUnconfirmedReply = (value: unknown): value is UnconfirmedReply => {
  const reply = value as Partial<UnconfirmedReply> | null;
  return (
    typeof reply === "object" &&
    reply !== null &&
    typeof reply.body === "string" &&
    typeof reply.alsoSend === "boolean" &&
    typeof reply.clientMessageId === "string"
  );
};

/** `userId`'s unanswered reply in thread `threadId` of room `roomId`, as this page, or one before it here, sent it. */
function unconfirmedReply(userId: string, roomId: RoomId, threadId: string): UnconfirmedReply | undefined {
  const key = unconfirmedKey(userId, roomId, threadId);
  const unkept = unconfirmedReplies.get(key);
  if (unkept) return unkept;
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    return isUnconfirmedReply(kept) ? kept : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps `reply` as `userId`'s unanswered reply in thread `threadId` of room `roomId`, or none once it's null. */
function keepUnconfirmedReply(userId: string, roomId: RoomId, threadId: string, reply: UnconfirmedReply | null): void {
  const key = unconfirmedKey(userId, roomId, threadId);
  try {
    if (reply) localStorage.setItem(key, JSON.stringify(reply));
    else localStorage.removeItem(key);
    unconfirmedReplies.delete(key);
  } catch {
    // Storage can be unavailable, as in some private windows, which only means a reload forgets the reply.
    if (reply) unconfirmedReplies.set(key, reply);
    else unconfirmedReplies.delete(key);
  }
}

/**
 * The client id to send `body` with, as `userId`'s reply in thread `threadId` of room `roomId`: the one it
 * went with before, when the same reply went unanswered, for the room to find it rather than post it twice.
 */
function replyIdFor(userId: string, roomId: RoomId, threadId: string, body: string, alsoSend: boolean): string {
  const unconfirmed = unconfirmedReply(userId, roomId, threadId);
  if (unconfirmed?.body === body && unconfirmed.alsoSend === alsoSend) return unconfirmed.clientMessageId;
  const clientMessageId = crypto.randomUUID();
  keepUnconfirmedReply(userId, roomId, threadId, { body, alsoSend, clientMessageId });
  return clientMessageId;
}

/** Forgets the unanswered reply that went as `clientMessageId`, once the room has said it has it. */
function confirmReply(userId: string, roomId: RoomId, threadId: string, clientMessageId: string): void {
  if (unconfirmedReply(userId, roomId, threadId)?.clientMessageId === clientMessageId) keepUnconfirmedReply(userId, roomId, threadId, null);
}

/** `replies` with `reply` in place of the copy they have of it, or else before the first that came after it. */
function withReply(replies: readonly Message[], reply: Message): Message[] {
  if (replies.some((existing) => existing.id === reply.id)) return replies.map((existing) => (existing.id === reply.id ? reply : existing));
  const after = replies.findIndex((existing) => existing.createdAt > reply.createdAt);
  return after === -1 ? [...replies, reply] : [...replies.slice(0, after), reply, ...replies.slice(after)];
}

/** The unread boundary remembered for a card during this visit so the red New line stays as a bookmark. */
interface UnreadBookmark {
  unreadMessageId: string | null;
  unreadAt: string | null;
}

/**
 * Combines `existing` replies with a partial `fresh` tail (when `freshHasMore` is true and the user had
 * expanded earlier replies), keeping only older replies that precede `fresh[0].id`.
 */
function mergedPartialReplies(existing: readonly Message[], fresh: readonly Message[]): Message[] {
  if (existing.length === 0) return [...fresh];
  if (fresh.length === 0) return [...existing];
  const freshIds = new Set(fresh.map((message) => message.id));
  const oldestFreshId = fresh[0]!.id;
  const keptOlder = existing.filter((message) => message.id < oldestFreshId && !freshIds.has(message.id));
  return [...keptOlder, ...fresh];
}

/**
 * Whether `previous`, absent from the refreshed range `fresh` (whose server cursor is `refreshedNext`),
 * falls inside the refreshed range and therefore must have been deleted, emptied, unfollowed, or hidden
 * rather than pushed past the page boundary.
 */
function vanishedFromRefreshedRange(previous: FollowedThread, fresh: readonly FollowedThread[], refreshedNext: string | null): boolean {
  if (refreshedNext === null) return true;
  const tail = fresh.at(-1);
  if (!tail) return true;
  // Unread threads sort ahead of read threads; once `tail` is in the read section, every surviving
  // thread with a newer (repliedAt, id) would have appeared in `fresh` even if it was just marked read.
  if (tail.unread > 0) return false;
  return previous.repliedAt > tail.repliedAt || (previous.repliedAt === tail.repliedAt && previous.parent.id > tail.parent.id);
}

/**
 * Merges the refreshed pages `fresh` (ending at cursor `refreshedNext`) into `current` without jumping
 * threads the reader is already viewing during this visit:
 * - New threads from `fresh` (unread, or ahead of the last already-shown thread) prepend in server order;
 *   older read threads that slide into the refreshed tail append at the end.
 * - Existing threads stay in their current order, updated in place when present in `fresh`. When
 *   `!updated.hasMore` (complete thread), replies replace directly so deleted replies vanish immediately;
 *   when `updated.hasMore` is true and the user had expanded earlier replies, older replies are kept while
 *   the expanded range refreshes in the background (unless reply count already proves an older deletion).
 * - Existing threads absent from `fresh` stay mounted if their inline composer is open, or if they could
 *   have been pushed past `refreshedNext`; otherwise they vanished from the refreshed range and are dropped.
 */
function mergeRefreshedPages(
  current: readonly FollowedThread[],
  fresh: readonly FollowedThread[],
  refreshedNext: string | null,
  expandedPages: ReadonlyMap<string, number>,
  activeComposers: ReadonlySet<string>,
): FollowedThread[] {
  const currentKeys = new Set(current.map((thread) => threadKey(thread.roomId, thread.parent.id)));
  const freshByKey = new Map(fresh.map((thread) => [threadKey(thread.roomId, thread.parent.id), thread]));
  const lastMatchedIndex = fresh.findLastIndex((thread) => currentKeys.has(threadKey(thread.roomId, thread.parent.id)));
  const tail = fresh.at(-1) ?? null;
  const allUnreadInFresh = refreshedNext === null || (tail !== null && tail.unread === 0);

  const addedTop: FollowedThread[] = [];
  const addedTail: FollowedThread[] = [];
  for (let i = 0; i < fresh.length; i++) {
    const thread = fresh[i]!;
    if (currentKeys.has(threadKey(thread.roomId, thread.parent.id))) continue;
    if (thread.unread > 0 || lastMatchedIndex === -1 || i < lastMatchedIndex) addedTop.push(thread);
    else addedTail.push(thread);
  }

  const kept: FollowedThread[] = [];
  for (const previous of current) {
    const key = threadKey(previous.roomId, previous.parent.id);
    const updated = freshByKey.get(key);
    if (updated) {
      const keepOlder = updated.hasMore && ((expandedPages.get(key) ?? 0) > 0 || previous.replies.length > updated.replies.length);
      if (!keepOlder) {
        kept.push({ ...updated, replies: [...updated.replies], hasMore: updated.hasMore });
      } else {
        const replies = mergedPartialReplies(previous.replies, updated.replies);
        const staleCount = !previous.hasMore && updated.parent.thread !== undefined && replies.length > updated.parent.thread.count;
        if (staleCount) {
          kept.push({ ...updated, replies: [...updated.replies], hasMore: true });
        } else {
          const expandedOlder = previous.replies[0] !== undefined && updated.replies[0] !== undefined && previous.replies[0].id < updated.replies[0].id;
          kept.push({ ...updated, replies, hasMore: expandedOlder ? previous.hasMore : updated.hasMore });
        }
      }
    } else if (activeComposers.has(key) || !vanishedFromRefreshedRange(previous, fresh, refreshedNext)) {
      kept.push(previous.unread > 0 && allUnreadInFresh ? { ...previous, unread: 0, mentions: 0 } : previous);
    }
  }
  return [...addedTop, ...kept, ...addedTail];
}

/** Deduplicated participant names for a thread card header, never leaking a deleted parent's author. */
function participantsOf(parent: Message, replies: readonly Message[], nameOf: (user: User) => string): string {
  const seen = new Set<string>();
  const names: string[] = [];
  const add = (user: User) => {
    if (seen.has(user.id)) return;
    seen.add(user.id);
    names.push(nameOf(user));
  };
  if (!parent.deleted) add(parent.creator);
  for (const person of parent.thread?.people ?? []) add(person);
  for (const reply of replies) {
    if (!reply.deleted) add(reply.creator);
  }
  return names.join(", ");
}

const reasonFor = (error: unknown) => (error instanceof ApiError ? error.message : "Couldn't reach Ember. Check your connection and try again.");

interface Props {
  me: Me;
  /** The rooms and DMs the sidebar lists, or null until they've come. */
  rooms: SidebarRoom[] | null;
  /** How many unread followed threads the sidebar knows of, which keeps Mark all read offered for off-screen threads. */
  unreadThreads?: number;
  /** How many times the sidebar refreshed or heard that followed threads changed, each reloading the page. */
  changes: number;
  /** Says why loading or an action failed, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
}

/**
 * The Threads page, at `/threads`, after Slack's: expanded cards for the threads you follow in rooms you
 * haven't hidden, unread pinned first, then newest reply first. Visible unread cards mark themselves read
 * after a brief dwell in a shown tab while keeping their red New line as a bookmark for the visit, and
 * each card lets you expand earlier replies, reply inline over HTTP, or turn off notifications for replies.
 */
export function ThreadsPage({ me, rooms, unreadThreads = 0, changes, onFailed }: Props) {
  const followBus = useContext(ThreadFollowBusContext);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [threads, setThreads] = useState<FollowedThread[] | null>(null);
  const threadsRef = useRef<FollowedThread[] | null>(null);
  threadsRef.current = threads;
  const [next, setNext] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const [markedAll, setMarkedAll] = useState(false);
  const [bookmarks, setBookmarks] = useState<ReadonlyMap<string, UnreadBookmark>>(() => new Map());
  const loaded = useRef(false);
  const loadedPagesRef = useRef(1);
  const loadedCountRef = useRef(0);
  const refreshGenRef = useRef(0);
  const unreadEpochRef = useRef(0);
  const activeComposersRef = useRef(new Set<string>());
  const expandedPagesRef = useRef(new Map<string, number>());
  const previousUnreadThreads = useRef(unreadThreads);
  useTitle("Threads");

  // Reset the local "marked all" flag if the sidebar hears of new unread threads again.
  useEffect(() => {
    if (unreadThreads > previousUnreadThreads.current) {
      unreadEpochRef.current++;
      setMarkedAll(false);
    }
    previousUnreadThreads.current = unreadThreads;
  }, [unreadThreads]);

  // Visible rooms only: hidden rooms are excluded even if they arrived in a response before hiding settled.
  const byId = useMemo(() => new Map((rooms ?? []).filter((room) => !isHidden(room)).map((room) => [room.id, room])), [rooms]);
  const roomIds = useMemo(() => rooms && rooms.filter((room) => !isHidden(room)).map((room) => room.id).sort().join(" "), [rooms]);

  const recordBookmarks = useCallback((incoming: readonly FollowedThread[]) => {
    setBookmarks((current) => {
      let changed = false;
      const updated = new Map(current);
      for (const thread of incoming) {
        if (thread.unread <= 0 || (thread.unreadMessageId === null && thread.unreadAt === null)) continue;
        const key = threadKey(thread.roomId, thread.parent.id);
        if (!updated.has(key)) {
          updated.set(key, { unreadMessageId: thread.unreadMessageId, unreadAt: thread.unreadAt });
          changed = true;
        }
      }
      return changed ? updated : current;
    });
  }, []);

  useEffect(() => {
    if (roomIds === null) return;
    let stopped = false;
    refreshGenRef.current++;

    const refresh = async () => {
      const minPages = loadedPagesRef.current;
      const minItems = minPages > 1 ? loadedCountRef.current : 0;
      const collected: FollowedThread[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      let nextCursor: string | null = null;
      let pagesFetched = 0;

      while (true) {
        const page = await fetchThreads(cursor);
        if (stopped) return;
        pagesFetched++;
        let addedOnPage = 0;
        for (const thread of page.threads) {
          const key = threadKey(thread.roomId, thread.parent.id);
          if (!seen.has(key)) {
            seen.add(key);
            collected.push(thread);
            addedOnPage++;
          }
        }
        nextCursor = page.next;
        if (nextCursor === null) break;
        if (pagesFetched >= minPages && collected.length >= minItems) break;
        if (addedOnPage === 0) break;
        cursor = nextCursor;
      }

      loaded.current = true;
      loadedPagesRef.current = pagesFetched;
      loadedCountRef.current = collected.length;
      recordBookmarks(collected);
      if (collected.some((thread) => thread.unread > 0)) {
        unreadEpochRef.current++;
        setMarkedAll(false);
      }

      // Re-fetch expanded or retained earlier replies for partial threads so edits or deletions in the older range sync.
      const previousByKey = new Map((threadsRef.current ?? []).map((thread) => [threadKey(thread.roomId, thread.parent.id), thread]));
      const toRefreshEarlier: Array<{ roomId: RoomId; threadId: string; beforeId: string; expandedPages: number; pages: number; limit?: number }> = [];
      for (const thread of collected) {
        const key = threadKey(thread.roomId, thread.parent.id);
        if (!thread.hasMore) {
          expandedPagesRef.current.delete(key);
        } else {
          const expandedPages = expandedPagesRef.current.get(key) ?? 0;
          const previous = previousByKey.get(key);
          const oldest = thread.replies[0]?.id;
          if (!oldest) continue;
          const retained = previous ? previous.replies.filter((reply) => reply.id < oldest).length : 0;
          if (expandedPages > 0) {
            const pages = Math.max(expandedPages, Math.ceil(retained / HISTORY_PAGE_SIZE));
            toRefreshEarlier.push({ roomId: thread.roomId, threadId: thread.parent.id, beforeId: oldest, expandedPages, pages });
          } else if (previous && previous.replies.length > thread.replies.length && retained > 0) {
            if (retained <= HISTORY_PAGE_SIZE) {
              toRefreshEarlier.push({ roomId: thread.roomId, threadId: thread.parent.id, beforeId: oldest, expandedPages: 0, pages: 1, limit: retained });
            } else {
              toRefreshEarlier.push({
                roomId: thread.roomId,
                threadId: thread.parent.id,
                beforeId: oldest,
                expandedPages: 0,
                pages: Math.ceil(retained / HISTORY_PAGE_SIZE),
              });
            }
          }
        }
      }

      setThreads((current) =>
        current
          ? mergeRefreshedPages(current, collected, nextCursor, expandedPagesRef.current, activeComposersRef.current)
          : collected,
      );
      setNext(nextCursor);

      for (const target of toRefreshEarlier) {
        void (async () => {
          const targetKey = threadKey(target.roomId, target.threadId);
          const older: Message[] = [];
          const seenIds = new Set<string>();
          let before: string | undefined = target.beforeId;
          let stillHasMore = true;
          for (let i = 0; i < target.pages && stillHasMore && before; i++) {
            try {
              const page = await fetchThreadReplies(target.roomId, target.threadId, before, target.limit);
              if (stopped || (expandedPagesRef.current.get(targetKey) ?? 0) !== target.expandedPages) return;
              const freshOlder = page.messages.filter((message) => message.id < target.beforeId && !seenIds.has(message.id));
              for (const message of freshOlder) seenIds.add(message.id);
              older.unshift(...freshOlder);
              stillHasMore = page.hasMore;
              before = page.messages[0]?.id;
              if (freshOlder.length === 0) break;
            } catch (error) {
              if (isSignedOut(error)) onFailed(error);
              return;
            }
          }
          if (stopped || (expandedPagesRef.current.get(targetKey) ?? 0) !== target.expandedPages) return;
          setThreads((current) =>
            current
              ? current.map((thread) => {
                  if (thread.roomId !== target.roomId || thread.parent.id !== target.threadId) return thread;
                  if ((expandedPagesRef.current.get(targetKey) ?? 0) !== target.expandedPages) return thread;
                  const tail = thread.replies.filter((reply) => reply.id >= target.beforeId);
                  return { ...thread, replies: [...older, ...tail], hasMore: stillHasMore };
                })
              : current,
          );
        })();
      }
    };

    void refresh().catch((error: unknown) => {
      if (isSignedOut(error) || (!stopped && !loaded.current)) onFailed(error);
    });

    return () => {
      stopped = true;
    };
  }, [roomIds, changes, onFailed, recordBookmarks]);

  // Drop cards immediately when unfollowed from another tab or panel.
  useEffect(() => {
    return followBus.listen(({ roomId, threadId, following }) => {
      if (following) return;
      const key = threadKey(roomId, threadId);
      activeComposersRef.current.delete(key);
      expandedPagesRef.current.delete(key);
      setThreads((current) => (current ? current.filter((thread) => threadKey(thread.roomId, thread.parent.id) !== key) : current));
      setBookmarks((current) => {
        if (!current.has(key)) return current;
        const updated = new Map(current);
        updated.delete(key);
        return updated;
      });
    });
  }, [followBus]);

  const listed = useMemo(
    () =>
      threads === null
        ? null
        : threads.flatMap((thread) => {
            const room = byId.get(thread.roomId);
            return room ? [{ room, thread }] : [];
          }),
    [threads, byId],
  );

  const hasUnread = (listed?.some(({ thread }) => thread.unread > 0) ?? false) || (unreadThreads > 0 && !markedAll);

  const handleMarkAllRead = async () => {
    if (markingAll) return;
    setMarkingAll(true);
    const gen = refreshGenRef.current;
    const epoch = unreadEpochRef.current;
    const snapshot = new Map((threadsRef.current ?? []).map((thread) => [threadKey(thread.roomId, thread.parent.id), thread.repliedAt]));
    try {
      await markAllThreadsRead();
      if (refreshGenRef.current === gen && unreadEpochRef.current === epoch) setMarkedAll(true);
      setThreads((current) =>
        current
          ? current.map((thread) => {
              const seenAt = snapshot.get(threadKey(thread.roomId, thread.parent.id));
              if (seenAt === undefined || thread.repliedAt > seenAt) return thread;
              return thread.unread > 0 || thread.mentions > 0 ? { ...thread, unread: 0, mentions: 0 } : thread;
            })
          : current,
      );
    } catch (error) {
      onFailed(error);
    } finally {
      setMarkingAll(false);
    }
  };

  const handleLoadMore = async () => {
    if (next === null || loadingMore) return;
    const gen = refreshGenRef.current;
    setLoadingMore(true);
    try {
      const seen = new Set((threadsRef.current ?? []).map((thread) => threadKey(thread.roomId, thread.parent.id)));
      const added: FollowedThread[] = [];
      let cursor: string | null = next;
      let pagesFetched = 0;

      // Advance past pages whose threads are already mounted (e.g. after new unread threads shifted the cursor).
      while (cursor !== null && added.length === 0) {
        const page = await fetchThreads(cursor);
        if (refreshGenRef.current !== gen) return;
        pagesFetched++;
        recordBookmarks(page.threads);
        for (const thread of page.threads) {
          const key = threadKey(thread.roomId, thread.parent.id);
          if (!seen.has(key)) {
            seen.add(key);
            added.push(thread);
          }
        }
        cursor = page.next;
        if (page.threads.length === 0) break;
      }

      loadedPagesRef.current += pagesFetched;
      loadedCountRef.current += added.length;
      if (added.length > 0) {
        setThreads((current) => {
          const base = current ?? [];
          const existing = new Set(base.map((thread) => threadKey(thread.roomId, thread.parent.id)));
          const fresh = added.filter((thread) => !existing.has(threadKey(thread.roomId, thread.parent.id)));
          return fresh.length > 0 ? [...base, ...fresh] : base;
        });
      }
      setNext(cursor);
    } catch (error) {
      if (refreshGenRef.current === gen || isSignedOut(error)) onFailed(error);
    } finally {
      setLoadingMore(false);
    }
  };

  const handleMarkedRead = useCallback((roomId: RoomId, threadId: string, upTo: string) => {
    setThreads((current) =>
      current
        ? current.map((thread) =>
            thread.roomId === roomId && thread.parent.id === threadId && thread.repliedAt <= upTo ? { ...thread, unread: 0, mentions: 0 } : thread,
          )
        : current,
    );
  }, []);

  const handleUnfollowed = useCallback(
    (roomId: RoomId, threadId: string) => {
      const key = threadKey(roomId, threadId);
      activeComposersRef.current.delete(key);
      expandedPagesRef.current.delete(key);
      setThreads((current) => (current ? current.filter((thread) => threadKey(thread.roomId, thread.parent.id) !== key) : current));
      setBookmarks((current) => {
        if (!current.has(key)) return current;
        const updated = new Map(current);
        updated.delete(key);
        return updated;
      });
      followBus.hear({ roomId, threadId, following: false });
    },
    [followBus],
  );

  const handleEarlierLoaded = useCallback((roomId: RoomId, threadId: string, messages: Message[], hasMore: boolean) => {
    const key = threadKey(roomId, threadId);
    expandedPagesRef.current.set(key, (expandedPagesRef.current.get(key) ?? 0) + 1);
    setThreads((current) =>
      current
        ? current.map((thread) => {
            if (thread.roomId !== roomId || thread.parent.id !== threadId) return thread;
            const existingIds = new Set(thread.replies.map((reply) => reply.id));
            const older = messages.filter((reply) => !existingIds.has(reply.id));
            return { ...thread, replies: [...older, ...thread.replies], hasMore };
          })
        : current,
    );
  }, []);

  const handleComposerOpened = useCallback((roomId: RoomId, threadId: string) => {
    activeComposersRef.current.add(threadKey(roomId, threadId));
  }, []);

  const handleReplyAdded = useCallback((roomId: RoomId, threadId: string, reply: Message, updatedParent: Message | null) => {
    setThreads((current) =>
      current
        ? current.map((thread) => {
            if (thread.roomId !== roomId || thread.parent.id !== threadId) return thread;
            const replies = withReply(thread.replies, reply);
            // A refresh while it was sent can have brought a newer reply, which stays unread, as its parent stays newer.
            if (thread.repliedAt > reply.createdAt) return { ...thread, replies };
            return { ...thread, parent: updatedParent ?? thread.parent, replies, repliedAt: reply.createdAt, unread: 0, mentions: 0 };
          })
        : current,
    );
  }, []);

  return (
    <>
      <PageHeader>
        <MessageText className="size-[22px] shrink-0 text-muted-foreground" />
        <h1 className="truncate text-[18px] leading-[1.4] font-extrabold max-md:text-base">Threads</h1>
        {hasUnread && (
          <button
            type="button"
            disabled={markingAll}
            onClick={() => void handleMarkAllRead()}
            className="ml-auto inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border bg-background px-2.5 text-[13px] font-medium text-foreground hover:bg-hover disabled:opacity-50 touch:min-h-11"
          >
            <CheckCircle className="size-4 shrink-0 text-muted-foreground" />
            Mark all read
          </button>
        )}
      </PageHeader>
      <MainContent
        aria-busy={listed === null || undefined}
        className="relative flex min-h-0 min-w-0 flex-col bg-background pr-[env(safe-area-inset-right)] max-md:pl-[env(safe-area-inset-left)]"
      >
        <div
          ref={scrollerRef}
          className="min-h-0 flex-1 basis-0 overflow-x-hidden overflow-y-auto overscroll-contain px-[22px] pt-4 pb-[max(18px,env(safe-area-inset-bottom))] [scrollbar-gutter:stable] max-md:px-3 max-md:pt-3"
        >
          <div className="mx-auto flex w-full max-w-[840px] flex-col gap-4">
            {listed && listed.length > 0 && (
              <ul aria-label="Followed threads" className="flex flex-col gap-4">
                {listed.map(({ room, thread }) => {
                  const key = threadKey(room.id, thread.parent.id);
                  return (
                    <ThreadCard
                      key={key}
                      room={room}
                      thread={thread}
                      me={me}
                      bookmark={bookmarks.get(key) ?? null}
                      scrollerRef={scrollerRef}
                      onMarkedRead={handleMarkedRead}
                      onUnfollowed={handleUnfollowed}
                      onEarlierLoaded={handleEarlierLoaded}
                      onComposerOpened={handleComposerOpened}
                      onReplyAdded={handleReplyAdded}
                      onFailed={onFailed}
                    />
                  );
                })}
              </ul>
            )}
            {listed && next !== null && (
              <div className="flex justify-center pt-1 pb-2">
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void handleLoadMore()}
                  className="inline-flex cursor-pointer items-center justify-center rounded-[9px] border bg-background px-4 py-2 text-sm font-medium text-foreground hover:bg-hover disabled:opacity-50 touch:min-h-11"
                >
                  {loadingMore ? "Loading…" : "Load more"}
                </button>
              </div>
            )}
            {listed && listed.length === 0 && next === null && (
              <p className="py-6 text-[15px] leading-[22px] text-muted-foreground">
                No threads yet. Threads you start, reply to, or follow show up here.
              </p>
            )}
          </div>
        </div>
      </MainContent>
    </>
  );
}

interface CardProps {
  room: SidebarRoom;
  thread: FollowedThread;
  me: Me;
  bookmark: UnreadBookmark | null;
  scrollerRef: RefObject<HTMLDivElement | null>;
  onMarkedRead: (roomId: RoomId, threadId: string, upTo: string) => void;
  onUnfollowed: (roomId: RoomId, threadId: string) => void;
  onEarlierLoaded: (roomId: RoomId, threadId: string, messages: Message[], hasMore: boolean) => void;
  onComposerOpened: (roomId: RoomId, threadId: string) => void;
  onReplyAdded: (roomId: RoomId, threadId: string, reply: Message, updatedParent: Message | null) => void;
  onFailed: (error: unknown) => void;
}

/**
 * One followed thread as an expanded card: room header with participants, Open in room, and options menu;
 * parent message; optional Show earlier replies; replies with the red New line above the first unread
 * reply; and an on-demand inline reply composer behind a collapsed Reply… button.
 */
function ThreadCard({
  room,
  thread,
  me,
  bookmark,
  scrollerRef,
  onMarkedRead,
  onUnfollowed,
  onEarlierLoaded,
  onComposerOpened,
  onReplyAdded,
  onFailed,
}: CardProps) {
  const nameOf = useNameOf();
  const followBus = useContext(ThreadFollowBusContext);
  const name = roomName(room, me.id, nameOf);
  const direct = room.kind === "direct";
  const place: ThreadPlace = { roomName: name, direct };
  const { parent, replies, hasMore, unread, repliedAt } = thread;

  const readMarkerRef = useRef<HTMLDivElement>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [alsoSendAtOpen, setAlsoSendAtOpen] = useState(false);
  const [hasDraft, setHasDraft] = useState(() => hasThreadDraft(me.id, room.id, parent.id));
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [pendingReplies, setPendingReplies] = useState<PendingMessage[]>([]);
  const [intersecting, setIntersecting] = useState(false);
  const [tabVisible, setTabVisible] = useState(() => document.visibilityState === "visible");
  const lastMarkedRef = useRef<string | null>(null);
  const unmounted = useRef(false);

  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
    };
  }, []);

  // Re-check local draft presence if the composer closes.
  useEffect(() => {
    if (!composerOpen) setHasDraft(hasThreadDraft(me.id, room.id, parent.id));
  }, [composerOpen, me.id, room.id, parent.id]);

  // Watch tab visibility for auto-mark-read dwell.
  useEffect(() => {
    const changed = () => setTabVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);

  // Watch the end of this card's replies so a peeking header never marks off-screen unread replies read.
  useEffect(() => {
    const element = readMarkerRef.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const latest = entries.at(-1);
        if (latest) setIntersecting(latest.isIntersecting);
      },
      { root: scrollerRef.current, threshold: 0 },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [scrollerRef]);

  // Auto-mark-read after ~1.5s continuous dwell with the replies' end visible, sending upTo: repliedAt.
  useEffect(() => {
    if (unread <= 0 || !intersecting || !tabVisible || lastMarkedRef.current === repliedAt) return;
    const timer = setTimeout(() => {
      if (document.visibilityState !== "visible") return;
      lastMarkedRef.current = repliedAt;
      void markThreadRead(room.id, parent.id, repliedAt).then(
        () => {
          if (!unmounted.current) onMarkedRead(room.id, parent.id, repliedAt);
        },
        (error: unknown) => {
          if (unmounted.current) return;
          lastMarkedRef.current = null;
          if (isSignedOut(error)) onFailed(error);
        },
      );
    }, READ_DWELL_MS);
    return () => clearTimeout(timer);
  }, [unread, intersecting, tabVisible, repliedAt, room.id, parent.id, onMarkedRead, onFailed]);

  const handleMarkReadNow = async () => {
    lastMarkedRef.current = repliedAt;
    try {
      await markThreadRead(room.id, parent.id, repliedAt);
      if (!unmounted.current) onMarkedRead(room.id, parent.id, repliedAt);
    } catch (error) {
      lastMarkedRef.current = null;
      if (!unmounted.current) onFailed(error);
    }
  };

  const handleUnfollow = async () => {
    try {
      const saved = await saveThreadFollow(followBus, room.id, parent.id, false);
      if (saved !== null && !unmounted.current) onUnfollowed(room.id, parent.id);
    } catch (error) {
      if (!unmounted.current) onFailed(error);
    }
  };

  const handleLoadEarlier = async () => {
    if (loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      const page = await fetchThreadReplies(room.id, parent.id, replies[0]?.id);
      if (!unmounted.current) onEarlierLoaded(room.id, parent.id, page.messages, page.hasMore);
    } catch (error) {
      if (!unmounted.current) onFailed(error);
    } finally {
      if (!unmounted.current) setLoadingEarlier(false);
    }
  };

  const openComposer = () => {
    // As the reply that went unanswered went, which a reload forgets, for it to go the same way again.
    setAlsoSendAtOpen(unconfirmedReply(me.id, room.id, parent.id)?.alsoSend ?? false);
    setComposerOpen(true);
    onComposerOpened(room.id, parent.id);
  };

  // Keep the reply in Composer + localStorage draft until the server confirms it so failures or navigation never drop text.
  const sendReply = async (body: string, alsoSend: boolean): Promise<boolean | string> => {
    const { plainText } = writtenBody(body);
    if (isTooLong(body, plainText)) return MESSAGE_TOO_LONG;
    const clientMessageId = replyIdFor(me.id, room.id, parent.id, body, alsoSend);
    try {
      const created = await postThreadReply(room.id, parent.id, { clientMessageId, body, alsoSend });
      confirmReply(me.id, room.id, parent.id, clientMessageId);
      if (!unmounted.current) {
        lastMarkedRef.current = created.message.createdAt > repliedAt ? created.message.createdAt : repliedAt;
        onReplyAdded(room.id, parent.id, created.message, created.parent);
      }
      return true;
    } catch (error) {
      if (isSignedOut(error) || unmounted.current) {
        onFailed(error);
        return false;
      }
      return reasonFor(error);
    }
  };

  const sendFiles = async (files: File[], alsoSend: boolean) => {
    for (const file of files) {
      if (unmounted.current) return;
      const clientMessageId = crypto.randomUUID();
      const optimistic: PendingMessage = {
        ...pendingMessage(clientMessageId, room.id, me, "", file.name, [], new Date().toISOString()),
        parentId: parent.id,
        alsoSent: alsoSend,
        upload: { name: file.name, size: file.size, percent: 0 },
      };
      setPendingReplies((current) => [...current, optimistic]);
      try {
        const created = await uploadFile(
          room.id,
          file,
          clientMessageId,
          (percent) =>
            !unmounted.current &&
            setPendingReplies((current) =>
              current.map((item) => (item.clientMessageId === clientMessageId && item.upload ? { ...item, upload: { ...item.upload, percent } } : item)),
            ),
          { parentId: parent.id, alsoSend },
        );
        if (unmounted.current) return;
        setPendingReplies((current) => current.filter((item) => item.clientMessageId !== clientMessageId));
        lastMarkedRef.current = created.createdAt > repliedAt ? created.createdAt : repliedAt;
        onReplyAdded(room.id, parent.id, created, null);
      } catch (error) {
        if (unmounted.current) return;
        if (isSignedOut(error)) {
          setPendingReplies((current) => current.filter((item) => item.clientMessageId !== clientMessageId));
          return onFailed(error);
        }
        const message = error instanceof UploadError ? error.message : UPLOAD_FAILED;
        setPendingReplies((current) =>
          current.map((item) => (item.clientMessageId === clientMessageId && item.upload ? { ...item, failed: true, upload: { ...item.upload, error: message } } : item)),
        );
      }
    }
  };

  const storedClientIds = new Set(replies.map((reply) => reply.clientMessageId));
  const shownReplies: Array<Message | PendingMessage> = [...replies, ...pendingReplies.filter((pending) => !storedClientIds.has(pending.clientMessageId))];
  const items = timeline(shownReplies);
  const effectiveBookmark = bookmark ?? (unread > 0 ? { unreadMessageId: thread.unreadMessageId, unreadAt: thread.unreadAt } : null);
  const newLineAt = effectiveBookmark ? firstUnreadMessage(replies, hasMore, me.id, effectiveBookmark.unreadMessageId, effectiveBookmark.unreadAt) : null;
  const participants = participantsOf(parent, replies, nameOf);
  const replyCount = Math.max(parent.thread?.count ?? 0, replies.length);

  return (
    <li data-thread-card={parent.id} className="overflow-hidden rounded-xl border bg-background">
      <div className="flex min-h-10 items-center gap-2 border-b bg-surface px-4 py-1.5 text-[13px] text-muted-foreground max-md:px-3">
        <RoomMark room={room} size={15} />
        <PageLink href={roomPath(room.id)} className="shrink-0 font-semibold text-foreground no-underline hover:underline">
          {name}
        </PageLink>
        {participants && (
          <>
            <span aria-hidden="true">·</span>
            <span className="min-w-0 truncate">{participants}</span>
          </>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <PageLink
            href={threadPath(room.id, parent.id)}
            className="inline-flex shrink-0 items-center justify-center gap-0.5 rounded-md px-1.5 py-0.5 font-medium text-muted-foreground no-underline hover:bg-hover hover:text-foreground touch:min-h-11"
          >
            <span>Open in room</span>
            <NavArrowRight className="size-4" />
          </PageLink>
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label="Thread options"
              className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground aria-expanded:bg-hover touch:size-11"
            >
              <MoreHoriz className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-0 rounded-[11px] bg-background p-1 shadow-[0_8px_24px_var(--color-menu-shadow)]">
              {unread > 0 && (
                <DropdownMenuItem
                  onSelect={() => void handleMarkReadNow()}
                  className="min-h-8 cursor-pointer gap-2.5 rounded-[6px] px-2 text-sm whitespace-nowrap text-message-ink focus:bg-hover touch:min-h-11"
                >
                  <CheckCircle className="size-4 shrink-0" />
                  Mark as read
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                onSelect={() => void handleUnfollow()}
                className="min-h-8 cursor-pointer gap-2.5 rounded-[6px] px-2 text-sm whitespace-nowrap text-message-ink focus:bg-hover touch:min-h-11"
              >
                <BellOff className="size-4 shrink-0" />
                {UNFOLLOW_THREAD_LABEL}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <div className="pt-1 pb-1">
        <MessageItem message={parent} me={me} threaded={false} editing={false} actions={null} editors={NO_EDITORS} thread={place} roomName={name} />

        {hasMore ? (
          <div className="mx-5 my-1.5 flex items-center gap-3 max-md:mx-3">
            <button
              type="button"
              disabled={loadingEarlier}
              onClick={() => void handleLoadEarlier()}
              className="cursor-pointer rounded-md px-1.5 py-0.5 text-[13px] leading-[18px] font-semibold text-link hover:bg-hover disabled:opacity-50 touch:min-h-11"
            >
              {loadingEarlier ? "Loading earlier replies…" : "Show earlier replies"}
            </button>
            <span aria-hidden="true" className="h-px flex-1 bg-message-divider" />
          </div>
        ) : (
          replyCount > 0 && (
            <div className="mx-5 mt-2 mb-1.5 flex items-center gap-3 text-[13px] leading-[18px] text-message-muted after:flex-1 after:border-t after:border-message-divider max-md:mx-3">
              <span>{repliesLabel(replyCount)}</span>
            </div>
          )
        )}

        {items.map((item) => {
          if (item.ephemeral) return null;
          const { message, threaded } = item;
          const isFirstNew = message === newLineAt;
          const key = `${message.creator.id}:${message.clientMessageId}`;
          return (
            <div key={key} data-message-id={message.id}>
              {isFirstNew && (
                <div className="px-5 pt-1 max-md:px-3">
                  <NewSeparator />
                </div>
              )}
              <MessageItem
                message={message}
                me={me}
                threaded={threaded && !isFirstNew}
                editing={false}
                actions={null}
                editors={NO_EDITORS}
                thread={place}
                roomName={name}
              />
            </div>
          );
        })}
        <div ref={readMarkerRef} data-thread-read-marker aria-hidden="true" className="pointer-events-none -mt-px h-px" />
      </div>

      {composerOpen ? (
        <Composer
          inline
          roomId={room.id}
          roomName={name}
          direct={direct}
          userId={me.id}
          typing={NO_TYPISTS}
          disabled={false}
          threadId={parent.id}
          defaultAlsoSend={alsoSendAtOpen}
          autoFocus
          onSend={sendReply}
          onSendFiles={(files, alsoSend) => void sendFiles(files, alsoSend)}
        />
      ) : (
        <div className="px-4 pt-1.5 pb-3 max-md:px-3">
          <button
            type="button"
            onClick={openComposer}
            className="flex min-h-10 w-full cursor-text items-center justify-between rounded-[12px] border bg-surface px-3 py-2 text-left text-[14px] text-muted-foreground hover:border-muted-foreground/50 hover:text-foreground touch:min-h-11"
          >
            <span>Reply…</span>
            {hasDraft && <span className="text-xs font-medium text-muted-foreground">Draft</span>}
          </button>
        </div>
      )}
    </li>
  );
}
