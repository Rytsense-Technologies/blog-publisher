# Deploying the Blog Publisher on Render

This deploys **only the Blog Publisher dashboard** (`tools/blog-publisher/`). It does not build,
deploy or change the Rytsense website. The website keeps its normal build and full `out/` upload.
The publisher writes to Sanity only; a published post appears on the site after the site's next build.

## How it runs on Render

| | |
|---|---|
| Service | One Render **Web Service** (Node), built from this repo with **Root Directory** `tools/blog-publisher` |
| Dependencies | Its own `package.json` / `package-lock.json`. One runtime package, `@sanity/client`. The website's packages are not installed |
| Network | Binds `0.0.0.0:$PORT` (Render sets `PORT`). Render terminates HTTPS |
| Storage | History (`jobs.json`) and the log live on a **Render persistent disk** mounted at `/var/data`. Render's normal filesystem is wiped on every deploy and restart, so the disk is required |
| Health check | `GET /healthz` → `200 {"status":"ok"}` (no sign-in, no details). Returns 503 if the disk is not writable |
| Secrets | Environment variables only. Never sent to the browser. No `.env` file on Render |

Production mode turns on automatically on Render (Render sets `RENDER=true`). In production the
server **refuses to start** in these cases:
- `PUBLISHER_DATA_DIR` is missing, so history would be lost on deploy.
- `PUBLISHER_SECURE_COOKIES=false`.
- The session secret is missing or shorter than 32 characters.
- No accounts are set.
- `PUBLISHER_HOST` is set to a loopback address.

The deploy log says which one.

## 1. Create the service

Render dashboard → **New → Web Service** → connect the GitHub repo `Rytsense-Technologies/rytsense-site-nextjs`.

| Setting | Value |
|---|---|
| Name | `rytsense-blog-publisher` (any) |
| Branch | `main` |
| Region | Any. Keep it fixed: the disk belongs to the region |
| **Root Directory** | `tools/blog-publisher` |
| Runtime | `Node` |
| **Build Command** | `npm ci --omit=dev` |
| **Start Command** | `node src/server.mjs` |
| **Instance Type** | **Starter** or higher. Persistent disks are not available on the Free type |
| **Health Check Path** | `/healthz` (Settings → Health & Alerts) |
| Auto-Deploy | Yes. With a Root Directory set, only commits that change `tools/blog-publisher/` redeploy it |

## 2. Add the persistent disk

Service → **Disks → Add Disk**:

| Setting | Value |
|---|---|
| Name | `publisher-data` |
| **Mount Path** | `/var/data` |
| Size | `1 GB` (history is tens of KB per post; the log rotates at 5 MB) |

A service with a disk runs as **one instance**. Each deploy stops the old instance before the new one
starts, so expect a few seconds of downtime per deploy. That is also what keeps `jobs.json`
single-writer. A publish that is running during a deploy is marked **Failed** (retry is safe) when the
new instance starts.

## 3. Environment variables

Service → **Environment**. Add each as a plain environment variable (values are secret; Render does not show them in logs).

| Key | Value | Required |
|---|---|---|
| `NODE_VERSION` | `24` (the version the tests run on) | Recommended |
| `PUBLISHER_DATA_DIR` | `/var/data` | **Yes** |
| `PUBLISHER_SESSION_SECRET` | 64 random hex characters: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Use a new value, not the local one | **Yes** |
| `PUBLISHER_ACCOUNTS` | One entry per team member, joined with `;` (see section 5) | **Yes** |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | `client_email` from the service-account JSON | **Yes** |
| `GOOGLE_PRIVATE_KEY` | `private_key` from the JSON, starting `-----BEGIN PRIVATE KEY-----`. Paste it either with real line breaks or with the `\n` sequences exactly as in the JSON; both work | **Yes** |
| `SANITY_WRITE_TOKEN` | Sanity token with **Editor** permission (sanity.io/manage → project `qpte1dkr` → API → Tokens). Prefer a token created for Render, so it can be revoked separately | **Yes** |
| `SANITY_PROJECT_ID` | `qpte1dkr` | Default |
| `SANITY_DATASET` | `production` | Default |
| `SANITY_API_VERSION` | `2024-10-01` | Default |
| `SITE_ORIGIN` | `https://rytsensetech.com` | Default |

**Do not set** these: `PORT` (Render sets it), `PUBLISHER_HOST`, `PUBLISHER_PORT`, or
`PUBLISHER_SECURE_COOKIES=false`. Do not copy the local `.env` wholesale: its `PUBLISHER_HOST=127.0.0.1`
and `PUBLISHER_SECURE_COOKIES=false` are local-only and the server will refuse to start with them.

Optional (defaults are right for Render):

