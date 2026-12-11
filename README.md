# Blog Publisher — Google Docs → Sanity

Paste a Google Doc link → **Import** (preview + validation) → **Publish**. The
post is created as a published `post` in Sanity (production dataset), and the
job is marked **SANITY_PUBLISHED** with its Sanity document ID and blog URL.

**Scope:** the publisher writes to Sanity only. It does **not** build or deploy
the website, trigger CI, or check the live site after publishing. It needs no
hosting, FTP/SFTP or GitHub credentials. The post appears on rytsensetech.com
after the site's normal build and upload (see `docs/agent/prod.md`).

The publisher is a **standalone internal Node service**. The website is a
static export (`output: 'export'`, full `out/` upload), so it has no
server/API routes at runtime. Nothing in this folder is part of `next build`
or `out/`, and nothing visitor-facing changes.

Writers: see [DOC-FORMAT.md](DOC-FORMAT.md). It is also served by the dashboard at `/format`.

## Setup (one time)

1. **Google account (OAuth 2.0, not a service account)**
   - A service account cannot create files in a regular (non-Workspace) My Drive — Google
     rejects it with "Service Accounts do not have storage quota". This connects as a real
     Google account instead.
   - Google Cloud console → enable **Google Docs API** and **Google Drive API** → Credentials →
     Create credentials → OAuth client ID → Application type "Desktop app". Put the Client ID
     and Client secret in `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET`.
   - Run `npm run google-oauth-setup` once: it opens a browser for you to sign in with the
     Google account the publisher should use, then prints a refresh token — paste that into
     `GOOGLE_OAUTH_REFRESH_TOKEN`.
   - New Docs (from "Import existing Sanity posts") are created in a "Rytsense Blog Publisher"
     folder in that account's My Drive automatically — no sharing step needed for those. A
     hand-written Doc pasted into "Import a blog" just needs to be in (or shared with) that same
     account.
2. **Sanity token**
   - sanity.io/manage → project `qpte1dkr` → API → Tokens → add a token with **Editor** permission.
   - Put it in `SANITY_WRITE_TOKEN`.
3. **Dashboard sign-in**
   - Run `npm run publisher:hash-password -- <name> <password>` once per person.
   - Join the lines with `;` into `PUBLISHER_ACCOUNTS`.
   - Set `PUBLISHER_SESSION_SECRET` to 32+ random characters.
5. `cp tools/blog-publisher/.env.example tools/blog-publisher/.env`, fill it in, then run `npm run publisher` and open http://127.0.0.1:4310.

`.env` and `data/` (history + log) are gitignored. Secrets are read only on the
server and are never sent to the browser. Log lines are redacted.

**Hosted deployment (Render):** see [DEPLOY-RENDER.md](DEPLOY-RENDER.md).
- **Settings:** Root Directory `tools/blog-publisher`, build `npm ci --omit=dev`, start `node src/server.mjs`, health check `/healthz`.
- **Storage:** a persistent disk at `/var/data` with `PUBLISHER_DATA_DIR=/var/data`.

**Hosted deployment (Vercel):** see [DEPLOY-VERCEL.md](DEPLOY-VERCEL.md).
- Serverless functions (`api/index.mjs`, `api/inngest.mjs`) — no persistent disk; job history
  lives in Neon Postgres and document import/publishing run as durable Inngest functions.
- Additive, not a replacement: local development and the Render deployment above are unaffected.
- **Local runs:** `npm run publisher` behaves as before: 127.0.0.1:4310, `data/` folder, repo sitemaps.

## Statuses

| Status (dashboard) | Meaning |
|---|---|
| Importing | Reading the Google Doc |
| Ready to publish | Previewed, no problems (warnings allowed) |
| Needs fixes | Validation problems: fix the Doc, then **Re-validate** |
| Publishing | Images → Portable Text → Sanity document → publish confirmation |
| **SANITY_PUBLISHED** | The published document exists in Sanity. Shows the Sanity ID and blog URL. |
| Failed | Stopped. **Retry publish** is offered unless the cause was a duplicate. |

