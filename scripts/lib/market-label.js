/**
 * Canonical market labels for LLM prompt context.
 *
 * Every LLM prompt that frames a review has to tell the model which house the
 * production is filed under. Two call sites used to hand-roll that ternary
 * (scripts/llm-scoring/input-builder.ts and scripts/lib/classifier-prompts.js)
 * and both ended the chain with a bare `: 'Broadway'` fallback. Any market the
 * ternary did not name was therefore announced to the model as Broadway.
 *
 * That is not a cosmetic slip — it actively manufactures wrong_production
 * rejections. Regional tryouts are the live case: the ensemble scoreability
 * gate was told "The Family Album ... at La Jolla Playhouse (Broadway)", both
 * legs correctly answered "this is a La Jolla Playhouse world premiere, not a
 * Broadway production", and a clean 7006-char review was stamped
 * wrongProduction and dropped from the show's score (2026-07-30).
 *
 * Central lookup + explicit unknown handling, so a market added to shows.json
 * can never again be silently relabelled as Broadway.
 */

/**
 * market/category slug → keyword used in web/image SEARCH QUERIES.
 *
 * Distinct from MARKET_LABELS because the prompt label for regional is a prose
 * sentence ("Regional (US, outside New York)") that would poison a search
 * query. Same failure mode as the prompt ternary though: fetch-show-images-auto
 * hardcoded "Broadway" in its Google Images queries, so an Off-Broadway show at
 * a 60-seat bookstore was searched as a Broadway production — 0 usable
 * candidates for the-gin-game-2026, which then shipped with no image
 * (2026-07-31).
 */
const MARKET_SEARCH_KEYWORDS = {
  broadway: 'Broadway',
  'off-broadway': 'Off-Broadway',
  'west-end': 'West End',
  'off-west-end': 'Off-West End',
  regional: 'theater',
  tour: 'national tour',
};

/** market/category slug → human label used in prompt text. */
const MARKET_LABELS = {
  broadway: 'Broadway',
  'off-broadway': 'Off-Broadway',
  'west-end': 'West End',
  'off-west-end': 'Off-West End',
  regional: 'Regional (US, outside New York)',
  tour: 'North American national tour',
};

/**
 * Label for a regional production at a UK feeder house.
 *
 * `regional` is one slug covering two countries. Announcing an RSC
 * Stratford-upon-Avon world premiere as "Regional (US, outside New York)" is
 * the same failure this file was written to stop, one country over: the model
 * is handed a fact the review body flatly contradicts, so both ensemble legs
 * answer "this is an English production, not a US regional one" and the review
 * is stamped wrongProduction. Card #1405 (Game of Thrones: The Mad King, RSC).
 */
const MARKET_LABEL_REGIONAL_UK = 'Regional (UK, outside London)';
const MARKET_LABEL_UK_TOUR = 'UK Tour';

/** Label for a regional production at an Australian house (BRO-8389 pilot). */
const MARKET_LABEL_REGIONAL_AU = 'Regional (Australia, outside Broadway and the West End)';

// Same suffix rule as src/lib/market-utils.ts (AU_VENUE_SUFFIX): WA/SA/NT are excluded so
// "Seattle, WA" can never read as Australian.
const AU_VENUE_SUFFIX = /,\s*(?:NSW|VIC|QLD|TAS|ACT|Australia)\s*$/i;

/**
 * True when a venue string names an Australian house: a row of data/au-regional-venues.json
 * (the table src/lib/market-utils.ts reads) or an AU state/country suffix. Strings only.
 *
 * @param {string|null|undefined} venue
 * @returns {boolean}
 */
function isAuRegionalVenue(venue) {
  if (typeof venue !== 'string') return false;
  const v = venue.trim().toLowerCase();
  if (!v) return false;
  if (AU_VENUE_SUFFIX.test(v)) return true;
  let rows;
  try {
    // eslint-disable-next-line global-require
    rows = require('../../data/au-regional-venues.json');
  } catch (_err) {
    return false;
  }
  if (!Array.isArray(rows)) return false;
  return rows.some((r) => [r && r.match, ...((r && Array.isArray(r.aliases)) ? r.aliases : [])]
    .map((m) => String(m || '').trim().toLowerCase())
    .filter(Boolean)
    .some((m) => v.includes(m)));
}

/**
 * Country of a `regional` venue: 'UK', 'AU' or 'US' (the default). The JS twin of
 * getRegionalCountry in src/lib/market-utils.ts: callers that mean "US tryout" test
 * === 'US' instead of !isUkRegionalVenue, so AU can never leak into US surfaces.
 *
 * @param {string|null|undefined} venue
 * @returns {'US'|'UK'|'AU'}
 */
