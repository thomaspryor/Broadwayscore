/**
 * Direct Site Search Discovery for Opening Night Poller
 *
 * Searches outlet websites directly for reviews using their search endpoints.
 * Unlike SERP (Google), outlet search updates instantly when they publish.
 *
 * Two tiers of search:
 * - SSR endpoints (plain HTTP fetch, no JS needed): NY Post, The Wrap, Observer, etc.
 * - JS-rendered endpoints (need ScrapingBee with render_js): THR, Deadline, Timeout, etc.
 *
 * Falls back gracefully — if a search endpoint fails, that outlet gets
 * picked up by SERP in the next layer.
 */

const { titleMatchWords, textHasWord } = require('./title-word-match');
const { creditsFor } = require('./provider-credits');
const { sbHostCooldown } = require('./scrapingbee-host-cooldown');
const https = require('https');
require('./cloud-proxy'); // BRO-6258: route ScrapingBee through the cloud egress proxy
const http = require('http');
const { URL } = require('url');
const { isLondonMarket } = require('./venue-classification');
const { passesGenericTitleIdentity } = require('./generic-title-guard');
const { urlLooksLikeReview } = require('./review-guards');
const { cleanSearchTitle } = require('./title-normalization');
const { splitLabelledTitle } = require('./market-routing');
const { namedNonReviewReason, offTopicSectionReason } = require('./non-review-url-patterns');
const { hasNonMetOperaUrlMarker, operaHouseForVenue, isUrlYearOutsideWindow } = require('./content-filters');
const { withOperaCache } = require('./opera-discovery-cache');
const { recordSbCall } = require('./provider-telemetry');
const {
  buildWpSearchUrl, parseWpSearchResults, decideFreeSearch, isCurrentProductionPost, buildWpPostDateUrl,
  buildWpBoundedSearchUrl, parseWpPostsResults, isCleanFreeNoMatch, trustCleanFreeNoMatch,
  wpRawCount, buildWpCanaryUrl, shouldAuditCleanNoMatch, urlDatedBeforeProduction, freeSearchAnchorDate,
  WP_BOUNDED_PAGE_SIZE, WP_SEARCH_PAGE_SIZE,
} = require('./free-first-fetch');

// Helper: parse JSON response, returning empty array if the body is HTML
// (Cloudflare fallback can return HTML even after fetchSSR's challenge detection
// if BD/SB returned a different challenge variant). Logs once for visibility.
function _safeJsonArray(body, outletId) {
  if (typeof body !== 'string') return [];
  const trimmed = body.trim();
  if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) {
    console.warn(`    [opera-discovery] WARN: ${outletId} response was not JSON (got HTML, likely a residual Cloudflare/error page) — returning []`);
    return [];
  }
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    console.warn(`    [opera-discovery] WARN: ${outletId} JSON.parse failed: ${e.message.slice(0, 80)} — returning []`);
    return [];
  }
}

/**
 * Post-filter for opera-outlet fetchAndParse callbacks.
 * Applied centrally so adding outlets doesn't reinvent the same filtering.
 *
 *  - Rejects URLs matching known non-Met opera house slugs (reject-list, fails open)
 *  - Rejects URLs whose embedded year is outside ±1 year of opening (tighter than
 *    the shared isUrlYearOutsideWindow helper — opera revivals run every 3-5 years
 *    and 2023's La Traviata is a different production from 2026's, even though the
 *    shared helper would accept it within its openingYear-3 window)
 *  - Emits a WARN log to surface silent zero-result returns (pre-mortem #1 scenario:
 *    a slug-format change → empty array → indistinguishable from "no review yet")
 *
 * @param {string[]} urls - Raw URL list from outlet's fetchAndParse
 * @param {string} outletId - Outlet identifier for logging
 * @param {string} showId - Show ID for logging
 * @param {string|null} openingDate - Show's opening date (year-window filter only fires when present)
 * @returns {string[]} Filtered URLs
 */
let _showVenueById = null;
/** Venue for a show id from data/shows.json (cached; '' when unknown). */
function operaVenueForShowId(showId) {
  if (!showId) return '';
  try {
    if (!_showVenueById) {
      // shows-json-path honours SHOWS_JSON_PATH, so tests can point it at a fixture (BRO-7101 lane).
      const rows = require('./shows-json-path').readShowsList();
      _showVenueById = new Map(rows.map(r => [r.id, r.venue || '']));
    }
    return _showVenueById.get(showId) || '';
  } catch { return ''; }
}

function filterOperaUrls(urls, outletId, showId, openingDate, venue) {
  if (!Array.isArray(urls)) return [];
  // BRO-6782: a show at ROH/ENO/SFO keeps its own house's URL markers.
  const house = operaHouseForVenue(venue || operaVenueForShowId(showId));

  // Stopgap day-window gate. Sprint 3 will add a per-endpoint
  // daysSinceOpening<21 gate plus a 24h filesystem cache; in the meantime
  // this prevents the new opera endpoints from re-walking listing pages for
  // shows that opened months ago and won't get further reviews. Bounded at
  // 30 (slightly looser than Sprint 3's 21) so this stopgap doesn't have to
  // be removed when Sprint 3 lands — the tighter gate will fire first.
  if (openingDate) {
    const daysSince = Math.floor((Date.now() - new Date(openingDate).getTime()) / 86400000);
    // 21-day window per the Opera V2 plan. Met opera reviews typically land
    // within 14 days of opening; tail at 21 picks up late critics without
    // walking archives forever. Sprint 2.1 shipped a temporary 30-day
    // stopgap before the cache existed; now tightened to plan threshold.
    if (daysSince > 21) return [];
  }

  const total = urls.length;
  const openingYear = openingDate ? new Date(openingDate).getFullYear() : null;

  const filtered = urls.filter(url => {
    if (hasNonMetOperaUrlMarker(url, house).rejected) return false;
    // Tight ±1-year window for opera (vs the shared helper's ±3 year window).
    // Opera revivals are different productions worth disambiguating.
    if (openingYear) {
      const m = url.match(/\/((?:19|20)\d{2})\b/);
      if (m) {
        const urlYear = parseInt(m[1], 10);
        if (Math.abs(urlYear - openingYear) > 1) return false;
      }
    }
    return true;
  });

  if (total > 0 && filtered.length === 0) {
    console.warn(`    [opera-discovery] WARN: ${outletId} returned ${total} URLs but ALL were filtered out for ${showId || '(unknown show)'} — possible slug drift, year-filter mismatch, or genuine no-coverage`);
  }
  return filtered;
}

/**
 * Opera title normalization: strip multilingual conjunctions ("und", "et", "y",
 * "e", "and") that appear in opera titles ("Tristan und Isolde", "Romeo et Juliette",
 * "Caballeria Rusticana e Pagliacci"). Slug forms typically omit these, so keeping
 * them in title-match logic causes false rejections (Tristan und Isolde → slug
 * tristan-isolde fails standard 50%-overlap match).
 *
 * Returns a list of meaningful title words (lowercase, ≥3 chars, no conjunctions).
 */
function operaTitleWords(title) {
  if (!title) return [];
  const words = _operaWords(title);
  // BRO-6924: "Tosca - English National Opera" splits into tosca/english/
  // national/opera, so "polish-national-opera" scored 2 hits with no "tosca".
  // The head words ride along so operaTitleMatch can require the opera itself.
  const split = splitLabelledTitle(title);
  if (split) {
    // A short or stopword head ("Io", "La Cid") still needs a head word: fall
    // back to its raw tokens, and an empty list rejects every match.
    let headWords = _operaWords(split.head);
    if (!headWords.length) headWords = _operaTokens(split.head);
    Object.defineProperty(words, 'headWords', { value: headWords });
  }
  return words;
}

function _operaTokens(text) {
  return String(text || '').toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * True when `text` carries at least `minHits` of the title words and, for a
 * "<head> - <label>" title, at least one head word (BRO-6924). The label alone
 * (a company or venue name) never makes a match.
 */
function operaTitleMatch(text, titleWords, minHits) {
  const t = String(text || '');
  const tokens = new Set(_operaTokens(t));
  // A short word counts only as a whole token: "don" (Don Carlo, Don Pasquale)
  // sat inside every "london" slug, so a 1-hit outlet attached any London opera
  // review to a Don X show (BRO-6954). Words of 5+ letters still match inside a
  // longer token ("latraviata", "isoldes"), where a false hit is implausible.
  const hits = titleWords.filter(w => tokens.has(w) || (w.length >= 5 && t.includes(w))).length;
  if (hits < minHits) return false;
  if (process.env.DISABLE_OPERA_HEAD_WORD_MATCH === 'true') return true;
  const head = titleWords.headWords;
  if (!head) return true;
  // Whole tokens: "don" must not match inside "london", "tosca" inside "toscanini".
  return head.some(w => tokens.has(w));
}

function _operaWords(title) {
  const stop = new Set(['the','and','und','et','y','le','la','les','el','un','una','di','da','du','dei','der','die','das','of','for','to','at','in','on','with','from']);
  // NFD-normalize + strip diacritics BEFORE the char filter. Without this,
  // "Último Sueño" tokenizes to ["ltimo","sue"] (fragments left after \w
  // drops accented letters) instead of ["ultimo","sueno"]. Met productions
  // routinely carry French/Italian/Spanish/German titles with accents.
  return title
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !stop.has(w));
}

/**
 * Operawire WP REST search returns both announcements ("Asmik Grigorian
 * Headlines...") and actual reviews. Only review URLs carry "review" in the
 * slug/path — this predicate keeps just those.
 */
function isOperawireReviewUrl(url) {
  return !!url && /\breview\b|-review-/i.test(url);
}

/**
 * Parterre Box posts use POETIC titles/slugs ("A specter, haunting" for
 * Innocence) that a plain title/slug match would miss, but the WP excerpt
 * typically names the opera + composer + venue. Matches on combined
 * title+slug+excerpt text, requiring at least 2 opera-title-word hits (or
 * all of them, for short titles) to avoid single-word false positives
 * ("La", "Don") matching unrelated daily art-song posts.
 */
function parterrePostMatchesShow(post, showWords) {
  const title = (post.title?.rendered || '').toLowerCase().replace(/<[^>]+>/g, '');
  const slug = (post.link || '').toLowerCase();
  const excerpt = (post.excerpt?.rendered || '').toLowerCase().replace(/<[^>]+>/g, ' ');
  const text = title + ' ' + slug + ' ' + excerpt;
  return operaTitleMatch(text, showWords, Math.min(2, showWords.length));
}

/**
 * WordPress `_fields=link,title,date` search results are fuzzy full-text,
 * not a title match — a search for "Innocence" can surface an unrelated
 * Handel Festspiele Halle review that happens to rank on the term elsewhere
 * in the post. The house reject-list in filterOperaUrls only catches
 * wrong-VENUE hits; this catches wrong-OPERA hits by requiring the post's
 * own title/slug to actually mention the show (same threshold as
 * Parterre/Bachtrack above). Shared by every opera outlet whose WP REST
 * response includes a `title` field (Operawire, NYCR, Seen and Heard
 * International, The New Criterion).
 */
function wpPostMatchesShow(post, titleWords) {
  const title = (post.title?.rendered || '').toLowerCase().replace(/<[^>]+>/g, '');
  const slug = (post.link || '').toLowerCase();
  const text = title + ' ' + slug;
  return operaTitleMatch(text, titleWords, Math.min(2, titleWords.length));
}

/**
 * BRO-4899: Guardian stage-section RSS <link>s that look like reviews. RSS items
 * carry no tone tag, so keep /stage/ article URLs whose slug says "review";
 * the dispatcher's urlLooksLikeReview() then narrows to the polled show.
 * reviewsOnly (BRO-9419): the feed is the Guardian's reviews tag, so a slug without "review" is kept too
 * (/stage/2026/dec/06/global-majority-bush-theatre-london).
 */
const _sectionCache = new Map();

function extractGuardianRssReviewUrls(xml, { reviewsOnly = false } = {}) {
  const urls = [];
  const re = /<link>(https:\/\/www\.theguardian\.com\/stage\/\d{4}\/[a-z]{3}\/\d{1,2}\/[^<\s]+)<\/link>/gi;
  let m;
  while ((m = re.exec(xml || '')) !== null) if (reviewsOnly || /review/i.test(m[1].split('/').pop())) urls.push(m[1]);
  return [...new Set(urls)];
}

/**
 * BRO-4850: absolute URLs of BWW West End reviews (/westend/article/Review-*)
 * on a BWW listing page; hrefs may be root-relative or absolute.
 */
function extractBwwWestEndReviewUrls(html) {
  const urls = new Set();
  const re = /href="(?:https?:\/\/(?:www\.)?broadwayworld\.com)?(\/westend\/article\/Review-[A-Za-z0-9-]+)"/g;
  let m;
  while ((m = re.exec(html || '')) !== null) urls.add('https://www.broadwayworld.com' + m[1]);
  return [...urls];
}

/**
 * BRO-4899: absolute URLs for every href on a section page matching `pathRe`
 * (root-relative hrefs resolved against `origin`).
 */
