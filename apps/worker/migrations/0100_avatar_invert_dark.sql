-- Whether a bot's uploaded avatar inverts its colors in dark mode, kept by the Workspace (scope
-- "workspace" in src/migrations.ts) on its user, so a dark monochrome mark on transparent stays
-- visible on dark backgrounds. 1 when it does, and 0 otherwise, which every user starts at.
ALTER TABLE users ADD COLUMN avatar_invert_dark INTEGER NOT NULL DEFAULT 0;
