import type { PushData, RoomId } from "@ember/protocol";
import { useEffect, useLayoutEffect, useRef } from "react";
import { roomPath } from "./use-route";

/**
 * Closes the notifications this browser shows of the rooms `readIds` names, the ones read now, as Slack
 * clears a conversation's notifications once it's read anywhere. A push's notification stays in a phone's
 * notification centre until it's opened or dismissed, so a room read on another device, or here without
 * opening the notification, would otherwise still look unread there. Null leaves them all while the
 * server's list has yet to come. A thread's notifications stay, as the sidebar doesn't say which are read,
 * and so does an invitation into a hang, which opens its room as a message does but marks nothing.
 *
 * It looks again each time `listsHeard` says a list has come, though the same rooms are read: a phone put
 * away can show a room's push after the room was read on another device, and loads the list as it's
 * opened again.
 */
export function useReadNotifications(readIds: RoomId[] | null, listsHeard: number) {
  const read = readIds?.join(" ") ?? null;
  // The rooms read now, which a look reads only once the browser has listed its notifications: a room
  // marked unread meanwhile keeps the notification its new message brought, and once the workspace is
  // gone, as when someone else signs in here, a look still under way closes nothing.
  const readNow = useRef<RoomId[]>([]);
  useLayoutEffect(() => {
    readNow.current = read ? read.split(" ") : [];
    return () => {
      readNow.current = [];
    };
  }, [read]);
  useEffect(() => {
    if (read !== null) void closeNotificationsOf(() => readNow.current);
  }, [read, listsHeard]);
}

/**
 * Closes the notifications this browser shows of the rooms `readIds` names, where it can list them. It
 * asks which rooms are read once it has them listed, so a look that took a while can't close the
 * notification of a room that's unread again.
 */
export async function closeNotificationsOf(readIds: () => RoomId[]): Promise<void> {
  if (readIds().length === 0 || !("serviceWorker" in navigator)) return;
  // A browser without a service worker, or one that won't list its notifications, shows none to close.
  const registration = await navigator.serviceWorker.getRegistration().catch(() => undefined);
  const shown = (await registration?.getNotifications?.().catch(() => [])) ?? [];
  const paths = new Set(readIds().map(roomPath));
  for (const notification of shown) {
    const data = notification.data as Partial<PushData> | null;
    if (typeof data?.path === "string" && paths.has(data.path) && !data.hang) notification.close();
  }
}