function extractSectionLinks(html, origin, pathRe) {
  const urls = new Set();
  const re = /href="([^"#?]+)"/gi;
  let m;
  while ((m = re.exec(html || '')) !== null) {
    const href = m[1];
    if (!pathRe.test(href)) continue;
    urls.add(href.startsWith('/') ? origin + href : href);
  }
  return [...urls];
}

/**
 * Search endpoint configuration.
 * Each entry: outlet search URL template + how to extract result links.
 *
 * {TITLE} is replaced with URL-encoded show title.
 * {MARKET_KEYWORD} is replaced with market-specific keyword (broadway/london+theatre).
 * linkPattern extracts review URLs from the HTML response.
 * requiresJs: true means the search page needs JavaScript rendering.
 * market: limits which markets this endpoint is used for (omit for all markets).
 * fetchAndParse: optional async function(showTitle, market) → string[] of URLs.
 *   When present, bypasses the standard fetch+regex flow entirely.
 */
const SITE_SEARCH_ENDPOINTS = {
  // --- SSR (plain HTTP works) ---
  'nypost': {
    name: 'New York Post',
    url: 'https://nypost.com/search/{TITLE}+review/',
    domain: 'nypost.com',
    linkPattern: /href="(https:\/\/nypost\.com\/\d{4}\/\d{2}\/\d{2}\/[^"]*review[^"]*)"/gi,
    requiresJs: false,
    market: 'broadway',
  },
  'thewrap': {
    name: 'The Wrap',
    url: 'https://www.thewrap.com/?s={TITLE}+review',
    domain: 'thewrap.com',
    linkPattern: /href="(https:\/\/www\.thewrap\.com\/[^"]*review[^"]*)"/gi,
    requiresJs: false,
    market: 'broadway',
  },
  'observer': {
    name: 'Observer',
    url: 'https://observer.com/?s={TITLE}+review',
    domain: 'observer.com',
    linkPattern: /href="(https:\/\/observer\.com\/\d{4}\/\d{2}\/[^"]*review[^"]*)"/gi,
    requiresJs: false,
    market: 'broadway',
  },
  // Daily Beast search is JS-rendered and times out on ScrapingBee (March 2026).
  // ID was also wrong (daily-beast vs dailybeast). Disabled until a working endpoint is found.
  // 'dailybeast': {
  //   name: 'The Daily Beast',
  //   url: 'https://www.thedailybeast.com/search/?q={TITLE}+{MARKET_KEYWORD}+review',
  //   domain: 'thedailybeast.com',
  //   linkPattern: /href="(https:\/\/www\.thedailybeast\.com\/[^"]*)/gi,
  //   requiresJs: true,
  // },

  // --- JS-Rendered (need ScrapingBee with render_js) ---
  'hollywood-reporter': {
    name: 'The Hollywood Reporter',
    url: 'https://www.hollywoodreporter.com/?s={TITLE}+review',
    domain: 'hollywoodreporter.com',
    // Not /movies/: a film-section hit (the 1992 A Few Good Men film) was taken
    // as the 2026 Broadway review (BRO-6585). /tv/ holds a real 2012 review.
    linkPattern: /href="(https:\/\/www\.hollywoodreporter\.com\/(?!movies\/)[^"]*review[^"]*)"/gi,
    requiresJs: true,
    // BRO-7532: free WordPress REST search first; the paid render stays the fallback.
    freeWp: { base: 'https://www.hollywoodreporter.com' },
  },
  'deadline': {
    name: 'Deadline',
    url: 'https://deadline.com/?s={TITLE}+review',
    domain: 'deadline.com',
    linkPattern: /href="(https:\/\/deadline\.com\/\d{4}\/\d{2}\/[^"]*)"/gi,
    requiresJs: true,
    freeWp: { base: 'https://deadline.com' },
  },
  'timeout': {
    name: 'Time Out',
    url: 'https://www.timeout.com/search?q={TITLE}+{MARKET_KEYWORD}',
    domain: 'timeout.com',
    // Accepts absolute AND root-relative hrefs (search result cards are relative),
    // any section: London opening-night reviews live under /london/news/ (BRO-4399).
    linkPattern: /href="((?:https:\/\/www\.timeout\.com)?\/[a-z]+\/[^"]*review[^"]*)"/gi,
    normalizeUrl: (u) => (u.startsWith('/') ? `https://www.timeout.com${u}` : u),
    requiresJs: true,
    outletIdOverride: 'timeout-london', // canonical id; lets the section arm suppress this paid render
  },
  'ew': {
    name: 'Entertainment Weekly',
    url: 'https://ew.com/search/?q={TITLE}+{MARKET_KEYWORD}+review',
    domain: 'ew.com',
    linkPattern: /href="(https:\/\/ew\.com\/[^"]*review[^"]*)"/gi,
    requiresJs: true,
    // BRO-6908: the results are in the server HTML. Live test 2026-11-03: Scrapingdog's
    // plain page (1 credit) gave the same review links as a ScrapingBee render (5 credits)
    // on Hamilton, Oedipus and Cats; ScrapingBee succeeded on only 45% of EW renders.
    // Do NOT copy this to hollywood-reporter, deadline or timeout: Scrapingdog returns
    // byte-identical HTML with dynamic on or off there, and 0 links on Deadline and Time Out.
    fetchVia: 'scrapingdog-page',
  },

  // --- Vulture (JS-rendered section page, needs ScrapingBee) ---
  'vulture': {
    name: 'Vulture',
    domain: 'vulture.com',
    requiresJs: true,
    // Section page lists recent theater articles chronologically. Review slugs
    // are NOT reliably marked "review" (BRO-4715: kramer-fauci-daniel-fish-play-
    // st-anns-nyc, oneill-the-hairy-ape-irish-rep-oreilly), so extraction keeps
    // every article link minus obvious non-reviews; urlLooksLikeReview then
    // title-matches the polled show downstream.
    fetchAndParse: async () => {
      // fetchPage (Bright Data -> SB -> ...) rather than a raw SB render: the
      // SB-only path returned [] silently whenever SB failed or ran out of credits.
      const { fetchPage } = require('./scraper');
      const page = await fetchPage('https://www.vulture.com/theater/', { outletId: 'vulture' });
      const html = (page && page.content) || '';
      const urls = extractVultureTheaterArticleUrls(html);
      if (urls.length === 0) {
        console.warn('    Site search [Vulture]: WARNING — section page returned 0 links (possible structural change)');
      }
      return urls;
    },
  },

  // --- West End outlets (SSR) ---
  'whatsonstage': {
    name: 'WhatsOnStage',
    url: 'https://www.whatsonstage.com/?s={TITLE}+review',
    domain: 'whatsonstage.com',
    linkPattern: /href="(https:\/\/www\.whatsonstage\.com\/[^"]*review[^"]*)"/gi,
    requiresJs: false,
    market: 'west-end',
  },
  'times-uk': {
    name: 'The Times',
    domain: 'thetimes.com',
    requiresJs: false,
    market: 'west-end',
    // Algolia JSON API — direct POST, no JS/ScrapingBee needed
    fetchAndParse: async (showTitle) => {
      const body = JSON.stringify({
        query: `${showTitle} review theatre`,
        hitsPerPage: 10,
        attributesToRetrieve: ['url', 'headline'],
      });
      const data = await fetchJSON('https://PZGYBTWG3J-dsn.algolia.net/1/indexes/prod_articles/query', {
        method: 'POST',
        headers: {
          'x-algolia-api-key': '3835bd37d54757eda130c4055ca98c68',
          'x-algolia-application-id': 'PZGYBTWG3J',
          'Content-Type': 'application/json',
        },
        body,
      });
      const parsed = JSON.parse(data);
      return (parsed.hits || [])
        .filter(h => h.url && /^https:\/\/www\.thetimes\.com\//.test(h.url))
        .map(h => h.url);
    },
  },

  'guardian': {
    name: 'The Guardian',
    domain: 'theguardian.com',
    requiresJs: false,
    // Guardian Open Platform API — free JSON, no auth needed beyond 'test' key
    // Rate limit: 1 req/sec with 'test' key (fine for opening night use)
    fetchAndParse: async (showTitle) => {
      const q = encodeURIComponent(`${showTitle} review`);
      // show-tags=tone returns each result's tone tags so we can keep ONLY actual
      // reviews. The `{title} review` query otherwise also returns features,
      // interviews, and making-of pieces — the Guardian Jun-2 "show-reinvention"
      // feature for Girl, Interrupted was scored 76 as a review before this filter
      // (girl-interrupted 2026-06-05). Allowlisting tone/reviews drops them at the
      // source (the codebase's positive-signal pattern, cf. Variety /legit/reviews/).
      // Wrong-SHOW reviews (a real review of a different show) still pass here — that
      // is the date/title guard's job (getWrongProductionReasonFromUrl), not this.
      // BRO-4899: the shared 'test' key now returns 401, which silently zeroed this
      // arm on rent-west-end-2026 opening night. Use GUARDIAN_API_KEY when set, and
      // ALWAYS add the keyless section RSS (fresh within minutes of publish).
      const key = process.env.GUARDIAN_API_KEY || 'test';
      const url = `https://content.guardianapis.com/search?q=${q}&tag=stage/stage&show-tags=tone&api-key=${encodeURIComponent(key)}&page-size=20&order-by=relevance`;
      const urls = [];
      try {
        const parsed = JSON.parse(await fetchSSR(url));
        urls.push(...(parsed.response?.results || [])
          .filter(r => r.webUrl)
          .filter(r => (r.tags || []).some(t => t.id === 'tone/reviews'))
          .map(r => r.webUrl));
      } catch (e) {
        console.warn(`    Site search [Guardian]: API failed (${e.message}) — relying on section RSS`);
      }
      try {
        const rss = await fetchSSR(require('./opening-night-lane/lane-sources').GUARDIAN_REVIEWS_FEED);
        urls.push(...extractGuardianRssReviewUrls(rss, { reviewsOnly: true }));
      } catch (e) {
        console.warn(`    Site search [Guardian]: section RSS failed (${e.message})`);
      }
      return [...new Set(urls)];
    },
  },

  'variety': {
    name: 'Variety',
    domain: 'variety.com',
    requiresJs: false,
    // Section page /legit/reviews/ returns all recent theater reviews.
    // urlLooksLikeReview filters to the polled show via URL title matching.
    fetchAndParse: async (showTitle) => {
      const html = await fetchSSR('https://variety.com/v/legit/reviews/');
      const pattern = /href="(https:\/\/variety\.com\/\d{4}\/legit\/reviews\/[^"]+)"/gi;
      const urls = [];
      let m;
      while ((m = pattern.exec(html)) !== null) {
        urls.push(m[1]);
      }
      const unique = [...new Set(urls)];
      // Zero-links guard: if no URLs found, the page structure may have changed
      if (unique.length === 0) {
        console.warn('    Site search [Variety]: WARNING — section page returned 0 links (possible JS-render change)');
      }
      return unique;
    },
  },

  'theatermania': {
    name: 'TheaterMania',
    domain: 'theatermania.com',
    requiresJs: false,
    // TheaterMania WordPress REST API — category 157 = Reviews (all theater reviews).
    // Uses date window (openingDate ±3 days) — intentionally wider than RSS (±2 days) because
    // the API returns few results and TM sometimes publishes previews reviews several days before opening.
    // Still uses urlLooksLikeReview() (no skipUrlFilter) to narrow the 6-day window to the right show.
    fetchAndParse: async (showTitle, market, openingDate) => {
      // Build date window: openingDate ±3 days
      let afterParam = '';
      let beforeParam = '';
      if (openingDate) {
        const opening = new Date(openingDate);
        const after = new Date(opening); after.setDate(after.getDate() - 3);
        const before = new Date(opening); before.setDate(before.getDate() + 3);
        afterParam = `&after=${after.toISOString()}`;
        beforeParam = `&before=${before.toISOString()}`;
      }
      const url = `https://www.theatermania.com/wp-json/wp/v2/news?categories=157&per_page=20&_fields=link,date${afterParam}${beforeParam}`;
      const data = await fetchSSR(url);
      const posts = JSON.parse(data);
      if (!Array.isArray(posts)) return [];
      return posts.map(p => p.link).filter(Boolean);
    },
  },
  'independent': {
    name: 'The Independent',
    domain: 'independent.co.uk',
    requiresJs: false,
    market: 'west-end',
    // No search endpoint — section page lists recent reviews (SSR HTML).
    // independent.co.uk 302s to the-independent.com; fetchSSR follows redirects.
    fetchAndParse: async (showTitle) => {
      const html = await fetchSSR('https://www.independent.co.uk/arts-entertainment/theatre-dance/reviews');
      const pattern = /href="((?:https:\/\/www\.(?:the-)?independent\.com)?\/arts-entertainment\/theatre-dance\/reviews\/[^"]+\.html)"/gi;
      const urls = [];
      let m;
      while ((m = pattern.exec(html)) !== null) {
        let url = m[1];
        // Normalize relative URLs to absolute
        if (url.startsWith('/')) url = 'https://www.independent.co.uk' + url;
        urls.push(url);
      }
      return [...new Set(urls)];
    },
  },
  'daily-mail': {
    name: 'Daily Mail',
    domain: 'dailymail.co.uk',
    requiresJs: false,
    // The arm checks show identity itself (below), so the slug-title URL filter
    // must not run: DM slugs are puns ("Ill-Seeing-You", "Stasi-surveillance").
    skipUrlFilter: true,
    // No working search endpoint — Google News sitemap has ~1000 recent articles
    // with <news:title> tags. Two routes in:
    //   1. headline names the show (and so does the slug), as before;
    //   2. BRO-9516: a DM theatre critic's own review (byline in the slug) whose
    //      page heading names the show. Headlines are puns and usually don't,
    //      so 5 of 16 free reviews Aug-Nov 2026 never reached their show.
    fetchAndParse: async (showTitle, _market, openingDate, _showId, show) => {
      const now = Date.now();
      const fresh = e => e && now - e.at < 120000;
      const hit = _sectionCache.get('dm-news-sitemap');
      const xml = fresh(hit) ? hit.html : await fetchSSR('https://www.dailymail.co.uk/google-news-sitemap1.xml');
      if (!xml) return []; // fetch failed: a failure, never a cached empty answer
      if (!fresh(hit)) _sectionCache.set('dm-news-sitemap', { at: now, html: xml });
      const DM = require('./dailymail-url-discovery');
      const urls = [];
      const criticCandidates = [];
      const blocks = xml.match(/<url>[\s\S]*?<\/url>/g) || [];
      for (const block of blocks) {
        const loc = block.match(/<loc>([^<]+)<\/loc>/)?.[1];
        const title = block.match(/<news:title>([^<]+)<\/news:title>/)?.[1];
        const pub = block.match(/<news:publication_date>([^<]+)<\/news:publication_date>/)?.[1] || null;
        if (!loc) continue;
        if (title && dailyMailHeadlineMatches(showTitle, title, loc)) urls.push(loc);
        // Another production's window: skip before paying for a fetch.
        else if (DM.isDailyMailCriticReviewUrl(loc) && DM.dailyMailDateFitsOpening(pub, openingDate)) criticCandidates.push(loc);
      }
      const CAP = 30;
      if (criticCandidates.length > CAP) console.warn(`    Site search [Daily Mail]: ${criticCandidates.length} critic pages, checking the newest ${CAP}`);
      for (const loc of criticCandidates.slice(0, CAP)) {
        const key = `dm-article:${loc}`;
        const cached = _sectionCache.get(key);
        let html = fresh(cached) ? cached.html : null;
        if (!html) {
          try { html = await fetchSSR(loc); } catch { html = null; }
          if (html) _sectionCache.set(key, { at: now, html }); // a failed fetch is retried next call
        }
        if (!html) continue;
        const verdict = DM.dailyMailReviewNamesShow(html, showTitle);
        if (DM.dailyMailReviewFitsShow(verdict, show, openingDate)) urls.push(loc);
      }
      return [...new Set(urls)];
    },
  },

  // --- West End outlets (JS-rendered) ---
  'thestage': {
    name: 'The Stage',
    url: 'https://www.thestage.co.uk/?s={TITLE}+review',
    domain: 'thestage.co.uk',
    linkPattern: /href="(https:\/\/www\.thestage\.co\.uk\/reviews\/[^"]*)"/gi,
    requiresJs: true,
    market: 'west-end',
  },
  // BRO-4899: SSR section scans for the two WE T1/T2 outlets whose search
  // endpoints above are JS-rendered (paid render tier, only run for outlets still
  // missing after the free pass). Both /reviews and /london/theatre list new
  // reviews within minutes of the embargo lifting; verified for Rent 2026-10-08.
  'thestage-section': {
    name: 'The Stage',
    domain: 'thestage.co.uk',
    requiresJs: false,
    market: 'west-end',
    outletIdOverride: 'thestage',
    fetchAndParse: async () => {
      const html = await fetchSSR('https://www.thestage.co.uk/reviews');
      const urls = extractSectionLinks(html, 'https://www.thestage.co.uk', /^\/reviews\/[a-z0-9-]+$/i);
      if (urls.length === 0) console.warn('    Site search [The Stage section]: WARNING — 0 links (possible structural change)');
      return urls;
    },
  },
  'timeout-section': {
    name: 'Time Out London',
    domain: 'timeout.com',
    requiresJs: false,
    market: 'west-end',
    outletIdOverride: 'timeout-london',
    fetchAndParse: async () => {
      const urls = [];
      for (const page of ['https://www.timeout.com/london/theatre', 'https://www.timeout.com/london/news']) {
        try {
          // Show-independent page: memoise per process so N shows x polls don't refetch.
          const hit = _sectionCache.get(page);
          const html = hit && Date.now() - hit.at < 120000 ? hit.html : await fetchSSR(page);
          _sectionCache.set(page, { at: Date.now(), html });
          urls.push(...extractSectionLinks(html, 'https://www.timeout.com', /^\/london\/(?:news|theatre)\/[a-z0-9-]*review[a-z0-9-]*$/i));
        } catch (e) {
          console.warn(`    Site search [Time Out section]: ${page} failed (${e.message})`);
        }
      }
      if (urls.length === 0) console.warn('    Site search [Time Out section]: WARNING — 0 review links (possible structural change)');
      return [...new Set(urls)];
    },
  },
  // BRO-4850: BWW's London reviews live at /westend/article/Review-* and no WE
  // discovery layer read them (the 'broadwayworld' key below is opera-only), so
  // The Hungry Ghost (Bush Theatre, off-West-End) went ~40h undiscovered.
  // /westend/local-reviews/ lists the latest ~24; verified via fetchPage
  // 2026-10-13 (Cloudflare 403s plain HTTP; fetchSSR falls back to fetchPage).
  'broadwayworld-westend': {
    name: 'BroadwayWorld',
    domain: 'broadwayworld.com',
    requiresJs: false,
    market: 'west-end',
    outletIdOverride: 'broadwayworld',
    fetchAndParse: async () => {
      const page = 'https://www.broadwayworld.com/westend/local-reviews/';
      // Show-independent page: memoise per process so N shows x polls don't refetch.
      const hit = _sectionCache.get(page);
      const html = hit && Date.now() - hit.at < 120000 ? hit.html : await fetchSSR(page);
      _sectionCache.set(page, { at: Date.now(), html });
      const urls = extractBwwWestEndReviewUrls(html);
      if (urls.length === 0) console.warn('    Site search [BroadwayWorld WE]: WARNING — listing returned 0 review links (possible URL/structural change)');
      return urls;
    },
  },
  'telegraph': {
    name: 'The Telegraph',
    domain: 'telegraph.co.uk',
    requiresJs: false,
    // skipUrlFilter: the Telegraph uses EDITORIAL slugs ("this-love-letter-to-
    // philip-glass" for Tao of Glass) that the dispatcher's urlLooksLikeReview()
    // title-matcher rejects outright. Title validation happens inside the parser
    // against the card's headline + standfirst instead — see
    // lib/telegraph-reviews-index.js for the full rationale (task #720).
    skipUrlFilter: true,
    // Section page /theatre/reviews/ is plain SSR (1 ScrapingDog credit) and
    // carries theatre reviews filed under /music/ too, which the old
    // /search/?q= + href="…/theatre/…" config could never reach.
    //
    // COVERAGE NOTE: this index is a rolling window of ~30-40 recent reviews, so
    // it does NOT cover older reviews the way the search endpoint did. The
    // 'telegraph-search' entry below was meant to keep that backfill path alive but
    // returns no results on any provider (BRO-6898), so older Telegraph reviews are
    // only reachable through aggregators or manual ingest.
    // showId → showInfo is needed by the one-word-title disambiguator gate; the
    // dispatcher passes showId as the 4th fetchAndParse arg.
    fetchAndParse: async (showTitle, market, openingDate, showId) => {
      const { discoverTelegraphReviewUrls } = require('./telegraph-reviews-index');
      let showInfo = null;
      if (showId) {
        try { showInfo = require('./url-discovery').getShowInfo(showId); } catch (_e) { /* gate fails closed */ }
      }
      return discoverTelegraphReviewUrls(showTitle, fetchSSR, (msg) => console.warn(msg), showInfo);
    },
  },
  // Telegraph site search (DISABLED, see applies below) — the pre-#720 config, kept so the rolling section
  // index above doesn't silently narrow coverage to "recent reviews only"
  // (ship-check finding). requiresJs keeps it in the poller's JS tier, which
  // only fires for outlets still missing after the free SSR pass, so it costs a
  // ScrapingBee render ONLY when the section page didn't already find the
  // review. outletIdOverride routes results back to the canonical 'telegraph'
  // outlet id (same pattern as vulture-opera).
  'telegraph-search': {
    name: 'The Telegraph',
    url: 'https://www.telegraph.co.uk/search/?q={TITLE}+review+theatre',
    domain: 'telegraph.co.uk',
    linkPattern: /href="(https:\/\/www\.telegraph\.co\.uk\/theatre\/[^"]*)"/gi,
    requiresJs: true,
    outletIdOverride: 'telegraph',
    // BRO-6898: disabled. Ledger 2026-11-01..03: ScrapingBee returned HTTP 500 on
    // 626 of 660 telegraph.co.uk renders (3,190 credits). Scrapingdog returns 200
    // but the byte-identical 152,030-byte "Search the Telegraph" shell for three
    // different queries (Hamilton, Oedipus, Kiss Me Kate) even with dynamic=true JS rendering, and its only /theatre/ link is
    // the nav item /theatre/tickets/: the endpoint no longer returns results on either
    // provider. The 'telegraph' section index above is the working path.
    applies: () => false,
  },

  'lighting-and-sound-america': {
    name: 'Lighting & Sound America',
    domain: 'lightingandsoundamerica.com',
    market: 'broadway',
    requiresJs: false,
    skipUrlFilter: true, // Opaque story IDs; the index parser checks title and date.
    applies: (show) => require('./lighting-sound-america-discovery').appliesToShow(show),
    fetchAndParse: async (showTitle, market, openingDate, showId, show) => {
      const { discoverLightingSoundAmerica } = require('./lighting-sound-america-discovery');
      const { fetchPage } = require('./scraper');
      return discoverLightingSoundAmerica(showTitle, show || { openingDate }, async url => {
        const result = await fetchPage(url, { skipVerify: true });
        return result && result.content;
      });
    },
  },

  // ── Opera outlets (applies only when show.type === 'opera') ──────────────────
  // All five fire exclusively for opera shows. Broadway/West End shows should
  // never hit these; the applies() gate at the call site enforces this.
  //
  // Each opera outlet's fetchAndParse receives (showTitle, market, openingDate)
  // and pipes its URL list through filterOperaUrls() below — applies:
  //  (a) hasNonMetOperaUrlMarker reject-list (Sydney/Paris/Royal/etc.)
  //  (b) isUrlYearOutsideWindow when openingDate is present
  //  (c) WARN log if everything got rejected (silent zero-results = #1 pre-mortem
  //      catastrophe scenario)

  'bachtrack': {
    name: 'Bachtrack',
    domain: 'bachtrack.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // Bachtrack opera category page — lists the ~40 most recent opera reviews.
    // URL slugs contain opera/venue/city keywords, so urlLooksLikeReview()
    // title-matches correctly against them.
    // NOTE: paywall — rating is in <div class='article-rating-simple star-rating'>
    // encoded as &#x2a; (asterisk, filled star) and &#x31; (digit 1, empty star).
    // e.g. ****1 = 4/5 stars. Author is in div.article-author, not the meta tag
    // (meta tag may show a performer name, not the critic).
    // skipUrlFilter so the dispatcher's default urlLooksLikeReview doesn't drop
    // Bachtrack URLs whose slugs omit opera-title conjunctions (e.g. "tristan-isolde"
    // vs "Tristan und Isolde"). filterOperaUrls + the per-outlet title-words check
    // below handle title matching with opera-aware tokenization.
    skipUrlFilter: true,
    fetchAndParse: async (showTitle, market, openingDate, showId) => {
      const html = await fetchSSR('https://bachtrack.com/find-reviews/category=2');
      const urls = [];
      const pattern = /href="(\/review-[^"]+)"/gi;
      let m;
      while ((m = pattern.exec(html)) !== null) {
        urls.push('https://bachtrack.com' + m[1]);
      }
      const unique = [...new Set(urls)];
      if (unique.length === 0) {
        console.warn('    Site search [Bachtrack]: WARNING — opera category page returned 0 links (possible structural change)');
      }
      // Opera-aware title match against URL slug (handles "Tristan und Isolde" → tristan-isolde)
      const titleWords = operaTitleWords(showTitle);
      const titleMatched = unique.filter(url => {
        const slug = (url.split('/review-')[1] || '').toLowerCase();
        if (!slug) return false;
        return operaTitleMatch(slug, titleWords, Math.min(2, titleWords.length));
      });
      return filterOperaUrls(titleMatched, 'bachtrack', showId, openingDate);
    },
  },

  'parterre-box': {
    name: 'Parterre Box',
    domain: 'parterre.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // skipUrlFilter: Parterre uses POETIC slugs ("a-specter-haunting") that the
    // dispatcher's urlLooksLikeReview() title-matcher would reject. Title/slug
    // validation happens INSIDE fetchAndParse below using show-aware logic.
    skipUrlFilter: true,
    // Parterre uses WP REST API (no auth needed). Three-step query:
    //  1. Resolve "performance-reviews" category ID at runtime (NOT hardcoded —
    //     caught in pre-mortem secondary scenario as silent-break-on-WP-migration risk)
    //  2. Fetch posts in opening±2/+14 day window AND in performance-reviews category
    //  3. Best-effort title/slug match; fall back to all category+date posts since
    //     Parterre's slugs are poetic ("a-specter-haunting" for Innocence)
    //
    // Parterre publishes ~weekly performance reviews; with category filter, a
    // 16-day window yields ~5-10 posts (vs 25-43 with date-only).
    fetchAndParse: async (showTitle, market, openingDate, showId) => {
      // Fail closed without openingDate
      if (!openingDate) return [];

      // 1. Resolve "performance-reviews" category ID at runtime.
      // Verified slug 2026-04-28 via /wp-json/wp/v2/categories listing — Parterre
      // uses 'performance-reviews' (id=4681), NOT 'performances'. Don't hardcode
      // the ID — Parterre could re-id on a WP migration (pre-mortem secondary scenario).
      let perfCategoryId = null;
      try {
        const catUrl = 'https://parterre.com/wp-json/wp/v2/categories?slug=performance-reviews&_fields=id,slug';
        const catData = await fetchSSR(catUrl);
        const cats = _safeJsonArray(catData, 'parterre-box-category');
        if (cats.length > 0) perfCategoryId = cats[0].id;
      } catch (e) {
        console.warn(`    [opera-discovery] WARN: parterre-box category lookup failed: ${e.message} — falling back to no category filter`);
      }
      if (!perfCategoryId) {
        console.warn(`    [opera-discovery] WARN: parterre-box "performance-reviews" category slug not found — falling back to no category filter`);
      }

      // 2. Fetch posts in date window + (optional) performances category
      const opening = new Date(openingDate);
      const after = new Date(opening); after.setDate(after.getDate() - 2);
      const before = new Date(opening); before.setDate(before.getDate() + 14);
      const afterParam = `&after=${after.toISOString()}`;
      const beforeParam = `&before=${before.toISOString()}`;
      const catParam = perfCategoryId ? `&categories=${perfCategoryId}` : '';
      // Include excerpt so we can validate body content without a second fetch.
      const url = `https://parterre.com/wp-json/wp/v2/posts?per_page=100&_fields=link,date,title,excerpt${afterParam}${beforeParam}${catParam}`;
      const data = await fetchSSR(url);
      const posts = _safeJsonArray(data, 'parterre-box');
      if (posts.length === 0) return [];

      // 3. Match posts to show: title/slug/excerpt all checked. Parterre uses
      // POETIC titles ("A specter, haunting" for Innocence) but their excerpts
      // typically name the opera + composer + venue, so excerpt-search catches
      // posts that title/slug miss.
      const showWords = operaTitleWords(showTitle);
      const matches = posts.filter(p => parterrePostMatchesShow(p, showWords));
      const urls = matches.map(p => p.link).filter(Boolean);
      return filterOperaUrls(urls, 'parterre-box', showId, openingDate);
    },
  },

  'operawire': {
    name: 'Operawire',
    domain: 'operawire.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // Operawire WP REST API — search by show title. Review URLs reliably contain
    // the show name in the slug (e.g. /metropolitan-opera-2025-26-review-{title}/).
    // Three layers, in order below: review-slug filter, title-word validation
    // (wpPostMatchesShow — belt-and-suspenders with searchOutletSite's
    // own urlLooksLikeReview() slug check, but validates the WP post TITLE
    // too, which the slug-only check can't see), then filterOperaUrls' house
    // reject-list + year window for anything that still names the right opera
    // but is the wrong production (opera-australia/sydney/royal-opera/etc.).
    fetchAndParse: async (showTitle, market, openingDate, showId) => {
      const q = encodeURIComponent(showTitle);
      const url = `https://operawire.com/wp-json/wp/v2/posts?search=${q}&per_page=10&_fields=link,title,date`;
      const data = await fetchSSR(url);
      const posts = _safeJsonArray(data, 'operawire');
      // Operawire publishes BOTH announcements ("Asmik Grigorian Headlines...") AND
      // actual reviews ("metropolitan-opera-2025-26-review-eugene-onegin"). Keep
      // ONLY review URLs — never fall back to announcements when zero review
      // posts come back (2026-09-15 live-fire: a bare title search for "La
      // Traviata" used to fall back to 9 unrelated announcement/obituary posts,
      // matching this issue's "146 discovered -> 0 live reviews" symptom).
      const reviewPosts = posts.filter(p => isOperawireReviewUrl(p.link));
      // WP's search is fuzzy full-text, not a title match — validate the
      // post's own title/slug actually names the show before it becomes a
      // candidate URL (catches wrong-opera hits the house reject-list can't).
      const titleWords = operaTitleWords(showTitle);
      const titleMatched = reviewPosts.filter(p => wpPostMatchesShow(p, titleWords));
      const urls = titleMatched.map(p => p.link).filter(Boolean);
      return filterOperaUrls(urls, 'operawire', showId, openingDate);
    },
  },

  'new-york-classical-review': {
    name: 'New York Classical Review',
    domain: 'newyorkclassicalreview.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // NYCR WP REST API — search by show title. NYCR uses WordPress with the
    // el-clasico theme; REST API is enabled and unauthenticated. URL pattern
    // is YYYY/MM/slug, so isUrlYearOutsideWindow filters historical productions
    // (NYCR returns the 2022 Eugene Onegin for a 2026 search; year filter drops it).
    // wpPostMatchesShow catches the fuzzy-search wrong-opera case (BRO-1095
    // what-else follow-up, 2026-09-15 — same class of bug found live on Operawire).
    fetchAndParse: async (showTitle, market, openingDate, showId) => {
      const q = encodeURIComponent(showTitle);
      const url = `https://newyorkclassicalreview.com/wp-json/wp/v2/posts?search=${q}&per_page=10&_fields=link,title,date`;
      const data = await fetchSSR(url);
      const posts = _safeJsonArray(data, 'new-york-classical-review');
      const titleWords = operaTitleWords(showTitle);
      const urls = posts.filter(p => wpPostMatchesShow(p, titleWords)).map(p => p.link).filter(Boolean);
      return filterOperaUrls(urls, 'new-york-classical-review', showId, openingDate);
    },
  },

  'seen-and-heard-international': {
    name: 'Seen and Heard International',
    domain: 'seenandheard-international.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // Seen and Heard International — UK/international classical reviews. WP REST
    // is Cloudflare-protected (403 direct); fetchSSR's fallback handles it.
    // URL pattern: /YYYY/MM/slug/. wpPostMatchesShow catches the fuzzy-search
    // wrong-opera case (BRO-1095 what-else follow-up, 2026-09-15).
    fetchAndParse: async (showTitle, market, openingDate, showId) => {
      const q = encodeURIComponent(showTitle);
      const url = `https://seenandheard-international.com/wp-json/wp/v2/posts?search=${q}&per_page=10&_fields=link,title,date`;
      const data = await fetchSSR(url);
      const posts = _safeJsonArray(data, 'seen-and-heard-international');
      const titleWords = operaTitleWords(showTitle);
      const urls = posts.filter(p => wpPostMatchesShow(p, titleWords)).map(p => p.link).filter(Boolean);
      return filterOperaUrls(urls, 'seen-and-heard-international', showId, openingDate);
    },
  },

  'opera-today': {
    name: 'Opera Today',
    domain: 'operatoday.com',
    requiresJs: false,
    skipUrlFilter: true, // editorial slugs; wpPostMatchesShow below already validates the post title
    applies: (show) => show.type === 'opera',
    // Opera Today (BRO-6766) — UK/US opera reviews incl. Royal Opera House. WP REST is
    // unauthenticated; same title-validation + house/year filters as the other WP opera outlets.
    fetchAndParse: async (showTitle, market, openingDate, showId) => {
      const q = encodeURIComponent(showTitle);
      const url = `https://operatoday.com/wp-json/wp/v2/posts?search=${q}&per_page=10&_fields=link,title,date`;
      const data = await fetchSSR(url);
      const posts = _safeJsonArray(data, 'opera-today');
      const titleWords = operaTitleWords(showTitle);
      const urls = posts.filter(p => wpPostMatchesShow(p, titleWords)).map(p => p.link).filter(Boolean);
      return filterOperaUrls(urls, 'opera-today', showId, openingDate);
    },
  },

  'the-new-criterion': {
    name: 'The New Criterion',
    domain: 'newcriterion.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // The New Criterion — opera dispatch column. WP REST is unauthenticated.
    // URL pattern: /dispatch/{slug}/. wpPostMatchesShow catches the fuzzy-search
    // wrong-opera case (BRO-1095 what-else follow-up, 2026-09-15).
    fetchAndParse: async (showTitle, market, openingDate, showId) => {
      const q = encodeURIComponent(showTitle);
      const url = `https://newcriterion.com/wp-json/wp/v2/posts?search=${q}&per_page=10&_fields=link,title,date`;
      const data = await fetchSSR(url);
      const posts = _safeJsonArray(data, 'the-new-criterion');
      const titleWords = operaTitleWords(showTitle);
      const urls = posts.filter(p => wpPostMatchesShow(p, titleWords)).map(p => p.link).filter(Boolean);
      return filterOperaUrls(urls, 'the-new-criterion', showId, openingDate);
    },
  },

  'classical-voice-america': {
    name: 'Classical Voice America',
    domain: 'classicalvoiceamerica.org',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // CVA WP REST API is blocked (Solid Security). Fallback: HTML search page.
    // URL pattern is YYYY/MM/DD/slug. Year-window filter drops historical
    // productions returned by the search results.
    fetchAndParse: async (showTitle, market, openingDate, showId) => {
      const q = encodeURIComponent(`${showTitle} opera`);
      const html = await fetchSSR(`https://classicalvoiceamerica.org/?s=${q}`);
      const urls = [];
      const pattern = /href="(https:\/\/classicalvoiceamerica\.org\/\d{4}\/\d{2}\/\d{2}\/[^"]+)"/gi;
      let m;
      while ((m = pattern.exec(html)) !== null) {
        urls.push(m[1]);
      }
      const unique = [...new Set(urls)];
      return filterOperaUrls(unique, 'classical-voice-america', showId, openingDate);
    },
  },

  'newyorker': {
    name: 'The New Yorker',
    domain: 'newyorker.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // The New Yorker contributor page (newyorker.com/contributors/alex-ross)
    // is lazy-loaded — SSR HTML returns 0 article anchors. The /tag/opera
    // listing returns only older (2022-2023) pieces. Use Alex Ross's personal
    // blog therestisnoise.com as the index — he reblogs each New Yorker
    // piece's URL on publication day. Verified 9 NY URLs returned via BD on
    // 2026-05-17, including the same-week Tristan review.
    fetchAndParse: async (showTitle, market, openingDate, showId) => withOperaCache({ outletId: 'newyorker', showId }, async () => {
      const html = await fetchSSR('https://www.therestisnoise.com/');
      const all = [];
      const pattern = /(https?:\/\/(?:www\.)?newyorker\.com\/(?:magazine|culture|cultural-comment)\/\d{4}\/\d{2}\/\d{2}\/[a-z0-9-]+)/gi;
      let m;
      while ((m = pattern.exec(html)) !== null) all.push(m[1]);
      if (all.length === 0) {
        console.warn('    [opera-discovery] WARN: newyorker therestisnoise index returned 0 NY URLs (blog down or structural change)');
      }
      const titleWords = operaTitleWords(showTitle);
      const matches = [...new Set(all)].filter((url) => {
        const slug = (url.split('/').pop() || '').toLowerCase();
        // Lower threshold (1 hit) than other outlets — therestisnoise.com
        // surfaces ~10 URLs at a time and Alex Ross writes one Met review per
        // month, so false-positive risk is low. Two-word match would miss
        // "tristan-at-the-met-music-review" (operaTitleWords drops "und").
        return operaTitleMatch(slug, titleWords, 1);
      });
      return filterOperaUrls(matches, 'newyorker', showId, openingDate);
    }),
  },

  'playbill-roundup': {
    name: 'Playbill (roundup)',
    domain: 'playbill.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // Per-show review-roundup discovery. SERPs Playbill for an article
    // matching one of three slug patterns and extracts outlet URLs from the
    // body. High-recall safety net for the per-outlet fan-out — when this
    // hits, it returns 5-8 outlet URLs covering NYT/WSJ/FT/Vulture/etc. in
    // one fetch. Discovered URLs carry their outlet domain so downstream
    // resolveOutletFromUrl maps each to its canonical outletId at ingest.
    skipUrlFilter: true,
    // Roundup URLs are heterogeneous (NYT, Vulture, FT, Operawire, etc.) —
    // the dispatcher must re-resolve each result's outletId from the URL.
    // Without this flag, every URL inherits outletId='playbill-roundup' and
    // every outlet='Playbill (roundup)', which causes downstream code in
    // gather-reviews.js:1665 (the `if (!outlet)` resolveOutletFromUrl gate)
    // to SKIP resolution because outlet is already set.
    resolveOutletPerUrl: true,
    fetchAndParse: async (showTitle, market, openingDate, showId) => {
      const { discoverPlaybillRoundup } = require('./playbill-roundup-discover');
      const show = { type: 'opera', title: showTitle, openingDate, id: showId };
      const urls = await discoverPlaybillRoundup(show);
      return filterOperaUrls(urls, 'playbill-roundup', showId, openingDate);
    },
  },

  'washpost': {
    name: 'The Washington Post',
    domain: 'washingtonpost.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // Philip Kennicott is the WaPo arts critic covering Met opera transmissions.
    // His author archive renders server-side with ~55 article URLs but requires
    // subscriber cookies (cookies-plain confirmed working in Sprint 1).
    // fetchSSR's fetchPage fallback carries the washingtonpost.com cookie jar.
    fetchAndParse: async (showTitle, market, openingDate, showId) => withOperaCache({ outletId: 'washpost', showId }, async () => {
      const html = await fetchSSR('https://www.washingtonpost.com/people/philip-kennicott/');
      const all = [];
      const pattern = /(https?:\/\/(?:www\.)?washingtonpost\.com\/[a-z-]+\/\d{4}\/\d{2}\/\d{2}\/[a-z0-9-]+)/gi;
      let m;
      while ((m = pattern.exec(html)) !== null) all.push(m[1]);
      if (all.length === 0) {
        console.warn('    [opera-discovery] WARN: washpost Kennicott archive returned 0 article URLs (cookies stale or structural change)');
      }
      const titleWords = operaTitleWords(showTitle);
      const matches = [...new Set(all)].filter((url) => {
        const slug = (url.split('/').pop() || '').toLowerCase();
        return operaTitleMatch(slug, titleWords, 1);
      });
      return filterOperaUrls(matches, 'washpost', showId, openingDate);
    }),
  },

  'times-uk-opera': {
    name: 'The Times (UK)',
    domain: 'thetimes.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // Sibling to the 'times-uk' (line ~221) West-End Algolia entry — separate
    // key required because the map can't hold two entries with the same id.
    // outletIdOverride pushes canonical 'times-uk' downstream.
    outletIdOverride: 'times-uk',
    // The Times's classical-opera tag page lists every recent classical/opera
    // review including Met transmissions. cookies-plain works for the
    // listing (Sprint 1 verified 615KB body). URL pattern for individual
    // reviews: /culture/classical-opera/article/{slug}-{8-char-hash}.
    fetchAndParse: async (showTitle, market, openingDate, showId) => withOperaCache({ outletId: 'times-uk-opera', showId }, async () => {
      const html = await fetchSSR('https://www.thetimes.com/topic/opera');
      const all = [];
      // Times listing uses relative URLs like /culture/classical-opera/article/{slug}-{hash}.
      // Capture relative path and prepend the canonical domain.
      const pattern = /["'](\/culture\/classical-opera\/article\/[a-z0-9-]+)["']/gi;
      let m;
      while ((m = pattern.exec(html)) !== null) all.push('https://www.thetimes.com' + m[1]);
      if (all.length === 0) {
        console.warn('    [opera-discovery] WARN: times-uk-opera tag page returned 0 links (possible structural change)');
      }
      const titleWords = operaTitleWords(showTitle);
      const matches = [...new Set(all)].filter((url) => {
        const slug = (url.split('/').pop() || '').toLowerCase();
        return operaTitleMatch(slug, titleWords, 1);
      });
      return filterOperaUrls(matches, 'times-uk', showId, openingDate);
    }),
  },

  'artsdesk': {
    name: 'The Arts Desk',
    domain: 'theartsdesk.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // theartsdesk.com/opera lists recent opera reviews. Open access (no
    // cookies needed). URL pattern: /opera/{slug}. Met transmission reviews
    // are tagged with "metropolitan-opera" in the slug (verified for Tristan).
    fetchAndParse: async (showTitle, market, openingDate, showId) => withOperaCache({ outletId: 'artsdesk', showId }, async () => {
      const html = await fetchSSR('https://theartsdesk.com/opera');
      const all = [];
      const pattern = /["'](?:https?:\/\/(?:www\.)?theartsdesk\.com)?(\/opera\/[a-z0-9-]+)["']/gi;
      let m;
      while ((m = pattern.exec(html)) !== null) all.push('https://theartsdesk.com' + m[1]);
      if (all.length === 0) {
        console.warn('    [opera-discovery] WARN: artsdesk opera section returned 0 links (possible structural change)');
      }
      const titleWords = operaTitleWords(showTitle);
      const matches = [...new Set(all)].filter((url) => {
        const slug = (url.split('/').pop() || '').toLowerCase();
        return operaTitleMatch(slug, titleWords, 1);
      });
      return filterOperaUrls(matches, 'artsdesk', showId, openingDate);
    }),
  },

  'nystagereview': {
    name: 'New York Stage Review',
    domain: 'nystagereview.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // Registry canonical is 'nysr' (nystagereview is an alias). The
    // outletIdOverride pushes the canonical downstream so scoring + dedup
    // see 'nysr' uniformly. Sibling pattern to 'vulture-opera' and
    // 'times-uk-opera'. (Added 2026-05-17 — Notion 363637c5-416f-8163.)
    outletIdOverride: 'nysr',
    // NYSR has no opera-category page; use WordPress search ?s={title}. URL
    // pattern: /YYYY/MM/DD/slug/. NYSR primarily covers theater but reviews
    // Met premieres (Innocence verified). Reviewers like Frank Scheck rotate
    // in for opera coverage.
    fetchAndParse: async (showTitle, market, openingDate, showId) => withOperaCache({ outletId: 'nystagereview', showId }, async () => {
      const q = encodeURIComponent(`${showTitle} opera`);
      const html = await fetchSSR(`https://nystagereview.com/?s=${q}`);
      const all = [];
      const pattern = /href="(https:\/\/nystagereview\.com\/\d{4}\/\d{2}\/\d{2}\/[a-z0-9-]+)\/?"/gi;
      let m;
      while ((m = pattern.exec(html)) !== null) all.push(m[1]);
      if (all.length === 0) {
        console.warn('    [opera-discovery] WARN: nystagereview search returned 0 article URLs (CMS change or empty result)');
      }
      const titleWords = operaTitleWords(showTitle);
      const matches = [...new Set(all)].filter((url) => {
        const slug = (url.split('/').pop() || '').toLowerCase();
        return operaTitleMatch(slug, titleWords, 1);
      });
      return filterOperaUrls(matches, 'nystagereview', showId, openingDate);
    }),
  },

  'broadwayworld': {
    name: 'BroadwayWorld',
    domain: 'broadwayworld.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // BWW Opera coverage lives at /bwwopera/reviews. Hand-authored marketing
    // slugs (e.g. "Review-FRIDA-Y-DIEGO-is-the-Ultimate-Dream…") need
    // diacritic-stripped tokenization and a 50% match threshold — both
    // handled in the dedicated sibling helper to keep this entry small.
    skipUrlFilter: true,
    fetchAndParse: async (showTitle, market, openingDate, showId) => withOperaCache({ outletId: 'broadwayworld-opera', showId }, async () => {
      const { discoverBwwOperaReviews } = require('./bww-opera-discover');
      const show = { type: 'opera', title: showTitle, openingDate, id: showId };
      const results = await discoverBwwOperaReviews(show);
      const urls = results.map((r) => r.url);
      return filterOperaUrls(urls, 'broadwayworld', showId, openingDate);
    }),
  },

  'vulture-opera': {
    name: 'Vulture',
    domain: 'vulture.com',
    requiresJs: false,
    applies: (show) => show.type === 'opera',
    // Sibling to the 'vulture' (line ~182) Broadway-theater entry — separate
    // key required because the map can't hold two entries with the same id.
    // outletIdOverride pushes canonical 'vulture' downstream so outlet-registry,
    // scoring, and dedup don't see a stranger 'vulture-opera' id.
    outletIdOverride: 'vulture',
    // Justin Davidson is the music/opera critic; the SSR HTML for his author
    // archive carries ~30 anchors per page (lazy-loaded beyond that). Slug-match
    // against opera-title words because Vulture URLs are descriptive
    // ("opera-review-met-new-tristan-und-isolde",
    // "review-the-dismaying-opera-of-kavalier-and-clay").
    // Pagination: first page only — covers ~2-3 months of Davidson's output,
    // which exceeds the Sprint 3 daysSinceOpening<21 gate.
    fetchAndParse: async (showTitle, market, openingDate, showId) => withOperaCache({ outletId: 'vulture-opera', showId }, async () => {
      const html = await fetchSSR('https://www.vulture.com/author/justin-davidson/');
      const all = [];
      const pattern = /href="(https?:\/\/(?:www\.)?vulture\.com\/article\/[a-z0-9-]+\.html)"/gi;
      let m;
      while ((m = pattern.exec(html)) !== null) all.push(m[1]);
      if (all.length === 0) {
        console.warn('    [opera-discovery] WARN: vulture-opera author page returned 0 links (possible structural change)');
      }
      const titleWords = operaTitleWords(showTitle);
      const matches = [...new Set(all)].filter((url) => {
        const slug = (url.split('/article/')[1] || '').toLowerCase();
        return operaTitleMatch(slug, titleWords, Math.min(2, titleWords.length));
      });
      return filterOperaUrls(matches, 'vulture', showId, openingDate);
    }),
  },
};

const { scrapingBeeKey: sbSwitchKey } = require('./sb-switch'); // BRO-8330
const SCRAPINGBEE_KEY = sbSwitchKey();

/**
 * Resolve {MARKET_KEYWORD} placeholder based on market.
 * BW shows search with "broadway", WE shows with "london theatre".
 */
function getMarketKeyword(market) {
  if (isLondonMarket(market)) return 'london+theatre';
  return 'broadway';
}

/**
 * Direct HTTP fetch (cheap path used by fetchSSR before any fallback).
 * Resolves with { status, body } so the wrapper can decide whether to fall
 * back to the heavyweight scraper. NEVER rejects on non-200 — surfaces the
 * status code so Cloudflare/blocking patterns are inspectable.
 */
function _fetchSSRDirect(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith('https') ? https : http;
    const req = proto.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        // Include application/json so outlets that content-negotiate (WP REST APIs)
        // get JSON instead of HTML challenge pages when they would otherwise infer
        // a browser request.
        'Accept': 'application/json, text/html;q=0.9, application/xhtml+xml;q=0.8',
      }
    }, (res) => {
      // Follow redirects
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return _fetchSSRDirect(res.headers.location, timeoutMs).then(resolve).catch(reject);
      }
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('Timeout')); });
  });
}

