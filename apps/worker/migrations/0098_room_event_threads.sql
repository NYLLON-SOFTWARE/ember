-- Which thread a thread-read, thread-gone, or thread-emptied room_events row belongs to (scope "room" in src/migrations.ts).
ALTER TABLE room_events ADD COLUMN thread_id TEXT;
