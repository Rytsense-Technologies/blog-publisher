// Blog publisher dashboard. Talks only to this server's /api; never sees credentials.
const $ = (id) => document.getElementById(id)
const el = (tag, attrs = {}, ...children) => {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v)
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v)
  }
  for (const c of children.flat()) if (c !== null && c !== undefined) n.append(c instanceof Node ? c : document.createTextNode(String(c)))
  return n
}

let currentJobId = null
let pollTimer = null

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: method === 'GET' ? {} : { 'content-type': 'application/json', 'x-publisher-request': '1' },
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  })
  const json = await res.json().catch(() => ({}))
  if (res.status === 401 && path !== '/api/login') showLogin()
  if (!res.ok) throw Object.assign(new Error(json.error || `HTTP ${res.status}`), { status: res.status })
  return json
}

// Mirrors the Studio titles in sanity/schemas/documents/post.ts's region field.
const REGION_LABEL = { global: 'Global', us: 'US', hvac: 'HVAC', nemt: 'NEMT', 'home-services': 'Home Services' }
const STATUS_LABEL = {
  importing: 'Importing', ready: 'Draft', invalid: 'Needs fixes', publishing: 'Publishing',
  sanity_published: 'SANITY_PUBLISHED', failed: 'Failed', deleted: 'Deleted from Sanity',
}
// Template row in the import preview: the Studio name, plus where it came from.
function templateText(p, f) {
  const t = p.template
  if (!t) return f.templateVariant || '—' // preview stored before template labels existed
  if (!t.value) return 'Not recognised — see the problems above'
  return t.fromDoc ? `${t.label} (${t.value}) — from the Template line` : `${t.label} — no Template line in the Doc`
}
const pill = (status) => el('span', { class: `pill ${status}` }, STATUS_LABEL[status] || status)
const fmt = (iso) => (iso ? new Date(iso).toLocaleString() : '—')

// ── Password visibility toggle ──────────────────────────────────────────────
const EYE_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8Z"/><circle cx="12" cy="12" r="3"/></svg>'
const EYE_OFF_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A10.94 10.94 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19M14.12 14.12a3 3 0 1 1-4.24-4.24"/><path d="M1 1l22 22"/></svg>'
$('togglePassword').innerHTML = EYE_ICON
$('togglePassword').addEventListener('click', () => {
  const shown = $('loginPassword').type === 'text'
  $('loginPassword').type = shown ? 'password' : 'text'
  $('togglePassword').innerHTML = shown ? EYE_ICON : EYE_OFF_ICON
  $('togglePassword').setAttribute('aria-label', shown ? 'Show password' : 'Hide password')
  $('togglePassword').setAttribute('aria-pressed', String(!shown))
})

