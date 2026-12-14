# Ember

Slack-like chat on Cloudflare Workers and Durable Objects. See `docs/development.md` for the layout.

- Ember's palette lives in `apps/web/src/index.css` as shadcn/ui tokens. Use the tokens
  (`bg-surface`, `bg-hover`, `text-muted-foreground`, `text-message-ink`, ...) rather than raw colors.
- Add shadcn/ui components with `pnpm dlx shadcn@latest add <name>` from `apps/web`.
- Icons are Iconoir's (7.12.1), as the project's owner chose, picking each one, except those people
  choose for rooms and the rail, from the icon pickers' catalog, and Campfire's picture of Chrome's
  button in the setup help. Import them from `apps/web/src/components/icons/`, never from
  `lucide-react`; its README says how to add one, which is the owner's to pick. shadcn/ui components
  arrive with `lucide-react` icons, so swap those.
- Every WebSocket frame is typed in `packages/protocol`. Change the types there first, validate
  anything from a client in `parseClientFrame`, and keep the worker and web app in step.
- Data is stored through `apps/worker/src/db.ts`, whose SQL must work on both Durable Object SQLite
  and D1; a write that has to be atomic is one `batch`. Schema changes go in a new file under
  `apps/worker/migrations/`, listed in `MIGRATIONS` in `apps/worker/src/migrations.ts` with the kind
  of object whose tables it changes: wrangler applies every file to D1, and each Durable Object
  applies its own kind's that it's missing when it opens. The search index keeps its FTS5 tables in
  its own storage on either backend, since D1 can't export a database holding a virtual table, so
  its changes go in `apps/worker/search-migrations/`, listed in `SEARCH_MIGRATIONS`. The worker tests
  run against both backends, so keep them green on both. Deployments update from release to release,
  so never change a released migration, and add to tables rather than take away
  (`docs/development.md#releasing`).
- Hangs were called huddles. What's stored, what tabs and the Worker say to each other, and the
  Workspace's methods keep "huddle" (`docs/development.md#hangs-were-huddles`): name new code and
  text hang, but never rename those.
- Both backends bind at most 100 values a statement, so never bind a list whose length depends on
  the data. Write one statement per query shape, too: SQLite can't use an index through
  `? IS NULL OR id < ?`. `docs/database.md` compares our schema with Campfire's and lists what's
  left to do.
- Tests live beside the code (`*.test.ts`), except the worker's, which run inside workerd from
  `apps/worker/test/`. Run `pnpm typecheck && pnpm test && pnpm build` before committing.
- The desktop app (`apps/desktop`) installs, builds and is tested apart from Ember's workspace. Only
  its Mac app, signed and notarized, is published, to Ember's downloads (NYLLON LLC's R2 bucket), by
  the Desktop workflow when it's run to: never attach its builds to a release, nor publish a release
  of it on this repository's Releases page, which every copy reads as Ember's
  (`docs/development.md#releasing`). A run signs it only once a reviewer of the `desktop-signing`
  environment approves the run, which is theirs alone to do: never approve one.
- `pnpm perf` load-tests the Worker and the web app (`perf/README.md`). When a change touches
  broadcasts, presence, storage queries or the message timeline, run `pnpm perf --quick` before and
  after it and check the two with `pnpm perf compare`.
- `.claude/skills/` holds Cloudflare's, Vercel's and Addy Osmani's agent skills, copied unmodified:
  refresh them with the commands in its README rather than editing them.
  `vercel-react-best-practices` is written for Next.js, so skip its `server-*` rules and SWR advice,
  and use `React.lazy` where it suggests `next/dynamic`.
- Write code that reads like the surrounding code: small, clearly named functions, and comments
  only where the behavior is non-obvious.
