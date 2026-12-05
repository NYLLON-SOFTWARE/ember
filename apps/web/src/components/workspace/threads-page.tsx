import { useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { MESSAGE_TOO_LONG, type FollowedThread, type Me, type Message, type RoomId, type SidebarRoom, type User } from "@ember/protocol";
import { writtenBody } from "@ember/richtext/dom";
import { BellOff, CheckCircle, MessageText, MoreHoriz, NavArrowRight } from "@/components/icons/iconoir";
import { MainContent } from "@/components/main-content";
import { PageLink } from "@/components/page-link";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useNameOf } from "@/hooks/use-directory";
import { isTooLong, pendingMessage } from "@/hooks/use-room";
import { roomPath, threadPath } from "@/hooks/use-route";
import { ThreadFollowBusContext, UNFOLLOW_THREAD_LABEL } from "@/hooks/use-thread-follows";
import { useTitle } from "@/hooks/use-title";
import { ApiError, fetchThreadReplies, fetchThreads, isSignedOut, markAllThreadsRead, markThreadRead, postThreadReply, setThreadFollow } from "@/lib/api";
import { roomName } from "@/lib/directs";
import { isHidden } from "@/lib/involvement";
import { timeline } from "@/lib/messages";
import type { PendingMessage, Typist } from "@/lib/room-state";
import { UPLOAD_FAILED, UploadError, uploadFile } from "@/lib/uploads";
import { Composer, hasThreadDraft, type ComposerHandle } from "./composer";
import { MessageItem, repliesLabel, type MessageEditors, type ThreadPlace } from "./message-item";
import { firstUnreadMessage, NewSeparator } from "./message-list";
import { PageHeader } from "./page-header";
import { RoomMark } from "./search-box";

/** How long an unread thread card must stay visible in a shown tab before auto-marking read. */
export const READ_DWELL_MS = 1_500;

/** Cards on /threads don't open inline message editors. */
const NO_EDITORS: MessageEditors = { open() {}, close() {}, returnFocus() {}, attach() {}, reply() {} };
const NO_TYPISTS: Typist[] = [];

/** Stable key for a thread across rooms. */
const threadKey = (roomId: RoomId, threadId: string) => `${roomId}:${threadId}`;

/** The unread boundary remembered for a card during this visit so the red New line stays as a bookmark. */
interface UnreadBookmark {
  unreadMessageId: string | null;
  unreadAt: string | null;
}

/** A card's replies with any older replies already expanded preserved across refreshes. */
function mergedReplies(existing: readonly Message[], fresh: readonly Message[]): Message[] {
  if (existing.length === 0) return [...fresh];
  if (fresh.length === 0) return [...existing];
  const freshIds = new Set(fresh.map((message) => message.id));
  const oldestFreshId = fresh[0]!.id;
  const keptOlder = existing.filter((message) => message.id < oldestFreshId && !freshIds.has(message.id));
  return [...keptOlder, ...fresh];
}

/**
 * Merges a refreshed first page into `current` without jumping or dropping threads the reader is already
 * viewing during this visit:
 * - New threads from `fresh` (unread, or newer than the tail of already-shown threads) prepend in server
 *   order; older read threads that slide into page 1 after an unread card is marked read append at the end.
 * - Existing threads stay in their current order, updated in place when present in `fresh` (preserving
 *   any earlier replies already expanded).
 * - Existing threads absent from `fresh` are dropped only when the entire list fits on page 1
 *   (`!hasMorePages`, meaning the thread was deleted/emptied/unfollowed). When `hasMorePages` is true,
 *   already-shown cards stay mounted in place so auto-mark-read or Mark all read never yanks a card or
 *   unmounts an open inline Composer mid-typing (explicit unfollows are removed immediately via `followBus`).
 */
