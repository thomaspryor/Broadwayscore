'use strict';
/**
 * regional-news-discovery.js (BRO-10446): free Google News search for one regional or UK-tour show.
 *
 * The one paid search per show returns ten results led by listings and ticket pages. Google News lists the reviews
 * themselves: on 2026-12-31 "Liberation" at Berkeley Rep had 1 review on file and nine in the feed. This module reads
 * the same query and window from the feed, and discover-regional-serp-reviews.js puts what survives through its usual
 * checks. Nothing here costs money except a page read when the headline names no place.
 *
 * Wrong-production guard: a same-title staging elsewhere is the risk. The headline (Google's " - Publication" suffix
 * removed, or "Boston Globe" would name Boston) must name the theater or city; otherwise the article's own text must.
 * When the same title plays twice in one city, only the theater counts.
 */
const cheerio = require('cheerio');
const { fetchGoogleNewsFeed, decodeGoogleNewsLink } = require('./google-news-decode');
const { parseGoogleNewsItems, isReviewHeadline } = require('./google-news-rss');
const { buildDiscoveryQuery, buildDiscoveryDateRange, cityFromVenue } = require('./regional-serp-discovery');
const { looksLikeScreenVersion } = require('./tour-stop-discovery');
const { isUkTourVenue, isUkRegionalVenue, stripUkTourSuffix } = require('./market-label');

const MAX_ITEMS = 25;
const DECODE_MISS_STOP = 3;
const DAY = 86400000;
const iso = (d) => new Date(d).toISOString().slice(0, 10);
const fold = (t) => ` ${String(t || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[\u2018\u2019']/g, '').replace(/[^a-z0-9]+/g, ' ').trim()} `;

const isUk = (show) => isUkTourVenue(show.venue) || isUkRegionalVenue(show.venue);

function newsFeedUrl(show, now = new Date()) {
  const query = buildDiscoveryQuery(show);
  const range = buildDiscoveryDateRange(show, now);
  if (!query || !range || !range.dateMin || !range.dateMax) return null;
  const uk = isUk(show);
  return `https://news.google.com/rss/search?${new URLSearchParams({
    q: `${query} after:${iso(range.dateMin)} before:${iso(range.dateMax)}`,
    hl: uk ? 'en-GB' : 'en-US', gl: uk ? 'GB' : 'US', ceid: uk ? 'GB:en' : 'US:en',
  })}`;
}

/** Headline without Google's trailing " - Publication". */
function stripSource(title, sourceName) {
  const t = String(title || '').trim();
  const tail = ` - ${String(sourceName || '').trim()}`;
  return sourceName && t.toLowerCase().endsWith(tail.toLowerCase()) ? t.slice(0, -tail.length).trim() : t;
}

// Words that name no particular theater on their own.
const GENERIC_HOUSE = new Set(['the', 'theatre', 'theater', 'theatres', 'theaters', 'playhouse', 'repertory', 'rep', 'company', 'center', 'centre',
  'stage', 'stages', 'arts', 'performing', 'for', 'of', 'at', 'and', 'hall', 'house', 'studio', 'royal', 'new', 'city', 'opera', 'grand']);

/** Phrases that name the show's theater. A one-word house ("Curve") counts only beside a theater word. */
function housePhrases(venue) {
  const house = fold(stripUkTourSuffix(String(venue || '')).split(',')[0].replace(/\([^)]*\)/g, ' ')).trim();
  if (!house) return [];
  const words = house.split(' ').filter((w) => w !== 'the');
  const out = new Set();
  if (words.length >= 2) out.add(words.join(' '));
  const core = words.filter((w) => !GENERIC_HOUSE.has(w));
  // "american conservatory theater" is also printed "american conservatory"; "hull truck theatre" as "hull truck".
  const lead = [];
  for (const w of words) { if (GENERIC_HOUSE.has(w)) break; lead.push(w); }
  if (lead.length >= 2) out.add(lead.join(' '));
  if (core.length === 1 && core[0].length >= 4) for (const g of ['theatre', 'theater', 'playhouse', 'rep', 'stage']) out.add(`${core[0]} ${g}`);
  return [...out];
}

/** Whether `text` names the show's theater, or its city unless `houseOnly`. */
function namesPlace(text, show, { houseOnly = false } = {}) {
  const hay = fold(text);
  if (housePhrases(show.venue).some((p) => hay.includes(` ${p} `))) return true;
  const city = fold(cityFromVenue(show.venue)).trim();
  return !houseOnly && city.length >= 4 && hay.includes(` ${city} `);
}