function getRegionalCountry(venue) {
  if (isUkRegionalVenue(venue)) return 'UK';
  if (isAuRegionalVenue(venue)) return 'AU';
  return 'US';
}

/**
 * Venue substrings that make a `regional` show a UK production. Same table
 * scripts/lib/aggregator-candidate-extract.js and src/lib/market-utils.ts read,
 * so a venue added there is picked up here with no second edit.
 */
// "Curve, Leicester (UK Tour)" (BRO-10023): same pattern as src/lib/market-utils.ts.
const UK_TOUR_VENUE = /\(UK(?: and Ireland)? Tour\)\s*$/i;
/**
 * True for a UK tour, which is filed as `regional` at the first theatre it played (BRO-10023).
 * Its reviews come from every stop, so anything that compares a review's theatre or the word
 * "tour" with the show must ask this first.
 */
function isUkTourVenue(venue) {
  return typeof venue === 'string' && UK_TOUR_VENUE.test(venue);
}
/** "3Olympia Theatre, Dublin (UK and Ireland Tour)" -> "3Olympia Theatre, Dublin". */
function stripUkTourSuffix(venue) {
  return typeof venue === 'string' ? venue.replace(UK_TOUR_VENUE, '').trim() : venue;
}
let _ukRegionalVenues = null;
let _ukRegionalVenuesWarned = false;
function ukRegionalVenueMatches() {
  if (_ukRegionalVenues !== null) return _ukRegionalVenues;
  let rows;
  try {
    // eslint-disable-next-line global-require
    rows = require('../../data/uk-regional-venues.json');
  } catch (err) {
    // A missing or malformed table must not throw inside a prompt builder, but
    // it must not be cached either: caching [] on one transient read error
    // would freeze every UK regional show back to the US wording for the rest
    // of the process, silently reintroducing the exact bug this file fixes.
    // Return the empty fallback WITHOUT memoizing, so the next call retries.
    if (!_ukRegionalVenuesWarned) {
      _ukRegionalVenuesWarned = true;
      console.warn(`[market-label] uk-regional-venues.json unreadable (${err.message}) — UK regional shows will be labelled US until it loads`);
    }
    return [];
  }
  if (!Array.isArray(rows)) {
    if (!_ukRegionalVenuesWarned) {
      _ukRegionalVenuesWarned = true;
      console.warn('[market-label] uk-regional-venues.json is not an array — UK regional shows will be labelled US');
    }
    return [];
  }
  // `match` plus `aliases`, the same strings src/lib/market-utils.ts accepts
  // (findUkRegionalVenue), so the site and the scoring prompt never disagree on
  // 'Sheffield Crucible' or a second stage such as the Swan (BRO-5103 retro).
  _ukRegionalVenues = [...new Set(rows
    .flatMap((r) => [r && r.match, ...((r && Array.isArray(r.aliases)) ? r.aliases : [])])
    .map((m) => String(m || '').trim().toLowerCase())
    .filter(Boolean))];
  return _ukRegionalVenues;
}

/**
 * True when a venue string names a known UK regional feeder house.
 *
 * @param {string|null|undefined} venue
 * @returns {boolean}
 */
function isUkRegionalVenue(venue) {
  // Strings only, deliberately. String(['Royal Shakespeare Theatre']) is
  // 'Royal Shakespeare Theatre', so a coercing version would silently match an
  // array — and getMarketLabel's optional 2nd param makes `arr.map(getMarketLabel)`
  // a live footgun (no such caller today; verified by grep, kept impossible here).
  if (typeof venue !== 'string') return false;
  const v = venue.trim().toLowerCase();
  if (!v) return false;
  if (isUkTourVenue(v)) return true;
  return ukRegionalVenueMatches().some((m) => v.includes(m));
}

// Outlets that review almost nothing outside the UK. BroadwayWorld, the Guardian and the FT also cover the US, so they are out.
const UK_ONLY_OUTLETS = new Set(['thestage', 'whatsonstage', 'thereviewshub', 'west-end-best-friend', 'all-that-dazzles-uk', 'british-theatre', 'loureviews', 'everything-theatre', 'theatreandtonic', 'fairypoweredproductions', 'northernartsreview', 'north-west-end']);

/**
 * Regional shows filed as US whose reviews come from UK-only outlets, or whose city slug is a UK one: their theatre is
 * missing from data/uk-regional-venues.json, so the site says "Regional" instead of "UK Regional" (BRO-10335, seven shows).
 * @returns {Array<{id: string, venue: string}>}
 */
