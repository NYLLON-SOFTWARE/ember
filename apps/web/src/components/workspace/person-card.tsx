import { useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { websiteLabelOf, type DirectoryUser, type DirectRoom, type Me, type Room, type RoomId, type User, type UserId } from "@ember/protocol";
import { ChatLines, EditPencil, HalfMoon, Headset, NavArrowDown } from "@/components/icons/iconoir";
import { PageLink } from "@/components/page-link";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { useAccount } from "@/hooks/use-account";
import { BlockingContext } from "@/hooks/use-blocking";
import { PeopleContext, useNameOf, usePausedUntil, usePresenceOf } from "@/hooks/use-directory";
import { useHuddle } from "@/hooks/use-huddle";
import { PersonCardsContext, type PersonCards } from "@/hooks/use-person-card";
import { leave, pageMark, personPath, PROFILE_PATH, useVisit } from "@/hooks/use-route";
import { adminsOnlyAsk, canAsk } from "@/lib/agents";
import { leaveHuddle } from "@/lib/huddle-store";
import { safeAreaBoundary } from "@/lib/safe-area";
import { cn } from "@/lib/utils";
import { AgentBadge, isAgent } from "./agent-badge";
import { HuddlesContext, joinsNoHuddle, type Huddles } from "./huddle-button";
import { presenceWordsOf } from "./sidebar";
import { UserAvatar } from "./user-avatar";

/** How long a mouse rests on someone's name or avatar before their card opens, as Slack's does. */
export const OPEN_AFTER_MS = 350;
/** How long a card stays once the mouse has left it and what it opened from, as Slack's does. */
export const CLOSE_AFTER_MS = 250;

/** A card that's open. */
interface Shown {
  user: User;
  /** What it opened from, which it's placed under. */
  anchor: HTMLElement;
  /** Whether it stays until it's closed: once it's tapped open, or pressed in, as its Huddle menu is opened. */
  pinned: boolean;
  /** Whether a tap opened it, which moves focus into it, and back once it closes. */
  tapped: boolean;
  /** The page it opened on, as `pageMark` marks it: going to another closes it. */
  mark: number;
}

/** What opens and closes the card, for what shows people and for the card itself. */
interface Opener extends PersonCards {
  /** The mouse came onto the card, which stays. */
  enter: () => void;
  /** The mouse left the card, which closes after a moment unless it's pinned. */
  exit: () => void;
  /** It was pressed in, so it stays until it's closed. */
  pin: () => void;
  /** Whether `target` is in what it opened from, where a press or focus doesn't close it, as a second tap there does. */
  isFrom: (target: EventTarget | null) => boolean;
  close: () => void;
  /** Stops waiting to open or close it, as the workspace goes. */
  stop: () => void;
}

/** Whether `target` is in `element`. */
const within = (element: HTMLElement | undefined, target: EventTarget | null) => target instanceof Node && element?.contains(target) === true;

/**
 * What focus goes back to once a card tapped open from `anchor` closes: the link it is, or the one in
 * it, as a mention's avatar is in the mention, which focus can't land on.
 */
const focusableAt = (anchor: HTMLElement) => (anchor.matches("a[href]") ? anchor : anchor.querySelector<HTMLElement>("a[href]"));

/**
 * Whether two things show someone together, one in the other, as a mention's avatar is, or in one
 * message, as its avatar and its author's name are, so that the card open from one stays where it is
 * for the other.
 */
function together(one: HTMLElement, other: HTMLElement): boolean {
  if (one.contains(other) || other.contains(one)) return true;
  const message = one.closest("article");
  return message !== null && message === other.closest("article");
}

/**
 * The card's opener, which keeps the card open as `current`, and shows it by `setShown`: a mouse resting
 * on someone opens their card there, unless it's open for them close by, and leaving them and the card
 * closes it, unless it's pinned, and a tap opens it at once, pinned.
 */
function opener(current: RefObject<Shown | null>, setShown: (shown: Shown | null) => void): Opener {
  let waiting: { user: User; anchor: HTMLElement; timer: ReturnType<typeof setTimeout> } | null = null;
  let closing: ReturnType<typeof setTimeout> | undefined;
  // The card open on the page shown: one opened on a page since left is closed.
  const open = () => (current.current?.mark === pageMark() ? current.current : null);
  const show = (shown: Shown | null) => {
    current.current = shown;
    setShown(shown);
  };
  const stopWaiting = () => {
    if (waiting) clearTimeout(waiting.timer);
    waiting = null;
  };
  const stay = () => clearTimeout(closing);
  const closeSoon = () => {
    stay();
    if (open()?.pinned === false) closing = setTimeout(() => show(null), CLOSE_AFTER_MS);
  };
  return {
    hover(user, anchor) {
      if (waiting?.user.id === user.id && together(waiting.anchor, anchor)) return;
      stopWaiting();
      const shown = open();
      if (shown?.user.id === user.id && together(shown.anchor, anchor)) return stay();
      const mark = pageMark();
      const timer = setTimeout(() => {
        waiting = null;
        if (!anchor.isConnected || pageMark() !== mark) return;
        stay();
        show({ user, anchor, pinned: false, tapped: false, mark });
      }, OPEN_AFTER_MS);
      waiting = { user, anchor, timer };
    },
    leave(to) {
      if (within(waiting?.anchor, to) || within(open()?.anchor, to)) return;
      stopWaiting();
      closeSoon();
    },
    tap(user, anchor) {
      stopWaiting();
      stay();
      show(open()?.anchor === anchor ? null : { user, anchor, pinned: true, tapped: true, mark: pageMark() });
    },
    click: stopWaiting,
    // Coming onto the card on its way from someone else's name doesn't open theirs.
    enter() {
      stopWaiting();
      stay();
    },
    exit: closeSoon,
    pin() {
      const shown = open();
      if (shown?.pinned === false) show({ ...shown, pinned: true });
    },
    isFrom: (target) => within(open()?.anchor, target),
    close() {
      stopWaiting();
      stay();
      show(null);
    },
    stop() {
      stopWaiting();
      stay();
    },
  };
}

interface Props {
  me: Me;
  /** The rooms the sidebar lists, among them the DM with someone, whose huddle their card joins. */
  rooms: readonly Room[] | null;
  /** Starts a DM with someone, or opens the one you have, and goes there, settling with whether it did. */
  onMessage: (person: User) => Promise<boolean>;
  /** Opens the preview of the huddle in the DM with someone, which starts it or joins it, starting the DM where there's none. */
  onHuddle: (person: User) => void;
  children: ReactNode;
}

/**
 * The workspace's card of someone, as Slack shows a person's profile from their name, which the names,
 * avatars and mentions of people in messages open (`usePersonCard`): one card, under whichever opened
 * it, or over it where there's no room below, that a mouse opens by resting on them and closes by
 * leaving them and the card, and a tap opens at once, as the link it's on would otherwise be followed.
 * It closes too as the page changes, as what it opened from goes out of sight, and on Escape, or a press
 * or focus outside it.
 */
export function PersonCardProvider({ me, rooms, onMessage, onHuddle, children }: Props) {
  const [shown, setShown] = useState<Shown | null>(null);
  const current = useRef<Shown | null>(null);
  const [cards] = useState(() => opener(current, setShown));
  const visit = useVisit();
  const open = shown?.mark === visit ? shown : null;
  const anchor = open?.anchor;
  const nameOf = useNameOf();

  useEffect(() => cards.stop, [cards]);
  // What a timeline scrolls away, or takes away, takes its card with it. A card left over it would
  // cover the messages that took its place, and one hidden would still take Escape from what's under it.
  useEffect(() => {
    if (!anchor) return;
    const sight = new IntersectionObserver((entries) => entries.some((entry) => !entry.isIntersecting) && cards.close());
    sight.observe(anchor);
    return () => sight.disconnect();
  }, [anchor, cards]);

  return (
    <PersonCardsContext value={cards}>
      {children}
      {/* A tapped card is modal, as a dialog on a phone is: a tap outside it only closes it, rather than
          pressing whatever is under the finger, which the card may cover. */}
      <Popover open={open !== null} onOpenChange={(opened) => opened || cards.close()} modal={open?.tapped === true}>
        {open && (
          <>
            <PopoverAnchor virtualRef={{ current: open.anchor }} />
            <PopoverContent
              aria-label={nameOf(open.user)}
              side="bottom"
              align="start"
              sideOffset={12}
              collisionPadding={8}
              // Inside the safe area, as menus open, clear of a phone's notch and home indicator.
              collisionBoundary={safeAreaBoundary()}
              // A mouse opens it without taking focus from where it is, as from the composer, and a tap moves
              // focus into it, as a dialog takes it, and back to what opened it as it closes.
              onOpenAutoFocus={(event) => open.tapped || event.preventDefault()}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                if (open.tapped && open.anchor.isConnected && document.activeElement === document.body) focusableAt(open.anchor)?.focus({ preventScroll: true });
              }}
              onInteractOutside={(event) => cards.isFrom(event.target) && event.preventDefault()}
              onPointerEnter={(event) => event.pointerType === "mouse" && cards.enter()}
              onPointerLeave={(event) => event.pointerType === "mouse" && cards.exit()}
              onPointerDown={cards.pin}
              // As tall as there's room for on its side, as on a phone on its side, scrolling past that.
              className="max-h-(--radix-popover-content-available-height) w-[340px] max-w-[calc(100vw-16px)] overflow-x-hidden overflow-y-auto rounded-[8px] border-0 p-0 shadow-[0_0_0_1px_var(--color-border),0_4px_12px_var(--color-dialog-shadow-faint)]"
            >
              {open.tapped && <Backdrop onTap={cards.close} />}
              <PersonCard
                user={open.user}
                me={me}
                rooms={rooms}
                onMessage={() => {
                  cards.close();
                  leave(() => onMessage(open.user));
                }}
                onHuddle={() => {
                  cards.close();
                  onHuddle(open.user);
                }}
                onLeaveHuddle={() => {
                  cards.close();
                  leaveHuddle();
                }}
              />
            </PopoverContent>
          </>
        )}
      </Popover>
    </PersonCardsContext>
  );
}

