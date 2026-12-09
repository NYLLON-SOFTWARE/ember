-- A room's topic, kept by the Workspace (scope "workspace" in src/migrations.ts) with the room, as a
-- Slack channel's topic is: plain text, "" until the room's creator or an administrator sets one in
-- its settings, shown beside the room's name. A direct message has no topic, and the column stays "".
ALTER TABLE rooms ADD COLUMN topic TEXT NOT NULL DEFAULT '';
