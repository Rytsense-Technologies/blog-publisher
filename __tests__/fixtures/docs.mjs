// Builders for Google Docs API (v1) JSON, shaped like real documents.get responses.

export const run = (content, textStyle = {}) => ({ textRun: { content, textStyle } })
export const bold = (content) => run(content, { bold: true })
export const italic = (content) => run(content, { italic: true })
export const link = (content, url, extra = {}) => run(content, { link: { url }, underline: true, ...extra })

export const para = (elements, { style = 'NORMAL_TEXT', bullet } = {}) => ({
  paragraph: {
    elements: (Array.isArray(elements) ? elements : [elements]).map((e) => (typeof e === 'string' ? run(e) : e)).concat([run('\n')]),
    paragraphStyle: { namedStyleType: style },
    ...(bullet ? { bullet } : {}),
  },
})
export const h = (level, text) => para(text, { style: level === 0 ? 'TITLE' : `HEADING_${level}` })
export const li = (text, listId, level = 0) => para(text, { bullet: { listId, nestingLevel: level } })
export const img = (id) => ({ paragraph: { elements: [{ inlineObjectElement: { inlineObjectId: id } }, run('\n')], paragraphStyle: { namedStyleType: 'NORMAL_TEXT' } } })
export const table = (rows) => ({
  table: { tableRows: rows.map((cells) => ({ tableCells: cells.map((c) => ({ content: [para(c)] })) })) },
})

export function doc(content, { inlineObjects = {}, lists = {}, title = 'Doc file name', revisionId = 'rev-1' } = {}) {
  return { documentId: 'abc', title, revisionId, body: { content: [{ sectionBreak: {} }, ...content] }, inlineObjects, lists }
}

export const LISTS = {
  'kix.bullets': { listProperties: { nestingLevels: [{ glyphSymbol: '●' }, { glyphSymbol: '○' }] } },
  'kix.numbers': { listProperties: { nestingLevels: [{ glyphType: 'DECIMAL' }, { glyphType: 'ALPHA' }] } },
}

export const INLINE = {
  'kix.img1': {
    inlineObjectProperties: {
      embeddedObject: { description: 'Radiology workflow diagram', imageProperties: { contentUri: 'https://lh3.googleusercontent.com/abc123' } },
    },
  },
  'kix.noalt': { inlineObjectProperties: { embeddedObject: { imageProperties: { contentUri: 'https://lh3.googleusercontent.com/zzz' } } } },
}

/** A complete, valid blog document following DOC-FORMAT.md. */
export function sampleBlogDoc(overrides = {}) {
  const meta = {
    Title: 'AI in Radiology Billing: A Practical Guide',
    Slug: 'ai-radiology-billing-guide',
    Region: 'US',
    'SEO Title': 'AI in Radiology Billing: A Practical Guide | Rytsense',
    'SEO Description': 'How AI cuts radiology billing denials: coding checks, prior auth automation, and claim scrubbing explained step by step for imaging centers.',
    Author: 'Ramkumar Pichandi',
    Category: 'RCM',
    Template: 'Default',
    'Banner Image URL': 'https://res.cloudinary.com/demo/image/upload/banner.png',
    'Banner Image Alt': 'Radiologist reviewing a scan',
    ...overrides.meta,
  }
  const lines = Object.entries(meta).filter(([, v]) => v !== undefined).map(([k, v]) => para(`${k}: ${v}`))
  return doc(
    [
      ...lines,
      para('Content'),
      para(['Radiology groups lose revenue to ', bold('preventable denials'), '. This guide shows ', italic('where AI helps'), '.']),
      h(2, 'Why denials happen'),
      para(['Read our ', link('RCM guide', 'https://rytsensetech.com/us/blog/rcm-guide/'), ' or the ', link('CMS rules', 'https://www.cms.gov/rules'), '.']),
      li('Missing prior authorization', 'kix.bullets'),
      li('Coding errors', 'kix.bullets'),
      li('Nested detail', 'kix.bullets', 1),
      h(3, 'Step by step'),
      li('Scrub the claim', 'kix.numbers'),
      li('Submit', 'kix.numbers'),
      img('kix.img1'),
      para('Caption: The new workflow'),
      para('Image: https://images.example.com/chart.png | Alt: Denial rate chart | Caption: 2025 data'),
      table([['Metric', 'Before', 'After'], ['Denials', '12%', [bold('4%')]]]),
      h(2, 'FAQs'),
      h(3, 'Does AI replace coders?'),
      para(['No. It ', bold('flags'), ' risky claims for review.']),
      para('Q: How long does setup take?'),
      para('A: About two weeks.'),
      ...(overrides.extra || []),
    ],
    { inlineObjects: INLINE, lists: LISTS, revisionId: overrides.revisionId || 'rev-1' },
  )
}
