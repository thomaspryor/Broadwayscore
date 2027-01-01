/**
 * Market Routing Classifier
 *
 * Single decision function for "which show directory should this review land in?"
 *
 * Extracted from scripts/lib/review-file-writer.js Guard A + Guard H so that
 * gather-reviews.js (SERP discovery path) and the historical migration script
 * (scripts/audit-we-market-misroutes.js) use the same rules. Thresholds are
 * preserved verbatim — this is a refactor + wiring expansion, not a policy change.
 *
 * Rules (in order):
 *   1. allowCrossMarket opt-in → accept (E2E tests, manual ingestion, transfers)
 *   2. Sibling date reroute (Tier 1, full date): sibling opened ≤30 days (same
 *      market pool) or ≤60 days (cross-market pool) from publishDate AND current
 *      show's opening is >90 days from publishDate → reroute to sibling.
 *   3. Sibling year reroute (Tier 2, fallback for shows without opening dates):
 *      pickRerouteTarget by ID year.
 *   4. WE shows only: URL has explicit Broadway marker or outlet is US-only →
 *      reject (no plausible target).
 *   5. Accept.
 *
 * National tours (BRO-4262) sit outside rules 2-3 and the same-title branch:
 * they share the Broadway title and the 'nyc' market pool, so date proximity
 * alone would swap reviews between a Broadway run and its tour. A tour gets a
 * review only through the tour branch (tourDecision): a Broadway target, a URL
 * the tour guard reads as a tour stop, and a tour whose window covers the date.
 *
 * Pure: no filesystem I/O. Callers pass in shows list (or sibling index).
 */

const { parseDate, toDateMs } = require('./date-utils');
const { pickRerouteTarget, urlYearFromPath, isLikelyTourReview, shouldSkipWrongProductionAudit } = require('./review-guards');
const { pickTourForDate } = require('./tour-family');
const { isBroadwayUrl, isLondonMarket, getShowMarketPool, GENERIC_VENUE_SLUGS } = require('./venue-classification');
const { VENUE_STOPWORDS } = require('./production-match-gate');
const { isUkTourVenue } = require('./market-label');
const { ukTownSlugs } = require('./venue-metro');

const DAY = 86400000;

function validDate(v) {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
}
const SIBLING_CLOSE_DAYS = 30;         // same-market: sibling opening this close to review → candidate
const CROSS_MARKET_SIBLING_CLOSE_DAYS = 60; // cross-market: wider window (e.g. oh-mary BW→WE at 32d)
const CURRENT_FAR_DAYS = 90;           // current show's opening this far from review → eligible

const { foldDiacritics } = require('./title-match');
const { normalizeRoutingTitle: normalizeTitle } = require('./routing-title');

/**
 * Build a sibling index from a shows array. For each show, record its
 * openingDate / ID year plus the list of other shows that share its title.
 *
 * @param {Array<object>} shows
 * @returns {Map<string, { showYear: number|null, openingDate: Date|null, siblings: Array }>}
 */
/**
 * "Tosca - English National Opera" -> { head: "Tosca", label: "English National Opera" }.
 * Only a spaced dash splits, so "Spider-Man" never does. Null when there is no label.
 */
function splitLabelledTitle(title) {
  const m = String(title || '').match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (!m) return null;
  return { head: m[1].trim(), label: m[2].trim() };
}

const LABEL_STOPWORDS = new Set(['the', 'a', 'an', 'of', 'and', 'at', 'by', 'on', 'in']);
/**
 * Initials of a 3+ word label ("English National Opera" -> "eno"), the way press
 * slugs name a company ("tosca-eno-review"). Null for a shorter label or one whose
 * initials would be under 3 or over 5 letters (too common or never written).
 */
function labelInitials(label) {
  const words = foldDiacritics(String(label || '')).toLowerCase().split(/[^a-z0-9]+/)
    .filter(w => w && !LABEL_STOPWORDS.has(w));
  if (words.length < 3) return null;
  const initials = words.map(w => w[0]).join('');
  return initials.length >= 3 && initials.length <= 5 ? initials : null;
}

/**
 * Head-keyed siblings (BRO-6924): a show billed "<head> - <label>" and a show
 * titled exactly <head> are the same work under two billings (the Met's "Tosca"
 * and "Tosca - English National Opera"), but the exact-title grouping never
 * pairs them. They are kept apart from .siblings: the head is often one common
 * word ("Midnight", "Stories", "Legend") shared by unrelated works, so only the
 * venue-in-URL rule, which needs the URL to name the other production's house,
 * reads them. Date/year votes and same-title disambiguation stay exact-title.
 * @returns {Map<string, Array<object>>} show id -> the other side's shows, each { show, labelPhrases }
 */
function buildLabelledPairs(shows, byTitle) {
  const pairs = new Map();
  // Kill switch for this pairing alone (the exact-title rule keeps running).
  if (process.env.DISABLE_LABELLED_SIBLINGS === 'true') return pairs;
  const add = (id, entry) => {
    if (!pairs.has(id)) pairs.set(id, []);
    if (!pairs.get(id).some(e => e.show.id === entry.show.id)) pairs.get(id).push(entry);
  };
  for (const s of shows) {
    const split = splitLabelledTitle(s.title);
    if (!split) continue;
    const head = normalizeTitle(split.head);
    if (!head || head === normalizeTitle(s.title)) continue;
    const heads = (byTitle.get(head) || []).filter(x => x.id !== s.id);
    if (!heads.length) continue;
    const initials = labelInitials(split.label);
    for (const h of heads) {
      add(h.id, { show: s, labelPhrases: initials ? [initials] : [] });
      add(s.id, { show: h, labelPhrases: [] });
    }
  }
  return pairs;
}

function siblingEntry(x, extra) {
  const ym = String(x.id || '').match(/-(\d{4})$/);
  const sibOpening = x.openingDate ? new Date(x.openingDate) : null;
  const sibClosing = x.closingDate ? new Date(x.closingDate) : null;
  return {
    id: x.id,
    year: ym ? parseInt(ym[1], 10) : null,
    openingDate: sibOpening && !isNaN(sibOpening.getTime()) ? sibOpening : null,
    closingDate: sibClosing && !isNaN(sibClosing.getTime()) ? sibClosing : null,
    // pickRerouteTarget skips a sibling closed more than 2 years before the
    // review's year (BRO-4404); without endYear that cap never applied here.
    // Same derivation as review-guards' buildMultiProdYearGuard.
    endYear: x.closingDate ? (parseInt(String(x.closingDate).slice(0, 4), 10) || null) : null,
    category: x.category || null,
    venue: x.venue || null,
    title: x.title || null,
    // Read by siblingNotStarted only. Not named previewsStartDate on purpose: collectSameTitleSignals
    // dates a window from that name, and siblings must not get one from it (see its comment).
    firstPerformance: validDate(x.previewsStartDate),
    ...extra,
  };
}

