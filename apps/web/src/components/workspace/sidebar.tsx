import { useContext, useId, useMemo, type MouseEvent, type ReactNode } from "react";
import type { Favorites, LiveHuddle, Me, RoomId, Section, SidebarRoom, SidebarSection, UserId } from "@ember/protocol";
import { ChatPlusIn, Headset, MessageText, NavArrowDown, NavArrowRight, StarSolid } from "@/components/icons/iconoir";
import { RoomIcon } from "@/components/icons/room-icon";
import { PageLink } from "@/components/page-link";
import { useAccount } from "@/hooks/use-account";
import { PeopleContext, useNameOf, usePausedUntil, usePresenceOf, type Presence } from "@/hooks/use-directory";
import { useFoldedSections } from "@/hooks/use-folded-sections";
import { HUDDLES_PATH, NEW_DIRECT_PATH, roomPath, THREADS_PATH } from "@/hooks/use-route";
import { useStarOrder } from "@/hooks/use-star-order";
import { membersShown } from "@/lib/directs";
import { huddlesGoingOn } from "@/lib/huddle-list";
import { inItsHuddle } from "@/lib/huddle-people";
import { isMuted } from "@/lib/involvement";
import { apart, inDirectOrder, inSections, inSidebarOrder, isQuietWelcome, markedUnread, type DirectSidebarRoom, type SharedSidebarRoom } from "@/lib/room-list";
import { cn } from "@/lib/utils";
import { AgentBadge, useIsWithAgent } from "./agent-badge";
import { NavigationIcon } from "./navigation-icon";
import { opensNewDirect } from "./new-direct-dialog";
import { PausedMark } from "./paused-mark";
import { OpenSearchContext } from "./search-box";
import { UserAvatar } from "./user-avatar";

/** A row of the list, a room's or a DM's: 28px tall, with 15px words, one under another, as Slack's are, and 44px for fingers. */
const ROW =
  "flex min-h-7 items-center gap-2.5 rounded-sm px-[9px] py-[3px] text-[15px] leading-[22px] text-foreground no-underline touch:min-h-11 hover:bg-hover aria-[current=page]:bg-hover aria-[current=page]:font-semibold";

/** A muted row's name, dimmed, as Slack dims a muted channel's, but under the pointer and while it's open. */
const MUTED = "text-muted-foreground hover:text-foreground aria-[current=page]:text-foreground";

/** A muted DM's avatars, dimmed as its name is. */
const MUTED_FACES = "opacity-50 group-hover:opacity-100 group-aria-[current=page]:opacity-100";

/**
 * The search field atop the conversations in the drawer, at 900px and below, where there's no top bar,
 * as Slack's phone app starts Home with its own. It opens the search box for everything.
 */
function DrawerSearchField({ workspaceName }: { workspaceName: string }) {
  const openSearch = useContext(OpenSearchContext);
  return (
    <button
      type="button"
      onClick={(event) => openSearch({ opener: event.currentTarget })}
      className="flex min-h-11 w-full shrink-0 cursor-text items-center gap-2 rounded-[10px] border bg-field px-3 text-start text-base text-muted-foreground md:hidden"
    >
      <NavigationIcon slot="search" size={18} className="size-[18px] shrink-0" />
      <span className="truncate">Search {workspaceName}</span>
    </button>
  );
}

/** How many avatars a group DM's row shows. */
const MAX_FACES = 4;

/** How many of the people in a huddle its room's row shows the faces of. */
const MAX_HUDDLE_FACES = 2;

