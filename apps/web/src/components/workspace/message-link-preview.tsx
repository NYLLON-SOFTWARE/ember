import { useContext, useEffect, useRef, useState } from "react";
import type { MessagePreview, RoomId } from "@ember/protocol";
import { PageLink } from "@/components/page-link";
import { PeopleContext } from "@/hooks/use-directory";
import { useNearView } from "@/hooks/use-near-view";
import { permalinkOf } from "@/hooks/use-route";
import { ApiError, isSignedOut, messagePreview } from "@/lib/api";
import { dateTimeLabel, timeLabel } from "@/lib/messages";
import { cn } from "@/lib/utils";
import { UserAvatar } from "./user-avatar";

/** Quotes already read this tab for `reader`, by room and message, including a message that isn't there. */
const cached = new Map<string, MessagePreview | null>();
/** A read still on its way, so two messages quoting the same one ask once. */
const inflight = new Map<string, Promise<MessagePreview | null>>();
/** Who the quotes were read for. Someone else signing in, here or in another tab, starts without them. */
let reader: string | null = null;
/** Goes up each time the quotes are forgotten, so a read asked for before then isn't kept. */
let generation = 0;

const keyOf = (roomId: RoomId, messageId: string) => `${roomId}\n${messageId}`;

/** Forgets quotes this tab has read, and any read still on its way. */
export function clearMessagePreviewCache(): void {
  cached.clear();
  inflight.clear();
  reader = null;
  generation++;
}

/**
 * Quotes are read as `id` from now on. The workspace says so as it shows for whoever's signed in, so a
 * quote one person could read never shows to the next, who may not be in its room.
 */
export function readMessagePreviewsAs(id: string): void {
  if (reader === id) return;
  clearMessagePreviewCache();
  reader = id;
}

/**
 * The quote of message `messageId` in room `roomId`, read once per tab. A message that isn't there stays
 * absent. A session that's ended, or a request that fails, is asked again next time: the sidebar notices
 * a session ending, and a failed read can succeed once the tab loads again.
 */
function readPreview(roomId: RoomId, messageId: string): Promise<MessagePreview | null> {
  const key = keyOf(roomId, messageId);
  const known = cached.get(key);
  if (known !== undefined) return Promise.resolve(known);
  const pending = inflight.get(key);
  if (pending) return pending;
  const asked = generation;
  const reading = messagePreview(roomId, messageId)
    .then((preview) => {
      if (asked !== generation) return null;
      cached.set(key, preview);
      return preview;
    })
    .catch((error: unknown) => {
      if (asked !== generation) return null;
      if (error instanceof ApiError && error.status === 404) {
        cached.set(key, null);
        return null;
      }
      if (isSignedOut(error)) return null;
      throw error;
    })
    .finally(() => {
      if (inflight.get(key) === reading) inflight.delete(key);
    });
  inflight.set(key, reading);
  return reading;
}

/**
 * A message quoted under a link to it, as Slack unfurls one: who wrote it, the room, when and the start
 * of what it says. The whole card opens the message. Nothing shows until it's read, nor when the reader
 * can't see it. It's read once it comes within 200px of the timeline's view, as a file's preview is, so a
 * long room asks only for the quotes someone scrolls to, and a quote this tab has read shows at once.
 */
export function MessageLinkPreview({ roomId, messageId }: { roomId: RoomId; messageId: string }) {
  const people = useContext(PeopleContext);
  const [preview, setPreview] = useState<MessagePreview | null | undefined>(() => cached.get(keyOf(roomId, messageId)));
  const placeholder = useRef<HTMLSpanElement>(null);
  const near = useNearView(placeholder, preview === undefined);
  useEffect(() => {
    const known = cached.get(keyOf(roomId, messageId));
    if (known !== undefined) {
      setPreview(known);
      return;
    }
    setPreview(undefined);
    if (!near) return;
    let cancelled = false;
    readPreview(roomId, messageId).then(
      (quote) => {
        if (!cancelled) setPreview(quote);
      },
      () => {
        if (!cancelled) setPreview(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [roomId, messageId, near]);
  // Something with a place in the timeline to watch for coming near the view, which shows nothing.
  if (preview === undefined) return <span ref={placeholder} aria-hidden className="block" />;
  if (!preview) return null;
  const listed = people.get(preview.author.id);
  const when = new Date(preview.createdAt);
  return (
    <PageLink
      href={permalinkOf({ roomId, id: messageId, parentId: preview.threadParentId })}
      className={cn(
        "mt-2 flex w-[min(100%,520px)] max-w-full gap-2 rounded-lg border border-message-border border-s-4 border-s-message-muted bg-background px-2 py-1.5 no-underline",
        "hover:bg-hover focus-visible:bg-hover",
      )}
    >
      <UserAvatar user={{ ...preview.author, avatarUrl: preview.avatarUrl }} square className="size-9" />
      <span className="min-w-0">
        <span className="flex min-w-0 items-baseline gap-2">
          <strong className="truncate font-bold text-message-ink">{listed?.name || preview.author.name}</strong>
          <time dateTime={preview.createdAt} title={dateTimeLabel(when)} className="shrink-0 text-xs leading-[18px] whitespace-nowrap text-message-muted">
            {timeLabel(when)}
          </time>
        </span>
        <span className="block truncate text-[13px] leading-[18px] text-message-muted">{preview.roomName}</span>
        {preview.text !== "" && <span className="mt-0.5 line-clamp-4 block text-[13px] leading-[18px] whitespace-pre-line text-message-ink">{preview.text}</span>}
      </span>
    </PageLink>
  );
}
