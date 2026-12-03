-- What a bot's message stands for outside Ember (scope "room" in src/migrations.ts), such as the incident a status
-- page's webhook posted it for (src/bots/statuspage.ts), so the updates that follow go in its thread rather than the
-- room: the message and the bot's replies in its thread have its key. Null for every other message.
ALTER TABLE messages ADD COLUMN thread_key TEXT;
-- Where a bot's message with a key is from, such as its status page, so what else comes from there while what it
-- stands for is going on, such as a component's change of status, goes in its thread too. Null for every other message.
ALTER TABLE messages ADD COLUMN thread_scope TEXT;
-- Until when what else comes from a bot's message's scope goes in its thread, or null while what it stands for is
-- going on, and for every other message: a while after it's over, as an incident is once it's resolved, for the
-- changes of status that a status page sends with its resolution, and never before it's begun, as a maintenance
-- that's only scheduled hasn't.
ALTER TABLE messages ADD COLUMN thread_open_until TEXT;
-- When what a bot's message with a key shows happened outside Ember, such as its incident's update, so an older one
-- that arrives after it goes in its thread without taking its place. Null for every other message.
ALTER TABLE messages ADD COLUMN thread_updated_at TEXT;
-- The bot's newest message for a key, and for a scope. Messages without one, most of them, aren't in them.
CREATE INDEX IF NOT EXISTS index_messages_on_room_id_and_creator_id_and_thread_key ON messages (room_id, creator_id, thread_key, id) WHERE thread_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS index_messages_on_room_id_and_creator_id_and_thread_scope ON messages (room_id, creator_id, thread_scope, id) WHERE thread_scope IS NOT NULL;
