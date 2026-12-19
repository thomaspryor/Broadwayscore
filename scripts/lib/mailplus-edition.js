/**
 * Mail+ e-edition reader (BRO-9525): pure parsing for the Daily Mail / Mail on
 * Sunday print edition at newspaper.dailymail.com (mailplus.co.uk redirects
 * there). Since ~Nov 2026 the Mail's theatre reviews appear only in print and
 * here, not on dailymail.co.uk.
 *
 * Page shapes (read 2026-12-17):
 *  - Section index /edition/showbiz/theatre: server-rendered for anyone, the
 *    newest ~50 pieces as <article><time datetime="Sunday 13 December, 2026">
 *    <div class="article-preview-small" data-article-id data-headline
 *    data-kicker> ... <div class="standfirst"> (venue / run line).
 *  - Article: <div class="kiosk-authenticator" data-user-is-authorised="true|false">
 *    and <div class="tracking-helper" data-id data-headline data-author
 *    data-byline data-publication (print date) data-pubdate (online date)>.
 *    The body is <div class="article-body"> paragraphs; a visitor with no
 *    session gets only the first one.
 *
 * I/O lives in scripts/discover-mailplus-reviews.js.
 */

'use strict';
// venue-write-guard-ok: venues parsed from Mail+ headings are only compared with shows.json venues, never written (BRO-9525).

const EDITION_ORIGIN = 'https://newspaper.dailymail.com';
const THEATRE_INDEX_URL = `${EDITION_ORIGIN}/edition/showbiz/theatre`;
const ARTICLE_PATH_RE = /^\/edition\/showbiz\/theatre\/(\d+)\/[^"'?#\s]*$/;

const MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };

function decode(s) {
  return String(s || '')
    .replace(/&#x27;|&#39;|&#039;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;|\u00a0/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function stripTags(s) {
  return decode(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** "Sunday 13 December, 2026" / "December 4, 2026" / "2026-12-13" -> "2026-12-13" (or null). */
function isoDate(text) {
  const t = String(text || '').trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})/) || null;
  let d; let mon; let y;
  if (m) { d = Number(m[1]); mon = MONTHS[m[2].toLowerCase()]; y = Number(m[3]); } else {
    m = t.match(/([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})/);
    if (!m) return null;
    mon = MONTHS[m[1].toLowerCase()]; d = Number(m[2]); y = Number(m[3]);
  }
  if (!mon || !d || d > 31) return null;
  return `${y}-${String(mon).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Sunday print date = Mail on Sunday edition. */
function isSundayEdition(isoDay) {
  const t = Date.parse(`${isoDay}T12:00:00Z`);
  return Number.isFinite(t) && new Date(t).getUTCDay() === 0;
}

/**
 * The section index's items, newest first as the page lists them.
 * @returns {{id:string,url:string,headline:string,kicker:string|null,date:string|null,standfirst:string|null}[]}
 */
function parseEditionIndex(html) {
  const out = [];
  const seen = new Set();
  const s = String(html || '');
  for (const m of s.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/g)) {
    const block = m[1];
    const href = (block.match(/<a\b[^>]*class="content"[^>]*href="([^"]+)"/) || block.match(/<a\b[^>]*href="(\/edition\/showbiz\/theatre\/\d+\/[^"]*)"/) || [])[1];
    if (!href) continue;
    const path = href.replace(/^https?:\/\/[^/]+/, '');
    const pm = path.match(ARTICLE_PATH_RE);
    if (!pm || seen.has(pm[1])) continue;
    seen.add(pm[1]);
    const attr = (name) => { const a = block.match(new RegExp(`${name}="([^"]*)"`)); return a ? decode(a[1]).trim() : null; };
    const time = (block.match(/<time[^>]*datetime="([^"]+)"/) || [])[1];
    const standfirst = (block.match(/<div class="standfirst">([\s\S]*?)<\/div>/) || [])[1];
    out.push({
      id: pm[1],
      url: `${EDITION_ORIGIN}${path}`,
      headline: attr('data-headline') || stripTags((block.match(/<h3[^>]*>([\s\S]*?)<\/h3>/) || [])[1]),
      kicker: attr('data-kicker'),
      date: isoDate(time),
      standfirst: standfirst ? stripTags(standfirst) || null : null,
    });
  }
  return out;
}

/** The page's own data-user-is-authorised flag: true, false, or null when absent. */
function pageIsAuthorised(html) {
  const m = String(html || '').match(/data-user-is-authorised="(true|false)"/);
  return m ? m[1] === 'true' : null;
}