/** Article prose only: a masthead, menu or related link naming the city is no evidence. */
function articleProse(html) {
  const $ = cheerio.load(html || '');
  $('script, style, noscript, nav, aside, header, footer, a, form').remove();
  const main = $('article').length ? $('article').text() : $('p, h1, h2').map((_, e) => $(e).text()).get().join(' ');
  return `${$('meta[property="og:title"]').attr('content') || ''} ${main}`;
}

// Inside the opening window a headline needs no "review" (isReviewHeadline), which also lets news about the show through.
const NEWS_HEADLINE = /^(?:video|photos?|watch|listen)\b|\b(?:cast|dates?) set for\b|\bnow playing\b|\bopens (?:this|next|on|at|in|hallowe?en|tonight|\w+day)\b|\bannounc\w+|\bround[- ]?ups?\b|\bsitzprobe\b|\b(?:4k|blu-?ray|dvd)\b|\btickets?\b|\bto (?:star|open|play|return)\b/i;
// "Little Shop of Horrors at Liverpool Playhouse": a place named like this, and not ours, is another staging.
const HEADLINE_HOUSE = /(?:\bat(?: the)?|@|,|\(|[-\u2013\u2014|])\s*(?:the\s+)?[A-Z][\w'\u2019&.]*(?:\s+[A-Z][\w'\u2019&.]*)*\s+(?:Theatre|Theater|Playhouse|Hippodrome|Opera House|Grand|Arena)\b|(?:\bat(?: the)?|@)\s*(?:the\s+)?Theatre Royal\b/;