interface Props {
  /** The workspace's name, which heads the list. */
  workspaceName: string;
  /** Who the sidebar is for, whose DMs name the others in them. */
  meId: UserId;
  /** Someone's rooms and DMs, in the order they were put in them, which the rooms neither starred nor ranked keep. */
  rooms: SidebarRoom[];
  /** Whether their list has come, before which nothing says there's nothing in it. */
  loaded: boolean;
  /** The rooms they've starred, whose rows come first, end with a star, and can be moved among themselves. */
  favorites: Favorites;
  /** The rooms the workspace's shared order ranks, which come next, in its order. */
  sharedOrder: RoomId[];
  /** The sections, in order, whose rooms come after the rest, under their names. */
  sections: SidebarSection[];
  /** The huddles going on in their rooms, by room, whose rows say who's in them. */
  huddles: Record<RoomId, LiveHuddle>;
  /** Whether the Huddles page is the one showing, which Huddles, over the rooms, goes to. */
  onHuddles: boolean;
  /** How many followed threads have unread replies, which bolds Threads without a count pill. */
  unreadThreads?: number;
  /** How many unread replies across followed threads directly mention this person, shown on Threads' mention pill. */
  threadMentions?: number;
  /** Whether the Threads page is the one showing. */
  onThreads?: boolean;
  currentRoomId: string | null;
  /** Whether Activity is on, which shows only the rows marked unread. */
  unreadOnly: boolean;
  /** How many AI agents they can ask, which Available Agents says, under the DMs, while there are any. */
  agents: number;
  /** Whether Available Agents is open. */
  agentsOpen: boolean;
  onSelect: (roomId: string) => void;
  /** Opens New direct message, which the DMs heading's link does in place, from the link that opened it. */
  onNewDirect: (opener: HTMLElement) => void;
  /** Opens Available Agents, from the row that says how many there are. */
  onOpenAgents: (opener: HTMLElement) => void;
  /** Called with this person's stars as the server answers them, once a new order for them is saved. */
  onStarred: (favorites: Favorites) => void;
  /** Called with null when the session has expired. */
  onSessionChanged: (me: Me | null) => void;
}

/**
 * The conversation list: rooms, then DMs, under the workspace name, and under that in small type the
 * tagline an administrator gave it, if it has one. Threads comes over the rooms (and directly above
 * Huddles where huddles are on), as in Slack's sidebar: bold when any followed thread is unread, with a
 * mention pill only when an unread reply mentions you. Where huddles are on, Huddles goes to the Huddles
 * page, and counts the huddles going on in the rooms and DMs they haven't hidden. The starred rooms come
 * first, then the ones the shared order ranks, in its order, then the rest in the order they were put in
 * them, so a new room comes last, and a starred room's row ends with a star, with no grip, both as the
 * project's owner chose: held, the row can be dragged among the other starred rows, or moved with Alt and
 * an arrow (`useStarOrder`). The rooms in a section that aren't starred come after the others, in the same
 * order, set in under its name, which sits on a line across the sidebar, as the project's owner chose
 * (2026-11-20), with the arrow at its end that folds the section, leaving only its rooms marked unread
 * and the one open, and unfolds it again (`useFoldedSections`). The DMs follow, only the ones they're
 * in, as the project's owner chose, rather than Campfire's people to start one with too, latest active
 * first, and a DM's row shows who else is in it.
 * Someone who joins after them starts in a DM with them, as in Slack, which the project's owner chose
 * (2026-11-16), but the DMs that welcomed them as they joined show only once someone writes in one, or
 * while it's open or has a huddle going on. A DM with one other person shows whether they're active or
 * away, by a dot on their avatar. A room marked unread is bold with a dot at the end of its row, a DM with how many messages
 * have come since in place of the dot, and either with a huddle going on ends its row with who's in it.
 * A room or DM they've muted, turning its notifications off, is dimmed and never bold, as Slack shows a
 * muted channel, as the project's owner chose (2026-11-23), and is marked only by its count, of the
 * mentions of them in a room and of the messages in a DM (`markedUnread`).
 * With Activity on, only the unread rows show (Threads included while it has unreads), and with none it
 * says everything's read; with it off and nothing to list, it says it found nothing. Under them all,
 * Available Agents says how many AI agents this person can ask, and opens the list of them, as the
 * project's owner chose (2026-11-15), unless there are none, or Activity is on, which leaves Huddles out
 * too.
 */
