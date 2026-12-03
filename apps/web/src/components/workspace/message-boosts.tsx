import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent, type Ref } from "react";
import { MAX_BOOST_LENGTH, type Boost, type Me, type Message } from "@ember/protocol";
import { isAllEmoji } from "@ember/richtext/dom";
import { ArrowUp, Emoji, Xmark } from "@/components/icons/iconoir";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useNameOf } from "@/hooks/use-directory";
import { useScrollIntoView } from "@/hooks/use-scroll-into-view";
import { pressedAlone } from "@/lib/keyboard";
import { cn } from "@/lib/utils";
import type { MessageActions } from "./message-item";
import { UserAvatar } from "./user-avatar";

/** A custom reaction starts with something other than a space. */
const CUSTOM_REACTION = String.raw`\S+.*`;

/** One reaction and everyone who added it, oldest first. */
export interface BoostGroup {
  content: string;
  boosts: Boost[];
}

/**
 * A message's boosts gathered by what they say, in the order each was first added, so everyone who added
 * the same reaction shares one chip, as Slack shows them. A bot can add the same one more than once.
 */
export function groupBoosts(boosts: readonly Boost[]): BoostGroup[] {
  const groups = new Map<string, BoostGroup>();
  for (const boost of boosts) {
    const group = groups.get(boost.content);
    if (group) group.boosts.push(boost);
    else groups.set(boost.content, { content: boost.content, boosts: [boost] });
  }
  return [...groups.values()];
}

const namesOf = new Intl.ListFormat("en-US", { type: "conjunction" });

/** The most people a reaction's tooltip names: past that, it names ten and counts the others. */
const MOST_NAMED = 11;

/**
 * Who added a reaction, as its tooltip names them: everyone, or once there are more than eleven, the
 * first ten and how many others, so it never says "1 others".
 */
export function whoReacted(names: readonly string[]): string {
  const named = names.length > MOST_NAMED ? [...names.slice(0, MOST_NAMED - 1), `${names.length - MOST_NAMED + 1} others`] : names;
  return namesOf.format(named);
}

/** How long a mouse rests on a reaction before its tooltip shows who added it, so one passing over a row of them doesn't flash each. */
const WHO_DELAY_MS = 300;

/** How long a finger holds a reaction before its tooltip shows who added it, as Slack's apps show them. */
export const HOLD_MS = 500;

/** How far a finger can drift while it holds a reaction before the hold is taken for a scroll. */
const STILL_PX = 8;

interface Props {
  message: Message;
  me: Me;
  threaded: boolean;
  /** What can be done to the message, or null where nothing can, as in a room that's gone. */
  actions: MessageActions | null;
  /** Whether the Custom reaction form shows, in place of Add a boost. */
  customizing: boolean;
  /** The Custom reaction form's field, while it shows. */
  customField?: Ref<HTMLInputElement>;
  /** Opens the message's bar with More reactions showing, from its Add a boost. */
  onAddBoost: (button: HTMLButtonElement) => void;
  /** Closes the Custom reaction form. */
  onCloseCustom: () => void;
  /** Hands focus to the message's Message options, as a reaction sent or taken back here does. */
  returnFocus: () => void;
}

/**
 * The reactions under a message: a chip for each reaction, in the order each was first added, then Add a
 * boost, which opens the message's bar with More reactions showing, or the Custom reaction form that New
 * boost opens in its place. Add a boost shows once the message has a reaction, as messages.css shows it.
 */
export function MessageBoosts({ message, me, threaded, actions, customizing, customField, onAddBoost, onCloseCustom, returnFocus }: Props) {
  // The form closes once its reaction is sent, and stays, keeping what's written, when it can't be.
  const add = (content: string) => {
    if (!actions?.boost(message.id, content)) return;
    onCloseCustom();
    returnFocus();
  };

  const cancel = () => {
    onCloseCustom();
    returnFocus();
  };

  // A tap adds the reaction, or takes back yours, each copy a quick double tap may have stored. Where the chip
  // goes with them, focus goes to Message options, as it would with the chip.
  const toggle = ({ content, boosts }: BoostGroup) => {
    const mine = boosts.filter((boost) => boost.booster.id === me.id);
    if (mine.length === 0) return actions!.boost(message.id, content);
    const sent = mine.map((boost) => actions!.unboost(boost.id)).every(Boolean);
    if (sent && mine.length === boosts.length) returnFocus();
    return sent;
  };

  return (
    <div
      className={cn(
        // Under a grouped message's text and time, across both columns.
        "col-span-full flex w-full flex-wrap items-center gap-x-[0.4ch] text-message-ink",
        // Where Message options is 44px, the next message's rises 11px into this one, reaching 38px in from
        // its edge, so reactions, and the Custom reaction form after them, stop short of it. A grouped
        // message's body already keeps 32px of that clear.
        threaded ? "touch:pr-1.5" : "touch:pr-[38px]",
      )}
    >
      <ul aria-label="Reactions" className="flex flex-wrap gap-x-[0.4ch] empty:hidden">
        {groupBoosts(message.boosts).map((group) => (
          <BoostChip key={group.content} group={group} me={me} onToggle={actions && (() => toggle(group))} />
        ))}
      </ul>
      {customizing ? (
        <CustomReaction me={me} fieldRef={customField} onAdd={add} onCancel={cancel} />
      ) : (
        actions &&
        message.boosts.length > 0 && (
          // A pill the size of the reactions beside it, as Slack's Add reaction is, in a button that takes a
          // finger's taps 44px across on touch screens. Its hit area can't spread past the pill instead, as the
          // next message would cover it.
          <button type="button" className="group/boost mt-1 grid shrink-0 cursor-pointer place-items-center rounded-full touch:size-11" onClick={(event) => onAddBoost(event.currentTarget)}>
            <span
              className={cn(
                "grid h-6 w-[34px] place-items-center rounded-full border border-transparent bg-hover text-muted-foreground touch:h-8 touch:w-11",
                "group-hover/boost:not-group-active/boost:border-muted-foreground group-hover/boost:not-group-active/boost:bg-background group-hover/boost:not-group-active/boost:text-foreground",
              )}
            >
              <Emoji className="size-[18px]" />
            </span>
            <span className="sr-only">Add a boost</span>
          </button>
        )
      )}
    </div>
  );
}

