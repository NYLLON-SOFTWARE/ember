import { createContext, useContext, useRef, type DOMAttributes } from "react";
import type { User } from "@ember/protocol";

/** What opens and closes the workspace's card of someone, which stays the same for as long as it's shown. */
export interface PersonCards {
  /**
   * A mouse came over `anchor`, which shows `user`: their card opens there after a moment, unless it's
   * open for them already, or about to open.
   */
  hover: (user: User, anchor: HTMLElement) => void;
  /**
   * A mouse left what shows someone for `to`: the card about to open doesn't, and the one open closes
   * after a moment, unless `to` is in what it opens or opened from, as the name in a mention is.
   */
  leave: (to: EventTarget | null) => void;
  /** A finger tapped `anchor`, which shows `user`: their card opens there at once and stays, or closes, where it was open there. */
  tap: (user: User, anchor: HTMLElement) => void;
  /** A click that follows the link it's on, or presses what isn't one: the card about to open doesn't. */
  click: () => void;
}

/** The workspace's person cards, or null where there are none, as in a page that isn't the workspace's. */
export const PersonCardsContext = createContext<PersonCards | null>(null);

/** What opens someone's card from an element, spread onto it. */
export type PersonCardTrigger = Pick<DOMAttributes<HTMLElement>, "onPointerEnter" | "onPointerLeave" | "onPointerDown" | "onPointerCancel" | "onKeyDown" | "onClickCapture">;

/**
 * Makes an element that shows someone open their card, as Slack's names and avatars do: a mouse over it
 * for a moment opens it, and a tap opens it at once, in place of following the link it's on, which a
 * click with a mouse or a key still follows. Undefined where there are no cards, or no one.
 */
export function usePersonCard(user: User | undefined): PersonCardTrigger | undefined {
  const cards = useContext(PersonCardsContext);
  // How the press before a click was made, which decides what the click does.
  const pressedWith = useRef("");
  if (!cards || !user) return undefined;
  const forget = () => void (pressedWith.current = "");
  return {
    onPointerEnter: (event) => event.pointerType === "mouse" && cards.hover(user, event.currentTarget),
    onPointerLeave: (event) => event.pointerType === "mouse" && cards.leave(event.relatedTarget),
    onPointerDown: (event) => void (pressedWith.current = event.pointerType),
    // A press that turns into a scroll clicks nothing, and a key's click follows no press, so the click
    // after either isn't a tap.
    onPointerCancel: forget,
    onKeyDown: forget,
    // Before the link's own handler, which follows it unless this has kept it from doing so. Where it's in
    // something else that opens the same card, as a mention's avatar is, that has handled the tap.
    onClickCapture: (event) => {
      const tapped = pressedWith.current === "touch" || pressedWith.current === "pen";
      pressedWith.current = "";
      if (event.defaultPrevented) return;
      if (!tapped) return cards.click();
      event.preventDefault();
      cards.tap(user, event.currentTarget);
    },
  };
}
