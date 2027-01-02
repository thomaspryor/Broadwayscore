/**
 * venue-page-synopsis.js (BRO-8138): a synopsis source for shows TodayTix and
 * IBDB do not cover (regional, fringe, small tours). Their only own page is the
 * venue's or producer's, linked from ticketLinks / officialUrl. Pure functions
 * (CLAUDE.md section 15); the caller fetches the HTML and still runs the
 * wrong-show verifier on whatever this returns, so a venue home page that
 * advertises a different show cannot reach shows.json.
 */
'use strict';

const { isValidSynopsis } = require('./synopsis-validation');
const { decodeHtmlEntities } = require('./text-cleaning');
const { foldDiacritics } = require('./title-match');
const { extractProductionPageText, pageNamesShow: pageNamesProduction } = require('./production-page-text');

// Not the production's own page: resale, listing aggregators, social, reference databases, ticketing platforms that
// serve many productions, and the press (a critic's lede is copyrighted review text, never a synopsis). Every
// outlet in url-discovery's OUTLET_DOMAINS is also refused (venue-page-synopsis.test.mjs).
const SKIP_HOSTS = new RegExp('(^|\\.)(' + [
  'todaytix', 'ticketmaster', 'stubhub', 'vividseats', 'seatgeek', 'eventbrite', 'seatplan', 'telecharge', 'ovationtix',
  'londontheatredirect', 'londonboxoffice', 'officiallondontheatre', 'ticketweb', 'axs', 'ticketsource', 'etix', 'ludus', 'showclix', 'ticketleap', 'tickets.com', 'atgtickets', 'goldstar', 'allevents',
  'spothero', 'parkwhiz', 'parkopedia', 'theatre.reviews', 'stagedoorapp', 'nyctheatre', 'dtli', 'bbc.co.uk', 'msn', 'pressreader', 'thecourier.co.uk', 'dailyrecord',
  'google', 'facebook', 'instagram', 'tiktok', 'youtube', 'youtu', 'twitter', 'x.com', 'linkedin', 'reddit', 'pinterest', 'yelp', 'tripadvisor',
  'wikipedia', 'wikidata', 'imdb', 'ibdb', 'playbill', 'broadwayworld', 'whatsonstage', 'theatermania', 'showscore', 'show-score',
  'theatreinchicago', 'theatrereviews', 'timeout', 'thestage', 'broadway.com', 'nytimes', 'newyorker', 'vulture', 'variety',
  'theguardian', 'telegraph', 'independent.co.uk', 'standard.co.uk', 'thetimes', 'ft.com', 'wsj', 'washingtonpost', 'latimes', 'chicagotribune',
  'suntimes', 'chicagoreader', 'sfchronicle', 'bostonglobe', 'deadline', 'hollywoodreporter',
].join('|') + ')\\.', 'i');

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const LISTING_BLURB = new RegExp(`^(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\\.?,?\\s+)?(?:${MONTH}\\.?\\s+\\d{1,2}\\b|\\d{1,2}(?:st|nd|rd|th)?\\s*(?:[-\\u2013]\\s*\\d{1,2}(?:st|nd|rd|th)?\\s+)?${MONTH}\\b)|\\s[\\u00b7|]\\s`, 'i');

// Critic voice: a review lede, not production copy.
// Commerce / utility copy (parking, ticket-resale and promo blurbs) is not a story.
const COMMERCE_VOICE = /\b(?:parking|spothero|parkwhiz|promo code|coupon|box office|explore (?:insightful )?articles|go-to resource|subscribe to|newsletter|ticket prices|cheap tickets|(?:find|book|buy|get|compare|reserve|secure)\b[^.!?]{0,40}\b(?:tickets?|a spot|seats?)\b)/i;
const CRITIC_VOICE = /\b(?:[1-5](?:\.\d)?\s*(?:\/\s*5|stars?)|(?:one|two|three|four|five)[- ]stars?|performance of the (?:year|decade)|our review|reviewed by)\b|\u2605/i;

