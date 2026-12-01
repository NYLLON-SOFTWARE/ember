import type { AssistantAsk } from "../workspace-store";

// When the AI agent in a room's conversation, which reads every message people write there, takes its
// turn: once the conversation has gone quiet for a moment, it reads what's new there at once, and says
// something only if it can help, so that a burst of messages costs one question to its model. While it's
// answering there, as it does a question someone asked it by mentioning it, it reads nothing more, and
// once it's done it reads what came meanwhile. A question someone asks it there is answered at once, and
// outruns the turn it's taking, since the answer reads all the turn would. Each room keeps this in memory
// only, so a turn a room's object restarted before is lost, as the next message makes up for.

/** How long the listener waits for a conversation to go quiet, and for whoever's typing there to stop. */
export interface ListeningWaits {
  /** How long the conversation goes without a new message before it reads what's new. */
  lullMs: number;
  /** The longest it waits for that, from the first message it hasn't read, so that a busy room is read too. */
  longestMs: number;
  /**
   * How long someone's typing holds it after their tab last said they're typing, as apps stop showing
   * typing they haven't heard of for 5 seconds, so that a draft left unsent doesn't hold every turn.
   */
  typingMs: number;
}

/** The waits rooms take turns by. */
export const LISTENING_WAITS: ListeningWaits = { lullMs: 3_000, longestMs: 15_000, typingMs: 5_000 };

/**
 * How many of the room's latest messages a turn in its timeline reads at most: back to the first it
 * hasn't read, so that a busy room's burst is read whole, but never fewer than a question reads. A
 * conversation keeps as many of the messages it heard there.
 */
export const TURN_MESSAGES_READ = 50;

/**
 * A turn the listener takes in a conversation: reading it up to the latest message there that it
 * `heard` since it last read it, which it answers only if it can help, or, once that's deleted, the
 * latest of the others that's left, which `heard` keeps too, oldest first, back to the first. It's
 * `outrun` once someone asks it something there, whose answer it then leaves to say what it would have.
 */
export interface Turn {
  heard: AssistantAsk[];
  outrun: boolean;
}

/** A conversation as its listener takes turns in it, or answers what's asked there. */
interface Conversation {
  /** How many of the bot's answers there are being written: its turn, and those to questions. */
  answering: number;
  /** The turn it's taking there, if it is. */
  turn: Turn | null;
  /** The messages it heard there that it hasn't read, the latest `TURN_MESSAGES_READ` of them, oldest first. */
  heard: AssistantAsk[];
  /** When the first of those came, which the longest wait counts from. */
  since: number;
  /** The wait for a lull, while it's waiting for one. */
  timer: ReturnType<typeof setTimeout> | null;
}

/** How a conversation is known: by the bot, and the thread it's in, or the room's own timeline. */
const keyOf = ({ botId, threadId }: AssistantAsk) => `${botId} ${threadId ?? ""}`;

/**
 * The turns @ember and the agents take in a room's conversations, and the questions they're asked
 * there: each turn is `take`n, and each question `answer`ed, as the room does them, and a conversation
 * someone's said they're `typing` in since a moment ago isn't quiet yet.
 */
export class Listening {
  private readonly conversations = new Map<string, Conversation>();

  constructor(
    private readonly take: (turn: Turn) => Promise<void>,
    private readonly answer: (ask: AssistantAsk) => Promise<void>,
    private readonly typing: (since: number) => boolean,
    private readonly waits: ListeningWaits = LISTENING_WAITS,
  ) {}

  /**
   * Answers `ask`, which someone asked, at once, outrunning the turn its bot is taking in the
   * conversation, and forgetting what it heard there before, as the answer reads all of that.
   */
  asked(ask: AssistantAsk): Promise<void> {
    const key = keyOf(ask);
    const conversation = this.conversationOf(key);
    if (conversation.turn) conversation.turn.outrun = true;
    conversation.heard = [];
    this.stopWaiting(conversation);
    return this.during(key, conversation, () => this.answer(ask));
  }

  /** Has the bot read the conversation `ask` is in, up to it, once it's quiet there, and it's answering nothing there. */
  heard(ask: AssistantAsk): void {
    const key = keyOf(ask);
    const conversation = this.conversationOf(key);
    if (conversation.heard.length === 0) conversation.since = Date.now();
    conversation.heard.push(ask);
    if (conversation.heard.length > TURN_MESSAGES_READ) conversation.heard.shift();
    this.waitForLull(key, conversation);
  }

  private conversationOf(key: string): Conversation {
    let conversation = this.conversations.get(key);
    if (!conversation) this.conversations.set(key, (conversation = { answering: 0, turn: null, heard: [], since: 0, timer: null }));
    return conversation;
  }

  /** Waits for the conversation to go quiet afresh, but no longer than the longest wait, unless the bot's answering there, after which it waits. */
  private waitForLull(key: string, conversation: Conversation): void {
    this.stopWaiting(conversation);
    if (conversation.heard.length === 0 || conversation.answering > 0) return;
    const left = conversation.since + this.waits.longestMs - Date.now();
    conversation.timer = setTimeout(() => this.lull(key, conversation), Math.max(0, Math.min(this.waits.lullMs, left)));
  }

  private stopWaiting(conversation: Conversation): void {
    if (conversation.timer !== null) clearTimeout(conversation.timer);
    conversation.timer = null;
  }

  /** Takes the bot's turn once it's quiet, or waits on while someone's typing, until the longest wait is up. */
  private lull(key: string, conversation: Conversation): void {
    conversation.timer = null;
    const left = conversation.since + this.waits.longestMs - Date.now();
    if (this.typing(Date.now() - this.waits.typingMs) && left > 0) {
      conversation.timer = setTimeout(() => this.lull(key, conversation), Math.min(this.waits.lullMs, left));
      return;
    }
    const { heard } = conversation;
    if (heard.length === 0) return;
    conversation.heard = [];
    const turn: Turn = { heard, outrun: false };
    conversation.turn = turn;
    this.during(key, conversation, async () => {
      try {
        await this.take(turn);
      } finally {
        conversation.turn = null;
      }
    }).catch((error: unknown) => console.error("A turn in a room's conversation failed:", error));
  }

  /** Does `work`, an answer of the bot's in the conversation, then reads what it heard meanwhile, or forgets the conversation. */
  private async during(key: string, conversation: Conversation, work: () => Promise<void>): Promise<void> {
    conversation.answering++;
    try {
      await work();
    } finally {
      conversation.answering--;
      if (conversation.answering === 0) {
        if (conversation.heard.length > 0) this.waitForLull(key, conversation);
        else this.conversations.delete(key);
      }
    }
  }
}