// Cloudflare-challenge markers — same set scraper.js:478-486 uses for BD detection.
const _CLOUDFLARE_MARKERS = ['cf_chl_opt', 'challenge-platform', 'Just a moment...', 'Enable JavaScript and cookies'];
function _looksLikeCloudflareChallenge(body) {
  if (!body || typeof body !== 'string') return false;
  if (body.length > 50000) return false; // challenge pages are tiny
  return _CLOUDFLARE_MARKERS.some(m => body.includes(m));
}

/**
 * HTTP fetch (for SSR search pages) with Cloudflare-challenge fallback.
 *
 * Tries direct fetch first (cheap, ~200ms). On 403/503/Cloudflare-challenge
 * markers, falls back to scraper.js fetchPage (BD → SB → Playwright chain,
 * ~1-3s, costs $0.001-0.005). Logs the fallback so cost is visible.
 *
 * 2026-04-29: Added after NYCR + Operawire WP REST endpoints started returning
 * 403 with Cloudflare challenge HTML. Without this, opera-outlet discovery
 * silently returned 0 URLs (rejecting on non-200) when the outlet was simply
 * blocked, making it indistinguishable from "no review yet."
 *
 * Returns: string body (JSON callers must wrap JSON.parse in try-catch — fallback
 * path may return HTML rather than JSON if the cheap path's content-negotiation
 * fails).
 */
