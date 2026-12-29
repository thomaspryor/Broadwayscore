'use strict';

/**
 * Read a review's publish date from its own article page HTML. Pure, no I/O.
 *
 * One copy for every caller (collect-review-texts.js, backfill-review-dates.js,
 * backfill-network-tier-dates.js). Each used to carry its own copy, and only
 * one of them knew The Stage's dateline (BRO-5674).
 *
 * Order, most to least reliable:
 *   1. JSON-LD datePublished / dateCreated (also nested @graph)
 *   2. meta tags (article:published_time, itemprop=datePublished, parsely, ...)
 *   3. <time datetime>, preferring one marked as the publish date
 *   4. outlet datelines without metadata (The Stage)
 *   5. the visible dateline: an element whose class/id/itemprop names a
 *      publish date ("publish-date", "entry-date", "posted-on", "byline", ...),
 *      then a "Month D, YYYY h:mm AM" stamp, then a "Month D, YYYY" right after
 *      a "By <name>" byline.
 *
 * Step 5 was missing. Theatrely (Webflow) prints only
 * `<div class="publish-date">October 19, 2026 12:00 AM</div>`, so its reviews
 * got no page date and kept whatever an aggregator or a body-text regex had
 * put there: Other Desert Cities (2026), stored 2026-10-16, page dated
 * 2026-10-19. Related-post teasers further down the same page carry
 * "By <name> on October 16, 2026", which is why the byline rule takes the
 * FIRST match and the classed element is tried before it.
 */

const { localizeIsoStamp, pageOffsetStamps } = require('./local-date');
const { maxPlausibleYear } = require('./date-utils');

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?';
// "October 19, 2026" / "Oct. 19 2026" / "19 October 2026" (UK)
const MDY = new RegExp(`\\b(${MONTH_RE})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'i');
const DMY = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_RE}),?\\s+(\\d{4})\\b`, 'i');
const MDY_WITH_TIME = new RegExp(`\\b(${MONTH_RE})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})(?:\\s+at)?\\s+\\d{1,2}:\\d{2}\\s*[AP]\\.?M\\.?`, 'i');

/**
 * Pure (BRO-7565): Arc/Next pages print the UTC clock in the visible dateline ("December 10, 2026 at 2:16 AM")
 * and carry the same instant as an ISO Z stamp. When the page itself holds that matching Z stamp, the local
 * calendar day of THAT instant (publisher timezone, DST aware, local-date.js) is the publish day. The URL is only
 * the timezone hint; it is never read for a date. Returns the corrected day, or null when the page has no matching stamp.
 */
function utcShiftedDatelineDay(d, stamp, html, pageUrl) {
  const t = String(stamp || '').match(/(\d{1,2}):(\d{2})\s*([AP])/i);
  if (!t || !/^\d{4}-\d{2}-\d{2}$/.test(String(d)) || typeof html !== 'string') return null;
  const hh = String((+t[1] % 12) + (/p/i.test(t[3]) ? 12 : 0)).padStart(2, '0');
  const m = html.match(new RegExp(`${d}T${hh}:${t[2]}:\\d{2}(?:\\.\\d+)?Z`));
  if (!m) return null;
  const local = require('./local-date').publishedStampToLocalDate(m[0], pageUrl);
  return local && local < d ? local : null;
}

function monthIndex(name) {
  const k = String(name || '').toLowerCase().replace(/\./g, '').slice(0, 3);
  return MONTHS.findIndex(m => m.startsWith(k));
}

