import type { RoomId, SpecialMention, UserId } from "@ember/protocol";
import type { MessageHuddle, PastHuddle } from "@ember/protocol/huddles";
import { statement, type Db, type Statement } from "./db";

// Each room's change log (migrations/0010_room_events.sql), kept in the room's Durable Object SQLite
// storage or in D1 (see db.ts): what has happened in the room that the Workspace marks it unread and
// read by, and has yet to hear of. Beside it, the log of the messages the search index has yet to hear
// of (migrations/0021_unindexed_messages.sql), and the log of the huddles' messages the Workspace's list
// of the huddles that are over has yet to hear of (migrations/0075_changed_huddles.sql).

/** Something that happened in a room that the Workspace keeps track of. */
export interface RoomEvent {
  /** Its place in the room's log, whose numbers only grow. */
  seq: number;
  /**
   * A new message, a reply, which is a new message that's never delivered to bots' webhooks in turn, nor
   * answered by @ember or an agent, as a bot's to a webhook delivery is, and what an AI app sends as the
   * person who connected it, someone opening the room or a thread in a shown tab, someone marking the
   * room unread from a message, a thread deleted for good, an undeleted message's thread losing its last
   * reply, or a message in a thread changing while replies remain.
   */
  kind: "message" | "reply" | "read" | "unread" | "thread-read" | "thread-gone" | "thread-emptied" | "thread-changed";
  /** Who wrote the message, read the room or thread, or marked the room unread; empty for `thread-gone`, `thread-emptied`, and `thread-changed`. */
  userId: UserId;
  /**
   * When, as an ISO time: a message's is its `createdAt`, and a `thread-changed`'s when its thread's newest
   * reply came, as it changed.
   */
  at: string;
  /** Set for a reply sent only to its thread, or a thread-only event, which marks the room unread for nobody and isn't its activity. */
  threadOnly?: true;
  /** The thread's parent message id for `thread-read`, `thread-gone`, `thread-emptied`, and `thread-changed`. */
  threadId?: string;
  /**
   * For a reply sent only to its thread, who the room says is viewing the thread as it sends the event,
   * and for a message in the room, who was viewing the room as it came or is as the room sends it, when
   * the room knows, with who was viewing its thread as it came, for a reply sent to the room too.
   */
  viewerIds?: UserId[];
  /**
   * For a reply in a thread (`threadOnly` or `alsoSend`), strictly who was viewing the thread as the reply
   * came or is as the room sends the event — kept separate from `viewerIds` so room viewers of an `alsoSend`
   * reply never clear earlier unread thread-only replies.
   */
  threadViewerIds?: UserId[];
  /**
   * A new message as it is when the room sends the event, for its pushes, unless it has been deleted
   * since, even if its thread keeps its place, or was logged before events named it.
   */
  message?: PushedMessage;
  /**
   * For someone marking the room unread from a message: how many messages the room's timeline held from
   * that message on, and how many of the others mention them, as of the mark. A delivery later on must
   * not count messages that came after.
   */
  unreadCount?: number;
  mentionCount?: number;
  /** For someone marking the room unread from a message, that message, unless it's been deleted since, for the New line to sit above when they come back. */
  unreadFrom?: string;
}

/** What a new message's pushes say, and whom they go to at @mentions. */
export interface PushedMessage {
  id: string;
  plainText: string;
  /** Everyone it mentions, once each. */
  mentionIds: UserId[];
  /** Whom its special mention notifies, for a message that notifies the room. */
  notifies?: SpecialMention;
  /** The message it replies to, for a reply in a thread. */
  parentId?: string;
  /**
   * For a reply in a thread, everyone following the thread, once each: who wrote the message it replies
   * to, who has replied, and who the thread mentions.
   */
  followerIds?: UserId[];
}

/**
 * The oldest events a room's log holds, up to a number of them, which are the ones the Workspace hasn't
 * applied, with each new message's text, mentions and whom it notifies as they are now, by the message's
 * key, unless it's been deleted, and for a reply in a thread, who wrote and who's mentioned in each
 * message of the thread.
 */
