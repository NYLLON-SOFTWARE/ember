import type { UserId } from "@ember/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Listening, TURN_MESSAGES_READ, type Turn } from "../src/assistant/listening";
import type { AssistantAsk } from "../src/workspace-store";

// When the AI agent in a room's conversation takes its turn there: once the conversation goes quiet, and
// once for a burst of messages, never while it's answering there, and never after someone asked it
// something its answer covers.

const WAITS = { lullMs: 3_000, longestMs: 15_000, typingMs: 5_000 };
const SCOUT = "scout" as UserId;

/** A message by Ada that `bot` hears or is asked, in thread `threadId` if it's given. */
const ask = (messageId: string, { bot = SCOUT, threadId }: { bot?: UserId; threadId?: string } = {}): AssistantAsk => ({
  messageId,
  author: { id: "ada" as UserId, name: "Ada" },
  roomName: "general",
  botId: bot,
  ...(threadId !== undefined && { threadId }),
  listening: true,
});

/** A promise and what settles it, as a model that answers only once a test says so. */
function settling() {
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => (settle = resolve));
  return { settled, settle };
}

/**
 * A room's `Listening`, with the turns it takes and the questions it answers, which settle at once unless
 * `taking` or `answering` says otherwise, and when someone's tab last said they're `typing`, if they haven't
 * stopped since.
 */