async function fetchSSR(url, timeoutMs = 15000) {
  let direct;
  try {
    direct = await _fetchSSRDirect(url, timeoutMs);
  } catch (e) {
    // Network error: fall through to fetchPage fallback.
    direct = null;
  }

  // Happy path: 200 + no Cloudflare marker = use direct response.
  if (direct && direct.status === 200 && !_looksLikeCloudflareChallenge(direct.body)) {
    return direct.body;
  }

  // Determine whether to fall back. Only burn BD/SB credits when the response
  // looks blocked, not for every legitimate 4xx (e.g. 404 = post truly missing).
  // Never ship an api-key URL to a paid proxy / log it (BRO-4899 review): the
  // Guardian arm already degrades to its keyless RSS.
  if (/content\.guardianapis\.com/.test(url)) {
    throw new Error(direct ? `HTTP ${direct.status}` : 'network error');
  }

  const shouldFallback = !direct
    || direct.status === 403
    || direct.status === 429
    // BRO-4899: Telegraph answers datacenter/browser-UA requests with 402; the
    // old 403/503-only gate threw "HTTP 402" and the caller swallowed it as "0 results".
    || direct.status === 402
    || direct.status === 503
    || _looksLikeCloudflareChallenge(direct.body);

  if (!shouldFallback) {
    // 4xx that isn't blocking — surface to caller so they handle (e.g. 404 → empty list).
    throw new Error(`HTTP ${direct.status}`);
  }

  // Lazy-require to avoid pulling scraper.js dependencies into every consumer.
  let fetchPage;
  try {
    ({ fetchPage } = require('./scraper'));
  } catch (e) {
    // Scraper unavailable — surface the original error
    throw new Error(`fetchSSR fallback unavailable: ${direct ? `HTTP ${direct.status}` : 'network error'} (scraper.js not loadable)`);
  }
  console.log(`    [fetchSSR] cheap path returned ${direct ? `HTTP ${direct.status}${_looksLikeCloudflareChallenge(direct.body) ? ' (Cloudflare challenge)' : ''}` : 'network error'} — falling back to fetchPage for ${url}`);
  const result = await fetchPage(url, { skipVerify: true });
  if (!result || !result.content) {
    throw new Error(`fetchSSR: fallback returned no content for ${url}`);
  }
  return result.content;
}

