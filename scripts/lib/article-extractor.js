/**
 * article-extractor.js — Extract clean main-article text from outlet HTML.
 *
 * Replaces "store raw HTML in fullText" pattern that was leaving 200K+ chars of
 * navigation chrome in review-text files for NYT, NYer, Variety, NYSR, etc.
 *
 * Each outlet has a distinct main-content selector. Falls back to <article> /
 * <main> for unknown outlets. Returns null if no plausible body found
 * (caller should treat null as fetch failure, not store the raw HTML).
 *
 * Usage:
 *   const { extractArticleText } = require('./lib/article-extractor');
 *   const text = extractArticleText(html, hostname);
 *   if (text && text.length > 200) saveAsFullText(text);
 *
 * ⚠️ NOT automatically wired into scripts/collect-review-texts.js — the main
 * opening-night text-collection pipeline has its OWN separate, independent
 * extraction (extractTextFromHtml) and does NOT call this file for most
 * outlets. A pattern fixed/added here only reaches that pipeline for hosts
 * extractTextFromHtml explicitly delegates to — currently just
 * talkinbroadway.com (BRO-912). Fixing a PATTERNS entry here does NOT mean
 * the fix is live in production for that outlet unless you check
 * collect-review-texts.js too. See BRO-3499 for the open audit of which
 * other DEDICATED_EXTRACTOR_HOSTS entries have this same gap.
 */

'use strict';
const { publishedStampToLocalDate, pageOffsetStamps } = require('./local-date');

const { foldDiacritics } = require('./title-match');
const { decodeBloxRot47 } = require('./blox-rot47-decode');

// Quote-aware first (BRO-9418): Jetpack <img data-image-description="...<p>..."> holds a '>' inside a
// quoted attribute; a plain <[^>]+> stops there and leaks srcset=/data-* text into the body.
// BRO-9435: an attribute value right after '=' may hold anything (Jetpack puts '<p>' in it). A quoted run
// anywhere else (JSON-ish data attrs) counts only if it is closed and has no '<' in it, so an unquoted
// alt=Don't or a broken alt="x> cannot reach across later paragraphs; such a tag fails here and the
// plain pass below removes just the tag. Every alternative starts on a distinct character, so a tag
// parses one way only (no exponential backtracking). Comments go first: their bodies are not attributes.
// Shared by every collector so no script re-grows its own quote-unaware stripper.
const TAG_BODY = String.raw`(?:[^>"'=]|=\s*"[^"]*"|=\s*'[^']*'|=(?!\s*["'])|"[^"<]*"|'[^'<]*')*>`;
const QUOTE_AWARE_TAG_RE = new RegExp(String.raw`<[a-zA-Z\/!]` + TAG_BODY, 'g');
function stripTags(s, replacement = ' ') {
  return (s || '')
    .replace(/<!--[\s\S]*?-->/g, replacement)
    .replace(QUOTE_AWARE_TAG_RE, replacement)
    .replace(/<[^>]+>/g, replacement);
}
// Drop whole <img> tags (quote-aware) before a <p>…</p> split, so a "</p>" inside a Jetpack
// data-image-description attribute cannot end the paragraph early (BRO-9307 pattern, BRO-9435).
const QUOTE_AWARE_IMG_RE = new RegExp(String.raw`<img\b` + TAG_BODY, 'gi');
function stripImgTags(s) {
  return (s || '').replace(QUOTE_AWARE_IMG_RE, ' ');
}