| Key | Default in production | Meaning |
|---|---|---|
| `PUBLISHER_SECURE_COOKIES` | `true` | `Secure` session cookie + HSTS header |
| `PUBLISHER_TRUST_PROXY` | `true` | Use `X-Forwarded-For` for the client address in rate limits (Render's proxy sets it) |
| `PUBLISHER_SITE_ROUTES` | `live` | Internal-link and CTA checks use the live site's `sitemap.xml` + `us/sitemap.xml` (cached 10 min). `repo` = the deployed repo copy (stale between deploys), `off` = no check |
| `IMAGE_MAX_BYTES` / `IMAGE_TIMEOUT_MS` | `10485760` / `20000` | Image download limits |

Never upload the service-account JSON file to Render or commit it. The publisher reads the
two values above only. `.env`, `.env.*`, `*service-account*.json`, `*credentials*.json`, `*.pem` and
`data/` are gitignored in this folder.

## 4. Deploy and check

1. Save the settings. Render builds (`npm ci --omit=dev`, a few seconds) and starts the service.
2. The deploy log should show:
   ```
   Rytsense blog publisher → http://0.0.0.0:10000 (production)
   ```
   and **no** "Not configured yet" line. If it shows "Blog publisher NOT started", fix the listed setting.
3. Open `https://<service>.onrender.com/healthz` → `{"status":"ok"}`.
4. Open `https://<service>.onrender.com/`, sign in, and import a Google Doc. Use **Import** (preview) only
   until you are ready; **Publish** writes to the production Sanity dataset.

## 5. Team accounts

Each person gets their own name and password. Run this locally, once per person (the password
needs 12+ characters, and the person can choose it):

```bash
npm run publisher:hash-password -- priya 'a-long-unique-password'
# or, inside tools/blog-publisher:  npm run hash-password -- priya 'a-long-unique-password'
```

It prints `priya:scrypt$...`. Join the lines with `;` into `PUBLISHER_ACCOUNTS`:

```
ram:scrypt$...;priya:scrypt$...;arun:scrypt$...
```

Only the hash is stored; Render never sees the password. History records who imported, published,
updated or deleted each post.
- **Add or remove a person:** edit `PUBLISHER_ACCOUNTS`, then save; Render restarts the service.
- **Removed person:** their open session stops working right away.
- **Sign everyone out:** change `PUBLISHER_SESSION_SECRET`.
- **Session length:** sessions last 12 hours.

## 6. Custom domain (optional)

Example: `publisher.rytsensetech.com`.

1. Service → Settings → **Custom Domains** → add `publisher.rytsensetech.com`.
2. At the DNS provider (Cloudflare), add **only** a new record: `CNAME publisher → <service>.onrender.com`.
   - Set it to **DNS only** (grey cloud) so Render can issue and renew the certificate.
   - Do not change any existing record for the website.
3. Wait for Render to show the domain as verified with a certificate.

No publisher setting changes for a custom domain:
- The session cookie is host-only, `Secure`, `HttpOnly` and `SameSite=Strict`.
- The CSRF check compares the browser's `Origin` with the `Host` the request arrived on, so it works on any domain.
- Use one hostname consistently. Signing in on `onrender.com` does not sign you in on the custom domain.

## 7. Move existing local history onto the disk (one time)

Local history is in `tools/blog-publisher/data/jobs.json` on the machine that has been running the
publisher. To carry it over without losing anything:

1. Copy that file to the disk as `/var/data/import/jobs.json`. Render supports SSH and `scp` for paid
   services: add your SSH public key in Render → Account Settings → SSH Public Keys, then:
   ```bash
   ssh <service-ssh-address> 'mkdir -p /var/data/import'
   scp tools/blog-publisher/data/jobs.json <service-ssh-address>:/var/data/import/jobs.json
   ```
   The SSH address is on the service's **Connect → SSH** tab. If `scp` is refused, check Render's SSH docs
   for the current file-transfer method.
2. Restart the service: Manual Deploy → **Restart service**, or redeploy.
3. On start, the publisher:
   - merges every `/var/data/import/*.json` into the history. Entries already on the server are never overwritten, so importing twice is harmless.
   - logs `history imported {"added":N,"skipped":M}`.
   - renames the file to `jobs.json.imported-<time>`, so it is merged only once.

   An unreadable file is renamed `*.failed-<time>` and the error is logged; the server still starts.

Keep the local file until the dashboard shows the imported entries. Entries left mid-publish locally
show as **Failed** (retry is safe), the same as after any restart.

## 8. Backups

Render takes daily snapshots of persistent disks and can restore one from the Disks page. For an
extra copy, download `/var/data/jobs.json` over `scp` from time to time. The history is a convenience
record: the posts themselves live in Sanity.

## What is not deployed

- No website build, upload or CI is triggered by the publisher or by this service.
- The website deployment configuration (`public/.htaccess`, `out/`, GoDaddy) is untouched.
- Render auto-deploys this service only for changes under `tools/blog-publisher/`. Website-only
  commits do not redeploy it.