export const UNDELIVERED_EVENTS = `SELECT room_events.seq, room_events.kind, room_events.user_id AS userId, room_events.at, room_events.in_room AS inRoom,
    room_events.unread_count AS unreadCount, room_events.mention_count AS mentionCount, room_events.message_id AS eventMessageId,
    room_events.thread_id AS threadId,
    messages.id AS messageId, messages.plain_text AS plainText, messages.mentions, messages.notifies, messages.parent_id AS parentId,
    CASE WHEN messages.parent_id IS NULL THEN NULL ELSE (
      SELECT json_group_array(json_array(thread.creator_id, json(thread.mentions))) FROM messages AS thread
        WHERE thread.id = messages.parent_id OR thread.parent_id = messages.parent_id
    ) END AS thread
  FROM room_events LEFT JOIN messages ON messages.id = room_events.message_id AND messages.deleted = 0
  WHERE room_events.room_id = ? ORDER BY room_events.seq LIMIT ?`;

/** A JSON array of the people a message mentions, each `{ "id", "name" }`, or an id alone in a row from before mentions kept names. */
type StoredMentions = Array<{ id: UserId } | UserId>;

interface EventRow extends Omit<RoomEvent, "message" | "threadOnly" | "threadId" | "unreadCount" | "mentionCount"> {
  inRoom: number;
  threadId: string | null;
  unreadCount: number | null;
  mentionCount: number | null;
  messageId: string | null;
  /** The event's own message ID, kept when that message has since been deleted. */
  eventMessageId: string | null;
  plainText: string | null;
  mentions: string | null;
  notifies: SpecialMention | null;
  parentId: string | null;
  /** A JSON array of who wrote each message of a reply's thread, with its mentions, as `[id, mentions]`. */
  thread: string | null;
}

const mentionedIds = (mentions: StoredMentions): UserId[] => mentions.map((person) => (typeof person === "string" ? person : person.id));

function followersOf(thread: string): UserId[] {
  const followers = (JSON.parse(thread) as Array<[UserId, StoredMentions]>).flatMap(([creatorId, mentions]) => [creatorId, ...mentionedIds(mentions)]);
  return [...new Set(followers)];
}

function eventOf({ messageId, eventMessageId, plainText, mentions, notifies, parentId, thread, inRoom, threadId, unreadCount, mentionCount, ...logged }: EventRow): RoomEvent {
  // A mark from a message names that message, for the New line, and carries its counts itself.
  // It isn't a new message: nothing about it is pushed, delivered or counted again.
  // The mark keeps naming that message after it's deleted; the saved time lets the timeline fall back.
  if (logged.kind === "unread") {
    return { ...logged, ...(unreadCount !== null && { unreadCount }), ...(mentionCount !== null && { mentionCount }), ...(eventMessageId !== null && { unreadFrom: eventMessageId }) };
  }
  const event: RoomEvent = { ...logged, ...(inRoom === 0 && { threadOnly: true }), ...(threadId !== null && { threadId }) };
  if (messageId === null) return event;
  const message: PushedMessage = {
    id: messageId,
    plainText: plainText!,
    mentionIds: [...new Set(mentionedIds(JSON.parse(mentions!) as StoredMentions))],
    ...(notifies !== null && { notifies }),
  };
  return { ...event, message: parentId === null ? message : { ...message, parentId, followerIds: followersOf(thread!) } };
}

/**
 * Logs an event, for the batch that makes the change it records, naming the message a new message's is
 * for, and whether that's in the room, as all but a reply in a thread not also sent to it are.
 */
export const logEvent = (roomId: RoomId, kind: RoomEvent["kind"], userId: UserId, at: string, messageId: string | null = null, inRoom = true): Statement =>
  statement(`INSERT INTO room_events (room_id, kind, user_id, at, message_id, in_room) VALUES (?, ?, ?, ?, ?, ?)`, roomId, kind, userId, at, messageId, inRoom ? 1 : 0);

/**
 * Logs that ?2 has marked room ?1 unread from message ?4, which came at ?3, with how many messages the
 * timeline holds from it on, that message included, and how many of the others mention ?2, counted in the
 * same statement, so a new message is either counted here or logged after the mark and counted as it's
 * applied, never neither. Messages by the people the JSON list ?5 names, whom ?2 has blocked, count for
 * nothing, as a new message by one marks nothing for them. A reply sent only to its thread isn't in the
 * timeline, and one kept deleted for its thread's replies still is, but mentions nobody. A mention is
 * @channel or @everyone, or ?2 among those a message names, in a row of either shape (`StoredMentions`):
 * who was active when an @here came isn't kept, so it counts only where it names them too. Both counts
 * read the timeline's index from the message on, and load no rows.
 */