/**
 * What covers the page around a card a tap opened, as a dialog's backdrop does, so that a tap outside
 * the card lands on it and only closes the card. Under a modal popover, the page takes no taps, and
 * Safari sends no click for a tap there, which Radix waits for to close it. It's in the card's tree, so
 * Radix counts a press on it as one inside.
 */
function Backdrop({ onTap }: { onTap: () => void }) {
  return createPortal(<div aria-hidden="true" data-slot="person-card-backdrop" onClick={onTap} className="pointer-events-auto fixed inset-0 z-49" />, document.body);
}

/** A button of the card's, as Slack's are: 28px tall, or 44px for fingers, with 4px corners, an outline, and its icon before its bold label. */
const ACTION =
  "inline-flex h-7 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-[4px] border border-foreground/30 px-3 text-[13px] leading-none font-bold whitespace-nowrap text-message-ink hover:bg-foreground/6 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground data-[state=open]:bg-foreground/6 touch:h-11";

/** What a card says of someone under their name, muted. */
const NOTE = "mt-0.5 text-[13px] leading-[18px] text-message-muted";

interface CardProps {
  user: User;
  me: Me;
  rooms: readonly Room[] | null;
  onMessage: () => void;
  /** Opens the preview of the huddle in the DM with them, to start it or join it. */
  onHuddle: () => void;
  /** Leaves the huddle in the DM with them, which this tab is in. */
  onLeaveHuddle: () => void;
}

