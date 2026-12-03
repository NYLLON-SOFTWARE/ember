-- For a 'read' event, the thread its reader opened, rather than the room (scope "room" in
-- src/migrations.ts), which clears the thread's mark on the Threads page and leaves the room's alone
-- (src/room-log.ts). NULL for a read of the room and for every message.
ALTER TABLE room_events ADD COLUMN thread_id TEXT;