Publishing stages: Document fetching → Content extraction → Content validation →
Image processing → Portable Text conversion → Sanity document creation →
Sanity publishing (read back through the published perspective, which is what
the website build reads).

## How it maps to the existing schema

No schema change; everything is written in the shapes the Studio and the migration scripts already use.

| Doc | Sanity `post` field |
|---|---|
| Title / Slug / Region | `title`, `slug.current`, `region` (`global` / `us`) |
| SEO Title / Description / Focus Keyword | `seo.seoTitle`, `seo.seoDescription`, `seo.focusKeyword` |
| Excerpt | `excerpt` |
| Author / Category | `author` → `author` ref, `primaryCategory` → `category` ref (exact name match, published docs only) |
| Template | `templateVariant` (`checklist-v2` / `rcm-v3`; left unset for Default, like existing posts). Unknown value = blocking error. Re-update: a Template line wins (`Default` unsets the field); no Template line keeps the post's current value |
| Banner / Showcase image | `bannerImage` / `showcaseImage`: `{url, alt}` for Cloudinary, otherwise `{asset, alt}` (uploaded) |
| Body | `body` (`richBody`): `block` (normal/h2/h3/h4, bullet/number lists, strong/em/underline/strike-through/code, `link`/`internalLink`), `image`, `externalImage`, `contentTable` |
| FAQs | `inlineFaq[]` (`faqItem`, answer = `linkableText`) |
| — | `publishedAt`, `articleType: BlogPosting`, `wordCount`, `readingTimeMinutes` (migration formula) |

The document ID is `post-global-<slug>` / `post-us-<slug>`, the same convention
as the migration scripts. For a new URL the publisher **creates** that published
ID with `client.create()`, which fails if the ID exists, so creating can never
overwrite a post.

If the Doc's URL (region **and** slug) already exists in Sanity — for example a
post written in Sanity Studio with a random ID — **Publish updates that post in
place** instead:

- It keeps the post's existing `_id`, slug and region, so no second document is created.
- It patches only the importer-managed fields (the same mapping as Re-update). Every other field, such as related posts, reviewer or closing CTA, is kept.
- If the post has an unpublished Studio draft (`drafts.<id>`), the draft is deleted in the same transaction, so it can't later override the update.
- If the post exists only as a Studio draft, it is published under its own ID with the imported content.

The preview warns before publishing, and the button reads **Publish (update existing post)**.

## Safety rules built in

- **Existing URLs are updated, never duplicated or guessed:**
  - One post (published and/or draft) at the same region + slug is updated in place, as described above.
  - The import is refused, listing the IDs and with nothing written, in any of these cases:
    - More than one document matches.
    - A document sits at the post's ID with a different slug or region.
    - Another history entry already manages that post (use **Re-update** there).
  - Identity is checked again right before writing.
  - Same slug in a different region is a different URL and is never touched.
- **One publish per URL at a time:** each publish reserves its URL (`post:<region>:<slug>`) before checking who owns the post. The reservation is held until ownership is recorded.
  - A second job for the same URL fails with "Another publish … is running" and writes nothing.
  - A crashed publish frees the URL after 15 minutes, and its own retry can take it back at once.
  - A publish whose reservation expired and was taken over stops before writing.
  - Stores: the Neon `publisher_reservations` table, or the JSON store.
- **Newer Sanity edits are never overwritten:** the preview records the post's revision IDs, and the write uses `ifRevisionID`. If the post was edited in Studio after the preview, publishing stops and asks for **Re-validate**.
- **Studio drafts are only deleted when confirmed:** the Publish dialog says plainly that an unpublished Studio draft will be permanently deleted. It is deleted only at the exact revision the user confirmed, guarded in the same transaction.
  - A draft that appears or changes after that stops the publish and asks again.
  - A draft nobody confirmed is never touched.
- **Publish dates:** updating an existing post keeps its `publishedAt`, unless the Doc has a **Publish Date** line.
  - A URL that already returns 200 on the website but is not in Sanity (a legacy page) is still refused.