function listening({ taking = async () => {}, answering = Promise.resolve() }: { taking?: () => Promise<void>; answering?: Promise<void> } = {}) {
  const turns: Turn[] = [];
  const answered: string[] = [];
  const typing: { saidAt: number | null } = { saidAt: null };
  const room = new Listening(
    async (turn) => {
      turns.push(turn);
      await taking();
    },
    async (question) => {
      answered.push(question.messageId);
      await answering;
    },
    (since) => typing.saidAt !== null && typing.saidAt >= since,
    WAITS,
  );
  /** The messages each turn read up to, the latest it heard, in the order they were taken. */
  const readUpTo = () => turns.map(({ heard }) => heard.at(-1)!.messageId);
  return { room, turns, answered, typing, readUpTo };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("The AI agent in a room's conversation", () => {
  it("takes one turn for a burst of messages, reading up to the latest, once the conversation has been quiet for a moment", async () => {
    const { room, readUpTo } = listening();

    room.heard(ask("1"));
    await vi.advanceTimersByTimeAsync(1_000);
    room.heard(ask("2"));
    await vi.advanceTimersByTimeAsync(2_000);
    room.heard(ask("3"));
    await vi.advanceTimersByTimeAsync(WAITS.lullMs - 1);
    expect(readUpTo()).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(readUpTo()).toEqual(["3"]);
    await vi.advanceTimersByTimeAsync(WAITS.longestMs);
    expect(readUpTo()).toEqual(["3"]);
  });

  it("keeps the messages it heard for its turn, oldest first, the latest it reads up to, and the others to read up to once that's deleted", async () => {
    const { room, turns } = listening();

    room.heard(ask("1"));
    room.heard(ask("2"));
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    room.heard(ask("3"));
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    expect(turns.map(({ heard }) => heard)).toEqual([[ask("1"), ask("2")], [ask("3")]]);

    // A turn reads no further back than the room's latest messages, so it keeps no more of them.
    for (let message = 1; message <= TURN_MESSAGES_READ + 5; message++) room.heard(ask(`busy ${message}`));
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    expect(turns.at(-1)!.heard.map(({ messageId }) => messageId)).toEqual(Array.from({ length: TURN_MESSAGES_READ }, (_, index) => `busy ${index + 6}`));
  });

  it("takes its turn in a busy conversation once the longest wait is up, however often people write", async () => {
    const { room, readUpTo } = listening();

    for (let message = 1; message <= 10; message++) {
      room.heard(ask(String(message)));
      await vi.advanceTimersByTimeAsync(2_000);
    }
    // The longest wait was up at 15 seconds, after the 8th, which came at 14.
    expect(readUpTo()).toEqual(["8"]);
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    expect(readUpTo()).toEqual(["8", "10"]);
  });

  it("waits while someone's typing, up to the longest wait", async () => {
    const { room, typing, readUpTo } = listening();
    // Their tab says so again each second, as what they've written changes.
    typing.saidAt = Date.now();
    const typist = setInterval(() => (typing.saidAt = Date.now()), 1_000);

    room.heard(ask("1"));
    await vi.advanceTimersByTimeAsync(WAITS.longestMs - 1);
    expect(readUpTo()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(readUpTo()).toEqual(["1"]);

    room.heard(ask("2"));
    await vi.advanceTimersByTimeAsync(WAITS.lullMs * 2);
    clearInterval(typist);
    typing.saidAt = null;
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    expect(readUpTo()).toEqual(["1", "2"]);
  });

  it("waits for a draft left unsent only as long as apps show its typing, rather than the longest wait", async () => {
    const { room, typing, readUpTo } = listening();
    // Their tab said they're typing once, and nothing more, as a draft left unsent says.
    typing.saidAt = Date.now();

    room.heard(ask("1"));
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    expect(readUpTo()).toEqual([]);
    // It looks again once the conversation could have gone quiet again, by when their typing no longer counts.
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    expect(readUpTo()).toEqual(["1"]);
    expect(WAITS.lullMs * 2).toBeLessThan(WAITS.longestMs);
  });

  it("reads nothing more while it takes its turn, then what came meanwhile, once it's quiet again", async () => {
    const model = settling();
    const { room, readUpTo } = listening({ taking: () => model.settled });

    room.heard(ask("1"));
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    room.heard(ask("2"));
    room.heard(ask("3"));
    await vi.advanceTimersByTimeAsync(WAITS.longestMs * 2);
    expect(readUpTo()).toEqual(["1"]);

    model.settle();
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    expect(readUpTo()).toEqual(["1", "3"]);
  });

  it("answers a question at once, outrunning the turn it's taking, whose answer it then leaves to say what it would", async () => {
    const model = settling();
    const { room, turns, answered } = listening({ taking: () => model.settled });

    room.heard(ask("1"));
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    expect(turns).toEqual([{ heard: [ask("1")], outrun: false }]);
    const asked = room.asked({ ...ask("2"), listening: undefined });
    expect(answered).toEqual(["2"]);
    expect(turns[0]!.outrun).toBe(true);

    model.settle();
    await asked;
  });

  it("forgets what it heard before a question, whose answer reads it, and reads only what came after, once it has answered", async () => {
    const model = settling();
    const { room, answered, readUpTo } = listening({ answering: model.settled });

    room.heard(ask("1"));
    const asked = room.asked({ ...ask("2"), listening: undefined });
    room.heard(ask("3"));
    await vi.advanceTimersByTimeAsync(WAITS.longestMs * 2);
    expect(answered).toEqual(["2"]);
    expect(readUpTo()).toEqual([]);

    model.settle();
    await asked;
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    expect(readUpTo()).toEqual(["3"]);

    room.asked({ ...ask("4"), listening: undefined });
    await vi.advanceTimersByTimeAsync(WAITS.longestMs * 2);
    expect(readUpTo()).toEqual(["3"]);
  });

  it("keeps each thread's conversation, and each bot's, apart from the room's", async () => {
    const model = settling();
    const { room, readUpTo } = listening({ answering: model.settled });

    void room.asked({ ...ask("1", { threadId: "t" }), listening: undefined });
    room.heard(ask("2"));
    room.heard(ask("3", { bot: "recap" as UserId }));
    room.heard(ask("4", { threadId: "t" }));
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    expect(readUpTo()).toEqual(["2", "3"]);

    model.settle();
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    expect(readUpTo()).toEqual(["2", "3", "4"]);
  });

  it("goes on taking turns after one fails", async () => {
    const { room, readUpTo } = listening({ taking: () => Promise.reject(new Error("the model is down")) });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    room.heard(ask("1"));
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    room.heard(ask("2"));
    await vi.advanceTimersByTimeAsync(WAITS.lullMs);
    expect(readUpTo()).toEqual(["1", "2"]);
    expect(logged).toHaveBeenCalledWith("A turn in a room's conversation failed:", new Error("the model is down"));
    logged.mockRestore();
  });
});
