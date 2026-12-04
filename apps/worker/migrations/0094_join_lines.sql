-- A join line (scope "room" in src/migrations.ts): the message a room writes as someone joins it, in
-- their name, as Slack's say who joined a channel, which the Workspace sends the room from its outbox
-- (migrations/0095_pending_join_lines.sql). Its text says only that they joined the room, for a bot
-- or a tab from before join lines to read; it's never in the room's log for the Workspace, so it marks
-- no room unread and notifies nobody, nor in the search index's. Its client message id is `joined:`
-- and when they joined. 1 for a join line, 0 for any other message.
ALTER TABLE messages ADD COLUMN joined INTEGER NOT NULL DEFAULT 0;

-- Whom each join line the room has written was for, and when they joined, which is how the room writes
-- a line only once, however often it's sent. It's kept once the line is deleted, since the Workspace
-- sends a line again when the room's answer was lost, which may reach it after someone has deleted the
-- line. Deleting the room forgets its lines, and deleting an account the lines of whoever it was.
CREATE TABLE IF NOT EXISTS join_lines (
  room_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (room_id, user_id, joined_at)
);
