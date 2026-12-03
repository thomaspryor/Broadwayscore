'use strict';
/**
 * BRO-8714: a show's score uses reviews of its own country's runs only.
 *
 * A declared priorRuns window re-includes reviews of an earlier run. Right for
 * a same-country return (a West End revival of a West End run), wrong across
 * countries: it pulled a London Soho Theatre review onto the Off-Broadway
 * Bigfoot Ripped My Dog In Half I Saw It page, and two Edinburgh Fringe reviews
 * onto an Off-Broadway show, because every guard that would have excluded them
 * yields to an in-window prior run. Owner decision 2026-12-03: a New York score
 * uses New York reviews only.
 *
 * The decision lives in the data (`inheritReviews: false` on the run, which
 * about 25 readers already honor). This module only tells which runs cross a
 * country line: validate-data warns on an unflagged one, and add-show-action
 * writes the flag when it links two shows in different countries.
 */

const { getRegionalCountry } = require('./market-label');
const { isUkVenueString, isUsVenueString } = require('./cross-market-guard');

// venue-write-guard-ok: crossCountryRunsMissingFlag returns a read-only report, it never writes shows.json.
const CANADA_RE = /\b(toronto|canada|ontario|montr[eé]al|vancouver|calgary|ottawa|stratford festival|shaw festival|mirvish)\b/i;

const EXPLICIT_MARKET = {
  us: 'US', usa: 'US', broadway: 'US', 'off-broadway': 'US',
  uk: 'UK', 'west-end': 'UK', london: 'UK',
  au: 'AU', ca: 'CA', canada: 'CA',
};

function normVenue(v) {
  return String(v || '').toLowerCase().replace(/^the\s+/, '').replace(/\s+/g, ' ').trim();
}

/** Country of a show: 'US' | 'UK' | 'AU' | 'CA' | null (tours and unknown markets: never flagged). */
function showCountry(show) {
  if (!show) return null;
  if (show.market === 'broadway') return 'US';
  if (show.market === 'west-end') return 'UK';
  if (show.market === 'regional') {
    // getRegionalCountry defaults to US; a Canadian house is its own country.
    if (CANADA_RE.test(String(show.venue || '')) || CANADA_RE.test(String(show.city || ''))) return 'CA';
    return getRegionalCountry(show.venue);
  }
  return null;
}

/** venue name -> Set of countries, from every show's own venue. */
function buildVenueCountryIndex(shows) {
  const idx = new Map();
  for (const s of shows || []) {
    const c = showCountry(s);
    const k = normVenue(s && s.venue);
    if (!c || !k) continue;
    if (!idx.has(k)) idx.set(k, new Set());
    idx.get(k).add(c);
  }
  return idx;
}

/**
 * Country of a declared prior run: an explicit `market`/`country` field wins,
 * then a venue that only one country's shows use, then a city/region keyword
 * in the venue text. null when it cannot be told (ambiguous venue names such
 * as "Palace Theatre" exist in both cities).
 */
function priorRunCountry(run, venueIndex) {
  if (!run || typeof run !== 'object') return null;
  const explicit = String(run.market || run.country || '').toLowerCase().trim();
  if (explicit && EXPLICIT_MARKET[explicit]) return EXPLICIT_MARKET[explicit];
  const k = normVenue(run.venue);
  if (!k) return null;
  const hit = venueIndex && venueIndex.get(k);
  if (hit && hit.size === 1) return [...hit][0];
  if (hit && hit.size > 1) return null;
  const uk = isUkVenueString(run.venue);
  const us = isUsVenueString(run.venue);
  if (uk && !us) return 'UK';
  if (us && !uk) return 'US';
  return null;
}

/** True when the run is in a different country from the show. */
function isCrossCountryPriorRun(show, run, venueIndex) {
  const sc = showCountry(show);
  const rc = priorRunCountry(run, venueIndex);
  return !!(sc && rc && sc !== rc);
}

/**
 * Cross-country prior runs that carry no explicit inheritReviews decision.
 * Pure. An unflagged one inherits reviews from another country's run.
 * @returns {Array<{showId:string, index:number, venue:string, showCountry:string, runCountry:string}>}
 */
function crossCountryRunsMissingFlag(shows) {
  const out = [];
  const idx = buildVenueCountryIndex(shows);
  for (const s of shows || []) {
    if (!s || !Array.isArray(s.priorRuns)) continue;
    s.priorRuns.forEach((run, i) => {
      if (!run || typeof run !== 'object') return;
      if (run.inheritReviews === true || run.inheritReviews === false) return;
      if (!isCrossCountryPriorRun(s, run, idx)) return;
      out.push({ showId: s.id, index: i, venue: run.venue, showCountry: showCountry(s), runCountry: priorRunCountry(run, idx) });
    });
  }
  return out;
}

/** True when two show entries are in different, known countries. */
function isCrossCountryShowPair(a, b) {
  const ca = showCountry(a);
  const cb = showCountry(b);
  return !!(ca && cb && ca !== cb);
}

module.exports = {
  showCountry,
  buildVenueCountryIndex,
  priorRunCountry,
  isCrossCountryPriorRun,
  crossCountryRunsMissingFlag,
  isCrossCountryShowPair,
};