function norm(s) {
  return foldDiacritics(String(s || '')).toLowerCase().replace(/&amp;/g, '&').replace(/&#0?39;|&rsquo;|&lsquo;|[‘’]/g, "'")
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

function decode(s) {
  return decodeHtmlEntities(String(s || '')).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

// Every outlet url-discovery knows (review sites, press, blogs) is refused too, matched on the host or any parent domain.
let outletHosts = null;
function isOutletHost(host) {
  if (!outletHosts) {
    outletHosts = new Set();
    try {
      for (const d of Object.values(require('./url-discovery').OUTLET_DOMAINS || {})) {
        if (typeof d === 'string' && d) outletHosts.add(d.toLowerCase().replace(/^www\./, ''));
      }
    } catch { /* url-discovery unavailable: the static list still applies */ }
  }
  const parts = host.toLowerCase().replace(/\.$/, '').split('.');
  for (let i = 0; i < parts.length - 1; i++) if (outletHosts.has(parts.slice(i).join('.'))) return true;
  return false;
}

/** A search-result URL worth reading: https, and not an aggregator/resale/social host. */
function isOwnPageUrl(u) {
  if (typeof u !== 'string' || !/^https:\/\//i.test(u.trim())) return false;
  try {
    const h = new URL(u.trim()).hostname;
    // A public named host only: never localhost, an IP address or a single-label internal name.
    if (!h.includes('.') || /^\[|^\d+(\.\d+){3}$/.test(h) || /\.(local|internal|localhost)$/i.test(h)) return false;
    return !SKIP_HOSTS.test(h + '.') && !isOutletHost(h); } catch { return false; }
}

/** Up to 3 own-page URLs for a show: ticketLinks first, then officialUrl. https only, deduped. */
function venuePageUrls(show) {
  const out = [];
  const add = (u) => {
    if (isOwnPageUrl(u) && !out.includes(u.trim())) out.push(u.trim());
  };
  for (const l of (Array.isArray(show && show.ticketLinks) ? show.ticketLinks : [])) add(l && l.url);
  add(show && show.officialUrl);
  return out.slice(0, 3);
}

function metaContent(html, attr, name) {
  // The value ends at the quote that opened it, so apostrophes inside a double-quoted value survive.
  const val = '(?:"([^"]*)"|\'([^\']*)\')';
  const re1 = new RegExp(`<meta[^>]*${attr}=["']${name}["'][^>]*\\scontent=${val}`, 'i');
  const re2 = new RegExp(`<meta[^>]*\\scontent=${val}[^>]*${attr}=["']${name}["']`, 'i');
  const m = html.match(re1) || html.match(re2);
  return m ? decode(m[1] !== undefined ? m[1] : m[2]) : null;
}

/** True when the page's own title, headline or social title names this show. */
function pageHeadings(html) {
  return [
    (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1],
    metaContent(html, 'property', 'og:title'),
    ...[...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => m[1].replace(/<[^>]*>/g, ' ')),
  ].filter(Boolean).map(norm);
}

function pageNamesShow(html, title) {
  const t = norm(title);
  if (t.length < 4) return false;
  const heads = pageHeadings(html);
  return heads.some((h) => (` ${h} `).includes(` ${t} `));
}

const LD_PRODUCTION = /event|play|production|creativework|movie|musical|performance/i;
const LD_ORGANISATION = /organization|website|webpage|localbusiness|theatergroup|performingartstheater|place|person/i;

/** JSON-LD descriptions of the production itself; the venue's own Organization/WebSite description is site-wide boilerplate. */
function jsonLdDescriptions(html) {
  const out = [];
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const walk = (n) => {
        if (!n || typeof n !== 'object') return;
        if (Array.isArray(n)) return n.forEach(walk);
        const types = [].concat(n['@type'] || []).join(' ');
        if (typeof n.description === 'string' && LD_PRODUCTION.test(types) && !LD_ORGANISATION.test(types.replace(LD_PRODUCTION, ''))) out.push(decode(n.description));
        if (n['@graph']) walk(n['@graph']);
      };
      walk(JSON.parse(m[1]));
    } catch { /* ignore malformed JSON-LD */ }
  }
  return out;
}

/** Every description a page declares (meta, og, any JSON-LD): what a venue repeats on all its pages. */
function siteWideDescriptions(html) {
  if (typeof html !== 'string') return new Set();
  const all = [metaContent(html, 'property', 'og:description'), metaContent(html, 'name', 'description')];
  for (const m of html.matchAll(/"description"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
    try { all.push(decode(JSON.parse(`"${m[1]}"`))); } catch { /* skip */ }
  }
  return new Set(all.filter(Boolean).map(norm));
}

/**
 * A synopsis candidate from a venue/producer page, or null. Requires the page to name the show
 * (title, h1 or og:title) so a home page for the whole season is not mistaken for this production.
 */
function extractVenueSynopsis(html, show, { exclude } = {}) {
  if (typeof html !== 'string' || !html || !show || !show.title) return null;
  if (!pageNamesShow(html, show.title)) return null;
  // A page titled as a review is a critic's piece, not the production's own copy.
  if (pageHeadings(html).some((h) => /\breviews?\b|\breviewed\b/.test(h))) return null;
  const candidates = [
    metaContent(html, 'property', 'og:description'),
    metaContent(html, 'name', 'description'),
    ...jsonLdDescriptions(html),
  ].filter((c) => c && c.length >= 80 && c.length <= 700);
  for (const c of candidates) {
    // Event-listing blurbs ("Oct 4 · Woolly Mammoth Theatre Company, Washington. ...") carry a date and venue, not a story.
    if (LISTING_BLURB.test(c) || CRITIC_VOICE.test(c) || COMMERCE_VOICE.test(c)) continue;
    if (exclude && exclude.has(norm(c))) continue; // the venue says this on every page
    if (isValidSynopsis(c, { title: show.title })) return c;
  }
  return null;
}

/**
 * The page's own descriptive text (meta plus body paragraphs) as evidence for the synopsis writer, or null.
 * BRO-9542: a venue page often declares a one-line description (80-119 chars, or a date line) and tells the
 * story in the body. That line fails the 120-char synopsis floor, and the page was then thrown away: The
 * Extraordinary Nutcracker opened with an empty synopsis while its page described the plot. The page must
 * name the show in its heading and also pass production-page-text.js's identity check (title plus venue), because
 * the grounding judge trusts this text; it is never saved as is, only given to the writer.
 */
const MIN_EVIDENCE_LENGTH = 120;
function extractVenueEvidence(html, show, { url, exclude, maxChars = 750 } = {}) {
  if (typeof html !== 'string' || !html || !show || !show.title) return null;
  if (!pageNamesShow(html, show.title) || !pageNamesProduction(html, show, url)) return null;
  if (pageHeadings(html).some((h) => /\breviews?\b|\breviewed\b/.test(h))) return null;
  const text = extractProductionPageText(html).split('\n')
    .filter((l) => !CRITIC_VOICE.test(l) && !COMMERCE_VOICE.test(l) && !(exclude && exclude.has(norm(l))))
    .join('\n').slice(0, maxChars).replace(/"{3,}/g, "'").trim();
  return text.length >= MIN_EVIDENCE_LENGTH ? text : null;
}

/** Search query for a show's own production page when no link is on file. Null without a venue (too ambiguous). */
function productionPageQuery(show) {
  if (!show || !show.title || !show.venue) return null;
  return `"${show.title}" "${show.venue}"`;
}

module.exports = { norm, pageHeadings, siteWideDescriptions, SKIP_HOSTS, isOwnPageUrl, productionPageQuery, venuePageUrls, pageNamesShow, extractVenueSynopsis, extractVenueEvidence };