function ukShowsLabelledUs(shows, reviews) {
  const hits = new Map();
  for (const r of reviews || []) if (UK_ONLY_OUTLETS.has(r.outletId)) hits.set(r.showId, (hits.get(r.showId) || 0) + 1);
  return (shows || [])
    .filter((s) => s.category === 'regional' && s.venue && getRegionalCountry(s.venue) === 'US' && ((hits.get(s.id) || 0) >= 2 || /-uk$/.test(s.city || '')))
    // venue-write-guard-ok: this file only reads shows; the list feeds a warning, nothing is saved
    .map((s) => ({ id: s.id, venue: s.venue }));
}

/**
 * Markets whose productions are NOT New York / West End commercial runs.
 * Reviews of these legitimately describe a hometown theater, so the
 * wrong_production gate needs the extra context note below.
 */
const NON_METRO_MARKETS = new Set(['regional']);

/**
 * Map a shows.json `market` or `category` slug to its prompt label.
 *
 * Callers pass either vocabulary: `market` is broadway|west-end|regional,
 * `category` additionally carries off-broadway|off-west-end. Both are looked
 * up in the same table.
 *
 * `venue` is optional and only consulted for `regional`, where the same slug
 * covers both US and UK feeder houses (see MARKET_LABEL_REGIONAL_UK). Callers
 * that omit it keep the pre-#1405 US wording.
 *
 * @param {string|null|undefined} market
 * @param {string|null|undefined} [venue]
 * @returns {string} label, or 'Broadway' only when the slug really is Broadway
 *   or absent. An unrecognised slug is echoed back rather than silently
 *   becoming 'Broadway'.
 */
function getMarketLabel(market, venue) {
  if (market === null || market === undefined || market === '') return MARKET_LABELS.broadway;
  const key = String(market).trim().toLowerCase();
  if (key === 'regional' && isUkTourVenue(venue)) return MARKET_LABEL_UK_TOUR;
  if (key === 'regional' && isUkRegionalVenue(venue)) return MARKET_LABEL_REGIONAL_UK;
  if (key === 'regional' && isAuRegionalVenue(venue)) return MARKET_LABEL_REGIONAL_AU;
  if (Object.prototype.hasOwnProperty.call(MARKET_LABELS, key)) return MARKET_LABELS[key];
  // Unknown slug: echo it instead of lying. A model told "(dublin-fringe)" may
  // be mildly confused; a model told "(Broadway)" confidently rejects the review.
  return String(market);
}

/**
 * True when the market is a non-NYC/non-West-End production whose reviews will
 * describe a regional venue and season.
 *
 * @param {string|null|undefined} market
 * @returns {boolean}
 */
function isNonMetroMarket(market) {
  if (market === null || market === undefined) return false;
  return NON_METRO_MARKETS.has(String(market).trim().toLowerCase());
}

/**
 * Prompt note telling the model that a regional venue in the review body is
 * expected, not evidence of a mismatch. Mirrors the opera carve-out in
 * scripts/lib/opera-prompt-context.js.
 *
 * @param {string|null|undefined} venue
 * @returns {string}
 */