export const LOG_UNREAD = `INSERT INTO room_events (room_id, kind, user_id, at, message_id, in_room, unread_count, mention_count)
  SELECT ?1, 'unread', ?2, ?3, ?4, 1,
    (SELECT count(*) FROM messages WHERE room_id = ?1 AND in_room = 1 AND id >= ?4 AND (id = ?4 OR creator_id NOT IN (SELECT value FROM json_each(?5)))),
    (SELECT count(*) FROM messages WHERE room_id = ?1 AND in_room = 1 AND id >= ?4 AND deleted = 0 AND creator_id <> ?2
      AND creator_id NOT IN (SELECT value FROM json_each(?5))
      AND (notifies IN ('channel', 'everyone') OR (mentions <> '[]' AND EXISTS (
        SELECT 1 FROM json_each(messages.mentions) AS named WHERE (CASE named.type WHEN 'object' THEN json_extract(named.value, '$.id') ELSE named.value END) = ?2))))`;

/**
 * Logs that each of the threads whose parent ids a JSON array lists was deleted for good, so the
 * Workspace forgets its follows. Logged with `in_room = 0` and `message_id = NULL` so a rollback to a
 * release before thread events treats it as a harmless no-op.
 */
export const logThreadsGone = (roomId: RoomId, listed: string, at: string): Statement =>
  statement(
    `INSERT INTO room_events (room_id, kind, user_id, at, message_id, in_room, thread_id)
       SELECT ?, 'thread-gone', '', ?, NULL, 0, value FROM json_each(?)`,
    roomId,
    at,
    listed,
  );

/**
 * Logs that each of the undeleted parent messages whose ids a JSON array lists lost its last reply, so the
 * Workspace clears its unread state and hides it from `/threads` until another reply arrives. Logged with
 * `in_room = 0` and `message_id = NULL` for rollback safety.
 */
export const logThreadsEmptied = (roomId: RoomId, listed: string, at: string): Statement =>
  statement(
    `INSERT INTO room_events (room_id, kind, user_id, at, message_id, in_room, thread_id)
       SELECT ?, 'thread-emptied', '', ?, NULL, 0, value FROM json_each(?)`,
    roomId,
    at,
    listed,
  );

/**
 * When the newest reply to the message whose id SQL expression `parentId` gives came, as a SQL expression:
 * a `thread-changed` event's time, which the Workspace keeps a thread's latest reply from being newer than,
 * as one deleted can have been. Read in the batch that logs the event, it's as new as every reply logged
 * before it, which a time taken before the batch, as a reply came meanwhile, may not be.
 */
const newestReplyAt = (parentId: string) => `(SELECT max(created_at) FROM messages WHERE parent_id = ${parentId})`;

/**
 * Logs that a reply in `threadId`'s thread was edited or changed, so the Workspace nudges active
 * followers to refresh `/threads`, at when its newest reply came, or `at` should it have none. Logged
 * with `in_room = 0` and `message_id = NULL` for rollback safety.
 */
export const logThreadChanged = (roomId: RoomId, threadId: string, at: string): Statement =>
  statement(
    `INSERT INTO room_events (room_id, kind, user_id, at, message_id, in_room, thread_id)
       VALUES (?1, 'thread-changed', '', coalesce(${newestReplyAt("?3")}, ?2), NULL, 0, ?3)`,
    roomId,
    at,
    threadId,
  );

/**
 * Logs that top-level message ?2 in room ?1 was edited or changed when it has replies, at when its newest
 * reply came, returning the inserted event's `seq` (or no rows for a plain message without replies), at
 * ?3 should that time be missing. Logged with `in_room = 0` and `message_id = NULL` for rollback safety.
 */
export const LOG_PARENT_THREAD_CHANGED = `INSERT INTO room_events (room_id, kind, user_id, at, message_id, in_room, thread_id)
  SELECT ?1, 'thread-changed', '', coalesce(${newestReplyAt("?2")}, ?3), NULL, 0, ?2
  WHERE EXISTS (SELECT 1 FROM messages WHERE parent_id = ?2)
  RETURNING seq`;

/** `LOG_PARENT_THREAD_CHANGED` as a statement for the batch that edits or updates a top-level message. */
export const logParentThreadChanged = (roomId: RoomId, threadId: string, at: string): Statement =>
  statement(LOG_PARENT_THREAD_CHANGED, roomId, threadId, at);

/**
 * Logs that each of the threads whose parent ids a JSON array lists had a message deleted or tombstoned
 * while replies remain, so the Workspace nudges active followers to refresh `/threads`, each at when its
 * newest reply left came, which the batch that deletes the messages reads once they've gone, or `at`
 * should it have none. Logged with `in_room = 0` and `message_id = NULL` for rollback safety.
 */