/**
 * HTTP fetch with custom method/headers/body (for JSON APIs like Algolia)
 */
function fetchJSON(url, options = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const reqOptions = {
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: options.headers || {},
    };
    const req = https.request(reqOptions, (res) => {
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('Timeout')); });
    if (options.body) req.write(options.body);
    req.end();
  });
}

/**
 * Pure: article URLs from the HTML of https://www.vulture.com/theater/.
 * Accepts protocol-relative/absolute hrefs and bare-URL text, strips query/hash,
 * dedupes, and drops slugs that are plainly not reviews (interviews, tributes,
 * schedules, obituaries...). Title matching is the caller's job (urlLooksLikeReview).
 * @param {string} html
 * @returns {string[]}
 */
function extractVultureTheaterArticleUrls(html) {
  if (!html || typeof html !== 'string') return [];
  const NON_REVIEW_SLUG = /interview|questionnaire|first-person|-dies-|obituar|schedule|announcement|about-us|podcast|-recap|season-preview/;
  const out = new Set();
  const re = /(?:https?:)?\/\/(?:www\.)?vulture\.com\/article\/[a-z0-9][a-z0-9-]*\.html/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    let url = m[0];
    if (url.startsWith('//')) url = 'https:' + url;
    url = url.replace(/^http:/, 'https:');
    if (NON_REVIEW_SLUG.test(url.toLowerCase())) continue;
    out.add(url);
  }
  return [...out];
}

