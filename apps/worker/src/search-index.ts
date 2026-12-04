import { CJK_CHARACTER, SEARCH_LIMIT, type RoomId, type SearchSort, type UserId } from "@ember/protocol";
import { DurableObject } from "cloudflare:workers";
import { openDb, statement, type Db, type Statement, type Value } from "./db";
import type { Env } from "./env";
import { keyedText, matchOf, pairedKeyedText, plainText, runsOf, termsOf, unkeyed, wordsOf, type Readers, type RoomReaders } from "./search-words";
import { workspace } from "./workspace";

// The search index (search-migrations/): every message's plain text in one FTS5 table, an open room's as
// it is and the rest's words under keys, with runs of Chinese, Japanese and Korean characters as pairs of
// them (search-words.ts), what search results show of it and what search filters narrow a search by,
// which rooms keep up to date from their logs of the messages written, edited and deleted, and of their
// boosts (room-log.ts).

/** What search filters narrow a search by, of a message (store.ts `searchFactsOf`). */
export interface SearchFacts {
  creatorId: UserId;
  /** The id of the message whose thread it's in, its own for a message with replies, or null for one in none. */
  threadId: string | null;
  hasLink: boolean;
  hasFile: boolean;
  /** Everyone it mentions, once each. */
  mentionIds: UserId[];
}

/**
 * What the index keeps of a message: when it was written, which orders the index, its plain text, what
 * search results show of it, and what search filters narrow a search by.
 */
export interface IndexedMessage extends SearchFacts {
  id: string;
  createdAt: string;
  text: string;
  /** The message's row as its room keeps it, boosts and all, as JSON, or null for one too big to keep (store.ts `indexable`). */
  message: string | null;
}

/** What a search asks the index for: messages with its words that meet its filters, a page at a time. */
export interface IndexSearch {
  /** Its words (`searchWords`), every one of which a message has to have, or none for a search of filters alone. */
  words: string[];
  /** The rooms whose messages it can find. */
  roomIds: RoomId[];
  /** Whose search it is: someone in its rooms, whose key finds their DMs' words. */
  searcherId: UserId;
  /** Only messages this person wrote. */
  creatorId?: UserId;
  /** Only messages that include this person: that mention them, are in the rooms `directIds` lists, their DMs, or are in threads they've written in. */
  includes?: { userId: UserId; directIds: RoomId[] };
  hasLink?: boolean;
  hasFile?: boolean;
  inThread?: boolean;
  sort: SearchSort;
  /** Only the matches past this one's number, in the order sorted, for the page after the one it ends. */
  after: number | null;
}

/**
 * A message that has every word searched for and meets its filters, in a room, with what search results
 * show of it as the index last took it, or null when the index took it before it kept that, or it was too
 * big to keep, and the words it matched, as its text has them.
 */
export interface SearchHit {
  number: number;
  messageId: string;
  roomId: RoomId;
  message: string | null;
  words: string[];
}

/** A page of hits, and the number of the last when there are more after it. */
export interface SearchPage {
  hits: SearchHit[];
  next: number | null;
}

/** How many messages of a millisecond the index can number apart (search-migrations/0001_search_index.sql). */
const PER_MILLISECOND = 1024;

/** What a deleted room's place in its log becomes, past any call it made before. */
const FORGOTTEN = Number.MAX_SAFE_INTEGER;

/**
 * How long ago the messages the index keeps under their room's keys as soon as it hears who can read the
 * room can be from, and how many of them it takes at most: it keeps earlier ones under them a few at a
 * time (`REKEYED_PER_RUN`).
 */
const REKEYED_AT_ONCE_MS = 60 * 60 * 1000;
const MOST_REKEYED_AT_ONCE = 200;

/**
 * How many messages taken before their rooms' words were kept under keys the index keeps under them a
 * run, or pairs the characters of (`pair`), and how long it waits between runs: 3,000 a day, each writing
 * about three rows, half what taking a new message writes, so about a tenth of the 100,000 rows Workers
 * Free lets a day write, which running out of stops Ember until midnight UTC.
 */
const REKEYED_PER_RUN = 125;
const REKEY_RUNS_EVERY_MS = 60 * 60 * 1000;

/**
 * How many of the messages the index took before it paired runs of Chinese, Japanese and Korean
 * characters (search migration 0007) the walk reads a run, to find the ones with such runs, which it
 * pairs as far as the run's `REKEYED_PER_RUN` goes, passing the rest without a write. Each is a row read,
 * and one more for what's kept of one it hasn't paired, so a day's runs read about a twentieth of the 5
 * million rows Workers Free lets a day read.
 */
const PAIRING_READS_PER_RUN = 5_000;

/**
 * How many of the rooms the index holds messages of but hasn't heard about, as those it held before this
 * release, the walk asks about a run, and how many of the run's messages hearing about one takes: it
 * writes about nine rows, as keeping three messages under keys does.
 */
const ROOMS_HEARD_PER_RUN = 40;
const REKEYS_A_ROOM_HEARD = 3;

/** Where the index keeps when the walk's next run is due, in milliseconds since the epoch, while it has one. */
const REKEY_DUE = "rekeyDue";

/** How many rooms that send it messages it asks the Workspace about a call, how many calls it makes before it leaves the rest to its alarm, and how long it waits when one fails. */
const ROOMS_PER_ASK = 100;
const ASKS_PER_RUN = 10;
const ASK_AGAIN_MS = 60 * 1000;

/** How many unpaired message bodies `pair` reads per batch so memory stays bounded while remote queries stay few. */
const PAIRING_CHUNK = 25;

/** A room the index holds messages of but hasn't heard about, and its place in its log, `FORGOTTEN` once it's deleted. */
type UnheardRoom = { room_id: RoomId; seq: number };

/** A message whose words the index keeps plainly, ready to rekey. */
type PlainMessage = { number: number; paired: number; body: string };

/** A statement's SQL and the values it binds, in order. */
export interface SearchStatement {
  sql: string;
  values: Value[];
}

