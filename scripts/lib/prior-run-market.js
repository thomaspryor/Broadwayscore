'use strict';
/**
 * BRO-8714: a show's score uses reviews of its own country's runs only.
 *
 * A declared priorRuns window re-includes reviews of an earlier run. That is
 * right for a same-country return (a West End revival of a West End run), but
 * it also pulled a London Soho Theatre review onto the Off-Broadway
 * Bigfoot Ripped My Dog In Half I Saw It page, and two Edinburgh Fringe
 * reviews onto an Off-Broadway show: the guards that would have excluded them
 * (CV wrongProduction, reverse cross-market) all yield to an in-window
 * prior run. Owner decision 2026-12-03: a New York score uses New York
 * reviews only.
 *
 * The policy: a prior run whose country differs from the show's own country
 * does not inherit reviews unless the entry says `inheritReviews: true`
 * explicitly. It is applied once to the loaded shows, so every guard that
 * already honors `inheritReviews: false` (isWithinPriorRun and the rest)
 * follows it with no per-guard edit. A run whose country cannot be told is
 * left alone.
 */

const { getRegionalCountry } = require('./market-label');
const { isUkVenueString, isUsVenueString } = require('./cross-market-guard');

const EXPLICIT_MARKET = {
  us: 'US', usa: 'US', broadway: 'US', 'off-broadway': 'US',
  uk: 'UK', 'west-end': 'UK', london: 'UK',
  au: 'AU',
};

function normVenue(v) {
  return String(v || '').toLowerCase().replace(/^the\s+/, '').replace(/\s+/g, ' ').trim();
}

/** Country of a show: 'US' | 'UK' | 'AU' | null (tours and unknown markets). */
function showCountry(show) {
  if (!show) return null;
  if (show.market === 'broadway') return 'US';
  if (show.market === 'west-end') return 'UK';
  if (show.market === 'regional') return getRegionalCountry(show.venue);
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
 * Mark every cross-country prior run that does not opt in explicitly as
 * `inheritReviews: false`. Mutates and returns `shows`. Returns the list of
 * changes on `shows`' side via the second element for logging.
 * @returns {Array<{showId:string, venue:string, showCountry:string, runCountry:string}>}
 */
function applyCrossCountryPriorRunPolicy(shows) {
  const changed = [];
  const idx = buildVenueCountryIndex(shows);
  for (const s of shows || []) {
    if (!s || !Array.isArray(s.priorRuns)) continue;
    for (const run of s.priorRuns) {
      if (!run || typeof run !== 'object') continue;
      if (run.inheritReviews === true || run.inheritReviews === false) continue;
      if (!isCrossCountryPriorRun(s, run, idx)) continue;
      run.inheritReviews = false;
      run.inheritReviewsReason = 'cross-country prior run (BRO-8714)';
      changed.push({ showId: s.id, venue: run.venue, showCountry: showCountry(s), runCountry: priorRunCountry(run, idx) });
    }
  }
  return changed;
}

module.exports = {
  showCountry,
  buildVenueCountryIndex,
  priorRunCountry,
  isCrossCountryPriorRun,
  applyCrossCountryPriorRunPolicy,
};
