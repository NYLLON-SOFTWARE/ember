import type { Message, RoomId, ServerFrame, User, UserId } from "@ember/protocol";
import type { MessageHang } from "@ember/protocol/hangs";
import { sortableId } from "../ids";
import type { MessageStore, StoredBody } from "../store";

// A hang's message, which the room's Durable Object writes in the room as a hang starts there
// (src/chat-room.ts), as Slack has one: in the name of whoever started the hang, it shows that a
// hang is going on, and once nobody is left in it, who was in it and for how long. Its thread is the
// hang's. The room brings it in step with its hang (./room.ts) as it is with each change of who's in
// it, in the order they come, and again with every check of the hang, which is what makes up for a
// write that failed, and for an object that came back with nobody left in its hang.
//
// The room's object keeps the message's id in its own storage from before it writes the message, so
// that a write whose answer it never had isn't made twice, and with it everyone who has been in the
// hang, since the hang's sockets only say who's in it now. The id is the hang's to give, as it
// starts, so that everyone who joins it is told which message's thread is the hang's.
//
// A hang that nobody joined leaves no message, as Slack's leaves none: once whoever started it has
// left, the room takes its message back, and keeps nothing of it. Unless the message is someone's to
// come back to: whoever was invited into the hang, as the others in a direct message are, or whoever
// replied in its thread, or boosted it.

/** What a hang's message has for text, which a search finds it by, and which a bot or a tab from before hangs had messages reads. */
export const HANG_STARTED = "A hang started";

const BODY: StoredBody = { html: `<p>${HANG_STARTED}</p>`, plainText: HANG_STARTED, mentions: [] };

/**
 * How long after the last person leaves a hang someone who was in it can join and find it the hang
 * it was, which its message then shows going on again: a tab that lost its connection is back within
 * that. Anyone else starts another, as does whoever comes back to a hang that left no message.
 */
export const HANG_RESUMED_MS = 30_000;

/** What the room's object keeps in its own storage of its latest hang's message. */
const KEPT = "huddleMessage";

/** A hang as it is now: its room, when it started, and who's in it, in the order they joined. */
export interface HangNow {
  roomId: RoomId;
  startedAt: string;
  people: User[];
  /** The id its message has, or is to have. A hang whose sockets are from before hangs named their messages has none. */
  messageId?: string;
  /** Set once someone who's in it has invited anyone into it. */
  invited?: true;
}

/** The hang a message is of, for whoever joins to go on with: when it started, and the message's id. */
export type ResumedHang = Required<Pick<HangNow, "startedAt" | "messageId">>;

interface Kept {
  roomId: RoomId;
  /** The message's id, which is kept before the message is written. */
  messageId: string;
  startedAt: string;
  /** Everyone who has been in the hang, in the order they first joined. */
  people: User[];
  /** Whether the room has written the message, and told everyone of it, or has seen it deleted, which leaves nothing to write. */
  posted: boolean;
  /** When the room found nobody left in the hang, once it has, which the message says from then. */
  endedAt?: string;
  /** Set from when the hang goes on after that until the message says so: such a hang ends again, once nobody is left in it. */
  resumed?: true;
  /** Set once anyone in the hang has invited someone into it, whom its message stays for though nobody joins. */
  invited?: true;
}

/** What the room tells everyone of a hang's message: that it's there, what it says now, or that it's gone. */
export type HangMessageFrame = Extract<ServerFrame, { type: "message.created" | "message.updated" | "message.deleted" }>;

/** Takes a hang's message from the room, telling everyone there, as the room deletes a message. */
export type RemoveMessage = (message: Message) => Promise<void>;

/** `people`, with whoever of `inIt` isn't among them after them: `people` itself when they all are. */
function withNewcomers(people: User[], inIt: User[]): User[] {
  const newcomers = inIt.filter(({ id }) => !people.some((person) => person.id === id));
  return newcomers.length > 0 ? [...people, ...newcomers] : people;
}

export class HangMessage {
  /** What's kept of the latest hang's message, once read from the object's storage. */
  private kept: Promise<Kept | undefined> | null = null;

  constructor(private readonly storage: DurableObjectStorage) {}

