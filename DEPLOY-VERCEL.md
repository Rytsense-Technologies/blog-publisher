# Deploying the Blog Publisher on Vercel

This deploys the Blog Publisher dashboard as Vercel serverless functions, backed by Neon
Postgres (job history) and Inngest (durable import/publish). It does not build, deploy or change
the Rytsense website — the publisher writes to Sanity only; a published post appears on the site
after the site's next build. Render deployment (`DEPLOY-RENDER.md`) and local development are
untouched by any of this — this is a separate, additive deployment target.

## How it runs on Vercel

| | |
|---|---|
| Functions | `api/index.mjs` (dashboard + all `/api/*` routes), `api/inngest.mjs` (Inngest's webhook target) — see `vercel.json` for the rewrites that route the app's actual paths to `api/index` |
| Static assets | `public/index.html`, `app.js`, `styles.css` are served directly by Vercel from `public/` — never through a function |
| Job store | **Neon Postgres** (`publisher_jobs`, `publisher_removed_jobs`, `publisher_migrations`, `publisher_rate_limits`, `publisher_reservations` — `src/db/schema.sql`). No local disk is used or needed |
| Background work | Document import/analysis and publishing run as **durable Inngest functions** (`src/inngest/functions.mjs`), triggered by events the HTTP routes send; the routes themselves return immediately (202) with an id to poll |
| Health check | `GET /healthz` → `200 {"status":"ok"}` when the Neon store is active, this runs a real, bounded `SELECT 1` through it (not a filesystem check — there's no local disk to check); `503 {"status":"database-unavailable"}` if that fails or times out |
| Secrets | Vercel Environment Variables only. Never sent to the browser. No `.env` file on Vercel |

Production mode turns on automatically on Vercel (`VERCEL=1`). In production the app **refuses to
initialize** (every request to the function fails with a clear error in the logs) if:
- `DATABASE_URL`, `INNGEST_EVENT_KEY` or `INNGEST_SIGNING_KEY` is missing.
- `PUBLISHER_SECURE_COOKIES=false`.
- The session secret is missing or shorter than 32 characters.
- No accounts are set (`PUBLISHER_ACCOUNTS`).

The function's log output says which one (`src/config.mjs`'s `productionProblems()`).

## 1. Create the Neon database (if not already done)

You already have a Neon project (`blog-publisher-sg`, AWS Singapore, database `neondb`, branch
`production`) with the `publisher_jobs`, `publisher_removed_jobs` and `publisher_migrations`
tables. Batch 3 of this migration added one more table, `publisher_rate_limits` (shared rate
limiting across serverless instances), and the upsert-safety change added `publisher_reservations`
(one row per post URL being published right now, so two jobs can never publish the same URL at
once). **Apply the schema before deploying code that uses it** — without the table, every publish
fails with a database error (safely: nothing is written to Sanity). Apply the full current schema
once:

```bash
psql "$DATABASE_URL" -f src/db/schema.sql
```

(`CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` throughout — safe to run against a
database that already has some of these tables.) Use the Neon **pooled** connection string for
`DATABASE_URL` everywhere below — the app issues many short-lived queries, not long sessions.

## 2. Create the Inngest app

1. [inngest.com](https://www.inngest.com) → create an app (or use an existing one).
2. App → **Event Keys** → create one → this is `INNGEST_EVENT_KEY`.
3. App → **Signing Key** → copy it → this is `INNGEST_SIGNING_KEY`. This key is what makes
   `/api/inngest` reject any request that doesn't actually come from Inngest — never leave it
   unset in production.
4. After the first deploy (step 5 below), add this project's `/api/inngest` URL
   (`https://<your-vercel-domain>/api/inngest`) as the app's endpoint in the Inngest dashboard so
   it can discover and sync the two functions (`blog-import-analyze`, `blog-publish`).

## 3. Create the Vercel project

1. Vercel dashboard → **Add New → Project** → import this repository.
2. **Root Directory**: this repo's root (it's a standalone repository now, not nested under
   another project — no Root Directory override needed).
3. **Framework Preset**: Other (no build step; `api/` functions + static `public/`).
4. Leave Build Command / Output Directory at their defaults (nothing to build).
5. **Node.js runtime version** — check this explicitly; it's the one setting here that can be
   silently wrong without erroring at deploy time:
   - This project's `package.json` declares `"engines": { "node": ">=20 <25" }` — any runtime
     Vercel offers in that range is fine. **Do not** widen, narrow or otherwise edit that
     `engines` field to work around a Vercel setting; fix the Vercel setting instead.
   - Verify what Vercel will actually use: Project → **Settings → General → Node.js Version**.
     Vercel lists the specific major versions it currently supports there — confirm the selected
     one falls inside `>=20 <25` (at the time of writing Vercel offers 18.x/20.x/22.x; it does
     not yet offer 24.x as a selectable project-level version, so **20.x or 22.x** is the
     practical choice here even though the `engines` range technically permits up to <25).
   - If the dropdown's only available options are all outside `>=20 <25` (e.g. Vercel has
     deprecated 20.x without yet offering a compatible newer one), that's a real incompatibility
     to resolve — either accept a slightly newer compatible runtime by *widening* `engines` in a
     deliberate, reviewed change (not a silent workaround), or wait for Vercel to add a
     compatible version. Don't pick an out-of-range version and ignore the mismatch.
   - Changing this setting redeploys the project; there's nothing in the app code that depends on
     a specific Node version beyond what `engines` already states.

