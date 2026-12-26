'use strict';

/**
 * SERP-based official-website discovery for a show, extracted from
 * enrich-official-urls.js so scripts/ob-discovery-ticket-links.js (BRO-166)
 * can reuse the exact same domain-blocklist + scoring logic instead of
 * re-implementing it. enrich-official-urls.js now requires this module.
 */

const https = require('https');
const http = require('http');
const { serpQuery } = require('./url-discovery');
const { isLondonMarket } = require('./venue-classification');
const { foldDiacritics } = require('./title-match');

// ============================================================================
// Domain blocklist — never treat these as official show sites
// ============================================================================

// Exclude venue sites from dedicated-show SERP discovery, but allow them as
// intentional venue fallbacks in stored officialUrls (BRO-5345).
const VENUE_DOMAINS = new Set([
  'shubert.nyc', 'nederlander.com', 'roundabouttheatre.org', 'lct.org',
  'manhattantheatreclub.com', '2st.com', 'nytw.org', 'publictheater.org',
  'signaturetheatre.org', 'mintheatre.org', 'atlantictheater.org',
  'classicstage.org', 'irishrep.org', 'newworldstages.com',
]);

const BLOCKED_DOMAINS = new Set([
  // Ticket platforms
  'todaytix.com', 'telecharge.com', 'ticketmaster.com', 'broadwaydirect.com',
  'seatgeek.com', 'stubhub.com', 'vividseats.com', 'broadwaybox.com',
  'goldstar.com', 'headout.com', 'rush.app',
  // Theater/review sites
  'playbill.com', 'broadwayworld.com', 'broadway.com', 'ibdb.com',
  'theatermania.com', 'showscore.com', 'whatsonstage.com',
  'broadwayhd.com', 'bwayrush.com', 'nytimes.com', 'variety.com',
  'hollywoodreporter.com', 'vulture.com', 'timeout.com', 'theguardian.com',
  'nypost.com', 'deadline.com', 'ew.com', 'usatoday.com', 'apnews.com',
  'washingtonpost.com', 'wsj.com', 'latimes.com',
  // Reference/social
  'wikipedia.org', 'wikidata.org', 'imdb.com',
  'facebook.com', 'instagram.com', 'twitter.com', 'x.com',
  'youtube.com', 'tiktok.com', 'reddit.com', 'threads.net', 'threads.com', 'bsky.app',
  // Generic
  'yelp.com', 'tripadvisor.com', 'google.com', 'amazon.com',
  'pinterest.com', 'linkedin.com', 'tumblr.com',
  // Theater listing/guide sites (not show-specific)
  'broadway.org', 'newyorktheatreguide.com', 'theatreaccess.nyc', 'nystagereview.com',
  'newyorktheater.me', 'theatrely.com', 'stagebuddy.com',
  'londontheatre.co.uk', 'thestage.co.uk',
  // Event listing sites
  'donyc.com', 'eventbrite.com', 'dice.fm', 'songkick.com',
  // Licensing/production companies (not individual show sites)
  'concordtheatricals.com', 'mtishows.com', 'samuelfrench.com',
  'dramatists.com', 'tamswitmark.com',
  // Theater/venue sites (not show-specific)
  ...VENUE_DOMAINS,
  // City/government/tourism sites
  'cityofwhiteplains.com', 'nyc.gov', 'nyctourism.com',
  // Our own site and other aggregators
  'broadwayscorecard.com', 'exeuntnyc.com', 'stageandcinema.com',
  'ticketnews.com', 'seatplan.com', 'newyorkcitytheatre.com',
  'masterworksbroadway.com', 'filmedlivemusicals.com',
  'broadwayacrossamerica.com', 'broadway.org.uk',
  'londonsbroadwaybuzz.ca',
]);

