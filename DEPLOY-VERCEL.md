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
| Job store | **Neon Postgres** (`publisher_jobs`, `publisher_removed_jobs`, `publisher_migrations`, `publisher_rate_limits` — `src/db/schema.sql`). No local disk is used or needed |
| Background work | Document import/analysis and publishing run as **durable Inngest functions** (`src/inngest/functions.mjs`), triggered by events the HTTP routes send; the routes themselves return immediately (202) with an id to poll |
| Health check | `GET /healthz` → `200 {"status":"ok"}` — checks nothing filesystem-related when the Neon store is active |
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
limiting across serverless instances). Apply the full current schema once:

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
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | `client_email` from the service-account JSON | **Yes** |
| `GOOGLE_PRIVATE_KEY` | `private_key` from the JSON, starting `-----BEGIN PRIVATE KEY-----` | **Yes** |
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
2. `https://<your-vercel-domain>/healthz` → `{"status":"ok"}`.
3. Vercel project → **Functions** tab → confirm `api/index` and `api/inngest` both deployed
   without a cold-start error in their logs (a misconfiguration shows up immediately there, per
   the "refuses to initialize" behavior above).
4. Go back to the Inngest dashboard (step 2.4) and confirm it synced the two functions.
5. Sign in, **Import** (preview only) a test Google Doc, confirm it reaches `ready`/`invalid`
   within a few seconds (via the Inngest function). Only use **Publish** once you're ready to
   write to the production Sanity dataset.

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

## 8. Move existing history onto Neon (one time, idempotent)

If there's a `jobs.json` history file from a prior local/Render run you want to carry over:

```bash
DATABASE_URL=<neon pooled connection string> node scripts/migrate-history.mjs /path/to/jobs.json
```

- Safe to run more than once with the same file — it checks the file's checksum against
  `publisher_migrations` and does nothing the second time.
- Never overwrites a job already in Neon, and never resurrects one already recorded as removed.
- Only prints counts and the checksum — never job content.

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
