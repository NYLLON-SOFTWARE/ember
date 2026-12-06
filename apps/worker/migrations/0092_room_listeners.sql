-- The AI agent in a room's conversation, kept by the Workspace (scope "workspace" in src/migrations.ts)
-- with the room, as an administrator picks it in the room's settings: the id of @ember's user, or of an
-- agent's, which reads every message people write in the room and joins in when it can help, or null for
-- none, as every room starts. It stays while the agent can't listen, as while Ember AI is off or the agent
-- isn't in the room, or only administrators can ask it, and listens again once it can. A direct message
-- has no settings, and an agent in one answers every message there already.
ALTER TABLE rooms ADD COLUMN listener_id TEXT;
-- The few rooms that picked one, found as Ember AI goes on or off, or an agent changes or is deleted.
CREATE INDEX IF NOT EXISTS index_rooms_on_listener_id ON rooms (listener_id) WHERE listener_id IS NOT NULL;
