RYTSENSE BLOG — GOOGLE DOC FORMAT
=================================

Write the blog in Google Docs exactly like this, share the Doc with the
publisher's service-account email (Viewer), then paste the Doc link into the
Blog Publisher and click Import. The preview shows what will be published and
lists anything that needs fixing.

1. HEADER (top of the document)
-------------------------------
One "Label: value" per line (or a 2-column table with the label on the left):

  Title: AI in Radiology Billing: A Practical Guide           (required, max 120)
  Slug: ai-radiology-billing-guide                            (lowercase-with-hyphens; a full post URL also works)
  Region: US                                                  (required: Global, US, HVAC, NEMT or Home Services)
  SEO Title: AI in Radiology Billing | Rytsense               (required, aim 30–60 chars)
  SEO Description: How AI cuts radiology billing denials…    (required, aim 110–160 chars)
  Excerpt: Short summary for blog cards                       (optional, max 220; defaults to SEO Description)
  Author: Ramkumar Pichandi                                   (required, exact name of an Author in Sanity)
  Category: RCM                                               (required, exact name of a Category in Sanity)
  Template: Checklist                                         (optional: Default, Checklist, RCM — see TEMPLATE below)
  Banner Image URL: https://res.cloudinary.com/…/banner.png   (required — hero image; "Featured Image" also works)
  Banner Image Alt: Radiologist reviewing a scan              (required; "Featured Image Alt" also works)
  Showcase Image URL: https://…/card.png                      (optional — listing cards; defaults to banner)
  Showcase Image Alt: …                                       (required if Showcase Image URL is given)
  Focus Keyword: radiology billing AI                         (optional)
  Published Date: 2026-11-20                                  (optional; defaults to the moment you publish)
  Tags: RCM, Denials, Automation                               (optional, comma-separated; each tag must already exist in Sanity — an unknown tag is skipped with a warning, not an error)

Then a line with just:

  Content

TEMPLATE — which blog layout the website uses for this post:
  Default    (also "Standard")                    → the standard layout every older post uses
  Checklist  (also "Checklist v2", "checklist-v2") → Checklist (v2) layout
  RCM        (also "RCM v3", "rcm-v3")             → RCM (v3) radiology-style layout
  Case doesn't matter. No Template line = Default. Any other value stops the
  import with an error listing these values; it never picks a layout for you.
  Re-update applies a changed Template line. If the Doc has no Template line,
  Re-update keeps whatever template the post already has (for example, one
  chosen in Sanity Studio).

Everything below "Content" is the article. (Instead of a Title line you may
make the title the first line, styled "Heading 1".)

2. ARTICLE BODY
---------------
Use the Google Docs style menu, not font size:
  - Heading 2  → main sections (these build the table of contents)
  - Heading 3  → sub-sections        - Heading 4 → smaller sub-sections
  - Normal text → paragraphs
  - Do NOT use Heading 1 in the body (the title is the only H1).

Supported formatting: bold, italic, underline, strikethrough, links,
bulleted lists, numbered lists (nested levels too), tables (first row =
column headers), and code (text in a monospace font such as Courier New).

Links:
  - Links to other Rytsense blog posts become internal links automatically.
  - Other rytsensetech.com pages open in the same tab.
  - External links open in a new tab with rel="nofollow" (site default).

Images — either:
  a) Insert the image into the Doc and set its alt text
     (right-click the image → Alt text → Description), or
  b) Add a line:  Image: https://…/picture.png | Alt: What the image shows | Caption: Optional caption
A line "Caption: …" directly under an inserted image becomes its caption.
Every image needs alt text. JPEG, PNG, WebP, GIF and AVIF up to 10 MB; SVG is
not accepted. Cloudinary images stay on Cloudinary; all others are uploaded to
Sanity.

3. CTAs (optional, anywhere in the body)
----------------------------------------
Put a CTA on its own line(s), wherever it makes sense in the article — it is
never moved, and plain text is never auto-converted into one. Three forms:

  [CTA: Discover Rytsense AI Voice Agent | /ai-voice-agent/]

A full block with more control (put each field on its own line, in any
order, between [CTA_START] and [CTA_END]):

  [CTA_START]
  HEADING: Ready to automate your HVAC operations?
  DESCRIPTION: Discover how Rytsense helps HVAC companies automate customer communication and dispatch.
  BUTTON: Explore Rytsense
  URL: /contact/
  STYLE: primary
  [CTA_END]