/**
 * One reaction, as Slack shows it: the reaction, larger when it's all emoji, and how many people added it.
 * The whole chip is one button, so a fingertip can't miss it: it adds the reaction for you, or takes yours
 * back once you've added it, which the chip marks in blue. Who added it is in its name, and in a tooltip as a
 * mouse rests on it or a finger holds it. Where nothing can be done to the message, the chip only shows.
 */
function BoostChip({ group, me, onToggle }: { group: BoostGroup; me: Me; onToggle: (() => boolean) | null }) {
  const nameOf = useNameOf();
  const [showingWho, setShowingWho] = useState(false);
  const hold = useHold(() => setShowingWho(true));
  const mine = group.boosts.some((boost) => boost.booster.id === me.id);
  // Each booster once, though a bot may have added the reaction more than once.
  const boosters = [...new Map(group.boosts.map((boost) => [boost.booster.id, boost.booster])).values()];
  const names = boosters.map((booster) => (booster.id === me.id ? "you" : nameOf(booster)));
  const label = `${group.content}, ${boosters.length === 1 ? "1 reaction" : `${boosters.length} reactions`}: ${namesOf.format(names)}`;
  // The tooltip's sentence starts with "You" where you added it first.
  const who = whoReacted(boosters[0]!.id === me.id ? ["You", ...names.slice(1)] : names);
  const emoji = isAllEmoji(group.content);

  return (
    <li className="mt-1 flex max-w-full">
      <Tooltip open={showingWho} onOpenChange={setShowingWho} delayDuration={WHO_DELAY_MS} disableHoverableContent>
        {/* Focus doesn't open it, so a chip that focus comes back to isn't left with it showing. */}
        <TooltipTrigger asChild onFocus={(event) => event.preventDefault()}>
          <button
            type="button"
            aria-label={label}
            aria-pressed={onToggle ? mine : undefined}
            // Still focusable where nothing can be done, so who reacted can be read there too.
            aria-disabled={!onToggle || undefined}
            {...hold.handlers}
            onClick={(event) => {
              // Where a phone ends a hold with a click, it leaves the reaction be, and the tooltip showing.
              if (hold.endedBy(event)) {
                event.preventDefault();
                return;
              }
              onToggle?.();
            }}
            className={cn(
              "flex h-6 max-w-full cursor-pointer items-center gap-1 rounded-full border border-transparent bg-hover px-2 select-none [-webkit-touch-callout:none] aria-disabled:cursor-default touch:h-8 touch:px-2.5",
              "not-aria-disabled:hover:not-active:border-muted-foreground not-aria-disabled:hover:not-active:bg-background focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-foreground",
              mine && "border-link bg-reacted not-aria-disabled:hover:not-active:border-link not-aria-disabled:hover:not-active:bg-reacted",
            )}
          >
            <span aria-hidden="true" className={cn("min-w-0", emoji ? "text-base leading-none touch:text-lg" : "text-[0.8rem] leading-4 touch:text-sm")}>
              {group.content}
            </span>
            <span aria-hidden="true" className={cn("text-xs leading-4 text-message-muted tabular-nums touch:text-[13px]", mine && "font-bold text-link")}>
              {boosters.length}
            </span>
          </button>
        </TooltipTrigger>
        <TooltipContent className="flex max-w-60 flex-col items-center gap-1.5 py-2 text-center">
          <span aria-hidden="true" className={cn("grid min-w-11 place-items-center rounded-md bg-background px-2 text-foreground", emoji ? "h-11 text-[1.75rem] leading-none" : "py-1 text-sm")}>
            {group.content}
          </span>
          <span>
            <strong className="font-semibold">{who}</strong> reacted with {group.content}
          </span>
        </TooltipContent>
      </Tooltip>
    </li>
  );
}