/** A condition on a message, `search_messages`, with the values it binds, in order. */
type Condition = [sql: string, ...values: Value[]];

/**
 * A message that includes someone, ?1, ?2 and ?3 by turns: it mentions them, it's in a room the JSON
 * array ?2 lists, or it's in a thread they've written in.
 */
const INCLUDES = `(EXISTS (SELECT 1 FROM search_mentions WHERE search_mentions.id = search_messages.id AND search_mentions.user_id = ?)
    OR search_messages.room_id IN (SELECT value FROM json_each(?))
    OR EXISTS (SELECT 1 FROM search_messages AS theirs WHERE theirs.thread_id = search_messages.thread_id AND theirs.creator_id = ?))`;

/** What a search's filters say a message it finds is like: each condition, one a filter, so no statement has to skip one it doesn't have. */
function filtersOf({ creatorId, includes, hasLink, hasFile, inThread }: IndexSearch): Condition[] {
  const conditions: Condition[] = [];
  if (creatorId !== undefined) conditions.push(["search_messages.creator_id = ?", creatorId]);
  if (includes !== undefined) conditions.push([INCLUDES, includes.userId, JSON.stringify(includes.directIds), includes.userId]);
  if (hasLink) conditions.push(["search_messages.has_link = 1"]);
  if (hasFile) conditions.push(["search_messages.has_file = 1"]);
  if (inThread) conditions.push(["search_messages.thread_id IS NOT NULL"]);
  return conditions;
}

/** `conditions` as one, which a message meets when it meets them all, with the values they bind, in order. */
const allOf = (conditions: Condition[]) => ({ met: conditions.map(([sql]) => sql).join(" AND "), values: conditions.flatMap(([, ...values]) => values) });

/**
 * The index a search of filters alone reads a room's messages by, in the order of their numbers, and the
 * filter whose messages are all it holds, if it has one: someone's messages in the room, or the room's
 * with files, with links or in threads (search migration 0004), for the first of those filters the search
 * has, or else all the room's (0001). Each starts with the room, so reading one room's messages by it
 * reads none of another's, as an index of someone's messages in every room would.
 */
function walkOf({ creatorId, hasLink, hasFile, inThread }: IndexSearch): { index: string; holds: Condition[] } {
  if (creatorId !== undefined) return { index: "index_search_messages_on_room_id_and_creator_id_and_id", holds: [["search_messages.creator_id = ?", creatorId]] };
  if (hasFile) return { index: "index_search_messages_with_files_on_room_id_and_id", holds: [["search_messages.has_file = 1"]] };
  if (hasLink) return { index: "index_search_messages_with_links_on_room_id_and_id", holds: [["search_messages.has_link = 1"]] };
  if (inThread) return { index: "index_search_messages_in_threads_on_room_id_and_id", holds: [["search_messages.thread_id IS NOT NULL"]] };
  return { index: "index_search_messages_on_room_id_and_id", holds: [] };
}

const ORDERS = { newest: { direction: "DESC", past: "<" }, oldest: { direction: "ASC", past: ">" } } as const;

/** A message a search finds, before what results show of it is read. */
const FOUND = `search_messages.id AS number, search_messages.message_id AS messageId, search_messages.room_id AS roomId`;

/**
 * The statement a search runs to find a page of messages and one more, which says there's another page,
 * newest or oldest first, past the number it starts after, if any, finding its words plainly or under one
 * of `keys`. It's the one statement whatever the rooms it doesn't look in hold: were another to run when
 * their messages left the page short, the time a search took would tell the searcher what's written in
 * rooms they can't read. A search of filters alone reads nothing of those rooms, but one with words still
 * passes over their matches kept plainly, open rooms' and those it took before it heard who can read
 * their rooms and hasn't kept under keys yet (`hear`), so the time it takes grows with how many of those
 * have its words (`wordsStatement`).
 */
export function searchStatement(search: IndexSearch, keys: number[]): SearchStatement {
  const words = wordsSearched(search);
  return words.length === 0 ? filtersStatement(search) : wordsStatement(search, matchOf(words, keys));
}

/**
 * The words `search` has, split again at spaces and NULs, which a caller could leave in one: SQLite would
 * end a query at a NUL.
 */
const wordsSearched = ({ words }: IndexSearch) => words.flatMap((word) => word.split(/[\s\0]+/u)).filter((word) => word !== "");

/**
 * A search with words walks the messages that match `match`, its FTS5 query, in order, with nothing to
 * sort, and keeps the ones in its rooms that meet its filters. The words of open rooms are kept plainly,
 * in lists that don't tell rooms apart, so it passes over the matches in other rooms on its way, each a
 * row's read, as it does those in rooms whose words were kept plainly before they were kept under keys.
 */
function wordsStatement(search: IndexSearch, match: string): SearchStatement {
  const { met, values } = allOf([["search_messages.room_id IN (SELECT value FROM json_each(?))", JSON.stringify(search.roomIds)], ...filtersOf(search)]);
  const { direction, past } = ORDERS[search.sort];
  const startingAfter = search.after === null ? "" : ` AND search_index.rowid ${past} ?`;
  return {
    // A CROSS JOIN is read in the order written, so SQLite can't start from someone's messages instead, which it would have to sort.
    sql: `SELECT ${FOUND} FROM search_index CROSS JOIN search_messages ON search_messages.id = search_index.rowid
      WHERE ${met} AND search_index MATCH ?${startingAfter} ORDER BY search_index.rowid ${direction} LIMIT ${SEARCH_LIMIT + 1}`,
    values: [...values, match, ...(search.after === null ? [] : [search.after])],
  };
}

/**
 * A search of filters alone reads its rooms' messages in order and keeps the ones that meet its filters,
 * each room's through an index that starts with the room (`walkOf`). So it reads no message of a room it
 * doesn't look in, none of which has a say in how long it takes, and its own rooms' only as far as its
 * page goes, with nothing to sort. A recursive query puts the rooms' messages in one order: its queue,
 * ordered by number, starts with each room's first message, and whichever it takes, the next of that room
 * takes its place. Each is looked up on its own, since reading on through a room's messages would end on
 * the one after its last, another room's.
 */