function buildSiblingIndex(shows) {
  const map = new Map();
  if (!Array.isArray(shows) || shows.length === 0) return map;
  const byTitle = new Map();
  for (const s of shows) {
    const t = normalizeTitle(s.title);
    if (!t) continue;
    if (!byTitle.has(t)) byTitle.set(t, []);
    byTitle.get(t).push(s);
  }
  const labelledPairs = buildLabelledPairs(shows, byTitle);
  for (const s of shows) {
    const t = normalizeTitle(s.title);
    const group = byTitle.get(t) || [];
    const sibs = group.filter(x => x.id !== s.id);
    const labelled = (labelledPairs.get(s.id) || [])
      .map(e => siblingEntry(e.show, { labelled: true, labelPhrases: e.labelPhrases }))
      .filter(x => x.year || x.openingDate);
    if (sibs.length === 0 && labelled.length === 0) continue;
    const yearMatch = String(s.id || '').match(/-(\d{4})$/);
    const showYear = yearMatch ? parseInt(yearMatch[1], 10) : null;
    const opening = s.openingDate ? new Date(s.openingDate) : null;
    const closing = s.closingDate ? new Date(s.closingDate) : null;
    map.set(s.id, {
      showYear,
      openingDate: opening && !isNaN(opening.getTime()) ? opening : null,
      closingDate: closing && !isNaN(closing.getTime()) ? closing : null,
      previewsStartDate: validDate(s.previewsStartDate),
      // Earlier runs this entry declares and inherits reviews from (a transfer keeps its
      // original run's reviews: Arcadia Old Vic -> Duke of York's). Sibling-venue routing
      // must not move those away.
      // 39 of 52 declared prior runs carry no id, only a venue, so a run is matched by either.
      inheritedRunIds: new Set((Array.isArray(s.priorRuns) ? s.priorRuns : [])
        .filter((r) => r && r.id && r.inheritReviews !== false).map((r) => r.id)),
      inheritedRunVenues: new Set((Array.isArray(s.priorRuns) ? s.priorRuns : [])
        .filter((r) => r && r.venue && r.inheritReviews !== false).map((r) => String(r.venue).trim().toLowerCase())),
      // BRO-8555: venue -> declared opening dates (ms; null = undated), so the date
      // votes only treat a same-venue sibling as inherited when it is that run.
      inheritedRunVenueDates: (Array.isArray(s.priorRuns) ? s.priorRuns : [])
        .filter((r) => r && r.venue && r.inheritReviews !== false)
        .reduce((m, r) => {
          const k = String(r.venue).trim().toLowerCase();
          const d = validDate(r.openingDate);
          if (!m.has(k)) m.set(k, []);
          m.get(k).push(d ? d.getTime() : null);
          return m;
        }, new Map()),
      title: s.title || null,
      category: s.category || null,
      venue: s.venue || null,
      stillOpen: s.status === 'open' || s.status === 'previews',
      siblings: sibs.map(x => siblingEntry(x)).filter(x => x.year || x.openingDate),
      // Head-keyed siblings (buildLabelledPairs): read by the venue-in-URL rule only.
      labelledSiblings: labelled,
    });
  }
  return map;
}

/**
 * Same-market same-title signal collector. Returns the list of signal names
 * (url-year, publish-date, venue-substring) that fire for `candidate` given
 * the review's URL/publishDate.
 *
 * Used by the same-market disambiguation branch in classifyMarketRouting.
 * Each signal independently links the review to a specific production:
 *   - url-year: URL contains /YYYY/ matching the candidate's opening year
 *     (or ±1 yr for late-year reviews of previous-year openings).
 *   - publish-date: review publishDate falls inside the production window
 *     [openingDate − 60d, closingDate + 30d]. Open run with no closingDate →
 *     extends to "now" (1y window cap to avoid catching long-runner reviews).
 *   - venue-substring: candidate's venue token (e.g. "lortel", "criterion")
 *     appears as a normalized substring in the URL path.
 *
 * Pure: no I/O, no globals.
 *
 * @param {object} candidate — { openingDate, closingDate, venue }
 * @param {object} ctx — { url, publishDate }
 * @returns {Array<string>} matched signal names
 */
// Words in a venue's name that a review URL carries for another reason: "shakespeare" is the
// playwright in every A Midsummer Night's Dream slug, not Shakespeare's Globe (BRO-9345).
// washington: Denzel Washington's Othello is not the Washington house; musical/music/company: every other URL.
const VENUE_TOKEN_NOISE = new Set(['shakespeare', 'shakespeares', 'washington', 'musical', 'music', 'company']);