HEADING and URL are required; DESCRIPTION, BUTTON and STYLE are optional
(BUTTON defaults to "Learn More"; STYLE is accepted but not yet visually
differentiated — every CTA renders the same way today).

A predefined CTA from the shared library (tools/blog-publisher/config/cta-library.json):

  [CTA:CONTACT]
  [CTA:DEMO:nemt]            (DEMO always needs a target — there is no single
  [CTA:DEMO:hvac]             universal demo page; the preview lists valid keys
                               if you leave it out)
  [CTA:PRODUCT:ai-voice-agent]   (becomes a link to /ai-voice-agent/, checked
                                   against the real site like any other link)

Every CTA destination is checked against the live site before publishing —
an unknown page is a publish-blocking error in the preview, with the exact
URL that doesn't resolve. A marker that looks like a CTA but doesn't match
one of the three forms above is also reported, never silently ignored.

3b. Sidebar CTA (optional, anywhere in the body)
-------------------------------------------------
The sticky promo card next to the article (below the table of contents) is
separate from the CTAs in section 3 above — those sit inside the article
text; this is the one card next to it. Put it on its own lines, anywhere in
the body — it is never moved, and if you don't add one the card falls back
to the sitewide default:

  [SIDEBAR_CTA_START]
  HEADING: Ready to Build Your First Logistics AI Solution?
  DESCRIPTION: Let's discuss how AI can improve your logistics operations.
  BUTTON: Discuss Your AI Project
  URL: /contact-us/
  STYLE: primary
  [SIDEBAR_CTA_END]

HEADING, BUTTON and URL are required; DESCRIPTION and STYLE are optional
(STYLE is accepted but not yet visually differentiated, same as the
in-content CTA's STYLE). The URL is checked against the live site before
publishing, exactly like any other link. Only the first
[SIDEBAR_CTA_START]…[SIDEBAR_CTA_END] block in a document is used.

Quick reference — three different markers, easy to mix up:
  [CTA_START] … [CTA_END]                  in-content CTA card (section 3)
  [CTA:PRODUCT:…] / [CTA:NAME]              in-content CTA from the shared library (section 3)
  [SIDEBAR_CTA_START] … [SIDEBAR_CTA_END]   the one sidebar card next to the article (this section)

4. Internal links (optional, anywhere in the body)
----------------------------------------------------
Internal linking is entirely manual — select text in Google Docs and use
Insert > Link as normal. Nothing is ever auto-generated, suggested or
inserted on your behalf; if you don't add a link, the text stays plain text.

A link to another Rytsense blog post becomes a tracked internal reference
automatically; a link to any other real page on the site is kept and checked
against the live site; a link to a page that does not exist is a
publish-blocking error. The exact anchor text and destination you chose are
preserved as written.

Written-out instructions in place of a real link — a line like "Internal
Link:" followed by "Anchor Text: …" / "URL: …" — are not a hyperlink and are
never turned into one automatically; they are reported as a publish-blocking
error instead of being published as visible text. Select the actual anchor
text and use Insert > Link (Ctrl+K) as described above, then delete the
instructional lines.

5. FAQs (optional, at the end)
------------------------------
A heading called "FAQs" (or "FAQ" / "Frequently Asked Questions"), then each
question as a smaller heading with the answer below it:

  FAQs                              (Heading 2)
  Does AI replace coders?           (Heading 3)
  No. It flags risky claims for review.

or as Q:/A: lines:

  Q: How long does setup take?
  A: About two weeks.

FAQs appear in the FAQ section of the post and in Google's FAQ schema. Add at
least 2. Answers support bold, italic and links (not lists or images).

6. NOT SUPPORTED (the preview will tell you)
--------------------------------------------
Footnotes, equations, drawings/charts, images inside tables, links to headings
inside the Doc. The Doc's own table of contents is ignored (the website builds
one). Only the first tab of a multi-tab Doc is read.

7. AFTER PUBLISHING
-------------------
The post is created in Sanity as published, and the dashboard shows
SANITY_PUBLISHED with its Sanity ID and blog URL. The website is a static
build, so the page appears on rytsensetech.com after the next site build and
upload, which the publisher does not do. To change a published post, edit it in
Sanity Studio — re-publishing the same slug is blocked on purpose.
