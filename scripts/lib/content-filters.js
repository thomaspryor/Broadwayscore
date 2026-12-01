/**
 * Shared content filters for Broadway/non-Broadway classification.
 *
 * Single source of truth — imported by scrape-playbill-verdict.js,
 * scrape-bww-reviews.js, scrape-cast-changes.js, and any future scrapers.
 *
 * Superset of all patterns previously duplicated across 3 files.
 */

const { hasOnlyForwardTenseTourMention } = require('./excerpt-validation');

/**
 * Returns true if the text indicates non-Broadway content (tour, off-Broadway,
 * regional, film/TV, streaming, West End, etc.)
 *
 * @param {string} text - Title, outlet name, or article text to check
 * @param {Object} options - { allowOffBroadway: boolean, allowWestEnd: boolean }
 * @returns {boolean}
 */
function isNotBroadway(text, options = {}) {
  if (!text) return false;
  const lower = text.toLowerCase();
  // allowTour: the target is a national tour (BRO-4262), so tour language and
  // tour-stop cities are its own coverage, not evidence of another production.
  const { allowOffBroadway = false, allowWestEnd = false, allowOpera = false, allowRegional = false, allowTour = false } = options;

  // Off-Broadway / regional — skip these checks if allowOffBroadway
  // ("world premiere" also gets a pass under allowRegional: feeder-venue
  // roundups are almost all world premieres — Iceboy!, CrazySexyCool 2026-07).
  if (!allowOffBroadway) {
    if (lower.includes('off-broadway') ||
        lower.includes('off broadway') ||
        // Off-Broadway venues
        lower.includes('public theater') || lower.includes('at the public') ||
        // World premieres — many off-Broadway shows ARE world premieres
        (!allowRegional && lower.includes('world premiere'))) {
      return true;
    }
  }

  // West End / London — skip these checks if allowWestEnd
  if (!allowWestEnd) {
    if (lower.includes('west end') ||
        lower.includes('london') ||
        // UK venues that could appear in review text
        lower.includes('playhouse theatre')) {
      return true;
    }
  }

  // Tour phrases: apply forward-tense carve-out. A Broadway review that mentions
  // "a national tour is planned" is not a tour review. Postmortem #18 (2026-04).
  const hasTourPhrase =
    lower.includes('national tour') ||
    lower.includes('north american tour') ||
    lower.includes('touring production') ||
    lower.includes('touring cast') ||
    lower.includes('touring company');
  if (!allowTour && hasTourPhrase && !hasOnlyForwardTenseTourMention(text)) {
    return true;
  }

  return (
    // Always rejected regardless of category — but allowOpera={true} for shows
    // tagged type='opera' (Met Opera productions etc.)
    (!allowOpera && lower.includes('opera')) ||
    (!allowRegional && !allowTour && lower.includes('in chicago')) ||
    // Film / movie
    lower.includes('film review') ||
    lower.includes('film adaptation') ||
    lower.includes('filmed version') ||
    lower.includes('movie') ||
    lower.includes('on film') ||
    lower.includes('on screen') ||
    // Regional venues (NOT off-Broadway NYC venues, NOT West End).
    // allowRegional={true} passes these through: category:'regional' shows
    // (Broadway-feeder tryouts) live at exactly these venues, and the
    // aggregator pre-match filters must let their articles reach the
    // matcher / unmatched audit (auto-promotion chain, 2026-07-08).
    (!allowRegional && (
      lower.includes('chicago shakespeare') ||
      lower.includes('old globe') || lower.includes('la jolla') ||
      lower.includes('at the ahmanson')
    )) ||
    lower.includes('hollywood bowl') ||
    // TV specials and streaming
    (lower.includes(' live') && (lower.includes('nbc') || lower.includes('tv') || lower.includes('fox'))) ||
    lower.includes('tv review') || lower.includes('tv series') || lower.includes('tv show') ||
    lower.includes('apple tv') || lower.includes('netflix') ||
    lower.includes('hulu') || lower.includes('disney+') ||
    lower.includes('streaming') || lower.includes('amazon prime')
  );
}

/**
 * Check if a URL's embedded year falls outside a production's date window.
 * Returns true if the URL year is clearly wrong (safe reject filter).
 *
 * Per CLAUDE.md §6, URL years are unreliable for positive matching
 * but safe as a reject filter.
 * (Defined below, after the CurtainUp suffix-year helpers it uses.)
 */