export function Sidebar({
  workspaceName,
  meId,
  rooms,
  loaded,
  favorites,
  sharedOrder,
  sections,
  huddles,
  onHuddles,
  unreadThreads = 0,
  threadMentions = 0,
  onThreads = false,
  currentRoomId,
  unreadOnly,
  agents,
  agentsOpen,
  onSelect,
  onNewDirect,
  onOpenAgents,
  onStarred,
  onSessionChanged,
}: Props) {
  const { tagline, huddles: huddlesOn } = useAccount();
  const goingOn = useMemo(() => huddlesGoingOn(rooms, huddles).length, [rooms, huddles]);
  const { shared, directs } = useMemo(() => apart(unreadOnly ? rooms.filter((room) => markedUnread(room, currentRoomId)) : rooms), [rooms, unreadOnly, currentRoomId]);
  const shown = useMemo(() => new Set(shared.map((room) => room.id)), [shared]);
  const nameOf = (roomId: RoomId) => {
    const room = rooms.find((r) => r.id === roomId);
    return room && room.kind !== "direct" ? room.name : "";
  };
  const { order, moving, status, listRef, scrollerRef, listProps } = useStarOrder({ favorites, shown, nameOf, onSaved: onStarred, onSessionChanged });
  const listed = useMemo(() => inSidebarOrder(shared, order, sharedOrder), [shared, order, sharedOrder]);
  const starred = useMemo(() => new Set(order), [order]);
  const grouped = useMemo(() => inSections(listed, sections, starred), [listed, sections, starred]);
  const { folded, fold } = useFoldedSections();
  const directsListed = useMemo(
    () => inDirectOrder(directs.filter((room) => room.id === currentRoomId || room.id in huddles || !isQuietWelcome(room, meId))),
    [directs, currentRoomId, huddles, meId],
  );
  const showThreads = !unreadOnly || unreadThreads > 0;
  const showHuddles = huddlesOn && !unreadOnly;
  const empty = loaded && listed.length === 0 && directsListed.length === 0 && (!unreadOnly || unreadThreads === 0);
  const helpId = useId();
  const unreadId = useId();
  const mutedId = useId();
  const huddleId = useId();
  const mentionsId = useId();
  // A row followed in place shows its room here, and one opened elsewhere, as in a new tab, leaves this page be.
  const select = (event: MouseEvent, roomId: RoomId) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    onSelect(roomId);
  };
  /** A room's row, set in under its section's name by `className` when it's in one. */
  const roomRow = (room: SharedSidebarRoom, className?: string) => {
    const unread = markedUnread(room, currentRoomId);
    const mentions = unread ? room.mentionCount : undefined;
    const muted = isMuted(room);
    const star = starred.has(room.id);
    const huddle = huddles[room.id];
    // The words for who's in the room's huddle and for how many mentions it has, which come with their marks.
    const [inHuddleId, mentionsWordsId] = [`${huddleId}-${room.id}`, `${mentionsId}-${room.id}`];
    return (
      <a
        key={room.id}
        data-room-id={room.id}
        data-item
        href={roomPath(room.id)}
        draggable={false}
        aria-current={room.id === currentRoomId ? "page" : undefined}
        // Every row says how the stars are reordered, a marked one says it's unread, which the eye sees
        // by its weight and dot, and how many mentions it has, which the eye sees by its count, one
        // with a huddle says who's in it, which the eye sees by its mark, and a muted one says so, which
        // the eye sees as it's dimmed.
        aria-describedby={[huddle && inHuddleId, unread && unreadId, mentions !== undefined && mentionsWordsId, muted && mutedId, helpId].filter(Boolean).join(" ")}
        aria-keyshortcuts={star ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
        onClick={(event) => select(event, room.id)}
        className={cn(
          ROW,
          "[-webkit-touch-callout:none]",
          className,
          muted ? MUTED : unread && "font-[650]",
          star && "cursor-grab",
          room.id === moving && "relative z-[1] cursor-grabbing bg-background! shadow-[0_4px_14px_var(--color-drag-shadow)] outline outline-muted-foreground",
        )}
      >
        <RoomIcon icon={room.icon} size={19} className="w-[18px] shrink-0 text-center text-[22px] leading-none text-muted-foreground" />
        <span className="truncate">{room.name}</span>
        {/* The huddle's mark, the dot or the count of mentions, and the star sit together at the row's end,
            pushed there by one auto margin. The star's muted at 65%. */}
        {huddle && <HuddleMark huddle={huddle} meId={meId} wordsId={inHuddleId} className="ml-auto" />}
        {mentions !== undefined ? (
          <MentionCount count={mentions} wordsId={mentionsWordsId} className={cn(!huddle && "ml-auto")} />
        ) : (
          unread && <span aria-hidden="true" className={cn("size-[7px] shrink-0 rounded-full bg-negative", !huddle && "ml-auto")} />
        )}
        {star && <StarSolid aria-label="Favorite" className={cn("size-3.5 shrink-0 text-muted-foreground/65", !huddle && !unread && "ml-auto")} />}
      </a>
    );
  };
  return (
    <div ref={scrollerRef} data-on-frame className="flex h-full flex-col gap-3.5 overflow-y-auto overflow-x-hidden bg-surface px-2 pt-2.5 pb-[max(20px,env(safe-area-inset-bottom))] md:no-top-bar:pt-5 [scrollbar-gutter:stable] max-md:gap-4 max-md:px-2.5 max-md:pt-4 max-md:pb-[max(16px,env(safe-area-inset-bottom))]">
      {/* The workspace's heading, as an hgroup, HTML's element for a heading and its tagline, the name 16px in
          and level with the rail's logo, as Slack's is, its tagline under it. At 900px and below the drawer's
          close button sits at the end of the name's row, and the tagline keeps clear of it too. A long name wraps rather than running under the sidebar's edge, and so does a tagline in a
          narrower sidebar or wider letters than its length allows for. */}
      <hgroup className="px-2 max-md:pr-10">
        <h2 className="flex min-h-7 items-center gap-2 text-[18px] leading-6 font-extrabold wrap-anywhere">{workspaceName}</h2>
        {tagline && <p className="text-[13px] leading-[18px] text-muted-foreground wrap-anywhere">{tagline}</p>}
      </hgroup>
      <DrawerSearchField workspaceName={workspaceName} />

      {(showThreads || showHuddles) && (
        <div className="flex flex-col">
          {showThreads && <ThreadsRow current={onThreads} unread={unreadThreads} mentions={threadMentions} />}
          {showHuddles && <HuddlesRow current={onHuddles} goingOn={goingOn} />}
        </div>
      )}

      <section aria-label="Rooms" className="flex flex-col">
        <p id={helpId} className="sr-only">
          Hold a starred room to drag it, or press Alt and the up or down arrow to reorder your favorites. Other rooms follow the workspace order.
        </p>
        <span id={unreadId} hidden>
          Unread
        </span>
        <span id={mutedId} hidden>
          Muted
        </span>
        <div ref={listRef} {...listProps} className={cn("flex flex-col", moving && "select-none")}>
          {grouped.loose.map((room) => roomRow(room))}
          {grouped.sections.map(({ section, rooms }) => {
            const isFolded = folded.has(section.id);
            // Folded, it shows only the rooms marked unread, and the one open.
            const shownRooms = isFolded ? rooms.filter((room) => room.id === currentRoomId || markedUnread(room, currentRoomId)) : rooms;
            return (
              <SectionRooms key={section.id} section={section} folded={isFolded} onFold={() => fold(section.id, !isFolded)}>
                {shownRooms.map((room) => roomRow(room, "ml-3"))}
              </SectionRooms>
            );
          })}
        </div>
        {/* Moves are told to screen readers, and a save that fails is shown. */}
        <p role="status" className={status?.error ? "mx-[9px] my-1 text-xs leading-normal text-negative wrap-anywhere" : "sr-only"}>
          {status?.message}
        </p>
      </section>

      <section aria-labelledby="directs-heading" className="flex flex-col">
        <div className="mb-2 flex items-center gap-2 px-[9px] text-xs font-medium text-muted-foreground">
          <h3 id="directs-heading">DMs</h3>
          <a
            href={NEW_DIRECT_PATH}
            title="New direct message"
            aria-label="New direct message"
            onClick={opensNewDirect(onNewDirect)}
            className="ml-auto flex size-7 items-center justify-center rounded-lg text-foreground hover:bg-hover touch:size-11"
          >
            <ChatPlusIn className="size-[15px]" />
          </a>
        </div>
        {directsListed.map((room) => (
          <DirectRow
            key={room.id}
            room={room}
            meId={meId}
            current={room.id === currentRoomId}
            unreadId={markedUnread(room, currentRoomId) ? unreadId : null}
            mutedId={isMuted(room) ? mutedId : null}
            huddle={huddles[room.id]}
            onClick={(event) => select(event, room.id)}
          />
        ))}
      </section>
      {empty && (
        <p className="px-[9px] text-[13px] text-muted-foreground">{unreadOnly ? "You’re all caught up. No unread conversations." : "No conversations found."}</p>
      )}
      {agents > 0 && !unreadOnly && <AgentsRow count={agents} open={agentsOpen} onOpen={onOpenAgents} />}
    </div>
  );
}

