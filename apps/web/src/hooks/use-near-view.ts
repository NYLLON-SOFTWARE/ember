import { useEffect, useState, type RefObject } from "react";

/** How far outside the timeline's view something starts loading, so it's there by the time it scrolls in. */
export const NEAR_VIEW_MARGIN = "200px";

/**
 * Whether `element` has come within 200px of the timeline's view, which stays true once it has. It
 * watches only while `watching`, and stops once it's seen it, or when `element` goes.
 */
export function useNearView(element: RefObject<HTMLElement | null>, watching = true): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const target = element.current;
    if (!watching || near || !target) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        setNear(true);
      },
      { root: scrollerOf(target), rootMargin: NEAR_VIEW_MARGIN },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [element, watching, near]);
  return near;
}

/** The nearest of `element`'s ancestors that scrolls, as the timeline does, or null for the page. */
export function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(ancestor).overflowY)) return ancestor;
  }
  return null;
}
