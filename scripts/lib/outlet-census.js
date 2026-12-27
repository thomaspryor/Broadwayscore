'use strict';

/**
 * outlet-census.js (BRO-6481)
 *
 * Pure decision functions behind scripts/outlet-census.js. The pipeline goes show ->
 * find its reviews; the census flips it: outlet -> every theater review it published
 * -> which show -> do we hold it. That measures per-outlet recall and surfaces system
 * bugs the show-first audits are blind to (matcher misses, misfiled reviews, outlets
 * whose listings our pipeline cannot read).
 *
 * Buckets per enumerated item:
 *   held         we hold the URL under the show the matcher picks (or one of them)
 *   held-alt-url not held by URL, but we hold a review from this outlet for the one
 *                matched show under another URL (legacy URL scheme, redirect, syndication
 *                copy); counts as held for recall, listed so URL aliasing can be checked
 *   gap          the matcher names exactly one NYC show in its run window; we lack the URL
 *   misfile      we hold the URL, the matcher names other in-window show(s) but not ours
 *   held-unmatched  we hold the URL but the matcher finds no in-window show: a matcher
 *                gap (title variant, short title, common word), never a coverage gap
 *   ambiguous    not held; the matcher names 2+ in-window shows
 *   catalog-gap  not held, no show match, but the item reads as a NYC review: a
 *                production missing from shows.json, or a matcher miss (sampled)
 *   out-of-window  title matches a show but the date is outside every run window
 *                (a revival or tour we may not carry); reported, never a gap
 *   not-review   news/feature/roundup, or another market
 *
 * Recall for an outlet = (held + held-alt-url) / (held + held-alt-url + gap + misfile).
 */

const { findMatchingShows } = require('./outlet-listing-helpers');
const { urlKey } = require('./outlet-feed-reconcile');
const { toDateMs } = require('./date-utils');
const { textMentionsTitle, normalizeForMention } = require('./show-title-variants');
const { foldDiacritics } = require('./title-match');
const { isWithinPriorRun } = require('./wrong-production-autoclear');

const DAY_MS = 24 * 60 * 60 * 1000;
// A review can run before opening (press nights) and long after (cast-change re-reviews
// are still the same production); the floor is the earlier of previews and opening.
const PRE_START_DAYS = 30;
const POST_CLOSE_DAYS = 60;

const NYC_MARKETS = new Set(['broadway']);

function isNycShow(show) {
  return !!show && NYC_MARKETS.has(show.market || 'broadway');
}

/** Show rows each census market matches against (BRO-6488). Regional and tour rows are US. */
const SHOW_MARKETS = { nyc: NYC_MARKETS, london: new Set(['west-end']) };

function isMarketShow(show, market = 'nyc') {
  if (!show) return false;
  const set = SHOW_MARKETS[market] || NYC_MARKETS;
  return set.has(show.market || 'broadway');
}

/** [floorMs, ceilMs] for one production; ceil is Infinity while it runs. */
function runWindowMs(show) {
  const starts = [toDateMs(show.previewsStartDate || show.previewDate), toDateMs(show.openingDate)].filter((t) => !Number.isNaN(t));
  if (starts.length === 0) return null;
  const floor = Math.min(...starts) - PRE_START_DAYS * DAY_MS;
  const close = toDateMs(show.closingDate);
  const ceil = Number.isNaN(close) ? Infinity : close + POST_CLOSE_DAYS * DAY_MS;
  return [floor, ceil];
}

function inRunWindow(show, publishDate) {
  const pub = toDateMs(publishDate);
  if (Number.isNaN(pub)) return true; // undated: let the title decide, flag it later
  // Return engagements can inherit earlier coverage of the same production.
  // Share the bounded date guard, including inheritReviews:false, with ingestion.
  if (isWithinPriorRun(publishDate, show.priorRuns)) return true;
  const w = runWindowMs(show);
  if (w) return pub >= w[0] && pub <= w[1];
  // No dates yet (a just-catalogued 2026 return): the id's year is still a floor, so an
  // earlier production's reviews are not filed against it (BRO-6481, Counting and Cracking).
  const year = /-(\d{4})$/.exec(show.id || '');
  if (!year) return true;
  const y = Number(year[1]);
  if (pub < Date.UTC(y, 0, 1) - PRE_START_DAYS * DAY_MS) return false;
  // An undated past production (263 West End rows carry only the id year) is not still
  // running a decade later: cap it two years past the id year (BRO-6488).
  // Announced or upcoming rows may still open late, so they keep no ceiling.
  if (/^(announced|upcoming|previews)$/i.test(show.status || '')) return true;
  return y >= new Date().getUTCFullYear() || pub < Date.UTC(y + 2, 0, 1);
}

// A review of a run lands while it is on or just after it closes; the 60-day tail only catches
// late cast-change re-reviews. Used to pick between same-title productions (BRO-7885).
const LIVE_TAIL_DAYS = 14;
function inLiveWindow(show, publishDate) {
  const pub = toDateMs(publishDate);
  const w = runWindowMs(show);
  if (Number.isNaN(pub) || !w) return false;
  const close = toDateMs(show.closingDate);
  return pub >= w[0] && (Number.isNaN(close) || pub <= close + LIVE_TAIL_DAYS * DAY_MS);
}

/**
 * Several in-window productions of ONE show (Illinoise at the Armory then St. James, Slant's
 * Sweeney Todd across four revivals): when the publish date puts exactly one of them on stage,
 * that is the production reviewed (BRO-7885). Different titles are a multi-show article, which a
 * date cannot split, so they stay ambiguous. Returns the single show or null.
 */
function resolveSameTitleByDate(candidates, publishDate) {
  if (!candidates || candidates.length < 2 || Number.isNaN(toDateMs(publishDate))) return null;
  const titles = new Set(candidates.map((s) => normTitle(s.title)));
  if (titles.size !== 1) return null;
  const live = candidates.filter((s) => inLiveWindow(s, publishDate));
  return live.length === 1 ? live[0] : null;
}

/** An undated item (or one dated only by sitemap lastmod) whose candidates are all one show: its page date would decide. */
function dateWouldResolve(result) {
  return result.bucket === 'ambiguous' && (!result.publishDate || result.dateSoft) && !!result.sameTitleCandidates;
}

/**
 * url -> Set(showId) for everything we hold. Each entry: {showId, url, altUrls?}.
 * Review files (flagged or not) and reviews.json both feed it; a URL filed under two
 * shows keeps both ids.
 */
/** outletId|showId -> URLs we hold, for the held-alt-url check. */
function buildOutletShowIndex(entries) {
  const index = new Map();
  for (const e of entries || []) {
    if (!e || !e.showId || !e.outletId) continue;
    const k = `${e.outletId}|${e.showId}`;
    if (!index.has(k)) index.set(k, []);
    if (e.url && !index.get(k).includes(e.url)) index.get(k).push(e.url);
    else if (!e.url) index.get(k).push('(no url)');
  }
  return index;
}

function buildCorpusIndex(entries) {
  const index = new Map();
  for (const e of entries || []) {
    if (!e || !e.showId) continue;
    for (const u of [e.url, ...(Array.isArray(e.altUrls) ? e.altUrls : [])]) {
      if (!u) continue;
      const k = urlKey(u);
      if (!index.has(k)) index.set(k, new Set());
      index.get(k).add(e.showId);
    }
  }
  return index;
}

/**
 * BRO-7999 R2: split the corpus into URLs a live (includable) file holds and URLs held ONLY by
 * files an exclusion rule keeps off the site. A row carries `excludedRule` (explainExclusion's
 * name for it) when excluded; reviews.json rows never do, so a URL reviews.json lists is live.
 * The census counts the excluded-only ones as their own bucket, outside recall, so a review we
 * hold but keep hidden stops reading as covered.
 */
function buildCorpusIndexes(entries) {
  const live = buildCorpusIndex((entries || []).filter((e) => e && !e.excludedRule));
  const all = buildCorpusIndex(entries);
  const excludedOnly = new Map();
  for (const [k, ids] of all) if (!live.has(k)) excludedOnly.set(k, ids);
  return { live, excludedOnly };
}

/** Held-excluded rows never leave the process: no URL, headline or date reaches a committed file. */
function publicResults(results) {
  return (results || []).filter((r) => r && r.bucket !== 'held-excluded');
}

/**
 * True when text holds needle as a whole URL or filename. A longer slug that merely starts with it
 * ("/review-cats" inside "/review-cats-uk-tour") is another review, and counting it stopped two outlets'
 * London listings from being written at all (BRO-10023). A query, fragment or trailing slash still counts.
 */
function holdsWhole(text, needle) {
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) {
    if (!/[\w%~-]/.test(text[i + needle.length] || '')) return true;
  }
  return false;
}

