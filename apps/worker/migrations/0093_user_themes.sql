-- The theme each person chose on their profile, kept by the Workspace (scope "workspace" in
-- src/migrations.ts) with the person, so that it holds in every browser they're signed in on, as Slack
-- keeps its preferences with the account: one of THEME_NAMES (packages/protocol/src/themes.ts), or null
-- while they see the workspace's, which the account's settings keep as `ember_theme`.
ALTER TABLE users ADD COLUMN theme TEXT;
