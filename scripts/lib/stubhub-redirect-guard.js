'use strict';
/**
 * StubHub link guard for the nightly price refresh (BRO-8716).
 *
 * StubHub redirects many stored links (a dropped /london-city/4031 suffix, a
 * performer page folded into a /grouping/ page). The scraper's url_mismatch
 * guard refused every such page and then retried four more providers for a
 * redirect that is deterministic: 40-60s and paid calls per show, so only 5-6
 * shows fit the 4-minute budget. One stored link (oliver-west-end-2024) even
 * pointed at a different act ("oliver-hazard").
 *
 * This module decides, from the page StubHub actually served, whether it is
 * still this show's event page. The price script fetches once without the
 * generic guard and asks classifyStubhubPage() instead: a same-show redirect
 * is priced, anything else fails that show with no provider cascade.
 */

// Words StubHub adds to event slugs that are not part of a show's title.
const GENERIC_SLUG_WORDS = new Set([
  'tickets', 'the', 'musical', 'play', 'london', 'broadway', 'nyc', 'new', 'york',
  'on', 'stage', 'show', 'a', 'an', 'and', 'of', 's', 'live', 'theatre', 'theater',
  // Part/edition words ("...-cursed-child-parts-one-and-two" for the title
  // "Harry Potter and the Cursed Child") must not read as another act.
  'part', 'parts', 'one', 'two', '1', '2', 'tour', 'production', 'revival',
]);

// Path kinds that are one event family (not search, not a venue, not home).
const EVENT_KINDS = new Set(['performer', 'grouping', 'category', 'event']);

