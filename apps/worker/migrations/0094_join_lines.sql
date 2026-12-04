-- A join line (scope "room" in src/migrations.ts): the message a room writes as someone joins it, in
-- their name, as Slack's say who joined a channel, which the Workspace sends the room from its outbox
-- (migrations/0095_pending_join_lines.sql). Its text says only that they joined the room, for a bot
-- or a tab from before join lines to read; it's never in the room's log for the Workspace, so it marks
-- no room unread and notifies nobody, nor in the search index's. Its client message id is `joined:`
-- and when they joined, so the room writes it only once, however often it's sent. 1 for a join line,
-- 0 for any other message.
ALTER TABLE messages ADD COLUMN joined INTEGER NOT NULL DEFAULT 0;