function filtersStatement(search: IndexSearch): SearchStatement {
  const { direction, past } = ORDERS[search.sort];
  const { index, holds } = walkOf(search);
  /** The number of the first message the index holds that meets `conditions`, which say which room's and past which. */
  const firstOf = (...conditions: Condition[]) => {
    const { met, values } = allOf([...conditions, ...holds]);
    return { sql: `(SELECT search_messages.id FROM search_messages INDEXED BY ${index} WHERE ${met} ORDER BY search_messages.id ${direction} LIMIT 1)`, values };
  };
  const startingAfter: Condition[] = search.after === null ? [] : [[`search_messages.id ${past} ?`, search.after]];
  const first = firstOf(["search_messages.room_id = rooms.value"], ...startingAfter);
  const next = firstOf(["search_messages.room_id = walked.room_id"], [`search_messages.id ${past} walked.id`]);
  const filters = allOf(filtersOf(search));
  return {
    // A room with no message left has no number, which ends its walk. LIMIT -1 keeps SQLite 3.45 from
    // dropping the recursive CTE's ORDER BY while leaving it a lazy co-routine. The CROSS JOIN keeps the walk's order.
    sql: `WITH RECURSIVE walked AS (
        SELECT ${first.sql} AS id, rooms.value AS room_id FROM json_each(?) AS rooms
        UNION ALL
        SELECT ${next.sql}, walked.room_id FROM walked WHERE walked.id IS NOT NULL
        ORDER BY id ${direction} LIMIT -1
      )
      SELECT ${FOUND} FROM walked CROSS JOIN search_messages ON search_messages.id = walked.id${filters.met && ` WHERE ${filters.met}`}
      LIMIT ${SEARCH_LIMIT + 1}`,
    // Each room once, or its messages would be found as often as it's listed.
    values: [...first.values, JSON.stringify([...new Set(search.roomIds)]), ...next.values, ...filters.values],
  };
}

/**
 * What results show of each of the messages whose numbers the JSON array ?2 lists, with their text as the
 * index has it, each word that matches the FTS5 query ?1 between the control characters U+0001 and U+0002.
 */
const MARKED_PAGE = `SELECT search_index.rowid AS number, search_messages.message, highlight(search_index, 0, char(1), char(2)) AS marked
  FROM search_index JOIN search_messages ON search_messages.id = search_index.rowid
  WHERE search_index MATCH ?1 AND search_index.rowid IN (SELECT value FROM json_each(?2))`;

/** What results show of each of the messages whose numbers the JSON array ?1 lists, for a search of filters alone. */
const PAGE = `SELECT id AS number, message, NULL AS marked FROM search_messages WHERE id IN (SELECT value FROM json_each(?1))`;

/** The most words a hit says it matched. */
const MOST_WORDS = 20;

/** The marks `MARKED_PAGE` has each matching word between. */
const OPENING_MARK = "\u0001";
const CLOSING_MARK = "\u0002";

/**
 * What `marked` has between each opening mark and the first closing mark after it, where that's anything,
 * in order. A message's own text can have the marks too, as many as it likes, so each is looked for from
 * where the last was found, and an opening mark that nothing closes ends the walk: a regular expression
 * would read on to the end of the text from every opening mark after it as well.
 */
function* betweenMarks(marked: string): Generator<string> {
  let closing = -1;
  for (let opening = marked.indexOf(OPENING_MARK); opening !== -1; opening = marked.indexOf(OPENING_MARK, closing + 1)) {
    closing = marked.indexOf(CLOSING_MARK, opening + 1);
    if (closing === -1) return;
    if (closing > opening + 1) yield marked.slice(opening + 1, closing);
  }
}

/**
 * The words a match matched, as its text has them: the words `marked` has between marks, but for its runs
 * of Chinese, Japanese and Korean characters, which are `runs`, the search's own (`unkeyed`).
 */
function* wordsMatched(marked: string | null, runs: string[]): Generator<string> {
  yield* runs;
  for (const match of betweenMarks(marked ?? "")) yield* unkeyed(match);
}

/** The words a match matched (`wordsMatched`), once each however they're cased. */
function wordsMarked(marked: string | null, runs: string[]): string[] {
  const words = new Map<string, string>();
  for (const word of wordsMatched(marked, runs)) {
    if (words.size === MOST_WORDS) break;
    if (!words.has(word.toLowerCase())) words.set(word.toLowerCase(), word);
  }
  return [...words.values()];
}

/**
 * The keys room ?1's messages keep their words under (search-migrations/0005_search_readers.sql): its own,
 * for its members, or those of the people it lists, in order. None for a room everyone can read.
 */
const KEYS_OF_ROOM = `SELECT search_keys.key FROM search_readers JOIN search_keys ON search_keys.room_id = search_readers.room_id
    WHERE search_readers.room_id = ?1 AND search_readers.people IS NULL
  UNION ALL
  SELECT search_keys.key FROM search_readers, json_each(search_readers.people) AS people JOIN search_keys ON search_keys.user_id = people.value
    WHERE search_readers.room_id = ?1
  ORDER BY 1`;

/**
 * The keys of the words a search in the rooms the JSON array ?1 lists can find, in order: each room's
 * that has one, whoever can read it now, as its words may still be kept under it, and searcher ?2's, when
 * one of the rooms keeps its words under its people's.
 */
const KEYS_FOR_SEARCH = `SELECT key FROM search_keys WHERE room_id IN (SELECT value FROM json_each(?1))
  UNION
  SELECT key FROM search_keys
    WHERE user_id = ?2 AND EXISTS (SELECT 1 FROM search_readers WHERE room_id IN (SELECT value FROM json_each(?1)) AND people IS NOT NULL)
  ORDER BY 1`;

/**
 * The largest number given yet to a message of each millisecond the JSON array ?1 lists as its first
 * number, if any has one.
 */