function ymd(year, monthIdx, day) {
  const y = Number(year), m = monthIdx + 1, d = Number(day);
  if (!(y >= 1970 && y <= maxPlausibleYear({ atLeast: 2030 }))) return null;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null; // Feb 30
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** A written-out date in a short string ("October 19, 2026 12:00 AM", "19 October 2026") as YYYY-MM-DD, or null. */
function parseWrittenDate(text) {
  const s = String(text || '');
  const a = s.match(MDY);
  const b = s.match(DMY);
  // Take whichever starts first in the string.
  if (a && (!b || a.index <= b.index)) return ymd(a[3], monthIndex(a[1]), a[2]);
  if (b) return ymd(b[3], monthIndex(b[2]), b[1]);
  return null;
}

/**
 * Normalize a date string from page metadata to YYYY-MM-DD. ISO date parts are
 * read directly (no timezone shift), except a UTC stamp, which is moved to the
 * publisher's local date first (BRO-5499, local-date.js).
 */
function normalizeExtractedDate(dateStr, pageUrl, opts) {
  if (!dateStr || typeof dateStr !== 'string') return null;
  dateStr = localizeIsoStamp(dateStr, pageUrl, opts);
  try {
    const iso = dateStr.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (iso) return ymd(iso[1], Number(iso[2]) - 1, iso[3]);
    const written = parseWrittenDate(dateStr);
    if (written) return written;
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return null;
    return ymd(d.getFullYear(), d.getMonth(), d.getDate());
  } catch (e) {
    return null;
  }
}

function jsonLdItems(data, out = []) {
  if (!data || typeof data !== 'object') return out;
  if (Array.isArray(data)) { for (const x of data) jsonLdItems(x, out); return out; }
  out.push(data);
  if (Array.isArray(data['@graph'])) jsonLdItems(data['@graph'], out);
  return out;
}

function fromJsonLd(html, pageUrl, opts) {
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    let data;
    try { data = JSON.parse(m[1].trim()); } catch (e) { continue; }
    for (const item of jsonLdItems(data)) {
      const date = item.datePublished || item.dateCreated;
      if (typeof date === 'string') {
        const n = normalizeExtractedDate(date, pageUrl, opts);
        if (n) return n;
      }
    }
  }
  return null;
}