- **No duplicate posts on retry:** a per-job lock blocks double clicks. A job that already created its document only re-confirms it on retry, and crash recovery adopts its own document instead of creating a second one.
- **The previewed version is what gets published:** if the Doc's revision changed after the preview, publishing stops and asks for **Re-validate**.
- **Images:**
  - Only `https` on port 443, with no credentials in the URL.
  - Private, loopback, link-local and metadata IPs are blocked at DNS-lookup time, so DNS rebinding can't get through.
  - At most 3 redirects, each one re-checked.
  - 10 MB cap and a 20 s timeout.
  - The file type comes from its bytes (JPEG/PNG/GIF/WebP/AVIF); SVG is refused.
- **Dashboard sessions:**
  - scrypt password hashes.
  - HMAC-signed `HttpOnly; SameSite=Strict` cookies.
  - Every POST needs a custom request header and a same origin.
  - Strict CSP, a 64 KB body cap and rate limits (login 10 per 15 min per client and 20 per 15 min per account name, import 30 per 10 min, publish 10 per 10 min).
  - Binds to `127.0.0.1` by default. To expose it on a network, put it behind HTTPS and set `PUBLISHER_SECURE_COOKIES=true`.
  - **Production** (`RENDER=true` or `NODE_ENV=production`):
    - binds `0.0.0.0:$PORT`
    - `Secure` cookies and HSTS
    - client address taken from `X-Forwarded-For`
    - refuses to start without `PUBLISHER_DATA_DIR`, a session secret and accounts.

    `GET /healthz` needs no sign-in.
- **Nothing is dropped silently:** footnotes, equations, drawings, images in tables and similar content are errors or warnings in the preview.

## API (same-origin, session cookie)

| Method | Path | |
|---|---|---|
| POST | `/api/blog/validate-url` | `{url}` → checks access, returns the Doc title |
| POST | `/api/blog/import` | `{url}` → job with preview, errors and warnings |
| POST | `/api/blog/validate` | `{id}` → re-reads the Doc and refreshes the preview |
| GET | `/api/blog/:id/preview` | Preview + stages |
| POST | `/api/blog/:id/publish` | 202; runs in the background and ends at `sanity_published` (retry = same call) |
| GET | `/api/blog/:id/status` | Stages, status, last error |
| GET | `/api/blog/history` | Publishing history |
| GET | `/healthz` | Health check for the host (no sign-in): `{"status":"ok"}`, or 503 if the history directory is not writable |

## Tests

`npm run publisher:test` runs about 210 tests that mock Google Docs, Sanity and image downloads. The tests refuse to build a real Sanity client, so nothing is ever written to the production dataset. These tests also run as part of `npm test`.

## Code map

```
src/server.mjs                  entry (npm run publisher; production checks, history import, graceful SIGTERM)
src/server/app.mjs              routes, CSRF/origin checks, CSP, rate limits
src/server/auth.mjs             accounts + signed session cookie
src/google/docUrl.mjs           Doc URL → ID
src/google/docsClient.mjs       service-account JWT → Docs API
src/parse/extract.mjs           Docs JSON → ordered elements (styles, runs, lists, images, tables)
src/parse/blogDoc.mjs           elements → header metadata, body, FAQs (labels: config/doc-format.json)
src/parse/meta.mjs              slug/region/template normalisation, post URL
src/validate.mjs                field rules (mirrors Studio validation)
src/convert/portableText.mjs    → richBody / linkableText / contentTable, link resolution
src/images/safeFetch.mjs        SSRF-safe downloader + type/size detection
src/images/imageProcessor.mjs   probe at import; upload or keep external at publish
src/sanity/sanityGateway.mjs    @sanity/client reads/writes (refs, duplicates, create, assets)
src/sanity/buildPost.mjs        post document builder
src/siteCheck.mjs               import-time check: does the post URL already exist on the site?
src/jobs/pipeline.mjs           stages, idempotency, retries
src/jobs/store.mjs              history (data/jobs.json, atomic writes; importHistory merge)
src/jobs/importHistory.mjs      one-time merge of <dataDir>/import/*.json at startup
public/                         dashboard (no framework)
```
