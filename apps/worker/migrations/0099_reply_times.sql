-- When each thread's newest reply came (scope "room" in src/migrations.ts), which a change to a thread's
-- replies logs for the Workspace to trim its follows to, read from one entry however long the thread.
CREATE INDEX IF NOT EXISTS index_messages_on_parent_id_and_created_at ON messages (parent_id, created_at) WHERE parent_id IS NOT NULL;