function getRegionalPromptContext(venue) {
  // Without this the scorer refused a New Wimbledon review of the Girl from the North Country
  // tour because the tour is filed at its first stop, Dublin (BRO-10023).
  if (isUkTourVenue(venue)) {
    return [
      'NOTE: This is a UK TOUR (UK and Ireland): one touring production playing one town after another.',
      `It is filed under a theatre it played early on (${stripUkTourSuffix(venue) || 'not named'}), but a review`,
      'of ANY stop (any town, any theatre in the UK or Ireland, London theatres on the tour included) IS a review of THIS production and is valid.',
      'Mentions of an earlier West End or Broadway run, its cast or its awards are normal background, not evidence',
      'of a mismatch. Mark wrong_production when the performance the critic saw was NOT a stop of this tour:',
      'a West End or Broadway sit-down run (the critic saw it at its London or New York home, not on tour), a US or',
      'other overseas production, a different UK tour of the same title (another year or another company), or a separate',
      'regional, amateur or school staging.',
    ].join(' ');
  }
  const where = venue ? ` (${venue})` : '';
  // The country half of this sentence is load-bearing. Telling the model an RSC
  // Stratford-upon-Avon production is "a US theater outside New York" hands it a
  // claim the review body contradicts in its first paragraph, which is a
  // wrong_production rejection waiting to happen — the same shape as the bare
  // ': Broadway' fallback this file replaced. Card #1405.
  const country = getRegionalCountry(venue);
  if (country === 'AU') {
    return [
      `NOTE: This is an AUSTRALIAN production${where}, a theatre in Australia,`,
      'often a world premiere or home-grown musical. It is NOT a Broadway or West End',
      'production and is not supposed to be one. A review that describes this Australian',
      'theatre, its season, Australian cast or local references IS valid for this show,',
      'so do NOT flag it wrong_show or wrong_production merely because the production',
      'is not on Broadway or in the West End.',
    ].join(' ');
  }
  const isUk = country === 'UK';
  const place = isUk ? 'a UK theatre outside London' : 'a US theater outside New York';
  const metro = isUk ? 'a West End production' : 'a Broadway production';
  return [
    `NOTE: This is a REGIONAL production${where} — ${place},`,
    `often a world premiere, pre-${isUk ? 'West End' : 'Broadway'} tryout, or resident-company staging.`,
    `It is NOT ${metro} and is not supposed to be one. A review that`,
    'describes this regional theater, its season, or a world premiere IS valid for',
    'this show — do NOT flag it wrong_show or wrong_production merely because the',
    `production is not ${isUk ? 'in the West End' : 'on Broadway'}.`,
  ].join(' ');
}

/**
 * Map a shows.json `market`/`category` slug to the keyword to put in a search
 * query. Unknown slugs fall back to 'theater' (neutral) rather than 'Broadway'
 * (an active lie that returns the wrong production's art).
 *
 * @param {string|null|undefined} market
 * @returns {string}
 */
function getMarketSearchKeyword(market) {
  if (market === null || market === undefined || market === '') return MARKET_SEARCH_KEYWORDS.broadway;
  const key = String(market).trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(MARKET_SEARCH_KEYWORDS, key)) return MARKET_SEARCH_KEYWORDS[key];
  return 'theater';
}

/**
 * True for a national-tour show (category/market 'tour', BRO-4211).
 *
 * @param {string|null|undefined} market
 * @returns {boolean}
 */
function isTourMarket(market) {
  return market !== null && market !== undefined && String(market).trim().toLowerCase() === 'tour';
}

/**
 * Prompt note for a national tour. The show's venue is "North American Tour"
 * and every review names a different city and theater, so without this the
 * wrong_production gate rejects tour-stop reviews as "a particular stop, not
 * the tour" (Ladue News / Shucked tour, 2026-09-28, both ensemble legs).
 *
 * @returns {string}
 */
function getTourPromptContext() {
  return [
    'NOTE: This is a NATIONAL TOUR: the touring company of a Broadway show, playing one city after another.',
    'A review of ANY stop on the tour (any city, any theater, e.g. "now playing at the Fox Theatre") IS a review of',
    'THIS production and is valid. Mentions of the original Broadway run, its cast, its awards or its New York',
    'reviews are normal background, not evidence of a mismatch. Mark wrong_production only if the critic is',
    'reviewing the original Broadway run in New York, a West End or UK production, a different national tour',
    'of the same title (another year or another touring company), a separate open-ended sit-down production in one city',
    '(for example a long Chicago or Los Angeles run with its own company), or a separate regional, community or school staging.',
  ].join(' ');
}

/**
 * The market key the Critic Score tier functions take: the show's category, except an AU
 * regional production reads 'regional-au' (Gold 85, BRO-8451). JS twin of getTierMarket in
 * src/lib/market-utils.ts. Pass to tier functions only, never to review-count gates.
 * @param {{category?: string, venue?: string|null}} show
 * @returns {string|undefined}
 */
function getTierMarket(show) {
  if (!show) return undefined;
  return show.category === 'regional' && getRegionalCountry(show.venue) === 'AU' ? 'regional-au' : (show.category ?? undefined);
}

module.exports = {
  getTierMarket,
  isTourMarket,
  getTourPromptContext,
  MARKET_LABELS,
  MARKET_LABEL_REGIONAL_UK,
  isUkTourVenue,
  stripUkTourSuffix,
  MARKET_LABEL_REGIONAL_AU,
  isAuRegionalVenue,
  getRegionalCountry,
  ukShowsLabelledUs,
  MARKET_SEARCH_KEYWORDS,
  NON_METRO_MARKETS,
  isUkRegionalVenue,
  getMarketLabel,
  getMarketSearchKeyword,
  isNonMetroMarket,
  getRegionalPromptContext,
};
