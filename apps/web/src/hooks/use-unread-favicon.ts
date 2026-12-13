import { useEffect } from "react";
import { setFaviconUnread } from "@/lib/favicon";

/** Marks the browser tab's favicon with a red dot while `hasUnread` is true, and restores it once cleared. */
export function useUnreadFavicon(hasUnread: boolean): void {
  useEffect(() => {
    setFaviconUnread(hasUnread);
    return () => setFaviconUnread(false);
  }, [hasUnread]);
}
