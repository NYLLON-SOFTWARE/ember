import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";

/** How long a finger holds still before it's holding rather than tapping, as Slack's apps take a hold. */
export const HOLD_MS = 500;

/** How far a finger can drift while it holds before the hold is taken for a scroll. */
const STILL_PX = 8;

/**
 * Calls `onHold` as a finger holds still on an element, which a mouse can't, unless `holds` says the
 * press can't start one there. Its handlers go on the element. `endedBy` says whether a click is the
 * one a phone may end a hold with: a pointer's, after a hold, and never the keyboard's, whose detail is
 * 0, since a phone that ends a hold with no click leaves it noted until the next press.
 */
export function useHold(onHold: () => void, holds: (event: PointerEvent) => boolean = () => true) {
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
      if (event.pointerType !== "touch" || !holds(event)) return;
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
    // A phone would otherwise answer a long press with a menu of its own.
    onContextMenu: (event: MouseEvent) => {
      if (press.current || held.current) event.preventDefault();
    },
  };
  return { handlers, endedBy: (click: MouseEvent) => held.current && click.detail > 0 };
}
