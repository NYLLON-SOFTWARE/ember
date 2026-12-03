-- The threads each person follows, kept by the Workspace (scope "workspace" in
-- src/migrations.ts) for the sidebar's Threads row and the Threads page, as Slack's Threads view lists
-- the threads someone started, replied in or was mentioned in. A row comes with a thread's first reply
-- that reaches them, and each reply after it marks the thread unread for its followers who aren't viewing
-- it, until they open it or reply in it (src/workspace-store.ts). The follows of a deleted room go with it,
-- and those of a thread whose message is deleted for good go as the room tells the Workspace so.
CREATE TABLE IF NOT EXISTS thread_follows (
  user_id TEXT NOT NULL,
  room_id TEXT NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
  -- The id of the thread's first message, which its replies name as their parent.
  thread_id TEXT NOT NULL,
  -- When its newest reply came, as an ISO time.
  replied_at TEXT NOT NULL,
  -- When the oldest reply they haven't seen came, or NULL while they've seen them all.
  unread_at TEXT,
  -- How many replies have come since unread_at.
  unread_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, room_id, thread_id)
);
-- The Threads page lists someone's threads, the latest reply first.
CREATE INDEX IF NOT EXISTS index_thread_follows_on_user_id_and_replied_at ON thread_follows (user_id, replied_at);
-- The sidebar counts their unread ones, which are few, whatever number they follow.
CREATE INDEX IF NOT EXISTS index_thread_follows_unread_on_user_id ON thread_follows (user_id) WHERE unread_at IS NOT NULL;
-- A thread deleted for good loses its followers, and a room hidden, left or deleted recounts those of its
-- followers who have a thread there unread.
CREATE INDEX IF NOT EXISTS index_thread_follows_on_room_id_and_thread_id ON thread_follows (room_id, thread_id);