interface SectionRoomsProps {
  section: Section;
  folded: boolean;
  onFold: () => void;
  /** The rows of its rooms that show. */
  children: ReactNode;
}

/**
 * A section's rooms, under its name: in small capitals at the start of a line across the sidebar, as a
 * heading whose button, the whole line, folds the section with the arrow at its end, which points down
 * while it's open and sideways once it's folded.
 */
function SectionRooms({ section, folded, onFold, children }: SectionRoomsProps) {
  const nameId = useId();
  return (
    <div role="group" aria-labelledby={nameId} className="mt-3 flex flex-col first:mt-0">
      <h3>
        <button
          type="button"
          aria-expanded={!folded}
          onClick={onFold}
          className="group flex min-h-7 w-full cursor-pointer items-center gap-2.5 rounded-lg px-[9px] text-start text-[11px] leading-4 font-semibold tracking-[0.07em] text-muted-foreground uppercase touch:min-h-11 hover:text-foreground"
        >
          <span id={nameId} className="min-w-0 truncate">
            {section.name}
          </span>
          <span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border" />
          <NavArrowDown aria-hidden="true" className={cn("size-[15px] shrink-0 transition-transform motion-reduce:transition-none", folded && "-rotate-90")} />
        </button>
      </h3>
      {children}
    </div>
  );
}

