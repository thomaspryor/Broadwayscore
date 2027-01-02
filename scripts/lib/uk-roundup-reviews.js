'use strict';
/**
 * Best of Theatre round-ups of shows outside London (BRO-10515).
 *
 * bestoftheatre.co.uk posts one round-up per UK opening, naming the theatre and linking every review it found. We read
 * it for London shows only (gap-reference-sources.js). On 2027-01-02 it held round-ups of dozens of shows outside
 * London, mostly pantomimes, that had no page here because fewer than two of the ~16 listings we read named them.
 *
 * Two readers: uk-show-gaps-weekly.js takes the rows as leads (a show we have no page for), and
 * discover-regional-serp-reviews.js takes the links for a show we do have. Free: one sitemap plus the matching posts.
 */
const { norm } = require('./venue-metro');
const { _bare: bare, _noAnd: noAnd } = require('./uk-tour-gaps');
const { clean, townIn, listedAs, isOutOfScope, sameHouse } = require('./uk-show-gaps');
const { extractBestOfTheatreRows, roundupEntries } = require('./bestoftheatre-roundup-discover');
const { normalizeOutlet } = require('./review-normalization');

const SITEMAP_URL = 'https://www.bestoftheatre.co.uk/news-sitemap.xml';
const slugOf = (url) => norm(String(url).split('/').pop().replace(/^review-roundup-/i, '').replace(/-/g, ' '));
const unescape = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&#0?39;|&rsquo;|&#8217;/g, '’').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();