const META_PATTERNS = [
  /<meta[^>]*property=["']article:published_time["'][^>]*content=["']([^"']+)["']/i,
  /<meta[^>]*content=["']([^"']+)["'][^>]*property=["']article:published_time["']/i,
  /<meta[^>]*property=["']og:article:published_time["'][^>]*content=["']([^"']+)["']/i,
  /<meta[^>]*itemprop=["']datePublished["'][^>]*content=["']([^"']+)["']/i,
  /<meta[^>]*content=["']([^"']+)["'][^>]*itemprop=["']datePublished["']/i,
  /<meta[^>]*name=["'](?:parsely-pub-date|pubdate|publish-date|publishdate|sailthru\.date|article\.published)["'][^>]*content=["']([^"']+)["']/i,
  /<meta[^>]*name=["']date["'][^>]*content=["']([^"']+)["']/i,
  /<meta[^>]*name=["']DC\.date\.issued["'][^>]*content=["']([^"']+)["']/i,
];

function fromMeta(html, pageUrl, opts) {
  for (const re of META_PATTERNS) {
    const m = html.match(re);
    if (m && m[1]) {
      const n = normalizeExtractedDate(m[1], pageUrl, opts);
      if (n) return n;
    }
  }
  return null;
}

const PUBLISH_MARK = /(publish|pub-?date|post-?date|posted|entry-date|article-date|date-published|datePublished|dateline)/i;

function fromTimeElement(html, pageUrl, opts) {
  const tags = html.match(/<time\b[^>]*\bdatetime=["'][^"']+["'][^>]*>/gi) || [];
  if (!tags.length) return null;
  // A <time> marked as the publish date wins over the first <time> on the page
  // (which can be a header clock or an "updated" stamp).
  const marked = tags.find(t => PUBLISH_MARK.test(t.replace(/datetime=["'][^"']*["']/i, '')));
  for (const t of marked ? [marked, ...tags] : tags) {
    const v = t.match(/datetime=["']([^"']+)["']/i);
    const n = v && normalizeExtractedDate(v[1], pageUrl, opts);
    if (n) return n;
  }
  return null;
}

function fromOutletDateline(html, pageUrl) {
  // BRO-9312: two outlets that print the day only in their own numeric stamp.
  const host = (String(pageUrl || '').match(/^https?:\/\/(?:www\.)?([^/]+)/i) || [])[1];
  if (/^4columns\.org$/i.test(host || '')) {
    // <div class="column-date"><a href="/?date=2026-06-05">06.05.26</a>: the issue day, from the page's own archive link.
    const issue = html.match(/class=["']column-date["'][^>]*>\s*<a\b[^>]*\bhref=["'][^"']*[?&]date=(\d{4})-(\d{2})-(\d{2})["']/i);
    return issue ? ymd(issue[1], Number(issue[2]) - 1, issue[3]) : null;
  }
  if (/^weekendnotes\.(?:co\.uk|com)$/i.test(host || '')) {
    // ">338543 - 2026-10-31 10:07:38<": article number and the time it was created. Exactly one, or null.
    const made = [...html.matchAll(/>\s*\d{5,7} - (\d{4})-(\d{2})-(\d{2}) \d{2}:\d{2}:\d{2}\s*</g)];
    return made.length === 1 ? ymd(made[0][1], Number(made[0][2]) - 1, made[0][3]) : null;
  }
  // The Stage (thestage.co.uk): <span class="aos-ArticleDate...">Dec 1, 2025</span>
  const stage = html.match(/aos-ArticleDate[^>]*>((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\s+\d{1,2},\s*\d{4})/i);
  return stage ? parseWrittenDate(stage[1]) : null;
}

/** Elements whose dates are never the article's: comment threads, related-post teasers, sidebars. ("widget" is not here: Blogger wraps the post itself in class="widget Blog".) */
const NON_ARTICLE_NAME = /(?:comment|related|recommend|teaser|more-stories|read-next|sidebar|(?:recent|latest|popular)[-_]?(?:post|entr|article|stor|news|review)|widget_(?:recent|rpwe))/i;
/** "category-latest-news", "tag-recent-reviews": the post's own taxonomy (WordPress), not what the element is. */
const TAXONOMY_TOKEN = /^(?:category|tag)-/i;
function isNonArticleBlock(attrs) {
  return [...attrs.matchAll(/\b(?:class|id)=["']([^"']*)["']/gi)]
    .some((m) => m[1].split(/\s+/).some((t) => !TAXONOMY_TOKEN.test(t) && NON_ARTICLE_NAME.test(t)));
}
/** A site header (its "today" date is the fetch date). An article's own <header class="entry-header"> is kept. */
const SITE_HEADER = /<header\b(?=[^>]*(?:role=["']banner["']|(?:class|id)=["'][^"']*(?:site|masthead|global|top-?bar|navbar|page-header)[^"']*["']))[^>]*>[\s\S]*?<\/header>/gi;

/** Remove every isNonArticleBlock element (and its content). Balanced on the tag name. */
function stripBlocks(html) {
  const firstArticle = html.search(/<article\b/i);
  const open = /<([a-z][a-z0-9]*)\b([^>]*)>/gi;
  let out = '';
  let pos = 0;
  let m;
  while ((m = open.exec(html)) !== null) {
    if (!isNonArticleBlock(m[2] || '')) continue;
    const tag = m[1].toLowerCase();
    // <body class="... one-sidebar"> describes the layout; removing it emptied the whole page (Drupal, BRO-9312).
    // Same for <main> and the page's first <article>; a later <article class="related-post"> is a teaser card.
    if (tag === 'html' || tag === 'body' || tag === 'main' || m.index === firstArticle) continue;
    if (/\/\s*$/.test(m[2] || '')) continue; // self-closing
    const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    re.lastIndex = m.index + m[0].length;
    let depth = 1, end = html.length, t;
    while ((t = re.exec(html)) !== null) {
      depth += t[1] ? -1 : 1;
      if (depth === 0) { end = t.index + t[0].length; break; }
    }
    out += html.slice(pos, m.index) + ' ';
    pos = end;
    open.lastIndex = end;
  }
  return out + html.slice(pos);
}

/**
 * The part of the page that is the article: scripts, styles, HTML comments,
 * nav/footer/aside, the site header, comment threads and related-post teasers
 * removed; then, when the page has an <article>, only that.
 */
function articleHtml(html) {
  let h = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, ' ')
    // Drupal prints the post's own dateline in a <footer><p class="submitted"> (BRO-9312).
    .replace(/<(nav|footer|aside)\b[\s\S]*?<\/\1>/gi, (b) => (/^<footer\b[^>]*>\s*<p\s+class=["']submitted["']/i.test(b) ? b : ' '))
    .replace(SITE_HEADER, ' ');
  h = stripBlocks(h);
  // A page without <article> keeps everything left, minus a leading top-level
  // <header> (Webflow/static sites put the site banner there).
  const start = h.search(/<article\b/i);
  if (start >= 0) {
    const end = h.lastIndexOf('</article>');
    if (end > start) h = h.slice(start, end);
  } else {
    h = h.replace(/^([\s\S]*?<body\b[^>]*>\s*)<header\b[\s\S]*?<\/header>/i, '$1 ');
  }
  return h;
}

function stripTags(s) {
  return s.replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#8217;|&rsquo;/gi, "'")
    .replace(/&ndash;|&#8211;|&#x2013;/gi, '–')
    .replace(/&mdash;|&#8212;|&#x2014;/gi, '—')
    .replace(/&#x(?:a0|2009|202f);|&#(?:8201|8239);|&(?:thin|en|em)sp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// class / id / itemprop values that mark a dateline element.
const DATELINE_ATTR = /\b(?:class|id|itemprop)=["']([^"']*)["']/gi;
const DATELINE_NAME = /(publish|submitted|pub-?date|post-?date|posted|entry-date|article-date|date-published|datepublished|dateline|byline|post-meta|entry-meta|article-meta|meta-date|(?:^|[\s_-])date(?:$|[\s_-]))/i;
// Named date elements that are not the publish date (fetch date, show dates, edits, print edition).
const NOT_PUBLISH_NAME = /(current|today|clock|update|modif|edited|print|comment|event|show-?date|opening|closing|preview|performance|(?:^|[\s_-])run|schedule|booking|(?:^|[\s_-])(?:start|end)[-_]?date)/i;
// A date preceded by one of these words is not the publish date.
const NOT_PUBLISH_PREFIX = /\b(updated|modified|edited|revised|print|opening|opens|opened|closing|closes|closed|previews?|through|until|runs?|playing|performances?|comments?|replied)\b(?:\W+[a-z]{1,10}){0,3}\W*$/i;

const ANY_DATE = new RegExp(`(?:${MONTH_RE})\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTH_RE}),?\\s+\\d{4}`, 'gi');

const WRITTEN_DATE = `(?:${MONTH_RE})\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTH_RE}),?\\s+\\d{4}`;
// BRO-9312: the author's profile link, then the date with nothing else between: "<a href="/author/x">X</a> on
// November 24, 2026" (SF Classical Voice), "</a></li><li>November 3, 2026" (Adrian Dimanlig), "Posted by
// <a href=".../user/x/">Across the Arts</a> on October 4, 2026". Tried after the "By <Name>" byline.
const RUN_END = `(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\\s+)?(?:\\d{1,2}(?:st|nd|rd|th)?\\s+)?${MONTH_RE}(?![a-z])`;
const RUN_TO_DATE = new RegExp(`^\\s*,?\\s*(?:to|until|till|through|thru|[–—-])\\s*${RUN_END}`, 'i');
const RUN_WORD = /^\s*,?\s*(?:to|until|till|through|thru)\b/; // lower case: "To say that..." opens an article
/** "10 December 2026 to 3 January 2027": is this date the first day of a run? `after` is what follows it, HTML or text. */
function runFollows(after) {
  const t = stripTags(String(after).slice(0, 300).replace(/<[^>]*$/, ''));
  return RUN_WORD.test(t) || RUN_TO_DATE.test(t);
}
const authorLinkDate = (sections) => new RegExp(`<a\\b[^>]*\\bhref=["'][^"']*/(?:${sections})/[^"']+["'][^>]*>[^<]{1,80}</a>\\s*(?:</?(?:li|span|div|p)\\b[^>]*>\\s*){0,4}(?:on|[|•·,–—-])?\\s*(?:<(?:li|span)\\b[^>]*>\\s*)?(${WRITTEN_DATE})`, 'gi');
const AUTHOR_LINK_DATE = authorLinkDate('authors?|contributors?');
// "/user/" is Across the Arts only: elsewhere it is as likely a commenter's profile.
const ACROSS_THE_ARTS_DATE = authorLinkDate('user');
const ACROSS_THE_ARTS_URL = /^https?:\/\/(?:www\.)?acrossthearts\.co\.uk\//i;
/** The dateline sits this close under the headline; teaser cards further down the page repeat the shape. */
const HEADLINE_REACH = 600;

const LSA_URL = /^https?:\/\/(?:www\.)?lightingandsoundamerica\.com\//i;
const RUN_WORD_AGAINST = /\b(?:until|through|from|runs?|opens?|closes?)\s*:?\s*$/i;
const BLOCK_TAG = /<\/?(?:p|div|td|tr|table|li|ul|ol|h[1-6]|hr|section|article|main|blockquote)\b[^>]*>/i;

/** First written date in text whose preceding words do not mark it as an edit/print/show date. */
function firstPublishDateIn(text) {
  ANY_DATE.lastIndex = 0;
  let m;
  while ((m = ANY_DATE.exec(text)) !== null) {
    if (NOT_PUBLISH_PREFIX.test(text.slice(Math.max(0, m.index - 50), m.index))) continue;
    if (runFollows(text.slice(ANY_DATE.lastIndex))) { if (!ANY_DATE.exec(text)) break; continue; } // neither end of a run
    const d = parseWrittenDate(m[0]);
    if (d) return d;
  }
  return null;
}

function fromVisibleDateline(html, pageUrl) {
  const body = articleHtml(html);

  // 5a. An element named as a dateline whose own text holds a written date.
  const openTag = /<([a-z][a-z0-9]*)\b([^>]*)>/gi;
  let m;
  while ((m = openTag.exec(body)) !== null) {
    const attrs = m[2];
    if (!attrs) continue;
    let named = false;
    let excluded = false;
    let a;
    DATELINE_ATTR.lastIndex = 0;
    while ((a = DATELINE_ATTR.exec(attrs)) !== null) {
      if (NOT_PUBLISH_NAME.test(a[1])) { excluded = true; break; }
      if (DATELINE_NAME.test(a[1])) named = true;
    }
    if (!named || excluded) continue;
    // Text up to the element's close (bounded; enough for "By X | October 19, 2026").
    const after = body.slice(m.index + m[0].length, m.index + m[0].length + 400);
    const close = after.search(new RegExp(`</${m[1]}>`, 'i'));
    const inner = stripTags(close >= 0 ? after.slice(0, close) : after.slice(0, 200));
    if (inner.length > 160) continue; // a container, not a dateline
    // <span class="date">10 December 2026</span> to <span class="date">3 January 2027</span>: a run split over
    // elements. Neither end is the publish date, so go on after the end date.
    ANY_DATE.lastIndex = 0; // matchAll starts at the shared regex's lastIndex
    const last = [...inner.matchAll(ANY_DATE)].pop();
    if (last && close >= 0) {
      const closeAt = m.index + m[0].length + close;
      if (runFollows(`${inner.slice(last.index + last[0].length)} ${body.slice(closeAt, closeAt + 300)}`)) {
        ANY_DATE.lastIndex = closeAt;
        if (ANY_DATE.exec(body)) openTag.lastIndex = ANY_DATE.lastIndex;
        continue;
      }
    }
    // Drupal's <p class="submitted">Mon, 10/26/2026 - 5:50pm by X</p> (Spotlight on Lake, BRO-9312).
    const stamp = require('./printed-dateline').printedDateline(inner);
    const d = (stamp && stamp.date) || firstPublishDateIn(inner);
    if (d) return { date: d, method: 'html-dateline-element' };
  }

  const text = stripTags(body);
  const labelled = (idx) => NOT_PUBLISH_PREFIX.test(text.slice(Math.max(0, idx - 50), idx));

  // 5b. A date with a clock time is a publish stamp, not a run date
  // (unless labelled Updated/Modified/print).
  const timedRe = new RegExp(MDY_WITH_TIME.source, 'gi');
  let timed;
  while ((timed = timedRe.exec(text)) !== null) {
    if (labelled(timed.index)) continue;
    if (runFollows(text.slice(timedRe.lastIndex))) { if (!timedRe.exec(text)) break; continue; } // neither end of a run
    const d = ymd(timed[3], monthIndex(timed[1]), timed[2]);
    // BRO-7565: a UTC-rendered dateline is converted to the publisher's local day via the page's own Z stamp.
    const shifted = d ? utcShiftedDatelineDay(d, timed[0], html, pageUrl) : null;
    if (shifted) return { date: shifted, method: 'html-dateline-utc-shift' };
    if (d) return { date: d, method: 'html-dateline-timestamp' };
  }

  // 5c. "By <Name> [on|,|•|-|\|] October 19, 2026" (first byline in the article).
  const byline = new RegExp(`\\bBy\\s+[A-Z][\\w.'’-]*(?:\\s+[A-Z][\\w.'’-]*){0,3}\\s*(?:on|,|\\||•|·|-|–|—|/)?\\s*(?:Published:?\\s*|Posted:?\\s*)?((?:${MONTH_RE})\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTH_RE}),?\\s+\\d{4})`);
  const by = text.match(byline);
  if (by && !runFollows(text.slice(by.index + by[0].length))) {
    const d = parseWrittenDate(by[1]);
    if (d) return { date: d, method: 'html-dateline-byline' };
  }
  // 5c-2. "REVIEWED BY SAM JORDAN · 10 DECEMBER 2026" (This Is All Things, BRO-9312). The separator is required.
  const reviewed = text.match(new RegExp(`\\bReviewed by:?\\s+[a-z][\\w.'’-]*(?:\\s+[a-z][\\w.'’-]*){0,3}\\s*[·•|,–—-]\\s*(${WRITTEN_DATE})`, 'i'));
  if (reviewed && !runFollows(text.slice(reviewed.index + reviewed[0].length))) {
    const d = parseWrittenDate(reviewed[1]);
    if (d) return { date: d, method: 'html-dateline-byline' };
  }
  // 5c-3. The author's profile link followed directly by the date: the only pair right under the headline (read
  // from the whole page, SFCV prints its headline above <article>). The headline is the page's one <h1>, or its one
  // entry-title when that <h1> is the site's name (Adrian Dimanlig). A pair anywhere else is a teaser or a commenter.
  const page = stripBlocks(html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, ' '));
  const h1s = [...page.matchAll(/<h1\b([^>]*)>[\s\S]*?<\/h1>/gi)];
  const heads = h1s.length === 1 && /\b(?:id|class)=["'][^"']*\bsite-title\b/i.test(h1s[0][1])
    ? [...page.matchAll(/<(h[12])\b[^>]*\bclass=["'][^"']*\bentry-title\b[^>]*>[\s\S]*?<\/\1>/gi)] : h1s;
  const headEnd = heads.length === 1 ? heads[0].index + heads[0][0].length : -1;
  const under = headEnd >= 0 ? page.slice(headEnd, headEnd + HEADLINE_REACH) : '';
  const linkDate = ACROSS_THE_ARTS_URL.test(String(pageUrl || '')) ? ACROSS_THE_ARTS_DATE : AUTHOR_LINK_DATE;
  const underPairs = [...under.matchAll(linkDate)];
  const pair = underPairs.length === 1 ? underPairs[0] : null;
  if (pair && !runFollows(under.slice(pair.index + pair[0].length))) {
    const d = parseWrittenDate(pair[1]);
    if (d) return { date: d, method: 'html-dateline-author-link' };
  }
  // 5d. "Published October 19, 2026" / "Posted on October 19, 2026" / "Review date: 18 Dec 2026" (Chortle).
  const label = new RegExp(`\\b(?:Published|Posted|Review date)(?:\\s+on)?:?\\s+((?:${MONTH_RE})\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTH_RE}),?\\s+\\d{4})`, 'i');
  const lab = text.match(label);
  if (lab && !runFollows(text.slice(lab.index + lab[0].length))) {
    const d = parseWrittenDate(lab[1]);
    if (d) return { date: d, method: 'html-dateline-label' };
  }
  // 5e. A sign-off "--David Barbour (6 May 2026)" (Lighting & Sound America
  // prints the date only there). Only when the page has exactly one.
  const signoff = new RegExp(`(?:--|—|–)\\s*[A-Z][\\w.'’-]*(?:\\s+[A-Z][\\w.'’-]*){0,3}\\s*\\(((?:${MONTH_RE})\\s+\\d{1,2},?\\s+\\d{4}|\\d{1,2}\\s+(?:${MONTH_RE}),?\\s+\\d{4})\\)`, 'g');
  const signs = text.match(signoff) || [];
  if (signs.length === 1) {
    const d = parseWrittenDate(signs[0]);
    if (d) return { date: d, method: 'html-dateline-signoff' };
  }
  // 5f. An element whose whole text is "(8 June 2026)": the same LSA stamp when the critic's
  // name sits in another element (BRO-9312). Only when the page has exactly one.
  const alone = new RegExp(`>\\s*\\(((?:${MONTH_RE})\\s+\\d{1,2},?\\s+\\d{4}|\\d{1,2}\\s+(?:${MONTH_RE}),?\\s+\\d{4})\\)\\s*<`, 'gi');
  // Lighting & Sound America only: elsewhere a lone "(8 June 2027)" is as likely an extension or run date.
  const stamps = LSA_URL.test(String(pageUrl || '')) ? [...body.matchAll(alone)] : [];
  // "Until <b>(8 June 2026)</b>" is a run date, not the stamp: only a run word directly against it in the same
  // block. LSA's stamp follows the review's last paragraph, which often ends on "performance" or "runs".
  const lead = stamps.length === 1 ? body.slice(Math.max(0, stamps[0].index - 300), stamps[0].index + 1).split(BLOCK_TAG).pop() : '';
  if (stamps.length === 1 && !RUN_WORD_AGAINST.test(stripTags(lead))) {
    const d = parseWrittenDate(stamps[0][1]);
    if (d) return { date: d, method: 'html-dateline-parenthesised' };
  }
  return null;
}

/**
 * True when the page's JSON-LD carries more than one entity with different
 * datePublished values. article-extractor.extractPublishDate abstains then
 * unless one entity is this page (2026-07-11: a related article's date was
 * stored), so the first-match JSON-LD and <time> readers must not pick one.
 */
function jsonLdDatesAmbiguous(html, pageUrl, opts) {
  const dates = new Set();
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    let data;
    try { data = JSON.parse(m[1].trim()); } catch (e) { continue; }
    for (const item of jsonLdItems(data)) {
      if (typeof item.datePublished !== 'string') continue;
      const n = normalizeExtractedDate(item.datePublished, pageUrl, opts);
      if (n) dates.add(n);
    }
  }
  return dates.size > 1;
}

/**
 * @param {string} html - the article page
 * @param {string} [pageUrl] - used to pick the publisher's timezone for UTC stamps
 * @returns {{date: string, method: string}|null}
 */
function extractPublishDateDetailed(html, pageUrl) {
  if (!html || typeof html !== 'string' || html.length < 100) return null;
  let d;
  // Scoped first: og/article:published_time, then the JSON-LD entity whose URL
  // is this page (never an embedded related article's date). article-extractor.js
  // requires this file lazily, so this require stays inside the function.
  try {
    d = require('./article-extractor').extractPublishDate(html, pageUrl);
    if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) return { date: d, method: 'scoped-metadata' };
  } catch (e) { /* fall through to the first-match readers */ }
  // Several JSON-LD entities with different dates and none is this page: the
  // scoped reader abstained on purpose, so the first-match JSON-LD and <time>
  // readers would only pick a related article's date.
  let stamps = null;
  const opts = { get twins() { return stamps || (stamps = pageOffsetStamps(html)); } }; // BRO-7565: page local-offset stamps, lazy
  const ambiguous = jsonLdDatesAmbiguous(html, pageUrl, opts);
  if (!ambiguous && (d = fromJsonLd(html, pageUrl, opts))) return { date: d, method: 'json-ld' };
  if ((d = fromMeta(html, pageUrl, opts))) return { date: d, method: 'meta' };
  if (!ambiguous && (d = fromTimeElement(html, pageUrl, opts))) return { date: d, method: 'time-element' };
  if ((d = fromOutletDateline(html, pageUrl))) return { date: d, method: 'outlet-dateline' };
  return fromVisibleDateline(html, pageUrl);
}

/**
 * BRO-9312: the page date for a caller that can also ask the site's WordPress record. Metadata wins; a date only
 * READ OFF the visible page yields to the post's own record, because a page without <article> can offer a
 * recent-posts date first. No record: the visible date stands.
 * @param {() => Promise<string|null>} wpDate  wpRestPublishDate for this page (null for an archived copy)
 */
async function pageDatePreferringRecord(html, pageUrl, wpDate) {
  const r = extractPublishDateDetailed(html, pageUrl);
  if (r && !r.method.startsWith('html-dateline')) return r.date;
  const record = wpDate ? await Promise.resolve().then(wpDate).catch(() => null) : null;
  return record || (r ? r.date : null);
}

/** YYYY-MM-DD read from the article page, or null. */
function extractPublishDateFromHtml(html, pageUrl) {
  const r = extractPublishDateDetailed(html, pageUrl);
  return r ? r.date : null;
}

/**
 * BRO-7149: one date resolver for ingest writers that skipped the extractor.
 * Order: page html (extractor, dateSource 'html-page') -> the strict body byline
 * (exactly one date, run/closing dates rejected; dateSource 'text-regex', the
 * source every date guard already treats as a body-derived date). Never a URL.
 * @returns {{date: string, dateSource: string}|null}
 */
function resolveMissingPublishDate({ html, fullText, url, show = null, now = new Date() } = {}) {
  const ok = (d) => d && d >= '2000-01-01' && d <= now.toISOString().slice(0, 10);
  const fromHtml = extractPublishDateDetailed(html, url);
  if (fromHtml && ok(fromHtml.date)) return { date: fromHtml.date, dateSource: 'html-page' };
  // BRO-9312: a posted stamp or a yearless "Thursday, 17th December — By X" dateline, then the full-date byline.
  const printed = require('./printed-dateline').printedDateline(fullText, { show, now });
  const d = printed ? printed.date : require('./body-date-mismatch').extractDateFromText(fullText);
  // A disagreeing URL date vetoes a body date, as in every other writer (BRO-5351).
  const body = require('./publish-date-provenance').bodyPublishDateFallback({ textDate: d, urlDate: url ? require('./url-date').extractDateFromUrl(url) : null });
  if (ok(body.publishDate)) return { date: body.publishDate, dateSource: body.dateSource };
  return null;
}

module.exports = {
  resolveMissingPublishDate,
  pageDatePreferringRecord,
  extractPublishDateFromHtml,
  extractPublishDateDetailed,
  fromVisibleDateline,
  normalizeExtractedDate,
  parseWrittenDate,
  utcShiftedDatelineDay,
};