function mergeFirstPage(current: readonly FollowedThread[], fresh: readonly FollowedThread[], hasMorePages: boolean): FollowedThread[] {
  const currentKeys = new Set(current.map((thread) => threadKey(thread.roomId, thread.parent.id)));
  const freshByKey = new Map(fresh.map((thread) => [threadKey(thread.roomId, thread.parent.id), thread]));
  const lastMatchedIndex = fresh.findLastIndex((thread) => currentKeys.has(threadKey(thread.roomId, thread.parent.id)));
  // Unread threads always sort ahead of read threads, so seeing any read thread on page 1 proves every
  // still-unread thread is already in `fresh`.
  const allUnreadInFresh = fresh.some((thread) => thread.unread === 0);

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
    const updated = freshByKey.get(threadKey(previous.roomId, previous.parent.id));
    if (updated) {
      const replies = mergedReplies(previous.replies, updated.replies);
      const expandedOlder = previous.replies[0] !== undefined && updated.replies[0] !== undefined && previous.replies[0].id < updated.replies[0].id;
      kept.push({ ...updated, replies, hasMore: expandedOlder ? previous.hasMore : updated.hasMore });
    } else if (hasMorePages) {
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
  const [next, setNext] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const [markedAll, setMarkedAll] = useState(false);
  const [bookmarks, setBookmarks] = useState<ReadonlyMap<string, UnreadBookmark>>(() => new Map());
  const loaded = useRef(false);
  const hasPaginated = useRef(false);
  const previousUnreadThreads = useRef(unreadThreads);
  useTitle("Threads");

  // Reset the local "marked all" flag if the sidebar hears of new unread threads again.
  useEffect(() => {
    if (unreadThreads > previousUnreadThreads.current) setMarkedAll(false);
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
    fetchThreads().then(
      (page) => {
        if (stopped) return;
        loaded.current = true;
        recordBookmarks(page.threads);
        if (page.threads.some((thread) => thread.unread > 0)) setMarkedAll(false);
        const hasMorePages = page.next !== null || hasPaginated.current;
        setThreads((current) => (current ? mergeFirstPage(current, page.threads, hasMorePages) : page.threads));
        if (!hasPaginated.current) setNext(page.next);
      },
      (error: unknown) => {
        if (isSignedOut(error) || (!stopped && !loaded.current)) onFailed(error);
      },
    );
    return () => {
      stopped = true;
    };
  }, [roomIds, changes, onFailed, recordBookmarks]);

  // Drop cards immediately when unfollowed from another tab or panel.
  useEffect(() => {
    return followBus.listen(({ roomId, threadId, following }) => {
      if (following) return;
      const key = threadKey(roomId, threadId);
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
    try {
      await markAllThreadsRead();
      setMarkedAll(true);
      setThreads((current) => (current ? current.map((thread) => (thread.unread > 0 || thread.mentions > 0 ? { ...thread, unread: 0, mentions: 0 } : thread)) : current));
    } catch (error) {
      onFailed(error);
    } finally {
      setMarkingAll(false);
    }
  };

  const handleLoadMore = async () => {
    if (next === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await fetchThreads(next);
      hasPaginated.current = true;
      recordBookmarks(page.threads);
      setThreads((current) => {
        const base = current ?? [];
        const seen = new Set(base.map((thread) => threadKey(thread.roomId, thread.parent.id)));
        const added = page.threads.filter((thread) => !seen.has(threadKey(thread.roomId, thread.parent.id)));
        return [...base, ...added];
      });
      setNext(page.next);
    } catch (error) {
      onFailed(error);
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

  const handleReplyAdded = useCallback((roomId: RoomId, threadId: string, reply: Message, updatedParent: Message | null) => {
    setThreads((current) =>
      current
        ? current.map((thread) => {
            if (thread.roomId !== roomId || thread.parent.id !== threadId) return thread;
            const hasReply = thread.replies.some((existing) => existing.id === reply.id);
            const replies = hasReply ? thread.replies.map((existing) => (existing.id === reply.id ? reply : existing)) : [...thread.replies, reply];
            const repliedAt = reply.createdAt > thread.repliedAt ? reply.createdAt : thread.repliedAt;
            return {
              ...thread,
              parent: updatedParent ?? thread.parent,
              replies,
              repliedAt,
              unread: 0,
              mentions: 0,
            };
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
            {listed && listed.length > 0 ? (
              <>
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
                        onReplyAdded={handleReplyAdded}
                        onFailed={onFailed}
                      />
                    );
                  })}
                </ul>
                {next !== null && (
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
              </>
            ) : (
              listed && (
                <p className="py-6 text-[15px] leading-[22px] text-muted-foreground">
                  No threads yet. Threads you start, reply to, or follow show up here.
                </p>
              )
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
  onReplyAdded: (roomId: RoomId, threadId: string, reply: Message, updatedParent: Message | null) => void;
  onFailed: (error: unknown) => void;
}

/**
 * One followed thread as an expanded card: room header with participants, Open in room, and options menu;
 * parent message; optional Show earlier replies; replies with the red New line above the first unread
 * reply; and an on-demand inline reply composer behind a collapsed Reply… button.
 */
function ThreadCard({ room, thread, me, bookmark, scrollerRef, onMarkedRead, onUnfollowed, onEarlierLoaded, onReplyAdded, onFailed }: CardProps) {
  const nameOf = useNameOf();
  const name = roomName(room, me.id, nameOf);
  const direct = room.kind === "direct";
  const place: ThreadPlace = { roomName: name, direct };
  const { parent, replies, hasMore, unread, repliedAt } = thread;

  const cardRef = useRef<HTMLLIElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const [composerOpen, setComposerOpen] = useState(false);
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

  // Watch whether this card is intersecting the Threads scroll container.
  useEffect(() => {
    const element = cardRef.current;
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

  // Auto-mark-read after ~1.5s continuous visible dwell, sending upTo: repliedAt so mid-flight replies stay unread.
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
      await setThreadFollow(room.id, parent.id, false);
      if (!unmounted.current) onUnfollowed(room.id, parent.id);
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

  const sendReply = (body: string, alsoSend: boolean): true | null => {
    const { plainText, mentions } = writtenBody(body);
    if (isTooLong(body, plainText)) {
      onFailed(new ApiError(422, MESSAGE_TOO_LONG));
      return null;
    }
    const clientMessageId = crypto.randomUUID();
    const optimistic: PendingMessage = {
      ...pendingMessage(clientMessageId, room.id, me, body, plainText, mentions, new Date().toISOString()),
      parentId: parent.id,
      alsoSent: alsoSend,
    };
    setPendingReplies((current) => [...current, optimistic]);
    void postThreadReply(room.id, parent.id, { clientMessageId, body, alsoSend }).then(
      (created) => {
        if (unmounted.current) return;
        setPendingReplies((current) => current.filter((item) => item.clientMessageId !== clientMessageId));
        lastMarkedRef.current = created.message.createdAt > repliedAt ? created.message.createdAt : repliedAt;
        onReplyAdded(room.id, parent.id, created.message, created.parent);
      },
      (error: unknown) => {
        if (unmounted.current) return;
        setPendingReplies((current) => current.filter((item) => item.clientMessageId !== clientMessageId));
        if (isSignedOut(error)) return onFailed(error);
        if (!composerRef.current?.giveBack(body, reasonFor(error), alsoSend)) onFailed(error);
      },
    );
    return true;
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
    <li ref={cardRef} data-thread-card={parent.id} className="overflow-hidden rounded-xl border bg-background">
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
      </div>

      {composerOpen ? (
        <Composer
          ref={composerRef}
          inline
          roomId={room.id}
          roomName={name}
          direct={direct}
          userId={me.id}
          typing={NO_TYPISTS}
          disabled={false}
          threadId={parent.id}
          autoFocus
          onSend={sendReply}
          onSendFiles={(files, alsoSend) => void sendFiles(files, alsoSend)}
        />
      ) : (
        <div className="px-4 pt-1.5 pb-3 max-md:px-3">
          <button
            type="button"
            onClick={() => setComposerOpen(true)}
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