const HOUSES_WITH_AT = /\s+at\s+(?:the\s+)?((?:mill at sonning|arts at marble arch|upstairs at the gatehouse)\b.*)$/i;
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pageText = (html) => unescape(String(html).replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' '));
const MON = '(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*';
const DAY_NAME = '(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day )?';
const iso = (d, m, y) => `${y}-${String(MONTHS[m.toLowerCase()]).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
/** The article itself: the menus above it and the "latest" links below name other shows' tours and dates. */
function articleText(html) {
  const all = pageText(String(html).replace(/&#171;|&laquo;/g, '«'));
  const first = all.search(/Reviewer:/);
  return all.slice(Math.max(0, first > 0 ? all.lastIndexOf('Review Round', first) : 0)).split('«')[0].replace(/\s+/g, ' ');
}
/**
 * The run a round-up states: { opens, closes }, null where unsaid. "X is at the Y, Town, until Sunday 3 January 2027" wins;
 * "from 2 to 5 September 2026" is read only without one (beside one it is often the next stop) and only if it was on when posted.
 */
function runDates(text, posted) {
  const ends = text.match(new RegExp(`\\b(?:is|ran|played|plays|runs|runs in|is booking|is running|is in) (?:at|in|the)\\b[^.]{0,120}?\\buntil ${DAY_NAME}(\\d{1,2}) ${MON} (20\\d\\d)`))
    || text.match(new RegExp(`\\b(?:ran|played|plays|runs|is) [^.]{0,120}?\\buntil ${DAY_NAME}(\\d{1,2}) ${MON} (20\\d\\d)`));
  if (ends) return { opens: null, closes: iso(ends[1], ends[2], ends[3]) };
  for (const m of text.matchAll(new RegExp(`\\b(?:from|on) ${DAY_NAME}(\\d{1,2})(?: ${MON})?(?: 20\\d\\d)?(?: to | and |\\s?[-–]\\s?)${DAY_NAME}(\\d{1,2}) ${MON} (20\\d\\d)`, 'g'))) {
    const closes = iso(m[3], m[4], m[5]);
    let opens = iso(m[1], m[2] || m[4], m[5]);
    if (opens > closes) opens = iso(m[1], m[2] || m[4], Number(m[5]) - 1);
    if (opens <= posted && Date.parse(posted) - Date.parse(closes) < 30 * 86400000) return { opens, closes };
  }
  return { opens: null, closes: null };
}

const headlineOf = (html) => unescape((String(html || '').match(/<title>([\s\S]*?)<\/title>/i) || [])[1]).replace(/\s+-\s+Best of Theatre.*$/i, '');

/** { title, house, tour } as the round-up's own headline states them, else null. */
function roundupHeadline(html) {
  const t = headlineOf(html);
  const tour = t.match(/^Review Round[- ]?up:\s*(.+?)\s+on its\s+((?:UK|national|British)\b.*\btour)$/i);
  // "ANYTHING GOES at The Mill at Sonning": a house with "at" in its own name ends the title before it.
  const own = HOUSES_WITH_AT.exec(t);
  const m = tour || (own && t.slice(0, own.index).match(/^Review Round[- ]?up:\s*(.+)()$/i)) || t.match(/^Review Round[- ]?up:\s*(.+)\s+at\s+(?:the\s+)?(.+)$/i) || t.match(/^Review Round[- ]?up:\s*(.+?),\s*(.+)$/i);
  return m ? { title: m[1], house: m[2] || own[1], tour: !!tour } : null;
}

/** { title, house, town, date, closes, url, rows: [{o,u,d,h}] } for a round-up of a show outside London, else null. */
function parseRoundup(html, url) {
  const head = roundupHeadline(html);
  if (!head) return null;
  const { title, house, tour } = head;
  const town = tour ? 'on tour' : townIn(norm(house.split(',').pop())) || townIn(norm(house)) || townIn(norm(house.replace(/[’']s\b/g, ''))); // "Liverpool’s Royal Court"
  if (!town || isOutOfScope(`${title} | ${house}`)) return null;
  const date = ((html.match(/property="article:published_time" content="([^"]+)"/i) || [])[1] || '').slice(0, 10);
  if (!date) return null;
  const h = `${title} review, ${house}`;
  const { closes } = runDates(articleText(html), date);
  const rows = extractBestOfTheatreRows(html).filter((r) => /^https?:/.test(r.url || ''))
    .map((r) => ({ o: normalizeOutlet(r.outlet), d: date, h, u: r.url, title, house, town, closes, roundup: url }));
  return { title, house, town, date, closes, url, rows };
}

let _sitemap = null;
async function entries(fetchPage) {
  if (_sitemap && _sitemap.by === fetchPage) return _sitemap.list;
  const page = await fetchPage(SITEMAP_URL);
  const list = roundupEntries(page && page.content);
  if (!list.length) throw new Error('the Best of Theatre sitemap listed no round-ups');
  _sitemap = { by: fetchPage, list };
  return list;
}

/** Every round-up outside London posted since `since` (YYYY-MM-DD): { roundups, failed, unplaced: [slug] }. */
async function readRoundups({ fetchPage, since, wait = () => new Promise((r) => setTimeout(r, 400)) }) {
  const out = { roundups: [], failed: [], unplaced: [] };
  for (const e of await entries(fetchPage)) {
    if (e.lastmod && e.lastmod.slice(0, 10) < since) continue;
    let html = null;
    try { html = ((await fetchPage(e.url)) || {}).content; } catch { /* counted below */ }
    if (!html) { out.failed.push(e.url); continue; }
    const r = parseRoundup(html, e.url);
    if (!r) { const t = headlineOf(html).replace(/^Review Round[- ]?up:\s*/i, ''); if (!isOutOfScope(t)) out.unplaced.push(t || e.url); }
    else if (!r.rows.length) out.failed.push(e.url); // a round-up with no links is a page we can no longer read
    else if (r.date >= since) out.roundups.push(r);
    await wait();
  }
  return out;
}

/** A page of a tour takes a round-up of the tour, of its first house, or of a stop whose own text says it is touring. */
const saysTour = (html) => /\b(?:on tour|tour(?:s|ing)?(?: to| the| of| dates| continues| until)|UK tour|national tour)\b/i.test(String(html).replace(/<[^>]+>/g, ' '));

/**
 * Review links a round-up lists for a show we have: [{ url, title }]. Same title, same house (or a tour's round-up), inside
 * its run. The address only saves reading every post; title, house and date all come from the page.
 */
async function roundupLinksFor(show, { fetchPage }, budget = null) {
  // An address can drop small words and the subtitle's ("rapunzel-rock-n-roll-panto"), so only the main title's own words count.
  const main = noAnd(bare(clean(String(show.title).split(/[:–]/)[0]))).split(' ');
  const long = main.filter((w) => w.length > 2 && !['the', 'and'].includes(w));
  const words = long.length ? long : main; // "9 to 5"
  const tour = (show.tags || []).includes('uk-tour');
  const town = townIn(norm(show.venue));
  const links = [];
  if (!tour && !town) return links;
  for (const e of await entries(fetchPage)) {
    if (budget && budget.exceeded()) break; // the caller marks the show unfinished
    const slug = ` ${slugOf(e.url)} `;
    if (!words.every((w) => slug.includes(w))) continue;
    let html = null;
    try { html = ((await fetchPage(e.url)) || {}).content; } catch { /* the next daily run reads it again */ }
    const r = html && parseRoundup(html, e.url);
    // A tour's London week has a round-up of its own (Barnum at New Wimbledon), which the reader above leaves alone.
    if (html && !r && tour) {
      const { parseLondonRoundup, cataloguedAs } = require('./owe-roundup-staging');
      const l = parseLondonRoundup(html, e.url);
      if (l && (cataloguedAs(l, [show]) || {}).sure) links.push(...l.rows.map((x) => ({ url: x.url, title: `${l.title} review, ${l.house}` })));
      continue;
    }
    if (!r || !(sameHouse(r.house, show.venue, r.town) || (tour && (r.town === 'on tour' || saysTour(html))))) continue;
    const g = { key: bare(clean(r.title)), town: r.town, first: r.date, last: r.date, reviews: r.rows };
    if (listedAs(g, [show])) links.push(...r.rows.map((x) => ({ url: x.u, title: x.h })));
  }
  return links;
}

module.exports = { parseRoundup, readRoundups, roundupLinksFor, roundupHeadline, runDates, articleText, entries };