/**
 * CurtainUp names review pages with a two-digit year suffix and no /YYYY/
 * segment (visitwtf14.html, bronxtalebway16.html, frozenbway18): BRO-4548
 * filed a 2014 Williamstown review on a later production because no year
 * check could read it. Returns the 4-digit year, or null when the host is not
 * CurtainUp, the digits do not follow a letter (title numbers such as 1776 or
 * 1984 are not years), or the year falls outside CurtainUp's life (1996 on).
 * @param {string} url
 * @param {Date} [now]
 * @returns {number|null}
 */
const NUMBERED_TITLE_WORDS_STATIC = ['catch22', 'apollo13', 'ocean11', 'area51', 'rent96'];
let numberedTitleWordsCache = null;
let numberedTitleWordsCachePath = null;
/** Compact "word+2-digit number" tokens from show titles (catch22, photograph51). */
function numberedTitleWords() {
  // BRO-8107: SHOWS_JSON_PATH-aware, cache keyed by path (a fixture is honoured).
  const raw = require('./shows-json-path').showsJsonPath();
  if (numberedTitleWordsCache && numberedTitleWordsCachePath === raw) return numberedTitleWordsCache;
  const words = new Set(NUMBERED_TITLE_WORDS_STATIC);
  try {
    const data = JSON.parse(require('fs').readFileSync(raw, 'utf8'));
    for (const s of (Array.isArray(data) ? data : data.shows || [])) {
      const title = String((s && s.title) || '').toLowerCase().replace(/['’]s\b/g, '').replace(/['’]/g, '');
      for (const m of title.matchAll(/([a-z]+)[\s-]?(\d{2})(?!\d)/g)) words.add(m[1] + m[2]);
    }
  } catch { /* shows.json absent: static list only */ }
  numberedTitleWordsCache = words;
  numberedTitleWordsCachePath = raw;
  return words;
}

function curtainupSuffixYear(url, now = new Date()) {
  let u;
  try { u = new URL(String(url || '')); } catch { return null; }
  if (!/(^|\.)curtainup\.com$/i.test(u.hostname)) return null;
  const last = u.pathname.split('/').filter(Boolean).pop() || '';
  const m = last.match(/[a-z](\d{2})(?:\.html?)?$/i);
  if (!m) return null;
  // A title that ends in a number (Catch-22, Apollo 13, Photograph 51) would
  // read as a year: never trust the suffix when the slug ends in such a title.
  const stem = last.replace(/\.html?$/i, '').toLowerCase();
  for (const word of numberedTitleWords()) if (stem.endsWith(word)) return null;
  const yy = Number(m[1]);
  const currentYear = now.getUTCFullYear();
  const year = yy <= (currentYear % 100) + 1 ? 2000 + yy : 1900 + yy;
  return year >= 1996 && year <= currentYear + 1 ? year : null;
}

/**
 * New York Theatre Guide's old review pages carry the same two-digit year
 * suffix (newyorktheatreguide.com/reviews/stuffed16.htm). BRO-5545: Playbill
 * Verdict listed that 2016 New York review for the 2026 off-West End Stuffed and
 * the year check could not read it. Only the old .htm/.html form is read; the
 * current slug form (/reviews/<title>-broadway-review) never ends in one. Same
 * numbered-title and lifespan rules as CurtainUp (NYTG reviews from 1996).
 * Over reviews.json: 14 rows have this form, all inside their show's window.
 * @param {string} url
 * @param {Date} [now]
 * @returns {number|null}
 */
function nytgSuffixYear(url, now = new Date()) {
  let u;
  try { u = new URL(String(url || '')); } catch { return null; }
  if (!/(^|\.)newyorktheatreguide\.com$/i.test(u.hostname)) return null;
  if (!/^\/reviews\/[^/]+\.html?$/i.test(u.pathname)) return null;
  // Same parsing as CurtainUp: re-run it on a CurtainUp-host copy of the path.
  return curtainupSuffixYear(`https://www.curtainup.com${u.pathname}`, now);
}