// "Sylvia at Theatre Royal Plymouth": a UK tour plays a new theater each week, and the shared headline rule reads a
// theater that is not the title's London house as another staging. Ask it about the headline without the stop; the
// London house is refused below (headlineNamesElsewhere) and the article still has to prove the tour.
const TOUR_STOP = /(?:\s(?:at|@)\s|\s*[,|(\u2013\u2014]\s*|\s-\s)[^,|()\u2013\u2014]*?\b(?:theatre|theater|playhouse|hippodrome|opera house|arts cent(?:re|er)|lyceum|grand|empire|festival|royal|hall)\b.*$/i;
const withoutStop = (title, show) => {
  const cut = isUkTourVenue(show.venue) ? title.replace(TOUR_STOP, '') : title;
  return cut !== title && /\breview\b/i.test(title) && !/\breview\b/i.test(cut) ? `${cut} review` : cut;
};

/** The headline places the review somewhere else: another theater, or the house of a different staging we list. */
function headlineNamesElsewhere(title, show, shows) {
  const siblings = (shows || []).filter((s) => s.id !== show.id && s.venue && fold(s.title) === fold(show.title) && !isUkTourVenue(s.venue));
  const hay = fold(title);
  const own = new Set(housePhrases(show.venue));
  if (siblings.some((s) => housePhrases(s.venue).some((p) => !own.has(p) && hay.includes(` ${p} `)))) return true;
  return !isUkTourVenue(show.venue) && HEADLINE_HOUSE.test(title) && !namesPlace(title, show);
}

const TOURING = /\btour(?:s|ing)?\b/i;
const STAGE = /\b(?:theatre|theater|musical|stage|playhouse|hippodrome|opera house)\b/i;
const LEAD = 1000;
/**
 * Whether the article is about this production: it names the place near the top, or more than once. One passing mention
 * far down ("a run at Berkeley Rep was announced") is what a review of another staging has. Touring shows are reviewed in
 * every town, so "on tour" counts for them.
 */
function proseNamesProduction(prose, show, opts) {
  const text = String(prose || '');
  if (namesPlace(text.slice(0, LEAD), show, opts)) return true;
  const sentences = text.slice(LEAD).split(/(?<=[.!?])\s+/);
  if (sentences.filter((x) => namesPlace(x, show, opts)).length >= 2) return true;
  return isUkTourVenue(show.venue) && TOURING.test(text) && STAGE.test(text);
}

/** Published while the show ran or within two weeks of its close: the bar for trusting a local outlet without a place name. */
function duringRun(show, pubDate) {
  const start = Date.parse(show.previewsStartDate || show.openingDate || '');
  const end = show.closingDate ? Date.parse(show.closingDate) + 14 * DAY : Infinity;
  const at = pubDate.getTime();
  return Number.isFinite(start) && at >= start - DAY && at <= end;
}

/** Feed items worth resolving: the headline names the show, reads as a review, and falls inside the window. */
function reviewItems(items, show, now = new Date(), shows = []) {
  const range = buildDiscoveryDateRange(show, now);
  const from = Math.max(Date.parse(range.dateMin), Date.parse(show.previewsStartDate || show.openingDate || '') - 7 * DAY || 0);
  const seen = new Set();
  const out = [];
  for (const it of items) {
    const at = it.pubDate.getTime();
    if (!Number.isFinite(at) || at < from || at > Date.parse(range.dateMax) || !it.link) continue;
    const title = stripSource(it.title, it.sourceName);
    if (![title, withoutStop(title, show)].some((t) => isReviewHeadline({ ...it, title: t }, show)) || NEWS_HEADLINE.test(title) || looksLikeScreenVersion({ url: '', title })) continue;
    // BroadwayWorld prints "Review:" on every review, so its other headlines are never one.
    if (/broadwayworld/i.test(it.sourceName || '') && !/\breview\b/i.test(title)) continue;
    if (headlineNamesElsewhere(title, show, shows)) continue;
    const key = `${it.sourceName}|${title}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...it, title });
  }
  return out.slice(0, MAX_ITEMS);
}

/** Another staging of the same title in the same city whose run touches this one's: then only the theater tells them apart. */
function hasCityTwin(show, shows) {
  const city = fold(cityFromVenue(show.venue));
  const end = (s) => s.closingDate || '9999-12-31';
  return (shows || []).some((s) => s.id !== show.id && fold(s.title) === fold(show.title) && s.venue && fold(cityFromVenue(s.venue)) === city
    && s.openingDate && show.openingDate && s.openingDate <= end(show) && show.openingDate <= end(s));
}

const NEAR = 60 * DAY;
/** A title other houses stage too: one listed near this run, or two at any time ("A Christmas Carol"). */
function sharesTitle(show, shows) {
  const others = (shows || []).filter((s) => s.id !== show.id && s.venue && fold(s.title) === fold(show.title) && fold(s.venue) !== fold(show.venue));
  const from = (s) => Date.parse(s.previewsStartDate || s.openingDate || '');
  const to = (s) => (s.closingDate ? Date.parse(s.closingDate) : Infinity);
  return others.length >= 2 || others.some((s) => from(s) <= to(show) + NEAR && from(show) <= to(s) + NEAR);
}

const OPENING = 1500; // later mentions are mostly where the cast or the show played before
const houseCache = new WeakMap();
/** Every two-word-or-longer theater name we list, so "Musical Theatre" or "A Christmas Carol Theater Review" is never one. */
function listedHouses(shows) {
  if (!houseCache.has(shows)) houseCache.set(shows, [...new Set(shows.flatMap((s) => housePhrases(s.venue)))]);
  return houseCache.get(shows);
}
// A house we do not list ("transports Rubicon Theatre audiences"), one to three capitalised words long.
const PRINTED_HOUSE = /\b[A-Z][a-z]+(?: [A-Z][a-z]+){0,2} (?:Theat(?:re|er)|Playhouse|Hippodrome|Opera House)\b(?! (?:Review|Critic|Editor|Reporter|News|Arts))/g;
const NO_HOUSE = new Set(['musical', 'live', 'community', 'regional', 'national', 'american', 'british', 'broadway', 'london', 'drama', 'children', 'childrens', 'youth', 'professional', 'local', 'great', 'good', 'best', 'this', 'that', 'chief', 'dance', 'physical', 'immersive', 'dinner', 'movie', 'puppet', 'black', 'comedy', 'christmas', 'holiday']);
/** The opening of an article names a listed theater that shares no word of its own with this show's. */
function opensAtAnotherHouse(prose, show, shows) {
  const ownWords = new Set(fold(show.venue).trim().split(' ').filter((w) => !GENERIC_HOUSE.has(w)));
  const opening = String(prose || '').slice(0, OPENING).replace(/['\u2019]s\b/g, '');
  const hay = fold(opening);
  const titleWords = new Set(fold(show.title).trim().split(' '));
  const printed = (opening.match(PRINTED_HOUSE) || []).map((h) => fold(h).trim()).filter((h) => !h.split(' ').some((w) => NO_HOUSE.has(w) || titleWords.has(w)));
  return [...listedHouses(shows).filter((p) => hay.includes(` ${p} `)), ...printed].some((p) => {
    const words = p.split(' ').filter((w) => w.length > 2 && !GENERIC_HOUSE.has(w));
    return words.length > 0 && !words.some((w) => ownWords.has(w));
  });
}

const PARODY = /\bgoes wrong\b/i; // "Christmas Carol Goes Wrong" is its own show
const BOOK = /\b(?:novel|book|audiobook) review\b/i; // "'Body Language' novel review"
/**
 * Whether a page the paid search found is news, a screen version, a book or a different staging by its headline, and for a title other houses stage
 * too (sharesTitle) by its opening.
 * First real catch-up run, 2027-01-01: of 3 pages filed on South Coast Repertory's "A Christmas Carol", one reviewed
 * the Rubicon's and one "Christmas Carol Goes Wrong". A page that names no house at all is kept: about 1 real review
 * in 10 never does. `readPage(url)` gives the page's HTML, read only when the headline and snippet name no place.
 */
async function isNotThisStagingsReview(show, { url, title, snippet }, { shows = [], readPage, isLocal = () => false }) {
  const headline = String(title || '').replace(/\s+[-|\u2013\u2014]\s+[^-|\u2013\u2014]*$/, ''); // the site's name, which can read as a theater
  if ((PARODY.test(headline) && !PARODY.test(show.title)) || BOOK.test(headline)) return true;
  if (looksLikeScreenVersion({ url, title, snippet }) || /\b(?:4k|blu-?ray|dvd|film critics)\b/i.test(headline)) return true;
  // "Video: Watch Highlights From ...": the news search refuses these too. BroadwayWorld puts "Review" in every review's address.
  if (!/\breview/i.test(headline) && (NEWS_HEADLINE.test(headline) || /broadwayworld\.com\/(?:[\w-]+\/)?article\/(?![^?]*\breview)/i.test(url || ''))) return true;
  if (isUkTourVenue(show.venue)) return false; // every stop is another house
  const opts = { houseOnly: hasCityTwin(show, shows) };
  if (namesPlace(title, show, opts) || namesPlace(snippet, show, opts) || isLocal(url)) return false;
  if (headlineNamesElsewhere(headline, show, shows)) return true;
  if (!sharesTitle(show, shows)) return false;
  const html = await readPage(url).catch(() => null);
  if (!html) return false; // the ingest decides on a page we could not read
  const prose = articleProse(html);
  return !namesPlace(prose.replace(/['\u2019]s\b/g, ''), show, opts) && opensAtAnotherHouse(prose, show, shows);
}

/**
 * @returns {Promise<{ok:boolean, items:Array<{url,title,description,publishDate,fromNews:true}>, unproven:number}>}
 *   ok=false: the feed did not load. `skipUrl(url)` lets the caller drop a page before it is read;
 *   `isLocal(url)` says the outlet reviews mostly this city.
 */
async function discoverRegionalNews(show, { shows = [], now = new Date(), skipUrl = () => false, fetchPageImpl, isLocal = () => false,
  feedImpl = fetchGoogleNewsFeed, decodeImpl = decodeGoogleNewsLink } = {}, budget = null) {
  const url = newsFeedUrl(show, now);
  if (!url) return { ok: true, items: [], unproven: 0 };
  const xml = await feedImpl(url).catch(() => null);
  if (!xml) return { ok: false, items: [], unproven: 0 };
  const houseOnly = hasCityTwin(show, shows);
  const items = [];
  let misses = 0;
  let unproven = 0;
  let stopped = false; // the run ran out of time before every headline was read
  for (const it of reviewItems(parseGoogleNewsItems(xml), show, now, shows)) {
    if (budget && budget.exceeded()) { stopped = true; break; }
    if (misses >= DECODE_MISS_STOP) break; // Google changed or is refusing: stop asking for this show
    const link = await decodeImpl(it.link).catch(() => null);
    if (!link) { misses++; continue; }
    misses = 0;
    if (skipUrl(link)) continue;
    if (!namesPlace(it.title, show, { houseOnly }) && !(!houseOnly && duringRun(show, it.pubDate) && isLocal(link))) {
      const page = fetchPageImpl ? await fetchPageImpl(link).catch(() => null) : null;
      if (!page || !proseNamesProduction(articleProse(page.content), show, { houseOnly })) { unproven++; continue; }
    }
    // The venue in the description is what was just proven; the one-word-title check downstream reads it.
    items.push({ url: link, title: it.title, description: show.venue, publishDate: iso(it.pubDate), fromNews: true });
  }
  return { ok: true, items, unproven, stopped };
}

module.exports = { headlineNamesElsewhere, newsFeedUrl, stripSource, housePhrases, namesPlace, articleProse, proseNamesProduction, reviewItems, hasCityTwin, sharesTitle, opensAtAnotherHouse, isNotThisStagingsReview, discoverRegionalNews };
