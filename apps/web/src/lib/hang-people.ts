import type { DirectRoom, Room, User, UserId } from "@ember/protocol";
import { toSentence } from "./directs";

/** How many people a sentence about a hang names before it counts the rest. */
const MAX_NAMED = 3;

const firstName = (name: string) => name.trim().split(/\s+/)[0]!;

const othersCounted = (count: number) => (count === 1 ? "1 other" : `${count} others`);

/**
 * `count` people as a sentence starts with them, `names` being those of them whose names are known: by
 * first name up to three, "Sam, Priya, and Leo", then how many others, "Sam, Priya, Leo, and 2 others",
 * and with no name known, "2 people".
 */
function peopleListed(names: string[], count: number): string {
  if (names.length === 0) return count === 1 ? "1 person" : `${count} people`;
  const named = names.slice(0, MAX_NAMED).map(firstName);
  return toSentence(count > named.length ? [...named, othersCounted(count - named.length)] : named);
}

/**
 * Who a hang in a direct message is with, for the person `meId` signs in: the others in it, but for
 * whoever joins no hang (`joinsNone`), which is the bots, AI agents among them, and anyone who can no
 * longer sign in.
 */
export const hangingWith = (room: DirectRoom, meId: UserId, joinsNone: (user: User) => boolean): User[] => room.members.filter((member) => member.id !== meId && !joinsNone(member));

/**
 * Whether a room has hangs where they're on: every shared room whose settings allow them, and a
 * direct message with someone to hang with.
 */
export const hasHangs = (room: Room, meId: UserId, joinsNone: (user: User) => boolean): boolean =>
  room.kind === "direct" ? hangingWith(room, meId, joinsNone).length > 0 : room.huddles !== false;

/**
 * Who the person `meId` signs in can invite into a hang they're in, of the people in its room
 * (`members`): everyone but themselves, whoever is in it already (`inIt`), and whoever joins none.
 */
export const invitable = (members: User[], meId: UserId, inIt: ReadonlySet<UserId>, joinsNone: (user: User) => boolean): User[] =>
  members.filter((member) => member.id !== meId && !inIt.has(member.id) && !joinsNone(member));

/**
 * Where a room's hang is, as "Hang" and "Start a hang" go on: "in Launch", or who a direct
 * message's is with, "with Priya Patel". `name` is the room's as whoever's reading it reads it.
 */
export const hangPlace = (room: Room, name: string) => (room.kind === "direct" ? `with ${name}` : `in ${name}`);

const invited = (names: string[]) => `${peopleListed(names, names.length)} ${names.length === 1 ? "is" : "are"} invited`;

/** Who a hang in a direct message invites, for whoever is about to start it, by their names: "Priya is invited once it starts." */
export const invitedOnceItStarts = (names: string[]) => `${invited(names)} once it starts.`;

/** Who someone in a hang has just invited into it, by their names: "Priya and Sam are invited." */
export const invitedNow = (names: string[]) => `${invited(names)}.`;

/** Who's in a hang that's going on, for someone about to join it: "Sam is in it now." */
export const inItNow = (names: string[], count: number) => `${peopleListed(names, count)} ${count === 1 ? "is" : "are"} in it now.`;

/**
 * Who's in a hang, for someone in it, by the names of the others: "Just you in the hang", "Sam and
 * you are in the hang", and past three others, "Sam, Priya, Leo, and 2 others are in the hang".
 */
export function inTheHang(others: string[]): string {
  if (others.length === 0) return "Just you in the hang";
  const everyone = others.length <= MAX_NAMED ? toSentence([...others.map(firstName), "you"]) : peopleListed(others, others.length);
  return `${everyone} are in the hang`;
}

/**
 * Who shares a screen in a hang, for someone in it, by the names of the others who do, and whether
 * they do themselves: "Sam is sharing a screen", "You're sharing your screen", "Sam and you are sharing
 * screens". Null while nobody does.
 */
export function sharingScreens(others: string[], you: boolean): string | null {
  if (others.length === 0) return you ? "You're sharing your screen" : null;
  if (others.length === 1 && !you) return `${firstName(others[0]!)} is sharing a screen`;
  return `${toSentence([...others.map(firstName), ...(you ? ["you"] : [])])} are sharing screens`;
}

/**
 * Who's in a room's hang, for anyone in the room: `others` are the names known of the `count` people in
 * it besides them, and `you` says they're in it too, when it's as `inTheHang` says it. For someone who
 * isn't, "Sam and Priya are in the hang". Whoever has no name known is counted, "Sam and 2 others are
 * in the hang", and with them in it, everyone is: "3 people are in the hang".
 */
export function inItsHang(others: string[], count: number, you: boolean): string {
  if (you && others.length === count) return inTheHang(others);
  const [named, people] = you ? [[], count + 1] : [others, count];
  return `${peopleListed(named, people)} ${people === 1 ? "is" : "are"} in the hang`;
}

/**
 * Who was in a hang that's over, for anyone in its room, by the names of the others who were in it and
 * whether they were themselves: "Sam and Priya were in the hang", "Sam and you were in the hang",
 * "Only you were in the hang", and past three others, "Sam, Priya, Leo, and 2 others were in the hang".
 */
export function wereInTheHang(others: string[], you: boolean): string {
  if (others.length === 0) return you ? "Only you were in the hang" : "Nobody was in the hang";
  if (others.length === 1 && !you) return `${firstName(others[0]!)} was in the hang`;
  const everyone = you && others.length <= MAX_NAMED ? toSentence([...others.map(firstName), "you"]) : peopleListed(others, others.length);
  return `${everyone} were in the hang`;
}

/**
 * Who was in a room's hang that's over, for anyone in the room, where only their ids are known:
 * `others` are the names known of the `count` people who were in it besides them, and `you` says they
 * were in it too, when it's as `wereInTheHang` says it. Whoever has no name known is counted, "Sam and
 * 2 others were in the hang", and with them in it, everyone is: "3 people were in the hang".
 */
export function wereInItsHang(others: string[], count: number, you: boolean): string {
  if (others.length === count) return wereInTheHang(others, you);
  const [named, people] = you ? [[], count + 1] : [others, count];
  return `${peopleListed(named, people)} ${people === 1 ? "was" : "were"} in the hang`;
}

const counted = (count: number, one: string) => (count === 1 ? `1 ${one}` : `${count} ${one}s`);

/**
 * How long a hang went on, from when it started to when it ended, in whole minutes, as its message
 * says it of one that's over: "less than a minute", "24 minutes", "1 hour and 5 minutes".
 */
export function hangLasted(startedAt: string, endedAt: string): string {
  const minutes = Math.floor((Date.parse(endedAt) - Date.parse(startedAt)) / 60_000);
  if (minutes < 1) return "less than a minute";
  const [hours, left] = [Math.floor(minutes / 60), minutes % 60];
  if (hours === 0) return counted(left, "minute");
  return left === 0 ? counted(hours, "hour") : `${counted(hours, "hour")} and ${counted(left, "minute")}`;
}