/** Throws when a report or manifest about to be committed carries a held-excluded row. */
function assertNoHeldExcludedRows(doc, excludedStrings) {
  // Value check: no excluded URL or filename may appear anywhere in the serialized document (nested values included).
  if (excludedStrings && excludedStrings.size) {
    const blob = JSON.stringify(doc || {});
    for (const x of excludedStrings) if (x && holdsWhole(blob, JSON.stringify(x).slice(1, -1))) throw new Error('an excluded review URL or filename would be written: only the count is public');
  }
  const bad = (v) => Array.isArray(v) && v.some((r) => r && typeof r === 'object' && r.bucket === 'held-excluded');
  for (const [k, v] of Object.entries(doc || {})) {
    if (bad(v)) throw new Error(`held-excluded rows must not be written (${k}): only the count is public`);
  }
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#039;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&mdash;/g, '\u2014').replace(/&ndash;/g, '\u2013').replace(/&[lr]squo;/g, "'").replace(/&[lr]dquo;/g, '"').replace(/&hellip;/g, '...')
    .replace(/&amp;/g, '&');
}

function metaContent(html, prop) {
  const esc = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const a = new RegExp(`<meta[^>]+(?:property|name)=["']${esc}["'][^>]*content=["']([^"']*)["']`, 'i').exec(html);
  if (a) return a[1];
  const b = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${esc}["']`, 'i').exec(html);
  return b ? b[1] : null;
}

/**
 * Headline, publish date and description from an article page: og/meta tags first,
 * then JSON-LD. dateModified is only a fallback (NYTG pages carry nothing else) and is
 * marked so the report can say the date is soft.
 */
/**
 * The critic a page's JSON-LD Review names, or null. Listing pages carry a Review with an
 * empty author. Walks every ld+json block (arrays, @graph); skips itemReviewed so a
 * playwright's name on the reviewed work never counts.
 */
function jsonLdReviewAuthor(html) {
  const names = [];
  const isReview = (t) => (Array.isArray(t) ? t : [t]).some((x) => /Review$/.test(String(x || '')));
  const authorNames = (a) => (Array.isArray(a) ? a : [a]).map((x) => (typeof x === 'string' ? x : x && x.name)).filter((n) => typeof n === 'string' && n.trim());
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    if (isReview(node['@type'])) names.push(...authorNames(node.author));
    for (const [k, v] of Object.entries(node)) if (k !== 'itemReviewed' && k !== 'author') walk(v);
  };
  const re = /<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi;
  for (let m; (m = re.exec(String(html || ''))); ) {
    try { walk(JSON.parse(m[1])); } catch { /* malformed block */ }
  }
  return names.length ? decodeEntities(names[0]).trim() : null;
}