/**
 * Article metadata and body paragraphs.
 * @returns {{id:string|null, headline:string|null, author:string|null, byline:string|null,
 *   printDate:string|null, onlineDate:string|null, authorised:boolean|null, paras:string[]}}
 */
function parseEditionArticle(html) {
  const s = String(html || '');
  const helper = (s.match(/<div class="tracking-helper"([^>]*)>/) || [])[1] || '';
  const attr = (name) => { const a = helper.match(new RegExp(`${name}="([^"]*)"`)); return a ? decode(a[1]).trim() || null : null; };
  return {
    id: attr('data-id'),
    headline: attr('data-headline'),
    author: attr('data-author'),
    byline: attr('data-byline'),
    printDate: isoDate(attr('data-publication')),
    onlineDate: isoDate(attr('data-pubdate')),
    authorised: pageIsAuthorised(s),
    paras: articleParagraphs(s),
  };
}

/** Paragraph texts inside <div class="article-body">, in order (headings included). */
function articleParagraphs(html) {
  const s = String(html || '');
  const start = s.search(/<div class="article-body"/);
  if (start < 0) return [];
  // The body ends at the tracking helper (always printed after it).
  const endRel = s.slice(start).search(/<div class="tracking-helper"/);
  const body = endRel < 0 ? s.slice(start) : s.slice(start, start + endRel);
  return [...body.matchAll(/<(p|h[2-4])\b[^>]*>([\s\S]*?)<\/\1>/g)].map((m) => stripTags(m[2])).filter(Boolean);
}


// --- review headings and show matching ------------------------------------

const STAR_RUN = /([★☆✩]{5})/;

/** Stars printed as a five-glyph run (★★★★☆ -> 4), or null. */
function starsFromText(text) {
  const m = String(text || '').match(STAR_RUN);
  return m ? (m[1].match(/★/g) || []).length : null;
}

/**
 * A review heading line: "WHO’S AFRAID OF VIRGINIA WOOLF? (Soho Place, London) ★★★★☆",
 * "Snow White And The Seven Dwarfs at York Theatre Royal (★★★★☆)". Returns
 * { title, venue, stars } or null for a line that is not a heading.
 */
function parseReviewHeading(line) {
  const t = String(line || '').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 160) return null;
  const stars = starsFromText(t);
  const noStars = t.replace(/\(?\s*[★☆✩]{5}\s*\)?/, ' ').replace(/\s+/g, ' ').trim();
  let m = noStars.match(/^(.{2,100}?)\s*\(([^()]{3,90})\)\s*[.:]?$/);
  if (m && !/^verdict\b/i.test(m[1])) return { title: m[1].trim(), venue: m[2].trim(), stars };
  m = noStars.match(/^(.{2,80}?)\s+at\s+(?:the\s+)?([A-Z@][^.!?]{3,80}?)\s*[.:]?$/);
  if (m && stars != null) return { title: m[1].trim(), venue: m[2].trim(), stars };
  // The e-edition's own h3 (seen signed in, Dec 17): "GOLDEN BOY<br>Almeida Theatre,
  // London<br>★★★★☆", flattened to one line, or a column's "THE JUNGLE BOOK ★★★☆☆"
  // with no venue. The capitals run is the title; any rest is the venue.
  if (stars != null) {
    const words = noStars.split(' ');
    let n = 0;
    while (n < words.length && !/[a-z]/.test(words[n])) n++;
    const title = words.slice(0, n).join(' ').replace(/[\s,:;–-]+$/, '').trim();
    if (/[A-Z]{2}/.test(title)) {
      const venue = words.slice(n).join(' ').replace(/^[\s,:;–-]+|[\s.,:;–-]+$/g, '').trim();
      return { title, venue: venue || null, stars };
    }
  }
  return null;
}

/**
 * A review section's opening line in a Mail+ column: a heading with stars, or an
 * all-capitals "TITLE (Venue)" line (a review printed without stars still opens its
 * section, so the column split never folds it into its neighbour). null otherwise.
 */
function sectionHeading(line) {
  const h = parseReviewHeading(line);
  if (!h) return null;
  if (h.stars != null) return h;
  return /[A-Z]/.test(h.title) && !/[a-z]/.test(h.title) && String(line).trim().length <= 120 ? h : null;
}