/**
 * @param {string} url
 * @param {number} openingYear
 * @param {number} [closingYear]
 * @param {object|string|string[]} [titles] - the show ({ title, akaTitles }) or
 *   its title(s). BRO-8591: a bare /YYYY/ segment that is the show's own title
 *   year ("/1984/" on the show "1984") is not the article's year.
 */
function isUrlYearOutsideWindow(url, openingYear, closingYear, titles) {
  if (!url || !openingYear) return false;
  const pathYear = require('./show-title-years').firstPathYearExcludingTitle(url, titles);
  const urlYear = pathYear || (curtainupSuffixYear(url) || nytgSuffixYear(url));
  if (!urlYear) return false;
  // If show is still running (no closingYear), allow up to current year + 1
  const currentYear = new Date().getFullYear();
  const upper = closingYear
    ? Math.max(closingYear + 1, openingYear + 2)
    : currentYear + 1;
  return urlYear < openingYear - 3 || urlYear > upper;
}

/**
 * URL path markers indicating non-Broadway productions that share a show title.
 * These are safe hard-rejects at SERP discovery time — if ANY of these strings
 * appear in the URL (case-insensitive), the result is almost certainly a different
 * production (tryout, TV, film, world premiere).
 *
 * Confirmed incidents:
 *  - 2026-04-20 Schmigadoon opening: SERP returned Kennedy Center world-premiere
 *    roundup (2025) instead of Broadway; 9 T1/T2 URLs scraped for Kennedy Center
 *    tryout, 2021 Apple TV+ series, and an Off-Broadway Transfer.
 *
 * Used by:
 *  - scripts/lib/url-discovery.js (general SERP prefilter, all outlets)
 *  - scripts/lib/bww-roundup-validator.js (BWW RR slug validation)
 *  - scripts/collect-review-texts.js (via url-discovery)
 *
 * Do NOT add generic words like "review" — this list is strictly for URL
 * patterns that identify a DIFFERENT production of the same title.
 */
const TRYOUT_URL_MARKERS = [
  'world-premiere',
  'world_premiere',
  'kennedy-center',
  'kennedycenter',
  'pre-broadway',
  'prebroadway',
  'out-of-town',
  'tryout',
  'try-out',
  'tv-review',
  'tv_review',
  'television-review',
  'film-review',
  'film_review',
  'movie-review',
  'streaming-review',
  'netflix-review',
  'apple-tv',
  'appletv',
  'disney-plus',
  'la-jolla',
  'old-globe',
  'old_globe',
  'ahmanson',
  'geffen-playhouse',
  'national-tour',
  'tour-review',
  'on-tour',
];

/**
 * Returns true if the URL contains any tryout/TV/film/pre-Broadway marker.
 * Used as a SERP prefilter and BWW slug validator.
 *
 * @param {string} url - Full URL or URL slug
 * @returns {{ rejected: boolean, marker?: string }}
 */
function hasTryoutUrlMarker(url) {
  if (!url || typeof url !== 'string') return { rejected: false };
  const lower = url.toLowerCase();
  for (const marker of TRYOUT_URL_MARKERS) {
    if (lower.includes(marker)) {
      return { rejected: true, marker };
    }
  }
  return { rejected: false };
}

/**
 * Opera production disambiguation — Met opera URLs vs. all OTHER opera companies'
 * productions of the same title. "Eugene Onegin" / "La Traviata" / "Tristan und
 * Isolde" are performed by Met, Royal Opera, Paris Opera, Sydney, Bolshoi, etc.;
 * Operawire/Bachtrack/NYCR/CVA review every major production. Without a filter,
 * a search for the show title returns the wrong production's review.
 *
 * REJECT-list (not a Met-keep regex) by design: fails OPEN. Unknown opera houses'
 * URLs pass through and get title-validated downstream. A keep-regex would silently
 * return zero results when Operawire's slug format changes (caught in pre-mortem).
 *
 * Use opera-house slugs that appear in URL patterns of the major reviewers.
 * Add new houses as you encounter them in the wild.
 */