// ── Sidebar views ───────────────────────────────────────────────────────────
const VIEWS = ['history', 'drafts', 'publish', 'sanity']
function showView(name) {
  if (!VIEWS.includes(name)) name = 'history'
  for (const v of document.querySelectorAll('[data-view]')) v.hidden = v.dataset.view !== name
  for (const b of document.querySelectorAll('[data-nav]')) {
    const on = b.dataset.nav === name
    b.classList.toggle('active', on)
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current')
  }
  if (name === 'sanity') $('sanityImportDetails').open = true
  if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`)
  window.scrollTo({ top: 0 })
}
for (const b of document.querySelectorAll('[data-nav]')) b.addEventListener('click', () => showView(b.dataset.nav))

// Blog URL cell: show the readable path as a link, full URL on hover.
function urlCell(href) {
  if (!href) return '—'
  let host = ''
  let path = href
  try { const u = new URL(href); host = u.host; path = u.pathname || '/' } catch { /* not absolute — show as-is */ }
  return el('a', { class: 'url-link', href, target: '_blank', rel: 'noopener', title: href },
    el('span', { class: 'url-path' }, path), host ? el('span', { class: 'url-host' }, host) : null)
}

// ── Session ───────────────────────────────────────────────────────────────
function showLogin() {
  $('scopeInfo').hidden = true
  $('loginCard').hidden = false
  $('app').hidden = true
  $('who').hidden = true
}

async function boot() {
  const s = await api('/api/session')
  if (s.missingSettings?.length) {
    $('missing').hidden = false
    $('missing').textContent = `Setup incomplete — set in tools/blog-publisher/.env: ${s.missingSettings.join(', ')}`
  }
  if (!s.user) return showLogin()
  $('scopeInfo').hidden = false
  $('loginCard').hidden = true
  $('app').hidden = false
  $('who').hidden = false
  $('whoName').textContent = s.user
  showView(location.hash.slice(1))
  loadHistory()
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault()
  $('loginError').textContent = ''
  const f = new FormData(e.target)
  try {
    await api('/api/login', { method: 'POST', body: { name: f.get('name'), password: f.get('password') } })
    e.target.reset()
    boot()
  } catch (err) {
    $('loginError').textContent = err.message
  }
})
$('logout').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {})
  showLogin()
})

// ── Import ────────────────────────────────────────────────────────────────
const busy = (btn, on, label) => {
  btn.disabled = on
  if (label) btn.textContent = label
}

$('validateUrlBtn').addEventListener('click', async () => {
  const btn = $('validateUrlBtn')
  $('importMsg').textContent = ''
  busy(btn, true, 'Checking…')
  try {
    const r = await api('/api/blog/validate-url', { method: 'POST', body: { url: $('docUrl').value } })
    $('importMsg').textContent = `✓ Document found: "${r.title}". Click Import.`
  } catch (err) {
    $('importMsg').textContent = `✗ ${err.message}`
  } finally {
    busy(btn, false, 'Validate URL')
  }
})

$('importForm').addEventListener('submit', async (e) => {
  e.preventDefault()
  const btn = $('importBtn')
  $('importMsg').textContent = 'Fetching the document, checking content and images…'
  busy(btn, true, 'Importing…')
  try {
    const job = await api('/api/blog/import', { method: 'POST', body: { url: $('docUrl').value } })
    $('importMsg').textContent = job.status === 'ready' ? '✓ Imported. Review the preview, then Publish.' : job.status === 'invalid' ? 'Imported with problems — see the preview.' : `✗ ${job.lastError?.message || 'Import failed.'}`
    openJob(job.id)
    loadHistory()
  } catch (err) {
    $('importMsg').textContent = `✗ ${err.message}`
  } finally {
    busy(btn, false, 'Import')
  }
})

// ── Import existing Sanity posts ─────────────────────────────────────────────
const SANITY_PAGE_SIZE = 20
let sanityOffset = 0
let sanityTotal = 0
let sanityRows = []
const sanitySelected = new Set()

function updateSanityImportBtn() {
  $('sanityImportSelectedBtn').textContent = `Import selected (${sanitySelected.size})`
  $('sanityImportSelectedBtn').disabled = sanitySelected.size === 0
}

function renderSanityPosts() {
  $('sanitySelectAll').checked = false
  $('sanityPosts').replaceChildren(
    ...sanityRows.map((p) =>
      el('tr', {},
        el('td', {}, el('input', { type: 'checkbox', checked: sanitySelected.has(p._id), onchange: (e) => {
          if (e.target.checked) sanitySelected.add(p._id)
          else sanitySelected.delete(p._id)
          updateSanityImportBtn()
        } })),
        el('td', {}, p.title || '—'),
        el('td', {}, REGION_LABEL[p.region] || p.region || '—'),
        el('td', {}, p.slug || '—'),
        el('td', {}, p._id),
        el('td', {}, fmt(p.publishedAt)),
        el('td', { id: `sanityStatus-${p._id}` }, ''),
      ),
    ),
  )
  if (!sanityRows.length) $('sanityPosts').append(el('tr', {}, el('td', { colspan: 7, class: 'muted' }, 'No posts found.')))
  const page = Math.floor(sanityOffset / SANITY_PAGE_SIZE) + 1
  const pages = Math.max(1, Math.ceil(sanityTotal / SANITY_PAGE_SIZE))
  $('sanityPageInfo').textContent = `Page ${page} of ${pages} (${sanityTotal} post${sanityTotal === 1 ? '' : 's'})`
  $('sanityPrevPage').disabled = sanityOffset === 0
  $('sanityNextPage').disabled = sanityOffset + SANITY_PAGE_SIZE >= sanityTotal
}

async function loadSanityPosts() {
  const params = new URLSearchParams({ region: $('sanityRegionFilter').value, search: $('sanitySearch').value.trim(), offset: String(sanityOffset), limit: String(SANITY_PAGE_SIZE) })
  const { items, total } = await api(`/api/sanity/posts?${params}`)
  sanityRows = items
  sanityTotal = total
  renderSanityPosts()
}

$('sanityImportDetails').addEventListener('toggle', () => {
  if ($('sanityImportDetails').open && !sanityRows.length) loadSanityPosts().catch((err) => { $('sanityImportMsg').textContent = `✗ ${err.message}` })
})
$('sanitySearchBtn').addEventListener('click', () => { sanityOffset = 0; loadSanityPosts().catch((err) => { $('sanityImportMsg').textContent = `✗ ${err.message}` }) })
$('sanityRegionFilter').addEventListener('change', () => { sanityOffset = 0; loadSanityPosts().catch((err) => { $('sanityImportMsg').textContent = `✗ ${err.message}` }) })
$('sanityPrevPage').addEventListener('click', () => { sanityOffset = Math.max(0, sanityOffset - SANITY_PAGE_SIZE); loadSanityPosts() })
$('sanityNextPage').addEventListener('click', () => { sanityOffset += SANITY_PAGE_SIZE; loadSanityPosts() })
$('sanitySelectAll').addEventListener('change', (e) => {
  for (const p of sanityRows) if (e.target.checked) sanitySelected.add(p._id); else sanitySelected.delete(p._id)
  renderSanityPosts()
  updateSanityImportBtn()
})

$('sanityImportSelectedBtn').addEventListener('click', async () => {
  const ids = [...sanitySelected]
  const btn = $('sanityImportSelectedBtn')
  busy(btn, true, `Importing 0/${ids.length}…`)
  $('sanityImportMsg').textContent = ''
  let ok = 0
  let failed = 0
  for (const [i, id] of ids.entries()) {
    const cell = document.getElementById(`sanityStatus-${id}`)
    if (cell) cell.textContent = 'Importing…'
    try {
      await api('/api/sanity/import', { method: 'POST', body: { sanityId: id } })
      if (cell) cell.textContent = '✓ Imported'
      sanitySelected.delete(id)
      ok++
    } catch (err) {
      if (cell) cell.textContent = `✗ ${err.message}`
      failed++
    }
    busy(btn, true, `Importing ${i + 1}/${ids.length}…`)
  }
  $('sanityImportMsg').textContent = `Imported ${ok} post(s)${failed ? `, ${failed} failed — see the Status column above` : ''}.`
  busy(btn, false)
  updateSanityImportBtn()
  loadHistory()
})

// ── Job view ──────────────────────────────────────────────────────────────
async function openJob(id) {
  currentJobId = id
  showView('publish')
  $('jobArea').hidden = false
  const job = await api(`/api/blog/${id}/preview`)
  renderPreview(job)
  renderStatus(job)
  if (job.status === 'publishing') startPolling()
  $('jobArea').scrollIntoView({ behavior: 'smooth', block: 'start' })
}

// Set from the preview: the existing Sanity post this import will update in place, if any.
let previewExistingPost = null

function renderPreview(job) {
  const p = job.preview
  previewExistingPost = p?.existingPost || null
  const probs = $('problems')
  probs.replaceChildren()
  if (job.errors?.length) probs.append(el('ul', { class: 'problems errors' }, el('strong', {}, `${job.errors.length} problem(s) — fix them in the Google Doc, then Re-validate`), job.errors.map((x) => el('li', {}, x))))
  if (job.warnings?.length) probs.append(el('ul', { class: 'problems warnings' }, el('strong', {}, 'Warnings (publishing is allowed)'), job.warnings.map((x) => el('li', {}, x))))
  if (!p) {
    // Analysis failed before a preview could be built at all (see the error above, already
    // shown via the problems panel / job error — not repeated here). Every section is cleared
    // and shown as explicitly unavailable, rather than silently left blank or showing stale
    // content from a previously viewed job.
    $('fields').replaceChildren()
    $('content').replaceChildren(el('p', { class: 'muted' }, 'Preview unavailable.'))
    $('images').replaceChildren(el('p', { class: 'muted' }, 'Preview unavailable.'))
    $('sidebarCta').replaceChildren(el('p', { class: 'muted' }, 'Preview unavailable.'))
    $('faqTitle').textContent = 'FAQs'
    $('faqs').replaceChildren(el('p', { class: 'muted' }, 'Preview unavailable.'))
    $('links').replaceChildren(el('li', { class: 'muted' }, 'Preview unavailable.'))
    return
  }
  const f = p.fields
  const rows = [
    ['Title', f.title], ['Slug', f.slug], ['Region', REGION_LABEL[f.region] || '—'],
    ['Blog URL', p.blogUrl], ['Sanity ID', p.sanityDocumentId], ['SEO title', `${f.seoTitle} (${f.seoTitle.length})`],
    ['SEO description', `${f.seoDescription} (${f.seoDescription.length})`], ['Excerpt', f.excerpt || '—'],
    ['Author', f.authorName], ['Category', f.categoryName], ['Template', templateText(p, f)],
    ['Focus keyword', f.focusKeyword || '—'], ['Publish date', f.publishedAt ? fmt(f.publishedAt) : 'When published'],
    ['Words', p.wordCount], ['CTAs', p.ctaCount ?? (p.ctas || []).length],
    ['Sidebar CTA', p.hasSidebarCta ? 'Set in this Doc' : 'Sitewide default'],
  ]
  $('fields').replaceChildren(...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v ?? '—')]))

  $('images').replaceChildren(
    ...(p.images || []).map((img) =>
      el('div', { class: `img${img.ok ? '' : ' bad'}` },
        img.ok && img.previewUrl ? el('img', { src: img.previewUrl, alt: img.alt || '', referrerpolicy: 'no-referrer', loading: 'lazy' }) : null,
        el('div', {}, el('strong', {}, img.label), el('br'), `Alt: ${img.alt || 'MISSING'}`, el('br'),
          img.ok ? `${img.width || '?'}×${img.height || '?'} · ${Math.round((img.bytes || 0) / 1024)} KB` : img.error),
      ),
    ),
  )
  if (!p.images?.length) $('images').append(el('p', { class: 'muted' }, 'No images.'))
  // bodyHtml/faqHtml are built server-side from escaped text (src/preview.mjs).
  $('content').innerHTML = p.bodyHtml || '<p>(empty)</p>'
  $('sidebarCta').innerHTML = p.sidebarCtaHtml || '<p class="muted">No Sidebar CTA block in this Doc — the live page will show the sitewide default.</p>'
  $('faqTitle').textContent = `FAQs (${p.faqCount})`
  $('faqs').innerHTML = p.faqHtml || '<p>No FAQ section.</p>'
  $('links').replaceChildren(...(p.links || []).map((l) => el('li', {}, l.type === 'internalLink' ? `Internal → ${l.ref}  (${l.href})` : `${l.href}${l.noFollow ? ' · nofollow' : ''}${l.openInNewTab ? ' · new tab' : ''}`)))
  if (!p.links?.length) $('links').append(el('li', {}, 'No links.'))
}

function renderStatus(job) {
  const stages = job.stages || {}
  $('stages').replaceChildren(
    ...Object.values(stages).map((s) =>
      el('li', { class: s.state }, el('span', { class: 'dot' }, s.state === 'done' ? '✓' : s.state === 'failed' ? '!' : ''),
        el('div', {}, s.label, ' ', s.state !== 'pending' ? el('span', { class: `pill ${s.state === 'done' ? 'ok' : s.state}` }, s.state) : null, s.message ? el('small', {}, s.message) : null)),
    ),
  )
  $('jobError').textContent = job.lastError?.message || job.error || ''
  const actions = $('jobActions')
  actions.replaceChildren(el('span', {}, 'Status: ', pill(job.status)))
  $('publishBtn').disabled = !(job.status === 'ready' || job.canRetryPublish)
  // An import whose URL already exists in Sanity updates that post in place (see the warning).
  const updatesExisting = Boolean(previewExistingPost) && !job.sanityDocumentId
  $('publishBtn').textContent = job.status === 'failed' ? 'Retry publish' : updatesExisting ? 'Publish (update existing post)' : 'Publish'
  $('revalidateBtn').disabled = Boolean(job.sanityDocumentId) || job.status === 'publishing'
  // A "draft" is just a 'ready' job the writer isn't publishing yet — it already sits in history
  // under that status (shown as "Draft" there, see STATUS_LABEL) whether or not they click this;
  // the button only gives them an explicit way to confirm that and return to the list.
  $('saveDraftBtn').disabled = job.status !== 'ready'
  // Final state: the published document exists in Sanity. The website is built and deployed separately.
  const result = $('result')
  result.hidden = job.status !== 'sanity_published'
  if (job.status === 'sanity_published') {
    result.replaceChildren(
      el('strong', {}, '✓ SANITY_PUBLISHED'),
      el('span', { class: 'kv' }, 'Sanity document ID: ', el('code', {}, job.sanityDocumentId)),
      el('span', { class: 'kv' }, 'Blog URL: ', el('code', {}, job.blogUrl)),
      el('small', {}, `Published ${fmt(job.publishedAt)}. The page appears on the website after the next site build and upload.`),
    )
  }
}

function startPolling() {
  clearInterval(pollTimer)
  pollTimer = setInterval(async () => {
    if (!currentJobId) return
    try {
      const s = await api(`/api/blog/${currentJobId}/status`)
      renderStatus(s)
      if (s.status !== 'publishing') {
        clearInterval(pollTimer)
        loadHistory()
      }
    } catch {
      clearInterval(pollTimer)
    }
  }, 2500)
}

// The Publish confirmation: a new post, or an overwrite of an existing one — and, if that post has
// an unpublished Sanity Studio draft, an explicit warning that the draft is permanently deleted.
function publishConfirmText(job, ep) {
  const head = `Sanity ID: ${job.preview?.sanityDocumentId}\nBlog URL: ${job.blogUrl}`
  if (!ep) return `Publish "${job.title}" as a NEW post?\n\n${head}\n\nIt is created as a published post in the production dataset.`
  const dated = job.preview?.fields?.publishedAt ? "replaced by the Doc's Publish Date" : 'kept as it is'
  let text = `OVERWRITE the existing Sanity post "${ep.title || ep.id}"?\n\n${head}\n\n` +
    `• Its title, body, images, SEO, FAQs, author, category and tags are replaced with this Google Doc's content.\n` +
    `• Same document ID and URL. Fields this Doc doesn't manage (related posts, reviewer, closing CTA, …) are kept.\n` +
    `• Publish date: ${dated}.`
  if (ep.hasDraft) {
    text += ep.hasPublished
      ? `\n\n⚠ This post has an UNPUBLISHED SANITY STUDIO DRAFT. Publishing PERMANENTLY DELETES that draft — any unsaved edits in Studio are lost and cannot be recovered.`
      : `\n\n⚠ This post exists only as an UNPUBLISHED SANITY STUDIO DRAFT. Publishing publishes it with this Doc's content and deletes the draft — unsaved Studio edits to those fields are lost and cannot be recovered.`
  }
  return text
}