function stripHtml(s) {
  return stripTags((s || '')
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<style[\s\S]*?<\/style>/g, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/g, '')
    .replace(/<aside[\s\S]*?<\/aside>/g, '')
    .replace(/<figure[^>]*>[\s\S]*?<\/figure>/g, ' ')
    .replace(/<figcaption[^>]*>[\s\S]*?<\/figcaption>/g, ' '))
    .replace(/&nbsp;/g, ' ')
    .replace(/&#0?39;|&#x27;|&apos;/gi, "'")
    .replace(/&amp;/g, '&')
    .replace(/&quot;|&ldquo;|&rdquo;|&#8220;|&#8221;/g, '"')
    .replace(/&#8217;|&#x2019;|&rsquo;|&lsquo;|&#8216;/gi, "'")
    .replace(/&mdash;|&#8212;/g, '—')
    .replace(/&ndash;|&#8211;/g, '–')
    .replace(/&hellip;|&#8230;/g, '…')
    .replace(/&\w+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * stripHtml per block-level paragraph, joined by blank lines (BRO-7171 Stage
 * 5). stripHtml alone flattens a whole body to one line, which hides every
 * paragraph boundary from the line-based furniture cleaner and the trailer
 * checks. Paragraph breaks only; the text inside each block is stripHtml's.
 */
// BRO-9307: strip whole <img> tags BEFORE paragraph splitting. A Jetpack data-image-description holds "<p>..</p>", and
// splitting on that inner </p> cut the tag in two so stripHtml could no longer see it (srcset/data-* text leaked).
// Tokenised (a quote opens a value only after "="), values capped, so unclosed tags cannot rescan the page.
const KEEP_PARAGRAPHS_IMG_RE = /<img\b(?:\s+[\w:-]+(?:\s*=\s*(?:"[^"]{0,3000}"|'[^']{0,3000}'|[^\s"'>]+))?){0,60}\s*\/?>/gi;

function stripHtmlKeepParagraphs(s) {
  // Kill switch (PAGE_FURNITURE_DISABLED / TRAILER_FIXES_DISABLED): the
  // pre-Stage-5 single-line stripHtml.
  if (!require('./page-furniture').pageFurnitureEnabled()) return stripHtml(s);
  const marked = String(s || '')
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<style[\s\S]*?<\/style>/g, '')
    .replace(KEEP_PARAGRAPHS_IMG_RE, ' ')
    .replace(/<\/(?:p|h[1-6]|li|blockquote|div)>|<br\s*\/?>\s*<br\s*\/?>/gi, '\u0000');
  return marked.split('\u0000').map(stripHtml).filter(Boolean).join('\n\n');
}

/**
 * Remove balanced <div>…</div> blocks whose opening tag's class contains any of
 * the given needles. Regex can't match nested divs, so we walk the tag stream and
 * splice out each target block by depth-counting to its matching close.
 */
function removeBalancedDivBlocks(html, classNeedles) {
  let out = html;
  for (const needle of classNeedles) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Class attrs can be single- OR double-quoted — Blogger/Blogspot templates
    // (interestedbystander.com et al.) use single quotes, and a double-quote-only
    // regex silently never matches, so this whole helper (and its balanced-capture
    // sibling extractBalancedDivByClass below) always returned null on them.
    const openRe = new RegExp(
      '<div[^>]*class=(?:"[^"]*' + escaped + '[^"]*"|\'[^\']*' + escaped + '[^\']*\')[^>]*>',
      'i'
    );
    let guard = 0;
    let idx;
    while ((idx = out.search(openRe)) > -1 && guard++ < 50) {
      const tagRe = /<div\b[^>]*>|<\/div>/g;
      tagRe.lastIndex = idx;
      let depth = 0;
      let end = -1;
      let m;
      while ((m = tagRe.exec(out))) {
        if (m[0] === '</div>') {
          depth--;
          if (depth === 0) { end = m.index + 6; break; }
        } else {
          depth++;
        }
      }
      if (end === -1) break; // unbalanced — leave as-is rather than corrupt
      out = out.slice(0, idx) + ' ' + out.slice(end);
    }
  }
  return out;
}

// Common CMS body-container class names, ordered by real-world frequency
// across the per-outlet PATTERNS entries below (entry-content — WordPress —
// dominates). Last-resort fallback for domains with no dedicated pattern:
// see extractByCommonClass.
const GENERIC_CONTENT_CLASSES = [
  'entry-content', 'post-content', 'article-content', 'article-body',
  'content-body', 'story-body', 'articleBody', 'single-content',
  'main-content', 'td-post-content', 'post_content', 'page-content',
  'c-entry-content', 'article__body', 'post-body',
];

/**
 * Balanced-match a <div>'s inner HTML by class name — same depth-counting
 * tag walk as removeBalancedDivBlocks above, but capturing the inner HTML
 * instead of splicing it out. A naive non-greedy `[\s\S]*?</div>` regex
 * would truncate at the first NESTED div's close tag; unknown templates
 * can't be assumed div-shallow the way targeted per-outlet patterns can.
 * Returns the first match's raw inner HTML, or null.
 */
function extractBalancedDivByClass(html, classNeedle) {
  const escaped = classNeedle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Single- and double-quoted class attrs both occur in the wild (Blogger
  // templates use single quotes) — see removeBalancedDivBlocks above.
  const openRe = new RegExp(
    '<div[^>]*class=(?:"[^"]*\\b' + escaped + '\\b[^"]*"|\'[^\']*\\b' + escaped + '\\b[^\']*\')[^>]*>',
    'i'
  );
  const openM = html.match(openRe);
  if (!openM) return null;
  const start = openM.index + openM[0].length;
  const tagRe = /<div\b[^>]*>|<\/div>/g;
  tagRe.lastIndex = start;
  let depth = 1;
  let m;
  while ((m = tagRe.exec(html))) {
    if (m[0] === '</div>') {
      depth--;
      if (depth === 0) return html.slice(start, m.index);
    } else {
      depth++;
    }
  }
  return null; // unbalanced — bail rather than guess
}

/**
 * Zox News WordPress theme (t2conline.com / Times Square Chronicles, BRO-4977):
 * the review body is <div id="mvp-content-main">; the author box, prev/next
 * titles, related posts and auto-loaded next stories all follow it inside the
 * same <article>, so the generic <article> fallback glued other reviews on.
 * Returns the stripped body, or null when the page is not this theme.
 */
function extractZoxNewsBody(html) {
  const openM = html.match(/<div[^>]*\bid=["']mvp-content-main["'][^>]*>/i);
  if (!openM) return null;
  const start = openM.index + openM[0].length;
  // The theme's own footer blocks mark where the body ends. Cutting there (not
  // at the balanced close) means a stray unbalanced </div> in the body (an ad
  // slot, an embed) can never end the review early.
  const endRe = /<div[^>]*\bid=["']mvp-(?:content-bot|author-box-wrap|prev-next-wrap|related-posts)["']/ig;
  endRe.lastIndex = start;
  const endM = endRe.exec(html);
  if (endM) return stripHtml(html.slice(start, endM.index));
  const tagRe = /<div\b[^>]*>|<\/div>/g;
  tagRe.lastIndex = start;
  let depth = 1;
  let m;
  while ((m = tagRe.exec(html))) {
    if (m[0] === '</div>') {
      depth--;
      if (depth === 0) {
        const inner = html.slice(start, m.index).split(/<div[^>]*\bid=["']mvp-(?:content-bot|author-box-wrap|prev-next-wrap|related-posts)["']/i)[0];
        return stripHtml(inner);
      }
    } else {
      depth++;
    }
  }
  return null;
}

/**
 * Every balanced <div class="…needle…"> body on the page, in document order.
 */
function extractAllBalancedDivsByClass(html, classNeedle) {
  const out = [];
  let rest = html;
  const escaped = classNeedle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Same quote handling as extractBalancedDivByClass (single or double).
  const openRe = new RegExp(
    '<div[^>]*class=(?:"[^"]*\\b' + escaped + '\\b[^"]*"|\'[^\']*\\b' + escaped + '\\b[^\']*\')[^>]*>',
    'i'
  );
  for (let guard = 0; guard < 50; guard++) {
    const inner = extractBalancedDivByClass(rest, classNeedle);
    if (inner == null) break;
    out.push(inner);
    const m = rest.match(openRe);
    if (!m) break;
    rest = rest.slice(m.index + m[0].length + inner.length);
  }
  return out;
}

/**
 * The New Yorker: join the <p> prose of every body__inner-container block,
 * one paragraph per line pair (paragraph breaks help the multi-show fan-out).
 */
function extractNewYorkerBody(html) {
  const blocks = extractAllBalancedDivsByClass(html, 'body__inner-container');
  if (!blocks.length) return null;
  const paras = [];
  for (const b of blocks) {
    const ps = b.match(/<p\b[^>]*>[\s\S]*?<\/p>/g) || [];
    for (const p of ps) {
      const t = stripHtml(p);
      if (t) paras.push(t);
    }
  }
  const text = paras.join('\n\n').trim();
  return text || null;
}

/**
 * BRO-203: article-extractor had no true generic fallback — a domain with no
 * PATTERNS entry (and whose HTML doesn't happen to use <article>/<main>)
 * returned 0 chars, so genuinely-new outlets stayed uncollectable even after
 * ingest-review-from-url.js started auto-deriving a provisional outlet for
 * them (commit 514ed6ccd52). Almost every dedicated pattern added to
 * PATTERNS above turns out to be one of a handful of common CMS content-class
 * names once a human looks (WordPress entry-content overwhelmingly), so try
 * those directly — with balanced div matching — before giving up.
 */
function extractByCommonClass(html) {
  for (const cls of GENERIC_CONTENT_CLASSES) {
    const inner = extractBalancedDivByClass(html, cls);
    if (!inner) continue;
    const text = stripHtml(inner);
    if (text.length >= 300) return text;
  }
  return null;
}

/**
 * Absolute last resort (BRO-203): no known wrapper — dedicated or common-class
 * — matched anything. Strip obvious chrome blocks (nav/header/footer/form),
 * then collect every remaining <p> with real prose. Noisier than the
 * class-based passes above (can pull in a stray related-post teaser), but
 * this only fires for domains with zero prior signal, and downstream
 * scoreability checks (ensemble LLM / url_content_mismatch gate) already
 * treat any freshly-extracted new-outlet text as unverified — some noise
 * beats the current guaranteed 0 chars.
 */
function extractByParagraphDensity(html) {
  const trimmed = html
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<form[\s\S]*?<\/form>/gi, ' ');
  const paras = [...trimmed.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((m) => stripHtml(m[1]))
    .filter((t) => t.length > 40 && /[a-z]/i.test(t));
  const body = paras.join('\n\n');
  return body.length >= 300 ? body : null;
}

/**
 * The Stage (thestage.co.uk) — paywalled subscription site. Until the cookie
 * auth was restored (2026-05-31) every fetch returned a registration wall with
 * 0 body, so there was no point having an extractor. With valid USERSECURE
 * cookies, the full review body comes through in <p> tags spread across
 * multiple `aos-DS32-WYSEdit` (CMS rich-text) blocks, with an inline
 * `aos-Article-RelatedContent` widget injected mid-article (so a tight end
 * marker truncates). The trailing author bio / subscribe pitch / copyright
 * are also <p> tags and need content-based filtering.
 *
 * Strategy: from the IntroText (standfirst) onward, collect substantial <p>
 * prose and drop the known trailing-noise paragraph shapes (author bio,
 * subscribe CTA, copyright). Verified against the a-dolls-house review:
 * logged-in → 2959 chars (10 paragraphs, matches on-disk 3300); logged-out
 * → 0 (so the verifier still flags a dead session correctly).
 */
function extractStageBody(html) {
  const startM = html.match(/<div[^>]*class="[^"]*aos-Article-IntroText[^"]*"[^>]*>/);
  // BRO-6487: older (2016-era) review pages have no IntroText block: the review is a run of plain
  // <p> after the <h1>, then the author bio, subscribe line and copyright. Fall back to that shape,
  // but only on a logged-in page (the registration gate marks a dead session, which must stay null).
  const GATE = /utm_source=Reggate|create a free account|Subscribe to continue|THIS IS NOT A PAYWALL/i;
  let region;
  if (startM) region = html.slice(startM.index);
  else {
    if (html.search(/<h1[\s>]/) < 0 || GATE.test(html)) return null;
    region = html;
  }
  // BRO-7171 Stage 5: the author card (job title + biography) follows the
  // review. Its bio "Sam Marlowe is reviews editor for The Stage..." has no
  // article before "editor", so the bio shape below missed it; cut the region
  // at the card itself. Off under the page-furniture kill switch.
  const cardAt = region.search(/class="[^"]*aos-Contact(?:JobTitle|Biog)\b/);
  if (startM && cardAt > 0 && require('./page-furniture').pageFurnitureEnabled()) region = region.slice(0, cardAt);
  const isAuthorBio = (t) => t.length < 400 && /^[A-Z][a-z]+(?:\s+[A-Z][a-z'-]+)*\s+is\s+(?:a|an|the|freelance|theatre)\s+(?:[Cc]ulture\s+|[Tt]heatre\s+|[Ff]reelance\s+|[Tt]heater\s+)?(?:journalist|critic|writer|editor|reviewer)/.test(t);
  const isTrailingNoise = (t) =>
    // Author bio: "Firstname [Lastname] is a (culture|theatre|freelance)? journalist/critic/..."
    // First-name-only bylines (e.g. "Holly is a culture journalist…") slipped the
    // multi-word-name pattern, so allow zero additional name parts.
    // BRO-6872: case-sensitive and short only; with /i "The protagonist is a writer…" was dropped.
    isAuthorBio(t) ||
    // Subscribe pitch
    /subscription\s+starting|Invest in The Stage|Subscribe\s+Start a subscription/i.test(t) ||
    // Copyright
    /^©\s*Copyright/.test(t) ||
    // Related-articles widget link clusters
    /Related Articles|More from this Author|Login Register/i.test(t) ||
    // Newsletter-signup CTA — trailing paragraph, not part of the review, but
    // with no closing punctuation of its own it makes detectTruncationSignals()
    // misread a genuinely complete review as truncated (task #876, confirmed
    // live on archduke-west-end-2026 / burlesque-west-end-2026 recoveries).
    /sign up to The Stage.s weekly reviews newsletter/i.test(t);
  const found = [...region.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)]
    .map((m) => ({ at: m.index, end: m.index + m[0].length, t: stripHtml(m[1]) }))
    .filter((x) => x.t.length > 40 && /[a-z]/.test(x.t));
  let paras;
  if (startM) paras = found.filter((x) => !isTrailingNoise(x.t)).map((x) => x.t);
  else {
    // BRO-6487: older pages end the review with the author bio ("Natasha is international editor for The Stage"),
    // a subscribe line and a copyright line, and the review sits in one unbroken run of <p> just before them (the
    // heading is not reliably in front of it). Require a trailer (a listing, roundup or 404 page has none), then
    // take the contiguous run of paragraphs immediately before it, so far-away chrome and sidebar <p> stay out.
    const isPlainBio = (t) => t.length < 250 && /\bis\s+(?:[a-z]+\s+){0,3}(?:editor|critic|reporter|journalist|writer)\s+(?:for|at|of)\s+The Stage\b/.test(t);
    // Only trailers that appear after a review count as anchors (bio, subscribe, copyright); "Login Register" or
    // "Related Articles" can sit in page chrome above the review, so they never anchor here. Try each anchor in
    // page order and take the first with a real run of prose before it.
    const isFooterAnchor = (t) => isPlainBio(t) || /subscription\s+starting|Invest in The Stage|Subscribe\s+Start a subscription/i.test(t) || /^©\s*Copyright/.test(t);
    // An ordinary bio-shaped line ("Mark Shenton is a theatre critic ...") only ends the review when the next
    // paragraph is far away (the author card) or is itself a footer line; mid-review it may be prose ("Bartlett is a writer who ...").
    const isAnchorAt = (i) => isFooterAnchor(found[i].t)
      || (isAuthorBio(found[i].t) && (i === found.length - 1 || found[i + 1].at - found[i].end > 5000 || isFooterAnchor(found[i + 1].t)));
    paras = null;
    for (let trailerAt = 0; trailerAt < found.length && !paras; trailerAt++) {
      if (!isAnchorAt(trailerAt)) continue;
      if (trailerAt === 0) continue;
      // The author-card markup between the review and its trailer can be tens of thousands of characters
      // (live: 30k to the bio, 75k to the subscribe line on pages with no bio), so the gap rule applies inside the
      // run of review paragraphs. A lone footer line (subscribe/copyright) is on every page, so it may only sit far
      // from the run when the run is substantial prose (>=4 paragraphs, >=1200 chars); the bio may always.
      const farGap = found[trailerAt].at - found[trailerAt - 1].end > 5000;
      let from = trailerAt - 1;
      while (from > 0 && found[from].at - found[from - 1].end <= 5000 && !isAnchorAt(from - 1)) from--;
      const run = found.slice(from, trailerAt).map((x) => x.t).filter((t) => !isTrailingNoise(t) && !/^Book (?:great value )?tickets\b/i.test(t));
      const runLen = run.join('\n\n').length;
      const farOk = !farGap || isPlainBio(found[trailerAt].t) || (run.length >= 4 && runLen >= 1200);
      if (run.length >= 3 && runLen >= 600 && farOk) paras = run;
    }
    if (!paras) return null;
  }
  const body = paras.join('\n\n');
  // The IntroText-less fallback needs a real run of prose (page chrome rarely has 3+ long paragraphs).
  if (!startM && (paras.length < 3 || body.length < 600)) return null;
  return body.length >= 300 ? body : null;
}

/**
 * The Times / The Sunday Times (thetimes.com / thetimes.co.uk) — subscriber-only.
 * The article body sits inside `<article id="article-main">` as a flat run of
 * `<p id="{uuid}">` tags (WordPress block content, each block gets a real
 * v4-style UUID id) interleaved with unrelated chrome that does NOT carry a
 * UUID id: a sidebar "quizle" question (`id="article-quizle-question"`), a
 * cookie-consent placeholder (`class="times-embed-placeholder__message"`), a
 * newsletter-signup box (no id/class), and a "Promoted Content" block. Filtering
 * to `<p id="{uuid}">` alone cleanly isolates the review prose without any
 * content-based noise heuristics — verified live 2026-08-03 against
 * 1536-review-theatre-henry-viii-anne-boleyn-v6hg7frjb (logged in → 2799 chars,
 * 7 paragraphs, lede through star rating; logged out → 0 matches, correctly
 * flags a dead session).
 */
function extractTimesBody(html) {
  const startM = html.match(/<article[^>]*id="article-main"[^>]*>/);
  if (!startM) return null;
  const endM = html.slice(startM.index).match(/data-testid="article-comments"/);
  const region = html.slice(startM.index, startM.index + (endM ? endM.index : 60000));
  const uuidId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const clean = (t) => t.length > 40 && /[a-z]/i.test(t);
  let paras = [...region.matchAll(/<p[^>]*\bid="([^"]*)"[^>]*>([\s\S]*?)<\/p>/g)]
    .filter((m) => uuidId.test(m[1]))
    .map((m) => stripHtml(m[2]))
    .filter(clean);
  // BRO-7569: the 2026 WordPress template drops the uuid ids and marks the body
  // `<p class="wp-block-paragraph">`. Every new Times review read "likely logged out"
  // (the extractor returned null), which is why 36 Times UK reviews stayed excerpts.
  if (!paras.length) {
    paras = [...region.matchAll(/<p[^>]*\bclass="[^"]*\bwp-block-paragraph\b[^"]*"[^>]*>([\s\S]*?)<\/p>/g)]
      .map((m) => stripHtml(m[1]))
      .filter(clean);
  }
  const body = paras.join('\n\n');
  return body.length >= 300 ? body : null;
}

/**
 * Variety (variety.com) — the review body lives in a single `div.a-content`, but
 * the current layout injects promo modules MID-ARTICLE: `injected-related-story`
 * ("Related Stories") and `pmc-contextual-player` ("Popular on Variety"). The old
 * DOM patterns stopped at the first `</div></article>` and returned ~600–840 chars
 * (the lede + bled-in promo link text), silently truncating every Variety review.
 * Static HTML, so the production fetch path (cookie-plain / SB render_js=false)
 * hits the same truncation. (2026-05-29 incident — rocky-horror/beaches/balusters
 * all extracted <840 chars while the full review is ~6.3–6.9K chars.)
 *
 * Strategy: slice from `a-content` open to the first post-body marker, strip the
 * two promo containers by balanced-div removal, then collect review <p> prose.
 * Verified against 3 fixtures → 6254 / 6401 / 6919 chars, zero promo bleed.
 */
function extractVarietyBody(html) {
  const openM = html.match(/<div[^>]*class="[^"]*\ba-content\b[^"]*"[^>]*>/);
  if (!openM) return null;
  const open = openM.index;
  let end = html.length;
  for (const mk of ['Read More About', 'Jump to Comments', 'More from Variety', 'Sign Up for Variety']) {
    const i = html.indexOf(mk, open);
    if (i > -1 && i < end) end = i;
  }
  let region = html.slice(open, end);
  region = removeBalancedDivBlocks(region, ['injected-related-story', 'pmc-contextual-player']);
  const paras = [...region.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)]
    .map((m) => stripHtml(m[1]))
    .filter((t) => t.length > 40 && /[a-z]/.test(t));
  const body = paras.join('\n\n');
  return body.length >= 300 ? body : null;
}

/**
 * Lighting & Sound America (lightingandsoundamerica.com) — an old table-based
 * site with NO body container div. The review prose is a run of sibling
 * <p><font face="Arial,Helvetica,Geneva,Swiss,SunSans-Regular">…</p> paragraphs;
 * the nav/footer use other fonts. Because its story.asp?ID=… URLs carry no title
 * in the path, L&SA reviews were both filtered out of discovery AND saved as
 * stubs (no extractor pattern) — it recurred as the dominant Show Score gap
 * across shows (Receptionist/Animal Wisdom/Jerome/Indian Princesses, 2026-06-06).
 * Strategy: collect the Arial-font review paragraphs, drop trailing chrome.
 */
function extractLsaBody(html) {
  const paras = [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .filter((m) => /<font[^>]+face="Arial,Helvetica,Geneva,Swiss/i.test(m[1]))
    .map((m) => stripHtml(m[1]))
    .filter((t) => t.length > 40 && /[a-z]/.test(t)
      // BRO-6872: nav phrases anchored; an unanchored "Back to" dropped review
      // paragraphs that said "comes back to" (LSA ID=R01JKR lost two).
      && !/^©|All rights reserved|PLASA Media|Subscribe to (?:News|LSA)|^Back to\b|^Today's News/i.test(t)
      // Contact/address footer block ("Lighting&Sound America, 372 Central Park
      // West… Tel:… lsamedia.com") shares the Arial review font, so drop by content.
      // BRO-6872: "Central Park West" alone is a setting a review can name; the
      // footer is still caught by the outlet name, phone and domain.
      && !/Lighting\s*&\s*Sound America\s*,|Tel:\s*\d|lsamedia\.com/i.test(t));
  const body = paras.join('\n\n');
  return body.length >= 300 ? body : null;
}

/**
 * British Theatre (britishtheatre.com): the review is the <p> prose inside the element with id="article-body" (a <div>
 * until late 2026, an <article> since the redesign: BRO-10544). The generic
 * pass also keeps the site headline block above it ("Multiple article boundaries" on White Christmas, BRO-6487),
 * and the related-review cards below it, so read only that element. Null when it or enough prose is missing (callers fall back to the generic pass).
 */
function extractBritishTheatreBody(html) {
  const open = /<([a-z]+)\b[^>]*\bid=(?:"article-body"|'article-body')[^>]*>/i.exec(html);
  if (!open) return null;
  let depth = 1;
  const tagRe = new RegExp(`<(/?)${open[1]}\\b[^>]*>`, 'gi');
  tagRe.lastIndex = open.index + open[0].length;
  let end = -1, m;
  while ((m = tagRe.exec(html))) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) { end = m.index; break; }
  }
  const inner = html.slice(open.index + open[0].length, end < 0 ? undefined : end);
  let paras = [...inner.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((x) => stripHtml(x[1])).filter((t) => t.length > 40 && /[a-z]/.test(t));
  // The review ends at the author line ("X is a contributor at British Theatre, ..."), then the newsletter box and related headlines.
  const tail = paras.findIndex((t) => /\bis (?:a|an|the) [a-z ]{0,30}(?:contributor|editor|writer|critic|reviewer) (?:at|for|of) British Theatre\b/i.test(t) || /^Get the latest theatre news/i.test(t) || /Oops! We couldn.t add your email/i.test(t));
  if (tail >= 0) paras = paras.slice(0, tail);
  const body = paras.join('\n\n');
  return body.length >= 300 ? body : null;
}

/**
 * CurtainUp (curtainup.com) — BRO-6761. 1990s-style table layout: no container
 * div, the review is bare text between the last layout </table> (the show-photo
 * "pic" table) and the "credit" table (cast / dates / "Reviewed by ..."). Every
 * generic pattern returned 0 chars ("pattern may be missing for this outlet"),
 * failing 17+ gap-audit ingests across back-catalogue shows. Anchor on the credit
 * table; return null (fail loud) when it is absent.
 */
function extractCurtainUpBody(html) {
  const credit = /<table\b[^>]*class\s*=\s*["']?[^"'>]*\bcredit\b/i.exec(html);
  const body = credit ? curtainUpBodyBefore(html, credit.index, /<\/table>/gi) : null;
  return body || curtainUpOtherLayoutBody(html);
}

/** Review-sized running prose: long enough, and written in sentences (menus, cast and song lists are not). */
function curtainUpIsProse(html, min) {
  const text = stripHtml(html.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, ' '));
  return text.length >= min && (text.match(/[a-z)\d]{2}[.?!]["'”’)]*\s/g) || []).length >= Math.max(3, text.length / 500);
}

/** The bare text between the last layout close (`startRe`) and `end`, or null when there is too little of it. */
function curtainUpBodyBefore(html, end, startRe, { min = 300, whole = false } = {}) {
  // Photo tables (class pic) can sit mid-review; drop them so the last </table>
  // is the header/nav one and the whole review is kept.
  const region = html.slice(0, end).replace(/<table\b[^>]*class\s*=\s*["']?[^"'>]*\bpic\b[\s\S]*?<\/table>/gi, ' ');
  const starts = [...region.matchAll(startRe)];
  if (!starts.length) return null;
  const last = starts[starts.length - 1];
  const from = last.index + last[0].length;
  const body = stripHtml(region.slice(from));
  if (body.length < min) return null;
  // `whole`: some pages stack a newer review above an older one, or break one review with a heading or table. Keeping only
  // the lower part would file half a review, or another production's, so prose above the start means no text at all.
  // The right-aligned cell is the quote from the play that opens many 2016-19 pages.
  if (whole && (!curtainUpIsProse(region.slice(from), min)
    || region.slice(0, last.index).split(/(?=<\/?(?:table|td|tr|h[1-4])\b)/i)
      .some((part) => !/^<td\b[^>]*align\s*=\s*["']?right/i.test(part) && curtainUpIsProse(part, 400)))) return null;
  return body;
}

/**
 * CurtainUp's other layouts (BRO-10429); 129 of 353 reviews had no text, mostly because of them. 2016-19 pages close the review with the
 * white "Search CurtainUp" cell; the 1990s pages wrap everything in one table, open the review after an <h2>/<h3> and close
 * it with a grey, bordered or song-list table; some never close the menu table, so the review opens with the "center"
 * cell. The first boundary with a review-sized text before it wins.
 */
function curtainUpOtherLayoutBody(html) {
  // An unquoted value ends at the first space, so `class=yellow bgcolor=white` is not a white cell.
  const cls = (names) => `class\\s*=\\s*(?:"[^">]*\\b|'[^'>]*\\b)?(?:${names})\\b`;
  const endRe = new RegExp(`<td\\b[^>]*${cls('white|gr[ae]y')}|<table\\b[^>]*(?:bgcolor\\s*=\\s*["']?#cccccc|${cls('credit|plain')}|border\\s*=\\s*["']?4\\b)`, 'gi');
  const startRe = new RegExp(`</table>|</h[1-4]>|<td\\b[^>]*${cls('center')}[^>]*>`, 'gi');
  for (const end of html.matchAll(endRe)) {
    const body = curtainUpBodyBefore(html, end.index, startRe, { min: 900, whole: true });
    if (!body) continue;
    // More review below the boundary: it was a box inside the review, or the page holds two.
    const more = html.slice(end.index).split(/(?=<\/?(?:table|td|tr|h[1-4])\b)/i)
      .some((part) => !/Search\s+CurtainUp|<script|REVIEW FEEDBACK/i.test(part) && curtainUpIsProse(part, 900));
    return more ? null : body;
  }
  return null;
}

/**
 * La Voce di New York (lavocedinewyork.com) — Jannah/JNews WordPress theme.
 * No DOM class is stable across templates (verified: no entry-content,
 * post-content, or jeg_inner_content wrapper on live pages), so every
 * generic pattern returned ~117 chars of nav/meta chrome and the review
 * saved as a silent stub (Hungry Women twi-ny/lavoce recovery, #1342). The
 * page DOES embed the full body in a JSON-LD Article entity's articleBody
 * field. Parse that block directly instead of regexing the HTML — safer
 * than a DOM guess since it's the site's own structured data. Verified
 * against 2 live reviews (Hungry Women 4098 chars, Blackout Songs 3900+
 * chars) — both matched cleanly with zero related-article bleed.
 *
 * Scoped like extractPublishDate's JSON-LD step (this file already hit the
 * "grabbed a different embedded article" bug once for dates — see the
 * canonical-URL comment below): only consider Article-type entities
 * (isArticleType/ARTICLE_LD_TYPES, declared later in this file but hoisted),
 * and only trust the result when exactly ONE such entity carries a body —
 * a page with a related-post Article block alongside the real one returns
 * null here rather than guessing which is which.
 */
function extractLaVoceBody(html) {
  const candidates = [];
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let parsed;
    try { parsed = JSON.parse(m[1].trim()); } catch { continue; }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const entity of list) {
      if (entity && isArticleType(entity['@type']) && typeof entity.articleBody === 'string'
        && entity.articleBody.length >= 300) {
        candidates.push(entity.articleBody);
      }
    }
  }
  if (candidates.length !== 1) return null;
  const text = stripHtml(candidates[0]);
  return text.length >= 300 ? text : null;
}

/**
 * BRO-10468: late Dec 2026 La Voce stopped putting articleBody in its JSON-LD, so every new review was filed with no text.
 * The body has no class of its own but sits between two fixed marks: the reading-time line and the subscribe box (or the
 * share bar on pages without one). Both must be there, else null. Captions and ad slots go; paragraphs stay, because the
 * multi-show splitter reads the heading and star lines.
 */
function extractLaVoceMarkup(html) {
  const h = String(html || '');
  const start = h.search(/class="[^"]*\bjeg_meta_reading_time\b/);
  if (start === -1) return null;
  const rest = h.slice(start);
  const end = rest.search(/<aside\b[^>]*class="[^"]*\bvny-sub-box\b|<div\b[^>]*class="[^"]*\bjeg_share_button\b/);
  if (end === -1) return null;
  const body = rest.slice(rest.indexOf('>') + 1, end)
    .replace(/<(figure|noscript|aside|iframe)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/^[\s\S]{0,300}?min(?:ute)?s? read/i, '');
  const text = stripHtmlKeepParagraphs(body);
  return text.length >= 300 ? text : null;
}

// L&SA signs every review with a trailing "--David Barbour" sign-off. Its
// <meta name="author"> is the publisher ("PLASA Media Inc - Lighting & Sound
// America"), so a meta-first byline extractor mis-attributes every L&SA review
// to the publisher. Pull the real critic from the body's trailing "--Name".
// Pass the extracted body text (extractLsaBody output) or raw prose.
// Title-Case tails that fit the "Firstname Lastname" shape but are not critics
// (place names, venue/section labels). A false byline is worse than the publisher
// fallback, so reject these — ingest then falls back to extractByline/Unknown.
const LSA_NON_NAME_TAIL = /\b(?:New York|Los Angeles|City|Street|Avenue|Road|Theatre|Theater|Broadway|Off Broadway|The End|Curtain Call|Company|Center|Centre|Hall|Square|Park|Press|Media|Productions?|Inc|LLC|USA|America)\b/i;

function extractLsaByline(text) {
  if (!text || typeof text !== 'string') return null;
  const m = text.trim().match(/[—–-]{1,2}\s*([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){1,2})\s*$/);
  if (!m) return null;
  const name = m[1].trim();
  if (LSA_NON_NAME_TAIL.test(name)) return null;
  return name;
}

/**
 * Talkin' Broadway (talkinbroadway.com) — review pages embed each review as
 * old-style (pre-HTML5) markup inside <section class="page">, with paragraph
 * breaks marked by bare <P> tags (no closing </p>), so both the generic
 * <article>/<main> PATTERNS and the <p>...</p>-based paragraph-density
 * fallback miss the review body entirely. Worse: the page's ONLY <article>
 * tag is the "Talkin' Broadway E-Blast List" newsletter-signup sidebar
 * (<article class="newsletter">, containing the "Sound Advice Weekly"
 * checkbox label text) — so the generic <article> PATTERNS entry confidently
 * matches THAT instead, and the newsletter blurb gets saved as the review
 * (task #1887, paranormal-activity-2026/howard-miller incident: fullText
 * came back as "Talkin' Broadway E-Blast List Sound Advice Weekly...").
 *
 * Every review on the site is signed with a "Theatre Review by {Critic} -
 * {date}" marker — a stable anchor across both the single-review page layout
 * and the "Past Reviews" layout some perennial/recurring shows (immersive or
 * seasonal productions restaged under the same URL) use, where multiple
 * runs' reviews are stacked on one page. Anchor there instead of guessing a
 * DOM container: from a marker, collect text through the next marker (the
 * next stacked review) or the embedded page's own </body> close, whichever
 * comes first. Since the marker always comes AFTER the newsletter sidebar in
 * document order, starting extraction there structurally excludes it.
 *
 * When a criticHint is supplied (ingest-review-from-url.js passes --critic)
 * and the page has more than one marker, prefer the marker whose nearby text
 * matches the hint — otherwise take the first (matches the common single-
 * review-page case, and the "which review" question doesn't arise when
 * there's only one marker to pick from).
 */
// A bare "Theatre Review by" match could, in principle, occur inside review
// prose itself (a critic quoting another outlet's byline) rather than as the
// page's own byline — that would wrongly truncate or mis-anchor extraction
// (adversarial review, task #1887). TB's actual byline is always immediately
// followed by "{Critic Name} - {Month Day, Year}" (verified across 2009-2026
// archived pages), so require that shape within a short window right after
// the marker before treating a position as a real byline.
// Letters are Unicode (\p{L}): "Kimberly Ramírez" failed the ASCII-only shape, so the
// whole review body came back empty and the byline was cut to "Kimberly Ram" (2026-10-09).
const TB_BYLINE_SHAPE = /^\s*\p{L}[\p{L}\w.'\u2019-]*(?:\s+\p{L}[\p{L}\w.'\u2019-]*){0,3}\s*-\s*.{0,30}\b\d{4}\b/u;

// Regional pages (/page/regional/...) sign reviews with no date and often no "Theatre":
// "Steppenwolf Theatre<br> </font>Review by Karen Topham </p>" (chicago/ch944) or
// "Review by Gil Benbrook | Season Schedule" (phoenix) (BRO-7262). Only used when a page has no dated
// byline. Case-sensitive: "Review by" written exactly so, a name starting with a capital, ending at a tag,
// "|" or line break, so prose like "a review by the Times" never anchors extraction.
const TB_UNDATED_BYLINE = /Review by\s*(?:<[aA]\b[^>]*>)?\s*[A-Z\u00C0-\u024F][^<\n|]{0,59}?\s*(?:<\/[aA]>)?\s*(?=[<\n|])/g;

/**
 * A TB page that yields no text has a byline shape the extractor does not know yet. Print only the markup
 * right around each "by" signature (never the review body), so the shape can be read from a CI log; the
 * site is behind Cloudflare outside CI (BRO-7262: older Chicago pages ch755/ch771 came back empty).
 */
function logTbBylineShape(html, criticHint) {
  const raw = String(html || '');
  const hits = [...raw.matchAll(/.{0,60}\b(?:review(?:ed)?|critic)\s+by\b.{0,80}/gis)].slice(0, 3)
    .map((m) => m[0].replace(/\s+/g, ' '));
  // Pages that never say "review by" still print the critic's name in the signature: show the markup around it.
  const last = String(criticHint || '').trim().split(/\s+/).pop();
  if (last && last.length > 2) {
    const i = raw.toLowerCase().indexOf(last.toLowerCase());
    if (i >= 0) hits.push(raw.slice(Math.max(0, i - 100), i + 60).replace(/\s+/g, ' '));
  }
  // Older pages may sign with a bare "by Name" or "- Name" (no "review by"): show those and the title.
  for (const m of [...raw.matchAll(/.{0,50}\bby\s*(?:<[^>]{0,80}>\s*){0,3}[A-Z][a-z]+\.?\s+[A-Z][a-z]+.{0,30}/gs)].slice(0, 4)) {
    hits.push('BY: ' + m[0].replace(/\s+/g, ' '));
  }
  const title = (raw.match(/<title[^>]*>([^<]{0,120})/i) || [])[1];
  if (title) hits.push('TITLE: ' + title.trim());
  // Structure only: block tag + text length; text shown only for short labels (<= 40 chars), never review prose.
  const body = raw.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '');
  const start = Math.max(0, body.search(/Photo by|<body/i));
  const skel = [];
  for (const m of body.slice(start).matchAll(/<(p|td|div|h[1-6]|i|b|em|strong|font|span|section|article)\b[^>]*>([^<]*)/gi)) {
    const t = m[2].replace(/\s+/g, ' ').trim();
    if (!t) continue;
    skel.push(t.length <= 40 ? `${m[1].toLowerCase()}:${JSON.stringify(t)}` : `${m[1].toLowerCase()}:${t.length}`);
    if (skel.length >= 70) break;
  }
  hits.push('SKEL: ' + skel.join(' '));
  console.warn(`  [tb-extract] no byline matched (${raw.length} chars html); byline markup: ${JSON.stringify(hits)}`);
}

// Older regional pages (2023-2025 Chicago, e.g. ch755/ch774) carry no byline at all: a single
// "Regional Reviews: Chicago" header, show/theatre lines, "Also see Karen's reviews of ...", a
// production photo whose credit reads "Photo by X", then the review paragraphs, then the site's
// "Discover more" / "Share:" footer (BRO-7262, read from the CI skeleton log of run 43857596035).
// Only a page with exactly one such header qualifies, so a stacked multi-review page never blends.
// A real single review prints exactly one "Also see Karen's reviews of" / "Also Christine's review of"
// line by the header; a regional listing page prints none and a stacked page several (ship-check review).
const TB_ALSO_SEE = /Also\s+(?:see\s+)?\p{Lu}[\p{L}.\u2019'-]*(?:'|\u2019|&#39;|&#8217;|&rsquo;)s\s+reviews?\s+of/gu;
function extractTalkinBroadwayUnsigned(html) {
  const bodyFrom = Math.max(0, html.search(/<\/head>/i)); // the <title> may repeat the header
  const headers = [...html.slice(bodyFrom).matchAll(/Regional Reviews:/g)];
  if (headers.length !== 1) return null;
  const header = bodyFrom + headers[0].index;
  let end = html.length;
  for (const re of [/<\/body>/i, /Discover more/, /<\/?[a-z][^<>]*>\s*Share:\s*<|>\s*Share:\s*</i]) {
    const i = html.slice(header).search(re);
    if (i > -1 && header + i < end) end = header + i;
  }
  // Count markers to the page's </body>, past any mid-page Share bar, so a stacked page is still seen as one.
  const bodyEnd = html.slice(header).search(/<\/body>/i);
  const region = html.slice(header, bodyEnd > -1 ? header + bodyEnd : html.length);
  const alsoSee = [...region.matchAll(TB_ALSO_SEE)];
  const credits = [...region.matchAll(/Photo by\b/g)];
  // One "Also see" line by the header marks a single review. Some pages (ch790, Macbeth) print
  // none; there a single production-photo credit right under the header marks it instead.
  // Refused: a stacked page (two "Also see" lines or two photo credits), and a
  // listing page (no marker, or a list of show links).
  if (alsoSee.length > 1 || credits.length > 1) return null;
  if (alsoSee.length === 1 ? alsoSee[0].index > 3000 : (credits.length !== 1 || credits[0].index > 3000)) return null;
  if ((region.match(/<li\b/gi) || []).length >= 5) return null;
  // The "Also see" line is a cross-reference; it does not prove who wrote this page. Logged for audit only.
  const signer = alsoSee.length ? (alsoSee[0][0].match(/\p{Lu}[\p{L}.\u2019'-]*(?=(?:'|\u2019|&#39;|&#8217;|&rsquo;)s\s)/u) || [])[0] : null;
  if (signer) console.warn(`  [tb-extract] unsigned page; "Also see" names critic first name: ${signer}`);
  let start = header;
  if (credits.length) {
    // Start after the credit's own closing tag, and after the caption cell when one closes right there.
    const after = header + credits[0].index;
    const close = /<\/(?:i|font)>/i.exec(html.slice(after, after + 300));
    if (close) {
      start = after + close.index + close[0].length;
      const cell = /^(?:\s*<\/(?:i|font|b|td)>)*\s*<\/tr>(?:\s*<\/table>)?/i.exec(html.slice(start, start + 200));
      if (cell) start += cell[0].length;
    }
  }
  const text = stripHtml(html.slice(start, end));
  return text.length >= 300 ? text : null;
}

function extractTalkinBroadwayBody(html, criticHint) {
  const MARKER_LEN = 'Theatre Review by'.length;
  const rawPositions = [...html.matchAll(/Theatre Review by/gi)].map((m) => m.index);
  let positions = rawPositions.filter((p) =>
    TB_BYLINE_SHAPE.test(stripHtml(html.slice(p + MARKER_LEN, p + MARKER_LEN + 200)))
  );
  if (!positions.length) {
    positions = [...html.matchAll(TB_UNDATED_BYLINE)].map((m) => m.index);
  }
  if (!positions.length) return extractTalkinBroadwayUnsigned(html);

  let start = positions[0];
  const hint = foldDiacritics((criticHint || '').toLowerCase()).replace(/[^a-z]/g, '');
  if (hint && positions.length > 1) {
    const norm = (s) => foldDiacritics((s || '').toLowerCase()).replace(/[^a-z]/g, '');
    const withHint = positions.find((p) => norm(stripHtml(html.slice(p, p + 200))).includes(hint));
    if (withHint !== undefined) start = withHint;
  }

  // Bound the END at the next VALIDATED byline (not any bare "Theatre Review
  // by" occurrence) — a stray match inside the chosen review's own prose must
  // not truncate it early.
  const restStart = start + MARKER_LEN;
  const nextValidated = positions.find((p) => p > start);
  const bodyCloseIdx = html.slice(restStart).search(/<\/body>/i);
  let end = nextValidated !== undefined ? nextValidated : html.length;
  if (bodyCloseIdx > -1 && restStart + bodyCloseIdx < end) end = restStart + bodyCloseIdx;
  // Regional pages close with an ad strip ("Discover more") and a "Share:"
  // footer inside the same body; cut them like the unsigned layout does.
  const rest = html.slice(restStart, end);
  for (const re of [/Discover more/, /<\/?[a-z][^<>]*>\s*Share:\s*<|>\s*Share:\s*</i]) {
    const i = rest.search(re);
    if (i > -1 && restStart + i < end) end = restStart + i;
  }

  const text = stripHtml(html.slice(start, end));
  return text.length >= 300 ? text : null;
}

/**
 * theatreweekly.com — JNews WordPress theme. `entry-content` opens with an
 * inline "You might also like" related-post widget
 * (`jnews_inline_related_post_wrapper`) injected BEFORE the real review prose,
 * and every teaser card inside it is itself wrapped in its own `<article>` tag
 * — so the generic `<article>` PATTERNS fallback below can grab a two-line
 * teaser headline (~100-170 chars) instead of ever reaching entry-content
 * (BRO-4155, Jeezus review gap-audit 2026-09-25: 169 chars, just two related
 * headlines). Strip the widget by balanced-div class first (it nests deeply
 * and can appear more than once), then take entry-content up to the
 * author-box marker, which always sits right after the real prose ends.
 */
function extractTheatreWeeklyBody(html) {
  const cleaned = removeBalancedDivBlocks(html, ['jnews_inline_related_post_wrapper']);
  const inner = extractBalancedDivByClass(cleaned, 'entry-content');
  if (!inner) return null;
  // Quote-flexible, matching extractBalancedDivByClass above — a single-quoted
  // author-box div would otherwise never match and its bio text (plus
  // whatever sits between it and entry-content's own close) would leak in.
  const cut = inner.split(/<div[^>]+class=(?:"[^"]*jnews_author_box_container[^"]*"|'[^']*jnews_author_box_container[^']*')/i)[0];
  return stripHtml(cut);
}

/** The articleBody div of a Daily Mail page (balanced), or null. */
function dailyMailArticleBody(html) {
  // The Mail+ e-edition (newspaper.dailymail.com, BRO-9525) prints the review in
  // <div class="article-body"> with plain <p id> paragraphs, no articleBody itemprop.
  const open = /<div[^>]*itemprop="articleBody"[^>]*>/.exec(String(html || '')) ||
    /<div class="article-body"[^>]*>/.exec(String(html || ''));
  if (!open) return null;
  const start = open.index + open[0].length;
  const tagRe = /<div\b[^>]*>|<\/div>/g;
  tagRe.lastIndex = start;
  let depth = 1;
  let m;
  while ((m = tagRe.exec(html))) {
    depth += m[0] === '</div>' ? -1 : 1;
    if (depth === 0) return html.slice(start, m.index);
  }
  return html.slice(start);
}

/**
 * Daily Mail (dailymail.co.uk, dailymail.com and its subdomains): the review is
 * the run of <p class="mol-para-with-font"> paragraphs in the articleBody div.
 * The generic fallbacks read the page's inline scripts instead (120K chars of
 * JavaScript on a live 2026-10 page), and the heading paragraphs that carry the
 * verdict, "Rating: Four out of five stars", must survive so the star can be
 * read (BRO-6900: Murder in the Cathedral, Marmion 4/5, was scored 62 from
 * text missing that line).
 */
function extractDailyMailBody(html) {
  const body = dailyMailArticleBody(html);
  if (body == null) return '';
  const clean = (m) => stripHtml(m[1]).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  const mol = [...body.matchAll(/<p[^>]*class="[^"]*mol-para[^"]*"[^>]*>([\s\S]*?)<\/p>/g)].map(clean).filter(Boolean);
  if (mol.length) return mol.join('\n\n');
  // Pre-2014 articles (BRO-6448: a 2013 Quentin Letts review) print plain <p> tags
  // in the articleBody div, no mol-para class. Returning '' there sent the caller to
  // the generic fallbacks, which read the page's anti-adblock script as the text.
  // Mail+ (no articleBody itemprop): a bundle may set a review's "TITLE (Venue) ★★★★☆" line
  // as a heading tag; keep it, the star and the section split both read it.
  if (/itemprop="articleBody"/.test(html)) {
    return [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].map(clean).filter(Boolean).join('\n\n');
  }
  return [...body.matchAll(/<(p|h[2-4])\b[^>]*>([\s\S]*?)<\/\1>/g)].map((m) => clean([m[0], m[2]])).filter(Boolean).join('\n\n');
}

const DM_WORD_STARS = { one: 1, two: 2, three: 3, four: 4, five: 5 };

/**
 * The distinct star values a Daily Mail article body prints: rating images,
 * star widgets, star-glyph runs and "Rating: ..." lines. A bundled column
 * (several shows, one verdict each) prints values that disagree, and its first
 * star is often another show's; one review printing its star twice (an image
 * plus a text line, src + data-src) is still one value (BRO-6900).
 */
function dailyMailVerdictValues(html) {
  const body = dailyMailArticleBody(html);
  if (body == null) return [];
  const plain = stripHtml(body).replace(/\u00a0/g, ' ');
  const values = new Set();
  for (const m of body.matchAll(/rating_showbiz_(\d)/g)) values.add(Number(m[1]));
  for (const m of body.matchAll(/class="rating-stars[^"]*"[^>]*>([\s\S]*?)<\/p>/g)) {
    const n = (m[1].match(/rating-star selected/g) || []).length;
    if (n) values.add(n);
  }
  for (const m of plain.matchAll(/★+[☆✩]*/g)) if (m[0].length >= 3) values.add((m[0].match(/★/g) || []).length);
  for (const m of plain.matchAll(/\b(?:rating|stars?)\s*:?\s*(?:([1-5])\s*\/\s*5|(one|two|three|four|five)\s+(?:out\s+of|stars?))/gi)) {
    values.add(m[1] ? Number(m[1]) : DM_WORD_STARS[m[2].toLowerCase()]);
  }
  return [...values];
}

/**
 * Nub News (nub.news, hyperlocal UK network, e.g. kingston.nub.news; BRO-5219).
 * The review body is <div id="article_content_block">; nothing usable carries
 * a content class, so the generic fallback grabbed the whole page and kept the
 * "The Ball is in your court" donation appeal plus ad/share chrome. Balanced
 * walk from the id (body nests ad divs), drop the nested watch-banner ad
 * blocks, then keep <p> text only.
 */
function extractNubNewsBody(html) {
  // Comments/scripts can hold div-looking markup that would skew the depth walk.
  const src = String(html || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/gi, '');
  const openM = src.match(/<div[^>]*\bid=["']article_content_block["'][^>]*>/i);
  if (!openM) return null;
  const start = openM.index + openM[0].length;
  const tagRe = /<div\b[^>]*>|<\/div>/gi;
  tagRe.lastIndex = start;
  let depth = 1;
  let m;
  while ((m = tagRe.exec(src))) {
    if (m[0].toLowerCase() === '</div>') {
      if (--depth === 0) {
        const inner = removeBalancedDivBlocks(src.slice(start, m.index), ['watch-banner']);
        return [...inner.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
          .map((p) => stripHtml(p[1]))
          .filter(Boolean)
          .join('\n\n');
      }
    } else {
      depth++;
    }
  }
  return null;
}

/**
 * WeekendNotes (weekendnotes.com / weekendnotes.co.uk, OatLabs CMS; BRO-8626).
 * The body is bare text split by <br> straight inside the post container, with
 * no <p>, <article>, <main> or content class, so every generic fallback
 * returned 0 chars and the Fiddler Melbourne review could never be ingested.
 * Start after the "Posted YYYY-MM-DD by <writer>" byline div (skipping the UK
 * site's <h3> run-dates line), stop at the "<id> - <timestamp>" footer div,
 * and drop image/caption blocks and the trailing %city / #tag footer. The UK
 * star line (HTML-entity stars) is kept as "Rating: N/M stars". Exclusive host
 * (isExclusiveExtractorHost): the generic pass stored the .co.uk cookie-consent
 * wall as a "complete" review, so a miss here is a failed extraction.
 */
function extractWeekendNotesBody(html) {
  const src = String(html || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/gi, '');
  const posted = src.match(/Posted\s+\d{4}-\d{2}-\d{2}\s+by[\s\S]*?<\/div>/i);
  if (!posted) return null;
  let body = src.slice(posted.index + posted[0].length);
  // Footer anchor: a w3-small div holding "<post id> - <YYYY-MM-DD hh:mm:ss>"
  // (content-checked, so a w3-small photo credit mid-body is not mistaken for it).
  const end = body.search(/<div\b[^>]*\bclass="[^"]*\bw3-small\b[^"]*"[^>]*>\s*\d+\s*-\s*\d{4}-\d{2}-\d{2}\b/i);
  if (end < 0) return null;
  body = body.slice(0, end)
    .replace(/^\s*<h3>[\s\S]*?<\/h3>/i, '')
    .replace(/<div\b[^>]*>(?:(?!<div\b)[\s\S])*?<img\b[^>]*>(?:(?!<div\b)[\s\S])*?(?:<div\b[^>]*>(?:(?!<\/?div\b)[\s\S])*<\/div>\s*)?<\/div>/gi, ' ');
  const chunks = body.split(/<br\s*\/?>/i);
  const tagLink = /<a\b[^>]*>\s*[%#][^<]*<\/a>/i;
  // UK star line: "RATING: &amp; <a>#9733</a> ;" per star, filled U+2605 (9733) vs empty U+2606 (9734).
  const ratingOf = (chunk) => {
    if (!/^\s*RATING:/i.test(stripHtml(chunk))) return null;
    const full = (chunk.match(/>#9733</g) || []).length;
    const empty = (chunk.match(/>#9734</g) || []).length;
    return full + empty ? `Rating: ${full}/${full + empty} stars` : null;
  };
  // Footer = the trailing run of chunks that are only %city/#tag links, the
  // UK "!date" / "-reviews" tag residue, or blank. An inline #link mid-review
  // is followed by prose, so it is not trailing and never truncates the body.
  const isFooter = (chunk) => {
    const t = stripHtml(chunk.replace(new RegExp(tagLink.source, 'gi'), ' ')).trim();
    return !t || /^!date\b/i.test(t) || /^-?\s*reviews$/i.test(t) || (ratingOf(chunk) !== null);
  };
  let cut = chunks.length;
  while (cut > 0 && isFooter(chunks[cut - 1])) cut--;
  const text = chunks.slice(0, cut).concat(chunks.slice(cut).filter((c) => ratingOf(c)))
    .map((chunk) => ratingOf(chunk) || stripHtml(chunk))
    .filter((t) => t && /[a-z]/i.test(t))
    .join('\n\n');
  return text.length >= 300 ? text : null;
}

/**
 * theartsdesk.com (Drupal, rebuilt autumn 2026, BRO-7061). The review body sits in the article-body block as two
 * fields (#unsubscribed_summary lede + #pico rest) with <article class="media"> image figures between paragraphs.
 * The generic fallback grabbed the site's "Help keep arts journalism alive" support banner (a separate body field
 * earlier on the page) and stopped at the first figure's visually-hidden "Image" label, saving ~290 words that
 * began with the banner and ended "Image". Keep only <p> text inside the article-body block, minus figures, and
 * drop any banner paragraph. Returns null when the block is absent so a layout change fails loud.
 */
// Anchored: only a paragraph that BEGINS with the banner copy (or is just the button) goes, never one that quotes it.
const ARTSDESK_BANNER_RE = /^\s*(?:help keep arts journalism alive|we.re rebuilding theartsdesk to secure|subscribe today\W*$)/i;
function extractArtsDeskBody(html) {
  const src = String(html || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/gi, '');
  const inner = extractBalancedDivByClass(src, 'block-field-blocknodearticlebody');
  if (!inner) return null;
  const body = inner.replace(/<article\b[\s\S]*?<\/article>/gi, '');
  const paras = [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((p) => stripHtml(p[1]))
    .filter((t) => t && !ARTSDESK_BANNER_RE.test(t));
  if (!paras.length) return null;
  // The headline sits outside the body block and names the show ("Speculations,
  // Marylebone Theatre review - ..."). Reviews often never repeat the title, so
  // without it the URL-to-content sanity check sees 0 mentions and drops a
  // correct page (BRO-7061: Speculations, 703 words, 0 mentions).
  const h1 = src.match(/<h1\b[^>]*class="[^"]*\barticleTitle\b[^"]*"[^>]*>([\s\S]*?)<\/h1>/i);
  const headline = h1 ? stripHtml(h1[1]).replace(/\s+/g, ' ').trim() : '';
  return (headline ? [headline, ...paras] : paras).join('\n\n');
}

/**
 * Toledo Blade (PG Evoke CMS): the story body is not in the page markup but in
 * the pgStoryZeroJSON script as a JSON string field ("body": "<div ...>"), often
 * pasted from Word (OutlineElement/TextRun spans). Parse that string, keep <p> text.
 * BRO-6573: Lillian King's Bodyguard review saved as an empty stub without this.
 */
function extractToledoBladeBody(html) {
  const full = String(html || '');
  // Scope to the story script: JSON-LD and ad config elsewhere also carry "body" keys.
  const at = full.indexOf('pgStoryZeroJSON');
  if (at < 0) return null;
  const src = full.slice(at);
  let best = null;
  for (const m of src.matchAll(/"body"\s*:\s*"/g)) {
    const open = m.index + m[0].length - 1;
    let i = open + 1;
    let esc = false;
    for (; i < src.length; i++) {
      const c = src[i];
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '"') break;
    }
    if (i >= src.length) continue;
    let body;
    // Raw newlines/tabs inside the string are invalid JSON; the CMS may emit them.
    try { body = JSON.parse(src.slice(open, i + 1).replace(/[\u0000-\u001f]/g, ' ')); } catch { continue; }
    const paras = [...String(body).matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map((p) => stripHtml(p[1]).replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const text = paras.join('\n\n');
    if (text && (!best || text.length > best.length)) best = text;
  }
  return best;
}

/**
 * theamerican.co.uk (BRO-10453). Since spring 2026 a review page shows its text in a Calameo page-flip embed and keeps
 * the same article in the markup commented out, in one comment or several ("<!-- BODY TEXT <p>...</p>-->
 * <!--Inset Image ...--> <!-- <p>...</p>-->"). Every extractor drops comments, so only captions and the copyright footer
 * were saved and the scorer refused them as not_a_review. All layouts share one region, "BODY TEXT" to "End Image" (or
 * the "MORE NEWS" link on 2022 pages without that label), so read it with its comments opened. The caption spans and the
 * section labels are not prose.
 */
const CALAMEO_PAGE_EMBED_RE = /calameo\.com\/\?bkcode=/i;
function extractTheAmericanBody(html) {
  const m = /<!--\s*BODY TEXT\b([\s\S]*?)(?:<!--\s*End Image\b|<p\b[^>]*>\s*<a\b[^>]*news-index)/i.exec(String(html || ''));
  if (!m) return null;
  const opened = m[1]
    .replace(/<span\b[^>]*class=["'][^"']*\bfooter\b[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, ' ')
    .replace(/<!--\s*(?:Inset Image\b)?|-->/gi, ' ');
  const text = stripHtmlKeepParagraphs(opened);
  return text.length >= 300 ? text : null;
}

function extractRadioTimesBody(html) {
  const inner = extractBalancedDivByClass(html, 'post__content');
  if (!inner) return null;
  const cleaned = removeBalancedDivBlocks(inner, ['consent-placeholder', 'ad-slot', 'newsletter']);
  // Ticket-buying sections follow the verdict. Keep editorial subheadings, but
  // stop before the outlet's standard where/when/how-to-book headings.
  const body = cleaned.split(/<h2\b[^>]*>\s*(?:<strong>)?\s*(?:Where can I see|When can I see|How to get)[\s\S]*?<\/h2>/i)[0];
  return [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .filter((m) => !/href=["']https?:\/\/prf\.hn\//i.test(m[1]))
    .map((m) => stripHtml(m[1]))
    .filter((text) => text && !/^Make sure you also check out\b/i.test(text))
    .join('\n\n');
}

/**
 * londontheatre.co.uk (LondonTheatre.co.uk, BRO-5904). Class names are
 * CSS-in-JS (jssNNN) and change per build, so anchor on the stable
 * data-test-id="markdown-content" sections. The review is the standfirst
 * section plus the body section; the FAQ block (id="faq-section") and the
 * related-article rail follow it and are cut off.
 */
function extractLondonTheatreBody(html) {
  const faq = html.search(/<section\b[^>]*id=["']faq-section["']/i);
  const head = faq >= 0 ? html.slice(0, faq) : html;
  const sections = [...head.matchAll(/<section\b[^>]*data-test-id=["']markdown-content["'][^>]*>([\s\S]*?)<\/section>/gi)];
  const paras = [];
  for (const sec of sections) {
    for (const m of sec[1].matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
      // The closing line is "<Show> is at <Venue> to <date>. Book <Show> tickets on LondonTheatre.co.uk"; keep the dates, drop the ticket promo.
      const text = stripHtml(m[1]).replace(/\s*Book\b[^.]*?\btickets on LondonTheatre\.co\.uk\s*$/i, '').trim();
      if (!text || /^Photo credit\b/i.test(text)) continue;
      paras.push(text);
    }
  }
  return paras.length ? paras.join('\n\n') : null;
}

/**
 * Per-outlet patterns. Order matters: most specific first.
 * Each entry: [hostnameMatch, regex or text extractor function, minLength].
 * minLength gates against accidental shell-match (e.g. matching 200 chars of nav).
 */
/**
 * Arc XP (Fusion) sites that render the story client-side (columbiaspectator.com, BRO-7884):
 * the served HTML has only page chrome, and the body lives in `Fusion.globalContent={...};`
 * as content_elements[] of type "text". Join those paragraphs. Null when absent or short.
 */
const ARC_FURNITURE_RE = /(can be contacted at\s+\S+@|^Follow \S.{0,60} on (X|Twitter|Instagram|Facebook)\b|^Want to keep up with breaking news\?|Subscribe to our (email )?newsletter)/i;
function extractArcFusionBody(html) {
  const m = /Fusion\.globalContent\s*=\s*\{/.exec(html);
  if (!m) return null;
  const start = m.index + m[0].length - 1;
  let depth = 0; let inStr = false; let esc = false; let end = -1;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  if (end < 0) return null;
  let content;
  try { content = JSON.parse(html.slice(start, end)); } catch { return null; }
  const els = Array.isArray(content && content.content_elements) ? content.content_elements : [];
  const paras = els
    .filter((e) => e && e.type === 'text' && typeof e.content === 'string')
    .map((e) => stripHtml(e.content).trim())
    .filter(Boolean)
    // Trailing staff-contact and promo lines are text elements too (BRO-7884 review).
    .filter((p) => !ARC_FURNITURE_RE.test(p));
  const text = paras.join('\n\n');
  return text.length >= 300 ? text : null;
}

const PATTERNS = [
  // LondonTheatre.co.uk: see extractLondonTheatreBody (BRO-5904).
  ['londontheatre.co.uk', extractLondonTheatreBody, 300],
  // Radio Times: the body nests ratings, ads and image divs. Balanced matching
  // keeps every paragraph and excludes the pension/sidebar and disclosure copy.
  ['radiotimes.com', extractRadioTimesBody, 300],
  // Toledo Blade: body lives in the pgStoryZeroJSON script, see extractToledoBladeBody (BRO-6573).
  ['toledoblade.com', extractToledoBladeBody, 300],
  // Nub News: id-anchored body, see extractNubNewsBody (BRO-5219).
  ['nub.news', extractNubNewsBody, 300],
  // WeekendNotes: <br>-split bare text, see extractWeekendNotesBody (BRO-8626).
  ['weekendnotes.com', extractWeekendNotesBody, 300],
  ['weekendnotes.co.uk', extractWeekendNotesBody, 300],
  // Telegraph — never had an extractor pattern (task #720 added it to WE
  // discovery but extraction was never built), so every telegraph.co.uk
  // review silently saved as a stub even though the free cookie-plain fetch
  // returns full HTML with the full review text (verified live 2026-08-02:
  // plain fetchPage() returns 250K+ char pages, no paywall gate — the
  // subscription cancellation on 2026-07-21 did not break access to review
  // text, only the extraction pattern was missing). Stop at the literal
  // "Join the conversation" comments-section marker; any trailing
  // "Recommended…" promo-module chrome that leaks through is caught by
  // stripTrailingJunk() in the downstream collection/recovery pipeline,
  // same as every other outlet pattern below.
  ['telegraph.co.uk', /<div[^>]+class="[^"]*article-body-text[^"]*"[^>]*>([\s\S]*?)Join the conversation/i, 500],

  // NYT — section[name="articleBody"] is the primary
  ['nytimes.com', /<section[^>]+name="articleBody"[^>]*>([\s\S]*?)<\/section>/, 500],
  ['nytimes.com', /<div[^>]+itemprop="articleBody"[^>]*>([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/, 500],

  // New Yorker
  ['newyorker.com', /<div[^>]+class="[^"]*body__inner-container[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<aside/, 500],
  ['newyorker.com', /<div[^>]+data-testid="(?:BodyWrapper|ArticleBodyWrapper)"[^>]*>([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/, 500],

  // Variety — c-content wrapper
  ['variety.com', /<div[^>]+class="[^"]*c-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>\s*<\/article>/, 500],
  ['variety.com', /<div[^>]+class="[^"]*a-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/article>/, 500],

  // liamodell.com (WordPress.com) — entry-content; generic fallback got 122
  // chars on the 2026-07-31 Tao of Glass review (deaf culture + theatre
  // critic, cited in WE coverage). Same entry-content shape as NYSR below.
  // Chrome-aware pattern FIRST (first-match-wins loop; see newyorktheater.me
  // note above — the loose fallback would otherwise pull Jetpack share/related
  // chrome into the body).
  ['liamodell.com', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<div[^>]+(?:id="jp-post-flair"|class="[^"]*(?:sharedaddy|jp-relatedposts|sd-sharing|sd-like)[^"]*")/, 300],
  ['liamodell.com', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/article>/, 300],

  // NYSR (WordPress) — entry-content
  ['nystagereview.com', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/article>/, 300],

  // on-magazine.co.uk (On: Yorkshire Magazine, WordPress + Bunyad theme) — body
  // lives in .article-content, NOT entry-content, so every generic fallback
  // returned 0 chars and the review landed as a silent stub (Car Man / Sheffield
  // Lyceum, task #874). Stop at the author-box / post-nav / related-posts chrome
  // so the "you may also like" teaser headlines don't get scored as review prose.
  ['on-magazine.co.uk', /<div[^>]+class="[^"]*article-content[^"]*"[^>]*>([\s\S]*?)<div[^>]+class="[^"]*(?:saboxplugin|s-post-nav|bk-related-posts)[^"]*"/, 300],
  ['on-magazine.co.uk', /<div[^>]+class="[^"]*article-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/article>/, 300],

  // newyorktheater.me (WordPress + Jetpack) — entry-content. Jetpack injects
  // sharedaddy share buttons + jp-relatedposts INSIDE entry-content, before
  // </article>. Stop at the first chrome marker to avoid pulling related-post
  // chrome ("Reading Broadway: The Books behind the 2025-2026 Season…",
  // unrelated cast lists from older shows) into the body. Without this, the
  // ensemble scoreability LLM correctly rejects the page as "not_a_review"
  // (Joe Turner / Jonathan Mandell 2026-04-26 incident).
  // Symmetric with the DOM extractor's CHROME_SELECTORS in
  // collect-review-texts.js.
  // ⚠️ DO NOT REVERT — a parallel session's merge wiped this once already
  // (commit 9c19b5afda). If git blame shows this getting "reverted" in a
  // merge, the fix is to re-add it, not delete it.
  ['newyorktheater.me', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<div[^>]+(?:id="jp-post-flair"|class="[^"]*(?:sharedaddy|jp-relatedposts|wpcnt|sd-sharing|sd-like)[^"]*")/, 300],
  // Fallback for older posts without Jetpack chrome
  ['newyorktheater.me', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/article>/, 300],

  // WSJ
  ['wsj.com', /<section[^>]+id="article-body"[^>]*>([\s\S]*?)<\/section>/, 500],
  ['wsj.com', /<div[^>]+class="[^"]*article-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<footer/, 500],

  // Hollywood Reporter: extractVarietyBody handles it first (PMC template, see extractArticleTextUnchecked). This entry
  // is the backup, and its presence makes a miss return null instead of reaching the generic fallbacks. It captures from
  // the first <p> inside div.a-content.lrv-a-floated-parent (skipping the share buttons) to the piano paywall slot or the
  // after-content tags. The old lrv-a-wrapper pattern is deleted: it matched the header mega menu, so every THR review
  // came back as ~1300 chars of chrome that the scorer refused (body_too_short), losing the Other Desert Cities review
  // in the BRO-6872 replay. Null beats saving menu chrome.
  ['hollywoodreporter.com', /<div[^>]+class="[^"]*\ba-content\b[^"]*lrv-a-floated-parent[^"]*"[^>]*>[\s\S]*?(<p[\s>][\s\S]*?)<div[^>]+(?:id="piano-paywall"|class="[^"]*a-article-after-content)/, 500],

  // TheaterMania — current Bootstrap layout (2026): review body lives in
  // <div class="news-content">, ending at <section class="featured-in-this-story">.
  // The old Drupal `article-body` pattern (kept below as fallback) stopped
  // matching after a site redesign — returned 0 chars and silently left
  // reviews as stubs (Bedlam's Othello 2026-05-27 incident, 6 OB reviews
  // stranded). Verified against /news/review-bedlam-gives-its-trademark-
  // innovative-touch-to-a-top-notch-othello_1835344 → 4386 chars clean.
  ['theatermania.com', /<div[^>]+class="[^"]*news-content[^"]*"[^>]*>([\s\S]*?)<section[^>]+class="[^"]*featured-in-this-story/, 300],
  // Fallback: pre-2026 Drupal-ish layout
  ['theatermania.com', /<div[^>]+class="[^"]*article-body[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/article>/, 300],

  // 1minutecritic.com — WordPress, entry-content. Body is followed (still
  // inside entry-content) by inline "related article" teasers shaped like
  // <p><strong>Category &#8211; </strong><a href="https://1minutecritic.com/…">
  // and then the AddToAny share block. Stop at the first related-teaser OR
  // share block. Without this pattern the generic fallback returned ~112 chars
  // (meta description) → every 1minutecritic review saved as a stub and was
  // never scored — missed for Heated Rivalry AND The Maids (2026-05-28).
  // Verified against /heated-rivalry-parody-review → 3110 chars clean.
  // Boundary uses en-dash ONLY (&#8211; / –) — the related-teaser category
  // labels are always en-dash separated. A bare hyphen-minus would over-match
  // a legitimate review paragraph like "<strong>Cast - </strong><a 1mc-link>"
  // and truncate the body to 0 chars (code-review 2026-05-28).
  ['1minutecritic.com', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)(?:<p><strong>[^<]*(?:&#8211;|–)\s*<\/strong>\s*<a href="https:\/\/1minutecritic\.com|<div[^>]+class="[^"]*(?:addtoany_share|related-posts)|<article[^>]+class="[^"]*post-author-area)/, 300],

  // Vulture — article-body
  ['vulture.com', /<div[^>]+class="[^"]*article-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<aside/, 300],

  // NY Sun (Next.js) — main body lives in `article-wrapper` inside <main>.
  // The 8 <article class="group/article-teaser"> tags on the page are sidebar
  // teaser cards, NOT the review — without this NY Sun-specific pattern the
  // generic <article> fallback used to grab the first teaser and we'd reject
  // the whole page as url_content_mismatch (Joe Turner 2026-04-26 incident).
  ['nysun.com', /<div[^>]+class="[^"]*article-wrapper[^"]*"[^>]*>([\s\S]*?)<\/main>/, 300],

  // jonathanbaz.com — Blogger/Blogspot: body lives in .post-body (single-quoted
  // class attrs), followed by .post-footer. Blogger templates share this shape,
  // so match either quote style.
  ['jonathanbaz.com', /<div[^>]+class=["'][^"']*post-body[^"']*["'][^>]*>([\s\S]*?)<div[^>]+class=["'][^"']*post-footer/, 300],

  // Opera outlets — added when SERP discovery for opera shows landed (Innocence
  // Met Opera 2026-04-27). Each is a WordPress install with a distinct theme.
  // newyorkclassicalreview.com — el-clasico theme uses id="post-body" (not class)
  ['newyorkclassicalreview.com', /<div[^>]+id="post-body"[^>]*>([\s\S]*?)<div[^>]+id="content-post-footer"/, 300],
  // classicalvoiceamerica.org — WordPress, entry-content
  ['classicalvoiceamerica.org', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<(?:footer|aside|div[^>]+class="[^"]*sharedaddy)/, 300],
  // parterre.com — WordPress, entry-content
  ['parterre.com', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<(?:footer|aside|div[^>]+class="[^"]*(?:sharedaddy|jp-relatedposts))/, 300],
  // operawire.com — WordPress, entry-content (similar pattern)
  ['operawire.com', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<(?:footer|aside|div[^>]+class="[^"]*(?:sharedaddy|jp-relatedposts))/, 300],
  // bachtrack.com — body (.pcm-walled-full > .article-body, 11+ <p>) renders only in a
  // real browser (registration-wall JS unlocks it; 5 free articles/session). bachtrack is
  // in PLAYWRIGHT_FIRST_DOMAINS so rendered HTML contains .article-body; try it first,
  // stopping at the trailing star-rating / social-share blocks. Class anchor must be
  // EXACT ("article-body") — a substring match also hits the outer
  // .article-body-wrapper, whose first <p> is the registration banner. Verified
  // 2026-07-13 (Madama Butterfly review → 11 paragraphs, ~4300 chars).
  ['bachtrack.com', /<div[^>]+class="article-body"[^>]*>([\s\S]*?)<div[^>]+class="[^"]*(?:article-rating|social-holder)/, 300],
  // Fallback for shell HTML (BD/SB fetches): meta description only. The S6
  // star-rating skip handles ensemble bypass for these stubs.
  ['bachtrack.com', /<meta[^>]+name="description"[^>]+content="([^"]+)"/, 100],
  // seenandheard-international.com — WordPress, entry-content
  ['seenandheard-international.com', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<(?:footer|aside|div[^>]+class="[^"]*(?:sharedaddy|jp-relatedposts))/, 300],
  // newcriterion.com — uses div.dispatch-body or entry-content depending on template
  ['newcriterion.com', /<div[^>]+class="[^"]*(?:dispatch-body|entry-content|article-body)[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<(?:footer|aside)/, 300],

  // Front Mezz Junkies — WordPress.com hosted, entry-content with Jetpack chrome.
  // Same pattern as newyorktheater.me: stop at sharedaddy / jp-relatedposts to
  // avoid pulling related-post titles into the article body.
  ['frontmezzjunkies.com', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<div[^>]+(?:id="jp-post-flair"|class="[^"]*(?:sharedaddy|jp-relatedposts|wpcnt|sd-sharing|sd-like)[^"]*")/, 300],
  ['frontmezzjunkies.com', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/article>/, 300],

  // Theatrely (theatrely.com) — Webflow CMS. Review body is the Finsweet
  // rich-text block: <div fs-richtext-element="rich-text" class="rich-text-block
  // w-richtext">. Author/meta sit in a separate "post-content-text" box, and a
  // "div-block-34 w-condition-invisible" tickets/related block follows the body.
  // Inline images are <figure><div><img></div></figure>, so a naive "first
  // </div>" boundary truncates mid-article (stopped at 3063 of 5631 chars). The
  // figure's inner </div> is followed by <figcaption>, never <div>, so bounding
  // at "</div> <div" lands exactly on the block's own close — template-agnostic
  // (doesn't depend on the Webflow-numbered div-block-34 class). Before this,
  // theatrely.com returned 0 chars and reviews saved as un-scoreable stubs
  // (Encores! La Cage / Juan A. Ramirez 2026-06-21 — had to be ingested
  // manually). Verified against the La Cage review → 5631 chars clean.
  ['theatrely.com', /<div[^>]+class="[^"]*rich-text-block[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<div/, 300],

  // pagesonstages.com — WordPress.com (Jetpack), entry-content. Body is a run of
  // <p class="wp-block-paragraph"> blocks; a "<hr class="wp-block-separator">"
  // consistently marks the end of the review prose, right before the "Thank you
  // for reading…" sign-off and an inline Jetpack subscribe-block widget (itself
  // followed by more nested <div>s for the social-links paragraph). Stopping at
  // that <hr> avoids having to balance those nested divs. Verified against 3
  // live reviews (Birthright/Small/Ragtime, 2026-08-10) → 5494/3043/3270 chars,
  // clean start-to-"I attended this performance on a press pass" end, no bleed.
  ['pagesonstages.com', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<hr[^>]+class="[^"]*wp-block-separator/, 300],
  // Fallback for posts without the press-pass disclosure hr (older/rare shape):
  // stop at the Jetpack subscribe widget div instead.
  ['pagesonstages.com', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<div[^>]+class="[^"]*wp-block-jetpack-subscriptions/, 300],

  // WhatsOnStage (whatsonstage.com) — major West End outlet. Review body lives
  // in <div class="news-content">. Trailing social-share icons, the
  // "featured in this story" section, and article-tags all sit AFTER the body
  // (some inside the same container), so stop at the first of those markers.
  // Without this pattern the generic <article> fallback returned nav chrome /
  // empty text, which made the collector flag real War Horse / etc. reviews as
  // wrongShow ("not a review") — the 2026-06-04 War Horse contamination incident.
  ['whatsonstage.com', /<div[^>]+class="[^"]*news-content[^"]*"[^>]*>([\s\S]*?)<(?:section[^>]+class="[^"]*(?:article-tags|featured-in-this-story)|div[^>]+class="[^"]*social-share-news-icons)/, 300],

  // The Reviews Hub: the review sits in div.entry-content, followed by the tag and
  // share rows. Without this pattern every ingest exited non-zero with "extraction
  // returned 0 chars" (BRO-6692: 10 of 25 UK regional URLs failed).
  ['thereviewshub.com', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)<(?:div[^>]+class="[^"]*(?:the-post-tags|post-share-bot|author-box)|section)/, 300],

  // Once A Week Theatre (WordPress twentyfourteen). The generic <article> fallback swallowed the tag footer
  // ("Armando Iannucci Giles Terera Noel Coward Theatre ..."), so reviews read as truncated (BRO-9899).
  // Stop at the booking-date / website / photo-credit paragraph (BRO-9933: also "Booking until March 2025") (never an image caption) that follows the prose, else at the end of entry-content.
  ['onceaweektheatre.com', /<div[^>]+class="[^"]*entry-content[^"]*"[^>]*>([\s\S]*?)(?:<p(?![^>]*caption)[^>]*>\s*(?:(?:Booking\s+)?[Uu]ntil\s+(?:\d{1,2}(?:st|nd|rd|th)?\s+[A-Z][a-z]+(?:\s+\d{4})?|[A-Z][a-z]+\s+\d{4})|(?:<a[^>]*>\s*)?(?:https?:\/\/)?www\.[^\s<]+(?:\s*<\/a>)?|Photos?(?:\s+by\s|\s+credit\b|:)[^<]{1,80})\s*<\/p>|<\/div>\s*(?:<!--[^>]*-->\s*)?<footer)/, 300],

  // Generic fallbacks (any host) — see extractGeneric below for largest-match logic.
  [null, /<article[^>]*>([\s\S]*?)<\/article>/, 300],
  [null, /<main[^>]*>([\s\S]*?)<\/main>/, 500],
];

/**
 * Extract main article text from raw HTML.
 *
 * @param {string} html - Raw HTML from outlet page.
 * @param {string} hostname - Hostname (e.g. "www.nytimes.com" or "nytimes.com").
 *   Will have leading "www." stripped before matching.
 * @returns {string|null} Cleaned article text, or null if no plausible match.
 */
// Hosts with dedicated non-PATTERNS extraction above (WSJ/Variety/LSA check-
// and-conditionally-fall-through; LaVoce/Stage/Times return unconditionally).
// BRO-203's new common-class/paragraph-density fallbacks below must NEVER
// run for these — they're a "known outlet whose extraction failed this
// specific fetch" (paywall logout, page-shape drift), not a "genuinely
// unknown domain" in the sense this task is scoped to. WSJ/Variety/LSA fall
// through their own conditional return into the PATTERNS loop by design (a
// dedicated PATTERNS entry may still match), but must stop there — same
// "dead session mistaken for a successful recovery" risk the Stage/Times
// unconditional-return fix above exists to prevent (ship-check task #919).
const DEDICATED_EXTRACTOR_HOSTS = [
  'wsj.com', 'variety.com', 'lavocedinewyork.com', 'thestage.co.uk',
  'thetimes.co.uk', 'thetimes.com', 'lightingandsoundamerica.com',
  'talkinbroadway.com', 'theatreweekly.com', 'theartsdesk.com', 'frontmezzjunkies.com',
];

const WP_ENTRY_FOOTER_RE = /<footer\b[^>]*class="[^"]*\bentry-(?:meta|footer)\b[^"]*"[^>]*>[\s\S]*?<\/footer>/gi;

const PROMO_BOILERPLATE_PATTERNS = [
  /\bpension\s+guide\b|\bguide to accessing your pension\b/i,
  /\bwe may earn (?:a )?commission\b/i,
  /\bsubscribe (?:(?:now|today|to (?:our|the) (?:newsletter|magazine))\b|for [£$€])/i,
  /\b(?:sign up|subscribe) (?:for|to) (?:our|the|[\w'-]+(?:\s+[\w'-]+){0,3}) newsletter\b/i,
  /\bthis site is protected by recaptcha\b|\bcontent provided by (?:Google )?recaptcha\b/i,
  /\brecaptcha (?:privacy policy|terms of service)\b/i,
];

// The standfirst (dek): the sentence an outlet prints under the headline, e.g. TheaterMania's "Bill Irwin and a starry
// cast can't find the comedic pulse of Molière's medical satire." Body patterns start below the title block, so it was
// dropped, while the browser path (dom-article-extractor's <article>/<main> fallback) kept it. The two copies of one
// review then scored 57/48 on the site and 62 in the opening-night lane (BRO-6872 p12 replay, The Imaginary Invalid).
// Two signals must agree before a paragraph counts: it sits directly under an <h1>, and its text is the page's own
// declared description (og:/twitter:/meta description). A first body paragraph or SEO blurb alone never qualifies.
const STANDFIRST_MIN = 30;
const STANDFIRST_MAX = 400;
const { decodeHTML } = require('entities');
const { stripOutletTagFooter, OUTLET_HOSTS } = require('./outlet-tag-footer');
// Tags out first, then entities decoded (stripHtml alone blanks named ones such as &egrave;, and a meta content
// attribute is entity-encoded where the printed dek is not).
const standfirstText = (s) => decodeHTML(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const standfirstKey = (s) => foldDiacritics(String(s || '')).toLowerCase().replace(/[^a-z0-9]+/g, '');

// Returns { text, keys }: the decoded dek, plus its normalized keys under both decoders (entities decoded, and
// stripHtml's, which blanks unlisted named entities such as &egrave;) so the "body already has it" check matches either.
function findStandfirst(html) {
  if (!html || typeof html !== 'string') return null;
  const described = new Set();
  const metaRe = /<meta\b[^>]*>/gi;
  let m;
  while ((m = metaRe.exec(html))) {
    const tag = m[0];
    if (!/\b(?:name|property)\s*=\s*["'](?:description|og:description|twitter:description)["']/i.test(tag)) continue;
    const c = tag.match(/\bcontent\s*=\s*"([^"]*)"|\bcontent\s*=\s*'([^']*)'/i);
    const key = c ? standfirstKey(standfirstText(c[1] != null ? c[1] : c[2])) : '';
    if (key.length >= STANDFIRST_MIN) described.add(key);
  }
  if (!described.size) return null;
  const underHeadline = /<\/h1>\s*<p\b[^>]*>([\s\S]*?)<\/p>/gi;
  while ((m = underHeadline.exec(html))) {
    const text = standfirstText(m[1]);
    if (text.length < STANDFIRST_MIN || text.length > STANDFIRST_MAX) continue;
    if (described.has(standfirstKey(text))) return { text, keys: [standfirstKey(text), standfirstKey(stripHtml(m[1]))] };
  }
  return null;
}

function extractStandfirst(html) {
  const found = findStandfirst(html);
  return found ? found.text : null;
}

// Only a full-length body on a non-paywalled host gains its dek. Under the scorer's body gate the copy is a teaser or a
// stub, and on a hard or soft paywall host up to 400 more chars must not lift a teaser over that host's length floor
// (inline-score.js and paywall-completeness.js judge completeness by length).
function onPaywallHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^[a-z]+:\/\//, '').split(/[/?#:]/)[0].replace(/^www\./, '');
  if (!host) return false;
  const { HARD_PAYWALL_DOMAINS, SOFT_PAYWALL_MIN_CHARS } = require('./paywall-completeness');
  return [...HARD_PAYWALL_DOMAINS, ...Object.keys(SOFT_PAYWALL_MIN_CHARS)].some((d) => host === d || host.endsWith(`.${d}`));
}

function withStandfirst(html, text, hostname) {
  if (!text || text.length < require('./scorable-text').BODY_GATE_CHARS || onPaywallHost(hostname)) return text;
  const found = findStandfirst(html);
  if (!found) return text;
  const body = standfirstKey(text);
  if (found.keys.some((k) => k && body.includes(k))) return text;
  return `${found.text}\n\n${text}`;
}

function extractArticleText(html, hostname, criticHint, opts = {}) {
  // The dek joins first so the Radio Times promotion guard below judges the text callers actually get.
  const extracted = extractArticleTextUnchecked(html, hostname, criticHint, opts);
  let text = /(?:^|\.)frontmezzjunkies\.com$/.test(effectiveHost(hostname)) ? extracted : withStandfirst(html, extracted, hostname);
  const host = effectiveHost(hostname);
  // BRO-10312: these outlets end the post body with a tag list; new fetches stop before it too.
  text = (text && stripOutletTagFooter(OUTLET_HOSTS[host], text)) || text;
  const isRadioTimes = host === 'radiotimes.com' || host.endsWith('.radiotimes.com');
  // Reject Radio Times promotions before any caller can save or score them.
  // Match boilerplate phrases, not standalone words that can occur in criticism.
  if (isRadioTimes && text && PROMO_BOILERPLATE_PATTERNS.some((pattern) => pattern.test(text))) {
    return null;
  }
  return text;
}

/**
 * BLOX CMS (TownNews) local papers: The Suburban, Daily Gazette, NUVO, Channel 3000. The <article> around the review also
 * holds share bars, gift-link and login dialogs, newsletter forms and polls, and the word "paywall" in them made the tier
 * classifier call a whole Daily Gazette review invalid (BRO-10439). Keep the headline (the sanity check looks for the
 * show's name) and the body's own paragraphs.
 */
function extractBloxBody(html) {
  if (!/\btncms\b/i.test(html)) return null;
  const open = html.match(/<div\b[^>]*\bid="article-body"[^>]*\bitemprop="articleBody"[^>]*>/i);
  if (!open) return null;
  const tagRe = /<div\b[^>]*>|<\/div>/gi;
  tagRe.lastIndex = open.index + open[0].length;
  let depth = 1;
  let m;
  while (depth && (m = tagRe.exec(html))) depth += m[0][1] === '/' ? -1 : 1;
  if (!m) return null; // unbalanced: bail rather than guess
  // Subheads, quotes and list items are the critic's too, unless they are only a link to another story.
  const body = html.slice(open.index + open[0].length, m.index).replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  const blockRe = /<(p|h[2-6]|blockquote|li)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
  // A body that keeps review sentences in bare <div>s is left to the generic pattern: part of a review is worse than junk.
  if (body.replace(blockRe, '<br>').split(/<\/?(?:div|br|figure|figcaption|article|section|ul|ol)\b[^>]*>/i).some((x) => /[.!?]["'”’)]*$/.test(stripHtml(x).trim()) && stripHtml(x).trim().length >= 200)) return null;
  const paras = (body.match(blockRe) || [])
    .filter((x) => /^<p\b/i.test(x) || stripHtml(x.replace(/<a\b[\s\S]*?<\/a>/gi, ' ')).trim())
    .map((x) => stripHtml(x).trim()).filter(Boolean);
  if (!paras.length) return null;
  const h1 = html.match(/<h1\b[^>]*\bheadline\b[^>]*>([\s\S]*?)<\/h1>/i);
  const headline = h1 ? stripHtml(h1[1]).replace(/\s+/g, ' ').trim() : '';
  return (headline ? [headline, ...paras] : paras).join('\n\n');
}

// BRO-10439: a WordPress "Related" box dropped into the middle of a review (Newspack sites such as Houston Press) holds
// its teaser cards as <article> tags inside the review's own <article>. The generic pattern stops at the first
// </article>, so the stored review ended at the box: Mean Girls kept 1,039 of its ~5,000 characters. Cut the cards out
// first, and Drupal's inline photos (<article class="media">, Georgetown Dish) with them. A card is short, holds a link or
// a picture and next to no prose, so a roundup's capsule reviews and a theme that wraps the body in a nested <article>
// are left alone.
const NESTED_CARD_MAX_CHARS = 700;
const NESTED_CARD_MAX_PROSE = 250;
const MIN_PROSE_AFTER_CARD = 400; // more than an author bio
const proseChars = (html) => (html.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi) || []).map((p) => stripHtml(p).trim())
  .filter((p) => p.length >= 80 && /[.!?]["'”’)]*$/.test(p)).join(' ').length;
function dropNestedArticleCards(html) {
  const tagRe = /<article\b[^>]*>|<\/article\s*>/gi;
  const open = [];
  const nested = [];
  let m;
  while ((m = tagRe.exec(html))) {
    if (m[0][1] !== '/') { open.push({ start: m.index, tag: m[0] }); continue; }
    const el = open.pop();
    if (!el) continue;
    el.closeAt = m.index;
    el.end = m.index + m[0].length;
    if (open.length) nested.push({ ...el, parent: open[open.length - 1], comment: /\b(?:id|class)="(?:[^"]*\s)?(?:div-)?comment(?:-body|-\d+)?[\s"]/i.test(el.tag) });
  }
  const isCard = ({ start, end }) => {
    const inner = html.slice(start, end);
    return /<(?:a|img|picture|video|iframe)\b/i.test(inner) && stripHtml(inner).length <= NESTED_CARD_MAX_CHARS && proseChars(inner) < NESTED_CARD_MAX_PROSE;
  };
  // Where the reader comments start inside an article: they are neither more review nor to be let in. Only the
  // section's own names count, since a bare class="comments" is often a comment-count badge in the byline.
  const commentsAt = (parent) => {
    const at = html.slice(parent.start, parent.end).search(/<(?:div|section|ol|ul)\b[^>]*(?:\bid="(?:comments|respond)"|\bclass="(?:[^"]*\s)?(?:comments-area|comment-list|commentlist)[\s"])/i);
    return at === -1 ? null : parent.start + at;
  };
  const cutIn = new Set();
  const cuts = [];
  for (const el of nested.sort((x, y) => x.start - y.start)) {
    if (!el.parent.end) continue; // an unclosed <article> upstream makes every later one look nested
    // Once the review runs past its first card it would also run into reader comments nested in the same article.
    if (el.comment) { if (cutIn.has(el.parent)) cuts.push(el); continue; }
    if (!isCard(el)) continue;
    // Cards under the last paragraph still end the review: what follows them is more cards and site furniture.
    const rest = html.slice(el.end, Math.max(el.end, commentsAt(el.parent) ?? el.parent.end)).replace(/<article\b[\s\S]*?<\/article\s*>/gi, ' ');
    if (proseChars(rest) < MIN_PROSE_AFTER_CARD) continue;
    cutIn.add(el.parent);
    cuts.push(el);
  }
  for (const parent of cutIn) {
    const start = commentsAt(parent);
    if (start !== null) cuts.push({ start, end: parent.closeAt });
  }
  cuts.sort((x, y) => x.start - y.start);
  let out = '';
  let at = 0;
  for (const { start, end } of cuts) {
    if (start < at) continue; // inside one already cut
    // The box's own heading goes with its first card.
    out += html.slice(at, start).replace(/<h[2-6]\b[^>]*>\s*(?:Related|Related (?:Stories|Articles|Posts|Reading)|Read More)\s*<\/h[2-6]>((?:\s*<div\b[^>]*>)*\s*)$/i, '$1');
    at = end;
  }
  return out + html.slice(at);
}

function extractArticleTextUnchecked(html, hostname, criticHint, { outletOnly = false } = {}) {
  if (!html || typeof html !== 'string') return null;
  html = decodeBloxRot47(html); // BRO-4221: BLOX CMS ROT47-scrambled paragraphs
  html = dropNestedArticleCards(html); // after the decode: it counts sentences
  const host = effectiveHost(hostname);
  const isDedicatedHost = DEDICATED_EXTRACTOR_HOSTS.some((d) => host.includes(d));

  // WordPress JSON-LD can contain a pingback rather than the post. Restrict
  // extraction to the post's body and never fall back to the comment list.
  if (/(?:^|\.)frontmezzjunkies\.com$/.test(host)) {
    const $ = require('cheerio').load(html);
    const body = $('article.post .entry-content').first();
    body.find('.sharedaddy, .jp-relatedposts, #jp-post-flair, #comments, .comments-area, .comment, .pingback').remove();
    // Jetpack <img> tags carry data-image-description/caption attributes holding markup; the tag-stripper
    // leaks them into the text (BRO-9307, The Prom: srcset/data-* strings in the stored body). Drop media.
    body.find('img, picture, figure, noscript, script, style, iframe').remove();
    const text = stripHtmlKeepParagraphs(body.html() || '');
    return text.length >= 300 ? text : null;
  }

  // Talkin' Broadway: the page's only <article> tag is newsletter-signup
  // chrome, not the review (see extractTalkinBroadwayBody above) — returns
  // null explicitly rather than falling through to the generic <article>/
  // <main> PATTERNS below, same "known outlet, don't let a bad fallback
  // masquerade as a real extraction" reasoning as Stage/Times.
  if (host.includes('talkinbroadway.com')) {
    const tb = extractTalkinBroadwayBody(html, criticHint);
    if (!tb) logTbBylineShape(html, criticHint);
    return tb;
  }

  // WSJ: modern articles serve full body via __NEXT_DATA__ JSON for
  // authenticated sessions. Plain DOM patterns only catch the lede teaser
  // (~800 chars). Mirror scripts/recover-wsj-subscriber.js extraction.
  if (host.includes('wsj.com')) {
    const wsjText = extractWsjNextData(html);
    if (wsjText && wsjText.length >= 300) return wsjText;
  }

  // Variety: promo modules injected mid-article break the DOM patterns (truncate
  // to ~800 chars). Dedicated extractor strips them and collects review prose.
  // Deadline runs the same PMC template (a-content body, injected promo modules). The DOM patterns kept 428-1239 chars
  // of five Broadway reviews (2025-09 to 2026-10) where this extractor keeps the whole 5-9k review, ending at the
  // credits block (BRO-6066: the lane's Deadline review was refused by the scorer as body_too_short). Matched on the
  // host itself, and a miss still falls through to the generic patterns as before.
  // The Hollywood Reporter is a PMC site on the same template (BRO-6872: the lane lost the Other Desert Cities review to
  // chrome extraction). 4 live THR reviews, 2015-2026: 8.0-10.2k chars each, no related-story bleed.
  if (host.includes('variety.com') || /(?:^|\.)(?:deadline|hollywoodreporter)\.com$/.test(host)) {
    const varietyText = extractVarietyBody(html);
    if (varietyText && varietyText.length >= 300) return varietyText;
  }

  // La Voce di New York: no stable DOM wrapper across templates; pull the
  // JSON-LD articleBody instead (see extractLaVoceBody above), else the marked span (extractLaVoceMarkup). Returns null
  // explicitly on failure — same reasoning as Stage/Times below: falling
  // through to the generic <article>/<main> patterns risks saving page
  // chrome or a related-post card as a plausible 300+ char "body".
  if (host.includes('lavocedinewyork.com')) {
    return extractLaVoceBody(html) || extractLaVoceMarkup(html);
  }

  // NY Sun (Next.js): the server HTML renders the article as a "Loading
  // article" skeleton inside <main>; the real body only exists in the page's
  // JSON-LD NewsArticle.articleBody (BRO-4450 — Hungry Women extracted 0 chars
  // via the article-wrapper pattern). Falls through to PATTERNS if absent.
  if (host.includes('nysun.com')) {
    const sunText = extractLaVoceBody(html);
    if (sunText) return sunText;
  }

  // BroadwayWorld regional review pages (rhode-island etc.): the generic pattern
  // grabbed a sidebar episode card (384 chars) while the page's own JSON-LD
  // NewsArticle.articleBody holds the full review (BRO-6573, Pokhylko/PPAC).
  // Falls through to PATTERNS when absent.
  if (host.includes('broadwayworld.com')) {
    const bwwText = extractLaVoceBody(html);
    if (bwwText) return bwwText;
  }

  // The Stage: requires subscriber auth; body lives in <p> across multiple
  // aos-DS32-WYSEdit blocks with mid-article promo widgets. Logged-out HTML
  // has no body, so this returns null and the verifier still flags logout.
  // Returns null explicitly (not falls through to the generic <article>/<main>
  // patterns below) — ship-check adversarial review (task #919, 2026-08-03)
  // found that falling through lets the generic pattern grab non-review page
  // chrome (headline/standfirst/nav) that clears its own 300-char floor,
  // silently defeating the "logout returns null" guarantee this comment
  // claims and letting a dead session look like a successful recovery.
  if (host.includes('thestage.co.uk')) {
    const stageText = extractStageBody(html);
    return stageText && stageText.length >= 300 ? stageText : null;
  }

  // The Times / Sunday Times: requires subscriber auth; body paragraphs carry
  // a UUID id, unlike surrounding chrome (quizle, newsletter box, promoted
  // content). Logged-out HTML has zero UUID-id paragraphs. Returns null
  // explicitly for the same reason as thestage above — verified live: the
  // generic <article> fallback returns 316 chars of headline+quizle text on
  // a real logged-out thetimes.com page, which clears its 300-char floor and
  // would otherwise be mistaken for a successful recovery.
  if (host.includes('thetimes.co.uk') || host.includes('thetimes.com')) {
    const timesText = extractTimesBody(html);
    return timesText && timesText.length >= 300 ? timesText : null;
  }

  // The New Yorker: the body is split across SEVERAL body__inner-container
  // blocks (ad/newsletter slots sit between them). The PATTERNS entries below
  // only ever captured the first block, which on a two-show column (Nussbaum,
  // "Gut Renos of Ionesco and Chekhov", BRO-4431) is the first show only, so
  // the second show's half never reached the multi-show fan-out. Falls
  // through to PATTERNS when no block is found.
  if (host.includes('newyorker.com')) {
    const nyText = extractNewYorkerBody(html);
    if (nyText && nyText.length >= 500) return nyText;
  }

  // Lighting & Sound America: table-based layout, no container div — prose lives
  // in sibling <p><font face="Arial…"> paragraphs (see extractLsaBody).
  if (host.includes('lightingandsoundamerica.com')) {
    const lsaText = extractLsaBody(html);
    if (lsaText && lsaText.length >= 300) return lsaText;
  }

  if (host.includes('britishtheatre.com')) {
    const btText = extractBritishTheatreBody(html);
    if (btText) return btText;
  }

  if (host.includes('curtainup.com')) {
    const cuText = extractCurtainUpBody(html);
    if (cuText) return cuText;
  }

  // theatreweekly.com — see extractTheatreWeeklyBody above. Returns null
  // explicitly on failure (not falls through to the generic <article>/<main>
  // patterns below), same reasoning as Stage/Times/LaVoce above: this site's
  // OWN <article> tags are the teaser cards that caused BRO-4155 in the first
  // place, so falling through to the PATTERNS loop on the raw, uncleaned HTML
  // risks grabbing exactly that contamination again instead of failing loud.
  if (host.includes('theatreweekly.com')) {
    const twText = extractTheatreWeeklyBody(html);
    return twText && twText.length >= 300 ? twText : null;
  }

  // theartsdesk.com: see extractArtsDeskBody. Null on failure (not the generic fallbacks, which saved the support banner).
  if (host.includes('theartsdesk.com')) {
    const adText = extractArtsDeskBody(html);
    return adText && adText.length >= 300 ? adText : null;
  }

  // theamerican.co.uk: see extractTheAmericanBody. A page without the marker falls through to the generic pass, but
  // an embed page whose markup holds no text is a failed extraction: the generic pass would save captions and a footer.
  if (/(?:^|\.)theamerican\.co\.uk$/.test(host)) {
    const taText = extractTheAmericanBody(html);
    if (taText) return taText;
    if (CALAMEO_PAGE_EMBED_RE.test(html)) return null;
  }

  // stagebuddy.com — review body lives in <div class="articleblock">, not any
  // of the common WordPress class names, and pages have no <article>/<main>
  // wrapper either — every review fell through to the noisy paragraph-density
  // last resort, which happens to work on template pages with no stray <p>
  // tags elsewhere but has no guardrail against picking up nav/sidebar prose on
  // a page that does (BRO-4155). Not added to DEDICATED_EXTRACTOR_HOSTS: a
  // miss here (e.g. an /event/ listing page with no review at all) should
  // still fall through to that existing paragraph-density fallback rather than
  // return null outright.
  if (host.includes('stagebuddy.com')) {
    const sbInner = extractBalancedDivByClass(html, 'articleblock');
    if (sbInner) {
      const sbText = stripHtml(sbInner);
      if (sbText.length >= 300) return sbText;
    }
  }

  // Daily Mail (BRO-6900). Not exclusive: a fetch whose markup lacks the
  // mol-para run (a proxy's reshaped copy) falls through to the fallbacks
  // below, which is what produced every stored DM body before this branch.
  if (host.includes('dailymail.')) {
    const dmText = extractDailyMailBody(html);
    if (dmText.length >= 300) return dmText;
  }

  // Zox News theme, detected by markup rather than host (any site on it has
  // the same auto-loaded-next-story bleed). See extractZoxNewsBody.
  const zoxText = extractZoxNewsBody(html);
  if (zoxText && zoxText.length >= 300) return zoxText;

  if (!isDedicatedHost && !PATTERNS.some(([h]) => h && host.includes(h))) {
    const bloxText = extractBloxBody(html);
    if (bloxText && bloxText.length >= 300) return bloxText;
  }

  let matchedDedicatedPattern = false;
  for (const [hostMatch, re, minLen] of PATTERNS) {
    if (hostMatch && !host.includes(hostMatch)) continue;
    if (hostMatch) matchedDedicatedPattern = true;
    if (typeof re === 'function') {
      const text = re(html);
      // A known body missing from the page must not fall back to promo chrome.
      return text && text.length >= minLen ? text : null;
    }
    // Generic fallbacks (hostMatch === null) pick the LARGEST match, not the
    // first — sidebar teaser cards on Next.js/SPA sites use <article> too, and
    // the first <article> on the page is often a teaser (Joe Turner 2026-04-26
    // NY Sun incident: 8 sidebar teasers shadowed the real story). For
    // host-specific patterns we trust the selector to be unique enough.
    //
    // BRO-4155: "largest" used to mean largest RAW HTML match, gated by minLen
    // on that same raw length. A JNews-theme related-post widget (theatreweekly.com
    // et al) wraps each teaser CARD in its own <article> — no <article> wraps the
    // real body at all — and a teaser's image/srcset/noscript markup alone clears
    // 300 raw chars while its stripped text is a two-line headline (~100-170
    // chars). That teaser then "won" here and the function returned immediately,
    // never reaching extractByCommonClass below, which would have found the real
    // <div class="entry-content">. Comparing/gating on STRIPPED text (like every
    // other fallback in this file already does) instead of raw markup fixes this
    // without touching the well-established per-outlet minLen convention below.
    //
    // Trade-off (ship-check adversarial review flagged this): this raises the
    // effective floor for a genuinely-short review caught ONLY by the generic
    // <article>/<main> fallback from ~100 stripped chars to minLen (300/500).
    // Deliberate, not incidental — extractByCommonClass and
    // extractByParagraphDensity below already require 300 stripped chars; the
    // old 100-char floor was this one path's own inconsistency, not a
    // calibrated design choice, and a lower floor is exactly what let a
    // 169-char teaser headline masquerade as a successful extraction here. A
    // review that's genuinely 100-299 chars with no other fallback finding it
    // now returns null (ingest treats <200 as a hard failure anyway, so the
    // 100-199 slice of that range was already unusable downstream).
    if (hostMatch == null) {
      // outletOnly: a caller with its own generic pass wants only what an
      // outlet-specific extractor found (BRO-7171 Stage 5).
      if (outletOnly) return null;
      const reGlobal = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
      let bestText = null;
      for (const m of html.matchAll(reGlobal)) {
        if (!m[1]) continue;
        // BRO-9899: WordPress puts its tag/category footer inside <article>; it is never review prose.
        const t = stripHtml(m[1].replace(WP_ENTRY_FOOTER_RE, ' '));
        if (t.length >= minLen && (!bestText || t.length > bestText.length)) bestText = t;
      }
      if (bestText) return bestText;
      continue;
    }
    const m = html.match(re);
    if (m && m[1] && m[1].length >= minLen) {
      const text = stripHtmlKeepParagraphs(m[1]);
      if (text.length >= 100) return text;
    }
  }

  // Nothing above matched — try the common-CMS-class and paragraph-density
  // fallbacks (BRO-203) before giving up, but ONLY for genuinely unknown
  // domains: no dedicated extractor branch (isDedicatedHost) and no matching
  // PATTERNS entry (matchedDedicatedPattern). Known outlets whose dedicated
  // extraction failed this fetch (WSJ paywall logout, a page-shape drift on
  // an outlet with a PATTERNS entry) must still return null here — same
  // "dead session mistaken for a successful recovery" risk the Stage/Times
  // unconditional-return fix above exists to prevent (ship-check task #919,
  // adversarial review 2026-08-14 caught this falling-through for WSJ).
  if (isDedicatedHost || matchedDedicatedPattern || outletOnly) return null;
  const commonClassText = extractByCommonClass(html);
  if (commonClassText) return commonClassText;
  const densityText = extractByParagraphDensity(html);
  if (densityText) return densityText;
  // Last resort (BRO-7884): only when the markup held no body at all.
  return extractArcFusionBody(html);
}

/**
 * Convenience: derive hostname from URL and call extractArticleText.
 */
function extractArticleTextFromUrl(html, url, criticHint) {
  return extractArticleText(html, effectiveHost(url), criticHint);
}

/**
 * The outlet host a hostname, full URL or Wayback URL points at, lowercased
 * without "www." (BRO-7171 Stage 5). Callers pass any of the three: the
 * collector passes the full URL, Wayback fetches arrive as
 * web.archive.org/web/<ts>/<original>. A full URL used to defeat the
 * host-anchored Deadline/THR test, and a Wayback URL hid every outlet
 * extractor behind "web.archive.org".
 */
function effectiveHost(urlOrHost) {
  let raw = String(urlOrHost || '').trim();
  const wb = raw.match(/^(?:https?:\/\/)?web\.archive\.org\/web\/[^/]+\/(.+)$/i);
  if (wb) raw = wb[1];
  let host = raw;
  if (/^[a-z]+:\/\//i.test(raw) || raw.includes('/')) {
    try { host = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`).hostname; } catch { /* keep raw */ }
  }
  return host.toLowerCase().replace(/^www\./, '');
}

// Hosts with an outlet-specific branch in extractArticleTextUnchecked (not a
// PATTERNS row). Kept beside that function; the test checks each branch host
// is listed here.
const OUTLET_BRANCH_HOSTS = [
  'talkinbroadway.com', 'wsj.com', 'variety.com', 'deadline.com', 'hollywoodreporter.com',
  'lavocedinewyork.com', 'nysun.com', 'broadwayworld.com', 'thestage.co.uk', 'thetimes.co.uk',
  'thetimes.com', 'newyorker.com', 'lightingandsoundamerica.com', 'curtainup.com',
  'theatreweekly.com', 'theartsdesk.com', 'stagebuddy.com', 'dailymail.', 'britishtheatre.com', 'frontmezzjunkies.com',
  'theamerican.co.uk',
];

/**
 * True when this file has an outlet-specific extractor for the host (a
 * dedicated branch or a host-keyed PATTERNS row), so a caller's generic
 * JSON-LD/paragraph pass should defer to it unless the generic pass holds
 * real prose the outlet extractor missed (BRO-7171 Stage 5: the collector
 * consulted these only for DEDICATED_EXTRACTOR_HOSTS, so Deadline, THR,
 * WhatsOnStage, TheaterMania, Vulture and ~25 more outlets were saved by the
 * generic pass with their share bars and related-story runs).
 */
function hasOutletExtractor(urlOrHost) {
  const host = effectiveHost(urlOrHost);
  if (!host) return false;
  // Domain-boundary match: "snub.news" is not Nub News, "notvariety.com" is
  // not Variety. A substring match sent unrelated sites to an outlet's
  // extractor and dropped their generic body.
  const owns = (d) => { const x = String(d || '').toLowerCase().replace(/^www\./, ''); return !!x && (host === x || host.endsWith(`.${x}`)); };
  if (OUTLET_BRANCH_HOSTS.some(owns)) return true;
  if (DEDICATED_EXTRACTOR_HOSTS.some(owns)) return true;
  return PATTERNS.some(([hostMatch]) => typeof hostMatch === 'string' && owns(hostMatch));
}

/** Normalize a raw date string to YYYY-MM-DD (or null). */
function normalizeDate(raw, url, opts) {
  if (!raw || typeof raw !== 'string') return null;
  // ISO 8601 with an explicit local offset (2026-05-27T21:00:00-04:00) or no time: take the date part
  // verbatim. A UTC stamp (Z / +00:00) is the UTC calendar date, which for an opening-night review posted
  // after ~8pm ET is the NEXT day (BRO-5499): convert to the publisher's timezone via local-date.js.
  if (/^\d{4}-\d{2}-\d{2}/.test(raw.trim())) {
    // Unparseable time part ("T2:00:00Z", "+00"): keep the old behaviour, the stamp's own date part.
    return publishedStampToLocalDate(raw, url, opts) || raw.trim().slice(0, 10);
  }
  // A written date ("June 19, 2026 11:15 AM") is the calendar date printed on the page. Read it
  // directly: new Date() parses it as machine-local time and toISOString() reports the UTC day, so
  // on a New York machine "April 19, 2026 11:25 PM" became 2026-04-20 (BRO-5674).
  const written = require('./html-publish-date').parseWrittenDate(raw);
  if (written) return written;
  const d = new Date(raw);
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return null;
}

/** Canonicalize a URL for loose equality: drop protocol/query/fragment/www, trailing slash, lowercase. */
function normalizeUrlForMatch(u) {
  if (!u || typeof u !== 'string') return null;
  return u
    .replace(/[#?].*$/, '')
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/+$/, '')
    .toLowerCase() || null;
}

/**
 * The page's own canonical URL, so JSON-LD entities can be matched against it.
 * Prefers an explicitly-passed fetch URL, then <link rel="canonical">, then og:url.
 */
function pageCanonicalUrl(html, url) {
  const fromLink = (html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i)
    || html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i) || [])[1];
  const fromOg = (html.match(/<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:url["']/i) || [])[1];
  return normalizeUrlForMatch(url) || normalizeUrlForMatch(fromLink) || normalizeUrlForMatch(fromOg);
}

const ARTICLE_LD_TYPES = new Set([
  'article', 'newsarticle', 'reportagenewsarticle', 'analysisnewsarticle',
  'reviewnewsarticle', 'review', 'blogposting', 'liveblogposting',
]);

/** True if a JSON-LD @type (string or array) names an article-like entity. */
function isArticleType(type) {
  const list = Array.isArray(type) ? type : [type];
  return list.some((t) => typeof t === 'string' && ARTICLE_LD_TYPES.has(t.toLowerCase()));
}

/** Recursively collect article-like entities (with a datePublished) from parsed JSON-LD. */
function collectArticleEntities(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const el of node) collectArticleEntities(el, out); return; }
  if (Array.isArray(node['@graph'])) collectArticleEntities(node['@graph'], out);
  if (isArticleType(node['@type']) && node.datePublished) out.push(node);
}

/** The URL(s) a JSON-LD entity claims to be the main entity of / located at. */
function entitySelfUrls(entity) {
  const urls = [];
  const push = (v) => { if (typeof v === 'string') urls.push(v); else if (v && typeof v === 'object') { if (typeof v['@id'] === 'string') urls.push(v['@id']); if (typeof v.url === 'string') urls.push(v.url); } };
  push(entity.mainEntityOfPage);
  push(entity.url);
  push(entity['@id']);
  return urls.map(normalizeUrlForMatch).filter(Boolean);
}

/**
 * BRO-8035: the exact instant a page says it was posted (ISO UTC), or null. Only the page's own metadata counts
 * (article:published_time, or the JSON-LD article that names this page), and only a stamp with a clock time and an
 * explicit offset: "2026-12-19", a midnight filler or an offset-less time cannot say how long ago it went up.
 * When the stamps disagree the EARLIEST wins, so a republished page never looks newer than it is.
 */
function extractPublishedAt(html, url, { nowMs = Date.now() } = {}) {
  if (!html || typeof html !== 'string') return null;
  const raws = [(html.match(/<meta[^>]+property=["']article:published_time["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']article:published_time["']/i) || [])[1]];
  const canonical = pageCanonicalUrl(html, url);
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const entities = [];
    try { collectArticleEntities(JSON.parse(m[1].trim()), entities); } catch { continue; }
    for (const e of entities) if (canonical && entitySelfUrls(e).includes(canonical)) raws.push(e.datePublished);
  }
  const instants = raws.filter((r) => typeof r === 'string')
    .map((r) => r.trim().match(/^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/))
    .filter((m) => m && !/^00:00(:00)?$/.test(m[1]))
    .map((m) => Date.parse(m[0].replace(/([+-]\d{2})(\d{2})$/, '$1:$2')))
    .filter((t) => Number.isFinite(t) && t <= nowMs);
  return instants.length ? new Date(Math.min(...instants)).toISOString() : null;
}

/**
 * Extract a review's publish date from page metadata, normalized to YYYY-MM-DD.
 * Priority (deliberately scoped to the MAIN article — see 2026-07-11 fix below):
 *   1. <meta property="article:published_time">  (OpenGraph — always page-level,
 *      never a related article; highest trust)
 *   2. JSON-LD: parse ALL ld+json blocks and prefer the article-like entity
 *      (NewsArticle/Review/Article/…) whose mainEntityOfPage/url/@id matches the
 *      page's own canonical URL. This is the fix for the related-article bug.
 *   3. First-match fallback (document-wide datePublished / <time datetime>) —
 *      ONLY when the document carries a single distinct candidate date, so an
 *      embedded related article's date can never win by document order.
 *   4. Visible <div class="publish-date"> (Theatrely/Webflow, no meta/time tag).
 *
 * Added 2026-05-28: ingest-review-from-url.js previously had NO page-date
 * extraction — it only used the --publish-date CLI arg, so every URL-ingested
 * review without an explicit date got publishDate:undefined (1minutecritic
 * HR + Maids incident). A missing publishDate fails-open through the
 * anticipatory-pre-opening gate and weakens temporal wrong-production detection.
 *
 * Scoped 2026-07-11: the old step 2/3 took the FIRST document-wide datePublished
 * / <time> match. Aggregator + outlet pages embed related-article JSON-LD, so
 * when og:published_time is absent that first match could be a DIFFERENT
 * article's date. Two safety systems consume this: the gap-audit production-
 * identity gate (a misdate marks a current article priorRun, permanently
 * blocking its URLs) and publishDate stamping feeding flag-wrong-production-by-
 * date (care-west-end-2026 false flag). `url` is the page's fetch URL when the
 * caller has it (self-derived from <link canonical>/og:url otherwise).
 *
 * strictMetadata accepts only page-level OpenGraph or canonical-matched article
 * JSON-LD. Use it for validation exceptions that must not trust fallback dates.
 * Returns YYYY-MM-DD string or null.
 */
function extractPublishDate(html, url, { strictMetadata = false } = {}) {
  if (!html || typeof html !== 'string') return null;
  // BRO-7565: the page's own local-offset stamps, so a UTC stamp lands on the day the page prints.
  let stamps = null;
  const twins = { get twins() { return stamps || (stamps = pageOffsetStamps(html)); } }; // lazy: only a UTC stamp needs it

  // 1. OpenGraph published_time — page-level, never a related article.
  const og = normalizeDate((html.match(/<meta[^>]+property=["']article:published_time["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']article:published_time["']/i) || [])[1], url, twins);
  if (og) return og;

  // 2. JSON-LD scoped to the main article by canonical-URL match.
  const canonical = pageCanonicalUrl(html, url);
  const entities = [];
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let parsed;
    try { parsed = JSON.parse(m[1].trim()); } catch { continue; }
    collectArticleEntities(parsed, entities);
  }
  if (entities.length) {
    if (canonical) {
      const main = entities.find((e) => entitySelfUrls(e).includes(canonical));
      if (main) { const d = normalizeDate(main.datePublished, url, twins); if (d) return d; }
    }
    if (strictMetadata) return null;
    // No canonical, or no entity self-identifies with it: only trust JSON-LD when
    // every article entity agrees on one date (an unambiguous single-article page).
    const ldDates = [...new Set(entities.map((e) => normalizeDate(e.datePublished, url, twins)).filter(Boolean))];
    if (ldDates.length === 1) return ldDates[0];
  }

  if (strictMetadata) return null;

  // 3. First-match fallback — safe only when the document has ONE distinct date.
  const rawDates = [];
  for (const re of [/["']datePublished["']\s*:\s*["']([^"']+)["']/g, /<time[^>]+datetime=["']([^"']+)["']/gi]) {
    for (const m of html.matchAll(re)) { const d = normalizeDate(m[1], url, twins); if (d) rawDates.push(d); }
  }
  const distinct = [...new Set(rawDates)];
  if (distinct.length === 1) return distinct[0];

  // 4. Theatrely (Webflow) exposes no date meta/time/JSON-LD — only a visible
  // <div class="publish-date">June 19, 2026 11:15 AM</div>. Inherently single.
  const divDate = normalizeDate((html.match(/<div[^>]+class=["'][^"']*publish-date[^"']*["'][^>]*>([^<]+)</i) || [])[1], url, twins);
  if (divDate) return divDate;

  // 5. BRO-6716: WordPress single posts with no meta/JSON-LD (Crooked Marquee). The
  // <body> names the post (postid-N); read the published <time> inside THAT
  // <article id="post-N">, never a sidebar/related-post card's.
  const postId = (html.match(/<body[^>]+class=["'][^"']*\bpostid-(\d+)\b/i) || [])[1];
  if (postId) {
    const start = html.search(new RegExp(`<article[^>]+id=["']post-${postId}["']`, 'i'));
    if (start >= 0) {
      const end = html.indexOf('</article>', start);
      const block = html.slice(start, end > start ? end : start + 20000);
      const t = block.match(/<time[^>]+class=["'][^"']*\bpublished\b[^"']*["'][^>]+datetime=["']([^"']+)["']/i)
        || block.match(/<time[^>]+datetime=["']([^"']+)["'][^>]+class=["'][^"']*\bpublished\b/i);
      const wp = t && normalizeDate(t[1], url, twins);
      if (wp) return wp;
    }
  }

  // 6. BRO-6716: Blogger item pages (The Interested Bystander) print the post date
  // only as <h2 class='date-header'>. Trusted only when the page has exactly one.
  const headers = [...html.matchAll(/<h2[^>]+class=["']date-header["'][^>]*>([\s\S]{0,200}?)<\/h2>/gi)];
  if (headers.length === 1) {
    const bd = normalizeDate(headers[0][1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), url, twins);
    if (bd) return bd;
  }

  // 7. BRO-8321: The Arts Desk (Drupal rebuild) has no meta, JSON-LD or <time>; the date is
  // printed once, inside <div class='author_date'>...<span class='created'>Wednesday, 25 November 2026</span>.
  // Without it every Arts Desk review lands undated, and the date guards (which key on
  // publishDate) cannot tell a 2022 review of an annual show from this year's.
  const adBlocks = !/^https?:\/\/(?:www\.)?theartsdesk\.com\//i.test(String(url || '')) ? [] : [...html.matchAll(/<div[^>]+class=["']author_date["'][^>]*>([\s\S]{0,600}?)<\/div>/gi)];
  if (adBlocks.length === 1) {
    const created = (adBlocks[0][1].match(/<span[^>]+class=["']created["'][^>]*>([^<]+)</i) || [])[1];
    const ad = normalizeDate(created && created.replace(/^[A-Za-z]+,\s*/, '').trim(), url, twins);
    if (ad) return ad;
  }

  // 8. BRO-8710: Talkin' Broadway regional pages sign reviews with no date ("Review by Karen Topham",
  // BRO-7262) and carry no meta, JSON-LD or <time>. The page's single <title> ends with the review's
  // date, the same "M/D/YY" the TB index links print: `Talkin' Broadway Regional - "Show" - 12/8/26`.
  // Without it every TB regional ingest landed undated.
  const tbDate = talkinBroadwayTitleDate(html, url);
  if (tbDate) return tbDate;

  return null;
}

/** BRO-8710: the date at the end of a Talkin' Broadway page's one <title>, as YYYY-MM-DD; null otherwise. */
function talkinBroadwayTitleDate(html, url) {
  if (!/^https?:\/\/(?:www\.)?talkinbroadway\.com\//i.test(String(url || ''))) return null;
  // Listing pages (/page/ob/index.html shows whatever TB ran last, BRO-4437) date no one review.
  if (/\/(?:index|past|archive)\.html?(?:[?#].*)?$/i.test(String(url))) return null;
  const titles = [...String(html || '').matchAll(/<title[^>]*>([^<]*)<\/title>/gi)];
  if (titles.length !== 1) return null;
  // A "Past Reviews" page stacks several runs' reviews under one URL (task #1887); its title date is
  // the newest run's, so it dates none of the older ones. Single-review pages only.
  if ((String(html).replace(/<[^>]*>/g, ' ').match(/\bReview by\b/g) || []).length > 1) return null;
  // A live <title> may carry the quotes as entities (&quot; &#34; &#8220; &ldquo;).
  const titleText = titles[0][1]
    .replace(/&(?:quot|#0*34|#x0*22);/gi, '"')
    .replace(/&(?:ldquo|rdquo|#0*8220|#0*8221|#x0*201[cd]);/gi, '"')
    .replace(/&amp;/gi, '&');
  const m = titleText.replace(/\s+/g, ' ').trim().match(/["“][^"”]{2,160}["”]\s*-\s*(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (!m) return null;
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const date = `${y}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) return null;
  if (date < '2000-01-01' || date > new Date(Date.now() + 86400000).toISOString().slice(0, 10)) return null;
  // The title's year can be a typo: "2/28/22" over "Theatre Review by James Wilson - February 28, 2023"
  // (The Seagull/Woodstock, NY, BRO-9295). The byline's own year wins when it names the same day.
  const by = String(html).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ')
    .match(/\bReview by [^\d]{3,60}?[-–—] ?([A-Z][a-z]+ \d{1,2}, 20\d\d)\b/);
  const byMs = by ? Date.parse(`${by[1]} UTC`) : NaN;
  const printed = Number.isFinite(byMs) ? new Date(byMs).toISOString().slice(0, 10) : null;
  return printed && printed.slice(5) === date.slice(5) && byMs <= Date.now() + 86400000 ? printed : date;
}

function extractWsjNextData(html) {
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  let nextData;
  try { nextData = JSON.parse(m[1]); } catch { return null; }
  const articleData = nextData?.props?.pageProps?.articleData;
  const flattenedBody = articleData?.flattenedBody;
  if (!Array.isArray(flattenedBody)) return null;

  const extractNode = (node) => {
    if (typeof node === 'string') return node;
    if (node && node.content) return node.content.map(extractNode).join('');
    if (node && node.text) return node.text;
    return '';
  };

  let text = '';
  for (const item of flattenedBody) {
    if (item && item.content) {
      const paragraph = item.content.map(extractNode).join('');
      if (paragraph.trim()) text += paragraph.trim() + '\n\n';
    }
  }
  return text.trim() || null;
}

/** True when `urlOrHost` belongs to a DEDICATED_EXTRACTOR_HOSTS outlet (BRO-3499). */
function isDedicatedExtractorHost(urlOrHost) {
  const h = String(urlOrHost || '').toLowerCase();
  return DEDICATED_EXTRACTOR_HOSTS.some((d) => h.includes(d));
}

// Hosts whose dedicated extractor is authoritative: callers keep its text even when the generic pass is longer
// (theartsdesk's generic pass is longer only because it keeps the support banner, BRO-7061).
function isExclusiveExtractorHost(urlOrHost) {
  const raw = String(urlOrHost || '').trim();
  let h = raw;
  try { h = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`).hostname; } catch { /* keep raw */ }
  return /(?:^|\.)(?:theartsdesk\.com|weekendnotes\.com|weekendnotes\.co\.uk|frontmezzjunkies\.com)$/i.test(h);
}

// Hosts where a body the outlet extractor FOUND always beats the collector's generic pass, whose extra text is captions and
// the copyright footer (BRO-10453). An embed page with no body found is a failed fetch there too, never those captions.
// Unlike an exclusive host, a miss on any other page still leaves the generic text.
function outletResultIsFinal(urlOrHost, html, outletBody) {
  const host = effectiveHost(urlOrHost);
  // British Theatre: the generic pass adds cards for other reviews, which read as extra prose and won (BRO-10544).
  if (/(?:^|\.)britishtheatre\.com$/.test(host)) return !!outletBody;
  return /(?:^|\.)theamerican\.co\.uk$/.test(host) && (!!outletBody || CALAMEO_PAGE_EMBED_RE.test(html || ''));
}

module.exports = { outletResultIsFinal, extractAllBalancedDivsByClass, hasOutletExtractor, effectiveHost, OUTLET_BRANCH_HOSTS, isExclusiveExtractorHost, isDedicatedExtractorHost, extractArticleText, extractStandfirst, extractArticleTextFromUrl, extractPublishDate, extractPublishedAt, stripHtml, stripHtmlKeepParagraphs, stripTags, stripImgTags, extractLsaByline, extractZoxNewsBody, extractVarietyBody, extractNubNewsBody, extractWeekendNotesBody, extractLondonTheatreBody, extractArtsDeskBody, extractToledoBladeBody, extractCurtainUpBody, extractDailyMailBody, dailyMailVerdictValues, extractArcFusionBody, extractStageBody, extractBritishTheatreBody, extractTheAmericanBody };
