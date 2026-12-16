# Ember on Vercel — Phase 0 Probe

Standalone throwaway project (installed and tested apart from Ember's root workspace) implementing Phase 0 items `0.1`–`0.5` and measuring `M1`–`M15` + Gate 0 against Vercel Pro in `iad1`. Deploy it directly from `vercel/probe` with the Vercel CLI (`0.1`), unconnected to the repository's GitHub integration.

## What's included

- **`api/ws.ts`** (`0.3`): WebSocket Gateway Function (`maxDuration: 800`, `iad1`) answering `ping`/`echo` directly, tracking instance identity/uptime (`M5`, `M14`), sending `cutoff` warnings ≥60 s before max duration (`M6`), fencing stale Daemons by `leaseGen`, and relaying frames through Redis Streams (`M1`, `M3`, `M11`).
- **`api/status.ts`**: Returns Gateway instance info, Daemon lifecycle/SIGTERM events (`M9`, `M10`), active lease state, and an authenticated `?action=fence-test` endpoint (Gate 0 #5).
- **`api/queue-bench.ts`**: Measures one hop through Vercel Queues in poll mode (`M4`) via `@vercel/queue`'s `PollingQueueClient`.
- **`api/blob.ts`**: Mints private presigned `PUT`/`GET` URLs via `@vercel/blob` (`issueSignedToken` + `presignUrl`) for direct >4.5 MB uploads and byte-range verification (`M12`).
- **`daemon/`** (`0.4`, `M13`): Single-file bundled Node 22 Alpine container (`daemon/dist/daemon.mjs` + `daemon/Dockerfile`) holding a Turso single-writer lease + SQLite `NOT NULL` atomic fencing statement, performing exact-once cut-sequence channel handovers (`M11`), polling `probe-queue-in` (`M4`), and draining batches on `SIGTERM` (`M9`).
- **`client/run.ts`** (`0.5`): Measurement CLI covering `M1`–`M14` and Gate 0 assertions (hard-capped at 50 sockets unless `--allow-over-50-with-k9` is passed).
- **`client/turso-ember-sql.ts`**: Runs all 93 Ember `migrations/` + 7 `search-migrations/` (FTS5 `porter`), `highlight()`, `filtersStatement`, a 200-message (401-statement) `rekey` batch, and fenced write latency (`M2`) against each Turso plan (**Free**, **Developer**, **Scaler**).

## Local verification (no Vercel account needed)

```bash
pnpm install
pnpm typecheck && pnpm test && pnpm build
```

## Deploying to Vercel Pro (`0.1` & `0.2`)

1. Bundle the Daemon first (`M13` "bundle first, then build"):
   ```bash
   pnpm run build:daemon
   ```
   *(Note: keep `daemon/dist/daemon.mjs` present during `vercel deploy` — remove `daemon/dist/` from `.vercelignore` / ensure Vercel uploads it, or build inside Docker. A `.vercelignore` is included that allows `daemon/dist/` while excluding `node_modules/` and `results/`.)*

2. Create & link a throwaway project on your Vercel Pro team in `iad1` (unconnected to git):
   ```bash
   pnpm vercel link
   ```

3. Add stores in `iad1` via Vercel Marketplace / Storage (`0.2`):
   - **Turso** (benchmark **Free**, **Developer**, and **Scaler** per `K3`) → sets `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`
   - **Upstash Redis** (fixed plan in `iad1`) → sets `REDIS_URL`
   - **Vercel Blob** (private store in `iad1`) → connects via OIDC (`BLOB_STORE_ID` + `VERCEL_OIDC_TOKEN`)

4. Set a random `PROBE_AUTH_SECRET` on the project (`openssl rand -hex 32` — required; all probe endpoints fail closed if unset), then deploy to production (Daemons run only on production deployments):
   ```bash
   pnpm vercel deploy --prod
   ```

## Running the Phase 0 measurements

```bash
export PROBE_URL="https://<your-probe>.vercel.app"
export PROBE_AUTH_SECRET="<your-secret>"

# Fast suite (M1, M2, M3, M4, M5, M7, M11 1,000 handovers, M12 Blob, Gate 0 fencing) + Markdown report
pnpm probe all

# Individual long-running measurements
pnpm probe cutoff          # M6 & M14 (~800s)
pnpm probe deploy-watch    # M8 & M9 (trigger a second `vercel deploy --prod` while running)
pnpm probe daemon-soak     # M10 (72h replacement count)

# Ember's full 93+7 migrations, FTS5 porter, recursive filters, and 200-msg rekey batch on each Turso plan
# (Target disposable throwaway databases; pass --allow-destructive to re-run against a previously seeded DB.)
pnpm probe:turso-sql --plan free --url "$TURSO_FREE_URL" --token "$TURSO_FREE_TOKEN"
pnpm probe:turso-sql --plan developer --url "$TURSO_DEV_URL" --token "$TURSO_DEV_TOKEN"
pnpm probe:turso-sql --plan scaler --url "$TURSO_SCALER_URL" --token "$TURSO_SCALER_TOKEN"
```

All outputs are written to `results/*.json` and consolidated into `results/phase0-report.md`.
