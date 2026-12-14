import { useContext } from "react";
import type { RoomId, User, UserId } from "@ember/protocol";
import type { MessageHang } from "@ember/protocol/hangs";
import { Headset } from "@/components/icons/iconoir";
import { useAccount } from "@/hooks/use-account";
import { PeopleContext } from "@/hooks/use-directory";
import { useHang } from "@/hooks/use-hang";
import { hangLasted, inItsHang, wereInTheHang } from "@/lib/hang-people";
import { cn } from "@/lib/utils";
import { HangsContext } from "./hang-button";
import { UserAvatar } from "./user-avatar";

// What a hang's message shows in its room (`Message.huddle`), as Slack's does, where any other message
// shows its author and its text: the headphones where a face goes, "A hang is happening" with LIVE,
// who's in it and Join, and once the hang is over, who was in it and for how long. Its time, reactions,
// thread and actions are a message's own (./message-item.tsx).

/** How many faces a hang's message shows of the people in its hang. */
const MAX_FACES = 4;

/** Whether a hang's message is of a hang that's going on, which it is until it says when the hang ended. */
export const isLive = (hang: MessageHang) => hang.endedAt === undefined;

/** What a hang's message has where its author's face would be: the headphones, on green while the hang goes on. */
export function HangTile({ hang }: { hang: MessageHang }) {
  return (
    <span aria-hidden className={cn("mt-2 grid size-9 place-items-center rounded-[6px] max-md:size-[30px]", isLive(hang) ? "bg-positive text-white" : "bg-border text-message-muted")}>
      <Headset className="size-5 max-md:size-[18px]" />
    </span>
  );
}

/** What a hang's message is headed with, where its author's name would be: that a hang is happening, with LIVE, or that one happened. */
export function HangTitle({ hang }: { hang: MessageHang }) {
  return (
    <>
      <strong className="truncate font-bold text-message-ink">{isLive(hang) ? "A hang is happening" : "A hang happened"}</strong>
      {isLive(hang) && <LiveBadge className="self-center" />}
    </>
  );
}

/** LIVE, on green, which marks a hang that's going on. */
export function LiveBadge({ className }: { className?: string }) {
  return <span className={cn("rounded-[4px] bg-positive px-1.5 text-[11px] leading-[18px] font-bold tracking-[0.04em] text-white", className)}>LIVE</span>;
}

interface SummaryProps {
  hang: MessageHang;
  /** The room the hang is in, or was. */
  roomId: RoomId;
  /** Whose tab shows the message, whom its words call you. */
  meId: UserId;
}

/** What a hang's message says of its hang, under its heading. */
export function HangSummary({ hang, roomId, meId }: SummaryProps) {
  return isLive(hang) ? <GoingOn startedAt={hang.startedAt} roomId={roomId} meId={meId} /> : <Over hang={hang} meId={meId} />;
}

/** A hang's message as its editor shows it, which can only delete it: what it's headed with, then what it says of its hang. */
export function HangShown(props: SummaryProps) {
  return (
    <>
      <p className="flex min-h-[22px] items-baseline gap-2 text-[15px] leading-[22px]">
        <HangTitle hang={props.hang} />
      </p>
      <HangSummary {...props} />
    </>
  );
}

const ROW = "mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 touch:pr-8";
// A first name that's one long word breaks where the row ends, on the narrowest phone.
const WORDS = "text-[15px] leading-[22px] wrap-anywhere text-message-ink";

/** The first faces of the people in a hang, overlapping, each ringed in the page's color, which parts it from the face it overlaps. */
export function Faces({ people }: { people: User[] }) {
  return (
    <span aria-hidden className="flex shrink-0 -space-x-1.5">
      {people.slice(0, MAX_FACES).map((person) => (
        <UserAvatar key={person.id} user={person} className="size-6 ring-2 ring-background" />
      ))}
    </span>
  );
}

/** Join, on green, which opens the preview a room's hang is joined from, named by `label` where its room isn't plain from what's around it. */
export function JoinHang({ roomId, label }: { roomId: RoomId; label?: string }) {
  const { preview } = useContext(HangsContext);
  return (
    <button
      type="button"
      aria-label={label}
      onClick={() => preview(roomId)}
      className="inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-positive px-3 text-sm font-semibold text-white hover:brightness-95 touch:min-h-11"
    >
      <Headset className="size-4" />
      Join
    </button>
  );
}

/**
 * Of a hang that's going on: the faces of the first people in it and who they all are, as the sidebar
 * last heard of the room's hang, while that's the one that started when the message says, and Join,
 * unless this tab is in the room's hang. Nothing where there's neither to show.
 */
function GoingOn({ startedAt, roomId, meId }: { startedAt: string; roomId: RoomId; meId: UserId }) {
  const { live } = useContext(HangsContext);
  const people = useContext(PeopleContext);
  const here = useHang()?.roomId === roomId;
  const joinable = useAccount().huddles && !here;
  const going = live[roomId];
  const inIt = going?.startedAt === startedAt ? going.userIds : [];
  if (inIt.length === 0 && !joinable) return null;
  const others = inIt.filter((userId) => userId !== meId);
  return (
    <div className={ROW}>
      {inIt.length > 0 && (
        <>
          <Faces people={inIt.flatMap((userId) => people.get(userId) ?? [])} />
          <span className={WORDS}>{inItsHang(others.flatMap((userId) => people.get(userId)?.name ?? []), others.length, others.length < inIt.length)}</span>
        </>
      )}
      {joinable && <JoinHang roomId={roomId} />}
    </div>
  );
}

/** Of a hang that's over: the faces of the first people who were in it, who they all were, by the names the people directory has for them now, and how long it went on. */
function Over({ hang, meId }: { hang: MessageHang; meId: UserId }) {
  const people = useContext(PeopleContext);
  const inIt = hang.people ?? [];
  const others = inIt.filter((person) => person.id !== meId);
  return (
    <div className={ROW}>
      <Faces people={inIt} />
      <span className={WORDS}>
        {wereInTheHang(others.map((person) => people.get(person.id)?.name ?? person.name), others.length < inIt.length)} for {hangLasted(hang.startedAt, hang.endedAt!)}
      </span>
    </div>
  );
}
