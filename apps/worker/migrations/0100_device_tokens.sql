-- The ircX apps' devices, kept by the Workspace (scope "workspace" in src/migrations.ts): each APNs device
-- token someone saved, apart from browsers' push subscriptions, whose keys and push services it has none
-- of. A token belongs to one device, so to one person at a time: saving it again, as anyone, moves it.
-- Each is saved in a session and goes with it, so signing out, a new password or being removed stops
-- its pushes however the session ends. The origin is the address the app knows this server by, which
-- every push carries back, and the environment which of APNs's hosts the token is for.
CREATE TABLE IF NOT EXISTS device_tokens (
  -- AUTOINCREMENT, as push_subscriptions has it (0026), so APNs answering late that a token is gone
  -- can't forget a device that has taken its number since.
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users (id),
  session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  platform TEXT NOT NULL,
  environment TEXT NOT NULL,
  origin TEXT NOT NULL,
  device_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS index_device_tokens_on_token ON device_tokens (token);
CREATE INDEX IF NOT EXISTS index_device_tokens_on_user_id ON device_tokens (user_id);
CREATE INDEX IF NOT EXISTS index_device_tokens_on_session_id ON device_tokens (session_id);