  /** The room whose hang the latest message is of, which the alarm goes by with nobody left in the hang. */
  async roomId(): Promise<RoomId | undefined> {
    return (await this.read())?.roomId;
  }

  /**
   * The hang that `userId` joins now, with nobody else in one, where it's the hang the latest
   * message is of going on: one the room hasn't found over, as when its object has come back since, or
   * has gone on since it did, or one they were in that it found over no longer than `HANG_RESUMED_MS`
   * ago. Undefined for a hang that starts now.
   */
  async resumed(userId: UserId, now = Date.now()): Promise<ResumedHang | undefined> {
    const kept = await this.read();
    if (!kept) return undefined;
    const back = kept.endedAt === undefined || kept.resumed === true || (now - Date.parse(kept.endedAt) <= HANG_RESUMED_MS && kept.people.some(({ id }) => id === userId));
    return back ? { startedAt: kept.startedAt, messageId: kept.messageId } : undefined;
  }

  /**
   * Brings the message in step with `hang`, the room's hang as it is, or null with nobody in one,
   * and has `tell` tell everyone in the room of each thing it writes, as it's written, so that nothing
   * written goes untold for what fails after it. A hang that starts gets a message, in the name of
   * whoever is first in it. Once nobody is left, the message says when the hang ended and who was in
   * it, and should the hang go on after all, that it's going on. A hang that nobody joined leaves
   * no message: `remove` takes it from the room. Whatever is thrown leaves what's kept as it was, for
   * the next time to make up for.
   */
  async keepUp(store: MessageStore, hang: HangNow | null, tell: (frames: HangMessageFrame[]) => void, remove: RemoveMessage): Promise<void> {
    const kept = await this.read();
    if (kept && kept.startedAt === hang?.startedAt) return tell(await this.goOn(store, kept, hang));
    // The hang the latest message is of is over, and one going on now is another.
    if (kept) tell(await this.end(store, kept, remove));
    if (hang) tell(await this.start(store, hang));
  }

  /**
   * Leaves the latest hang's message unwritten once the room has deleted it, as one of the messages
   * `ids` names: one whose write failed, and was saved all the same, isn't written again in its place.
   */
  async deleted(ids: string[]): Promise<void> {
    const kept = await this.read();
    if (kept && !kept.posted && ids.includes(kept.messageId)) await this.keep({ ...kept, posted: true });
  }

  /** Forgets the latest hang's message, as a deleted room's messages go. */
  async forget(): Promise<void> {
    await this.storage.delete(KEPT);
    this.kept = Promise.resolve(undefined);
  }

  private async start(store: MessageStore, { roomId, startedAt, people, messageId = sortableId(), invited }: HangNow): Promise<HangMessageFrame[]> {
    return this.post(store, await this.keep({ roomId, messageId, startedAt, people, posted: false, ...(invited && { invited }) }));
  }

  /** Writes the message `kept` names, of a hang that's going on, and answers it for everyone to be told of. */
  private async post(store: MessageStore, kept: Kept): Promise<HangMessageFrame[]> {
    const told = await this.write(store, kept, { startedAt: kept.startedAt });
    await this.keep({ ...kept, posted: true });
    return told;
  }

  /**
   * Writes the message `kept` names, which says `hang` of its hang, in the name of whoever was first
   * in it, and answers it for everyone to be told of. A write that failed may have been saved all the
   * same, as D1's can be: the room then has the message, which nobody was told of, and it's written
   * again as it is, for its change's number. Unless it has been deleted since, and kept for its thread's
   * replies.
   */
  private async write(store: MessageStore, kept: Kept, hang: MessageHang): Promise<HangMessageFrame[]> {
    const now = hang.endedAt ?? new Date().toISOString();
    const saved = await store.find(kept.messageId);
    const written = saved ? saved.huddle && (await store.updateHang(saved, hang, now)) : await store.createHang(kept.messageId, kept.people[0]!, BODY, hang, now);
    return written ? [{ type: "message.created", ...written }] : [];
  }