const LATEST_NUMBERS = `SELECT firsts.value AS first, (SELECT max(id) FROM search_messages WHERE id BETWEEN firsts.value AND firsts.value + ${PER_MILLISECOND - 1}) AS latest
  FROM json_each(?1) AS firsts`;

/**
 * Up to ?4 of room ?1's messages numbered below ?2 and from ?3 whose words the index keeps plainly,
 * newest first, with what it keeps of them, and whether it has paired their characters (`termsOf`).
 */
const PLAIN_MESSAGES = `SELECT search_messages.id AS number, search_messages.paired, search_index.body FROM search_messages JOIN search_index ON search_index.rowid = search_messages.id
  WHERE search_messages.room_id = ?1 AND search_messages.id < ?2 AND search_messages.id >= ?3 AND search_messages.keyed = 0
  ORDER BY search_messages.id DESC LIMIT ?4`;

/**
 * Up to ?2 of the messages numbered below ?1, newest first, with whether the index keeps their words
 * under keys and has paired their characters (`termsOf`): those it has paired since too, as an edit
 * does, so a run reads no more of them than it takes, however many those are.
 */
const MESSAGES_BELOW = `SELECT id AS number, keyed, paired FROM search_messages WHERE id < ?1 ORDER BY id DESC LIMIT ?2`;

/** The first number a message of the millisecond of `createdAt` can have. */
const firstNumber = (createdAt: string) => Date.parse(createdAt) * PER_MILLISECOND;