/**
 * Someone's card, laid out as Slack's is: their avatar at 72px and their name beside it, after Slack's
 * sizes, both linking to their page, with "(you)" on your own, the agent badge on an AI agent's, and
 * their presence, then whether they're an administrator, their bio, their website, which opens in a new
 * tab, and what keeps you from writing to them, where something does. Ember has one workspace, so the
 * card doesn't name it, as Slack's does. Under a rule are Message, which starts the DM with them or
 * opens the one you have, and Huddle, whose menu starts the huddle in it, joins the one going on or
 * leaves it, where huddles are on and they join them, as the room's header does, or, on your own, Edit
 * profile. Ember has no VIPs, so it has no VIP. Anyone who can't be written to, as their page offers no
 * DM, has none.
 */
function PersonCard({ user, me, rooms, onMessage, onHuddle, onLeaveHuddle }: CardProps) {
  const listed = useContext(PeopleContext).get(user.id);
  const person = listed ?? user;
  const { huddles: huddlesOn } = useAccount();
  const { live } = useContext(HuddlesContext);
  const blocked = useContext(BlockingContext).blocked.has(user.id);
  const mine = user.id === me.id;
  const note = mine ? null : noteOf(person, me, blocked);
  const bio = listed?.bio?.trim();
  const website = listed?.website;
  const page = personPath(user.id);
  const direct = rooms?.find((room): room is DirectRoom => isDirectWith(room, me.id, user.id));
  const huddleHere = useHuddle()?.roomId;
  return (
    <>
      <div className="flex gap-3 p-4">
        {/* The name links to the same page, so screen readers and Tab pass this one by. */}
        <PageLink href={page} tabIndex={-1} aria-hidden="true" className="shrink-0 self-start rounded-[12px] bg-background hover:not-active:brightness-70">
          <UserAvatar user={person} square className={cn("size-[72px] rounded-[12px]", listed && listed.status !== "active" && "opacity-50")} />
        </PageLink>
        <div className="min-w-0 flex-1 wrap-anywhere">
          {/* The name sits in a line of text, so a finger has the words around it to aim by, as in a message. */}
          <div className="text-[15px] leading-[22px] font-black text-message-ink">
            <PageLink href={page} className="no-underline hover:underline">
              {person.name}
            </PageLink>
            {mine && <span className="font-normal"> (you)</span>}
            {isAgent(person) && <AgentBadge className="ms-1 align-[1px]" />}
            <PresenceMark user={person} />
          </div>
          {listed?.role === "administrator" && <div className={NOTE}>Administrator</div>}
          {bio && <p className="mt-1 line-clamp-3 text-[13px] leading-[18px] text-message-ink">{bio}</p>}
          {website && (
            // On a line of its own, cut short where it's too long for the card, as a link in a line of text.
            <div className="mt-1 truncate text-[13px] leading-[18px]">
              <a href={website} target="_blank" rel="noopener" className="text-link hover:underline">
                {websiteLabelOf(website)}
              </a>
            </div>
          )}
          {note && <div className={NOTE}>{note}</div>}
        </div>
      </div>
      {(mine || note === null) && (
        <div className="px-4 pb-4">
          <div className="flex gap-2 border-t pt-3">
            {mine ? (
              <PageLink href={PROFILE_PATH} className={ACTION}>
                <EditPencil className="size-4 shrink-0" />
                Edit profile
              </PageLink>
            ) : (
              <>
                <button type="button" aria-label={`Message ${person.name}`} onClick={onMessage} className={ACTION}>
                  <ChatLines className="size-4 shrink-0" />
                  Message
                </button>
                {huddlesOn && !joinsNoHuddle(user, listed) && (
                  <HuddleMenu name={person.name} action={huddleActionIn(direct, huddleHere, live)} onPreview={onHuddle} onLeave={onLeaveHuddle} />
                )}
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}

/**
 * What the huddle in the DM with someone offers, as the room's headphones do: leaving it once this tab
 * is in it, joining it while others are, and otherwise starting it, in the DM there is or one started
 * for it.
 */
function huddleActionIn(direct: DirectRoom | undefined, huddleHere: RoomId | undefined, live: Huddles["live"]): HuddleAction {
  if (!direct) return "Start huddle";
  if (huddleHere === direct.id) return "Leave huddle";
  return (live[direct.id]?.userIds.length ?? 0) > 0 ? "Join huddle" : "Start huddle";
}

/** Whether a room is the DM between two people alone. */
const isDirectWith = (room: Room, meId: UserId, personId: UserId) =>
  room.kind === "direct" && room.members.length === 2 && room.members.some(({ id }) => id === meId) && room.members.some(({ id }) => id === personId);

/**
 * What a card says in place of its buttons, as someone's page offers no DM with them: that they're no
 * longer here, which administrators see of someone suspended as why, that they're banned, that you've
 * blocked them, or, of an AI agent kept for administrators, that only they can ask it. Null where
 * nothing keeps you from writing to them.
 */
function noteOf(person: User & Partial<DirectoryUser>, me: Me, blocked: boolean): string | null {
  const status = person.status ?? "active";
  if (status === "deactivated" || (status === "suspended" && !me.administrator)) return "No longer on this account";
  if (status === "banned") return "Banned";
  if (status === "suspended") return "Their Memberful membership has lapsed, so they can’t sign in";
  if (blocked) return "You’ve blocked them";
  if (!canAsk(person, me)) return adminsOnlyAsk(person.name);
  return null;
}

/**
 * Someone's presence after their name, as Slack's card shows it, sized as its icon: a green dot while
 * they're active and a ring while they're away, or the half-moon while they've paused their
 * notifications, green or muted as the dot would be, named for screen readers, and for a mouse. Bots
 * have none, nor has anyone until the workspace has said who's active.
 */
function PresenceMark({ user }: { user: User }) {
  const presence = usePresenceOf()(user);
  const paused = usePausedUntil(user.id) !== null;
  const words = presenceWordsOf(presence, paused);
  if (!words) return null;
  return (
    <span role="img" aria-label={words} title={words} className="ms-1 inline-grid size-5 place-items-center align-middle">
      {paused ? (
        <HalfMoon className={cn("size-4", presence === "active" ? "text-positive" : presence === "away" ? "text-muted-foreground" : "text-foreground")} />
      ) : (
        <span className={cn("size-2.5 rounded-full", presence === "active" ? "bg-positive" : "border-[1.5px] border-muted-foreground")} />
      )}
    </span>
  );
}

type HuddleAction = "Start huddle" | "Join huddle" | "Leave huddle";

/**
 * Huddle, with Slack's arrow, whose menu starts the huddle in the DM with someone, or joins the one
 * going on there, by its preview, or leaves it, as the room's headphones do.
 */
function HuddleMenu({ name, action, onPreview, onLeave }: { name: string; action: HuddleAction; onPreview: () => void; onLeave: () => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={`Huddle with ${name}`} className={ACTION}>
        <Headset className="size-4 shrink-0" />
        Huddle
        <NavArrowDown className="size-3.5 shrink-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={6} className="w-[210px] rounded-[12px] bg-background p-2 shadow-[0_8px_24px_var(--color-menu-shadow)]">
        <DropdownMenuItem onSelect={action === "Leave huddle" ? onLeave : onPreview} className="min-h-10 gap-2.5 rounded-[7px] p-2 text-[14px] text-foreground focus:bg-hover">
          <Headset className="size-[18px]" />
          {action}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
