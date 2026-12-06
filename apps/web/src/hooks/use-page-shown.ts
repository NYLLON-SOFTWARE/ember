import { useSyncExternalStore } from "react";

/** Has `changed` run each time the page is hidden or shown again, until the function returned is called. */
function followVisibility(changed: () => void): () => void {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
}

/**
 * Whether the page is shown, as it isn't while another of the browser's tabs is in front of it or its
 * window is minimized, updated as that changes.
 */
export const usePageShown = () => useSyncExternalStore(followVisibility, () => document.visibilityState === "visible");