const byTime = (a: IndexedMessage, b: IndexedMessage) => firstNumber(a.createdAt) - firstNumber(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The statements that keep each of `plain`'s messages under `keys` instead of plainly, pairing their characters if they aren't. */
function rekeyStatements(plain: PlainMessage[], keys: number[]): Statement[] {
  if (plain.length === 0) return [];
  const statements: Statement[] = [];
  for (const { number, paired, body } of plain) {
    statements.push(
      statement(`DELETE FROM search_index WHERE rowid = ?`, number),
      statement(`INSERT INTO search_index (rowid, body) VALUES (?, ?)`, number, keyedText(paired ? wordsOf(body) : termsOf(body), keys)),
    );
  }
  statements.push(statement(`UPDATE search_messages SET keyed = 1, paired = 1 WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(plain.map(({ number }) => number))));
  return statements;
}

/**
 * Searches every room's messages at once, so a search costs one query however many rooms someone is in.
 * It has an object of its own, as an FTS5 query over a large index can take milliseconds, which nothing
 * else should wait for, and on Cloudflare its tables live in its own storage even when everyone else's
 * are in D1 (`SEARCH_MIGRATIONS`). Mutations serialize through `serially` and commit each unit of work
 * as one `Db.batch` transaction, while searches read without waiting.
 */
export class SearchIndex extends DurableObject<Env> {
  private readonly db: Db;
  /** Mutations in flight, run in turn so no read-then-write interleaves across awaits. */
  private queue: Promise<unknown> = Promise.resolve();
  /** The rooms that have sent the index messages before it heard who can read them, which it asks about at once (`hearNow`). */
  private readonly sending = new Set<RoomId>();
  /** The Workspace being asked who can read rooms, while it is (`hearSending`, `hearSome`). */
  private asking: Promise<void> | null = null;
  /** When the index asks about the rooms that have sent it messages again, after a question about them failed, or 0. */
  private askAgainAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = openDb(env, ctx.storage, "search");
    // A copy that updates, or comes back to this release, holds rooms it hasn't heard about, which its walk
    // asks about, and messages whose characters it hasn't paired, which its walk pairs.
    void ctx.blockConcurrencyWhile(async () => {
      if (((await this.unheard()) || (await this.pairing())) && (await ctx.storage.get(REKEY_DUE)) === undefined) {
        await ctx.storage.put(REKEY_DUE, Date.now());
      }
      await this.wakeForNext();
    });
  }

  /** Runs `work` after any mutation already under way, keeping failures from stalling the queue. */
  private serially<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }

  /**
   * Takes room `roomId`'s log up to its change `seq`: `messages`, as they are now, and the messages
   * `deletedIds` names, which are gone. A message keeps its number when it's edited. A call the room made
   * before one the index has taken, or after the room was deleted, changes nothing. Its writes commit as
   * one batch, serialized against other mutations. The index then asks who can read the room, if it hasn't
   * heard, and until it does keeps its words plainly.
   */
  async apply(roomId: RoomId, seq: number, messages: IndexedMessage[], deletedIds: string[]): Promise<void> {
    const unheard = await this.serially(async () => {
      const [taken] = await this.db.all<{ seq: number; heard: number }>(`SELECT seq, heard FROM search_rooms WHERE room_id = ?`, roomId);
      if (taken && taken.seq >= seq) return false;
      const indexed =
        messages.length === 0
          ? []
          : await this.db.all<{ id: number; message_id: string }>(
              `SELECT id, message_id FROM search_messages WHERE message_id IN (SELECT value FROM json_each(?))`,
              JSON.stringify(messages.map(({ id }) => id)),
            );
      const known = new Map(indexed.map((row) => [row.message_id, row.id]));
      const added = await this.numbered(messages.filter(({ id }) => !known.has(id)));
      const keys = await this.keysOf(roomId);
      const statements: Statement[] = [];
      if (known.size > 0 || deletedIds.length > 0) {
        const replaced = JSON.stringify([...known.keys(), ...deletedIds]);
        statements.push(
          statement(`DELETE FROM search_index WHERE rowid IN (SELECT id FROM search_messages WHERE message_id IN (SELECT value FROM json_each(?)))`, replaced),
          statement(`DELETE FROM search_mentions WHERE id IN (SELECT id FROM search_messages WHERE message_id IN (SELECT value FROM json_each(?)))`, replaced),
        );
      }
      if (deletedIds.length > 0) {
        statements.push(statement(`DELETE FROM search_messages WHERE message_id IN (SELECT value FROM json_each(?))`, JSON.stringify(deletedIds)));
      }
      // A message each, since a JSON array of them all could pass the 2 MB a value can take.
      for (const { id, text, message, creatorId, threadId, hasLink, hasFile, mentionIds } of messages) {
        const number = known.get(id) ?? added.get(id);
        if (number === undefined) continue;
        const facts: Value[] = [creatorId, threadId, hasLink ? 1 : 0, hasFile ? 1 : 0, keys.length > 0 ? 1 : 0];
        if (known.has(id)) {
          statements.push(statement(`UPDATE search_messages SET message = ?, creator_id = ?, thread_id = ?, has_link = ?, has_file = ?, keyed = ?, paired = 1 WHERE id = ?`, message, ...facts, number));
        } else {
          statements.push(statement(`INSERT INTO search_messages (id, message_id, room_id, message, creator_id, thread_id, has_link, has_file, keyed, paired) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`, number, id, roomId, message, ...facts));
        }
        statements.push(statement(`INSERT INTO search_index (rowid, body) VALUES (?, ?)`, number, keys.length > 0 ? keyedText(termsOf(text), keys) : plainText(text)));
        if (mentionIds.length > 0) {
          statements.push(statement(`INSERT OR IGNORE INTO search_mentions (id, user_id) SELECT ?, value FROM json_each(?)`, number, JSON.stringify(mentionIds)));
        }
      }
      statements.push(statement(`INSERT INTO search_rooms (room_id, seq) VALUES (?, ?) ON CONFLICT (room_id) DO UPDATE SET seq = excluded.seq`, roomId, seq));
      await this.db.batch(statements);
      return !taken?.heard;
    });
    if (unheard) this.hearNow(roomId);
  }

  /**
   * Numbers each of `messages` after the latest number of its millisecond, or as its first, oldest first,
   * by id. A millisecond can number 1,024 apart; one with more leaves the rest out, as it does a message
   * whose time can't be read.
   */
  private async numbered(messages: IndexedMessage[]): Promise<Map<string, number>> {
    if (messages.length === 0) return new Map();
    const firsts = JSON.stringify([...new Set(messages.map(({ createdAt }) => firstNumber(createdAt)))]);
    const numbers = await this.db.all<{ first: number; latest: number | null }>(LATEST_NUMBERS, firsts);
    const latest = new Map(numbers.map(({ first, latest }) => [first, latest]));
    const added = new Map<string, number>();
    for (const message of messages.sort(byTime)) {
      const first = firstNumber(message.createdAt);
      if (Number.isNaN(first)) {
        console.warn(`Left message ${message.id} out of the search index: its time, ${message.createdAt}, can't be read`);
        continue;
      }
      const previous = latest.get(first);
      const number = previous === null || previous === undefined ? first : previous + 1;
      if (number >= first + PER_MILLISECOND) {
        console.warn(`Left message ${message.id} out of the search index: more than ${PER_MILLISECOND} were written in its millisecond`);
        continue;
      }
      latest.set(first, number);
      added.set(message.id, number);
    }
    return added;
  }

  /**
   * Keeps the words of each room `rooms` lists as who can read it says from now on, as the Workspace
   * tells the index as a room's kind changes (`hear`), but for a room the Workspace no longer has.
   */
  async setReadersOf(rooms: RoomReaders[]): Promise<void> {
    await this.serially(async () => {
      for (const { roomId, readers } of rooms) if (readers !== null) await this.hear(roomId, readers);
    });
    await this.wakeForNext();
  }

  /**
   * Notes the index has heard who can read room `roomId`, unless it's deleted, and keeps its words as
   * `readers` says from now on. When that changes how it keeps them, it keeps the room's messages of the
   * last hour under its keys at once, up to `MOST_REKEYED_AT_ONCE` of them, and leaves any earlier ones it
   * keeps plainly to the walk (`walk`), or ends the room's walk once everyone can read it.
   * Must be called inside `serially`.
   */
  private async hear(roomId: RoomId, readers: Readers): Promise<void> {
    const [rooms, keptRows] = (await this.db.batch([
      statement(`SELECT seq, heard FROM search_rooms WHERE room_id = ?`, roomId),
      statement(`SELECT people FROM search_readers WHERE room_id = ?`, roomId),
    ])) as [Array<{ seq: number; heard: number }>, Array<{ people: string | null }>];
    const room = rooms[0];
    if (room?.seq === FORGOTTEN) return;
    // A room it holds no messages of takes them from its log's first change on, numbered from 1.
    const markHeard: Statement[] = !room
      ? [statement(`INSERT INTO search_rooms (room_id, seq, heard) VALUES (?, 0, 1)`, roomId)]
      : room.heard === 0
        ? [statement(`UPDATE search_rooms SET heard = 1 WHERE room_id = ?`, roomId)]
        : [];
    const kept = keptRows[0];
    if (readers === "everyone") {
      const statements = [...markHeard];
      if (kept) statements.push(statement(`DELETE FROM search_readers WHERE room_id = ?`, roomId), statement(`DELETE FROM search_rekeys WHERE room_id = ?`, roomId));
      if (statements.length > 0) await this.db.batch(statements);
      return;
    }
    const people = readers === "members" ? null : JSON.stringify([...new Set(readers)]);
    if (kept && kept.people === people) {
      if (markHeard.length > 0) await this.db.batch(markHeard);
      return;
    }
    // A key, once given, stays the room's or the person's, so giving one before the rest commits is harmless.
    const since = (Date.now() - REKEYED_AT_ONCE_MS) * PER_MILLISECOND;
    const keyQuery =
      people === null
        ? [
            statement(`INSERT INTO search_keys (room_id) VALUES (?) ON CONFLICT DO NOTHING`, roomId),
            statement(`SELECT key FROM search_keys WHERE room_id = ? ORDER BY 1`, roomId),
          ]
        : [
            statement(`INSERT INTO search_keys (user_id) SELECT value FROM json_each(?) WHERE true ON CONFLICT DO NOTHING`, people),
            statement(`SELECT key FROM search_keys WHERE user_id IN (SELECT value FROM json_each(?)) ORDER BY 1`, people),
          ];
    const [, keyRows, plainAll, olderRows] = (await this.db.batch([
      ...keyQuery,
      statement(PLAIN_MESSAGES, roomId, FORGOTTEN, since, MOST_REKEYED_AT_ONCE + 1),
      statement(`SELECT id FROM search_messages WHERE room_id = ? AND id < ? AND keyed = 0 ORDER BY id DESC LIMIT 1`, roomId, since),
    ])) as [unknown, Array<{ key: number }>, PlainMessage[], Array<{ id: number }>];
    const keys = keyRows.map(({ key }) => key);
    const toRekey = keys.length === 0 ? [] : plainAll.slice(0, MOST_REKEYED_AT_ONCE);
    const newest = keys.length === 0 ? null : plainAll.length > MOST_REKEYED_AT_ONCE ? plainAll[MOST_REKEYED_AT_ONCE]!.number : (olderRows[0]?.id ?? null);
    const statements: Statement[] = [
      ...markHeard,
      statement(`INSERT INTO search_readers (room_id, people) VALUES (?, ?) ON CONFLICT (room_id) DO UPDATE SET people = excluded.people`, roomId, people),
      ...rekeyStatements(toRekey, keys),
      newest === null
        ? statement(`DELETE FROM search_rekeys WHERE room_id = ?`, roomId)
        : statement(`INSERT INTO search_rekeys (room_id, before) VALUES (?, ?) ON CONFLICT (room_id) DO UPDATE SET before = excluded.before`, roomId, newest + 1),
    ];
    await this.db.batch(statements);
    if (newest !== null && (await this.ctx.storage.get(REKEY_DUE)) === undefined) await this.ctx.storage.put(REKEY_DUE, Date.now());
  }

  /** The number of room `roomId`'s newest message numbered below `before` whose words the index keeps plainly, if any. */
  private async newestPlain(roomId: RoomId, before: number): Promise<number | null> {
    const [row] = await this.db.all<{ id: number }>(`SELECT id FROM search_messages WHERE room_id = ? AND id < ? AND keyed = 0 ORDER BY id DESC LIMIT 1`, roomId, before);
    return row?.id ?? null;
  }

  /**
   * Keeps up to `limit` of the messages taken before their rooms' words were kept under keys under them,
   * newest first, whatever their rooms: those of the room whose walk has the newest left, down to the
   * newest another room's has left, then that room's, and so on. Answers how many of `limit` it leaves.
   */
  private walk(limit: number): Promise<number> {
    return this.serially(async () => {
      let left = limit;
      while (left > 0) {
        const [first, second] = await this.db.all<{ room_id: RoomId; before: number }>(`SELECT room_id, before FROM search_rekeys ORDER BY before DESC LIMIT 2`);
        if (!first) break;
        const keys = await this.keysOf(first.room_id);
        // An edit since may have kept the walk's newest under keys already, and so another room's go first.
        const newest = keys.length === 0 ? null : await this.newestPlain(first.room_id, first.before);
        if (newest === null) {
          await this.db.run(`DELETE FROM search_rekeys WHERE room_id = ?`, first.room_id);
          continue;
        }
        if (second && newest + 1 < second.before) {
          await this.db.run(`UPDATE search_rekeys SET before = ? WHERE room_id = ?`, newest + 1, first.room_id);
          continue;
        }
        const plain = await this.db.all<PlainMessage>(PLAIN_MESSAGES, first.room_id, newest + 1, Math.min(second?.before ?? 0, newest), left);
        if (plain.length === 0) break;
        left -= plain.length;
        const next = await this.newestPlain(first.room_id, plain.at(-1)!.number);
        await this.db.batch([
          ...rekeyStatements(plain, keys),
          next === null
            ? statement(`DELETE FROM search_rekeys WHERE room_id = ?`, first.room_id)
            : statement(`UPDATE search_rekeys SET before = ? WHERE room_id = ?`, next + 1, first.room_id),
        ]);
      }
      return left;
    });
  }

  /**
   * Pairs the characters of up to `limit` of the messages the index took before it paired them, as it
   * keeps their words (`plainText`, `pairedKeyedText`), newest first, reading up to
   * `PAIRING_READS_PER_RUN` of them, and passes the rest it reads: those it has paired since, and those
   * with no `CJK_CHARACTER`s, whose words it keeps the same either way. It reads what it keeps of them
   * in small chunks, so a run holds few messages at a time while keeping remote queries few. The walk goes
   * on below the last it passes, until it has read them all (search-migrations/0007_search_pairs.sql).
   */
  private pair(limit: number): Promise<void> {
    return this.serially(async () => {
      const [walk] = await this.db.all<{ before: number }>(`SELECT before FROM search_pairing`);
      if (!walk) return;
      const read = await this.db.all<{ number: number; keyed: number; paired: number }>(MESSAGES_BELOW, walk.before, PAIRING_READS_PER_RUN);
      let pairedCount = 0;
      let passed = 0;
      let savedPassed = 0;
      let finished = false;
      let full = false;
      for (let start = 0; start < read.length && !full; start += PAIRING_CHUNK) {
        const slice = read.slice(start, start + PAIRING_CHUNK);
        const unpaired = slice.filter(({ paired }) => paired === 0).map(({ number }) => number);
        const rows = unpaired.length === 0 ? [] : ((await this.db.batch(unpaired.map((number) => statement(`SELECT body FROM search_index WHERE rowid = ?`, number)))) as Array<Array<{ body: string }>>);
        const bodies = new Map<number, string>();
        for (let i = 0; i < unpaired.length; i++) {
          const body = rows[i]?.[0]?.body;
          if (body !== undefined) bodies.set(unpaired[i]!, body);
        }
        const statements: Statement[] = [];
        const numbers: number[] = [];
        for (const { number, keyed, paired } of slice) {
          const body = paired === 0 ? bodies.get(number) : undefined;
          if (body !== undefined && CJK_CHARACTER.test(body)) {
            if (pairedCount >= limit) {
              full = true;
              break;
            }
            statements.push(
              statement(`DELETE FROM search_index WHERE rowid = ?`, number),
              statement(`INSERT INTO search_index (rowid, body) VALUES (?, ?)`, number, keyed ? pairedKeyedText(body) : plainText(body)),
            );
            numbers.push(number);
            pairedCount++;
          }
          passed++;
        }
        if (numbers.length > 0) {
          statements.push(statement(`UPDATE search_messages SET paired = 1 WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(numbers)));
          if (!full && passed === read.length && passed < PAIRING_READS_PER_RUN) {
            statements.push(statement(`DELETE FROM search_pairing`));
            finished = true;
          } else {
            statements.push(statement(`UPDATE search_pairing SET before = ?`, read[passed - 1]!.number));
          }
          await this.db.batch(statements);
          savedPassed = passed;
        }
      }
      if (!finished) {
        // Short of a run's reads, with none left unread, it has read them all.
        if (passed === read.length && passed < PAIRING_READS_PER_RUN) await this.db.run(`DELETE FROM search_pairing`);
        else if (passed > savedPassed) await this.db.run(`UPDATE search_pairing SET before = ?`, read[passed - 1]!.number);
      }
    });
  }

  /** Whether the index holds messages it took before it paired their characters, and hasn't read all of them since. */
  private async pairing(): Promise<boolean> {
    return (await this.db.all(`SELECT 1 FROM search_pairing`)).length > 0;
  }

  /**
   * Asks who can read room `roomId`, which has sent the index messages before it heard, at once rather
   * than once its alarm goes off, and without the room waiting for the answer, then sets the alarm for
   * what that leaves. Asking already, it asks about this room too before it's done, and waiting to ask
   * again, it asks about it then.
   */
  private hearNow(roomId: RoomId): void {
    this.sending.add(roomId);
    if (this.asking || Date.now() < this.askAgainAt) return;
    void this.hearSending()
      .catch((error) => console.error("Could not ask the Workspace who can read rooms; trying again later", error))
      .then(() => this.wakeForNext())
      .catch((error) => console.error("Could not set the search index's alarm", error));
  }

  /**
   * Asks about the rooms that have sent the index messages before it heard (`askAboutSending`), unless
   * it's asking already, and answers once it has. When the question fails, it asks again a minute on.
   */
  private hearSending(): Promise<void> {
    this.asking ??= this.askAboutSending()
      .then(
        () => {
          this.askAgainAt = 0;
        },
        (error: unknown) => {
          this.askAgainAt = Date.now() + ASK_AGAIN_MS;
          throw error;
        },
      )
      .finally(() => {
        this.asking = null;
      });
    return this.asking;
  }

  /**
   * Asks the Workspace who can read the rooms that have sent the index messages before it heard,
   * `ROOMS_PER_ASK` at a time, up to `ASKS_PER_RUN` times, those that send it more as it asks among
   * them, and forgets each once it has.
   */
  private async askAboutSending(): Promise<void> {
    for (let asks = 0; asks < ASKS_PER_RUN && this.sending.size > 0; asks++) {
      const roomIds = [...this.sending].slice(0, ROOMS_PER_ASK);
      const rooms = await this.db.all<UnheardRoom>(`SELECT room_id, seq FROM search_rooms WHERE heard = 0 AND room_id IN (SELECT value FROM json_each(?))`, JSON.stringify(roomIds));
      await this.askAbout(rooms);
      for (const roomId of roomIds) this.sending.delete(roomId);
    }
  }

  /**
   * Asks the Workspace who can read up to `limit` of the rooms the index holds messages of but hasn't
   * heard about, and answers how many it asked about. Its alarm asks once it's done asking about the
   * rooms that have sent it messages (`hearSending`), so it's the one question then, and a room that
   * sends it messages meanwhile waits for it.
   */
  private async hearSome(limit: number): Promise<number> {
    const rooms = await this.db.all<UnheardRoom>(`SELECT room_id, seq FROM search_rooms WHERE heard = 0 LIMIT ?`, limit);
    if (rooms.length === 0) return 0;
    this.asking = this.askAbout(rooms).finally(() => {
      this.asking = null;
    });
    await this.asking;
    return rooms.length;
  }

  /**
   * Asks the Workspace who can read the rooms `rooms` lists, but for deleted ones, which need no asking,
   * and hears each as it answers, but for one it has been told of since it asked, as the room's kind
   * changed, which the answer may be from before.
   */
  private async askAbout(rooms: UnheardRoom[]): Promise<void> {
    const deleted = rooms.filter(({ seq }) => seq === FORGOTTEN).map(({ room_id }) => room_id);
    const asked = rooms.filter(({ seq }) => seq !== FORGOTTEN).map(({ room_id }) => room_id);
    const answers = asked.length === 0 ? [] : await workspace(this.env).roomReaders(asked);
    await this.serially(async () => {
      if (deleted.length > 0) {
        await this.db.run(`UPDATE search_rooms SET heard = 1 WHERE room_id IN (SELECT value FROM json_each(?))`, JSON.stringify(deleted));
      }
      for (const { roomId, readers } of answers) {
        const [room] = await this.db.all<{ heard: number }>(`SELECT heard FROM search_rooms WHERE room_id = ?`, roomId);
        if (room?.heard !== 0) continue;
        if (readers === null) await this.db.run(`UPDATE search_rooms SET heard = 1 WHERE room_id = ?`, roomId);
        else await this.hear(roomId, readers);
      }
    });
  }

  /** Whether the index holds messages of a room it hasn't heard about. */
  private async unheard(): Promise<boolean> {
    return (await this.db.all(`SELECT 1 FROM search_rooms WHERE heard = 0 LIMIT 1`)).length > 0;
  }

  /**
   * Asks about the rooms that have sent the index messages before it heard who can read them, then takes
   * the walk a run further, if that's due, and sets the alarm for what's next.
   */
  override async alarm(): Promise<void> {
    try {
      await this.hearSending();
    } catch (error) {
      console.error("Could not ask the Workspace who can read rooms; trying again later", error);
    }
    const due = await this.ctx.storage.get<number>(REKEY_DUE);
    if (due !== undefined && due <= Date.now()) await this.walkOn();
    await this.wakeForNext();
  }

  /**
   * Takes the walk a run further: asks about some of the rooms the index hasn't heard about, each taking
   * `REKEYS_A_ROOM_HEARD` of the run's messages, keeps more of them under keys, pairs the characters of
   * the rest (`pair`), and puts the next run off an hour while any of them has further to go.
   */
  private async walkOn(): Promise<void> {
    let heard = 0;
    try {
      heard = await this.hearSome(ROOMS_HEARD_PER_RUN);
    } catch (error) {
      console.error("Could not ask the Workspace who can read rooms; trying again later", error);
    }
    await this.pair(await this.walk(REKEYED_PER_RUN - heard * REKEYS_A_ROOM_HEARD));
    await this.serially(async () => {
      const further = (await this.db.all(`SELECT 1 FROM search_rekeys LIMIT 1`)).length > 0 || (await this.pairing());
      if (further || (await this.unheard())) await this.ctx.storage.put(REKEY_DUE, Date.now() + REKEY_RUNS_EVERY_MS);
      else await this.ctx.storage.delete(REKEY_DUE);
    });
  }

  /**
   * Sets the alarm for what the index has next to do, unless it's set sooner: ask about the rooms that
   * have sent it messages before it heard, now or when it asks again, and take the walk further, when
   * that's due.
   */
  private async wakeForNext(): Promise<void> {
    const askAt = Math.max(this.askAgainAt, Date.now());
    const due = await this.ctx.storage.get<number>(REKEY_DUE);
    const next = Math.min(this.sending.size > 0 ? askAt : Infinity, due ?? Infinity);
    if (next !== Infinity) await this.wake(next);
  }

  /** Sets the alarm for `at`, or now, once that has passed, unless it's set sooner. */
  private async wake(at: number): Promise<void> {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > at) await this.ctx.storage.setAlarm(Math.max(at, Date.now()));
  }

  /** The keys room `roomId`'s messages keep their words under, in order, or none when they keep them plainly. */
  private async keysOf(roomId: RoomId): Promise<number[]> {
    return (await this.db.all<{ key: number }>(KEYS_OF_ROOM, roomId)).map(({ key }) => key);
  }

  /**
   * The keys of the words `search` can find: those of its rooms' that have a key, and its searcher's,
   * which their DMs of one or two people keep their words under, when it looks in one of those.
   */
  private async keysFor({ roomIds, searcherId }: IndexSearch): Promise<number[]> {
    return (await this.db.all<{ key: number }>(KEYS_FOR_SEARCH, JSON.stringify(roomIds), searcherId)).map(({ key }) => key);
  }

  /**
   * Forgets up to `limit` of room `roomId`'s messages, as deleting the room has it do a batch at a time,
   * so that no call holds up the other rooms' for long, and answers whether any are left. The first keeps
   * any call the room made before from putting them back.
   */
  forget(roomId: RoomId, limit: number): Promise<boolean> {
    return this.serially(async () => {
      const ids = await this.db.all<{ id: number }>(`SELECT id FROM search_messages WHERE room_id = ? LIMIT ?`, roomId, limit + 1);
      const statements: Statement[] = [
        statement(
          `INSERT INTO search_rooms (room_id, seq, heard) VALUES (?, ?, 1) ON CONFLICT (room_id) DO UPDATE SET seq = excluded.seq, heard = 1`,
          roomId,
          FORGOTTEN,
        ),
        statement(`DELETE FROM search_readers WHERE room_id = ?`, roomId),
        statement(`DELETE FROM search_rekeys WHERE room_id = ?`, roomId),
      ];
      if (ids.length > 0) {
        const forgotten = JSON.stringify(ids.slice(0, limit).map(({ id }) => id));
        statements.push(
          statement(`DELETE FROM search_index WHERE rowid IN (SELECT value FROM json_each(?))`, forgotten),
          statement(`DELETE FROM search_mentions WHERE id IN (SELECT value FROM json_each(?))`, forgotten),
          statement(`DELETE FROM search_messages WHERE id IN (SELECT value FROM json_each(?))`, forgotten),
        );
      }
      await this.db.batch(statements);
      return ids.length > limit;
    });
  }

  /**
   * A page of the messages `search` finds, up to `SEARCH_LIMIT`, newest or oldest first, each with what
   * results show of it and the words it matched: what its statement finds, which is one more than the
   * page holds when there's another.
   */
  async search(search: IndexSearch): Promise<SearchPage> {
    const words = wordsSearched(search);
    const match = words.length === 0 ? null : matchOf(words, await this.keysFor(search));
    const { sql, values } = match === null ? filtersStatement(search) : wordsStatement(search, match);
    const hits = await this.db.all<Pick<SearchHit, "number" | "messageId" | "roomId">>(sql, ...values);
    const page = hits.slice(0, SEARCH_LIMIT);
    const numbers = JSON.stringify(page.map(({ number }) => number));
    const shown =
      page.length === 0
        ? []
        : match === null
          ? await this.db.all<PageRow>(PAGE, numbers)
          : await this.db.all<PageRow>(MARKED_PAGE, match, numbers);
    const rows = new Map(shown.map((row) => [row.number, row]));
    const runs = runsOf(words);
    return {
      hits: page.map((hit) => ({ ...hit, message: rows.get(hit.number)?.message ?? null, words: wordsMarked(rows.get(hit.number)?.marked ?? null, runs) })),
      next: hits.length > SEARCH_LIMIT ? page.at(-1)!.number : null,
    };
  }
}

/** What results show of a message, and its text with the words it matched marked, if its search has words. */
type PageRow = {
  number: number;
  message: string | null;
  marked: string | null;
};

export const searchIndex = (env: Env) => env.SEARCH_INDEX.getByName("search");
