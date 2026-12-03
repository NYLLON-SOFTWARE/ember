import { useEffect, useMemo, useRef, useState } from "react";
import type { FollowedThread, Me, SidebarRoom, UserId } from "@ember/protocol";
import { MessageText } from "@/components/icons/iconoir";
import { MainContent } from "@/components/main-content";
import { PageLink } from "@/components/page-link";
import { useNameOf } from "@/hooks/use-directory";
import { threadPath } from "@/hooks/use-route";
import { useTitle } from "@/hooks/use-title";
import { fetchThreads, isSignedOut } from "@/lib/api";
import { roomName } from "@/lib/directs";
import { isHidden } from "@/lib/involvement";
import { dateTimeLabel, lastReplyLabel } from "@/lib/messages";
import { cn } from "@/lib/utils";
import { RoomTile } from "./huddles-page";
import { repliesLabel } from "./message-item";
import { PageHeader } from "./page-header";
import { UserAvatar } from "./user-avatar";

/** A thread the page lists, with the room it's in, as the sidebar has it. */
interface Listed {
  room: SidebarRoom;
  thread: FollowedThread;
}

interface Props {
  me: Me;
  /** The rooms and DMs the sidebar lists, which the threads are named by, or null until they've come. */
  rooms: SidebarRoom[] | null;
  /** How many times the sidebar has heard that the threads this person follows have changed, each of which asks for them again. */
  changes: number;
  /** Says why the threads couldn't be loaded, as the workspace's alerts do. */
  onFailed: (error: unknown) => void;
}

/**
 * The Threads page, at `/threads`, after Slack's Threads view: the threads you follow, the latest reply
 * first. You follow a thread once it has a reply, if you wrote its message, replied in it, or were
 * mentioned in it. Each row shows its room, who wrote its message and the start of it, how many replies
 * it has and when the newest came, and goes to the thread, which opening reads. One with replies you
 * haven't seen is bold, with how many on a badge pill, as the sidebar's Threads row counts them. The list
 * is asked for once your rooms have come, and again as the sidebar hears your threads have changed, as
 * you're put in a room or leave one, and as you hide one or show it again. Once it has come, one that
 * can't be loaded again leaves the page as it was.
 */
export function ThreadsPage({ me, rooms, changes, onFailed }: Props) {
  const [threads, setThreads] = useState<FollowedThread[] | null>(null);
  const loaded = useRef(false);
  // The rooms whose threads the server lists, whichever order the sidebar has them in, or null until they've come.
  const roomIds = useMemo(() => rooms && rooms.filter((room) => !isHidden(room)).map((room) => room.id).sort().join(" "), [rooms]);
  useTitle("Threads");

  useEffect(() => {
    if (roomIds === null) return;
    let stopped = false;
    fetchThreads().then(
      (followed) => {
        if (stopped) return;
        loaded.current = true;
        setThreads(followed);
      },
      (error: unknown) => {
        // A page left before its threads load, or one that has them already, only reports a session that's
        // ended, which goes to sign in.
        if (isSignedOut(error) || (!stopped && !loaded.current)) onFailed(error);
      },
    );
    return () => void (stopped = true);
  }, [roomIds, changes, onFailed]);

  const listed = useMemo<Listed[] | null>(() => {
    if (!rooms || !threads) return null;
    const byId = new Map(rooms.map((room) => [room.id, room]));
    return threads.flatMap((thread) => {
      const room = byId.get(thread.roomId);
      return room ? [{ room, thread }] : [];
    });
  }, [rooms, threads]);
  return (
    <>
      <PageHeader>
        <MessageText className="size-[22px] shrink-0 text-muted-foreground" />
        <h1 className="truncate text-[17px] leading-[1.4] font-[650] max-md:text-base">Threads</h1>
      </PageHeader>
      <MainContent
        aria-busy={listed === null || undefined}
        className="relative flex min-h-0 min-w-0 flex-col bg-background pr-[env(safe-area-inset-right)] max-md:pl-[env(safe-area-inset-left)]"
      >
        <div className="min-h-0 flex-1 basis-0 overflow-x-hidden overflow-y-auto overscroll-contain px-[22px] pt-4 pb-[max(18px,env(safe-area-inset-bottom))] [scrollbar-gutter:stable] max-md:px-3 max-md:pt-3">
          <div className="mx-auto flex w-full max-w-[720px] flex-col">
            {listed &&
              (listed.length > 0 ? (
                <ul className="-mx-2 divide-y">
                  {listed.map(({ room, thread }) => (
                    <ThreadRow key={thread.message.id} room={room} thread={thread} meId={me.id} />
                  ))}
                </ul>
              ) : (
                <p className="text-[15px] leading-[22px] text-muted-foreground">
                  No threads yet. A thread shows here once someone replies to a message you wrote, or in a thread you replied in or were mentioned in.
                </p>
              ))}
          </div>
        </div>
      </MainContent>
    </>
  );
}

/** How many new replies a thread has, as its row's pill says it and screen readers hear it. */
export const newRepliesLabel = (count: number) => (count === 1 ? "1 new reply" : `${count} new replies`);

/**
 * A thread, as a row: its room's tile and name, who wrote its message, the start of the message, then
 * the faces of who replied last, how many replies it has and when the newest came. Bold, with how many
 * replies are new on a badge pill at its end, while some are. The row goes to the thread.
 */
function ThreadRow({ room, thread, meId }: Listed & { meId: UserId }) {
  const name = roomName(room, meId, useNameOf());
  const { message, unread } = thread;
  const summary = message.thread;
  const latest = summary && new Date(summary.latestAt);
  const text = message.deleted ? "This message was deleted." : message.plainText;
  return (
    <li>
      <PageLink href={threadPath(room.id, message.id)} className="flex items-start gap-3 px-2 py-3 no-underline hover:bg-hover">
        <RoomTile room={room} meId={meId} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <strong className={cn("min-w-0 truncate text-[15px] leading-[22px] text-foreground", unread > 0 ? "font-[750]" : "font-semibold")}>{name}</strong>
            {unread > 0 && (
              <span className="ml-auto inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-badge px-[6px] text-[11px] leading-none font-semibold whitespace-nowrap text-badge-foreground">
                {newRepliesLabel(unread)}
              </span>
            )}
          </span>
          <span className={cn("line-clamp-2 text-[14px] leading-5 wrap-anywhere text-message-ink", message.deleted && "text-muted-foreground italic")}>
            <span className="font-semibold">{message.creator.name}: </span>
            {text}
          </span>
          {summary && latest && (
            <span className="mt-1.5 flex items-center gap-2 text-[13px] leading-[18px] text-message-muted">
              <span aria-hidden className="flex flex-none gap-1">
                {summary.people.map((person) => (
                  <UserAvatar key={person.id} user={person} square className="block size-5 rounded-[4px]" />
                ))}
              </span>
              <span className="flex-none font-semibold text-link">{repliesLabel(summary.count)}</span>
              <span className="min-w-0 truncate">
                Last reply{" "}
                <time dateTime={summary.latestAt} title={dateTimeLabel(latest)}>
                  {lastReplyLabel(latest).long}
                </time>
              </span>
            </span>
          )}
        </span>
      </PageLink>
    </li>
  );
}