$('publishBtn').addEventListener('click', async () => {
  if (!currentJobId) return
  const job = await api(`/api/blog/${currentJobId}/preview`)
  const ep = job.preview?.existingPost
  if (!confirm(publishConfirmText(job, ep))) return
  // A Studio draft is only ever discarded at the exact revision confirmed here; if it changes
  // before the write, publishing stops and asks again (see pipeline.mjs updateExisting).
  const discardDraftRev = ep?.hasDraft ? ep.draftRev : null
  try {
    await api(`/api/blog/${currentJobId}/publish`, { method: 'POST', body: { discardDraftRev } })
    startPolling()
  } catch (err) {
    $('jobError').textContent = err.message
  }
})

$('revalidateBtn').addEventListener('click', async () => {
  if (!currentJobId) return
  busy($('revalidateBtn'), true, 'Re-validating…')
  try {
    const job = await api('/api/blog/validate', { method: 'POST', body: { id: currentJobId } })
    await openJob(job.id)
  } catch (err) {
    $('jobError').textContent = err.message
  } finally {
    busy($('revalidateBtn'), false, 'Re-validate')
  }
})

// Nothing to send — a 'ready' job already persisted as-is the moment import/validation
// finished. This just confirms that to the writer and takes them back to history, where it's
// already listed under the "Draft" status (see STATUS_LABEL above).
$('saveDraftBtn').addEventListener('click', () => {
  clearInterval(pollTimer)
  currentJobId = null
  $('jobArea').hidden = true
  loadHistory()
  showView('drafts')
})

