import type { LiveHang, PastHang, RoomId, SidebarRoom } from "@ember/protocol";
import { isHidden } from "./involvement";

/** A hang going on in one of someone's rooms or DMs, with the room it's in. */
export interface HangGoingOn {
  room: SidebarRoom;
  hang: LiveHang;
}

/** A hang that's over, with the room it was in. */
export interface HangOver {
  room: SidebarRoom;
  hang: PastHang;
}

/**
 * The hangs going on in someone's rooms and DMs (`live`, by room), as the Hangs page lists them and
 * the sidebar's Hangs row counts them: the one that started latest first, and of two that started at
 * once, in their rooms' order. The rooms they've hidden from their sidebar are left out, as their unread
 * marks are.
 */
export function hangsGoingOn(rooms: SidebarRoom[], live: Record<RoomId, LiveHang>): HangGoingOn[] {
  return rooms
    .flatMap((room) => {
      const hang = live[room.id];
      return hang && !isHidden(room) ? [{ room, hang }] : [];
    })
    .sort((a, b) => (a.hang.startedAt < b.hang.startedAt ? 1 : a.hang.startedAt > b.hang.startedAt ? -1 : 0));
}

/**
 * The hangs that are over (`past`), as the Hangs page lists them, in the order the server answered
 * them, each with its room: those of the rooms someone is still in and hasn't hidden. One the sidebar
 * still has as going on in its room is left out until the sidebar hears it's over, rather than listed
 * twice.
 */
export function recentHangs(past: PastHang[], rooms: SidebarRoom[], live: Record<RoomId, LiveHang>): HangOver[] {
  const listed = new Map(rooms.filter((room) => !isHidden(room)).map((room) => [room.id, room]));
  return past.flatMap((hang) => {
    const room = listed.get(hang.roomId);
    return room && live[hang.roomId]?.startedAt !== hang.startedAt ? [{ room, hang }] : [];
  });
}
