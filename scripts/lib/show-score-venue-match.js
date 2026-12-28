'use strict';
/**
 * Does a Show Score page's venue meta name the same venue as the show's venue?
 * (BRO-6825) audit-show-score-urls.js flagged same-venue pages as "wrong
 * production" because the page appends an operator or blurb ("Vivian Beaumont
 * Theater – Lincoln Center Theater", "Wyndham's Theatre, starring ..."), spaces
 * the name differently ("Black Box"/"Blackbox") or uses a handle ("@sohoplace").
 * A genuinely different venue (Palace vs Winter Garden) still fails.
 */
const { venuesMatch } = require('./deduplication');
const { foldDiacritics } = require('./title-match');
const { findTheater } = require('./broadway-theaters');
const { isBroadwayCategory } = require('./venue-classification');

const decode = (v) => String(v || '').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&');

const compact = (s) => foldDiacritics(String(s || '')).toLowerCase().replace(/&#0?39;|[’‘]/g, "'").replace(/[^a-z0-9]/g, '');

function pageVenueMatches(pageVenue, showVenue) {
  if (!pageVenue || !showVenue) return false;
  if (venuesMatch(pageVenue, showVenue)) return true;
  const want = compact(showVenue);
  if (!want) return false;
  if (compact(pageVenue) === want) return true;
  // Leading segment before an operator/blurb separator.
  const lead = String(pageVenue).split(/\s[–—-]\s|,|\||:/)[0];
  return compact(lead) === want || venuesMatch(lead.trim(), showVenue);
}

/**
 * BRO-10153: pageVenueMatches, plus renamed Broadway houses (Plymouth = Gerald
 * Schoenfeld, Cort = James Earl Jones). Broadway shows only: some old names are
 * another market's current house (National Theatre).
 */
function sameHouse(pageVenue, show) {
  if (!show) return false;
  if (pageVenueMatches(pageVenue, show.venue)) return true;
  if (!isBroadwayCategory(show)) return false;
  const page = findTheater(decode(pageVenue));
  const own = findTheater(decode(show.venue));
  // By address too: the Brooks Atkinson and the Lena Horne are one house listed twice.
  return !!page && !!own && (page.key === own.key || (!!page.address && page.address === own.address));
}

/**
 * BRO-10153: why a Show Score page can't be trusted for a show that closed
 * before Show Score existed, or null. Nobody reviewed such a show while it ran,
 * so its page often carries no review dates and checkPageProductionWindow has
 * nothing to judge; the venue the page names is the evidence left. PURE.
 */
function preEraVenueConflict(html, show) {
  const m = String(html || '').match(/<survey-review-modal\b[^>]*?\bvenue-name=(?:'([^']*)'|"([^"]*)")/i);
  const pageVenue = m ? (m[1] !== undefined ? m[1] : m[2]) : '';
  if (!pageVenue) return 'page names no venue to confirm the production by';
  return sameHouse(pageVenue, show) ? null : `page names ${pageVenue}, this production played ${(show && show.venue) || 'an unknown venue'}`;
}

module.exports = { pageVenueMatches, sameHouse, preEraVenueConflict };
