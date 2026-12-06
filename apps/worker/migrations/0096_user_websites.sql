-- The address of each person's website, kept by the Workspace (scope "workspace" in src/migrations.ts)
-- with the person, which their card and page link: an http or https address at a domain, as `websiteOf`
-- in the protocol keeps one, or null while they have none.
ALTER TABLE users ADD COLUMN website TEXT;