function words(text) {
  return String(text || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Parse a StubHub event URL: `/<slug>-tickets/<kind>/<id>[/...]`.
 * @returns {{slug: string, kind: string, id: string, path: string} | null}
 */
function parseStubhubEventUrl(url) {
  let u;
  try { u = new URL(url, 'https://www.stubhub.com'); } catch { return null; }
  if (!/(^|\.)stubhub\.(com|co\.uk)$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/([a-z0-9-]+)-tickets\/([a-z]+)\/(\d+)(?:\/|$)/i);
  if (!m || !EVENT_KINDS.has(m[2].toLowerCase())) return null;
  return { slug: m[1].toLowerCase(), kind: m[2].toLowerCase(), id: m[3], path: u.pathname };
}

/**
 * True when every distinctive word of the URL's slug appears in the show title.
 * "oliver-hazard" vs "Oliver!" fails on "hazard"; "juliet" vs "& Juliet" passes.
 */
function slugMatchesTitle(url, title) {
  const parsed = parseStubhubEventUrl(url);
  if (!parsed) return false;
  // "Hell's Kitchen" may be slugged hells-kitchen or hell-s-kitchen: accept both.
  const titleWords = new Set([...words(title), ...words(String(title || '').replace(/['’]/g, ''))]);
  const slugWords = words(parsed.slug.replace(/-/g, ' ')).filter(w => !GENERIC_SLUG_WORDS.has(w));
  if (slugWords.length === 0) return false;
  return slugWords.every(w => titleWords.has(w));
}

/** The canonical (or og:url) address the served page declares, or null. */
function servedPageUrl(html) {
  const s = String(html || '');
  const m = s.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i)
    || s.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i)
    || s.match(/<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i)
    || s.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:url["']/i);
  if (!m) return null;
  try { return new URL(m[1].replace(/&amp;/g, '&'), 'https://www.stubhub.com').href; } catch { return null; }
}

/**
 * Decide whether a fetched StubHub page can be priced for this show.
 *
 * @param {{storedUrl: string, title: string, html?: string, finalUrl?: string}} input
 * @returns {{ok: boolean, verdict: 'same-page'|'redirect-same-show'|'no-canonical'|'stored-link-other-act'|'other-act'|'not-event-page', servedUrl: string|null}}
 */
function classifyStubhubPage({ storedUrl, title, html, finalUrl }) {
  if (!slugMatchesTitle(storedUrl, title)) {
    return { ok: false, verdict: 'stored-link-other-act', servedUrl: null };
  }
  const servedUrl = servedPageUrl(html) || finalUrl || null;
  if (!servedUrl) return { ok: true, verdict: 'no-canonical', servedUrl: null };
  const stored = parseStubhubEventUrl(storedUrl);
  const served = parseStubhubEventUrl(servedUrl);
  if (!served) return { ok: false, verdict: 'not-event-page', servedUrl };
  if (served.path.replace(/\/$/, '') === stored.path.replace(/\/$/, '')) {
    return { ok: true, verdict: 'same-page', servedUrl };
  }
  // The slug must name this show even when the id is unchanged: StubHub
  // recycles performer ids after a show closes (validate-stubhub-urls.js).
  if (slugMatchesTitle(servedUrl, title)) {
    return { ok: true, verdict: 'redirect-same-show', servedUrl };
  }
  return { ok: false, verdict: 'other-act', servedUrl };
}

// Where each market's shows play and the currency the site shows the price
// in. The site labels a West End price with £, so only a GBP price may be
// stored for a West End show. StubHub serves our (US) fetches in USD, and a
// GB-pinned fetch failed 6 of 8 tries at 12-20s each (2026-12-03), so in
// practice West End StubHub links carry no "from" price rather than a dollar
// figure under a pound sign (BRO-8716).
const MARKET_EVENTS = {
  broadway: { city: /^(new york|new york city|manhattan)$/i, currency: 'USD' },
  'west-end': { city: /^london$/i, currency: 'GBP' },
};

/** "His Majesty's Theatre" matches "His Majesty's Theatre (formerly ...)". */
function venueMatches(showVenue, eventVenue) {
  const a = words(showVenue).filter(w => !['the', 'theatre', 'theater'].includes(w));
  if (!a.length || !eventVenue) return false;
  const b = new Set(words(eventVenue));
  return a.every(w => b.has(w));
}

function ldJsonEvents(html) {
  const events = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    const type = [].concat(node['@type'] || []).join(',');
    if (/Event\b/.test(type)) events.push(node);
    if (node['@graph']) visit(node['@graph']);
  };
  for (const m of String(html || '').matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { visit(JSON.parse(m[1])); } catch { /* malformed block: skip it */ }
  }
  return events;
}

/**
 * This show's lowest StubHub price from the page's per-event JSON-LD.
 *
 * A performer page lists the next events of every production with that name:
 * the Kansas City tour and "PARKING PASSES ONLY" listings on Phantom's London
 * page, Vienna and Oslo on Chicago's, a metal band on The Devil Wears Prada's.
 * The old rule took the minimum "lowPrice" anywhere on the page (Phantom
 * London $10 = a Kansas City parking pass). Only theatre events in the show's
 * city, in the market's currency, and not parking count (BRO-8716).
 * A MusicEvent (ABBA Voyage, but also The Devil Wears Prada the band) counts
 * only at the show's own venue; a page whose every event is a music event
 * somewhere else is another act's page (reason 'other-act-events').
 *
 * @param {string} html
 * @param {string} market - shows.json `market` ('broadway' | 'west-end')
 * @param {string} [venue] - shows.json `venue`
 * @returns {{price: number|null, events: number, matched: number, reason: string}}
 */
function extractShowPrice(html, market, venue) {
  const rule = MARKET_EVENTS[market];
  const events = ldJsonEvents(html);
  if (!rule) return { price: null, events: events.length, matched: 0, reason: 'unknown-market' };
  const prices = [];
  let matched = 0;
  let otherCurrency = 0;
  let musicElsewhere = 0;
  for (const e of events) {
    const types = [].concat(e['@type'] || []);
    const isTheatre = types.some(t => t === 'TheaterEvent' || t === 'Event');
    const isMusic = !isTheatre && types.includes('MusicEvent');
    const atVenue = venueMatches(venue, e.location?.name);
    if (isMusic && !atVenue) musicElsewhere++;
    if (!isTheatre && !(isMusic && atVenue)) continue;
    if (/parking/i.test(String(e.name || ''))) continue;
    const city = String(e.location?.address?.addressLocality || '').trim();
    if (!rule.city.test(city)) continue;
    matched++;
    for (const offer of [].concat(e.offers || [])) {
      const low = Number(offer?.lowPrice);
      if (!(Number.isFinite(low) && low > 0 && low < 5000)) continue;
      // Our fetches are served in USD, so an offer with no currency is only
      // trusted for a USD market: a West End price must say GBP.
      const currency = offer?.priceCurrency || null;
      if (currency ? currency !== rule.currency : rule.currency !== 'USD') { otherCurrency++; continue; }
      prices.push(low);
    }
  }
  if (prices.length) return { price: Math.ceil(Math.min(...prices)), events: events.length, matched, reason: 'priced' };
  return { price: null, events: events.length, matched, reason: events.length === 0 ? 'no-events' : musicElsewhere === events.length ? 'other-act-events' : matched === 0 ? 'no-event-in-city' : otherCurrency ? 'wrong-currency' : 'no-priced-event' };
}

/** The fallback validate-stubhub-urls.js writes for a broken link: a search the user can pick from. */
function stubhubSearchUrl(title) {
  return `https://www.stubhub.com/search?q=${encodeURIComponent(title)}`;
}

// The fetch tiers the nightly refresh may use, and the time one show can take.
// The full chain (Scrapingdog, Bright Data, ScrapingBee, Playwright: 45s +
// 45s + 45s + ~90s) let one bad page eat the whole 4-minute budget, so the
// script stopped starting shows with 2.5 min left and reached 5-7 shows a
// night. Bright Data served 26 of 28 StubHub pages in 1-40s in the
// 2026-12-03 dry run; ScrapingBee was the one backup (BRO-8716).
// BRO-9801: prepaid Scrapingdog first, Bright Data the one backup. Live check 2026-12-23: Scrapingdog served the
// Lost Boys event page in 1.8s and extractShowPrice read $65 (5 matched events) from it. Still two tiers, so the
// per-show deadline and start threshold are unchanged; STUBHUB_FETCH_OPTIONS holds Scrapingdog to one 45s attempt so
// a Scrapingdog timeout still leaves Bright Data its 45s inside the deadline.
const STUBHUB_FETCH_TIERS = ['scrapingdog', 'brightdata'];
const STUBHUB_FETCH_OPTIONS = Object.freeze({ skipVerify: true, tiers: STUBHUB_FETCH_TIERS, sdMaxAttempts: 1 });
const TIER_TIMEOUT_MS = 45_000;
// Start a show only with this much budget left: the worst case of
// STUBHUB_FETCH_TIERS plus 15s for parsing and the 2s spacing.
const MIN_REMAINING_MS_TO_START = STUBHUB_FETCH_TIERS.length * TIER_TIMEOUT_MS + 15_000;

/**
 * The URL to store after a fetch, or null to keep the stored link.
 * A redirect to this show's own page is written back so the next run fetches
 * it directly (a redirected fetch took 18-24s vs ~1s, every night). Only when
 * the served page lists at least one event in this show's city (reason
 * 'priced', 'no-priced-event' or 'wrong-currency'): a slug match alone is weak
 * evidence (a shell page with no events, a page of another act's music
 * events such as The Devil Wears Prada band, a page for another city). The
 * served URL is kept as served (host and query), minus a fragment and a
 * trailing slash (BRO-8716).
 * @param {{verdict: string, servedUrl: string|null}} pageVerdict - classifyStubhubPage() result
 * @param {string} [priceReason] - extractShowPrice() reason
 */
const REWRITE_EVIDENCE = new Set(['priced', 'no-priced-event', 'wrong-currency']);
function redirectRewrite(pageVerdict, priceReason) {
  if (!pageVerdict || pageVerdict.verdict !== 'redirect-same-show') return null;
  if (!REWRITE_EVIDENCE.has(priceReason)) return null;
  if (!parseStubhubEventUrl(pageVerdict.servedUrl)) return null;
  const u = new URL(pageVerdict.servedUrl);
  u.hash = '';
  u.pathname = u.pathname.replace(/\/+$/, '') || '/';
  return u.href;
}

/**
 * Should a stored price be dropped when the page loaded but gave no price?
 * A currency mismatch always: the stored figure is in the wrong currency.
 * For a non-USD market (West End) also a page with events in the city but no
 * priced offer: StubHub serves our fetches in USD, so this script can never
 * store a GBP price, and any stored one dates from the old rule that took the
 * lowest price anywhere on the page (Phantom London "22" was a Kansas City
 * parking pass). Mamma Mia's "8" and Wicked's "20" sat on the site because
 * only 'wrong-currency' cleared (BRO-8716).
 * @param {string} market - shows.json `market`
 * @param {string} reason - extractShowPrice() reason
 */
function clearsStoredPrice(market, reason) {
  if (reason === 'wrong-currency') return true;
  const rule = MARKET_EVENTS[market];
  return !!rule && rule.currency !== 'USD' && reason === 'no-priced-event';
}

/**
 * Resolve `promise`, or reject after `ms`. The providers' 45s timeouts are
 * socket-idle timeouts, so a response that trickles can run past them; a
 * show must still end inside MIN_REMAINING_MS_TO_START or the 5-minute step
 * cap kills the run before shows.json is saved (BRO-8716).
 */
function withDeadline(promise, ms, label = 'fetch') {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} exceeded ${Math.round(ms / 1000)}s deadline`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Hard per-show fetch deadline: the two tiers' timeouts.
const FETCH_DEADLINE_MS = STUBHUB_FETCH_TIERS.length * TIER_TIMEOUT_MS;

module.exports = {
  STUBHUB_FETCH_TIERS,
  STUBHUB_FETCH_OPTIONS,
  MIN_REMAINING_MS_TO_START,
  FETCH_DEADLINE_MS,
  withDeadline,
  redirectRewrite,
  clearsStoredPrice,
  MARKET_EVENTS,
  stubhubSearchUrl,
  extractShowPrice,
  parseStubhubEventUrl,
  slugMatchesTitle,
  servedPageUrl,
  classifyStubhubPage,
};