/**
 * Fetch with ScrapingBee (for JS-rendered search pages)
 */
function fetchWithScrapingBee(url, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (require('./sb-switch').isScrapingBeeOff() || !SCRAPINGBEE_KEY) return reject(new Error('ScrapingBee is off (BRO-9399)'));
    // BRO-8280: this direct render bypassed the shared SB host cooldown, so a host that
    // never renders (ew.com: 404 on every render, ~12k credits/mo) was re-paid on every
    // poll tick. Consult it like fetchPage does; a blocked host rejects exactly as a
    // failed render would, and a 6h probe still detects recovery.
    const _cd = sbHostCooldown.consult(url);
    if (!_cd.allowed) return reject(new Error(`ScrapingBee host cooldown: ${_cd.reason}`));
    const apiUrl = `https://app.scrapingbee.com/api/v1/?api_key=${SCRAPINGBEE_KEY}&url=${encodeURIComponent(url)}&render_js=true&wait=3000`;
    // render_js=true bills 5 credits per attempt regardless of status. This
    // path is the poller's JS site-search tier: it re-renders every
    // requiresJs outlet that is still "missing" on EVERY poll tick, so an
    // outlet that will never cover a given show is paid for indefinitely.
    // It emitted no telemetry at all, which is why the weekly cost report
    // could not attribute the bulk of ScrapingBee's credits to a workflow.
    let _recorded = false;
    // ScrapingBee bills only requests it actually proxied: 401/402 (bad key /
    // no credits) and connection errors cost 0, everything else costs the tier
    // price whatever the target returned.
    const _rec = (success, status) => {
      if (_recorded) return;
      _recorded = true;
      const billed = (status === 401 || status === 402 || status === 429 || status === 'error') ? 0 : creditsFor('sb', 'render');
      try { recordSbCall({ url, fn: 'render', success, status, credits: billed }); } catch (_) {}
      // 401/402/429/connection errors say nothing about the host (account or network state):
      // free the probe slot, add no row. Timeouts are billed and the ledger row says failure, so record false.
      if (status === 401 || status === 402 || status === 429 || status === 'error') sbHostCooldown.release(url);
      else sbHostCooldown.record(url, success);
    };
    const req = https.get(apiUrl, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode === 200) { _rec(true, 200); resolve(data); }
        else { _rec(false, res.statusCode); reject(new Error(`ScrapingBee HTTP ${res.statusCode}`)); }
      });
      res.on('error', (err) => { _rec(false, 'error'); reject(err); });
    });
    req.on('error', (err) => { _rec(false, 'error'); reject(err); });
    req.setTimeout(timeoutMs, () => { req.destroy(); _rec(false, 'timeout'); reject(new Error('Timeout')); });
  });
}

/**
 * Fetch the HTML of a requiresJs search page (BRO-6908).
 *
 * Endpoints marked fetchVia 'scrapingdog-page' try Scrapingdog's plain page first
 * (1 credit) and fall back to the ScrapingBee render (5 credits) when Scrapingdog
 * returns nothing (capped, quota, error) or HTML with no match for the endpoint's
 * link pattern at all (a shell, as Scrapingdog returned for telegraph-search).
 * Every other endpoint renders on ScrapingBee exactly as before.
 *
 * @param {Object} config - SITE_SEARCH_ENDPOINTS entry
 * @param {string} url - fully built search URL
 * @param {{sdFetch?: Function, sbFetch?: Function}} [deps] - injectable for tests
 * @returns {Promise<string>} HTML
 */
async function fetchJsSearchHtml(config, url, deps = {}) {
  // BRO-8323: ScrapingBee is optional. When its key is absent, or its render rejects or comes
  // back empty (cooldown, quota, 4xx), fall through to the free local Playwright render, then a
  // 1-credit Scrapingdog plain page, each accepted only if it shows a result link for this outlet.
  // Playwright matched SB on deadline (10/10 links), timeout (4 vs 2-5) and hollywood-reporter
  // (3/3) in the 2026-11-25 rehearsal; Scrapingdog returned 0 links on deadline and timeout.
  const realSb = deps.sbFetch || fetchWithScrapingBee;
  const sbFetch = async (u) => {
    let sbErr = null;
    try {
      const h = await realSb(u);
      if (h) return h;
    } catch (e) { sbErr = e; }
    // A host the shared SB cooldown has blocked is known not to render; do not turn that free
    // rejection into a Playwright render plus a Scrapingdog credit on every tick.
    if (sbErr && /host cooldown/.test(sbErr.message || '')) throw sbErr;
    const rescued = await rescueJsSearchHtml(config, u, deps);
    if (rescued) return rescued;
    if (sbErr) throw sbErr;
    return '';
  };
  // SCRAPER_USE_SCRAPINGDOG=0 is the global Scrapingdog off switch (scraper.js); fetchWithScrapingdog
  // itself does not read it, so honour it here. It is also the rollback for this reroute.
  if (config.fetchVia !== 'scrapingdog-page' || process.env.SCRAPER_USE_SCRAPINGDOG === '0') return sbFetch(url);
  const sdFetch = deps.sdFetch || ((u) => require('./scraper').fetchWithScrapingdog(u, { renderJs: false }));
  let html = '';
  try {
    const res = await sdFetch(url);
    html = res && typeof res.content === 'string' ? res.content : '';
  } catch (_) {
    html = '';
  }
  if (html) {
    const probe = new RegExp(config.linkPattern.source, config.linkPattern.flags.replace('g', ''));
    // A link match alone is not proof of results: site chrome links to section pages whose
    // path contains "review". A real results page also echoes the query (EW live test
    // 2026-11-03: 82 and 12 occurrences of the title word); a nav-only shell does not.
    let word = '';
    try { word = (new URL(url).searchParams.get('q') || '').toLowerCase().split(/[^a-z0-9]+/).find(w => w.length >= 3) || ''; } catch (_) { word = ''; }
    const echoes = word ? html.toLowerCase().split(word).length - 1 : Infinity;
    if (probe.test(html) && echoes >= 3) return html;
  }
  return sbFetch(url);
}

const STOP_WORDS = new Set(['the', 'and', 'for', 'new', 'review', 'theatre', 'broadway']);

/**
 * BRO-8323: can JS-rendered site search run at all? True with an SB key, or with the keyless
 * rescue (local Playwright, Scrapingdog plain). Callers used to gate on the SB key alone.
 */
function jsSiteSearchAvailable(env = process.env) {
  return Boolean(sbSwitchKey(env)) || env.SB_RESCUE_DISABLED !== '1';
}

/** True when html shows a result link for this outlet and echoes the query (not a nav-only shell). */
function looksLikeSearchResults(config, html, url) {
  if (!html || typeof html !== 'string') return false;
  const probe = new RegExp(config.linkPattern.source, config.linkPattern.flags.replace('g', ''));
  if (!probe.test(html)) return false;
  let word = '';
  try { const sp = new URL(url).searchParams; word = (sp.get('q') || sp.get('s') || '').toLowerCase().split(/[^a-z0-9]+/).find(w => w.length >= 3 && !STOP_WORDS.has(w)) || ''; } catch (_) { word = ''; }
  return word ? html.toLowerCase().split(word).length - 1 >= 3 : true;
}

/**
 * BRO-8323: the no-ScrapingBee path for a JS-rendered search page. Free Playwright render first,
 * then a Scrapingdog plain page (1 credit). Returns html that passes looksLikeSearchResults, else ''.
 * Injectable (deps.pwFetch, deps.sdPlainFetch) for tests. SB_RESCUE_DISABLED=1 turns it off.
 */
async function rescueJsSearchHtml(config, url, deps = {}) {
  if (process.env.SB_RESCUE_DISABLED === '1') return '';
  const pwFetch = deps.pwFetch || ((u) => require('./scraper').fetchWithPlaywright(u, {}));
  const sdPlain = deps.sdPlainFetch || deps.sdFetch || ((u) => require('./scraper').fetchWithScrapingdog(u, { renderJs: false }));
  const tiers = [pwFetch];
  // scrapingdog-page outlets (EW) already tried this exact plain page in fetchJsSearchHtml.
  if (process.env.SCRAPER_USE_SCRAPINGDOG !== '0' && config.fetchVia !== 'scrapingdog-page') tiers.push(sdPlain);
  // BRO-8330 (parent benchmark 2026-11-25): SD render with NO wait returns HTTP 200 and big HTML with zero
  // result links on timeout.com and deadline.com; renderJs + wait:5000 recovers them. The
  // looksLikeSearchResults probe below rejects any shell, so a bare 200 never counts as success.
  const sdRender = deps.sdRenderFetch || ((deps.sdPlainFetch || deps.sdFetch) ? null : (u) => require('./scraper').fetchWithScrapingdog(u, { renderJs: true, wait: 5000 }));
  if (sdRender && process.env.SCRAPER_USE_SCRAPINGDOG !== '0') tiers.push(sdRender);
  for (const t of tiers) {
    try {
      const res = await t(url);
      const html = typeof res === 'string' ? res : (res && typeof res.content === 'string' ? res.content : '');
      if (looksLikeSearchResults(config, html, url)) return html;
    } catch (_) { /* next tier */ }
  }
  return '';
}

/**
 * BRO-7532: free WordPress REST search for requiresJs outlets that expose it.
 * Plain direct GET only (never fetchSSR, which falls back to paid BD/SB).
 * Returns result rows when the search produced at least one real review
 * candidate, otherwise null so the caller runs the paid render as before.
 */