/**
 * Threads: a row as a room's is, with the speech bubble, which goes to the Threads page. Bold with a red
 * unread dot while any followed thread has an unread reply, and a mention badge pill instead of the dot
 * when an unread reply mentions you.
 */
function ThreadsRow({ current, unread, mentions }: { current: boolean; unread: number; mentions: number }) {
  const hasUnread = unread > 0 || mentions > 0;
  const label = mentions > 0 ? `Threads, ${mentions === 1 ? "1 mention" : `${mentions} mentions`}` : hasUnread ? "Threads, unread" : undefined;
  return (
    <PageLink
      href={THREADS_PATH}
      data-item
      aria-current={current ? "page" : undefined}
      aria-label={label}
      className={cn(ROW, hasUnread && "font-[650]")}
    >
      <MessageText className="w-[18px] shrink-0 text-muted-foreground" />
      <span className="truncate">Threads</span>
      {mentions > 0 ? (
        <span aria-hidden="true" className={cn(COUNT, "ml-auto bg-mention text-mention-foreground")}>
          {shownCount(mentions)}
        </span>
      ) : (
        hasUnread && <span aria-hidden="true" className="ml-auto size-[7px] shrink-0 rounded-full bg-negative" />
      )}
    </PageLink>
  );
}

/**
 * Huddles: a row as a room's is, with the headphones, which goes to the Huddles page, and ends with how
 * many huddles are going on, on green, as a DM's unread messages are counted, while any are.
 */
function HuddlesRow({ current, goingOn }: { current: boolean; goingOn: number }) {
  return (
    <PageLink
      href={HUDDLES_PATH}
      data-item
      aria-current={current ? "page" : undefined}
      // Named in one piece with its count, which is hidden, since a number alone says nothing of what it counts.
      aria-label={goingOn > 0 ? `Huddles, ${goingOn} happening now` : undefined}
      className={ROW}
    >
      <Headset className="w-[18px] shrink-0 text-muted-foreground" />
      <span className="truncate">Huddles</span>
      {goingOn > 0 && (
        <span
          aria-hidden="true"
          className="ml-auto inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-positive px-[5px] text-[11px] leading-none font-semibold tabular-nums text-white"
        >
          {goingOn > 99 ? "99+" : goingOn}
        </span>
      )}
    </PageLink>
  );
}

/**
 * Available Agents: a heading, as the DMs' is, that's a button, with how many AI agents this person can
 * ask on a pill, as the Agent badge's is, and an arrow, since it opens the list of them.
 */
function AgentsRow({ count, open, onOpen }: { count: number; open: boolean; onOpen: (opener: HTMLElement) => void }) {
  return (
    <section aria-label="Agents" className="flex flex-col">
      <button
        type="button"
        // Named in one piece, since a browser reads a space between the parts of a row laid out as this one is.
        aria-label={`Available Agents, ${count} to ask`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(event) => onOpen(event.currentTarget)}
        className="flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-sm px-[9px] text-start text-xs font-medium text-muted-foreground touch:min-h-11 hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground"
      >
        <span>Available Agents</span>
        <span aria-hidden="true" className="grid h-[18px] min-w-[18px] place-items-center rounded-full bg-foreground/8 px-1.5 text-[11px] leading-none font-semibold tabular-nums text-message-muted">
          {count}
        </span>
        <NavArrowRight className="ml-auto size-[15px]" />
      </button>
    </section>
  );
}