/**
 * Opens a tooltip as a finger holds its button still, as one resting under a mouse does, which a tooltip
 * can't on its own on a touch screen. `endedBy` says whether a click is the one a phone may end a hold
 * with: a pointer's, after a hold, and never the keyboard's, whose detail is 0, since a phone that ends a
 * hold with no click leaves it noted until the next press.
 */
function useHold(onHold: () => void) {
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const held = useRef(false);
  const letGo = () => {
    clearTimeout(press.current?.timer);
    press.current = null;
  };
  useEffect(() => letGo, []);

  const handlers = {
    onPointerDown: (event: PointerEvent) => {
      held.current = false;
      letGo();
      if (event.pointerType !== "touch") return;
      const timer = setTimeout(() => {
        press.current = null;
        held.current = true;
        onHold();
      }, HOLD_MS);
      press.current = { x: event.clientX, y: event.clientY, timer };
    },
    onPointerMove: (event: PointerEvent) => {
      const pressed = press.current;
      if (pressed && Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > STILL_PX) letGo();
    },
    onPointerUp: letGo,
    onPointerCancel: letGo,
    // A finger leaves the button as it lifts, which would close the tooltip its hold opened.
    onPointerLeave: (event: PointerEvent) => {
      if (event.pointerType === "touch") event.preventDefault();
    },
    // A phone would otherwise answer a long press with a menu of its own.
    onContextMenu: (event: MouseEvent) => {
      if (press.current || held.current) event.preventDefault();
    },
  };
  return { handlers, endedBy: (click: MouseEvent) => held.current && click.detail > 0 };
}

/**
 * New boost's form, a pill in Add a boost's place: your avatar and a field for up to 16 characters that
 * can't start with a space, as wide as what's written, then Add reaction once something is, and an X that
 * cancels, as Escape does. How many characters are left shows once five or fewer are. It scrolls itself
 * into view, as its scroll-into-view controller does.
 */
function CustomReaction({ me, fieldRef, onAdd, onCancel }: { me: Me; fieldRef?: Ref<HTMLInputElement>; onAdd: (content: string) => void; onCancel: () => void }) {
  const form = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const hint = useId();
  const [content, setContent] = useState("");
  const left = MAX_BOOST_LENGTH - content.length;

  useImperativeHandle(fieldRef, () => field.current!);
  useScrollIntoView(form);
  // The field takes focus once the form's laid out, without the browser scrolling to it, since the form scrolls
  // itself into view: Safari's focus on a field it has yet to lay out, or that scrolls to it, stops that scroll.
  useLayoutEffect(() => {
    form.current!.getBoundingClientRect();
    field.current!.focus({ preventScroll: true });
  }, []);

  return (
    <form
      ref={form}
      className="mt-1 flex h-8 max-w-full min-w-0 items-center gap-[0.4ch] rounded-[4rem] border bg-background pr-0.5 transition-shadow duration-150 focus-within:ring-2 focus-within:ring-selected-dark touch:h-11 touch:pr-0"
      onSubmit={(event) => {
        event.preventDefault();
        onAdd(content);
      }}
      onKeyDown={(event) => {
        if (!pressedAlone(event.nativeEvent, "Escape")) return;
        event.preventDefault();
        onCancel();
      }}
    >
      {/* Your avatar, and the pill's height round the field, take the field's taps too. */}
      <label className="flex min-w-0 cursor-text items-center gap-[0.4ch] self-stretch pl-[0.2em] touch:-my-px touch:pl-1.5">
        <UserAvatar user={me} className="size-[22px] touch:size-7" />
        <input
          ref={field}
          name="content"
          type="text"
          aria-label="Custom reaction"
          aria-describedby={hint}
          autoComplete="off"
          autoCorrect="off"
          enterKeyHint="send"
          maxLength={MAX_BOOST_LENGTH}
          required
          pattern={CUSTOM_REACTION}
          // The field is as wide as what's written, which its placeholder would keep it wider than.
          placeholder={content === "" ? "Emoji or a word" : ""}
          value={content}
          onChange={(event) => setContent(event.currentTarget.value)}
          className="block min-w-[5ch] field-sizing-content bg-transparent text-[0.8rem] text-foreground outline-none placeholder:text-muted-foreground touch:text-base"
        />
      </label>
      <span id={hint} hidden>
        Up to 16 characters.
      </span>
      {left <= 5 && (
        <span className={cn("shrink-0 text-[11px] leading-none whitespace-nowrap text-muted-foreground tabular-nums", left === 0 && "text-negative")}>{left} left</span>
      )}
      {content.trim() !== "" && (
        <button type="submit" className="group/add grid size-6 shrink-0 cursor-pointer place-items-center touch:size-11">
          <span className="grid size-6 place-items-center rounded-full bg-foreground text-background group-hover/add:brightness-70 touch:size-7">
            <ArrowUp className="size-3.5" />
          </span>
          <span className="sr-only">Add reaction</span>
        </button>
      )}
      <button
        type="button"
        className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-full text-muted-foreground hover:bg-hover hover:text-foreground touch:size-11"
        onClick={onCancel}
      >
        <Xmark className="size-4" />
        <span className="sr-only">Cancel</span>
      </button>
    </form>
  );
}