// ── History ───────────────────────────────────────────────────────────────
// Drafts = imported but never published (STATUS_LABEL shows 'ready' as "Draft").
const DRAFT_STATUSES = new Set(['ready', 'invalid'])
let allJobs = []
const historyState = { q: '', status: '', sort: 'newest' }
const statusText = (j) => STATUS_LABEL[j.status] || j.status || ''
const regionText = (j) => REGION_LABEL[j.region] || j.region || ''
const time = (iso) => (iso ? Date.parse(iso) || 0 : 0)
const SORTS = {
  newest: (a, b) => time(b.lastUpdatedAt || b.publishedAt || b.createdAt) - time(a.lastUpdatedAt || a.publishedAt || a.createdAt),
  oldest: (a, b) => time(a.createdAt) - time(b.createdAt),
  'url-asc': (a, b) => (!a.blogUrl) - (!b.blogUrl) || (a.blogUrl || '').localeCompare(b.blogUrl || ''),
  'url-desc': (a, b) => (!a.blogUrl) - (!b.blogUrl) || (b.blogUrl || '').localeCompare(a.blogUrl || ''),
  'status-asc': (a, b) => statusText(a).localeCompare(statusText(b)) || SORTS.newest(a, b),
  'status-desc': (a, b) => statusText(b).localeCompare(statusText(a)) || SORTS.newest(a, b),
  'region-asc': (a, b) => (!a.region) - (!b.region) || regionText(a).localeCompare(regionText(b)) || SORTS.newest(a, b),
  'region-desc': (a, b) => (!a.region) - (!b.region) || regionText(b).localeCompare(regionText(a)) || SORTS.newest(a, b),
  'title-asc': (a, b) => (a.title || '').localeCompare(b.title || ''),
}
const matches = (j, q) => !q || [j.title, j.slug, j.blogUrl, j.sanityDocumentId, REGION_LABEL[j.region], statusText(j), j.createdBy]
  .some((v) => v && String(v).toLowerCase().includes(q))