const NON_MET_OPERA_URL_MARKERS = [
  // Australia
  'opera-australia', 'sydney-opera',
  // UK
  'royal-opera-house', 'royal-opera-', 'covent-garden', 'glyndebourne',
  'london-coliseum', 'english-national-opera', '/eno-', '-eno-',
  // France
  'paris-opera', 'opera-bastille', 'opera-de-paris', 'opera-comique',
  // Germany / Austria
  'wiener-staatsoper', 'staatsoper-berlin', 'deutsche-oper-berlin',
  'bayerische-staatsoper', 'munich-opera',
  // Italy
  'la-scala', 'teatro-alla-scala',
  // Russia
  'bolshoi', 'mariinsky',
  // Spain
  '-in-valencia', 'palau-de-les-arts',
  // US (non-Met)
  'lyric-opera-chicago', 'chicago-lyric-opera', 'houston-grand-opera',
  'sf-opera', 'san-francisco-opera', 'seattle-opera', 'pittsburgh-opera',
  'washington-national-opera', 'la-opera-', 'los-angeles-opera',
  'santa-fe-opera', 'opera-philadelphia', 'wolf-trap',
  // UK/US festival and regional companies (Opera Today covers them heavily; BRO-6766)
  'glimmerglass', 'garsington', 'grange-park', 'opera-north', 'scottish-opera',
  'welsh-national-opera', 'opera-holland-park', 'longborough', 'des-moines-metro',
  // Festivals
  'salzburg-festival', 'bayreuth', 'aix-festival',
  'adelaide-festival', 'edinburgh-festival',
];

/**
 * Returns true if the URL matches a known non-Met opera company slug.
 * Used by opera outlet fetchAndParse callbacks (Operawire, Bachtrack, NYCR, CVA,
 * Parterre) to filter out wrong-production URLs before returning to the discovery
 * pipeline. Does NOT replace title/year filters — it complements them.
 *
 * @param {string} url - Full URL or URL slug
 * @returns {{ rejected: boolean, marker?: string }}
 */
function hasNonMetOperaUrlMarker(url, house) {
  if (!url || typeof url !== 'string') return { rejected: false };
  const lower = url.toLowerCase();
  // House-aware (BRO-6782): a show at a non-Met house keeps ITS OWN house
  // markers (otherwise every ENO/SFO/ROH review URL is rejected) and instead
  // rejects the Met's, so a Met "Tosca" page never lands on the ENO "Tosca".
  const own = house && OPERA_HOUSE_MARKERS[house];
  const markers = own
    ? [...MET_OPERA_URL_MARKERS, ...NON_MET_OPERA_URL_MARKERS.filter(m => !own.includes(m))]
    : NON_MET_OPERA_URL_MARKERS;
  for (const marker of markers) {
    if (lower.includes(marker)) {
      return { rejected: true, marker };
    }
  }
  return { rejected: false };
}

/** Per-house slug markers (subset of NON_MET_OPERA_URL_MARKERS). */
const OPERA_HOUSE_MARKERS = {
  roh: ['royal-opera-house', 'royal-opera-', 'covent-garden'],
  eno: ['london-coliseum', 'english-national-opera', '/eno-', '-eno-'],
  sfo: ['sf-opera', 'san-francisco-opera'],
};
const MET_OPERA_URL_MARKERS = ['metropolitan-opera', 'met-opera', '/the-met-', '-at-the-met'];

/** Venue string -> house key ('roh' | 'eno' | 'sfo'), or null for the Met / unknown. Mirrors src/lib/show-market.ts. */
function operaHouseForVenue(venue) {
  if (!venue) return null;
  if (/royal (ballet and )?opera|covent garden/i.test(venue)) return 'roh';
  if (/war memorial opera house|san francisco opera/i.test(venue)) return 'sfo';
  if (/london coliseum|english national opera/i.test(venue)) return 'eno';
  return null;
}

/**
 * Outlets known to publish "anticipation" / preview / feature pieces well
 * before opening night. For these outlets an ingest-time gate is tighter:
 * anything published before openingDate is rejected unless manually cleared
 * (humanReviewedEarlyPublish: true in the source review file).
 *
 * Confirmed incident:
 *  - 2026-04-20 Schmigadoon opening: frontmezzjunkies post published 2026-04-04
 *    (16 days pre-opening) got scored 76 and reached the review pool. Bug #5
 *    in the Schmigadoon 2026 postmortem.
 *
 * Do NOT add T1 news outlets here (NYT, Variety, etc.) — their embargo-lift
 * coverage is legitimately 48–72h pre-opening and the default 2-day grace
 * already accommodates it.
 */