function httpHead(url) {
  return new Promise((resolve) => {
    try {
      const urlObj = new URL(url);
      const proto = urlObj.protocol === 'https:' ? https : http;
      const reqOptions = {
        hostname: urlObj.hostname,
        path: urlObj.pathname + urlObj.search,
        method: 'HEAD',
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BroadwayScorecard/1.0)' },
        timeout: 10000,
      };
      const req = proto.request(reqOptions, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', () => resolve(-1));
      req.on('timeout', () => { req.destroy(); resolve(-1); });
      req.end();
    } catch {
      resolve(-1);
    }
  });
}

function normalizeShowName(name) {
  // Fold diacritics BEFORE stripping non-ASCII, or accented titles shred into
  // fragments that can never match ("Les Misérables" -> "les mis rables"
  // instead of "les miserables") — see task #648.
  return foldDiacritics(name).toLowerCase()
    .replace(/['\u2018\u2019]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function isBlockedDomain(url) {
  const domain = getDomain(url);
  for (const blocked of BLOCKED_DOMAINS) {
    if (domain === blocked || domain.endsWith('.' + blocked)) return true;
  }
  return false;
}

// Stored officialUrls may point to a known venue, but never to a ticket,
// review or listing site. Keep SERP's stricter isBlockedDomain unchanged.
function isBlockedOfficialUrl(url) {
  if (!isBlockedDomain(url)) return false;
  const domain = getDomain(url);
  return ![...VENUE_DOMAINS].some(venue => domain === venue || domain.endsWith('.' + venue));
}

/**
 * Build a market-appropriate SERP query for finding a show's official site.
 */
function buildSearchQuery(show) {
  const cat = show.category || 'broadway';
  const market = isLondonMarket(cat) ? 'west end' : 'broadway';

  // For short/common titles, add disambiguators
  const words = show.title.split(/\s+/).filter(w => w.length > 2);
  const needsDisambig = words.length <= 2;

  const type = show.type === 'Musical' ? 'musical' : (show.type === 'Play' ? 'play' : '');

  if (needsDisambig && type) {
    return `"${show.title}" ${market} ${type} official website`;
  }
  return `"${show.title}" ${market} official website`;
}

// Words a show's own site may add to its title in the domain. "broadway"/"nyc"
// are generic only for a New York show: babybroadway.co.uk is a London concert
// series, not the Brixton House play "Baby" (BRO-5343).
const GENERIC_DOMAIN_WORDS = ['the', 'official', 'tickets', 'show', 'play', 'musical', 'theatre', 'theater', 'live', 'on', 'stage', 'uk', 'london', 'westend', 'tour'];
const NEW_YORK_DOMAIN_WORDS = ['broadway', 'offbroadway', 'nyc', 'ny', 'newyork'];

function domainHasForeignWords(domainNorm, words, isNewYork) {
  let rest = domainNorm.replace(/(com|net|org|co|uk|nyc|london)$/, '');
  const known = [...words, ...GENERIC_DOMAIN_WORDS, ...(isNewYork ? NEW_YORK_DOMAIN_WORDS : [])].sort((a, b) => b.length - a.length);
  for (const w of known) rest = rest.split(w).join('');
  return rest.length > 3;
}

// True when the domain carries every significant title word and nothing else
// that names another production.
function domainMatchesTitle(url, showTitle, category) {
  const domainNorm = getDomain(url).replace(/[.-]/g, '');
  const showNorm = normalizeShowName(showTitle);
  const primaryTitle = showTitle.includes(':') ? normalizeShowName(showTitle.split(':')[0]) : showNorm;
  const isNewYork = !isLondonMarket(category || 'broadway');
  return [showNorm, primaryTitle].map(t => t.split(' ').filter(w => w.length > 2)).some(words =>
    words.length > 0 && words.every(w => domainNorm.includes(w)) &&
    !domainHasForeignWords(domainNorm, words, isNewYork));
}

/**
 * Check if a SERP result looks like a dedicated show website.
 * Prefer domains that contain the show name or common patterns.
 */
function scoreCandidate(url, serpTitle, showTitle, category) {
  const domain = getDomain(url);
  const showNorm = normalizeShowName(showTitle);
  // Try both full title and primary title (before colon/subtitle) to avoid
  // subtitle words diluting match ratio for short primary names
  const primaryTitle = showTitle.includes(':') ? normalizeShowName(showTitle.split(':')[0]) : showNorm;
  const wordSets = [showNorm, primaryTitle].map(t => t.split(' ').filter(w => w.length > 2));
  let score = 0;

  // Domain contains show name words (strong signal). Every title word must
  // appear: half-matching let "Peter Pan" take pangoeswrongbway.com ("pan")
  // and a lone "Baby" take babybroadway.co.uk (BRO-5343). A domain that also
  // carries a word the title lacks ("goeswrong") names another production.
  if (domainMatchesTitle(url, showTitle, category)) {
    score += 3;
  }

  // Common official site domain patterns
  if (domain.match(/broadway|musical|theplay|theshow|onstage|onbroadway/)) score += 1;
  if (domain.endsWith('.com')) score += 1;

  // SERP title contains show name
  const titleNorm = normalizeShowName(serpTitle || '');
  const titleMatches = wordSets.some(words => {
    const matchCount = words.filter(w => titleNorm.includes(w)).length;
    return words.length > 0 && matchCount >= Math.ceil(words.length * 0.5);
  });
  if (titleMatches) {
    score += 2;
  }

  // SERP title says "official" (strong signal)
  if (titleNorm.includes('official')) score += 2;

  return score;
}

// BRO-8764: to-the-playground-off-broadway-2026 (La MaMa) carried
// https://playplayground.com/nashville/about/, a Nashville play space whose
// domain spells the title. A New York or London show's own site never puts
// another city in its path, so a path segment naming one marks the page as
// someone else's. Path segments only (a domain like bostonmarriage.com is a
// title), and a city the title or venue itself names is allowed. Advisory
// only (validate-data warns): new SERP picks are already page-confirmed
// (pageConfirmsProduction, BRO-8343), which rejects that Nashville page.
// City names that are also common person or street names (Austin, Columbus,
// Portland Place) are left out.
const OFF_MARKET_CITY_SLUGS = [
  'nashville', 'atlanta', 'chicago', 'houston', 'dallas', 'denver', 'seattle',
  'phoenix', 'miami', 'orlando', 'boston', 'philadelphia', 'los-angeles', 'san-francisco',
  'san-diego', 'toronto', 'sydney', 'melbourne', 'charlotte', 'minneapolis', 'detroit', 'cleveland',
  'pittsburgh', 'baltimore', 'las-vegas', 'st-louis', 'kansas-city', 'tampa', 'raleigh',
  'cincinnati', 'indianapolis', 'milwaukee', 'salt-lake-city', 'sacramento', 'new-orleans',
  'manchester', 'birmingham', 'glasgow', 'edinburgh', 'dublin',
];
const NY_LONDON_CATEGORIES = new Set(['broadway', 'off-broadway', 'west-end', 'off-west-end']);

/** The off-market city a NY/London show's officialUrl path names, or null. */
function officialUrlOffMarketCity(url, show) {
  if (!url || typeof url !== 'string' || !show || !NY_LONDON_CATEGORIES.has(show.category || 'broadway')) return null;
  let pathname;
  try { pathname = new URL(url).pathname.toLowerCase(); } catch (_) { return null; }
  const own = `-${`${show.title || ''} ${show.venue || ''}`.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-`;
  for (const seg of pathname.split('/').filter(Boolean)) {
    let decoded = seg;
    try { decoded = decodeURIComponent(seg); } catch (_) { /* keep the raw segment */ }
    const slug = decoded.replace(/[^a-z0-9]+/g, '-');
    const city = OFF_MARKET_CITY_SLUGS.find((c) => slug === c || slug.startsWith(`${c}-`));
    if (!city) continue;
    if (own.includes(`-${city}-`)) continue;
    return city;
  }
  return null;
}

/**
 * Discover a show's official website via SERP. Returns the URL string, or
 * null when no high-confidence, reachable candidate was found.
 */
// BRO-8343: off-Broadway / off-West-End SERP hits must prove on the page itself that they are
// this production (page names the title AND the venue). Domain-only matching stored a school band
// handbook, a columnist's photo archive and a town calendar as officialUrl on five announced shows.
const PAGE_CONFIRMED_CATEGORIES = new Set(['off-broadway', 'off-west-end']);

async function defaultFetchHtml(url) {
  const { fetchPage } = require('./scraper');
  const r = await fetchPage(url, { directOnly: true }); // free HTTP only; a blocked page fails closed
  return r && r.content ? r.content : null;
}

async function pageConfirmsProduction(show, url, fetchHtml) {
  if (!PAGE_CONFIRMED_CATEGORIES.has(show.category || 'broadway')) return true;
  const { pageNamesShow } = require('./production-page-text');
  let html = null;
  try { html = await fetchHtml(url); } catch (e) { console.log(`  ⚠ could not fetch ${url} to confirm it (${e.message}); not stored`); }
  return pageNamesShow(html, show, url);
}

async function discoverOfficialUrl(show, { fetchHtml = defaultFetchHtml, serp = serpQuery, head = httpHead } = {}) {
  const query = buildSearchQuery(show);

  try {
    const results = await serp(query);
    if (!results) return null;

    // Score and filter candidates
    const candidates = [];
    for (const r of results) {
      const url = r.url;
      if (!url) continue;
      if (isBlockedDomain(url)) continue;

      const s = scoreCandidate(url, r.title || '', show.title, show.category);
      // Off-Broadway/off-west-end shows need a higher threshold — most fringe
      // productions don't have a dedicated website, so a lower bar lets SERP's
      // listing/review-site noise through as false "official sites" (BRO-166
      // widened this script's callers beyond Broadway/West End, where the
      // looser threshold was originally tuned and is safe to keep).
      const cat = show.category || 'broadway';
      const threshold = (cat === 'off-broadway' || cat === 'off-west-end') ? 5 : 3;
      // The title must be in the domain itself: a SERP title that says
      // "official" is not enough to pick a site (BRO-5343).
      if (s >= threshold && domainMatchesTitle(url, show.title, cat)) {
        candidates.push({ url, title: r.title, score: s });
      }
    }

    if (candidates.length === 0) return null;

    // Take highest-scoring candidate
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];

    // HEAD verify the URL is reachable
    const status = await head(best.url);
    if (!(status >= 200 && status < 400)) {
      console.log(`  ⚠ Best candidate for "${show.id || show.title}" returned HTTP ${status}: ${best.url}`);
      return null;
    }
    if (!(await pageConfirmsProduction(show, best.url, fetchHtml))) {
      console.log(`  ⚠ Best candidate for "${show.id || show.title}" does not name the show and venue: ${best.url}`);
      return null;
    }
    return best.url;
  } catch (e) {
    // Surface real provider/network failures — distinct from the routine
    // "SERP returned nothing high-confidence" case above, which is silent by
    // design. Without this, a SCRAPINGBEE outage looks identical to genuine
    // absence of an official site, and a caller (ob-discovery-ticket-links.js)
    // could persist a lower-confidence venue fallback during the outage
    // instead of retrying SERP discovery on the next run.
    console.log(`  ⚠ SERP error for "${show.id || show.title}": ${e.message}`);
    return null;
  }
}

module.exports = {
  BLOCKED_DOMAINS,
  httpHead,
  normalizeShowName,
  getDomain,
  isBlockedDomain,
  isBlockedOfficialUrl,
  buildSearchQuery,
  scoreCandidate,
  domainMatchesTitle,
  pageConfirmsProduction,
  discoverOfficialUrl,
  officialUrlOffMarketCity,
};