function rowActions(j) {
  return el('td', { class: 'actions' },
    j.canRetryPublish ? el('button', { class: 'btn small', type: 'button', onclick: () => openJob(j.id) }, 'Open & retry') : null,
    j.canReupdate ? el('button', { class: 'btn small', type: 'button', onclick: () => openReupdate(j) }, 'Re-update') : null,
    j.canDelete ? el('button', { class: 'btn small danger', type: 'button', onclick: () => openDelete(j) }, 'Delete') : null,
  )
}
const titleCell = (j) => el('td', { class: 't' }, el('button', { class: 'link', type: 'button', onclick: () => openJob(j.id) }, j.title),
  j.slug ? el('span', { class: 'slug' }, j.slug) : null,
  el('a', { href: j.docUrl, target: '_blank', rel: 'noopener' }, 'Google Doc'))
const emptyRow = (cols, text) => el('tr', {}, el('td', { colspan: cols, class: 'muted' }, text))

function renderHistory() {
  const { q, status, sort } = historyState
  const rows = allJobs
    .filter((j) => (!status || j.status === status) && matches(j, q))
    .sort(SORTS[sort] || SORTS.newest)
  $('history').replaceChildren(
    ...rows.map((j) =>
      el('tr', {},
        titleCell(j),
        el('td', {}, REGION_LABEL[j.region] || '—'),
        el('td', {}, pill(j.status === 'deleted' ? 'deleted' : j.status), j.error ? el('div', { class: 'error' }, j.error) : null),
        el('td', { class: 'url' }, urlCell(j.blogUrl)),
        el('td', { class: 'id' }, j.sanityDocumentId ? el('code', { title: j.sanityDocumentId }, j.sanityDocumentId) : '—'),
        el('td', {}, fmt(j.createdAt), el('br'), el('small', {}, j.createdBy || '')),
        el('td', {}, fmt(j.publishedAt)),
        el('td', {}, j.lastUpdatedAt ? [fmt(j.lastUpdatedAt), el('br'), el('small', {}, j.lastUpdatedBy || '')] : j.deletedAt ? [el('small', {}, `Deleted ${fmt(j.deletedAt)} by ${j.deletedBy || ''}`)] : '—'),
        rowActions(j),
      ),
    ),
  )
  if (!rows.length) $('history').append(emptyRow(9, allJobs.length ? 'No entries match your search or filter.' : 'Nothing published yet.'))
  $('historyResultInfo').textContent = rows.length === allJobs.length ? `${allJobs.length} entries` : `Showing ${rows.length} of ${allJobs.length}`
  for (const th of document.querySelectorAll('th[data-sort]')) {
    const key = th.dataset.sort
    const dir = sort === `${key}-asc` ? 'ascending' : sort === `${key}-desc` ? 'descending' : 'none'
    th.setAttribute('aria-sort', dir)
  }
}