const PREVIEW_HEAVY_OUTLETS = new Set([
  'frontmezzjunkies',
  'broadwaydirect',
  'broadway-direct',
]);

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Default: allow publishDate up to 2 days before openingDate for Broadway/WE
 * (matches the post-broadcast audit check at scripts/lib/opening-night-checks/
 * publish-date-pre-opening.check.js). Press embargoes routinely lift 24–48h
 * early, so this grace is load-bearing for T1 outlets.
 */
const DEFAULT_GRACE_DAYS_BEFORE_OPENING = 2;

/**
 * Off-Broadway grace: bumped from 2 → 14 days 2026-05-27 after Bedlam's Othello
 * incident (Notion 36d637c5-416f-81d4-9ead-e8b69574a25b). OB shows don't have
 * press embargoes — critics legitimately review during the 14-21 day preview
 * window. Example: Bedlam's Othello previews 2026-04-19, opens 2026-05-10;
 * Helen Shaw's NYT review landed 2026-05-06 (4 days before opening), 17 days
 * into previews — that's standard OB cadence and the 2-day default was
 * silently flagging it as anticipatory. Same for off-west-end.
 *
 * Selection is by show category — see isAnticipatoryPreviewPost() for the
 * dispatch.
 */
const OFF_BROADWAY_GRACE_DAYS_BEFORE_OPENING = 14;

/**
 * Preview-heavy outlets publish pre-opening feature pieces that read like
 * reviews but aren't. For these outlets, require publishDate >= openingDate
 * (grace = 0). Override via opts.gracePreviewHeavyOutlet in tests.
 */
const PREVIEW_HEAVY_GRACE_DAYS = 0;

/**
 * Owner decision 2026-11-25 (BRO-8324, option A): reviews of preview
 * performances count. Once a show has played its first preview a critic can
 * review a real performance (West End and UK outlets routinely do), so the
 * anticipatory cutoff moves back to previewsStartDate when that is earlier than
 * the openingDate grace. This matches the post-publish audit
 * (opening-night-checks/publish-date-pre-opening.check.js), which already
 * accepted reviews from previewsStartDate on.
 *
 * A previewsStartDate more than this many days before openingDate is ignored:
 * those are interrupted runs (the 2020 pandemic closures) where the early
 * window would re-admit the earlier production's reviews.
 * Preview-heavy outlets are unaffected: their pre-opening pieces are features,
 * not reviews of a performance.
 */
const PREVIEW_START_MAX_LEAD_DAYS = 60;

/**
 * Returns whether a review is an anticipatory pre-opening-night post that
 * should be rejected at ingest. Matches the semantics of the existing
 * post-broadcast audit check (publish-date-pre-opening.check.js) but fires
 * BEFORE the review reaches reviews.json / scoring.
 *
 * Bypass: opt-in via humanReviewedEarlyPublish=true on the source file.
 * Curators may intentionally clear anticipatory posts they've verified as
 * legitimate reviews (rare — typically only for T1 embargo-lift coverage).
 *
 * @param {string|null} publishDate - Review publish date (YYYY-MM-DD)
 * @param {string|null} openingDate - Show opening date (YYYY-MM-DD)
 * @param {string|null} outletId - Review outlet ID (normalized)
 * @param {Object} [opts]
 * @param {boolean} [opts.humanReviewedEarlyPublish] - Manual clear flag from source file
 * @param {number} [opts.graceDays] - Override default 2-day grace (non-preview outlets)
 * @param {number} [opts.gracePreviewHeavyOutlet] - Override 0-day grace for preview-heavy outlets
 * @param {string} [opts.url] - The page url. A regional page whose url says review, and whose
 *   opts.text names a distinctive word of opts.showVenue, gets the 14-day grace (BRO-8471); without
 *   them regional keeps the 2-day default.
 * @param {string} [opts.text] - The review body (fullText, or the parked wrongFullText).
 * @param {string|object} [opts.showVenue] - The show's venue (read-only gate input).
 * @param {string} [opts.previewsStartDate] - Show's first preview (YYYY-MM-DD). Reviews dated on/after it
 *   are not anticipatory for non-preview-heavy outlets (BRO-8324). Ignored when more than
 *   PREVIEW_START_MAX_LEAD_DAYS before openingDate.
 * @returns {{ rejected: boolean, reason?: string, daysBeforeOpening?: number, outletCategory?: 'preview-heavy'|'default' }}
 */