## 4. Environment variables

Project → **Settings → Environment Variables**. Add each for the **Production** environment
(and Preview, if you want preview deployments to work against the same database — or point
Preview at a separate Neon branch/dataset if you'd rather keep it isolated).

| Key | Value | Required |
|---|---|---|
| `DATABASE_URL` | Neon **pooled** connection string, `production` branch | **Yes** |
| `INNGEST_EVENT_KEY` | From step 2 | **Yes** |
| `INNGEST_SIGNING_KEY` | From step 2 | **Yes** |
| `PUBLISHER_SESSION_SECRET` | 64 random hex characters: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` — a **new** value, not the local/Render one | **Yes** |
| `PUBLISHER_ACCOUNTS` | One entry per team member, joined with `;` (see "Team accounts" below) | **Yes** |
| `GOOGLE_OAUTH_CLIENT_ID` | From the OAuth client (Google Cloud console → Credentials) | **Yes** |
| `GOOGLE_OAUTH_CLIENT_SECRET` | From the same OAuth client | **Yes** |
| `GOOGLE_OAUTH_REFRESH_TOKEN` | From `npm run google-oauth-setup` (run locally once — see README.md) | **Yes** |
| `SANITY_WRITE_TOKEN` | Sanity token with **Editor** permission (sanity.io/manage → project `qpte1dkr` → API → Tokens). Prefer a token minted for this deployment, so it can be revoked separately from the local/Render one | **Yes** |
| `SANITY_PROJECT_ID` | `qpte1dkr` | Default |
| `SANITY_DATASET` | `production` | Default |
| `SANITY_API_VERSION` | `2024-10-01` | Default |
| `SITE_ORIGIN` | `https://rytsensetech.com` | Default |

**Do not set** `PUBLISHER_HOST`, `PUBLISHER_PORT`, `PUBLISHER_DATA_DIR`, or
`PUBLISHER_SECURE_COOKIES=false` — none of these apply on Vercel (no port binding, no local
disk), and the app will refuse to initialize if cookies are explicitly turned insecure. Do not
copy the local `.env` wholesale — mint fresh values directly in Vercel's UI (see "Credentials to
rotate" below).

Optional:

| Key | Default in production | Meaning |
|---|---|---|
| `PUBLISHER_SITE_ROUTES` | `live` | Internal-link/CTA checks use the live site's `sitemap.xml` + `/us/sitemap.xml` (cached 10 min) |
| `IMAGE_MAX_BYTES` / `IMAGE_TIMEOUT_MS` | `10485760` / `20000` | Image download limits |

## 5. Deploy and check

1. Deploy (push to the connected branch, or `vercel --prod` once you've reviewed everything —
   not something to run without your own explicit go-ahead).
2. Vercel project → **Functions** tab → confirm `api/index` and `api/inngest` both deployed
   without a cold-start error in their logs (a misconfiguration shows up immediately there, per
   the "refuses to initialize" behavior above).

Then work through this checklist (`<domain>` = the Vercel-assigned `*.vercel.app` URL for this
deployment, or the custom domain once step 7 is done):

| # | Check | Expected |
|---|---|---|
| 1 | `GET <domain>/` | The dashboard's `index.html` loads |
| 2 | `GET <domain>/app.js` | Loads with `content-type: text/javascript` |
| 3 | `GET <domain>/styles.css` | Loads with `content-type: text/css` |
| 4 | Response headers on #1–#3 | `content-security-policy`, `x-frame-options: DENY`, `strict-transport-security`, `x-content-type-options: nosniff`, `referrer-policy: no-referrer` all present — these three paths are served by Vercel's static hosting directly (not through `api/index.mjs`), so they only get these headers because of `vercel.json`'s `headers` block; check with `curl -sI <domain>/` (and `/app.js`, `/styles.css`) rather than assuming the JSON config was accepted as written |
| 5 | `GET <domain>/healthz` | `200 {"status":"ok"}` |
| 6 | `GET <domain>/api/session` | `200`, `{"user":null,"authConfigured":true,...}` (not signed in yet, but auth is configured) |
| 7 | `GET <domain>/format` | The Doc-format guide loads as plain text — this is the one route whose correctness depends on `vercel.json`'s `functions.*.includeFiles` glob actually bundling `DOC-FORMAT.md` into the function; a 500 here specifically (while `/healthz` and `/api/session` work) means that glob didn't do what it was supposed to — see `vercel.json` |
| 8 | `/api/inngest` signature verification | `curl -s -o /dev/null -w '%{http_code}' -X POST <domain>/api/inngest` with no signature header should return **401**, not 200 — if the Inngest dashboard (step 2.4) already shows this app's functions synced, that confirms signed requests work; the 401 on an *unsigned* request confirms `INNGEST_SIGNING_KEY` is actually being enforced, not silently skipped |
| 9 | A safe end-to-end check that writes nothing public | Sign in, **Import** (preview only) a real Google Doc, confirm it reaches `ready`/`invalid` within a few seconds (proves the Inngest import function actually ran). **Do not click Publish** for this check — that writes a real, published post to the production Sanity dataset immediately visible once the website rebuilds. If you need to confirm Publish itself works end-to-end, do it once, deliberately, with a post you intend to keep (or are prepared to delete via the dashboard's Delete action afterward) — never as a routine deploy-verification step |

Go back to the Inngest dashboard (step 2.4) and confirm it shows both functions
(`blog-import-analyze`, `blog-publish`) as synced before relying on check #9.

## 6. Team accounts

Same as local/Render — run once per person, locally:

```bash
npm run hash-password -- priya 'a-long-unique-password'
```

Join the printed `name:scrypt$...` lines with `;` into `PUBLISHER_ACCOUNTS`. Only the hash is
stored; Vercel never sees the password.
- **Add/remove a person:** edit the env var, redeploy (or use Vercel's "redeploy" to pick up an
  env var change without a code change).
- **Sign everyone out:** change `PUBLISHER_SESSION_SECRET`.
- **Session length:** 12 hours.

## 7. Custom domain

Example: `publisher.rytsensetech.com`.

1. Project → **Settings → Domains** → add `publisher.rytsensetech.com`.
2. At the DNS provider, add the record Vercel shows (typically a `CNAME` to
   `cname.vercel-dns.com`, or an `A` record for an apex domain).
3. Wait for Vercel to verify the domain and issue a certificate.

No publisher setting changes needed for a custom domain — the session cookie and CSRF origin
check both already work on whatever host the request actually arrives on.

## 8. Move existing history onto Neon (one time)

If there's a `jobs.json` history file from a prior local/Render run you want to carry over,
**first locate and verify it's actually the file you mean to import** — check the modification
date and, if in doubt, inspect it (`node -e "console.log(Object.keys(JSON.parse(require('fs').readFileSync(process.argv[1])).jobs).length)" /path/to/jobs.json` prints the job count without dumping its content) before pointing a real database at it. Then:

```bash
DATABASE_URL=<neon pooled connection string> npm run migrate-history -- /path/to/jobs.json
```

**What "safe to run more than once" actually means — read this before relying on it:**
- It is **idempotent and resumable**, not an all-or-nothing transaction. Each job is inserted
  with its own independent statement, not one big transaction wrapping the whole file.
- If the process is interrupted partway through (network drop, killed process, etc.), whatever
  jobs had already been inserted **stay inserted** — nothing is rolled back.
- Re-running the exact same command afterward is still safe: every job id is checked against
  what's already in Neon before being inserted, so the jobs from the interrupted run are
  recognized as already-present and skipped; only the remaining ones are added. The final
  `publisher_migrations` audit row (checksum + counts) is only written once the whole file has
  been processed, so a run that never completed won't yet show as "already imported" — running
  it again is exactly the right thing to do, not a risk of duplication.
- It never overwrites a job already in Neon, and never resurrects one already recorded as
  removed — in either direction (first run or a resumed one).
- It only prints counts and the checksum — never job content.

## 9. Deployment rollback

Rolling back the **app deployment** and rolling back a **database schema change** are different
operations — Vercel's rollback only ever affects which code is serving requests, never the Neon
database's contents or schema.

**Rolling back the app:**
1. Vercel project → **Deployments** tab. Each past deployment is listed with its commit and
   status; the one currently serving production traffic is marked **Current**.
2. Find the last deployment you know was healthy (confirmed via the checklist in step 5 above,
   or simply the one before the change that caused a problem).
3. Open its "..." menu → **Promote to Production** (older Vercel UIs call this "Redeploy" or
   "Rollback" — the action is the same: it serves that exact previous build again, immediately,
   without rebuilding).
4. Re-run the step 5 checklist against production to confirm the rollback actually took effect
   (`/healthz`, `/api/session`, and ideally the full checklist — a rollback is itself a deploy
   and deserves the same verification).

**Why a database/schema rollback needs separate planning:** promoting an older deployment does
**not** undo anything in Neon. If the problem that triggered the rollback involved a schema
change (a new column, a new table) or data written by the new code in a shape the old code
doesn't expect, rolling back the app alone can leave the *old* code running against a database
shape it wasn't built for. Before rolling back for a database-related issue:
- Check whether the old code can tolerate the current schema as-is (every table/column this
  project has added so far is purely additive — `CREATE TABLE IF NOT EXISTS` /
  new nullable columns — so simply rolling back the app is safe for everything in
  `src/db/schema.sql` as of this migration).
- If a future change ever *removes or renames* a column/table the old code reads, a schema
  rollback (a separate, manually-written migration) would need to run *before* promoting the
  old deployment, not after — otherwise the old code starts erroring against a schema that no
  longer has what it expects.
- `scripts/migrate-history.mjs`'s own idempotency (see step 8) means re-running it is never the
  wrong move if you're unsure whether a given import landed — but it only ever adds rows, so it
  cannot "roll back" a schema change either.

## Running the integration tests (optional, real-database)

`__tests__/neonIntegration.test.mjs` runs the same operations (`create`/`get`/`update`/`claim`,
including genuinely concurrent claims, `remove` + its audit record, `importHistory`, and the
rate limiter) against a **real** Postgres database instead of the fake used by the rest of the
test suite (`npm test`). It is skipped automatically unless configured, and refuses to run
against anything that doesn't look like a disposable test database:

```bash
TEST_DATABASE_URL=<a separate, disposable Neon database or branch — never DATABASE_URL> npm run test:integration
```

- `TEST_DATABASE_URL`'s database name must contain `test` (e.g. `blog_publisher_test`), or the
  suite refuses to run. Override only if you're certain, with `TEST_DATABASE_ALLOW_UNSAFE=true`.
- It refuses outright — before touching anything — if `TEST_DATABASE_URL` is identical to
  `DATABASE_URL`.
- It applies `src/db/schema.sql` to the test database itself (safe to re-run; every statement is
  `CREATE ... IF NOT EXISTS`), then creates and cleans up its own rows by exact id/key — it never
  runs a blanket `DELETE` against any table. Cleanup runs even if a test fails.
- One test deliberately documents, rather than hides, a known limitation:
  `scripts/migrate-history.mjs`'s underlying `importHistory()` is safe for the sequential,
  one-shot way it's actually used (re-running it is idempotent — see step 8), but is **not**
  guaranteed race-free if called concurrently for the same brand-new job id (its insert has no
  `ON CONFLICT` clause, unlike `store.create()`). This is intentional — it is not a workaround —
  and is called out explicitly in that test's own comments.
- Never point `TEST_DATABASE_URL` at the Neon project backing this project's real deployment.

## Running the rate-limit cleanup (optional, recommended periodically)

`publisher_rate_limits` gets one row per (rate-limit bucket, time window) the Neon-backed
limiter sees, and nothing deletes an old one automatically — that housekeeping used to happen
inline, probabilistically, inside every rate-limit check, but was removed (it was fired without
being awaited, and a Vercel function instance can be frozen right after its response is sent, so
it had no real guarantee of ever completing; awaiting it inline instead would have added latency
to every rate-limit decision for a concern unrelated to the decision itself). Cleanup is now a
standalone script, run independently of any request:

This is a **destructive** script (it deletes rows), so it has two deliberate safety gates, both
checked before it ever connects to a database:

- It never reads this project's local `.env` — `DATABASE_URL` must be set explicitly in the
  environment the command actually runs with. Running it with no `DATABASE_URL` set does **not**
  fall back to the one in `.env`; it refuses immediately.
- It requires an explicit `--yes` flag. Without it, it refuses immediately, even with a valid
  `DATABASE_URL`.

```bash
DATABASE_URL=<neon pooled connection string> npm run cleanup-rate-limits -- --yes
# optional flags, all default to sensible values:
#   --max-age-hours=2   (delete rows older than this; windows are at most 15 minutes in this app)
#   --batch-size=1000   (rows per DELETE statement, so one run never locks/scans everything at once)
#   --max-batches=100   (caps total work per invocation; if there's a huge backlog it stops safely
#                         and reports how much it did — just run the same command again to continue)
```

Before deleting anything, it prints which database it's about to touch (host + database name) —
never credentials, never the full connection string — so you can confirm it's pointed at the
right place.

**This repo does not run this on a schedule, and nothing wires it into `vercel.json`.** Whether
and how often to run it is your call; some options if you want it automatic:
- **Vercel Cron Jobs** — add a `crons` entry to `vercel.json` pointing at a small wrapper
  endpoint that calls `cleanupRateLimits()` (Vercel Cron Jobs invoke an HTTP endpoint, not an
  arbitrary script, so this needs a thin `api/` route around the function in
  `scripts/cleanup-rate-limits.mjs` if you want this route — and that route would need its own
  way of supplying `--yes`-equivalent intent and the explicit database target, since there's no
  CLI invocation to pass flags to). This is a deliberate choice to make, not something this
  migration enables for you — Cron Jobs have their own billing/plan implications on Vercel.
- **A scheduled GitHub Actions workflow** (or any other scheduler you already run) that checks
  out this repo and runs the `npm run cleanup-rate-limits -- --yes` command above with
  `DATABASE_URL` set as a secret (never committed, never logged by the workflow).
- **Just run it by hand occasionally.** The table grows slowly (one row per limiter bucket per
  window), so there's no urgency — this is housekeeping, not a correctness requirement.

## Credentials to rotate before going live

This migration moves the app onto new infrastructure and trust boundaries. Treat these as
needing **fresh values minted directly in Vercel's environment variable UI**, not copied from
the local `.env`:
- `PUBLISHER_SESSION_SECRET` — cheap to rotate, immediately invalidates old sessions.
- `SANITY_WRITE_TOKEN` — mint a Vercel-specific one so it can be revoked independently.
- `DATABASE_URL` — confirm it's the Neon **pooled** connection string you intend for this
  specific deployment, not a copy-pasted one from local testing.
- `INNGEST_EVENT_KEY` / `INNGEST_SIGNING_KEY` — new to this migration; never commit or log them.

## What is not deployed

- No website build, upload or CI is triggered by the publisher or by Vercel in this project.
- Render deployment (`DEPLOY-RENDER.md`) and local development (`README.md`) are unaffected —
  both keep using the local JSON file store and the direct (non-Inngest) pipeline calls.
