-- What a bot's message stands for outside Ember (scope "room" in src/migrations.ts), such as the incident a status
-- page's webhook posted it for (src/bots/statuspage.ts), so the updates that follow go in its thread rather than the
-- room: the message and the bot's replies in its thread have its key. Null for every other message.
ALTER TABLE messages ADD COLUMN thread_key TEXT;
-- Where a bot's message with a key is from, such as its status page, so what else comes from there while what it
-- stands for is going on, such as a component's change of status, goes in its thread too. Null for every other message.
ALTER TABLE messages ADD COLUMN thread_scope TEXT;
-- When what a bot's message with a key stands for was over, as an incident is once it's resolved, or null while it's
-- going on, and for every other message. What comes from its scope just after still goes in its thread, as the
-- changes of status that a status page sends with an incident's resolution do.
ALTER TABLE messages ADD COLUMN thread_ended_at TEXT;
-- The bot's newest message for a key, and for a scope. Messages without one, most of them, aren't in them.
CREATE INDEX IF NOT EXISTS index_messages_on_room_id_and_creator_id_and_thread_key ON messages (room_id, creator_id, thread_key, id) WHERE thread_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS index_messages_on_room_id_and_creator_id_and_thread_scope ON messages (room_id, creator_id, thread_scope, id) WHERE thread_scope IS NOT NULL;