export const logThreadsChanged = (roomId: RoomId, listed: string, at: string): Statement =>
  statement(
    `INSERT INTO room_events (room_id, kind, user_id, at, message_id, in_room, thread_id)
       SELECT ?1, 'thread-changed', '', coalesce(${newestReplyAt("threads.value")}, ?2), NULL, 0, threads.value FROM json_each(?3) AS threads`,
    roomId,
    at,
    listed,
  );

/** A message written, edited, boosted or deleted that the search index has yet to hear of. */
export interface UnindexedMessage {
  /** Its place in the room's log of them, whose numbers only grow. */
  seq: number;
  messageId: string;
}

/** The oldest messages the search index has yet to hear of, up to a number of them. */
export const UNINDEXED_MESSAGES = `SELECT seq, message_id AS messageId FROM unindexed_messages WHERE room_id = ? ORDER BY seq LIMIT ?`;

/** Logs that a message was written, edited, boosted or deleted, for the search index, in the batch that makes the change. */
export const logIndexing = (roomId: RoomId, messageId: string): Statement =>
  statement(`INSERT INTO unindexed_messages (room_id, message_id) VALUES (?, ?)`, roomId, messageId);

/** The same for each of the messages whose ids a JSON array lists. */
export const logIndexingEach = (roomId: RoomId, listed: string): Statement =>
  statement(`INSERT INTO unindexed_messages (room_id, message_id) SELECT ?, value FROM json_each(?)`, roomId, listed);

/** The same for the replies in the threads of the messages whose ids a JSON array lists, which search results show the start of over them. */
export const logIndexingReplies = (roomId: RoomId, listed: string): Statement =>
  statement(`INSERT INTO unindexed_messages (room_id, message_id) SELECT ?1, id FROM messages WHERE room_id = ?1 AND parent_id IN (SELECT value FROM json_each(?2))`, roomId, listed);

/**
 * What the Workspace's list of the huddles that are over is to say of a huddle's message, as the message
 * is when its room sends it: when its huddle started and ended and everyone who was in it, by their ids
 * in the order they first joined, or null while the huddle goes on, and once the message is deleted, even
 * if its thread keeps its place, and how many replies its thread has.
 */
export interface HuddleChange {
  messageId: string;
  over: Pick<PastHuddle, "startedAt" | "endedAt" | "userIds"> | null;
  replies: number;
}

/** A huddle's message that the Workspace's list has yet to hear of, with what the list is to say of it. */
export interface ChangedHuddle {
  /** Its place in the room's log of them, whose numbers only grow. */
  seq: number;
  change: HuddleChange;
}

/**
 * The oldest huddles' messages the Workspace's list has yet to hear of, up to a number of them, each
 * with what it says of its huddle now, which is nothing once it's deleted, as one kept for its thread
 * says nothing either, and how many replies its thread has, counted as a message's thread is.
 */
export const CHANGED_HUDDLES = `SELECT changed_huddles.seq, changed_huddles.message_id AS messageId, messages.huddle,
    (SELECT count(*) FROM messages AS replies WHERE replies.parent_id = changed_huddles.message_id) AS replies
  FROM changed_huddles LEFT JOIN messages ON messages.id = changed_huddles.message_id
  WHERE changed_huddles.room_id = ? ORDER BY changed_huddles.seq LIMIT ?`;

interface ChangedHuddleRow {
  seq: number;
  messageId: string;
  /** What the message says of its huddle, as JSON (`MessageHuddle`), or null once it's deleted. */
  huddle: string | null;
  replies: number;
}

function overOf(huddle: string | null): HuddleChange["over"] {
  if (huddle === null) return null;
  const { startedAt, endedAt, people = [] } = JSON.parse(huddle) as MessageHuddle;
  return endedAt === undefined ? null : { startedAt, endedAt, userIds: people.map(({ id }) => id) };
}

const changedHuddleOf = ({ seq, messageId, huddle, replies }: ChangedHuddleRow): ChangedHuddle => ({ seq, change: { messageId, over: overOf(huddle), replies } });

/**
 * Logs a huddle's message that comes to say its huddle is over, or that it goes on after all, for the
 * Workspace's list of the huddles that are over, in the batch that makes the change.
 */
export const logHuddle = (roomId: RoomId, messageId: string): Statement =>
  statement(`INSERT INTO changed_huddles (room_id, message_id) VALUES (?, ?)`, roomId, messageId);