function extractPageMeta(html) {
  const s = String(html || '');
  const og = metaContent(s, 'og:title');
  const tag = (/<title[^>]*>([^<]*)<\/title>/i.exec(s) || [])[1];
  // Titles often end with og:site_name ("Kinky Boots — Off Off Online"); strip exactly that.
  const site = metaContent(s, 'og:site_name');
  const stripSite = (t) => (site ? t.replace(new RegExp(`\\s+[-|\u2013\u2014]\\s+${decodeEntities(site).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i'), '') : t);
  const title = og ? stripSite(decodeEntities(og)) : tag ? stripSite(decodeEntities(tag)) : null;
  const description = metaContent(s, 'og:description') || metaContent(s, 'description');
  let date = metaContent(s, 'article:published_time') || (/"datePublished"\s*:\s*"([^"]+)"/.exec(s) || [])[1] || null;
  let dateSoft = false;
  if (!date) {
    date = metaContent(s, 'article:modified_time') || (/"dateModified"\s*:\s*"([^"]+)"/.exec(s) || [])[1] || null;
    dateSoft = !!date;
  }
  const reviewAuthor = jsonLdReviewAuthor(s);
  return {
    headline: title ? title.trim() : null,
    description: description ? decodeEntities(description).trim() : null,
    publishDate: date ? String(date).slice(0, 10) : null,
    dateSoft,
    reviewAuthor: reviewAuthor ? decodeEntities(reviewAuthor).trim() || null : null,
  };
}

// Headline shapes that are lists, news or features, never one show's review.
const NOT_REVIEW_RE = /\b(best (?:of|shows|plays|musicals|theater|theatre)|top \d+|\d+ (?:best|shows|plays|musicals)|round-?up|what to see|shows to see|recap|interview|obituar|dies at|tony (?:award )?(?:nominations|predictions|winners)|announce[sd]?|cast(?:ing)? (?:announced|set)|first look|photos?:|video:|podcast|newsletter|gift guide)\b/i;
const BOOK_FILM_RE = /\b(book review|film review|movie review|tv review|album review|cast album|concert review|opera review|dance review|season \d+|episode|tony awards? (?:telecast|broadcast|ceremony|show)|the (?:\d{4}|\d+(?:st|nd|rd|th)(?: annual)?) tony awards|(?:pro-?shot|filmed|film|screen|movie) (?:capture|version|adaptation)|(?:on|streaming on) (?:disney\+|netflix|hbo|max|hulu|amazon|prime video|pbs|apple tv)|metropolitan opera|the met opera|\bat the met\b|broadway by the year)\b/i;
// Review categories also contain closing/casting notices (Theater Pizzazz).
const PRODUCTION_NEWS_RE = /\bwill (?:close|open|join|star|begin)\b|^new production of\b/i;
function multiShowHeadline(headline) {
  // Theater Life rates each show in its headline, including shows absent from our catalog.
  if ((headline.match(/\*{1,5}(?:\s*1\/2)?/g) || []).length > 1) return true;
  // Paired quoted titles in review columns; a comparison elsewhere in the prose is not enough.
  return /[‘“"'][^‘’“”"']+[’”"']\s*(?:,?\s+and|&)\s*[‘“"'][^‘’“”"']+[’”"']\s*[:;,]/i.test(headline);
}

/**
 * Is this item a theater review? `sourceSaysReview` is true when the enumeration source
 * already filters to reviews (a WP reviews category, a /reviews/ path).
 */
/** "https://x.com/article/theater-review-giant-broadway.html" -> "theater review giant broadway". */
function slugHeadline(url) {
  const last = String(url || '').replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').pop() || '';
  return decodeURIComponent(last).replace(/\.(?:html?|php)$/i, '').replace(/[-_]+/g, ' ').trim();
}

function classifyItem(item, { sourceSaysReview = false } = {}) {
  const text = `${item.headline || ''} ${item.url || ''}`;
  if (multiShowHeadline(item.headline || '')) return { review: false, reason: 'multi-show-headline' };
  if (PRODUCTION_NEWS_RE.test(item.headline || '') || /\bwill play\s+(?:the role of\s+)?[A-Z]/.test(item.headline || '')) return { review: false, reason: 'list-or-news-headline' };
  if (NOT_REVIEW_RE.test(item.headline || '')) return { review: false, reason: 'list-or-news-headline' };
  if (BOOK_FILM_RE.test(text)) return { review: false, reason: 'other-medium' };
  if (sourceSaysReview) return { review: true, reason: 'source' };
  if (/\breview(?:ed|s)?\b/i.test(text.replace(/[-_/]/g, ' '))) return { review: true, reason: 'review-word' };
  return { review: false, reason: 'no-review-signal' };
}

const NYC_SIGNAL_RE = /\b(broadway|off-broadway|off broadway|new york|nyc|manhattan|brooklyn|lincoln center|public theater|signature theatre|playwrights horizons|second stage|roundabout|manhattan theatre club|mtc|atlantic theater|new york theatre workshop|nytw|lct3|vineyard theatre|the shed|park avenue armory|bam\b|st\.? ann'?s warehouse|soho rep|minetta lane|new world stages|lucille lortel|cherry lane|irish repertory|mcc theater|primary stages|keen company|theatre row|59e59|la mama|the kitchen|joe's pub|york theatre|pershing square signature|daryl roth|audible'?s minetta)\b/i;
const OTHER_MARKET_RE = /\b(west end|london|chicago|goodman|steppenwolf|los angeles|l\.a\.|pasadena|la jolla|old globe|san diego|san francisco|berkeley|seattle|boston|philadelphia|houston|dallas|atlanta|denver|minneapolis|guthrie|miami|washington,? d\.?c\.?|arena stage|kennedy center|shakespeare theatre company|hartford|new haven|yale rep|williamstown|berkshire|barrington|chautauqua|toronto|stratford|national tour|north american tour|(?:first|second) national|touring production|tour at|segerstrom|scfta|ahmanson|pantages|cadillac palace|edinburgh|chichester|fountain theatre|kokandy)\b/i;

// London (BRO-6488). Venue names alone ("Almeida", "Donmar") are London signals; a UK city,
// a tour, Edinburgh or New York in the text marks another production of the same title.
const LONDON_SIGNAL_RE = /\b(west end|off-west end|london|national theatre|\bthe national\b|olivier theatre|lyttelton|dorfman|almeida|donmar|(?<!bristol )old vic|young vic|royal court|hampstead theatre|bridge theatre|barbican|southwark playhouse|menier|park theatre|arcola|bush theatre|kiln theatre|tricycle|orange tree|lyric hammersmith|soho theatre|shakespeare'?s globe|sam wanamaker|trafalgar (?:theatre|studios)|regent'?s park|jermyn street|finborough|king'?s head|hope theatre|union theatre|the other palace|charing cross theatre|hackney empire|stratford east|theatre royal stratford|battersea arts centre|riverside studios|@sohoplace|sohoplace|marylebone theatre|hampstead|richmond theatre|wilton'?s music hall|the yard theatre|gate theatre|white bear|turbine theatre|omnibus|seven dials playhouse|pleasance london|vaudeville|gielgud|wyndham'?s|noel coward|harold pinter|duke of york'?s|apollo victoria|palladium|drury lane|lyceum|adelphi|savoy theatre|garrick|criterion|playhouse theatre|ambassadors|novello|aldwych|piccadilly theatre|prince edward|prince of wales theatre|dominion|phoenix theatre|cambridge theatre|her majesty'?s|haymarket|duchess theatre|fortune theatre|st martin'?s|apollo theatre|lyric theatre|shaftesbury theatre|victoria palace|peacock theatre|sadler'?s wells|coliseum|royal opera house|london palladium)\b/i;
const UK_OTHER_RE = /\b(broadway|off-broadway|new york|manhattan|brooklyn|manchester|salford|birmingham|leeds|sheffield|liverpool|bristol|bath|chichester|edinburgh|fringe|glasgow|dundee|aberdeen|pitlochry|cardiff|swansea|belfast|dublin|newcastle|gateshead|nottingham|leicester|derby|stratford-upon-avon|oxford|cambridge arts|brighton|(?<!duke of )york\b(?!'s| theatre)|coventry|northampton|plymouth|southampton|salisbury|watford|guildford|windsor|bolton|keswick|scarborough|ipswich|colchester|exeter|hull|frinton|harrogate|lancaster|clwyd|mold|milton keynes|stoke|wolverhampton|chester|canterbury|cheltenham|malvern|norwich|bury st edmunds|leatherhead|woking|basingstoke|bromsgrove|newbury|henley|lowry|new wolsey|crucible theatre|northern stage|royal exchange|home mcr|everyman|playhouse liverpool|curve theatre|curve leicester|royal & derngate|minerva|festival theatre|birmingham rep|the rep|west yorkshire playhouse|leeds playhouse|octagon|stephen joseph|theatr|traverse theatre|citizens theatre|tron theatre|lyceum edinburgh|king'?s theatre glasgow|grand opera house|abbey theatre|gate theatre dublin|theatre by the lake|mercury theatre|watermill|nuffield|new vic|hull truck|sheffield theatres|bristol old vic|tobacco factory|theatre royal bath|ustinov|chichester festival|yvonne arnaud|marlowe|wales millennium|sherman|torch theatre|storyhouse|uk tour|national tour|on tour|touring|tour\)|tour review|international tour|paris|berlin|avignon|sydney|melbourne|toronto|chicago|los angeles)\b/i;

const SIGNAL_MARKETS = {
  nyc: { home: NYC_SIGNAL_RE, other: OTHER_MARKET_RE, homeWins: /\b(broadway|new york|nyc|manhattan|brooklyn)\b/i },
  london: { home: LONDON_SIGNAL_RE, other: UK_OTHER_RE, homeWins: /\b(?:west end|london)\b/i },
};

/** 'home' | 'other-market' | 'unknown' for the census market. */
function marketSignal(item, venues, market = 'nyc') {
  const m = SIGNAL_MARKETS[market] || SIGNAL_MARKETS.nyc;
  const hay = `${item.headline || ''} ${item.description || ''}`;
  if (market === 'nyc' && /\bChicago\s+(?:theat(?:er|re)|Shakespeare)\b/i.test(item.headline || '')
    && !/\b(new york|nyc|manhattan|brooklyn)\b/i.test(item.headline || '')) return 'other-market';
  // "Broadway" often advertises a touring hit, rather than locating this production.
  if (market === 'nyc' && /\b(?:(?:national|north american|international|uk) tour|on tour|touring production|tour review)\b/i.test(item.headline || '')
    && !/\b(new york|nyc|manhattan|brooklyn)\b/i.test(item.headline || '')) return 'other-market';
  // London: the headline names the venue and city ("X review – Royal Exchange,
  // Manchester"); a standfirst's "after its Chichester run" must not outvote it.
  // The staged venue ("Hamlet review – Bristol Old Vic", "(Dominion Theatre)") decides
  // first: a West End house outvotes a city in the play's title ("An American in Paris").
  const hint = market === 'london' ? venueHint(item.headline) : null;
  if (hint) {
    if (m.other.test(hint) && !m.homeWins.test(hint)) return 'other-market';
    if (m.home.test(hint)) return 'home';
  }
  const otherHay = market === 'london' && item.headline && (m.other.test(item.headline) || m.home.test(item.headline)) ? item.headline : hay;
  if (m.other.test(otherHay) && !m.homeWins.test(otherHay)) return 'other-market';
  if (m.home.test(hay)) return 'home';
  const low = hay.toLowerCase();
  if (venues && venues.some((v) => v && low.includes(v))) return 'home';
  return 'unknown';
}

function nycSignal(item, nycVenues) {
  const hay = `${item.headline || ''} ${item.description || ''}`;
  if (OTHER_MARKET_RE.test(hay) && !/\b(broadway|new york|nyc|manhattan|brooklyn)\b/i.test(hay)) return 'other-market';
  if (NYC_SIGNAL_RE.test(hay)) return 'nyc';
  const low = hay.toLowerCase();
  if (nycVenues && nycVenues.some((v) => v && low.includes(v))) return 'nyc';
  return 'unknown';
}

/** Venue phrases of the market's shows, long enough not to collide with common words. */
function nycVenuePhrases(shows, market = 'nyc') {
  const set = new Set();
  for (const s of shows || []) {
    if (!isMarketShow(s, market) || !s.venue) continue;
    const v = String(s.venue).toLowerCase().replace(/\s*\(.*\)$/, '').trim();
    if (v.length >= 10) set.add(v);
  }
  return [...set];
}

/**
 * A one-word variant cut from a longer title ("David" from "David, A New Musical") must
 * stand alone in the headline: followed by punctuation, the end, a lowercase word, or the
 * title's own next word. A capitalized stranger makes it part of another name ("David
 * Geffen Hall", "Empire Records"). Title-case headlines capitalize every word, so a
 * capitalized function word or headline verb ("Empire Is", "Phantom Returns") still
 * counts as standing alone, as does a cut the headline writes in caps ("EMPIRE DELIVERS").
 * Any other capitalized follower ("Grenfell Looks at") leaves the item unmatched rather
 * than filed against the wrong show. If the raw headline never shows the variant (the
 * normalizer folds characters this regex does not), the match is kept.
 */
const HEADLINE_FOLLOWERS = new Set(('a an and are as at by does for from gets has hits in is isnt its makes ' +
  'of on opens or returns review reviews revival soars stuns takes the to was with dazzles delivers ' +
  'arrives comes lands shines falls fails struggles wows reaches').split(' '));
function shortVariantStandsAlone(headline, title, variant, slugGuard = false) {
  const words = normalizeForMention(title).split(' ');
  if (variant.includes(' ') || (slugGuard && words.length < 2)) return true;
  const nextTitleWord = words[words.indexOf(variant) + 1];
  const raw = foldDiacritics(String(headline)).replace(/[‘’]/g, "'");
  // An all-caps headline carries no casing signal, so keep the match.
  if (!/[a-z]/.test(raw)) return true;
  const esc = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // An all-lowercase headline (built from a URL slug) carries none either: the short
  // variant must lead it ("this beautiful future review" is not Beautiful, BRO-6488).
  if (slugGuard && !/[A-Z]/.test(raw)) return new RegExp(`^\\s*(?:review\\W+)?${esc}(?![a-z0-9])`, 'i').test(raw);
  const re = new RegExp(`(?<![a-z0-9])${esc}(?![a-z0-9])(?:\\s+([a-z0-9']+))?`, 'gi');
  let seen = false;
  for (const m of raw.matchAll(re)) {
    seen = true;
    // A full one-word title still collides with prose ("every small choice") and
    // names ("Daphne Rubin-Vega"). Quoted lowercase titles remain valid.
    if (words.length === 1 && /^[a-z]+$/.test(variant) && /[A-Z]/.test(raw) && /^[a-z]/.test(m[0])
      && !/[‘“"']/.test(raw.charAt(m.index - 1))) continue;
    const next = m[1] && m[1].toLowerCase();
    const cutInCaps = variant.length > 1 && !/[a-z]/.test(m[0].slice(0, variant.length));
    if (!next || !/^[A-Z]/.test(m[1]) || next === nextTitleWord || cutInCaps
      || HEADLINE_FOLLOWERS.has(next.replace(/'/g, ''))) return true;
  }
  return !seen;
}

/**
 * Second-stage match, census only: the poller's matcher deliberately skips common-word
 * titles (Giant, Soon, Just in Time) and needs the full catalog title ("Beaches, A New
 * Musical"), so a review headline that names the show plainly goes unmatched. Here the
 * item is already known to be a review and dated, so a headline that mentions a title
 * variant of a show whose run window holds the date is good evidence. Undated items
 * never take this path.
 */
function variantMatches(item, shows, { london = false } = {}) {
  if (Number.isNaN(toDateMs(item.publishDate)) || !item.headline) return [];
  const headline = String(item.headline).replace(/^\s*(?:(?:theat(?:er|re)|broadway|bww)\s+)?review\s*:\s*/i, '');
  const hits = shows.filter((s) => {
    if (!s.title || !runWindowMs(s) || !inRunWindow(s, item.publishDate)) return false;
    const v = textMentionsTitle(headline, s.title);
    return v && shortVariantStandsAlone(headline, s.title, v, london) && (london || !titleOnlyInVenue(s, headline, [], true));
  });
  // "Henry VI" and "Henry VI: A Trilogy" both hit: keep the longest titles only.
  const longest = Math.max(0, ...hits.map((s) => s.title.length));
  return hits.length > 1 ? hits.filter((s) => !hits.some((o) => o !== s && o.title.length > s.title.length && o.title.toLowerCase().includes(s.title.toLowerCase()))) : hits.filter((s) => s.title.length <= longest);
}

function slugOf(url) {
  try { return new URL(url).pathname; } catch { return String(url || ''); }
}

/**
 * Bucket one enumerated item.
 * @param {Object} item       {url, headline, publishDate, description, sourceSaysReview}
 * @param {Object} ctx        {shows (NYC shows), allShows, corpus (buildCorpusIndex), nycVenues}
 */
const TITLE_STOP = new Set(['the', 'a', 'an', 'and', 'of', 'in', 'on', 'at', 'to', 'for', 'new', 'musical', 'play']);
function normTitle(t) {
  return foldDiacritics(String(t || '')).toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[’']s\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}
/** Every significant word of the show's title (parenthetical included) appears in text. */
function titleWordsAppear(show, text) {
  if (!show) return false;
  // "School Girls; Or, The African Mean Girls Play": the main title alone is enough.
  const main = String(show.title || '').split(/\s*[;:]\s*|\s+[-–—]\s+/)[0];
  // Two words at least: a one-word main title ("Clara") is too loose to clear a misfile.
  if (main && main !== show.title && main.trim().split(/\s+/).length >= 2 && titleWordsAppear({ title: main }, text)) return true;
  const words = foldDiacritics(String(show.title || '')).toLowerCase().replace(/[’']s\b/g, '').split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !TITLE_STOP.has(w));
  if (!words.length) return false;
  const hay = ` ${foldDiacritics(String(text || '')).toLowerCase().replace(/[’']s\b/g, '').replace(/[^a-z0-9]+/g, ' ')} `;
  return words.every((w) => hay.includes(` ${w} `));
}

/**
 * The show's title shows up only inside a venue name ("The Bridge" in "Guys and Dolls review,
 * Bridge Theatre"): strip the market's venue phrases and "<title> theatre", then re-check the
 * title words (BRO-6488: 16 false London Theatre gaps against the-bridge-off-west-end-2026).
 */
function titleOnlyInVenue(show, text, venues, requireVenuePhrase = false) {
  const t = normTitle(show && show.title).replace(/^the /, '');
  if (!t) return false;
  let hay = ` ${normTitle(text)} `;
  if (!hay.includes(` ${t} `)) return false;
  const phrases = [...(venues || []).map(normTitle), `${t} theatre`, `${t} theater`].filter((v) => v && ` ${v} `.includes(` ${t} `));
  if (!phrases.length) return false;
  // Raw headlines omit parenthetical words after normTitle. Only the new headline
  // guards require a venue to actually appear; existing headline+slug checks keep
  // their matching behaviour (including short, punctuation-only title words).
  if (requireVenuePhrase && !phrases.some((v) => hay.includes(` ${v} `))) return false;
  for (const v of phrases.sort((a, b) => b.length - a.length)) hay = hay.split(` ${v} `).join(' | ');
  return !titleWordsAppear(show, hay);
}

const LEAD_FILLER = new Set(['theatre', 'theater', 'first', 'night', 'london', 'west', 'end', 'stage', 'musical', 'play', 'opera', 'dance', 'the']);
/** Normalised headline split at its first standalone "review": [before, after], or null. */
function splitAtReview(headline) {
  const hay = ` ${normTitle(headline)} `;
  const i = hay.indexOf(' review ');
  return i < 0 ? null : [hay.slice(0, i + 1), hay.slice(i + 7)];
}

/**
 * Slug headline "<title> <venue> review <tagline>": a title found only in the tagline is the
 * critic's phrasing ("misty bush theatre review ... how we tell stories" is not Stories;
 * "infamous jermyn street theatre review lady hamilton ..." is not Hamilton, BRO-6488).
 * A headline that opens with "review" (or "theatre review") has no lead and is left alone.
 */
function titleOnlyInTagline(show, headline) {
  // "Fringe review: Hamlet", "BWW Review: HAMLET": a label before the colon is no lead.
  const parts = splitAtReview(String(headline || '').replace(/^\s*[^:\u2013\u2014]{0,40}\breview\s*[:\u2013\u2014]\s*/i, ''));
  if (!show || !parts) return false;
  const [before, after] = parts;
  if (!before.trim().split(' ').some((w) => w && !LEAD_FILLER.has(w))) return false;
  return !titleWordsAppear(show, before) && titleWordsAppear(show, after);
}

const VENUE_NOUNS = new Set(['theatre', 'theater', 'empire', 'playhouse', 'studio', 'studios', 'warehouse', 'hall', 'coliseum', 'palladium', 'centre', 'house', 'palace']);
const VENUE_GENERIC = new Set([...LEAD_FILLER, 'at', 'of', 'on', 'in', 'a', 'an', 'and', 'with', 'new', 'arts', 'opera', 'uk', 'music', 'songs', 'festival']);
// Renamed houses and house groups: either name is the same venue.
const VENUE_ALIASES = [
  ['duke of york', 'tom stoppard'], ['comedy', 'harold pinter'], ['whitehall', 'trafalgar'],
  ['strand', 'novello'], ['queen', 'sondheim'], ['new london', 'gillian lynne'],
  ['sohoplace', 'soho place'], ['national', 'olivier', 'lyttelton', 'dorfman'],
];
/**
 * The headline names the production's venue right after the title, and it is not this
 * show's house ("aladdin hackney empire review" is a panto, not the Prince Edward Aladdin,
 * BRO-6488). Only "<title> [at] <distinctive words> <venue noun>" before "review" counts,
 * so "Hamlet, theatre review" and "hamlet west end theatre review" name no venue.
 */
function venueContradicts(show, headline) {
  if (!show || !show.venue) return false;
  const parts = splitAtReview(headline);
  const lead = parts ? parts[0] : ` ${normTitle(headline)} `;
  const t = normTitle(show.title).replace(/^the /, '');
  if (!t || !lead.includes(` ${t} `)) return false;
  // Compare word stems: "St Martin's" normalises to "martin", a slug says "martins".
  const stem = (w) => w.replace(/s$/, '');
  const words = lead.slice(lead.indexOf(` ${t} `) + t.length + 2).trim().split(' ').filter(Boolean);
  // A city or a cut-off slug fragment may follow the house ("swan theatre s 7453").
  while (words.length && /^\d+$/.test(words[words.length - 1])) words.pop();
  let at = -1;
  words.forEach((w, i) => { if (VENUE_NOUNS.has(w)) at = i; });
  if (at < 0 || words.length - at - 1 > 2) return false;
  // "The Playhouse", "the Coliseum", "Empire Sunderland": the noun is the house's name.
  const named = words.slice(0, at).filter((w) => !VENUE_GENERIC.has(w) && !/^([ivx]+|\d+)$/.test(w));
  if (['playhouse', 'coliseum', 'palladium', 'empire'].includes(words[at])) named.push(words[at]);
  if (words[at] === 'house' && words[at - 1] === 'opera') named.push('opera');
  if (!named.length) return false;
  words.length = at + 1;
  const restStr = ` ${words.map(stem).join(' ')} `;
  const venue = normTitle(show.venue);
  const venueStr = ` ${venue.split(' ').map(stem).join(' ')} `;
  const has = (str, alias) => str.includes(` ${alias.split(' ').map(stem).join(' ')} `);
  if (VENUE_ALIASES.some((g) => g.some((a) => has(venueStr, a)) && g.some((a) => has(restStr, a)))) return false;
  const venueWords = venue.split(' ').filter((w) => w.length >= 3 && !['the', 'theatre', 'theater'].includes(w));
  const restWords = new Set(named.map(stem));
  return venueWords.length > 0 && !venueWords.some((w) => restWords.has(stem(w)));
}

/**
 * Sitemap lastmod days that are a bulk re-touch, not publish dates: one day carrying at
 * least minCount items and minShare of all of them (British Theatre Guide stamps 17,853
 * of 25,623 review URLs 2022-02, BRO-6488). Those lastmods must not become soft dates.
 */
function bulkLastmodDays(items, { minCount = 200, minShare = 0.1 } = {}) {
  const byDay = new Map();
  let n = 0;
  for (const i of items || []) {
    if (!i || !i.lastmod) continue;
    const d = String(i.lastmod).slice(0, 10);
    byDay.set(d, (byDay.get(d) || 0) + 1);
    n++;
  }
  return new Set([...byDay].filter(([, c]) => c >= minCount && c >= n * minShare).map(([d]) => d));
}

function archivalYear(item, shows) {
  const m = /[-_](19\d\d|200\d|201[0-4])(?:\.html?)?\/?$/.exec(String(item.url || '').split(/[?#]/)[0]);
  if (!m) return null;
  // A year from the show's own run is no archive mark: "henry v noel coward theatre 2013"
  // reviews the 2013 production, "les miserables 1996" the 1985 London run (BRO-6488).
  const y = Number(m[1]);
  return shows.some((sh) => String(sh.title || '').includes(m[1]) || (sh.openingDate && y >= Number(String(sh.openingDate).slice(0, 4)))) ? null : m[1];
}

function bucketItem(item, ctx) {
  const cls = classifyItem(item, { sourceSaysReview: !!item.sourceSaysReview });
  // aliasKey: the held URL an outlet's own id says is this page (WhatsOnStage moved every
  // /london-theatre/reviews/x_43290.html review to /news/x_43290/ and kept the number).
  const heldIds = ctx.corpus.get(urlKey(item.url)) || (item.aliasKey && ctx.corpus.get(item.aliasKey));
  const held = heldIds ? [...heldIds] : [];
  const nycHeld = held.filter((id) => ctx.nycIds.has(id));

  const matched = findMatchingShows(item.headline || '', slugOf(item.url), ctx.shows, item.description || '', { publishDate: item.publishDate || null });
  const matchText = `${item.headline || ''} ${slugOf(item.url)}`;
  // London only: the two headline-shape guards below were measured on the London corpus.
  const london = (ctx.market || 'nyc') !== 'nyc';
  const venueMismatchIds = [];
  const collisionIds = new Set();
  const headlineFits = (s) => {
    // A show we already hold this URL under keeps its match: the guards are for gaps.
    if (heldIds && heldIds.has(s.id)) return true;
    if (!london) {
      const v = textMentionsTitle(item.headline || '', s.title);
      if ((v && !shortVariantStandsAlone(item.headline, s.title, v)) || titleOnlyInVenue(s, item.headline, ctx.nycVenues, true)) {
        collisionIds.add(s.id);
        return false;
      }
      return true;
    }
    if (titleOnlyInTagline(s, item.headline || '')) return false;
    if (venueContradicts(s, item.headline || '')) { venueMismatchIds.push(s.id); return false; }
    return true;
  };
  let inWindow = matched.filter((s) => inRunWindow(s, item.publishDate) && !titleOnlyInVenue(s, matchText, ctx.nycVenues) && headlineFits(s));
  let matchVia = inWindow.length ? 'poller-matcher' : null;
  if (inWindow.length === 0 && (cls.review || held.length)) {
    inWindow = variantMatches(item, ctx.shows, { london }).filter(headlineFits);
    if (inWindow.length) matchVia = 'title-variant';
  }
  const inIds = inWindow.map((s) => s.id);
  // A venue-mismatched show is another production, not an out-of-window one.
  const out = { bucket: null, classifyReason: cls.reason, matchVia, held, matchedIds: inIds, outOfWindowIds: matched.filter((s) => !inIds.includes(s.id) && !venueMismatchIds.includes(s.id) && !collisionIds.has(s.id)).map((s) => s.id) };
  if (venueMismatchIds.length) out.venueMismatchIds = [...new Set(venueMismatchIds)];

  // BRO-7999 R2: held only by files an exclusion rule hides. The row keeps no show ids, so the
  // bucket is a count and nothing else.
  if (held.length === 0 && ctx.corpusExcluded) {
    const exIds = ctx.corpusExcluded.get(urlKey(item.url)) || (item.aliasKey && ctx.corpusExcluded.get(item.aliasKey));
    if (exIds && exIds.size) return { bucket: 'held-excluded', classifyReason: cls.reason, matchVia: null, held: [], matchedIds: [], outOfWindowIds: [] };
  }

  if (held.length > 0) {
    if (nycHeld.length === 0) { out.bucket = 'held-other-market'; return out; }
    if (inIds.some((id) => heldIds.has(id))) {
      out.bucket = 'held';
      // Preserve the explanation for coverage held only through production continuity.
      const pub = toDateMs(item.publishDate);
      if (inWindow.filter(s => heldIds.has(s.id)).every(s => {
        const w = runWindowMs(s);
        return w && (pub < w[0] || pub > w[1]) && isWithinPriorRun(item.publishDate, s.priorRuns);
      })) out.matchVia = 'held-prior-run';
    }
    else if (inIds.length > 0) {
      // The matcher can name another show while missing ours ("Innovative Touch to a
      // Top-Notch Othello" -> Touch, held under Bedlam's Othello). A held show whose
      // title words all appear is the matcher's miss, not a misfile, unless the matched
      // show has the SAME title (a different production: Illinoise Armory vs Broadway).
      const byId = new Map(ctx.shows.map((s) => [s.id, s]));
      const titleOf = (id) => normTitle((byId.get(id) || {}).title);
      const sameTitle = inIds.some((id) => nycHeld.some((h) => titleOf(h) && titleOf(h) === titleOf(id)));
      const named = nycHeld.some((h) => titleWordsAppear(byId.get(h), `${item.headline || ''} ${slugOf(item.url)}`));
      // A transfer row may carry its declared prior run's reviews (production continuity,
      // the cross-market guard's priorRuns exemption): Teeth at New World Stages holding a
      // Playwrights Horizons review is filed by design, not misfiled (BRO-6514).
      const viaPriorRun = nycHeld.some((h) => ((byId.get(h) || {}).priorRuns || []).some((run) => run && inIds.includes(run.id)));
      out.bucket = viaPriorRun || (!sameTitle && named) ? 'held' : 'misfile';
      if (out.bucket === 'held') out.matchVia = viaPriorRun ? 'held-prior-run' : 'held-title-words';
    }
    else out.bucket = 'held-unmatched';
    return out;
  }
  if (!cls.review) { out.bucket = 'not-review'; return out; }
  // Vulture's archive republishes old criticism under new URLs ("beverly-hills-cop-ii-
  // review-david-denby-1987" matched David by the critic's name). A pre-2015 year ending
  // the slug marks it, unless it is part of the matched show's title ("1776"). A year in
  // the headline alone does not: revival reviews name the original ("Shanley's 1983 drama").
  if (inWindow.length && archivalYear(item, inWindow)) { out.bucket = 'not-review'; out.classifyReason = 'archival'; return out; }
  // A regional or touring production of an NYC title ("HAMILTON (National Tour in
  // Houston)") matches the NYC show by title and date; it is not a review of it. Outlets
  // that mostly cover other markets (requireNycSignal) need a positive NYC signal.
  const market = ctx.market || 'nyc';
  const sm = SIGNAL_MARKETS[market] || SIGNAL_MARKETS.nyc;
  const raw = marketSignal(item, ctx.nycVenues, market);
  const home = raw === 'home';
  const sig = home ? (market === 'nyc' ? 'nyc' : 'home') : raw;
  out.nycSignal = sig;
  // For those outlets a market word in the headline itself wins over "Broadway" in the
  // blurb ("'Putnam County Spelling Bee' at Kennedy Center", blurb: "the Broadway hit").
  const regionalOutletMiss = item.requireNycSignal && (!home || sm.other.test(item.headline || ''));
  // London keeps every other-market review in the manifest with its market, so the owner
  // can size a regional/touring/Edinburgh expansion (BRO-6488); NYC behaviour is unchanged.
  const otherBucket = market === 'nyc' ? 'not-review' : 'other-market-review';
  if (inIds.length && (sig === 'other-market' || regionalOutletMiss)) {
    out.bucket = otherBucket;
    out.classifyReason = sig === 'other-market' ? 'other-market' : 'no-nyc-signal';
    if (market !== 'nyc') Object.assign(out, itemMarket(item));
    return out;
  }
  if (inIds.length === 1) {
    const other = ctx.outletShowUrls && ctx.outletShowUrls.get(`${item.outletId}|${inIds[0]}`);
    out.bucket = other && other.length ? 'held-alt-url' : 'gap';
    if (other && other.length) out.altUrls = other.slice(0, 3);
    return out;
  }
  if (inIds.length > 1) {
    const byId = new Map(ctx.shows.map((s) => [s.id, s]));
    const cands = inIds.map((id) => byId.get(id)).filter(Boolean);
    const pick = resolveSameTitleByDate(cands, item.publishDate);
    if (pick && !item.dateSoft) {
      out.matchedIds = [pick.id];
      out.matchVia = 'date-resolved';
      out.outOfWindowIds = [...out.outOfWindowIds, ...inIds.filter((id) => id !== pick.id)];
      const other = ctx.outletShowUrls && ctx.outletShowUrls.get(`${item.outletId}|${pick.id}`);
      out.bucket = other && other.length ? 'held-alt-url' : 'gap';
      if (other && other.length) out.altUrls = other.slice(0, 3);
      return out;
    }
    out.bucket = 'ambiguous';
    if (cands.length === inIds.length && new Set(cands.map((s) => normTitle(s.title))).size === 1) out.sameTitleCandidates = true;
    return out;
  }
  // A London item naming a regional venue is an other-market review, whatever a same-titled
  // West End show's dates say ("Calendar Girls at New Wolsey Theatre").
  if (out.outOfWindowIds.length > 0 && !(market !== 'nyc' && sig === 'other-market')) { out.bucket = 'out-of-window'; return out; }
  // BRO-9648: an outlet that covers only New York files a review with no market word, no other-market
  // word and no show match as a catalog gap: a production missing from shows.json is the likely reason.
  // Without this, small off-off shows never reached the weekly catalogue-gap step.
  const nycOnly = market === 'nyc' && item.nycFocused === true && sig === 'unknown';
  const asGap = (home || nycOnly) && !regionalOutletMiss;
  out.bucket = asGap ? 'catalog-gap' : sig === 'other-market' ? otherBucket : 'not-review';
  if (!asGap) out.classifyReason = sig === 'other-market' ? 'other-market' : 'no-nyc-signal';
  else if (nycOnly && !home) out.classifyReason = 'nyc-focused-outlet-inferred';
  if (market !== 'nyc' && (out.bucket === 'catalog-gap' || out.bucket === 'other-market-review')) Object.assign(out, itemMarket(item));
  return out;
}

/**
 * Where an unmatched UK review was staged, for the catalog-gap summary (BRO-6488):
 * {itemMarket: west-end | off-west-end | london | edinburgh | touring | regional-uk | nyc |
 * international | unknown, venueHint}. The venue hint is the text after "review –" (Guardian,
 * Telegraph), "review at" (The Stage), or a parenthesis (WhatsOnStage), when present.
 */
const WEST_END_HOUSES_RE = /\b(gielgud|wyndham'?s|noel coward|harold pinter|duke of york'?s|apollo victoria|palladium|drury lane|lyceum|adelphi|savoy|garrick|criterion|playhouse theatre|ambassadors|novello|aldwych|piccadilly theatre|prince edward|prince of wales|dominion|phoenix theatre|cambridge theatre|her majesty'?s|his majesty'?s|haymarket|duchess|fortune theatre|st martin'?s|apollo theatre|lyric theatre|shaftesbury|victoria palace|sondheim theatre|queen'?s theatre|gillian lynne|new london theatre|london coliseum|vaudeville|sohoplace|old vic|national theatre|olivier|lyttelton|dorfman|barbican|bridge theatre|trafalgar theatre|theatre royal haymarket|peacock|savoy)\b/i;
function venueHint(headline) {
  const h = String(headline || '');
  const m = /\(([^)]{3,60})\)\s*$/.exec(h)
    || /\breview\b\s*[–—:|-]+\s*(.{3,80}?)\s*(?:[–—|]|$)/i.exec(h)
    || /\breview\s+(?:at|of [^,]+ at)\s+(.{3,80}?)\s*(?:[–—|]|$)/i.exec(h);
  return m ? m[1].trim() : null;
}
function itemMarket(item) {
  const head = String(item.headline || '');
  const hay = `${head} ${item.description || ''}`;
  const hint = venueHint(head);
  const v = `${hint || ''} ${head}`;
  let m = 'unknown';
  if (/\b(edinburgh|fringe)\b/i.test(head)) m = 'edinburgh';
  else if (/\b(uk tour|on tour|touring|tour\)|national tour|international tour)\b/i.test(head)) m = 'touring';
  else if (/\b(broadway|new york|off-broadway)\b/i.test(head)) m = 'nyc';
  // A city in the venue hint beats a house name it shares ("Lyceum, Sheffield", "Bristol Old Vic").
  else if (hint && UK_OTHER_RE.test(hint) && !/\b(?:west end|london)\b/i.test(hint)) m = /\b(paris|berlin|avignon|sydney|melbourne|toronto|chicago|los angeles)\b/i.test(hint) ? 'international' : 'regional-uk';
  else if (WEST_END_HOUSES_RE.test(v)) m = 'west-end';
  else if (LONDON_SIGNAL_RE.test(v)) m = 'off-west-end';
  else if (UK_OTHER_RE.test(head)) m = /\b(paris|berlin|avignon|sydney|melbourne|toronto|chicago|los angeles)\b/i.test(head) ? 'international' : 'regional-uk';
  else if (LONDON_SIGNAL_RE.test(hay)) m = 'london';
  return { itemMarket: m, venueHint: hint };
}

/** Corpus rows for the outlet, inside the census window, whose URL the enumeration never saw. */
function corpusSideMisses(corpusRows, enumeratedKeys, { sinceMs, untilMs = Infinity } = {}) {
  const misses = [];
  for (const r of corpusRows || []) {
    const pub = toDateMs(r.publishDate);
    if (!Number.isNaN(pub) && (pub < sinceMs || pub > untilMs)) continue;
    if (!r.url) { misses.push({ showId: r.showId, url: null, publishDate: r.publishDate || null, why: 'no-url' }); continue; }
    if (!enumeratedKeys.has(urlKey(r.url))) misses.push({ showId: r.showId, url: r.url, publishDate: r.publishDate || null, why: 'not-enumerated' });
  }
  return misses;
}

/** UK/US theatre season, September to August: 2013-10-02 -> "2013-14". */
function seasonOf(date) {
  const m = /^(\d{4})-(\d{2})/.exec(String(date || ''));
  if (!m) return 'undated';
  const y = Number(m[1]) - (Number(m[2]) < 9 ? 1 : 0);
  return `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
}

// ── SERP enumeration helpers (BRO-6485) ───────────────────────────────────────

/** Calendar quarters from `since` to `now`: [{dateMin, dateMax}] as Dates, dateMax the
 *  first day of the next quarter (Google's before: excludes it). One Google
 *  date window each, so a site-scoped query cannot pull a 2014 production's review into
 *  a 2024 show (the cross-production contamination discover-outlet-reviews-serp.js hit). */
function quarterWindows(since, now = new Date()) {
  const out = [];
  const s = new Date(`${String(since).slice(0, 10)}T00:00:00Z`);
  let y = s.getUTCFullYear();
  let q = Math.floor(s.getUTCMonth() / 3);
  for (;;) {
    const min = new Date(Date.UTC(y, q * 3, 1));
    if (min > now) break;
    const max = new Date(Date.UTC(y, q * 3 + 3, 1)); // exclusive: Google's before: drops that day
    out.push({ dateMin: min < s ? s : min, dateMax: max > now ? now : max });
    q += 1;
    if (q === 4) { q = 0; y += 1; }
  }
  return out;
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const iso = (y, m, d) => {
  if (!(y >= 2000 && m >= 0 && m < 12 && d >= 1 && d <= 31)) return null;
  const t = new Date(Date.UTC(y, m, d));
  return t.getUTCMonth() === m ? t.toISOString().slice(0, 10) : null; // no Feb 30 -> Mar 2
};

/**
 * Publish date for one SERP result: a date in the URL path, else the date Google prints
 * at the head of the snippet ("Mar 12, 2023 — ..." or "12 Mar 2023 ..."), else the
 * middle of the query's date window, marked soft.
 */
function serpItemDate(result, window) {
  const url = String((result && result.url) || '');
  const u = /\/(20\d{2})\/(\d{1,2})\/(\d{1,2})\//.exec(url);
  if (u) { const d = iso(+u[1], +u[2] - 1, +u[3]); if (d) return { publishDate: d, dateSoft: false }; }
  const snip = String((result && (result.snippet || result.description)) || '').slice(0, 40);
  const a = /^([A-Z][a-z]{2})[a-z]*\.? (\d{1,2}), (20\d{2})\b/.exec(snip);
  if (a && MONTHS[a[1].toLowerCase()] != null) { const d = iso(+a[3], MONTHS[a[1].toLowerCase()], +a[2]); if (d) return { publishDate: d, dateSoft: false }; }
  const b = /^(\d{1,2}) ([A-Z][a-z]{2})[a-z]* (20\d{2})\b/.exec(snip);
  if (b && MONTHS[b[2].toLowerCase()] != null) { const d = iso(+b[3], MONTHS[b[2].toLowerCase()], +b[1]); if (d) return { publishDate: d, dateSoft: false }; }
  if (!window) return { publishDate: null, dateSoft: true };
  const mid = new Date((window.dateMin.getTime() + window.dateMax.getTime()) / 2);
  return { publishDate: mid.toISOString().slice(0, 10), dateSoft: true };
}

/**
 * True when the enumeration stopped short (SERP budget or provider gone, the SERP page cap,
 * a sitemap child that failed), so the recall it yields covers only part of the outlet's output.
 */
function isIncompleteEnumeration(notes) {
  // "page 3: HTTP 503" / "page 3: fetch failed": a wp-json walk that stopped mid-listing (BRO-6514).
  // A composite source prefixes its parts' notes ("wp-json: page 3: HTTP 503"), so no failure shape anchors to ^ alone.
  // BRO-7816: the Guardian API's "2021-06-01 p1: <error>" and the CDX "<prefix>/ 2019: <error>" are written only on
  // failure, so their shape (not the error text: a timeout reads "The operation was aborted") marks the run. They were
  // not matched, so a run where every month answered 401 was filed as complete.
  return (notes || []).some((n) => /budget \d+ reached|(?:^|: )no SERP provider|(?:^|: )child |page cap|(?:^|: )page \d+: (?:HTTP|fetch failed)|(?:^|: )dated sitemaps: \d+ failed|(?:^|: )\d{4}-\d{2}-\d{2} p\d+: |[^\s:]+ \d{4}: |no URLs in any year|api key refused/.test(String(n)));
}

/** PURE. A report's enumeration status: 'unreadable', 'incomplete' or 'complete' (BRO-6488). */
function enumerationStatus(src, notes) {
  if (src && src.kind === 'unreadable') return 'unreadable';
  return isIncompleteEnumeration(notes) ? 'incomplete' : 'complete';
}

/** Worth retrying: a thrown fetch (timeout, reset), 429, or a 5xx. A 4xx is an answer. */
function isTransientFetch(status, err) {
  return !!err || status === 429 || status >= 500;
}

/** "Review: 'Giant' ... - The New York Times" -> without the trailing site name. */
function cleanSerpTitle(title, siteSuffixes) {
  const t = String(title || '').replace(/\s*(?:\.\.\.|\u2026)$/, '').trim();
  const m = /^(.*\S)\s+[-|\u2013\u2014]\s+([^-|\u2013\u2014]{2,40})$/.exec(t);
  // Strip only a suffix the outlet's results share ("- The New York Times"), never a lone
  // trailing segment, which may be the show ("Theater Review - Hamlet").
  return m && siteSuffixes && siteSuffixes.has(m[2].trim().toLowerCase()) ? m[1] : t;
}

/** Trailing " - X" segments that recur across an outlet's SERP titles (its site name). */
function commonTitleSuffixes(titles, min = 3) {
  const n = new Map();
  for (const title of titles) {
    const m = /\s+[-|\u2013\u2014]\s+([^-|\u2013\u2014]{2,40})$/.exec(String(title || '').replace(/\s*(?:\.\.\.|\u2026)$/, '').trim());
    if (m) { const k = m[1].trim().toLowerCase(); n.set(k, (n.get(k) || 0) + 1); }
  }
  return new Set([...n].filter(([, c]) => c >= min).map(([k]) => k));
}

function summarize(results) {
  const counts = {};
  const viaTitleVariant = {};
  for (const r of results) {
    counts[r.bucket] = (counts[r.bucket] || 0) + 1;
    if (r.matchVia === 'title-variant') viaTitleVariant[r.bucket] = (viaTitleVariant[r.bucket] || 0) + 1;
  }
  const heldAll = (counts.held || 0) + (counts['held-alt-url'] || 0);
  const denom = heldAll + (counts.gap || 0) + (counts.misfile || 0);
  // recallWithCatalog also counts NYC reviews of shows missing from the catalog as misses:
  // recall alone overstates coverage when the catalog is the gap (plan review 2026-10-28).
  const denomCat = denom + (counts['catalog-gap'] || 0);
  const ratio = (n, d) => (d ? Number((n / d).toFixed(3)) : null);
  return { counts, viaTitleVariant, recall: ratio(heldAll, denom), recallWithCatalog: ratio(heldAll, denomCat) };
}

/** Where a catalog-gap or other-market review would land: the venue, or the city for regional. */
function gapPlace(e) {
  const hint = String(e.venueHint || '').replace(/,?\s*(london|uk)\s*$/i, '').trim();
  return (hint || 'unknown venue').toLowerCase().replace(/\s+theatre$/, ' theatre');
}

/**
 * Catalog gaps grouped by market, then venue (or city), then year, with the review count each
 * would bring. Reviews of shows the site does not carry, summarised for the owner (BRO-6488:
 * no new shows outside the West End historical scope).
 */
function groupCatalogGaps(entries) {
  const out = {};
  for (const e of entries || []) {
    const m = e.itemMarket || 'unknown';
    const place = gapPlace(e);
    const year = String(e.publishDate || '').slice(0, 4) || 'undated';
    out[m] = out[m] || { reviews: 0, places: {} };
    out[m].reviews++;
    const p = (out[m].places[place] = out[m].places[place] || { reviews: 0, years: {}, outlets: {} });
    p.reviews++;
    p.years[year] = (p.years[year] || 0) + 1;
    p.outlets[e.outletId || '?'] = (p.outlets[e.outletId || '?'] || 0) + 1;
  }
  return out;
}

function catalogGapMarkdown(groups, topPlaces = 25) {
  const lines = ['| Market | Venue or city | Reviews | By year | Outlets |', '|---|---|---|---|---|'];
  for (const [m, g] of Object.entries(groups).sort((a, b) => b[1].reviews - a[1].reviews)) {
    lines.push(`| **${m}** | (all) | ${g.reviews} | | |`);
    const places = Object.entries(g.places).sort((a, b) => b[1].reviews - a[1].reviews);
    for (const [place, p] of places.slice(0, topPlaces)) {
      const years = Object.entries(p.years).sort().map(([y, n]) => `${y}:${n}`).join(' ');
      lines.push(`| ${m} | ${place.replace(/\|/g, '/')} | ${p.reviews} | ${years} | ${Object.keys(p.outlets).length} |`);
    }
    if (places.length > topPlaces) lines.push(`| ${m} | (${places.length - topPlaces} more) | ${places.slice(topPlaces).reduce((n, [, p]) => n + p.reviews, 0)} | | |`);
  }
  return lines.join('\n');
}

/**
 * Outlets the census cannot read: no listing was enumerated (unreadable, or a paid-search source that
 * returns ~10 results a query) yet the corpus holds many of their reviews. A gap there is invisible: this
 * is how Slant's Call Me Izzy review stayed missing (BRO-7812). Advisory: the --summary prints these.
 * reports: parsed *.report.json objects. Returns [{ outletId, kind, rows, why }], biggest corpus first.
 */
/**
 * PURE. Outlets with minRows+ corpus rows whose committed report could not list them. `sources` (the live
 * SOURCES config) keeps the reason current (BRO-7816): a config reason beats the one frozen in an old report,
 * and a report that predates a readable source says it is stale and how to refresh it, never the old reason
 * (washpost printed "not yet configured" for weeks after its sitemap source landed).
 */
function blindOutlets(reports, { minRows = 100, sources = null, market = 'nyc' } = {}) {
  const out = [];
  for (const r of reports || []) {
    const src = r.source || {};
    const rows = (r.corpusSide && r.corpusSide.rowsInWindow) || 0;
    if (rows < minRows) continue;
    const unreadable = src.kind === 'unreadable' || src.status === 'unreadable';
    const searchOnly = src.kind === 'serp';
    // BRO-7816: a readable source whose last run listed nothing (every request failed; ew's 13 children) is blind too.
    const failedEmpty = !unreadable && !searchOnly && src.status === 'incomplete' && src.enumerated === 0;
    if (!unreadable && !searchOnly && !failedEmpty) continue;
    // The probed reason the config carries: a blind outlet says why, so the next session knows what to try.
    const cfg = sources && sources[r.outletId];
    if (cfg && cfg.kind !== 'unreadable' && cfg.kind !== src.kind) {
      out.push({ outletId: r.outletId, kind: src.kind, rows, stale: true,
        why: `stale report: the source is now ${cfg.kind}${cfg.proxyRetry ? ' (proxyRetry, needs a proxy key)' : ''}; refresh with node scripts/outlet-census.js --outlet=${r.outletId}${market && market !== 'nyc' ? ` --market=${market}` : ''}` });
      continue;
    }
    const reason = String((cfg && cfg.kind === 'unreadable' && cfg.reason) || src.reason || (src.notes && src.notes[0]) || '').replace(/^unreadable:\s*/, '').trim();
    let why;
    if (failedEmpty) why = `the last run listed nothing (${(src.notes || []).length} failed reads, first: ${String((src.notes || [])[0] || 'none').slice(0, 140)})`;
    else if (searchOnly && !(cfg && cfg.kind === 'unreadable')) why = 'search results only (~10 per query), cannot list an archive';
    else why = reason || 'no listing can be read';
    out.push({ outletId: r.outletId, kind: src.kind, rows, why });
  }
  return out.sort((a, b) => b.rows - a.rows || a.outletId.localeCompare(b.outletId));
}

/**
 * PURE (BRO-9595). Merge one composite source's route results (the first route to list a URL wins; a route's own review
 * flag survives as partSaysReview). results: [{ part, got: {items, notes}|undefined, threw: Error|null }] in route order.
 * A route that threw is recorded as a failed first page, so the other routes still count. Throws only when every route threw.
 * primaryFailed: the first (main) route failed AND no later route marked `fullCoverage` read; then a stale complete report
 * is not replaced by what a partial extra route found. A `fullCoverage` route (it lists the whole archive, like Front Row
 * Center's Yoast sitemaps) makes a failed main route an ordinary partial run instead of freezing the old report.
 */
function mergeCompositeParts(results) {
  const seen = new Set(); const items = []; const notes = [];
  const failed = results.map((r) => !r.got || partFailed(r.got));
  const gots = results.map((r) => r.got || { items: [], notes: [`page 1: fetch failed (${r.threw ? r.threw.message : 'no result'})`] });
  results.forEach((r, i) => {
    notes.push(...gots[i].notes.map((n) => `${r.part.kind}: ${n}`));
    for (const it of gots[i].items) { const k = urlKey(it.url); if (!seen.has(k)) { seen.add(k); const withHead = r.part.headlineFromSlug && !it.headline ? { ...it, headline: slugHeadline(it.url), headlineFromSlug: true } : it; // a route's own headlineFromSlug (the merged item no longer knows its route)
      items.push(r.part.sourceSaysReview ? { ...withHead, partSaysReview: true } : withHead); } }
  });
  if (results.length && results.every((r) => r.threw)) throw results[results.length - 1].threw;
  const coveredByFullRoute = results.some((r, i) => i > 0 && r.part.fullCoverage === true && !failed[i]);
  return { items, notes, primaryFailed: failed[0] === true && !coveredByFullRoute };
}

/**
 * PURE (BRO-9595). Every outlet the census cannot list, with the count of corpus reviews it therefore cannot check, so a
 * silent zero cannot recur: an 'unreadable' config row, a SERP-only source, or a readable source whose last run listed
 * nothing. Unlike blindOutlets (which hides outlets under 100 corpus rows) nothing is dropped for being small, and a
 * configured unreadable outlet with no report on disk still appears (rows null).
 * reports: parsed *.report.json objects; sources: the live SOURCES config. Biggest corpus first.
 */
function knownUnreachable(reports, sources, { market = 'nyc' } = {}) {
  const seen = new Set();
  const out = [];
  for (const b of blindOutlets(reports, { minRows: 0, sources, market })) { seen.add(b.outletId); out.push({ outletId: b.outletId, kind: b.kind, rows: b.rows, why: b.why }); }
  for (const [outletId, cfg] of Object.entries(sources || {})) {
    if (seen.has(outletId) || !cfg || cfg.kind !== 'unreadable') continue;
    out.push({ outletId, kind: 'unreadable', rows: null, why: String(cfg.reason || 'no listing can be read').trim() });
  }
  return out.sort((a, b) => (b.rows || 0) - (a.rows || 0) || a.outletId.localeCompare(b.outletId));
}

/**
 * PURE. A census item from one sitemap entry. ignoreLastmod sources (NYT, WSJ, Slant: lastmod is bulk-touched,
 * a whole archive on one day) keep no lastmod and carry the child sitemap URL instead, so the item is dated by
 * the month it was listed under, never by a re-touch day (BRO-7816: an old NYT review was filed in 2022).
 */
function itemFromSitemapEntry(g, src) {
  if (src && src.ignoreLastmod) return { url: g.url, sitemap: g.sitemap || null, lastmod: null };
  return { url: g.url, lastmod: g.publishDate || null };
}

/**
 * BRO-7820: write a census JSON file unless the only difference from what is on disk is `generatedAt`.
 * Every run stamps every file, so without this a weekly CI run would rewrite ~100 files for nothing.
 * Returns true when the file was written.
 */
// BRO-7820: a report whose listing could not be read ('unreadable') must not replace a previous
// report that did read it: the weekly job would otherwise trade real coverage numbers for zeros.
function shouldKeepPreviousReport(prev, next) {
  const ps = prev && prev.source && prev.source.status;
  const ns = next && next.source && next.source.status;
  // BRO-7816: an incomplete run that listed nothing (every request refused) is no better than unreadable.
  // BRO-9595: a composite whose main route failed (primaryFailed) is no better, even when an extra route listed some items.
  return ps === 'complete' && (ns === 'unreadable' || (ns === 'incomplete' && (next.source.enumerated === 0 || next.source.primaryFailed === true)));
}

/** PURE. One composite route's result: it listed nothing, or its walk stopped short with nothing listed (BRO-9595). */
function partFailed(got) {
  return !!got && got.items.length === 0 && isIncompleteEnumeration(got.notes);
}

function writeJsonUnlessOnlyStampChanged(file, obj, indent) {
  const nodeFs = require('fs');
  try {
    const old = JSON.parse(nodeFs.readFileSync(file, 'utf8'));
    if (JSON.stringify({ ...old, generatedAt: null }) === JSON.stringify({ ...obj, generatedAt: null })) return false;
  } catch { /* missing or unreadable: write it */ }
  nodeFs.writeFileSync(file, JSON.stringify(obj, null, indent) + '\n');
  return true;
}

module.exports = {
  resolveSameTitleByDate, inLiveWindow, dateWouldResolve,
  jsonLdReviewAuthor,
  writeJsonUnlessOnlyStampChanged, shouldKeepPreviousReport, partFailed, mergeCompositeParts,
  itemFromSitemapEntry,
  blindOutlets,
  knownUnreachable,
  LONDON_SIGNAL_RE,
  catalogGapMarkdown,
  groupCatalogGaps,
  slugHeadline,
  quarterWindows,
  serpItemDate,
  cleanSerpTitle,
  commonTitleSuffixes,
  isIncompleteEnumeration,
  enumerationStatus,
  isTransientFetch,
  urlKey,
  titleWordsAppear,
  buildCorpusIndex,
  buildOutletShowIndex,
  decodeEntities,
  bucketItem,
  bulkLastmodDays,
  archivalYear,
  titleOnlyInVenue,
  titleOnlyInTagline,
  venueContradicts,
  classifyItem,
  corpusSideMisses,
  buildCorpusIndexes,
  publicResults,
  assertNoHeldExcludedRows,
  extractPageMeta,
  inRunWindow,
  isNycShow,
  isMarketShow,
  itemMarket,
  marketSignal,
  nycSignal,
  seasonOf,
  venueHint,
  nycVenuePhrases,
  runWindowMs,
  summarize,
  variantMatches,
};