function collectSameTitleSignals(candidate, ctx) {
  const signals = [];
  // A run with no openingDate (press night unrecorded) still has a known first
  // preview: date its window from that, or the run's own in-window reviews
  // score zero signals and read as ambiguous-production (BRO-4674:
  // inter-alia-west-end-2025, for-black-boys-...-west-end-2024). Only the
  // CURRENT show is passed a previewsStartDate (buildSiblingIndex keeps it off
  // siblings): giving previews-only siblings signals turned 11 Broadway
  // reviews filed under romeo-and-juliet-west-end-2026 from Guard H 'reject'
  // into a weaker ambiguous flag via romeo-and-juliet-west-end-2024.
  const runStart = candidate.openingDate || candidate.previewsStartDate || null;
  const url = ctx && ctx.url ? String(ctx.url) : '';
  const pubStr = ctx && ctx.publishDate ? ctx.publishDate : null;
  const reviewDate = parseDate(typeof pubStr === 'string' ? pubStr : null);

  // Signal 1: URL year matches opening year (or one year either side).
  if (url && runStart) {
    const urlYear = urlYearFromPath(url);
    if (urlYear) {
      const openYear = runStart.getFullYear();
      if (urlYear >= openYear - 1 && urlYear <= openYear + 1) {
        signals.push('url-year');
      }
    }
  }

  // Signal 2: publishDate inside production window.
  if (reviewDate && runStart) {
    const windowStart = new Date(runStart.getTime() - 60 * DAY);
    // closingDate when known, else openingDate + 365d cap (long-runner safety).
    const windowEnd = candidate.closingDate
      ? new Date(candidate.closingDate.getTime() + 30 * DAY)
      : new Date(runStart.getTime() + 365 * DAY);
    if (reviewDate >= windowStart && reviewDate <= windowEnd) {
      signals.push('publish-date');
    }
  }

  // Signal 3: venue substring in URL. Normalize venue to a single token like
  // "lortel" / "barrymore" — first significant word, lowercased. Skip tokens
  // that are in GENERIC_VENUE_SLUGS (e.g. "broadway", "lyceum", "apollo",
  // "criterion") — these overmatch unrelated URLs and would falsely link a
  // review to the wrong production. Shared with audit-cross-production.js.
  //
  // Whole-venue generic check (task #787), gated BEFORE the per-word split:
  // 5 GENERIC_VENUE_SLUGS entries are hyphenated multi-word slugs
  // ("studio-54", "circle-in-the-square", "duke-of-yorks", "music-box",
  // "victoria-palace") that can never equal a single whitespace-split token,
  // so they were silently dead here. A venue whose FULL canonical slug
  // matches one of these is entirely generic (e.g. "Victoria Palace Theatre"
  // -> "victoria-palace") and contributes no tokens. canonicalSlug below
  // mirors audit-cross-production.js's own (not-yet-shared — task #783 is
  // still in flight, unify there once it lands) venueSlug(): lowercase, strip
  // "theatre"/"theater", hyphen-join. Deliberately NOT done by flattening
  // each hyphenated entry into standalone words ("victoria", "palace",
  // "circle", "square", "studio", "music") and denylisting those globally —
  // that would also suppress "victoria" for "Apollo Victoria Theatre", a
  // real, DISTINCT West End venue (wicked-west-end-2021) whose own canonical
  // slug ("apollo-victoria") is not generic. Per-word denylisting below stays
  // scoped to GENERIC_VENUE_SLUGS's genuinely standalone single-word entries.
  //
  // Beyond that whole-venue gate, this signal still isn't a single-slug
  // match: it tests each significant WORD of the venue name as an
  // independent substring of a URL path — a deliberately looser, per-word
  // match tuned for how outlets slug review URLs — and additionally strips
  // "playhouse"/"the" (the canonicalSlug check above only strips
  // "theatre"/"theater", matching how GENERIC_VENUE_SLUGS entries are built).
  //
  // canonicalSlug also strips a LEADING "the " and apostrophes before
  // hyphenating (adversarial ship-check catch): without these, "The Circle
  // in the Square Theatre" or "Duke of York's Theatre" wouldn't collapse
  // onto their GENERIC_VENUE_SLUGS entries ("circle-in-the-square",
  // "duke-of-yorks") even though they denote the same generic venue. Only
  // the LEADING "the" is stripped — not every occurrence — so the internal
  // "the" that "circle-in-the-square" itself requires survives.
  if (url && candidate.venue) {
    const venueNorm = foldDiacritics(String(candidate.venue)).toLowerCase();
    const canonicalSlug = venueNorm
      .replace(/^the\s+/, '')
      .replace(/[‘’′']/g, '')
      .replace(/\btheatre\b|\btheater\b/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!GENERIC_VENUE_SLUGS.has(canonicalSlug)) {
      // The show's own title is in every URL: "crucible" must not point at the Crucible, Sheffield.
      const titleWords = new Set(foldDiacritics(String((ctx && ctx.title) || '')).toLowerCase().split(/[^a-z0-9]+/));
      // Strip generic suffixes that match many URLs.
      const stripped = venueNorm
        .replace(/\b(theatre|theater|playhouse|the)\b/g, '')
        .replace(/[^a-z0-9 ]+/g, ' ')
        .trim();
      // Also drop generic venue-descriptor words ("center", "hall", "studio",
      // "arts"...) that aren't in GENERIC_VENUE_SLUGS (a whole-venue-name set,
      // not a per-word one) but are common enough to false-match unrelated
      // URLs/outlet names by pure substring — e.g. "A.R.T.'s Loeb Drama
      // Center" contributing the token "center", which then matches
      // thefrontrowcenter.com (the OUTLET's own name, "Front Row Center") and
      // wrongly signals that a Broadway review names the regional venue.
      // Found 2026-08-14 auditing two-strangers-carry-a-cake-across-new-york's
      // regional/Broadway sibling pair. Shared with production-match-gate.js's
      // VENUE_STOPWORDS so both venue-token filters stay in sync.
      const tokens = stripped.split(/\s+/).filter(t => t.length >= 5 && !GENERIC_VENUE_SLUGS.has(t) && !VENUE_STOPWORDS.has(t) && !VENUE_TOKEN_NOISE.has(t) && !titleWords.has(t));
      // Path only: the host is the outlet's own name (ayoungishperspective.co.uk is not the Young Vic, BRO-9345).
      const urlLower = urlPathSlug(url);
      // A venue whose own name holds a noise word still counts when the URL has the whole name
      // ("royal-shakespeare-theatre"); never by an alias ("rsc" also names its London transfers).
      const noisyName = venuePhrases(candidate.venue).filter(p => p.split('-').some(w => VENUE_TOKEN_NOISE.has(w)));
      if (noisyName.some(p => urlNamesPhrase(urlLower, p)) || tokens.some(tok => urlLower.includes(tok))) {
        signals.push('venue-substring');
      }
    }
  }

  return signals;
}

/**
 * Sibling-venue-in-URL rule (BRO-5386). A review URL that names the venue of a
 * same-title sibling production, and does NOT name the filed-under show's own
 * venue, is about the sibling. Date proximity cannot separate CONCURRENT
 * productions: the Globe's As You Like It (opened 2026-08-21) and the RSC's
 * (2026-10-06) overlap, so an Oct 7 review sat 47 days from the Globe, inside
 * Guard A's 90-day "current show is far" gate, and the venue-substring signal
 * only runs for same-market siblings (Globe = london pool, RSC = regional). The
 * RSC review of The Stage ("...-royal-shakespeare-theatre-stratford-upon-avon-
 * daniel-evans-...") shipped on the Globe page.
 *
 * Venue evidence is deterministic where dates are not, so it runs first. It
 * only ever reads the URL path: fullText is not available here.
 */
const VENUE_PHRASE_MIN_LEN = 6;
// Single words that name a venue in shows.json but are ordinary words in URLs
// (an Olivier Award, the National Theatre as an origin, a public/signature/bridge
// anything). A one-word phrase needs 7+ letters and must not be on this list;
// multi-word phrases ("drury-lane", "noel-coward") are specific enough on their own.
const AMBIGUOUS_VENUE_WORDS = new Set([
  'olivier', 'national', 'public', 'players', 'signature', 'bridge', 'broadway',
  'royal', 'garden', 'union', 'stage', 'studio', 'repertory', 'festival',
]);

// House abbreviations the press writes in slugs instead of the venue's name
// (BRO-7077, BRO-5386 follow-up): The Stage files the RSC's As You Like It as
// "...-rsc-review" and BWW titles it "Opens at the RSC", which never named
// "royal-shakespeare". Keyed on the venue slug prefix; aliases are explicit,
// never derived, because short initials collide ("nt", "met").
const VENUE_ALIASES = [
  ['royal-shakespeare', ['rsc']],
  ['other-place', ['rsc']],
];
// "rsc" names the company, which brands its transfers too: an RSC production at the
// Barbican (its London home) is "...-rsc-review" as well, so on a show at one of these
// houses the alias says nothing about which run (ship-check P2).
const ALIAS_TRANSFER_HOUSES = { rsc: /\bbarbican\b/i };

/**
 * Slug phrases that identify a venue. Only the first comma part is the venue's
 * own name: later parts are a city or region ("Stratford-upon-Avon", "Cambridge, MA"),
 * and a city in a URL says nothing about which production a review covers. Each
 * name yields a slug with a TRAILING "theatre" removed and the raw slug (URLs may
 * keep either). A mid-name "theatre" stays: "Shakespeare Theatre Company" must not
 * collapse to "shakespeare-company", which also matches the Royal Shakespeare Company.
 */
function venuePhrases(venue) {
  if (!venue || typeof venue !== 'string') return [];
  const name = foldDiacritics(venue).toLowerCase().split(/[,;\/()]|\s[-–—]\s/)[0];
  const base = name.replace(/[‘’′']/g, '').replace(/^\s*the\s+/, '');
  const slugOf = str => str.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const stripped = slugOf(base.replace(/\s+(theatre|theater|playhouse)\s*$/, ''));
  const raw = slugOf(base);
  // The RSC's Swan: "swan" alone is too short a word, so only the full name or the company counts.
  if (raw === 'swan-theatre' && /stratford/i.test(venue)) return ['swan-theatre', 'rsc'];
  if (stripped.length < VENUE_PHRASE_MIN_LEN || GENERIC_VENUE_SLUGS.has(stripped) || GENERIC_VENUE_SLUGS.has(raw)) return [];
  const words = stripped.split('-');
  if (words.every(w => VENUE_STOPWORDS.has(w) || GENERIC_VENUE_SLUGS.has(w))) return [];
  if (words.length === 1 && (stripped.length < 7 || AMBIGUOUS_VENUE_WORDS.has(stripped))) return [];
  const aliases = VENUE_ALIASES.filter(([prefix]) => stripped.startsWith(prefix)).flatMap(([, a]) => a);
  return [...new Set([stripped, raw, ...aliases])];
}

/** True when `phrase` appears in the URL path on hyphen/slash boundaries. */
function urlNamesPhrase(urlPath, phrase) {
  return urlPath.includes(`-${phrase}-`);
}

/** Lowercase URL path (host dropped) with every non-alphanumeric run folded to a hyphen, hyphen-padded. */
function urlPathSlug(url) {
  const noHost = String(url || '').replace(/^[a-z]+:\/\/[^\/]+/i, '').split(/[?#]/)[0];
  return `-${foldDiacritics(noHost).toLowerCase().replace(/[‘’′']/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}-`;
}

// Venue words that are also URL section names (/opera/, /music/): the Telegraph files
// the ENO's Tosca under /opera/, which must not read as the Metropolitan Opera's own venue.
const SECTION_VENUE_WORDS = new Set(['opera', 'music']);

function siblingVenueDecision(sibData, { url, publishDate, visitedSet }) {
  if (process.env.DISABLE_SIBLING_VENUE_ROUTING === 'true') return null;
  if (!url || !sibData) return null;
  const candidates = [
    ...(Array.isArray(sibData.siblings) ? sibData.siblings : []),
    ...(Array.isArray(sibData.labelledSiblings) ? sibData.labelledSiblings : []),
  ];
  if (!candidates.length) return null;
  const urlPath = urlPathSlug(url);
  // The filed-under show's own venue wins: any of its phrases, or any distinctive
  // whole word of its venue, in the URL means the review may be about it.
  const ownPhrases = venuePhrases(sibData.venue);
  if (ownPhrases.some(p => urlNamesPhrase(urlPath, p))) return null;
  const ownWords = foldDiacritics(String(sibData.venue || '')).toLowerCase().replace(/[‘’′']/g, '')
    .split(/[^a-z0-9]+/)
    .filter(w => w.length >= 5 && !VENUE_STOPWORDS.has(w) && !GENERIC_VENUE_SLUGS.has(w) && !SECTION_VENUE_WORDS.has(w));
  if (ownWords.some(w => urlPath.includes(`-${w}-`))) return null;

  // A Date object is as good as a string; ignoring one would switch the date guards off.
  const pubStr = publishDate instanceof Date && !Number.isNaN(publishDate.getTime())
    ? publishDate.toISOString().slice(0, 10)
    : (typeof publishDate === 'string' ? publishDate : null);
  const reviewDate = parseDate(pubStr);
  const hits = [];
  const currentPool = sibData.category ? getShowMarketPool(sibData) : null;
  // A venue phrase inside the show's own title says nothing about the venue: every
  // "the-crucible-review" URL names Sheffield's Crucible Theatre (BRO-8555: 8 Broadway
  // and West End Crucible reviews read as the Sheffield run's).
  const titleSlug = sibData.title ? `-${foldDiacritics(String(sibData.title)).toLowerCase().replace(/[‘’′']/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}-` : '';
  for (const sib of candidates) {
    if (visitedSet.has(sib.id)) continue;
    // A declared prior run whose reviews this entry inherits is its own, not a sibling's.
    if (sibData.inheritedRunIds && sibData.inheritedRunIds.has(sib.id)) continue;
    if (sibData.inheritedRunVenues && sib.venue && sibData.inheritedRunVenues.has(String(sib.venue).trim().toLowerCase())) continue;
    // Regional city runs roll up under an umbrella entry (a national tour's regional parent, a tryout
    // family) by design: regional <-> regional is the tour-family layer's call, not a venue match.
    if (sibData.category === 'regional' && sib.category === 'regional') continue;
    // A labelled sibling is also named by its label's initials ("tosca-eno-review").
    const phrase = [...venuePhrases(sib.venue), ...(sib.labelPhrases || [])]
      .filter(p => !(ALIAS_TRANSFER_HOUSES[p] && ALIAS_TRANSFER_HOUSES[p].test(String(sibData.venue || ''))))
      .filter(p => !(titleSlug && titleSlug.includes(`-${p}-`)))
      .find(p => urlNamesPhrase(urlPath, p));
    if (!phrase) continue;
    // A sibling with no opening date has no window, so it cannot claim a review.
    if (!sib.openingDate) continue;
    // A head-keyed pair needs this show's own opening too: without it the "closer to
    // which opening" test below cannot run, and the head is often a common word.
    if (sib.labelled && !sibData.openingDate) continue;
    if (reviewDate) {
      // The sibling's run window must hold the review, or the URL is only mentioning the
      // venue in passing (a Broadway review citing the London venue it came from).
      const windowStart = sib.openingDate.getTime() - 60 * DAY;
      const windowEnd = (sib.closingDate ? sib.closingDate.getTime() : sib.openingDate.getTime() + 365 * DAY) + 60 * DAY;
      if (reviewDate < windowStart || reviewDate > windowEnd) continue;
      // And the review must sit closer to the sibling's opening than to this show's:
      // press coverage clusters at press night, and an open-ended window alone would let
      // a tryout with no closing date keep claiming its transfer's reviews for 14 months.
      // Except across markets when the sibling itself opened within SIBLING_CLOSE_DAYS of the
      // review: two houses' productions of one opera can open days apart (ENO's Tosca Oct 30,
      // the Met's Nov 1), and a Nov 2 URL naming only the London house is London's (BRO-6924).
      // A transfer's origin opened months earlier, so it stays out.
      // Head-keyed pairs only: exact-title transfers keep the nearest-opening rule.
      const crossMarket = sib.labelled && currentPool && sib.category && getShowMarketPool(sib) !== currentPool;
      const sibNear = Math.abs(reviewDate - sib.openingDate) <= SIBLING_CLOSE_DAYS * DAY;
      if (sibData.openingDate && !(crossMarket && sibNear)
          && Math.abs(reviewDate - sibData.openingDate) < Math.abs(reviewDate - sib.openingDate)) continue;
    }
    hits.push({ id: sib.id, phrase, dist: reviewDate ? Math.abs(reviewDate - sib.openingDate) : Infinity });
  }
  if (!hits.length) return null;
  hits.sort((a, b) => a.dist - b.dist);
  // Two siblings tied (undated review, or same-venue runs equally near): the URL does
  // not say which one, so leave the review where it is.
  if (hits.length > 1 && hits[0].dist === hits[1].dist) return null;
  return { action: 'reroute', targetShowId: hits[0].id, reason: `sibling-venue-in-url: "${hits[0].phrase}"` };
}

/**
 * Tour branch (BRO-4262, generalised BRO-4931). A review of a Broadway,
 * Off-Broadway, West End or regional production is handed to a tour of the
 * same title only on positive evidence, and the tour is picked by date window
 * (tour-family.js); no single matching tour = no reroute, and the caller's tour
 * guard then rejects the write as before.
 *  - Broadway, Off-Broadway, West End: the URL is one the tour guard reads as a
 *    tour stop (a regional BWW city page or a known tour-stop paper).
 *  - Regional: a regional show's own local coverage is legitimate (a city page
 *    is not tour evidence for it), so the review must be dated, inside a tour
 *    window, and OUTSIDE the regional run (opening minus 7 days to closing plus
 *    60 days, the tour window's own slack), and the URL must read as a tour
 *    stop (isLikelyTourReview), so another regional company's review is not
 *    moved on date alone. A regional with no opening date, or still running,
 *    never reroutes.
 * @returns {{action:'reroute', targetShowId, reason}|null}
 */
const TOUR_ROUTABLE_CATEGORIES = new Set(['broadway', 'off-broadway', 'west-end', 'off-west-end']);
const REGIONAL_RUN_BEFORE_DAYS = 7;
const REGIONAL_RUN_AFTER_DAYS = 60;

function isOutsideRun(sibData, publishDate) {
  const open = sibData.openingDate;
  const pub = toDateMs(publishDate);
  if (!open || Number.isNaN(pub)) return false;
  const DAY = 86400000;
  if (pub < open.getTime() - REGIONAL_RUN_BEFORE_DAYS * DAY) return true;
  return !!sibData.closingDate && pub > sibData.closingDate.getTime() + REGIONAL_RUN_AFTER_DAYS * DAY;
}

function tourDecision(showId, sibData, { url, publishDate, dateSource }) {
  if (!sibData) return null;
  const category = sibData.category || 'broadway';
  const regional = category === 'regional';
  if (!regional && !TOUR_ROUTABLE_CATEGORIES.has(category)) return null;
  const tours = (sibData.siblings || []).filter(s => s.category === 'tour');
  if (tours.length === 0) return null;
  if (regional) {
    // Needs a trusted date: a date read off the URL doesn't count (CLAUDE.md section 3).
    if (!publishDate || /url/i.test(String(dateSource || ''))) return null;
    if (!isOutsideRun(sibData, publishDate)) return null;
    // Date alone would move a review of a DIFFERENT regional company of the same
    // title (a later local mounting reviewed by its own paper). Also need the
    // same tour-stop evidence a Broadway parent needs (a BWW city page or a known
    // tour-presenter paper). isLikelyTourReview reads a `-regional-` id as "a
    // regional show's own local coverage" and returns false, so ask it about the
    // id with that marker removed.
    if (!isLikelyTourReview(url, showId.replace(/-regional-/g, '-'))) return null;
  } else if (!isLikelyTourReview(url, showId)) {
    return null;
  }
  const pick = pickTourForDate(tours, { publishDate, dateSource });
  if (!pick.tourId) return null;
  if (regional && pick.reason !== 'in-tour-window') return null;
  return { action: 'reroute', targetShowId: pick.tourId, reason: `tour-stop review: ${pick.reason}` };
}

/**
 * A write aimed AT a tour (BRO-4262 ship-check): the generic sibling rules skip
 * tours, so without this a tour accepted anything. A UK outlet is a different
 * production. A dated review (a date read off the URL doesn't count) must fall
 * inside a tour of this title: another tour's window reroutes there, no window
 * at all means a Broadway-era or later review, so reject.
 * @returns {{action:'reroute'|'reject', targetShowId?, reason}|null}
 */
// Strictly UK: a .uk domain, a named UK-only outlet, or Guardian stage coverage.
// Other Guardian sections (including /us-news) and Time Out remain eligible.
// isUkOutletUrl's
// 'theatre'/'independent' hostname heuristic flags US tour-stop sites
// (mdtheatreguide.com, bgindependentmedia.org), so it isn't used here.
const UK_ONLY_HOSTS = /(^|\.)(thestage|whatsonstage|britishtheatre|londontheatre1?|westendtheatre|thereviewshub)\./i;
function isStrictlyUkUrl(url) {
  try {
    const parsed = new URL(url);
    const h = parsed.hostname.toLowerCase();
    const guardianStage = /(^|\.)theguardian\.com$/.test(h) && /^\/stage(?:\/|$)/i.test(parsed.pathname);
    return /\.uk$/.test(h) || UK_ONLY_HOSTS.test(`${h}.`) || guardianStage;
  } catch { return false; }
}

const LATE_REVIEW_DAYS = 60;
// Open-ended, or closed with no date stored (280 London rows): years later says nothing about this run.
const UNKNOWN_CLOSING_DAYS = 180;
/** The review date falls in the run, or within LATE_REVIEW_DAYS of its closing. */
function onOrJustAfterRun(sibData, publishDate) {
  const pub = parseDate(typeof publishDate === 'string' ? publishDate : null);
  const start = sibData.previewsStartDate || sibData.openingDate;
  return Boolean(pub && start) && pub >= start && (sibData.closingDate
    ? pub - sibData.closingDate <= LATE_REVIEW_DAYS * DAY : pub - start <= UNKNOWN_CLOSING_DAYS * DAY);
}

/** Registered as UK-side and not as covering both markets. */
function isUkOnlyOutlet(outletId) {
  const outlet = (require('../../data/outlet-registry.json').outlets || {})[outletId];
  return Boolean(outlet) && (outlet.region === 'london' || outlet.region === 'uk') && !outlet.isDualMarket;
}

function tourTargetDecision(showId, sibData, { url, publishDate, dateSource }) {
  if (!sibData || sibData.category !== 'tour') return null;
  // The shared writer forwards this reason to ingest's "Skipped:" output.
  // Use its classified refusal code so a correct rejection is not a gap (BRO-5489).
  if (url && isStrictlyUkUrl(url)) return { action: 'reject', reason: 'tour-review: UK outlet reviews a UK production' };
  const tours = [{ id: showId, openingDate: sibData.openingDate, closingDate: sibData.closingDate },
    ...(sibData.siblings || []).filter(s => s.category === 'tour')];
  if (!publishDate || /url/i.test(String(dateSource || ''))) return null;
  const pick = pickTourForDate(tours, { publishDate });
  if (pick.tourId && pick.tourId !== showId) return { action: 'reroute', targetShowId: pick.tourId, reason: `tour: date fits ${pick.tourId}` };
  if (pick.reason === 'outside-tour-windows') return { action: 'reject', reason: 'tour-review: review date is outside every tour of this title' };
  return null;
}

/**
 * Classify the market routing for a prospective write.
 *
 * @param {object} args
 * @param {string} args.showId — destination show directory candidate
 * @param {string} [args.url]
 * @param {string} [args.outletId]
 * @param {string|Date} [args.publishDate]
 * @param {string} [args.dateSource] — 'url' when publishDate was read off the URL (not trusted for tour windows)
 * @param {string} [args.category] — current show's category (west-end/off-west-end/etc.)
 * @param {boolean} [args.allowCrossMarket=false]
 * @param {Set<string>} [args.visited] — already-visited show IDs (prevent cycles)
 * @param {Map} args.siblingIndex — pre-built sibling index (buildSiblingIndex)
 * @returns {{ action: 'accept' | 'reject' | 'reroute', targetShowId?: string, reason?: string, flag?: string, signalsByCandidate?: Array }}
 */
/** BRO-8555: does `sibData` (sibling-index entry) declare `sib` as a prior run it inherits reviews from? */
const INHERITED_VENUE_MATCH_DAYS = 60;
function isInheritedRun(sibData, sib) {
  if (!sibData || !sib) return false;
  if (sibData.inheritedRunIds && sibData.inheritedRunIds.has(sib.id)) return true;
  if (!(sibData.inheritedRunVenues && sib.venue)) return false;
  const k = String(sib.venue).trim().toLowerCase();
  if (!sibData.inheritedRunVenues.has(k)) return false;
  // A venue-only declaration names a run, not every production ever at that house:
  // when both dates are known, the sibling must open near the declared run.
  const dates = sibData.inheritedRunVenueDates && sibData.inheritedRunVenueDates.get(k);
  const sibMs = sib.openingDate instanceof Date ? sib.openingDate.getTime() : Date.parse(sib.openingDate || '');
  if (!dates || !dates.length || !Number.isFinite(sibMs)) return true;
  return dates.some((d) => d == null || Math.abs(d - sibMs) <= INHERITED_VENUE_MATCH_DAYS * DAY);
}

// Plus the Irish stops of a "UK and Ireland Tour": the metro table is UK/US only.
// Also stops the metro table lacks or holds only in a long form (stoke-on-trent, richmond-upon-thames).
const TOUR_TOWN_SLUGS = [...ukTownSlugs(), 'dublin', 'cork', 'limerick', 'galway', 'killarney', 'wexford', 'swansea', 'stoke', 'wimbledon', 'richmond'];

function isLondonUrlDuringLondonRun(sibData, url, publishDate) {
  if (!isLondonMarket(sibData.category) || !sibData.openingDate) return false;
  const slug = urlPathSlug(url);
  // A London paper also files tour reviews under /london/: a URL that says "tour" stays ambiguous.
  if (!/-(london|west-end)-/.test(slug) || /-(tour|tours|touring)-/.test(slug)) return false;
  // Nor is one that names another UK or Irish town: a later tour stop the tour's venue field does not carry.
  if (TOUR_TOWN_SLUGS.some(t => slug.includes(`-${t}-`))) return false;
  const pub = parseDate(typeof publishDate === 'string' ? publishDate : null);
  return !!pub && pub >= sibData.openingDate && (!sibData.closingDate || pub <= sibData.closingDate);
}

/**
 * BRO-9345: a sibling that had not given its first performance by the review date, while this
 * show was playing, cannot be what the review saw, however close its opening is. Heated Rivalry's
 * New York reviews of September 2026 were read as the London run's because London opened in October.
 */
const PREVIEW_SLACK_DAYS = 7;
function siblingNotStarted(sibData, sib, reviewDate) {
  if (!reviewDate || !sib.firstPerformance || !sibData.openingDate) return false;
  if (reviewDate >= sib.firstPerformance.getTime() - PREVIEW_SLACK_DAYS * DAY) return false;
  return reviewDate >= sibData.openingDate && (!sibData.closingDate || reviewDate <= sibData.closingDate);
}

/** A venue's own name (first comma part, no leading "The") as a hyphen-padded slug. */
const houseSlug = venue => urlPathSlug(foldDiacritics(String(venue || '')).split(/[,;\/()]|\s[-–—]\s/)[0].replace(/^\s*the\s+/i, ''));
/** The link cannot tell two runs apart when their houses share a name: the same theatre, or "Theatre Royal" and "Theatre Royal Drury Lane". */
function shareHouseName(a, b) {
  const [x, y] = [houseSlug(a), houseSlug(b)];
  return x.length > 2 && y.length > 2 && (x.includes(y) || y.includes(x));
}

/**
 * BRO-10335: the link names the theatre of the show it is filed under, and that run was playing on the
 * review date, so no date vote may move it to another house. A LouReviews post on the Bridge Theatre's Guys and Dolls, a year
 * into its run, went to an Illinois production that opened 38 days later. The name counts in full
 * ("bridge-theatre") even where its bare word is too common to search for ("bridge").
 */
function namesOwnVenueDuringRun(sibData, url, publishDate) {
  const start = sibData && (sibData.previewsStartDate || sibData.openingDate);
  const pub = parseDate(typeof publishDate === 'string' ? publishDate : null);
  if (!url || !start || !pub || pub < start || (sibData.closingDate && pub > sibData.closingDate)) return false;
  const path = urlPathSlug(url);
  const title = urlPathSlug(sibData.title);
  const phrases = venuePhrases(sibData.venue);
  const full = houseSlug(sibData.venue);
  const words = full.split('-').filter(Boolean);
  if (words.length > 1 && !GENERIC_VENUE_SLUGS.has(words.join('-')) && !words.every(w => VENUE_STOPWORDS.has(w) || GENERIC_VENUE_SLUGS.has(w))) phrases.push(words.join('-'));
  // "crucible-review" names the play, not Sheffield's Crucible Theatre (BRO-8555).
  return phrases.some(p => !title.includes(`-${p}-`) && urlNamesPhrase(path, p));
}

/**
 * BRO-10427: the same test on the review's own words. A fan site's review of the London Producers names the Garrick
 * Theatre in its first sentence but carries no theatre in its link, so the date vote sent it to an
 * Illinois staging that had opened four weeks before. The full name only ("garrick theatre"): "garrick" alone could be anyone.
 * A name many cities share ("Lyceum Theatre") still counts, because it is only weighed against the other run's house.
 */
function textNamesHouse(text, venue, { oneWord = false } = {}) {
  const full = houseSlug(venue);
  const words = full.split('-').filter(Boolean);
  if (words[0] === 'broadway') return false; // "a new Broadway theatre company" is prose, not the Broadway Theatre
  if (words.length < (oneWord ? 1 : 2) || words.every(w => VENUE_STOPWORDS.has(w))) return false;
  const spelled = str => str.replace(/-theater-/g, '-theatre-');
  return spelled(urlPathSlug(String(text || '').replace(/[\/?#]/g, ' '))).includes(spelled(`-${words.join('-')}-`));
}
/** A review of the other run often recalls this one's house ("it opened at the Phoenix in London in 2023"), so a word for the other run's city keeps the date vote. */
function textNamesOtherCity(text, sib, currentPool) {
  // A regional run shares New York's pool, so its own city ("Ahmanson Theatre, Los Angeles, CA") is what tells it apart.
  if (sib.category === 'regional') {
    const words = urlPathSlug(text.replace(/[\/?#]/g, ' '));
    if (String(sib.venue || '').split(',').slice(1).map(x => x.trim()).some(x => x.length > 3 && words.includes(urlPathSlug(x)))) return true;
  }
  const pool = getShowMarketPool(sib);
  if (pool === currentPool) return false;
  if (pool === 'london') return /\b(?:london|west end|uk)\b/i.test(text);
  return sib.category !== 'regional' && /\b(?:broadway|new york)\b/i.test(text);
}
function textAtOwnVenueDuringRun(sibData, text, publishDate) {
  const start = sibData && (sibData.previewsStartDate || sibData.openingDate);
  const pub = publishDate instanceof Date ? validDate(publishDate) : parseDate(typeof publishDate === 'string' ? publishDate : null);
  if (!text || !start || !pub || pub < start || (sibData.closingDate && pub > sibData.closingDate)) return false;
  // Many closed rows store no closing date; only a show we know is on counts as running years later.
  if (!sibData.closingDate && !sibData.stillOpen && pub - start > UNKNOWN_CLOSING_DAYS * DAY) return false;
  return textNamesHouse(text, sibData.venue);
}

/** One answer for the router and the class-A date guards: the text places the review in this run's house and not in `sib`'s house or city. */
function textPicksRunOver(text, sibData, sib, publishDate) {
  // A tour-stop review recalls the home theatre and names a stop we do not store, so a tour never loses its vote to the text.
  if (!sib || sib.category === 'tour' || isUkTourVenue(sib.venue) || /\btour(?:s|ing)?\b/i.test(text)) return false;
  return Boolean(sib.venue) && !shareHouseName(sib.venue, sibData.venue)
    && textAtOwnVenueDuringRun(sibData, text, publishDate)
    && !textNamesHouse(text, sib.venue, { oneWord: true }) && !textNamesOtherCity(text, sib, getShowMarketPool(sibData));
}
/** The same for two shows.json rows. */
function textPicksShowOver(text, show, sib, publishDate) {
  if (!show || !sib) return false;
  return textPicksRunOver(text, {
    // venue-write-guard-ok: an in-memory index read by the router, never written to shows.json.
    venue: show.venue, category: show.category, previewsStartDate: validDate(show.previewsStartDate), openingDate: validDate(show.openingDate),
    closingDate: validDate(show.closingDate), stillOpen: show.status === 'open' || show.status === 'previews',
  }, sib, publishDate);
}

/** Why a writer must set wrongProduction on a review it stores after classifyMarketRouting's accept-with-flag. null when there is no flag. */
function routingFlagFields(decision) {
  if (!decision || decision.action !== 'accept' || decision.flag !== 'wrongProduction') return null;
  return {
    wrongProductionReason: decision.reason || 'ambiguous-production',
    ...(decision.signalsByCandidate ? { ambiguousProductionSignals: decision.signalsByCandidate } : {}),
  };
}

function classifyMarketRouting(args) {
  const {
    showId,
    url,
    outletId,
    publishDate,
    dateSource,
    category,
    allowCrossMarket = false,
    visited,
    siblingIndex,
    text = null, // the review's own words, when the caller has them
  } = args;

  if (allowCrossMarket) {
    return { action: 'accept', reason: 'allowCrossMarket opt-in' };
  }

  const visitedSet = visited || new Set();
  visitedSet.add(showId);

  const rawSibData = siblingIndex && siblingIndex.get(showId);

  // --- Tour branch (BRO-4262) ---
  const tourReroute = tourDecision(showId, rawSibData, { url, publishDate, dateSource });
  if (tourReroute && !visitedSet.has(tourReroute.targetShowId)) return tourReroute;
  const tourTarget = tourTargetDecision(showId, rawSibData, { url, publishDate, dateSource });
  if (tourTarget && !(tourTarget.action === 'reroute' && visitedSet.has(tourTarget.targetShowId))) return tourTarget;

  // Every other rule works on non-tour siblings only, and never runs FOR a tour:
  // a tour and its Broadway run share title and market pool by design.
  const sibData = rawSibData && rawSibData.category === 'tour' ? null
    : rawSibData && {
      ...rawSibData,
      siblings: rawSibData.siblings.filter(s => s.category !== 'tour'),
      labelledSiblings: (rawSibData.labelledSiblings || []).filter(s => s.category !== 'tour'),
    };
  // BRO-8555: a declared prior run whose reviews this show inherits is its own
  // coverage, so the date and same-title votes below must not move a review of
  // it away (the venue branch already skips it). Illinoise (Armory -> St. James)
  // and Prince Faggot (Playwrights Horizons -> Seaview) were rerouted this way.
  // BRO-10073: a UK tour overlaps a long-running London production for months, so when the URL says
  // London and our London run was playing, the tour gets no date vote (reroute or ambiguous flag)
  // unless the URL names the tour's own house.
  const londonReview = Boolean(sibData) && isLondonUrlDuringLondonRun(sibData, url, publishDate);
  const isTourOverlapOnly = s => londonReview && isUkTourVenue(s.venue)
    && !collectSameTitleSignals(s, { url, publishDate }).includes('venue-substring');
  // Without the tour's vote the Broadway run would win the same date comparison, so a London URL
  // with no Broadway marker gives a non-London production no date vote either.
  // A New York headline can say "London" or "West End" too, so this needs a London section
  // (/london/, /west-end/) or a UK outlet, not just the word in the slug.
  const londonSectionOrUk = londonReview && (/\/(london|west-end)\//i.test(url) || isStrictlyUkUrl(url));
  const ukOutletOnLondonShow = Boolean(sibData) && getShowMarketPool(sibData) === 'london' && isUkOnlyOutlet(outletId);
  const londonRunIsRecent = Boolean(sibData) && onOrJustAfterRun(sibData, publishDate);
  const isOtherSideOfOcean = s => (londonSectionOrUk && getShowMarketPool(s) !== 'london'
    && !urlPathSlug(url).includes('-broadway-'))
    // BRO-10427: a UK-only outlet writes up a London run it saw late, so a date alone never sends it
    // overseas: not to a regional house at all, and not to New York while the London run is on or just
    // over. The Boar's Harold Pinter Romeo and Juliet, 18 days after closing, went to California.
    || (ukOutletOnLondonShow && getShowMarketPool(s) !== 'london' && !/-(?:broadway|new-york|nyc)-/.test(urlPathSlug(url))
      && (s.category === 'regional' || londonRunIsRecent));
  const atOwnVenue = namesOwnVenueDuringRun(sibData, url, publishDate);
  const dateSibData = sibData && {
    ...sibData,
    siblings: sibData.siblings.filter(s => !(atOwnVenue && s.venue && !shareHouseName(s.venue, sibData.venue))
      && !(text && textPicksRunOver(text, sibData, s, publishDate)) && !isInheritedRun(sibData, s) && !isTourOverlapOnly(s) && !isOtherSideOfOcean(s)),
  };

  // --- Sibling venue named in the URL (BRO-5386): deterministic, so before the date votes ---
  if (sibData && (sibData.siblings.length || sibData.labelledSiblings.length)) {
    const venueDecision = siblingVenueDecision(sibData, { url, publishDate, visitedSet });
    if (venueDecision) return venueDecision;
  }

  // --- Sibling date/year reroute (Guard A) ---
  if (dateSibData && dateSibData.siblings.length) {
    const pubStr = typeof publishDate === 'string' ? publishDate : null;
    const reviewDate = parseDate(pubStr);

    // Tier 1: full-date comparison. Authoritative when the current show has an
    // openingDate — many long-runner WE shows have an ID-year suffix (e.g. "-2024")
    // that diverges from the actual first-opening year (1986, 2013), so year-based
    // Tier 2 misfires. If current has an openingDate, skip Tier 2 entirely.
    if (reviewDate && dateSibData.openingDate) {
      const distToCurrent = Math.abs(reviewDate - dateSibData.openingDate) / DAY;
      let best = null;
      const currentPool = getShowMarketPool(dateSibData); // BRO-6716: UK regional = london
      for (const sib of dateSibData.siblings) {
        if (!sib.openingDate || visitedSet.has(sib.id)) continue;
        if (siblingNotStarted(dateSibData, sib, reviewDate)) continue;
        const distToSib = Math.abs(reviewDate - sib.openingDate) / DAY;
        const isCrossMarketSib = dateSibData.category != null && sib.category != null
          && getShowMarketPool(sib) !== currentPool;
        const threshold = isCrossMarketSib ? CROSS_MARKET_SIBLING_CLOSE_DAYS : SIBLING_CLOSE_DAYS;
        if (distToSib <= threshold && distToCurrent > CURRENT_FAR_DAYS) {
          if (!best || distToSib < best.dist) {
            best = { id: sib.id, dist: distToSib, currentDist: distToCurrent };
          }
        }
      }
      if (best) {
        return {
          action: 'reroute',
          targetShowId: best.id,
          reason: `sibling opening ${Math.round(best.dist)}d from publishDate vs current ${Math.round(best.currentDist)}d`,
        };
      }
    } else if (reviewDate && dateSibData.showYear) {
      // Tier 2: year-level fallback ONLY when the current show has no openingDate.
      // Additionally require the routing to be same-market (or the URL to carry an
      // explicit Broadway marker) — otherwise ID-year proximity alone misroutes
      // legitimate UK reviews of earlier UK productions to a Broadway sibling.
      // Example: a-dolls-house-off-west-end-2026 (null openingDate) with 2022 UK
      // reviews of the Jessica Chastain West End run — nearest sibling by year
      // is a-dolls-house-2023 (BW) but the reviews are NOT about that production.
      // UTC: an ISO date parses as UTC midnight, so local getFullYear() in US
      // time put Jan 1 reviews in the previous year.
      const reviewYear = reviewDate.getUTCFullYear();
      const reroute = pickRerouteTarget(dateSibData.showYear, dateSibData.siblings, reviewYear);
      if (reroute.action === 'reroute' && !visitedSet.has(reroute.targetShowId)) {
        const target = dateSibData.siblings.find(s => s.id === reroute.targetShowId);
        // BRO-6716: show-aware, so a UK regional run pools with London here too.
        const targetIsLondon = target && getShowMarketPool(target) === 'london';
        const currentIsLondon = getShowMarketPool({ ...dateSibData, category }) === 'london';
        const sameMarket = target && (targetIsLondon === currentIsLondon);
        const hasBroadwayUrlMarker = isBroadwayUrl(url, outletId) !== null;
        if (sameMarket || hasBroadwayUrlMarker) {
          return {
            action: 'reroute',
            targetShowId: reroute.targetShowId,
            reason: `year-level sibling match (review year ${reviewYear} vs current show year ${dateSibData.showYear})`,
          };
        }
      }
    }
  }

  // --- Same-market same-title disambiguation (added 2026-05-17 per same-title-disambig plan) ---
  // When the sibling index returns ≥1 sibling sharing the *same market pool*
  // (broadway/off-broadway = nyc; west-end/off-west-end = london) and matching
  // normalized title, run a signal cascade to decide which production this
  // review actually covers. Cross-market siblings were already handled by the
  // Tier 1 / Tier 2 reroute block above — this branch only fires for the
  // genuinely ambiguous same-market case (e.g. titanique-2026 vs
  // titanique-off-broadway-2022; the-rocky-horror-show-2026 vs 1975/2000).
  //
  // Signals (collectSameTitleSignals): url-year, publish-date, venue-substring.
  // Require ≥2 corroborating signals before rerouting; with <2 signals on the
  // current show AND ≥1 sibling outscoring it, flag wrongProduction so the
  // existing manual-clear flow can resolve it.
  //
  // Escape hatch: `DISABLE_PRODUCTION_DISAMBIG=true` short-circuits ONLY this
  // same-market branch and falls through to plain `{action:'accept'}` (pre-
  // 2026-05-17 behavior). Cross-market Tier 1/Tier 2 reroute and Guard H
  // above are unaffected.
  // Null category means the show hasn't been categorized yet (e.g. pre-opening
  // WE shows with null category — Schmigadoon 2026-04-22 postmortem). Per
  // venue-classification.js:38, getMarketPool(null) falls back to 'nyc' (the
  // Broadway pool), which would silently collapse a WE show into the same
  // bucket as a Broadway sibling. Skip the same-market disambiguation branch
  // when EITHER the current show OR any sibling has null category — wait for
  // categorization before applying same-market rules. Guard H (cross-market
  // rejection) below still runs so clearly-Broadway URLs land correctly.
  const categoryUnknown = dateSibData
    && (dateSibData.category == null || (dateSibData.siblings || []).some(s => s.category == null));

  if (process.env.DISABLE_PRODUCTION_DISAMBIG !== 'true' && !categoryUnknown
      && dateSibData && dateSibData.siblings.length && dateSibData.title) {
    const currentTitleNorm = normalizeTitle(dateSibData.title);
    const currentPool = getShowMarketPool(dateSibData); // BRO-6716: UK regional = london
    const sameMarketSiblings = dateSibData.siblings.filter(s =>
      normalizeTitle(s.title) === currentTitleNorm &&
      getShowMarketPool(s) === currentPool &&
      !visitedSet.has(s.id)
    );
    if (sameMarketSiblings.length >= 1) {
      const ctx = { url, publishDate, title: dateSibData.title };
      const currentSignals = collectSameTitleSignals(Object.assign(
        { openingDate: dateSibData.openingDate, closingDate: dateSibData.closingDate, venue: dateSibData.venue },
        { previewsStartDate: dateSibData.previewsStartDate }
      ), ctx);
      const scored = sameMarketSiblings.map(s => ({
        id: s.id,
        signals: collectSameTitleSignals(s, ctx),
      }));
      // Pick the candidate with the most signals across {current ∪ siblings}.
      const allScored = [{ id: showId, signals: currentSignals, isCurrent: true }, ...scored];
      allScored.sort((a, b) => b.signals.length - a.signals.length);
      const top = allScored[0];
      if (top && !top.isCurrent && top.signals.length >= 2 && top.signals.length > currentSignals.length) {
        return {
          action: 'reroute',
          targetShowId: top.id,
          reason: `same-title-sibling: ${top.signals.join(', ')}`,
        };
      }
      // No strong reroute target — but if the current show has zero signals
      // AND ANY sibling has ≥1 signal, mark ambiguous so manual review handles it.
      if (currentSignals.length === 0 && scored.some(s => s.signals.length > 0)) {
        return {
          action: 'accept',
          flag: 'wrongProduction',
          reason: 'ambiguous-production',
          signalsByCandidate: allScored.map(s => ({ id: s.id, signals: s.signals })),
        };
      }
    }
  }

  // --- Guard H: Broadway URL/outlet rejection for WE shows (no routable target) ---
  // This runs when the sibling reroute didn't fire either because there is no
  // sibling Broadway show in shows.json or dates don't line up. The review is
  // still clearly a Broadway review landing in a WE dir, so reject — avoids
  // polluting the WE dir with a file that CV will flag anyway.
  if (category && isLondonMarket(category)) {
    const crossMarketReason = isBroadwayUrl(url, outletId);
    if (crossMarketReason) {
      return { action: 'reject', reason: `cross-market: ${crossMarketReason}` };
    }
  }

  return { action: 'accept' };
}

/**
 * True when a record already on disk has been adjudicated (flagged by any guard
 * or decided by a human), so a routing guard must not relocate or re-stamp it.
 * Same scope audit-sibling-title-misroute.js applies (isAlreadyFlagged +
 * isHumanCleared). BRO-363 / BRO-2110.
 */
function isAdjudicatedRecord(rec) {
  if (!rec || typeof rec !== 'object') return false;
  return rec.wrongProduction === true ||
    rec.wrongShow === true ||
    rec.allowCrossMarket === true ||
    rec.wrongProduction === false ||
    rec.wrongProductionManualClear === true ||
    rec.wrongProductionOverride === true ||
    rec.humanReviewedWrongProduction === false ||
    shouldSkipWrongProductionAudit(rec) === true;
}

/**
 * Shared CALLER side of classifyMarketRouting (BRO-2110): every write path
 * (review-file-writer Guard A, gather-reviews createReviewFile, extract-dtli-reviews)
 * resolves "where does this review get written" through here so a routing fix
 * lands once.
 *
 * Extra args on top of classifyMarketRouting's:
 * @param {object} [args.existingRecord] — record already on disk for this write; if
 *   adjudicated (isAdjudicatedRecord) the write is accepted in place, never rerouted.
 * @param {boolean} [args.skipCrossShowDupe] — show opted out via _skipCrossShowDupe
 * @param {boolean} [args.requireUrlOrDate] — nothing to route on without a url or publishDate
 * @param {Function} [args.recordMisroute] — called with a ledger entry on reroute
 * @param {string} [args.file] — filename for the ledger entry
 * @returns {{ action, showId, targetShowId?, reason?, flag?, signalsByCandidate?, visited: Set, bypassed?: string }}
 *   showId = where the write should land (target on reroute, else the input showId).
 */
function resolveWriteTarget(args) {
  const { existingRecord, skipCrossShowDupe, requireUrlOrDate, recordMisroute, file, ...classifyArgs } = args;
  const visited = classifyArgs.visited || new Set();
  const accept = (bypassed) => ({ action: 'accept', showId: args.showId, bypassed, visited });
  if (existingRecord && isAdjudicatedRecord(existingRecord)) return accept('adjudicated');
  if (skipCrossShowDupe) return accept('skipCrossShowDupe');
  if (requireUrlOrDate && !args.url && !args.publishDate) return accept('no-url-or-date');

  const decision = classifyMarketRouting({ ...classifyArgs, visited });
  if (decision.action === 'reroute' && typeof recordMisroute === 'function') {
    recordMisroute({
      fromShowId: args.showId, toShowId: decision.targetShowId, file,
      url: args.url, publishDate: args.publishDate, reason: decision.reason,
    });
  }
  return {
    ...decision,
    showId: decision.action === 'reroute' ? decision.targetShowId : args.showId,
    visited,
  };
}

module.exports = {
  textAtOwnVenueDuringRun,
  textPicksShowOver,
  namesOwnVenueDuringRun,
  isInheritedRun,
  isStrictlyUkUrl,
  classifyMarketRouting,
  resolveWriteTarget,
  routingFlagFields,
  isAdjudicatedRecord,
  tourDecision,
  tourTargetDecision,
  buildSiblingIndex,
  splitLabelledTitle,
  labelInitials,
  normalizeTitle,
  collectSameTitleSignals,
  venuePhrases,
  siblingVenueDecision,
  SIBLING_CLOSE_DAYS,
  CROSS_MARKET_SIBLING_CLOSE_DAYS,
  CURRENT_FAR_DAYS,
};