/**
 * BRO-8471: does the url path say this page is a review? "review", "reviews", "critic",
 * "critique" count. The query string is ignored (?q=review proves nothing), and a path
 * that also says "preview" or sits under /events/ or /tickets/ is not a review page
 * (/theatre-reviews/previews/x is a preview piece, which is what the gate exists to catch).
 * @param {string|null|undefined} url
 * @returns {boolean}
 */
function isReviewSlugUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  let p = url;
  try { p = new URL(url).pathname; } catch { p = url.split(/[?#]/)[0]; }
  try { p = decodeURIComponent(p); } catch { /* malformed escape: test raw */ }
  if (/preview|\/(events?|tickets?|calendar|whats-on)\//i.test(p)) return false;
  return /review|(?<![a-z])(critic|critique)(?![a-z])/i.test(p);
}

// Words that name no particular house: a match on one of them proves nothing.
const VENUE_STOPWORDS = new Set(['theatre', 'theater', 'theatres', 'theaters', 'center', 'centre', 'the',
  'arts', 'art', 'stage', 'stages', 'company', 'studio', 'studios', 'hall', 'house', 'main', 'street',
  'performing', 'cultural', 'new', 'and', 'for', 'playhouse', 'repertory', 'festival', 'city', 'downtown',
  'mainstage', 'space', 'black', 'box', 'room', 'auditorium', 'opera', 'music', 'university', 'college',
  'school', 'community']);

const foldAccents = (x) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

function wordsOf(segment) {
  return segment.trim().split(/[\s-]+/)
    .map((w) => foldAccents(w).replace(/[^A-Za-z']/g, ''))
    .filter((w) => w.length >= 4 && !VENUE_STOPWORDS.has(w.toLowerCase()));
}

/**
 * BRO-8471: the distinctive words of a venue string ("Umbrella Arts, Concord, MA" ->
 * Umbrella, Concord): 4+ letters, not a stopword, not a 2-letter state code, accents folded.
 * With { nameOnly: true } only the house name (the part before the first comma) counts:
 * the town alone does not identify a production (another house in the same town
 * mentions it too).
 * @param {string|{name?:string}|null|undefined} venue
 * @param {{nameOnly?: boolean}} [o]
 * @returns {string[]}
 */
// Venue name as a plain string (a read for matching, never a write).
function venueString(x) {
  if (typeof x === 'string') return x;
  return x && typeof x.name === 'string' ? x.name : '';
}
function venueTokens(venue, o = {}) {
  const v = venueString(venue);
  const segs = v.split(/[,()/\u2013\u2014]|\s-\s/);
  return [...new Set((o.nameOnly ? segs.slice(0, 1) : segs).flatMap(wordsOf))];
}

/**
 * BRO-8471: does the review text name the venue's house (a distinctive word of the name
 * before the first comma, or the whole name when it has none)? A one-word generic name
 * never matches: fail closed.
 * @param {string|null|undefined} text
 * @param {string|{name?:string}|null|undefined} venue
 * @returns {boolean}
 */
function textNamesVenue(text, venue) {
  if (typeof text !== 'string' || !text) return false;
  const t = foldAccents(text);
  const toks = venueTokens(venue, { nameOnly: true });
  if (toks.length > 1) return toks.some((w) => new RegExp(`\\b${w}\\b`, 'i').test(t));
  // BRO-8493: one token left after the stopwords ("Court", "Victory", "Alliance", "Signature": 17 live
  // regional venues) is a common word, so a bare match proves nothing. It must appear in its
  // capitalized proper-noun form AND sit beside a house word ("Court Theatre", "the Alliance Stage")
  // or come with the venue's town ("Court ... Chicago").
  if (toks.length === 1) {
    const w = toks[0];
    const lw = w.toLowerCase();
    const cap = [...new Set([w, lw[0].toUpperCase() + lw.slice(1)])].join('|'); // as written (TimeLine) or plain capitalized
    const tokRe = new RegExp(`\\b(?:${cap}|${w.toUpperCase()})\\b`, 'g');
    if (!tokRe.test(t)) return false;
    tokRe.lastIndex = 0;
    const anyCase = (x) => `(?:[${x[0].toUpperCase()}${x[0]}]${x.slice(1)}|${x.toUpperCase()})`;
    const house = `(?:${['theatre', 'theater', 'theatres', 'theaters', 'stage', 'playhouse', 'rep', 'repertory', 'center', 'centre',
      'company', 'arts', 'festival', 'studio', 'studios', 'hall', 'house'].map(anyCase).join('|')})`;
    if (new RegExp(`\\b(?:${cap}|${w.toUpperCase()})\\s+${house}\\b|\\b${house}\\s+(?:(?:of|at)\\s+)?(?:the\\s+)?(?:${cap}|${w.toUpperCase()})\\b`).test(t)) return true;
    // Proper-noun use needs the word never to appear in lowercase in the text (a common word like "court" shows up both ways).
    const neverLower = !new RegExp(`\\b${lw}\\b`).test(t);
    // "at the Goodman": the house right after "at" (+ "the"), nothing skipped ("at the Supreme Court" must not pass).
    if (neverLower && new RegExp(`\\b[Aa]t\\s+(?:[Tt]he\\s+)?(?:${cap}|${w.toUpperCase()})\\b`).test(t)) return true;
    // The house's full name ("The Old Globe", leading "The" optional) written out.
    const full = foldAccents(venueString(venue).split(/[,()/\u2013\u2014]|\s-\s/)[0]).replace(/^\s*the\s+/i, '').trim();
    if (/\s/.test(full) && new RegExp(`\\b${full.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}\\b`, 'i').test(t)) return true;
    // A house name used bare ("Northlight, which has produced...", "The floor of the Crucible"): capitalized mid-sentence
    // (not after a terminator, quote, bracket, dash or line break) and after no other capitalized word ("Supreme Court").
    if (neverLower) {
      const bare = new RegExp(`(?<![.!?:"'\\u201c\\u2018(\\u2014\\n]\\s*)(?<![\\p{L}\\p{N}'-])(?<![A-Z][\\w'-]*\\s+)(?<!^)(?:${cap})\\b(?!,\\s+[A-Z])`, 'gu');
      if (bare.test(t)) return true;
    }
    // The town must sit near the house name (a bare "Supreme Court ... Chicago" 200 chars apart is not the venue).
    const towns = venueTokens(venue).filter((c) => c.toLowerCase() !== lw).map((c) => c.toLowerCase());
    if (!towns.length) return false;
    const townRe = new RegExp(`\\b(?:${towns.map((c) => `${c[0].toUpperCase()}${c.slice(1)}|${c.toUpperCase()}`).join('|')})\\b`);
    for (let m = tokRe.exec(t); m; m = tokRe.exec(t)) {
      if (townRe.test(t.slice(Math.max(0, m.index - 120), m.index + w.length + 120))) return true;
    }
    return false;
  }
  // A short house name ("Theater Wit", "The Den Theatre") has no 4-letter distinctive
  // word, so the whole name must appear ("Den Theatre", leading "The" optional).
  const v = venueString(venue);
  const words = foldAccents(v.split(/[,()/\u2013\u2014]|\s-\s/)[0]).replace(/^\s*the\s+/i, '')
    .split(/\s+/).map((w) => w.replace(/[^A-Za-z']/g, '')).filter(Boolean);
  if (words.length < 2) return false;
  return new RegExp(`\\b${words.join('\\s+')}\\b`, 'i').test(t);
}

function isAnticipatoryPreviewPost(publishDate, openingDate, outletId, opts = {}) {
  if (opts.humanReviewedEarlyPublish === true) {
    return { rejected: false };
  }
  if (!publishDate || !openingDate) {
    return { rejected: false };
  }

  const opening = new Date(openingDate);
  const publish = new Date(require('./date-utils').toDateMs(publishDate));
  if (Number.isNaN(opening.getTime()) || Number.isNaN(publish.getTime())) {
    return { rejected: false };
  }

  const isPreviewHeavy = !!(outletId && PREVIEW_HEAVY_OUTLETS.has(String(outletId).toLowerCase()));
  // BRO-8471: a regional page whose url says it is a review shares the 14-day grace.
  // Regional houses run no press-embargo cadence, and most regional opening dates are
  // review-seeded (first-review-date, tic-first-review, guardian-review, bww-first-review),
  // so they sit after the real first night: the 2-day default flagged real reviews
  // published 3-14 days "early" (Bat Boy at Umbrella Stage: run from 2026-09-25, stored
  // opening 10-13). The url condition keeps the gate on what it still catches there:
  // "X presents", "/events/", "preview" and season-announcement pages (9 of the 30 flags
  // a category-wide 14 days would have cleared, 2026-11-29 sweep). The text must also
  // name the show's house (not just the town): an early review of ANOTHER production of the title
  // (nuvo's Actors Theatre of Indiana Little Shop, filed under the Biograph row) stays out.
  const isOffBroadway = opts.category === 'off-broadway' || opts.category === 'off-west-end'
    || (opts.category === 'regional' && isReviewSlugUrl(opts.url) && textNamesVenue(opts.text, opts.showVenue));
  // Selection precedence (most specific wins):
  //   1. Explicit opts.graceDays override (used by tests + callers that know)
  //   2. Preview-heavy outlet → 0-day grace (always tight, regardless of category)
  //   3. Off-Broadway / Off-West-End / regional → 14-day grace (no embargo cadence)
  //   4. Broadway / West-End default → 2-day grace (embargo lift)
  let graceDays;
  if (opts.graceDays != null) {
    graceDays = opts.graceDays;
  } else if (isPreviewHeavy) {
    graceDays = opts.gracePreviewHeavyOutlet != null ? opts.gracePreviewHeavyOutlet : PREVIEW_HEAVY_GRACE_DAYS;
  } else if (isOffBroadway) {
    graceDays = OFF_BROADWAY_GRACE_DAYS_BEFORE_OPENING;
  } else {
    graceDays = DEFAULT_GRACE_DAYS_BEFORE_OPENING;
  }

  let cutoff = new Date(opening.getTime() - graceDays * MS_PER_DAY);
  let loweredToFirstPreview = false;
  // An explicit opts.graceDays override stays strict (tests + callers that know).
  if (!isPreviewHeavy && opts.graceDays == null && opts.previewsStartDate) {
    const previewsStart = new Date(require('./date-utils').toDateMs(opts.previewsStartDate));
    const leadDays = (opening.getTime() - previewsStart.getTime()) / MS_PER_DAY;
    if (!Number.isNaN(previewsStart.getTime()) && leadDays >= 0 && leadDays <= PREVIEW_START_MAX_LEAD_DAYS
      && previewsStart < cutoff) {
      cutoff = previewsStart;
      loweredToFirstPreview = true;
    }
  }
  if (publish >= cutoff) {
    return { rejected: false };
  }

  const daysBeforeOpening = Math.round((opening.getTime() - publish.getTime()) / MS_PER_DAY);
  return {
    rejected: true,
    reason: isPreviewHeavy
      ? `preview-heavy outlet "${outletId}" published ${daysBeforeOpening}d before openingDate (${openingDate}); require publish on/after opening unless cleared`
      : loweredToFirstPreview
        ? `published ${daysBeforeOpening}d before openingDate (${openingDate}), before the first preview (${opts.previewsStartDate})`
        : `published ${daysBeforeOpening}d before openingDate (${openingDate}); exceeds ${graceDays}-day grace`,
    daysBeforeOpening,
    outletCategory: isPreviewHeavy ? 'preview-heavy' : 'default',
  };
}

module.exports = {
  OFF_BROADWAY_GRACE_DAYS_BEFORE_OPENING,
  isReviewSlugUrl,
  venueTokens,
  textNamesVenue,
  VENUE_STOPWORDS,
  isNotBroadway,
  isUrlYearOutsideWindow,
  curtainupSuffixYear,
  nytgSuffixYear,
  TRYOUT_URL_MARKERS,
  hasTryoutUrlMarker,
  NON_MET_OPERA_URL_MARKERS,
  hasNonMetOperaUrlMarker,
  operaHouseForVenue,
  OPERA_HOUSE_MARKERS,
  PREVIEW_HEAVY_OUTLETS,
  DEFAULT_GRACE_DAYS_BEFORE_OPENING,
  PREVIEW_HEAVY_GRACE_DAYS,
  PREVIEW_START_MAX_LEAD_DAYS,
  isAnticipatoryPreviewPost,
};