async function tryFreeWpSearch(config, outletId, searchTitle, showTitle, deps = {}, verbose = false, { openingDate = null, market = 'broadway', info = null } = {}) {
  if (process.env.FREE_WP_SEARCH_DISABLED === '1') return null;
  try {
    const url = buildWpSearchUrl(config.freeWp.base, searchTitle);
    const res = await (deps && deps.freeFetch ? deps.freeFetch(url) : _fetchSSRDirect(url, 10000));
    if (!res || res.status !== 200) {
      if (verbose) console.log(`    Site search [${config.name}]: free WP search HTTP ${res && res.status}, using paid render`);
      return null;
    }
    const decision = decideFreeSearch(parseWpSearchResults(res.body), {
      linkPattern: config.linkPattern,
      showTitle,
      urlLooksLike: siteSearchUrlMatchesTitle,
      nonReviewReason: namedNonReviewReason,
      market,
    });
    if (!decision.use) {
      // BRO-7531 follow-up: tell the caller when this no-match is CLEAN (nothing the
      // paid render's own filter would accept). Only checked when the caller asked.
      if (info && info.wantCleanCheck) {
        info.cleanNoMatch = await isCleanWpNoMatch(config, searchTitle, showTitle, res.body, openingDate, deps);
      }
      if (verbose) console.log(`    Site search [${config.name}]: free WP search ${decision.reason}${info && info.cleanNoMatch ? ' (clean)' : ', using paid render'}`);
      return null;
    }
    // Current-production gate: a candidate only counts when its publish date is
    // on/after the show's opening window. An old production's or film's review
    // must never suppress the paid render. Unknown dates/ids => paid render.
    const fetcher = (u) => (deps && deps.freeFetch ? deps.freeFetch(u) : _fetchSSRDirect(u, 10000));
    const current = [];
    for (const hit of decision.hits.slice(0, 3)) {
      if (hit.id == null) continue;
      try {
        const r = await fetcher(buildWpPostDateUrl(config.freeWp.base, hit.id));
        const date = r && r.status === 200 ? JSON.parse(r.body).date : null;
        if (isCurrentProductionPost(date, openingDate)) current.push(hit.url);
      } catch (_) { /* unknown date: not current */ }
    }
    if (verbose) console.log(`    Site search [${config.name}]: free WP search ${current.length ? `hit (${current.length} current)` : 'only stale/undated hits, using paid render'}`);
    if (!current.length) return null;
    return current.map(url => ({ url, outletId: config.outletIdOverride || outletId, outlet: config.name, source: 'site-search' }));
  } catch (err) {
    if (verbose) console.log(`    Site search [${config.name}]: free WP search failed (${String(err.message).slice(0, 60)}), using paid render`);
    return null;
  }
}

/**
 * BRO-7531 follow-up: is the free search's "no match" clean enough to stand?
 * The plain search answer decides when it is short. A full page (common title)
 * is re-asked once, free, bounded to the show's production window; that answer
 * must be complete and hold nothing the paid filter would accept. Any error,
 * block, non-JSON or unknown opening date => not clean => the paid render runs.
 */
// One canary per endpoint per process: is the free search still answering at all?
const _wpCanaryMemo = new Map();
function freeWpEndpointHealthy(base, kind, deps = {}) {
  const check = async () => {
    try {
      const url = buildWpCanaryUrl(base, kind);
      const res = await (deps && deps.freeFetch ? deps.freeFetch(url) : _fetchSSRDirect(url, 10000));
      return !!res && res.status === 200 && (wpRawCount(res.body) || 0) > 0;
    } catch (_) {
      return false;
    }
  };
  if (deps && deps.freeFetch) return check(); // injected fetch (tests): never memoized
  const key = `${kind}:${base}`;
  if (!_wpCanaryMemo.has(key)) _wpCanaryMemo.set(key, check());
  return _wpCanaryMemo.get(key);
}

/**
 * Is the free search's no-match CLEAN (nothing the paid render's own filter would
 * accept, and nothing hidden)? A short first page decides by itself, with or
 * without an opening date. A full first page (common title) gets one
 * date-bounded re-ask, which needs the opening date. An EMPTY answer is only
 * believed when the endpoint's canary still returns rows. Every unclear case is
 * "not clean", which keeps the paid render.
 */
async function isCleanWpNoMatch(config, searchTitle, showTitle, body, openingDate, deps = {}) {
  const filter = { linkPattern: config.linkPattern, showTitle, urlLooksLike: siteSearchUrlMatchesTitle, nonReviewReason: namedNonReviewReason };
  const posts = parseWpSearchResults(body);
  const raw = wpRawCount(body);
  if (isCleanFreeNoMatch(posts, { ...filter, rawCount: raw })) {
    return raw > 0 || freeWpEndpointHealthy(config.freeWp.base, 'search', deps);
  }
  if (!Array.isArray(posts) || Math.max(posts.length, raw || 0) < WP_SEARCH_PAGE_SIZE) return false; // short page with a paid-filter candidate
  const url = buildWpBoundedSearchUrl(config.freeWp.base, searchTitle, openingDate);
  if (!url) return false;
  try {
    const res = await (deps && deps.freeFetch ? deps.freeFetch(url) : _fetchSSRDirect(url, 10000));
    if (!res || res.status !== 200) return false;
    const bRaw = wpRawCount(res.body);
    if (!isCleanFreeNoMatch(parseWpPostsResults(res.body), { ...filter, pageSize: WP_BOUNDED_PAGE_SIZE, rawCount: bRaw })) return false;
    return bRaw > 0 || freeWpEndpointHealthy(config.freeWp.base, 'posts', deps);
  } catch (_) {
    return false;
  }
}

// urlLooksLikeReview imported from ./review-guards (pure function, tested in test-opening-night-fixes.js)

/**
 * BRO-8126: outlet slugs drop the show's generic descriptor (BWW
 * /westend/article/Review-CEILIDH-Shoreditch-Town-Hall-20261030 for "Ceilidh The
 * Musical"), so the raw-title check rejects the real review and the first pass
 * never sees it. Retry with the cleaned search title (cleanSearchTitle strips
 * "The Musical"/"- A Play" only behind an article or separator, so real titles
 * like "Slave Play" are untouched). Kept here, not in the shared urlLooksLikeReview.
 */
