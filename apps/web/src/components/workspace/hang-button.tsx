import { createContext, useCallback, useContext } from "react";
import type { DirectoryUser, LiveHang, RoomId, User } from "@ember/protocol";
import { Headset, Link, NavArrowDown } from "@/components/icons/iconoir";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { PeopleContext } from "@/hooks/use-directory";
import { useHang } from "@/hooks/use-hang";
import { hangPath } from "@/hooks/use-route";
import { copyWithSuccess } from "@/lib/clipboard";
import { leaveHang } from "@/lib/hang-store";
import { hangShortcut } from "@/lib/keyboard";
import { cn } from "@/lib/utils";
import { ShortcutTooltip } from "./shortcut-tooltip";
import { isBot } from "./user-avatar";

/** What a room's header knows of hangs. */
export interface Hangs {
  /** The hangs going on in this person's rooms, by room, as the sidebar last heard. */
  live: Record<RoomId, LiveHang>;
  /** Opens the preview that the hang in a room is started or joined from. */
  preview: (roomId: RoomId) => void;
}

export const NO_HANGS: Hangs["live"] = {};

/** The hangs going on, and the way into one, for a room's header. */
export const HangsContext = createContext<Hangs>({ live: NO_HANGS, preview: () => {} });

/**
 * Whether someone joins no hang, as the people directory lists them: a bot, AI agents among them, or
 * someone who can no longer sign in, deactivated, banned or suspended. Until it lists them, only @ember
 * is known to join none.
 */
export const joinsNoHang = (user: User, listed: DirectoryUser | undefined) => isBot(user, listed) || (listed !== undefined && listed.status !== "active");

/** Whether someone joins no hang, as the people directory lists them now. */
export function useJoinsNoHang(): (user: User) => boolean {
  const people = useContext(PeopleContext);
  return useCallback((user: User) => joinsNoHang(user, people.get(user.id)), [people]);
}

/** One half of the button, which a pointer highlights by itself. */
const HALF = "grid cursor-pointer place-items-center hover:bg-foreground/8 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-foreground";

/**
 * The hang button, first of a room's actions, where Slack's is: headphones that start the room's hang,
 * join the one going on, or leave it once this tab is in it, and an arrow whose menu copies the hang's
 * link. It's green while the tab is in the hang, and outlined in green, with how many are in it, while
 * others are and the tab isn't. Starting and joining go by the preview, which asks for the microphone.
 */
export function HangButton({ roomId }: { roomId: RoomId }) {
  const { live, preview } = useContext(HangsContext);
  const here = useHang()?.roomId === roomId;
  const others = here ? 0 : (live[roomId]?.userIds.length ?? 0);
  const label = here ? "Leave hang" : others > 0 ? "Join hang" : "Start hang";
  return (
    <div
      className={cn(
        "flex h-9 shrink-0 items-stretch overflow-hidden rounded-lg touch:h-11",
        here && "bg-positive text-white",
        others > 0 && "text-positive ring-1 ring-positive ring-inset",
      )}
    >
      <ShortcutTooltip label={label} shortcut={hangShortcut()}>
        <button
          type="button"
          aria-label={others > 0 ? `${label}, ${others} in it` : label}
          onClick={() => (here ? leaveHang() : preview(roomId))}
          // A phone's header has no width to spare, so there the count costs the room's name as little as it can.
          className={cn(HALF, "min-w-9 grid-flow-col gap-1.5 px-2 touch:min-w-11 max-md:gap-1 max-md:px-1.5")}
        >
          <Headset className="size-5" />
          {/* Under 360px the count would leave the room's name no letters, and the green ring says a hang's going on. */}
          {others > 0 && <span className="text-[13px] leading-none font-semibold tabular-nums max-[359px]:hidden">{others}</span>}
        </button>
      </ShortcutTooltip>
      <HangOptions roomId={roomId} />
    </div>
  );
}

/** The arrow beside the headphones, and its menu, which phones leave out, as Slack's do. */
function HangOptions({ roomId }: { roomId: RoomId }) {
  return (
    <Popover>
      <PopoverTrigger aria-label="Hang options" className={cn(HALF, "w-5 touch:w-11 data-[state=open]:bg-foreground/8 max-md:hidden")}>
        <NavArrowDown className="size-3.5" />
      </PopoverTrigger>
      <PopoverContent aria-label="Hang options" align="end" sideOffset={8} className="w-[210px] rounded-[12px] bg-background p-2 text-foreground shadow-[0_8px_24px_#0002]">
        <button
          type="button"
          onClick={(event) => void copyWithSuccess(event.currentTarget, location.origin + hangPath(roomId))}
          className="flex min-h-10 w-full cursor-pointer items-center gap-2.5 rounded-[7px] p-2 text-start hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-foreground"
        >
          <Link className="size-[18px] shrink-0" />
          Copy hang link
        </button>
      </PopoverContent>
    </Popover>
  );
}