function renderDrafts() {
  const q = $('draftSearch').value.trim().toLowerCase()
  const drafts = allJobs.filter((j) => DRAFT_STATUSES.has(j.status))
  const rows = drafts.filter((j) => matches(j, q)).sort(SORTS.newest)
  $('drafts').replaceChildren(
    ...rows.map((j) =>
      el('tr', {},
        titleCell(j),
        el('td', {}, REGION_LABEL[j.region] || '—'),
        el('td', {}, pill(j.status), j.error ? el('div', { class: 'error' }, j.error) : null),
        el('td', {}, fmt(j.createdAt), el('br'), el('small', {}, j.createdBy || '')),
        el('td', {}, j.lastUpdatedAt ? [fmt(j.lastUpdatedAt), el('br'), el('small', {}, j.lastUpdatedBy || '')] : '—'),
        el('td', { class: 'actions' },
          el('button', { class: 'btn small primary', type: 'button', onclick: () => openJob(j.id) }, 'Open & publish'),
          j.canDelete ? el('button', { class: 'btn small danger', type: 'button', onclick: () => openDelete(j) }, 'Delete') : null),
      ),
    ),
  )
  if (!rows.length) $('drafts').append(emptyRow(6, drafts.length ? 'No drafts match your search.' : 'No drafts. Imported blogs you save as a draft show up here.'))
  const n = drafts.length || ''
  $('draftsCount').textContent = n
  $('navDraftsCount').textContent = n
}