interface HuddleMarkProps {
  huddle: LiveHuddle;
  /** Who the sidebar is for, whom the words call you. */
  meId: UserId;
  /** The id of the words that say who's in the huddle, for the row to be described by. */
  wordsId: string;
  className?: string;
}

/**
 * What a room's row, or a DM's, ends with while a huddle is going on in it, as Slack's does: the faces
 * of the first two people in it, the headphones and how many are in it, in green. Hovering it says who
 * they are, in the words that follow it, hidden, for the row to say to screen readers, which the mark is
 * hidden from.
 */
function HuddleMark({ huddle, meId, wordsId, className }: HuddleMarkProps) {
  const people = useContext(PeopleContext);
  const faces = huddle.userIds.flatMap((userId) => people.get(userId) ?? []).slice(0, MAX_HUDDLE_FACES);
  const others = huddle.userIds.filter((userId) => userId !== meId);
  const who = inItsHuddle(others.flatMap((userId) => people.get(userId)?.name ?? []), others.length, others.length < huddle.userIds.length);
  return (
    <>
      <span aria-hidden="true" title={who} className={cn("flex shrink-0 items-center gap-1 text-xs font-medium text-positive", className)}>
        {/* Each ringed in the sidebar's color, which parts it from the face it overlaps. */}
        <span className="flex -space-x-1">
          {faces.map((person) => (
            <UserAvatar key={person.id} user={person} className="size-4 ring-1 ring-surface" />
          ))}
        </span>
        <Headset className="size-3.5" />
        <span className="tabular-nums">{huddle.userIds.length}</span>
      </span>
      <span id={wordsId} hidden>
        {who}
      </span>
    </>
  );
}

interface DirectRowProps {
  room: DirectSidebarRoom;
  meId: UserId;
  /** Whether it's the DM the tab shows. */
  current: boolean;
  /** The element saying the DM is unread, when it's marked so, or null. */
  unreadId: string | null;
  /** The element saying the DM is muted, when it is, or null. */
  mutedId: string | null;
  /** The huddle going on in it, if one is. */
  huddle: LiveHuddle | undefined;
  onClick: (event: MouseEvent) => void;
}

/**
 * A DM's row: the avatar of the one other person in it, with whether they're active or away, and a
 * half-moon for the dot while they've paused their notifications, or of up to four in a group, at 20px or
 * 12px each, which keeps the row 28px tall as a room's is, or 24px or 14px for fingers, then their names,
 * or yours in a DM with yourself, and the agent badge in a DM with an AI agent alone. It ends with who's in
 * its huddle while one is going on, as a room's does, and one marked unread with how many messages it
 * counts, or a dot for one the server didn't count. Muted, it's dimmed, its avatars too, and never bold, as
 * a room's row is. Its presence, pause, count and being muted are said to screen readers too.
 */
