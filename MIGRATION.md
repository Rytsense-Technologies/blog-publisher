# System, Account, Database & API Key Migration Guide

Use this runbook when moving `rytsense-blog-publisher` to a **new machine**, **new hosting/service accounts** (Vercel, Neon, Inngest, Google, Sanity), or **rotating all credentials and database deployments**.

> [!IMPORTANT]
> Never copy `.env` files wholesale between environments or commit secrets to git. Mint fresh API keys and secrets for the new deployment, verify everything works, and only then revoke the old credentials.

---

## 1. Inventory: What Needs to Migrate

| Component | Where it lives | Notes |
|---|---|---|
| **Repository** | Git repo (`rytsense-blog-publisher`) | Code, `vercel.json`, `config/`, `src/db/schema.sql` |
| **Database** | Neon Postgres (`DATABASE_URL`) | Tables: `publisher_jobs`, `publisher_removed_jobs`, `publisher_migrations`, `publisher_rate_limits`, `publisher_reservations` |
| **Durable Jobs** | Inngest (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`) | Functions: `blog-import-analyze`, `blog-publish` (Vercel only) |
| **Hosting** | Vercel (`api/index.mjs`, `api/inngest.mjs`, `public/`) | Or Render (`DEPLOY-RENDER.md`) if using disk-based `jobs.json` |
| **Google Docs/Drive** | Google Cloud OAuth 2.0 (`Desktop app`) + user account | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_REFRESH_TOKEN` |
| **Sanity CMS** | `sanity.io/manage` (project `qpte1dkr`) | `SANITY_WRITE_TOKEN` (Editor permission) |
| **Dashboard Auth** | Env vars | `PUBLISHER_ACCOUNTS`, `PUBLISHER_SESSION_SECRET` |

---

## 2. Phase 1 — Export & Backup (Old System / Accounts)

Before shutting down the old system or revoking old accounts:

1. **Back up the database:**
   - **If migrating from an existing Neon database:**
     Export only the persistent job/migration data (skip ephemeral `publisher_rate_limits` and `publisher_reservations`):
     ```bash
     pg_dump --data-only --no-owner --no-privileges \
       --table=publisher_jobs \
       --table=publisher_removed_jobs \
       --table=publisher_migrations \
       "<OLD_DATABASE_URL>" > neon-backup.sql
     ```
   - **If migrating from local or Render (`jobs.json`):**
     Copy `data/jobs.json` (or `/var/data/jobs.json` from Render via `scp`).
2. **Preserve or note team accounts:**
   - Copy `PUBLISHER_ACCOUNTS` if team members should keep their existing passwords, or plan to re-generate hashes with `npm run hash-password` on the new machine.
3. **Check Google Drive access:**
   - Any Google Docs created by the old account live in the `"Rytsense Blog Publisher"` folder in that account's My Drive. Share that folder (and any externally owned Docs) with the **new** Google account so it can still read/update them.
4. **Confirm clean git state:**
   - Ensure all code changes on the old machine are committed and pushed.

---

## 3. Phase 2 — New System Setup

1. **Install prerequisites:**
   - **Node.js:** `>=20 <25` (required by `package.json` `engines`; `20.x` or `22.x` recommended for Vercel parity).
   - **PostgreSQL CLI (`psql`, `pg_dump`):** Needed to apply `src/db/schema.sql` and restore backups.
2. **Clone and install dependencies:**
   ```bash
   git clone <repo-url> rytsense-blog-publisher
   cd rytsense-blog-publisher
   npm ci
   ```
3. **Create local `.env`:**
   ```bash
   cp .env.example .env
   ```
   Leave secrets blank for now; fill them in as you complete Phases 4 and 5.

---

## 4. Phase 3 — New Database Deployment (Neon Postgres)

1. **Create a new Neon project** under the new Neon account (e.g., database `neondb`, branch `production`).
2. **Apply the schema** from `src/db/schema.sql` (safe and idempotent — uses `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS`):
   ```bash
   psql "<NEW_DIRECT_OR_POOLED_DATABASE_URL>" -f src/db/schema.sql
   ```
3. **Restore job history:**
   - **From old Neon backup:**
     ```bash
     psql "<NEW_DIRECT_OR_POOLED_DATABASE_URL>" -f neon-backup.sql
     ```
     Verify row counts (`SELECT count(*) FROM publisher_jobs;`), then delete `neon-backup.sql` from disk.
   - **From `jobs.json` (local/Render):**
     ```bash
     DATABASE_URL="<NEW_POOLED_DATABASE_URL>" npm run migrate-history -- /path/to/jobs.json
     ```
     `scripts/migrate-history.mjs` is idempotent and resumable — if interrupted, re-running skips already-imported job IDs.
4. **Copy the Pooled connection string:**
   - In Neon Console → **Connect** → toggle **Pooled connection** on. Use this pooled URL for `DATABASE_URL` in Vercel and `.env`.

---

## 5. Phase 4 — Rotate API Keys & Reconnect Accounts

### A. Google Docs & Drive (OAuth 2.0)
> [!NOTE]
> The publisher uses OAuth 2.0 user consent (not a service account), because consumer Google accounts do not support service-account Drive storage quotas.

1. In the new **Google Cloud Console** project:
   - Enable **Google Docs API** and **Google Drive API**.
   - Configure the **OAuth consent screen** (if set to *Testing*, add your new Google account under *Test users*).
   - Go to **Credentials → Create credentials → OAuth client ID → Desktop app**.
2. Put `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` into your local `.env`.
3. Run the one-time consent flow:
   ```bash
   npm run google-oauth-setup
   ```
   Open the printed URL, sign in with the **new** Google account, and approve. Paste the printed `GOOGLE_OAUTH_REFRESH_TOKEN` into `.env` (and later into Vercel).
4. **Audit access to existing Google Docs:**
   Run the read-only access audit against the new Neon database to find any historical Docs the new Google account cannot open:
   ```bash
   PUBLISHER_STORE=neon DATABASE_URL="<NEW_POOLED_DATABASE_URL>" AUDIT_CONFIRM=yes node scripts/audit-doc-access.mjs
   ```
   Share any flagged Docs with the new Google account.

### B. Sanity CMS
1. Open [sanity.io/manage](https://www.sanity.io/manage) → project `qpte1dkr` (or your new Sanity project) → **API → Tokens**.
2. Create a new token with **Editor** permission (`SANITY_WRITE_TOKEN`).
3. If migrating to a different Sanity project/dataset, also update `SANITY_PROJECT_ID`, `SANITY_DATASET`, and `SANITY_API_VERSION`.

### C. Inngest (Vercel Durable Jobs)
1. In [inngest.com](https://www.inngest.com) (new account or new app):
   - Create an **Event Key** → `INNGEST_EVENT_KEY`.
   - Copy the **Signing Key** → `INNGEST_SIGNING_KEY`.

### D. Dashboard Auth Secrets
1. Generate a **new** `PUBLISHER_SESSION_SECRET` (64 hex chars; invalidates all old sessions):
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
2. Generate `PUBLISHER_ACCOUNTS` entries (one per user, joined with `;`):
   ```bash
   npm run hash-password -- <username> '<password-12-plus-chars>'
   ```

---

## 6. Phase 5 — New Hosting Deployment (Vercel)

1. **Create Vercel Project** under the new Vercel account:
   - Import the repository with **Root Directory** set to repo root and **Framework Preset** set to `Other`.
   - Under **Settings → General → Node.js Version**, select `20.x` or `22.x` (must satisfy `>=20 <25` in `package.json`).
2. **Set Environment Variables** (Production; use a separate Neon branch if enabling Preview):
   - `DATABASE_URL` (new Neon **pooled** URL)
   - `INNGEST_EVENT_KEY`
   - `INNGEST_SIGNING_KEY`
   - `PUBLISHER_SESSION_SECRET`
   - `PUBLISHER_ACCOUNTS`
   - `GOOGLE_OAUTH_CLIENT_ID`
   - `GOOGLE_OAUTH_CLIENT_SECRET`
   - `GOOGLE_OAUTH_REFRESH_TOKEN`
   - `SANITY_WRITE_TOKEN`
   - `SANITY_PROJECT_ID` (`qpte1dkr`), `SANITY_DATASET` (`production`), `SANITY_API_VERSION` (`2024-10-01`), `SITE_ORIGIN` (`https://rytsensetech.com`)
   - **Do NOT set** `PUBLISHER_HOST`, `PUBLISHER_PORT`, `PUBLISHER_DATA_DIR`, or `PUBLISHER_SECURE_COOKIES=false` on Vercel.
3. **Deploy** (`vercel --prod` or push to the connected branch).
4. **Sync Inngest endpoint:**
   - In the Inngest dashboard, register `https://<your-vercel-domain>/api/inngest` and confirm both `blog-import-analyze` and `blog-publish` sync.
5. **Custom domain (optional):**
   - Add your domain (e.g. `publisher.rytsensetech.com`) in Vercel **Settings → Domains** and update DNS (`CNAME` / `A` record) to point to the new Vercel project.

---

## 7. Phase 6 — Verification & Old Resource Cleanup

Run these checks against the new deployment before decommissioning the old one:

1. `GET https://<domain>/healthz` → `200 {"status":"ok"}` (confirms Neon `SELECT 1` succeeds).
2. `GET https://<domain>/api/session` → `200` with `"authConfigured":true`.
3. `GET https://<domain>/format` → `200` plain-text doc guide (confirms `DOC-FORMAT.md` was bundled via `vercel.json`).
4. Unsigned Inngest check returns `401` (confirms `INNGEST_SIGNING_KEY` is enforced):
   ```bash
   curl -s -o /dev/null -w '%{http_code}' -X POST https://<domain>/api/inngest
   ```
5. Sign in to the dashboard and run **Import** (preview only — do **not** click Publish) on a real Google Doc to confirm Google OAuth + Inngest + Neon all work end-to-end.
6. Run local unit tests:
   ```bash
   npm test
   ```

Once verified, safely **decommission old resources**:
- Revoke the old `SANITY_WRITE_TOKEN` in `sanity.io/manage`.
- Revoke the old Google OAuth grant at `https://myaccount.google.com/permissions` (and delete the old OAuth client if no longer needed).
- Delete/pause the old Vercel/Render service, old Inngest app, and old Neon project.

---

## 8. Troubleshooting Common Migration Issues

| Symptom | Likely Cause | Fix |
|---|---|---|
| **Vercel function crashes on startup** | `productionProblems()` in `src/config.mjs` rejected config | Check Vercel Function logs; verify `DATABASE_URL`, `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`, `PUBLISHER_ACCOUNTS`, and `PUBLISHER_SESSION_SECRET` (32+ chars) are set, and `PUBLISHER_SECURE_COOKIES` is not `false`. |
| **`/healthz` returns `503 {"status":"database-unavailable"}`** | Wrong `DATABASE_URL`, non-pooled URL, or paused Neon DB | Confirm Neon project is active and `DATABASE_URL` uses the **pooled** connection string. |
| **Publish fails with missing table/relation error** | `src/db/schema.sql` was not applied to the new DB | Run `psql "<NEW_DATABASE_URL>" -f src/db/schema.sql` (creates `publisher_rate_limits`, `publisher_reservations`, etc.). |
| **`google-oauth-setup` says no `refresh_token` returned** | Google account already had an active grant for this OAuth client | Revoke the app at `https://myaccount.google.com/permissions` and re-run `npm run google-oauth-setup`. |
| **Old Google Docs fail to import/re-validate** | New Google account lacks permission on Docs created by the old account | Run `scripts/audit-doc-access.mjs` and share those Docs (or the old `"Rytsense Blog Publisher"` folder) with the new Google account. |
| **Imports hang in `Importing` on Vercel** | Inngest endpoint not synced or keys mismatched | Verify `INNGEST_EVENT_KEY` / `INNGEST_SIGNING_KEY` in Vercel and re-sync `https://<domain>/api/inngest` in the Inngest dashboard. |
| **`GET /format` returns `500`** | `DOC-FORMAT.md` missing from function bundle | Verify `vercel.json` has `includeFiles: "{config/**,DOC-FORMAT.md}"` on `api/index.mjs`. |
