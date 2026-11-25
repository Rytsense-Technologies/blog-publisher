/** Portable Text → escaped HTML for the dashboard preview (never trusts document text). */
import { escapeHtml as e } from './util/misc.mjs'

function spans(block) {
  const defs = Object.fromEntries((block.markDefs || []).map((d) => [d._key, d]))
  return block.children
    .map((c) => {
      let html = e(c.text).replace(/\n/g, '<br>')
      for (const m of c.marks) {
        if (m === 'strong') html = `<strong>${html}</strong>`
        else if (m === 'em') html = `<em>${html}</em>`
        else if (m === 'underline') html = `<u>${html}</u>`
        else if (m === 'strike-through') html = `<s>${html}</s>`
        else if (m === 'code') html = `<code>${html}</code>`
        else if (defs[m]?._type === 'link') {
          const d = defs[m]
          const tags = [d.noFollow ? 'nofollow' : '', d.openInNewTab ? 'new tab' : ''].filter(Boolean).join(', ')
          html = `<a class="pv-link" href="${e(d.href)}" target="_blank" rel="noopener noreferrer" title="${e(d.href)}${tags ? ` (${tags})` : ''}">${html}</a>`
        } else if (defs[m]?._type === 'internalLink') {
          html = `<a class="pv-link pv-internal" title="Internal link → ${e(defs[m].reference._ref)}">${html}</a>`
        }
      }
      return html
    })
    .join('')
}

export function renderPreviewHtml(body) {
  const out = []
  let list = null
  const closeList = () => {
    if (list) out.push(`</${list}>`)
    list = null
  }
  for (const b of body) {
    if (b._type === 'block' && b.listItem) {
      const tag = b.listItem === 'number' ? 'ol' : 'ul'
      if (list !== tag) {
        closeList()
        out.push(`<${tag}>`)
        list = tag
      }
      out.push(`<li class="pv-l${b.level || 1}">${spans(b)}</li>`)
      continue
    }
    closeList()
    if (b._type === 'block') {
      const tag = { h2: 'h2', h3: 'h3', h4: 'h4', blockquote: 'blockquote' }[b.style] || 'p'
      out.push(`<${tag}>${spans(b)}</${tag}>`)
    } else if (b._type === 'externalImage' || b._type === 'image') {
      const src = b.url || ''
      out.push(
        `<figure>${src ? `<img src="${e(src)}" alt="${e(b.alt)}" loading="lazy" referrerpolicy="no-referrer">` : '<div class="pv-noimg">Image</div>'}<figcaption>Alt: ${e(b.alt) || '<b>missing</b>'}${b.caption ? ` · Caption: ${e(b.caption)}` : ''}</figcaption></figure>`,
      )
    } else if (b._type === 'cta') {
      out.push(
        `<div class="pv-cta"><strong>${e(b.title)}</strong>${b.subtitle ? `<p>${e(b.subtitle)}</p>` : ''}<span class="pv-cta-btn">${e(b.buttonText)} → ${e(b.buttonHref)}</span></div>`,
      )
    } else if (b._type === 'contentTable') {
      const cell = (blocks) => blocks.map(spans).join('<br>')
      out.push(
        `<table><thead><tr>${b.headers.map((h) => `<th>${e(h)}</th>`).join('')}</tr></thead><tbody>${b.rows
          .map((r) => `<tr>${r.cells.map((c) => `<td>${cell(c.content)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table>`,
      )
    }
  }
  closeList()
  return out.join('\n')
}

/** The sidebar CTA card, rendered close to how it looks on the live post (blog/SanityBlogPostLayout.jsx). */
export function renderSidebarCtaHtml(sidebarCta) {
  if (!sidebarCta) return ''
  return `<div class="pv-sidebar-cta"><strong>${e(sidebarCta.heading)}</strong>${sidebarCta.subtext ? `<p>${e(sidebarCta.subtext)}</p>` : ''}<span class="pv-sidebar-cta-btn">${e(sidebarCta.buttonText)} → ${e(sidebarCta.buttonHref)}</span></div>`
}

export function renderFaqHtml(inlineFaq) {
  return inlineFaq.map((f) => `<details open><summary>${e(f.question)}</summary>${f.answer.map((b) => `<p>${spans(b)}</p>`).join('')}</details>`).join('\n')
}