/**
 * The same for each of the messages whose ids a JSON array lists that says its huddle is over, as the
 * batch finds it: one whose thread gains or loses a reply, and one being deleted, which the batch logs
 * before it deletes it.
 */
export const logHuddlesOver = (roomId: RoomId, listed: string): Statement =>
  statement(
    `INSERT INTO changed_huddles (room_id, message_id)
       SELECT room_id, id FROM messages WHERE room_id = ?1 AND id IN (SELECT value FROM json_each(?2)) AND json_extract(huddle, '$.endedAt') IS NOT NULL`,
    roomId,
    listed,
  );

export class RoomLog {
  constructor(
    private readonly db: Db,
    readonly roomId: RoomId,
  ) {}

  /** Logs that `userId` has read the room. */
  async read(userId: UserId, at: string): Promise<void> {
    const { query, params } = logEvent(this.roomId, "read", userId, at);
    await this.db.run(query, ...params);
  }

  /**
   * Logs that `userId` has marked the room unread from `messageId`, which came at `at`, with the counts
   * as of the mark, leaving out the messages of the people of `blockedIds` (`LOG_UNREAD`).
   */
  async markUnread(userId: UserId, at: string, messageId: string, blockedIds: UserId[]): Promise<void> {
    await this.db.run(LOG_UNREAD, this.roomId, userId, at, messageId, JSON.stringify(blockedIds));
  }

  /**
   * Logs that `userId` has read the thread of message `threadId`. Logged with `in_room = 0` and
   * `message_id = NULL` for rollback safety.
   */
  async readThread(userId: UserId, threadId: string, at: string): Promise<void> {
    await this.db.run(
      `INSERT INTO room_events (room_id, kind, user_id, at, message_id, in_room, thread_id) VALUES (?, 'thread-read', ?, ?, NULL, 0, ?)`,
      this.roomId,
      userId,
      at,
      threadId,
    );
  }

  /** The oldest `limit` events the Workspace hasn't applied, oldest first. */
  async undelivered(limit: number): Promise<RoomEvent[]> {
    return (await this.db.all<EventRow>(UNDELIVERED_EVENTS, this.roomId, limit)).map(eventOf);
  }

  /** Forgets the events up to `seq`, which the Workspace has applied. */
  async delivered(seq: number): Promise<void> {
    await this.db.run(`DELETE FROM room_events WHERE room_id = ? AND seq <= ?`, this.roomId, seq);
  }

  /** The oldest `limit` messages the search index has yet to hear of, oldest first. */
  async unindexed(limit: number): Promise<UnindexedMessage[]> {
    return this.db.all<UnindexedMessage>(UNINDEXED_MESSAGES, this.roomId, limit);
  }

  /** Forgets the messages up to `seq`, which the search index has taken. */
  async indexed(seq: number): Promise<void> {
    await this.db.run(`DELETE FROM unindexed_messages WHERE room_id = ? AND seq <= ?`, this.roomId, seq);
  }

  /** The oldest `limit` huddles' messages the Workspace's list of the huddles that are over has yet to hear of, oldest first, as they are now. */
  async changedHuddles(limit: number): Promise<ChangedHuddle[]> {
    return (await this.db.all<ChangedHuddleRow>(CHANGED_HUDDLES, this.roomId, limit)).map(changedHuddleOf);
  }

  /** Forgets the huddles' messages up to `seq`, which the Workspace's list has taken. */
  async huddlesListed(seq: number): Promise<void> {
    await this.db.run(`DELETE FROM changed_huddles WHERE room_id = ? AND seq <= ?`, this.roomId, seq);
  }

  /** Logs every message the room has, oldest first, for the search index to take them all afresh. */
  async reindex(): Promise<void> {
    await this.db.run(`INSERT INTO unindexed_messages (room_id, message_id) SELECT room_id, id FROM messages WHERE room_id = ? ORDER BY id`, this.roomId);
  }

  /** Forgets every event, and every message the search index or the Workspace's list of huddles has yet to hear of, as deleting the room does. */
  async forget(): Promise<void> {
    await this.db.batch([
      statement(`DELETE FROM room_events WHERE room_id = ?`, this.roomId),
      statement(`DELETE FROM unindexed_messages WHERE room_id = ?`, this.roomId),
      statement(`DELETE FROM changed_huddles WHERE room_id = ?`, this.roomId),
    ]);
  }
}