function DirectRow({ room, meId, current, unreadId, mutedId, huddle, onClick }: DirectRowProps) {
  const nameOf = useNameOf();
  const isWithAgent = useIsWithAgent();
  const presenceOf = usePresenceOf();
  const wordsId = useId();
  const members = membersShown(room, meId);
  // An AI agent has no presence, though @ember's isn't listed as a bot until the directory has loaded.
  const alone = members.length === 1 && !isWithAgent(room) ? members[0]! : undefined;
  const presence = alone ? presenceOf(alone) : null;
  const paused = usePausedUntil(alone?.id) !== null;
  const presenceWords = presenceWordsOf(presence, paused);
  const count = unreadId ? room.unreadCount : undefined;
  // The words for its presence, who's in its huddle, and its count, which come with its mark.
  const [presenceId, inHuddleId, countId] = [`${wordsId}-presence`, `${wordsId}-huddle`, `${wordsId}-count`];
  const described = [presenceWords && presenceId, huddle && inHuddleId, count === undefined ? unreadId : countId, mutedId].filter(Boolean).join(" ");
  return (
    <>
      <a
        href={roomPath(room.id)}
        data-item
        aria-current={current ? "page" : undefined}
        aria-describedby={described || undefined}
        onClick={onClick}
        className={cn(ROW, "group", mutedId ? MUTED : unreadId && "font-[650]")}
      >
        {members.length > 1 ? (
          // Campfire's `.avatar__group` (avatars.css): two to a row, centered on the 20px a single avatar takes,
          // each round at its full size, as columns sized to them keep it.
          <span aria-hidden="true" className={cn("grid size-5 shrink-0 grid-cols-[repeat(2,min-content)] grid-rows-[min-content] place-content-center gap-px touch:size-6", mutedId && MUTED_FACES)}>
            {members.slice(0, MAX_FACES).map((member) => (
              <UserAvatar key={member.id} user={member} className="size-3 max-w-none touch:size-3.5" />
            ))}
          </span>
        ) : (
          members.map((member) => (
            <span key={member.id} className={cn("relative flex shrink-0", mutedId && MUTED_FACES)}>
              <UserAvatar user={member} className="size-5 touch:size-6" />
              {paused ? (
                <PausedMark
                  presence={presence}
                  className="-right-1 -bottom-1 size-3 ring-2 ring-surface group-hover:ring-hover group-aria-[current=page]:ring-hover touch:size-3.5"
                />
              ) : (
                presence && <PresenceDot presence={presence} />
              )}
            </span>
          ))
        )}
        {/* The space after the hidden words starts the visible line, where it doesn't show. */}
        <span className="min-w-0 flex-1 truncate">
          <span className="sr-only">Direct message with</span> {members.map((member) => `${nameOf(member)}${member.id === meId ? " (you)" : ""}`).join(", ")}
          {isWithAgent(room) && <AgentBadge className="ms-0.5" />}
        </span>
        {huddle && <HuddleMark huddle={huddle} meId={meId} wordsId={inHuddleId} />}
        {count !== undefined ? <UnreadCount count={count} /> : unreadId && <span aria-hidden="true" className="size-[7px] shrink-0 rounded-full bg-negative" />}
      </a>
      {/* Outside the row, so they're no part of its text. */}
      {presenceWords && (
        <span id={presenceId} hidden>
          {presenceWords}
        </span>
      )}
      {count !== undefined && (
        <span id={countId} hidden>
          {count === 1 ? "1 unread message" : `${count} unread messages`}
        </span>
      )}
    </>
  );
}

/** What a DM's row and a person's card say of someone's presence, and of their pause, as its dot or half-moon shows them. */
export function presenceWordsOf(presence: Presence | null, paused: boolean): string | null {
  const words = presence && (presence === "active" ? "Active" : "Away");
  if (!paused) return words;
  return words ? `${words}, notifications paused` : "Notifications paused";
}

/**
 * Someone's presence at the corner of their avatar, as Slack marks it: a green dot while they're active
 * and a ring while they're away, each edged in the row's color, which parts it from the avatar.
 */
function PresenceDot({ presence }: { presence: Presence }) {
  return (
    <span
      aria-hidden="true"
      data-presence={presence}
      className={cn(
        "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-surface group-hover:ring-hover group-aria-[current=page]:ring-hover touch:size-2.5",
        presence === "active" ? "bg-positive" : "border-[1.5px] border-muted-foreground bg-surface group-hover:bg-hover group-aria-[current=page]:bg-hover",
      )}
    />
  );
}

/** A count at a row's end, on a pill, past 99 as 99+. */
const COUNT = "inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-[5px] text-[11px] leading-none font-semibold tabular-nums";
const shownCount = (count: number) => (count > 99 ? "99+" : count);

/** How many messages have come in a DM since it was marked unread, on a pill in the theme's badge colors, as the rail's Activity counts. */
function UnreadCount({ count }: { count: number }) {
  return (
    <span aria-hidden="true" className={cn(COUNT, "bg-badge text-badge-foreground")}>
      {shownCount(count)}
    </span>
  );
}

/**
 * How many of the messages that marked a room unread mention you, by name or as @channel, @here and
 * @everyone do, in place of its dot, as Slack's badge counts them: shaped as a DM's count, in the mention
 * color their messages are tinted with, with its words, `wordsId`, for screen readers.
 */
function MentionCount({ count, wordsId, className }: { count: number; wordsId: string; className?: string }) {
  return (
    <>
      <span aria-hidden="true" className={cn(COUNT, "bg-mention text-mention-foreground", className)}>
        {shownCount(count)}
      </span>
      <span id={wordsId} hidden>
        {count === 1 ? "1 mention" : `${count} mentions`}
      </span>
    </>
  );
}