  /**
   * Keeps whoever has joined the hang since among those who've been in it, that someone has been
   * invited into it, once anyone has, and that it goes on, when its message says that it's over,
   * before anything is written. A write can fail for as long as the hang goes on, and whoever came
   * and went meanwhile was in it all the same, as it ends only once nobody is left in it again. A
   * message that isn't written yet is written, and one that says the hang is over says that it's
   * going on.
   */
  private async goOn(store: MessageStore, kept: Kept, hang: HangNow): Promise<HangMessageFrame[]> {
    const everyone = withNewcomers(kept.people, hang.people);
    const resumed = kept.endedAt !== undefined;
    const invited = kept.invited ?? hang.invited;
    const asKept = everyone === kept.people && resumed === (kept.resumed === true) && invited === kept.invited;
    const known = asKept ? kept : await this.keep({ ...kept, people: everyone, ...(resumed && { resumed }), ...(invited && { invited }) });
    if (!known.posted) return this.post(store, known);
    if (!resumed) return [];
    const told = await this.say(store, known.messageId, { startedAt: known.startedAt });
    const { endedAt: _, resumed: __, ...going } = known;
    await this.keep(going);
    return told;
  }

  /**
   * Has the message say that the hang is over, and who was in it, unless it says so already, of a
   * hang that hasn't gone on since. One that couldn't be written as the hang started is written
   * saying so. A hang that nobody joined leaves none instead.
   */
  private async end(store: MessageStore, { resumed, ...kept }: Kept, remove: RemoveMessage): Promise<HangMessageFrame[]> {
    if (kept.endedAt !== undefined && !resumed) return [];
    const takenBack = await this.takeBack(store, kept, remove);
    if (takenBack) return takenBack;
    const endedAt = new Date().toISOString();
    const over = { startedAt: kept.startedAt, endedAt, people: kept.people };
    const told = kept.posted ? await this.say(store, kept.messageId, over) : await this.write(store, kept, over);
    await this.keep({ ...kept, posted: true, endedAt });
    return told;
  }

  /**
   * Takes back the message of the hang `kept` is of, which is over, when nobody joined it: nobody but
   * whoever started it was in it, nobody was invited into it, and its message has no reply in its
   * thread and no boost. `remove` takes the message from the room, where the room has it, as it has one
   * that a failed write saved, and nothing is kept of the hang, which is then nobody's to go on
   * with. Answers what's left for everyone to be told of, or null when the message stays.
   */
  private async takeBack(store: MessageStore, kept: Kept, remove: RemoveMessage): Promise<HangMessageFrame[] | null> {
    if (kept.people.length > 1 || kept.invited) return null;
    const message = await store.find(kept.messageId);
    if (message && (message.thread || message.boosts.length > 0)) return null;
    if (message) await remove(message);
    const untold = message ? [] : await this.gone(store, kept.messageId);
    await this.forget();
    return untold;
  }

  /**
   * What tells everyone that the message `messageId` names is gone: its deletion, by the number the
   * room keeps for it, or nothing where the room keeps none, as of a message that was never written. A
   * deletion that failed may have been saved all the same, as D1's can be, with nobody told, and
   * whoever has heard of it, as when someone deleted the message themselves, loses nothing by hearing
   * it again.
   */
  private async gone(store: MessageStore, messageId: string): Promise<HangMessageFrame[]> {
    const seq = await store.deletionOf(messageId);
    return seq === null ? [] : [{ type: "message.deleted", messageId, seq }];
  }

  /** Has the message say `hang` of its hang, and answers it as it is then for everyone to be told. A message deleted since says nothing more, nor does one kept for its thread's replies. */
  private async say(store: MessageStore, messageId: string, hang: MessageHang): Promise<HangMessageFrame[]> {
    const message = await store.find(messageId);
    if (!message?.huddle) return [];
    return [{ type: "message.updated", ...(await store.updateHang(message, hang, hang.endedAt ?? new Date().toISOString())) }];
  }

  private read(): Promise<Kept | undefined> {
    return (this.kept ??= this.storage.get<Kept>(KEPT));
  }

  private async keep(kept: Kept): Promise<Kept> {
    await this.storage.put(KEPT, kept);
    this.kept = Promise.resolve(kept);
    return kept;
  }
}