async function loadHistory() {
  const { jobs } = await api('/api/blog/history')
  allJobs = jobs
  renderHistory()
  renderDrafts()
  $('historyCount').textContent = jobs.length || ''
  $('navHistoryCount').textContent = jobs.length || ''
}
$('historySearch').addEventListener('input', (e) => { historyState.q = e.target.value.trim().toLowerCase(); renderHistory() })
$('historyStatus').addEventListener('change', (e) => { historyState.status = e.target.value; renderHistory() })
$('historySort').addEventListener('change', (e) => { historyState.sort = e.target.value; renderHistory() })
for (const th of document.querySelectorAll('th[data-sort]')) {
  const toggle = () => {
    const key = th.dataset.sort
    historyState.sort = historyState.sort === `${key}-asc` ? `${key}-desc` : `${key}-asc`
    $('historySort').value = historyState.sort
    renderHistory()
  }
  th.addEventListener('click', toggle)
  th.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle() } })
}
$('draftSearch').addEventListener('input', renderDrafts)
$('refreshDrafts').addEventListener('click', loadHistory)
$('refreshHistory').addEventListener('click', loadHistory)

// ── Re-update ─────────────────────────────────────────────────────────────
let reupdateJob = null

function resetReupdateDialog() {
  $('reupdateConfirmStep').hidden = false
  $('reupdatePreviewStep').hidden = true
  $('reupdateProblems').replaceChildren()
  $('reupdateDiff').replaceChildren()
  $('reupdateSidebarCta').replaceChildren()
  $('reupdateError').classList.remove('ok')
  $('reupdateError').textContent = ''
  busy($('reupdateFetchBtn'), false, 'Yes, Fetch Latest Content')
  busy($('reupdateApplyBtn'), false, 'Update Existing Blog')
}

function openReupdate(job) {
  reupdateJob = job
  resetReupdateDialog()
  $('reupdateDialog').showModal()
}

function closeReupdate() {
  $('reupdateDialog').close()
  reupdateJob = null
}
$('reupdateCancelBtn').addEventListener('click', closeReupdate)
$('reupdateCancelBtn2').addEventListener('click', closeReupdate)

$('reupdateFetchBtn').addEventListener('click', async () => {
  if (!reupdateJob) return
  busy($('reupdateFetchBtn'), true, 'Fetching…')
  try {
    const job = await api(`/api/blog/${reupdateJob.id}/reupdate/fetch`, { method: 'POST' })
    renderReupdatePreview(job)
  } catch (err) {
    $('reupdateError').textContent = err.message
  } finally {
    busy($('reupdateFetchBtn'), false, 'Yes, Fetch Latest Content')
  }
})

function renderReupdatePreview(job) {
  const p = job.pendingUpdate
  $('reupdateConfirmStep').hidden = true
  $('reupdatePreviewStep').hidden = false
  const probs = $('reupdateProblems')
  probs.replaceChildren()
  if (p.errors?.length) probs.append(el('ul', { class: 'problems errors' }, el('strong', {}, `${p.errors.length} problem(s) — fix them in the Google Doc, then fetch again`), p.errors.map((x) => el('li', {}, x))))
  if (p.warnings?.length) probs.append(el('ul', { class: 'problems warnings' }, el('strong', {}, 'Warnings (update is still allowed)'), p.warnings.map((x) => el('li', {}, x))))

  const rows = p.diff?.rows || []
  $('reupdateDiff').replaceChildren(
    el('thead', {}, el('tr', {}, el('th', {}, 'Field'), el('th', {}, 'Current'), el('th', {}, 'New'))),
    el('tbody', {},
      rows.map((r) =>
        el('tr', { class: r.changed ? 'changed' : '' },
          el('td', {}, r.label),
          el('td', { class: r.changed ? 'before' : 'unchanged' }, r.before ?? '—'),
          el('td', { class: r.changed ? 'after' : 'unchanged' }, r.after ?? '—'),
        ),
      ),
    ),
  )
  if (!rows.length) $('reupdateDiff').append(el('tr', {}, el('td', { class: 'muted' }, 'No comparable fields.')))

  $('reupdateSidebarCta').innerHTML = p.preview?.sidebarCtaHtml || '<p class="muted">No Sidebar CTA block in this Doc.</p>'
  $('reupdateApplyBtn').disabled = Boolean(p.errors?.length)
}

