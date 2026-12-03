import type { PushData, RoomId } from "@ember/protocol";
import { useEffect } from "react";
import { roomPath } from "./use-route";

/**
 * Closes the notifications this browser shows of the rooms `readIds` names, the ones read now, as Slack
 * clears a conversation's notifications once it's read anywhere. A push's notification stays in a phone's
 * notification centre until it's opened or dismissed, so a room read on another device, or here without
 * opening the notification, would otherwise still look unread there. Null leaves them all while the
 * server's list has yet to come. A thread's notifications stay, as the sidebar doesn't say which are read,
 * and so does an invitation into a huddle, which opens its room as a message does but marks nothing.
 */
export function useReadNotifications(readIds: RoomId[] | null) {
  const read = readIds?.join(" ") ?? null;
  useEffect(() => {
    if (read !== null) void closeNotificationsOf(read === "" ? [] : read.split(" "));
  }, [read]);
}

/** Closes the notifications this browser shows of the rooms `roomIds` names, where it can list them. */
export async function closeNotificationsOf(roomIds: RoomId[]): Promise<void> {
  if (roomIds.length === 0 || !("serviceWorker" in navigator)) return;
  const paths = new Set(roomIds.map(roomPath));
  // A browser without a service worker, or one that won't list its notifications, shows none to close.
  const registration = await navigator.serviceWorker.getRegistration().catch(() => undefined);
  const shown = (await registration?.getNotifications?.().catch(() => [])) ?? [];
  for (const notification of shown) {
    const data = notification.data as Partial<PushData> | null;
    if (typeof data?.path === "string" && paths.has(data.path) && !data.huddle) notification.close();
  }
}