// BRO-10132: urlLooksLikeReview() accepts ANY URL for a title with no word longer
// than two characters ("9 to 5", "MJ"). Outlet search pages answer a miss with
// their latest articles, so those titles filed unrelated Netflix and TV reviews
// into _pending. Site search needs the whole title, in order, for them.
function shortTitleNamedInUrl(url, showTitle) {
  // Shortness is judged on the cleaned title: "MJ The Musical" is "MJ".
  const tokens = String(cleanSearchTitle(String(showTitle || '')) || '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
    .replace(/['’]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  if (!tokens.length || tokens.some(w => w.length > 2 && !['the', 'and', 'for'].includes(w))) return true;
  // Path only, without /YYYY/MM/DD/: "13" must not match the day an article ran.
  const path = String(url || '').toLowerCase().replace(/^https?:\/\/[^/]+/, '').split(/[?#]/)[0]
    .replace(/\/(?:19|20)\d\d\/(?:\d\d|[a-z]{3})(?:\/\d\d?)?(?=\/)/g, '');
  return new RegExp(`(?:^|[^a-z0-9])${tokens.join('[^a-z0-9]*')}(?:$|[^a-z0-9])`).test(path);
}

function siteSearchUrlMatchesTitle(url, showTitle, searchTitle) {
  if (!shortTitleNamedInUrl(url, showTitle)) return false;
  if (urlLooksLikeReview(url, showTitle)) return true;
  if (!searchTitle || searchTitle === showTitle) return false;
  // Same rule as urlLooksLikeReview's short-title path: a cleaned title with no
  // word >2 chars ("MJ The Musical" -> "MJ") fail-opens and accepts any URL.
  const meaningful = searchTitle.toLowerCase().replace(/[^a-z0-9\s-]/g, '').split(/\s+/)
    .filter(w => w.length > 2 && !['the', 'and', 'for'].includes(w));
  return meaningful.length > 0 && urlLooksLikeReview(url, searchTitle);
}

/**
 * Search a single outlet's website for a review.
 *
 * @param {string} outletId - Outlet identifier
 * @param {string} showTitle - Show title to search for
 * @param {Object} options
 * @param {boolean} options.verbose - Log progress
 * @param {boolean} options.skipJs - Skip JS-rendered endpoints (save ScrapingBee credits)
 * @param {Object} [options.outcomes] - out-param: outletId -> 'found'|'confirmed-empty'|'failed'|'not-attempted' (BRO-7162 F04)
 * @param {string} options.openingDate - Show's opening date (YYYY-MM-DD). Passed to
 *   fetchAndParse implementations that support date-window filtering (e.g. TheaterMania).
 * @param {Object} [options.show] - Full show object for applies() predicate evaluation.
 *   Opera outlets (bachtrack, parterre-box, operawire, nycr, cva) use
 *   applies: (show) => show.type === 'opera' — they must be gated or they fire
 *   on every non-opera show and burn HTTP/ScrapingBee budget needlessly.
 * @returns {Promise<Array<{url, outletId, outlet, source}>>}
 */
async function searchOutletSite(outletId, showTitle, options = {}) {
  const { verbose = false, skipJs = false, market = 'broadway', openingDate = null, show = null } = options;
  const config = SITE_SEARCH_ENDPOINTS[outletId];
  if (!config) return [];
  if (options.outcomes) options.outcomes[outletId] = 'not-attempted'; // overwritten once a search actually runs
  // Clean title for search queries (strip suffixes, normalize quotes/ampersands)
  const searchTitle = cleanSearchTitle(showTitle);

  // Skip outlets limited to a different market
  if (config.market && config.market !== market) {
    return [];
  }

  // Skip outlets that don't apply to this show type (e.g. opera-only outlets for non-opera shows).
  // Fail CLOSED: if config has applies() but caller didn't pass `show`, treat as not-applicable.
  // Otherwise opera outlets would silently fire on every Broadway show whenever a future caller
  // omits the show argument.
  if (config.applies && (!show || !config.applies(show))) {
    if (verbose) console.log(`    Site search [${config.name}]: skipped (applies() gate — show=${show ? `type=${show.type}` : 'null'})`);
    return [];
  }

  if (config.requiresJs && skipJs) {
    if (verbose) console.log(`    Site search [${config.name}]: skipped (JS-rendered, skipJs=true)`);
    return [];
  }

  try {
    let results;
    let auditedCleanNoMatch = false;
    let marketGateAudited = false; // BRO-8268

    // Custom fetch+parse path (e.g. Algolia JSON API, WP REST API, section page).
    // 4th arg (showId) used by opera outlets for WARN log context — see filterOperaUrls.
    if (config.fetchAndParse) {
      const showId = (show && show.id) || null;
      const urls = await config.fetchAndParse(searchTitle, market, openingDate, showId, show);
      const seen = new Set();
      results = [];
      for (const item of urls) {
        const url = typeof item === 'string' ? item : item.url;
        if (seen.has(url)) continue;
        // skipUrlFilter: config already scoped results to reviews (e.g. Variety /legit/reviews/).
        // Applying urlLooksLikeReview() would reintroduce title-matching and drop valid URLs.
        if (!config.skipUrlFilter && !siteSearchUrlMatchesTitle(url, showTitle, searchTitle)) continue;
        seen.add(url);
        // outletIdOverride lets a sibling entry (e.g. 'vulture-opera') push the
        // canonical outlet id (e.g. 'vulture') downstream so outlet-registry
        // lookups and scoring don't see a stranger id. Required when opera
        // dispatch differs from the default dispatch for the SAME outlet —
        // the map can't carry two entries under one key.
        let effectiveOutletId = config.outletIdOverride || outletId;
        let effectiveOutletName = config.name;
        // resolveOutletPerUrl: for entries that return heterogeneous URLs
        // (e.g. playbill-roundup: NYT + Vulture + FT + ... in one batch),
        // resolve outletId per-URL from the domain. Without this, every URL
        // inherits the entry's outletId and downstream resolveOutletFromUrl
        // is skipped because outlet is already set.
        if (config.resolveOutletPerUrl) {
          try {
            const { resolveOutletFromUrl } = require('./review-normalization');
            const resolved = resolveOutletFromUrl(url);
            if (resolved && resolved.outletId) {
              effectiveOutletId = resolved.outletId;
              effectiveOutletName = resolved.displayName || resolved.outletId;
            }
          } catch (_e) {
            // resolveOutletFromUrl unavailable — leave defaults and let
            // gather-reviews.js's downstream re-resolution kick in via the
            // `if (!outlet)` gate. To enable that gate, clear outlet here.
            effectiveOutletName = null;
          }
        }
        results.push({ url, outletId: effectiveOutletId, outlet: effectiveOutletName, source: 'site-search',
          ...(typeof item === 'object' ? { publishDate: item.publishDate, dateSource: item.dateSource } : {}),
        });
      }
    } else {
      // Standard fetch + regex path
      const marketKeyword = getMarketKeyword(market);
      const searchUrl = config.url
        .replace('{TITLE}', encodeURIComponent(searchTitle))
        .replace('{MARKET_KEYWORD}', marketKeyword);

      // BRO-7532: free WordPress REST search before the paid JS render. Only a
      // usable hit short-circuits; every other outcome falls through unchanged.
      // BRO-7531 follow-up: for off-Broadway / off-West-End shows a CLEAN free
      // no-match also stands (trustCleanFreeNoMatch); every other market, and
      // every unclear answer, still gets the paid render.
      const freeInfo = { wantCleanCheck: trustCleanFreeNoMatch(show), cleanNoMatch: false };
      const freeResults = config.freeWp && config.requiresJs
        ? await tryFreeWpSearch(config, outletId, searchTitle, showTitle, options._deps, verbose, { openingDate: freeSearchAnchorDate(openingDate, show), market, info: freeInfo })
        : null;
      const cleanNoMatch = !freeResults && freeInfo.wantCleanCheck && freeInfo.cleanNoMatch === true;
      // Audit sample: a small share of clean no-matches still pays for the render,
      // so a review the free search cannot see is caught within a few ticks.
      auditedCleanNoMatch = cleanNoMatch && shouldAuditCleanNoMatch(options._deps && options._deps.random ? options._deps.random : Math.random);
      const skipPaid = cleanNoMatch && !auditedCleanNoMatch;
      if (cleanNoMatch && verbose) console.log(`    Site search [${config.name}]: clean free no-match ${auditedCleanNoMatch ? 'audited with the paid render' : 'stands, paid render skipped'} (${show.category})`);

      // BRO-8268: no paid render in a show category where this website has never
      // had a single review (e.g. deadline.com on West End shows). A small random
      // sample still renders so a first-ever review there is caught. See
      // site-search-market-history.js for the evidence and the fail-open rules.
      let skipNeverCovered = false;
      if (!freeResults && !skipPaid && config.requiresJs) {
        const _mh = require('./site-search-market-history');
        const _d = options._deps || {};
        const gate = _mh.neverCoveredMarketDecision({
          domain: config.domain,
          category: show && show.category,
          counts: Object.prototype.hasOwnProperty.call(_d, 'marketHistoryCounts') ? _d.marketHistoryCounts : _mh.loadDomainCategoryCounts(),
        });
        if (gate.skip) {
          // Higher audit rate on press night: a first-ever review there must not wait hours.
          const inWindow = require('./opening-window-backoff').isInOpeningWindow(show, _d.now || new Date());
          marketGateAudited = (_d.random || Math.random)() < _mh.resolveAuditRate(process.env, inWindow);
          skipNeverCovered = !marketGateAudited;
          if (verbose) console.log(`    Site search [${config.name}]: ${config.domain} has no ${show.category} reviews on record; ${marketGateAudited ? 'audit sample, rendering anyway' : 'paid render skipped'}`);
        }
      }
      if (skipNeverCovered) {
        // Nothing was searched on the paid tier, so this is not evidence of a miss.
        if (options.outcomes) options.outcomes[outletId] = 'not-attempted';
        return [];
      }

      // BRO-8323: a non-Broadway show's paid JS render of one outlet host runs at most once per
      // gap (default 30 min; SB_RENDER_GAP_HOURS, SB_MARKET_GATE_DISABLED=1 to turn off). Broadway and
      // unclassified shows always render. Not a miss: nothing was searched, so no give-up credit.
      if (!freeResults && !skipPaid && config.requiresJs && show && show.id) {
        const _g = require('./sb-market-gate');
        const _d = options._deps || {};
        const _last = Object.prototype.hasOwnProperty.call(_d, 'lastRenderMs')
          ? _d.lastRenderMs
          : _g.lastSbRenderMs(require('./provider-telemetry').resolveLedgerPath(), show.id, config.domain);
        const _gap = _g.renderGapDecision({ category: show.category, lastRenderMs: _last, nowMs: (_d.now || new Date()).getTime() });
        if (_gap.skip) {
          if (verbose) console.log(`    Site search [${config.name}]: ${show.category} show rendered ${Math.round(_gap.ageMs / 60000)}min ago (gap ${Math.round(_gap.gapMs / 60000)}min), paid render skipped`);
          if (options.outcomes) options.outcomes[outletId] = 'not-attempted';
          return [];
        }
      }

      let html = '';
      if (freeResults || skipPaid) {
        // free search answered (a validated hit, or a clean no-match); skip the paid render
      } else if (config.requiresJs) {
        html = await fetchJsSearchHtml(config, searchUrl, options._deps && options._deps.sbFetch ? { sbFetch: options._deps.sbFetch } : {});
      } else {
        html = await fetchSSR(searchUrl);
      }

      results = freeResults ? freeResults.slice() : [];
      const seen = new Set();
      let match;
      config.linkPattern.lastIndex = 0;
      while (!freeResults && (match = config.linkPattern.exec(html)) !== null) {
        const url = config.normalizeUrl ? config.normalizeUrl(match[1]) : match[1];
        if (!seen.has(url) && siteSearchUrlMatchesTitle(url, showTitle)) {
          seen.add(url);
          // outletIdOverride honoured here too — it used to apply only on the
          // fetchAndParse path, so a linkPattern sibling entry (e.g.
          // 'telegraph-search') would have leaked its own id downstream as a
          // stranger outlet. Same rationale as the fetchAndParse branch above.
          results.push({
            url,
            outletId: config.outletIdOverride || outletId,
            outlet: config.name,
            source: 'site-search',
          });
        }
      }
    }

    // Both parsers can find news mentioning reviews. Apply the write path's
    // named exclusions before returning candidates, including skipUrlFilter feeds.
    // BRO-7078: plus the writer's off-topic-section rule (film/TV sections), so
    // those hits stop before they become no-byline _pending stubs.
    results = results.filter(result => !namedNonReviewReason(result.url) && !offTopicSectionReason(result.url));
    // The free search called this a clean no-match and the audit render disagrees:
    // always logged, so a blind spot in the free search is visible in the job log.
    if (auditedCleanNoMatch) {
      const missed = results.filter(r => !urlDatedBeforeProduction(r.url, freeSearchAnchorDate(openingDate, show)));
      if (missed.length) console.warn(`FREE-WP-CLEAN-MISS [${config.name}] "${showTitle}": paid render found ${missed.length} result(s) the free search did not: ${missed.slice(0, 3).map(r => r.url).join(' ')}`);
    }

    // BRO-8268: the never-covered audit render found something, so the gate was
    // wrong for this market. Always logged so it can be reviewed and the gate
    // opens by itself once the review lands in reviews.json.
    if (marketGateAudited && results.length) {
      console.warn(`MARKET-HISTORY-AUDIT-HIT [${config.name}] "${showTitle}" (${show && show.category}): ${results.slice(0, 3).map(r => r.url).join(' ')}`);
    }
    if (verbose) {
      console.log(`    Site search [${config.name}]: ${results.length} result(s)`);
    }
    // BRO-7162 F04: a completed search is evidence; an error (below) is not.
    if (options.outcomes) options.outcomes[outletId] = results.length ? 'found' : 'confirmed-empty';
    return results;
  } catch (err) {
    if (verbose) {
      console.log(`    Site search [${config.name}]: ${err.message}`);
    }
    if (options.outcomes) options.outcomes[outletId] = 'failed';
    return []; // Non-fatal — SERP layer will catch this outlet
  }
}

/**
 * Search multiple outlet websites for reviews.
 *
 * @param {string} showTitle - Show title
 * @param {string[]} outletIds - Which outlets to search (only searches outlets in SITE_SEARCH_ENDPOINTS)
 * @param {Object} options
 * @param {Set} options.knownUrls - Already-discovered URLs to skip
 * @param {boolean} options.verbose - Log progress
 * @param {boolean} options.skipJs - Skip JS-rendered endpoints
 * @param {Object} [options.show] - Full show object; passed to applies() predicates on
 *   outlet configs. Opera outlets use applies: (show) => show.type === 'opera'.
 * @returns {Promise<Array<{url, outletId, outlet, source}>>}
 */
async function searchOutletSites(showTitle, outletIds, options = {}) {
  const { knownUrls = new Set(), verbose = false, skipJs = false, market = 'broadway', openingDate = null, show = null, outcomes = null } = options;
  const results = [];

  for (const outletId of outletIds) {
    if (!SITE_SEARCH_ENDPOINTS[outletId]) continue;

    const found = await searchOutletSite(outletId, showTitle, { verbose, skipJs, market, openingDate, show, outcomes });
    for (const result of found) {
      if (!knownUrls.has(result.url)) {
        results.push(result);
      }
    }
  }

  return results;
}

/**
 * Which SITE_SEARCH_ENDPOINTS keys are worth querying for a given show right now.
 * Pure selection logic shared by gather-reviews.js's STEP 1c (#767) and
 * opening-night-poller.js's SSR and JS phases (BRO-3383). The poller passes an empty
 * found set for its unconditional free SSR pass and the accumulated found set
 * for its missing-outlet-only JS pass.
 *
 * Missing-check is keyed on the EFFECTIVE outlet id: a sibling entry (e.g.
 * 'telegraph-search' → 'telegraph') must not re-fire for an outlet already covered
 * under its canonical id.
 *
 * @param {string} market - 'broadway' | 'west-end' (etc.) — matched against each endpoint's `market`
 * @param {Object|null} show - Full show object; passed to applies() predicates (opera-only outlets)
 * @param {Set<string>} alreadyFoundIds - Lowercased outletIds already covered by earlier layers
 * @param {boolean} [includeJs] - When false (default true), only requiresJs=false endpoints pass
 * @returns {string[]} SITE_SEARCH_ENDPOINTS keys to search
 */
function selectApplicableSiteSearchOutlets(market, show, alreadyFoundIds = new Set(), includeJs = true) {
  return Object.keys(SITE_SEARCH_ENDPOINTS).filter(id => {
    const ep = SITE_SEARCH_ENDPOINTS[id];
    const effectiveId = (ep.outletIdOverride || id).toLowerCase();
    return (includeJs || !ep.requiresJs)
      && (!ep.market || ep.market === market)
      && (!ep.applies || ep.applies(show))
      && !alreadyFoundIds.has(effectiveId);
  });
}

/**
 * Daily Mail Google News sitemap: does this <news:title> headline look like a
 * review of showTitle? Half the title's significant words, the generic-title
 * phrase rule (BRO-2760), and a review/theatre cue in the headline.
 * @param {string} showTitle
 * @param {string} headline  raw <news:title> text
 * @returns {boolean}
 */
// BRO-4053: DM theatre-review headlines are punchy ("Marmalade magic...") and often carry neither "review" nor
// "theatre"; the critic's name is in the URL slug ("...PATRICK-MARMION-reviews-...") instead. 0 of 14 big Nov-Dec
// 2026 West End openings were found while the headline word was required.
const DM_THEATRE_CRITIC_SLUG = /patrick-marmion|georgina-brown|quentin-letts|gore-langton|-marmion-/i;
function dailyMailHeadlineMatches(showTitle, headline, url) {
  if (!showTitle || !headline) return false;
  // titleMatchWords() drops apostrophes ("Hell's" -> "hells"), so the headline must too.
  const titleLower = headline.toLowerCase().replace(/['’]/g, '');
  // Join-aware words (BRO-3399): the old strip glued "Pre-Existing" into
  // "preexisting", which never matched a headline that keeps its hyphen.
  const showWords = titleMatchWords(showTitle);
  // BRO-9516: no distinctive word ("ha ha ha ha ha ha ha") made 0 >= 0 true, so
  // every "review" headline matched and filed The Lives of Others under it.
  if (showWords.length === 0) return false;
  const matchCount = showWords.filter(w => textHasWord(titleLower, w)).length;
  // A colon subtitle is rarely in a headline ("Doubt: A Parable" runs as "Doubt review").
  const mainWords = titleMatchWords(showTitle.split(':')[0]);
  const minWords = Math.min(2, mainWords.length || showWords.length);
  // BRO-2760: "The Story"-style titles need the full phrase, not substring "story".
  return passesGenericTitleIdentity(headline, showTitle) &&
    // BRO-10132: two words at least. Half of a two-word title was one common word,
    // so any "Christmas" TV review matched "A Christmas Carol".
    matchCount >= Math.max(Math.ceil(showWords.length * 0.5), minWords) &&
    (titleLower.includes('review') || titleLower.includes('theatre') || titleLower.includes('west end')
      || (!!url && /^\/(?:tvshowbiz|tv|home\/event)\//.test(safePath(url)) && DM_THEATRE_CRITIC_SLUG.test(safePath(url))));
}
function safePath(u) { try { return new URL(u).pathname; } catch { return ''; } }

module.exports = {
  siteSearchUrlMatchesTitle,
  operaTitleMatch,
  dailyMailHeadlineMatches,
  searchOutletSites,
  searchOutletSite,
  selectApplicableSiteSearchOutlets,
  SITE_SEARCH_ENDPOINTS,
  fetchJsSearchHtml,
  rescueJsSearchHtml,
  jsSiteSearchAvailable,
  tryFreeWpSearch,
  extractVultureTheaterArticleUrls,
  extractGuardianRssReviewUrls,
  extractSectionLinks,
  extractBwwWestEndReviewUrls,
  _sectionCache,
  urlLooksLikeReview,
  operaTitleWords,
  filterOperaUrls,
  isOperawireReviewUrl,
  parterrePostMatchesShow,
  wpPostMatchesShow,
};
