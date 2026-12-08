-- Threads a member follows (or has explicitly unfollowed) in their rooms, with unread state and
-- mention count for the sidebar's Threads row, Activity/app badges, and the /threads view
-- (scope "workspace" in src/migrations.ts).
CREATE TABLE IF NOT EXISTS thread_follows (
  user_id TEXT NOT NULL,
  room_id TEXT NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  -- 1 = following, 0 = explicitly unfollowed.
  following INTEGER NOT NULL DEFAULT 1,
  -- ISO time of latest reply, NULL if pre-followed before any reply or after the last reply was deleted.
  replied_at TEXT,
  -- ISO time of first unread reply, NULL when read.
  unread_at TEXT,
  -- Sortable id of the first unread reply (for the red "New" divider), NULL when read.
  unread_message_id TEXT,
  unread_count INTEGER NOT NULL DEFAULT 0,
  mention_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, room_id, thread_id)
);

-- Covers UNREAD_THREADS, badgeOf, MARK_ALL_THREADS_READ, and the unread half of /threads (partial: unread rows only).
CREATE INDEX IF NOT EXISTS index_thread_follows_unread_on_user_id_and_replied_at
  ON thread_follows (user_id, replied_at DESC, thread_id DESC, room_id, mention_count)
  WHERE following = 1 AND unread_at IS NOT NULL AND replied_at IS NOT NULL;

-- Covers the read half of /threads in latest-reply order (disjoint from the unread partial index).
CREATE INDEX IF NOT EXISTS index_thread_follows_on_user_id_and_replied_at
  ON thread_follows (user_id, replied_at DESC, thread_id DESC)
  WHERE following = 1 AND unread_at IS NULL AND replied_at IS NOT NULL;

-- Covers FOLLOW_REPLY existing-follower lookups, FORGET_THREAD, and EMPTY_THREAD.
CREATE INDEX IF NOT EXISTS index_thread_follows_on_room_id_and_thread_id
  ON thread_follows (room_id, thread_id);

-- Covers UNREAD_THREAD_FOLLOWERS on hide/mute/leave/delete without scanning read history.
CREATE INDEX IF NOT EXISTS index_thread_follows_unread_on_room_id
  ON thread_follows (room_id, user_id)
  WHERE following = 1 AND unread_at IS NOT NULL;