$('reupdateApplyBtn').addEventListener('click', async () => {
  if (!reupdateJob) return
  busy($('reupdateApplyBtn'), true, 'Updating…')
  $('reupdateError').textContent = ''
  try {
    const result = await api(`/api/blog/${reupdateJob.id}/reupdate/apply`, { method: 'POST' })
    loadHistory()
    if (result?.message) {
      // Region changed — the post moved to a new URL; show the .htaccess line to add by hand
      // (this tool never writes to the website repo) instead of silently closing the dialog.
      $('reupdateError').classList.add('ok')
      $('reupdateError').textContent = result.message
      reupdateJob = null
    } else {
      closeReupdate()
    }
  } catch (err) {
    $('reupdateError').textContent = err.message
  } finally {
    busy($('reupdateApplyBtn'), false, 'Update Existing Blog')
  }
})

// ── Delete ────────────────────────────────────────────────────────────────
let deleteJob = null
// Tracks the auto-close timer for the recovery-success message below, so a timer scheduled for
// one dialog instance can never fire against a dialog opened afterwards for a different job.
let deleteRecoveryCloseTimer = null
function clearDeleteRecoveryCloseTimer() {
  clearTimeout(deleteRecoveryCloseTimer)
  deleteRecoveryCloseTimer = null
}
// The native `close` event fires for every way the dialog can close (this timer, the Cancel
// button, or the Escape key), so clearing it here covers all of them in one place.
$('deleteDialog').addEventListener('close', clearDeleteRecoveryCloseTimer)

function openDelete(job) {
  clearDeleteRecoveryCloseTimer()
  deleteJob = job
  $('deleteError').classList.remove('ok')
  $('deleteError').textContent = ''
  if (job.sanityDocumentId) {
    // Deletes the Sanity document (server re-checks its identity first).
    $('deleteTitle').textContent = 'Delete Blog'
    $('deleteMessage').textContent = 'This will permanently delete the selected Sanity blog document. The original Google Doc will not be deleted.'
    $('deleteFields').replaceChildren(
      el('dt', {}, 'Title'), el('dd', {}, job.title),
      el('dt', {}, 'Slug'), el('dd', {}, job.slug || '—'),
      el('dt', {}, 'Sanity document ID'), el('dd', {}, el('code', {}, job.sanityDocumentId)),
    )
  } else {
    // No Sanity document: only the publisher history entry is removed.
    const failed = ['failed', 'invalid'].includes(job.status)
    $('deleteTitle').textContent = failed ? 'Delete Failed Blog Entry?' : 'Delete Blog Entry?'
    $('deleteMessage').textContent = `This will permanently remove this ${failed ? 'failed ' : ''}publishing entry and its associated temporary data from publisher history. Your original Google Doc will not be deleted.`
    $('deleteFields').replaceChildren(
      el('dt', {}, 'Title'), el('dd', {}, job.title),
      el('dt', {}, 'Status'), el('dd', {}, STATUS_LABEL[job.status] || job.status),
    )
  }
  busy($('deleteConfirmBtn'), false, 'Delete Permanently')
  $('deleteDialog').showModal()
}
$('deleteCancelBtn').addEventListener('click', () => $('deleteDialog').close())

$('deleteConfirmBtn').addEventListener('click', async () => {
  if (!deleteJob) return
  busy($('deleteConfirmBtn'), true, 'Deleting…')
  $('deleteError').textContent = ''
  try {
    const result = await api(`/api/blog/${deleteJob.id}/delete`, { method: 'POST' })
    loadHistory()
    deleteJob = null
    if (result?.message) {
      // Recovery path (e.g. the Sanity document was already gone): the dialog's own action
      // succeeded, but it's worth the user seeing why in the same spot errors would show.
      $('deleteError').classList.add('ok')
      $('deleteError').textContent = result.message
      deleteRecoveryCloseTimer = setTimeout(() => $('deleteDialog').close(), 2500)
    } else {
      $('deleteDialog').close()
    }
  } catch (err) {
    $('deleteError').classList.remove('ok')
    $('deleteError').textContent = err.message
  } finally {
    busy($('deleteConfirmBtn'), false, 'Delete Permanently')
  }
})

boot().catch((err) => {
  $('missing').hidden = false
  $('missing').textContent = `Cannot reach the publisher: ${err.message}`
})
