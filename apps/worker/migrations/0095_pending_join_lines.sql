-- The join lines the Workspace has yet to send their rooms (migrations/0094_join_lines.sql), its outbox
-- (scope "workspace" in src/migrations.ts). The change that puts someone in a room queues theirs in the
-- same batch, when the room is to show it, and the Workspace's alarm sends each room its own, trying
-- again later when a room can't be reached (src/workspace.ts).
CREATE TABLE IF NOT EXISTS pending_join_lines (
  -- What the alarm settles each line by once its room has answered. AUTOINCREMENT never hands out an id
  -- again, so someone joining while it waits can't give a new line the id of the one it's sending, which
  -- deleting that line's room deletes.
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  -- Who joined.
  user_id TEXT NOT NULL,
  -- When they joined, as their membership records it, which the room keeps the line by.
  joined_at TEXT NOT NULL,
  -- Failed deliveries so far.
  attempts INTEGER NOT NULL DEFAULT 0,
  -- When to deliver it next, in milliseconds since the epoch.
  due_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS index_pending_join_lines_on_due_at ON pending_join_lines (due_at);
