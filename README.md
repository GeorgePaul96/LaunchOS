# LaunchOS — Core Flywheel Slice

The first runnable vertical slice: compose → publish (mock) → touchpoint → attribution → dashboard.
See `docs/superpowers/specs/2026-06-13-core-flywheel-slice-design.md` for scope and rationale,
and `LaunchOS-Spec.md` / `launchos_schema.sql` for the full product vision and canonical schema.

## Run it

```bash
npm install
npm run setup     # runs migrations (creates .pgdata via PGlite) + seeds a demo org
npm run dev       # http://localhost:3000
```

Log in at `/login` with **demo@launchos.com / demo1234**.

Database: **PGlite** (in-process Postgres, WASM) for local dev/test — no install needed. Set
`DATABASE_URL=postgres://…` to point at managed Postgres in production (same migrations, same
code). Tenant isolation is enforced by Postgres **Row-Level Security** (`withOrg` sets
`app.current_org` under a non-privileged role); workers use the service-role connection.

> **PGlite dev note:** PGlite is single-connection and allows only one process per data dir.
> Run a single `npm run dev`. The background job worker runs only against managed Postgres; on
> PGlite, jobs drain **inline** in the POST /posts request, so publishing works in dev too.

### Background worker

Publishing runs through a durable job queue (the `jobs` table). On **managed Postgres**, run a
worker to drain it (the Next server also runs an in-process worker):

```bash
npm run worker     # requires DATABASE_URL=postgres://…
```

On **PGlite dev**, there is no separate worker (single-connection); the POST /posts route
drains the just-enqueued `publish_post` job inline, so publishing works in dev.

### Programmatic access (SDK + MCP)

Mint a key, then call the API:

```bash
npm run apikey                 # prints an sk_… key once
curl -H "Authorization: Bearer sk_…" localhost:3000/api/v1/accounts
```

The OpenAPI 3.1 contract is at `GET /api/v1/openapi.json`; the typed client is `lib/sdk`.

**MCP (Claude Desktop / Cursor):** run `npm run dev`, then point your MCP client at:

```json
{ "mcpServers": { "launchos": {
  "command": "npm", "args": ["run", "mcp"],
  "env": { "LAUNCHOS_API_KEY": "sk_…", "LAUNCHOS_BASE_URL": "http://localhost:3000" }
} } }
```

Tools: `list_accounts`, `list_posts`, `create_post`, `attribution_report`, `contact_journey`, `record_touchpoint`, `record_conversion`.

## Test

```bash
npm test
```

## Architecture

UI → `app/api/v1/*` route handlers → `lib/*` services → Drizzle/SQLite.
- `lib/channel/*` — `ChannelProvider` seam (`MockChannelProvider` now; wrap/native later).
- `lib/jobs/*` — durable Postgres-backed job queue (enqueue / claim via SKIP LOCKED / retry / backoff / DLQ).
- `lib/ai/*` — AI gateway: provider seam (Mock dev/test, Anthropic prod via `ANTHROPIC_API_KEY`), task router, `ai_jobs` cost ledger, per-org budget caps.
- `lib/sdk/*` + `mcp/*` — typed API client + stdio MCP server (Claude/Cursor); `/api/v1/openapi.json` is the contract. API-key auth via `Authorization: Bearer sk_…`.
- `lib/log.ts` + `middleware.ts` — structured JSON logs (secret-redacted) + per-request `x-request-id`; `lib/audit.ts` writes the `audit_log` trail; `lib/ratelimit.ts` rate-limits auth.
- `lib/publishing/*` — post/target lifecycle; publishing runs as a `publish_post` job.
- `lib/attribution/*` — identity stitching, ingest, first/last/linear models, channel report.
- `lib/journey/*` — per-contact timeline.

The database is **Postgres**, accessed via Drizzle: PGlite (`@electric-sql/pglite`, WASM) in
dev/test and node-postgres (`pg`) in production, selected by `DATABASE_URL`. The schema
(`db/schema.ts`) is a subset of `launchos_schema.sql` keeping logical types (native
uuid/timestamptz/jsonb fidelity is a deferred follow-up). Multi-tenant isolation is real
Postgres RLS (enable + force + per-table `org_isolation` policy), with `org_id` query filters
kept as defense-in-depth.

Security: set `SESSION_SECRET` in production (the app refuses to start without it); session
cookies are `Secure` + time-limited; `organizations` is RLS-isolated and `app_user` cannot read
`users`. Auth routes are rate-limited (in-memory). API keys are SHA-256 only.

Set `ANTHROPIC_API_KEY` to use real Claude calls (model `claude-opus-4-8`); without it the AI
gateway runs on a deterministic mock. Per-org monthly AI spend is capped via
`AI_BUDGET_CENTS_DEFAULT` (env) or `organizations.feature_flags.ai_budget_cents`.

## Shorts Machine (gameplay → shorts on autopilot)

Open **/shorts**. Drop gameplay videos on the page, or copy them into `.shorts/inbox/` (picked up
automatically). For each video it:

1. scores every second for action: visual motion (ffmpeg scene change) + audio energy + loudness spikes
   (works for gameplay with no commentary);
2. cuts the top N non-overlapping moments so the peak lands ~2s in (the hook window);
3. writes a different hook, caption, hashtags and YouTube title per clip through the AI gateway (proven
   hook templates when `ANTHROPIC_API_KEY` isn't set);
4. renders 1080x1920 H.264: vertical framing (crop for phone footage, zoom + blurred fill for landscape),
   hook burned in at the top, call-to-action card for the last 3s, loudness normalized to -14 LUFS,
   optional watermark from `.shorts/brand/logo.png`;
5. waits for your review (or auto-approves) and drips clips into your daily posting slots;
6. posts them: **manual** mode flags clips as due (download + copy caption, then mark posted);
   **Upload-Post** mode posts to TikTok / Reels / Shorts in one API call. A clip is "posted"
   only once every platform confirms; Retry sends only the platforms that failed; an interrupted upload is
   looked up again (never blindly resent); clips whose slot passed while the app was closed move to the next
   free slots.

ffmpeg comes from the `ffmpeg-static` npm package (no install needed). A heartbeat in `instrumentation.ts`
calls `POST /api/v1/shorts/tick` every minute, so the inbox is processed and posts go out while
`npm run dev` / `npm start` runs, even with no tab open.

| Env var | Purpose |
|---|---|
| `UPLOAD_POST_API_KEY` | enables auto-posting via upload-post.com (connect accounts in their dashboard; set the profile name in Shorts settings) |
| `FFMPEG_PATH` | use your own ffmpeg instead of the bundled one |
| `SHORTS_DIR` | where videos/clips live (default `.shorts`) |
| `SHORTS_FONT` | .ttf used for overlays (default Impact, then Arial Bold) |
| `SHORTS_CRON=off` / `SHORTS_BASE_URL` | disable the heartbeat / point it at a non-default host:port |

## What this slice deliberately omits

AI gateway / Viral Generator / Campaign Brain, real platform OAuth, Stripe billing, inbox/
messaging, ads, agents, Temporal, pgvector/RAG, SDK/MCP generation, white-label theming,
time-decay & data-driven attribution, browser pixel. Each has a named seam to slot into later.
