-- Someone marking a room unread from a message (scope "room" in src/migrations.ts) logs an event the
-- Workspace applies like a read: it carries how many messages the room's timeline held from that
-- message on, and how many of the others mention them, as of the mark. A later delivery must not
-- count messages that came after. Reads and new messages leave both empty.
ALTER TABLE room_events ADD COLUMN unread_count INTEGER;
ALTER TABLE room_events ADD COLUMN mention_count INTEGER;