const VENUE_STOP = new Set(['the', 'theatre', 'theater', 'london', 'and', 'of', 'at', 'royal', 'until', 'upon', 'on', 'hrs', 'mins', 'studio', 'house', 'playhouse', 'stage']);
function venueTokens(v) {
  return new Set(String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/@/g, ' ').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/)
    .filter((w) => w.length >= 3 && !VENUE_STOP.has(w) && !/^\d/.test(w)));
}
/** Same house: a distinctive venue word in common ("Soho Place" ~ "@sohoplace", "Yard" ~ "The Yard Theatre"). */
function venuesMatch(a, b) {
  const ta = venueTokens(a); const tb = venueTokens(b);
  if (!ta.size || !tb.size) return false;
  for (const w of ta) if (tb.has(w)) return true;
  const ja = [...ta].join(''); const jb = [...tb].join('');
  return ja.length >= 6 && jb.length >= 6 && (ja.includes(jb) || jb.includes(ja));
}

/** Shows the Mail reviews: West End / Off-West End and UK regional productions. */
function isUkShow(show) {
  return !!show && (show.market === 'west-end' || (show.market === 'regional' && /-uk$/.test(String(show.city || ''))));
}

const TITLE_STOP = new Set(['the', 'a', 'an', 'and', 'of', 'in', 'on', 'at', 'to', 'for', 'musical', 'play']);
function titleWords(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/['’‘]/g, '').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/)
    .filter((w) => w && !TITLE_STOP.has(w));
}

/**
 * The show a review section is about.
 * @param {{title:string|null, venue:string|null, date:string|null}} section
 * @param {object[]} shows shows.json entries
 * @param {{titlesMatch:(a:string,b:string)=>boolean, outsideWindow:(show:object,date:string)=>boolean}} deps
 * @returns {{show:object, how:string}|{ambiguous:object[]}|null}
 */
// Same-title productions years apart (a 2024 regional Jungle Book with no closing date and
// the 2026 National Theatre one): a review printed now is of the one that started near now.
const RECENT_BEFORE_DAYS = 180;
const RECENT_AFTER_DAYS = 45;
function startedNear(show, date) {
  const t = Date.parse(date);
  if (Number.isNaN(t)) return false;
  return [show.previewsStartDate, show.openingDate].some((d) => {
    const s = Date.parse(d || '');
    return !Number.isNaN(s) && s <= t + RECENT_AFTER_DAYS * 86400000 && s >= t - RECENT_BEFORE_DAYS * 86400000;
  });
}
function pickRecent(cands, date, how) {
  if (cands.length < 2 || !date) return null;
  const near = cands.filter((s) => startedNear(s, date));
  // Only when every other candidate is over: a still-running (or undated) production could be
  // the one reviewed, so that stays ambiguous.
  if (near.length !== 1) return null;
  return cands.every((s) => s === near[0] || s.status === 'closed') ? { show: near[0], how } : null;
}

function matchSectionToShow(section, shows, deps) {
  const { title, venue, date } = section || {};
  if (!title) return null;
  const pool = shows.filter(isUkShow).filter((s) => !date || !deps.outsideWindow(s, date));
  const want = titleWords(title);
  const exact = pool.filter((s) => deps.titlesMatch(title, s.title));
  // "Lear" for King Lear, "Potted Potter" vs a subtitle: every heading word in the show title,
  // accepted only with the same house.
  const loose = pool.filter((s) => !exact.includes(s) && want.length > 0 && want.every((w) => titleWords(s.title).includes(w)));
  // A named house decides between same-title productions (four Lears in 2026); a heading
  // naming a house none of them plays is another production we do not list.
  if (venue && venueTokens(venue).size) {
    const ev = exact.filter((s) => venuesMatch(venue, s.venue));
    if (ev.length === 1) return { show: ev[0], how: 'title+venue' };
    if (ev.length > 1) return pickRecent(ev, date, 'title+venue+date') || { ambiguous: ev };
    const lv = loose.filter((s) => venuesMatch(venue, s.venue));
    if (lv.length === 1) return { show: lv[0], how: 'loose-title+venue' };
    if (lv.length > 1) return pickRecent(lv, date, 'loose-title+venue+date') || { ambiguous: lv };
    return null;
  }
  if (exact.length === 1) return { show: exact[0], how: 'title' };
  return exact.length > 1 ? (pickRecent(exact, date, 'title+date') || { ambiguous: exact }) : null;
}

module.exports = {
  starsFromText,
  parseReviewHeading,
  sectionHeading,
  venuesMatch,
  isUkShow,
  matchSectionToShow,
  EDITION_ORIGIN,
  THEATRE_INDEX_URL,
  isoDate,
  isSundayEdition,
  parseEditionIndex,
  parseEditionArticle,
  pageIsAuthorised,
  articleParagraphs,
};
