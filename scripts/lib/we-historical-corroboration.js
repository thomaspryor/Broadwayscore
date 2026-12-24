'use strict';

/**
 * WE historical season discovery: the promotion decision (BRO-4851, plan
 * v3.1 docs/specs/west-end-historical-backfill-v3.md).
 *
 * v2.2 required ≥2 independent sources agreeing on title+venue+date, with
 * Theatre Record as discovery and Wikipedia season pages as validation. The
 * Wikipedia season pages don't exist (404 for every season) and TR has no
 * production index, so nothing could ever corroborate. v3.1 discovers from
 * the WhatsOnStage West End listing (dated: previews/opening/closing) and asks
 * a different question: is this a dated West End production that critics
 * reviewed? That needs one review signal (a WOS review post, an Olivier
 * nomination, or a WET roundup), not a second listing.
 *
 * decideWeHistoricalPromotion() is the pure decision — same {promotable,
 * persistent, reason} shape as decideWestEndAggregatorPromotion in
 * promote-we-aggregator-candidates.js. Discover and promote both call it.
 * `persistent: true` means re-running discovery won't change the answer
 * (wrong venue, short run, non-theatre genre); `false` means a later run or
 * a human approval can (no closing date yet, no review signal found).
 */

const { normalizeTitle, foldDiacritics } = require('./title-match');
const { titlesMatch } = require('./title-normalization');
const { venuesMatch } = require('./deduplication');
const { findCanonical } = require('./venue-aliases');
const { isWestEndVenue, isOffWestEndProducingHouse, normalizeVenueName } = require('./venue-classification');
const { isDateInSeason } = require('./we-seasons');

const DEFAULT_DAY_TOLERANCE = 14;

// discoverySource values promote-historical-we.js writes: WOS-listing-led
// rows, review-led rows dated from Theatre Record (BRO-5031), and rows dated
// from archived Official London Theatre listings (BRO-6343), and rows from
// the two-source season reference lists, dated from Theatricalia (BRO-6450).
// Revert and the season audit must cover all of them.
const WE_HISTORICAL_DISCOVERY_SOURCES = new Set(['we-historical:wos', 'we-historical:tr', 'we-historical:olt', 'we-historical:theatricalia']);
const MIN_RUN_DAYS = 14;

// WOS genre slugs that are not plays or musicals. Opera/dance at the
// Coliseum, concerts, talks, kids' shows and panto are out of scope for
// critic scores (plan v3.1 Goal).
const NON_THEATRE_GENRES = new Set([
  'opera', 'dance', 'ballet', 'concert', 'event', 'conversation', 'talk',
  'special-event', 'special-events', 'live-streaming', 'video-on-demand',
  'film', 'sport', 'attractions', 'cabaret', 'burlesque', 'circus',
  'education-course', 'donation', 'children', 'pantomime', 'panto',
  'comedy-stand-up', 'stand-up',
]);

/**
 * A run already declared as a priorRuns entry on another row (Punch: Young Vic
 * run on punch-west-end-2025's priorRuns). Producing houses transfer often, so
 * minting the earlier run as its own row would double-count it (BRO-8120).
 * Same venue family, opening within 14 days of the declared run, and the
 * titles equal or one a subtitle-extension of the other.
 * @returns {object|null} the show that declares the run
 */
function findDeclaredPriorRun(shows, title, venue, startDate) {
  const t = normalizeTitle(title || '');
  const start = Date.parse(startDate);
  if (!t || !venue || !Number.isFinite(start)) return null;
  for (const s of shows || []) {
    const st = normalizeTitle(s.title || '');
    if (!st || !(st === t || t.startsWith(st + ' ') || st.startsWith(t + ' '))) continue;
    for (const run of [...(s.priorRuns || []), ...(s.tourLegs || [])]) {
      if (!run || !run.venue) continue;
      const d = Date.parse(run.openingDate || run.previewsStartDate);
      if (!Number.isFinite(d) || Math.abs(d - start) > 14 * 86400000) continue;
      if (venuesMatch(run.venue, venue) || venueFamily(run.venue) === venueFamily(venue)) return s;
    }
  }
  return null;
}

/**
 * Coarse venue identity for matching SIGNALS (review titles, Olivier lines)
 * to a listing. venuesMatch() alone misses the National Theatre's naming
 * variants ("National Theatre Lyttelton" vs "Lyttelton Theatre", "Olivier
 * (National Theatre)") and "@sohoplace" vs "sohoplace". Not used for
 * shows.json dedup ids — only to decide "is this signal about this listing".
 */
/** In scope for the historical backfill: a West End house or an Off-West-End producing house (BRO-8120). */
function isWeHistoricalVenue(venue) {
  return isWestEndVenue(venue) || isOffWestEndProducingHouse(venue);
}

/** 'west-end' | 'off-west-end' for an in-scope venue, else null. */
function historicalCategoryForVenue(venue) {
  if (isWestEndVenue(venue)) return 'west-end';
  if (isOffWestEndProducingHouse(venue)) return 'off-west-end';
  return null;
}

function venueFamily(name) {
  // A renamed house is one building: the listings now say "Tom Stoppard Theatre" for runs
  // shows.json files at the Duke of York's, so existing shows read as missing (BRO-9879).
  const venue = findCanonical(String(name || ''));
  // Test the RAW name too: normalizeVenueName("National Theatre") is just
  // "national", which no longer says which building it is.
  const raw = String(venue || '').toLowerCase();
  const v = normalizeVenueName(String(venue || '')).toLowerCase();
  const nt = /\bnational theatre\b|\blyttelton\b|\bdorfman\b|^olivier\b|\bolivier \(|\bolivier theatre\b/;
  if (nt.test(raw) || nt.test(v) || v === 'national') return 'national-theatre';
  // PDF-era Theatre Record names the Royal Court's studio "Theatre Upstairs".
  if (/\broyal court\b|\bjerwood\b|^theatre upstairs$/.test(raw.trim())) return 'royal-court';
  // Fold accents first: "Noël Coward" and "Noel Coward" are one building.
  return v.normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/^the\s+/, '').replace(/^london\s+(?=coliseum|palladium)/, '').replace(/\s+theatre$/, '').replace(/[^a-z0-9]/g, '');
}

function signalVenueAgrees(a, b) {
  if (!a || !b) return false;
  return venuesMatch(a, b) || venueFamily(a) === venueFamily(b);
}

/**
 * Same production? Title + venue + opening within ±dayTolerance. Fails
 * closed on a missing date: West End venues restage the same title years
 * apart, so title+venue alone is not enough.
 */
function recordsAgree(a, b, opts = {}) {
  if (!a || !b || !a.title || !b.title || !a.venue || !b.venue) return false;
  const dayTolerance = opts.dayTolerance ?? DEFAULT_DAY_TOLERANCE;
  if (normalizeTitle(a.title) !== normalizeTitle(b.title)) return false;
  // venuesMatch(), not canonicalVenue() — its first-word fallback collapses
  // unrelated venues sharing a leading word (BRO-243).
  if (!venuesMatch(a.venue, b.venue)) return false;
  if (!a.openingDate || !b.openingDate) return false;
  const da = new Date(a.openingDate);
  const db = new Date(b.openingDate);
  if (isNaN(da.getTime()) || isNaN(db.getTime())) return false;
  return Math.abs(da - db) / 86400000 <= dayTolerance;
}

/**
 * Does a review/award signal refer to this listing? Title must match; the
 * signal's venue (when it has one) must be the same venue family; a dated
 * signal must fall between previews − 30 days and closing + 120 days (WOS
 * reviews) — Olivier signals carry no date and are matched on title+venue.
 *
 * @param {{title: string, venue?: string|null, venues?: string[], date?: string|null}} signal
 * @param {{title: string, venue: string, previewsStartDate?: string|null, openingDate?: string|null, closingDate?: string|null}} listing
 */
function signalMatchesListing(signal, listing) {
  if (!signal?.title || !listing?.title) return false;
  if (!titlesMatch(signal.title, listing.title)) return false;
  const venues = signal.venues || (signal.venue ? [signal.venue] : []);
  if (venues.length && !venues.some(v => signalVenueAgrees(v, listing.venue))) return false;
  if (signal.date) {
    const start = Date.parse(listing.previewsStartDate || listing.openingDate || '');
    if (Number.isNaN(start)) return false;
    const end = Date.parse(listing.closingDate || '') || start + 365 * 86400000;
    const d = Date.parse(signal.date);
    if (Number.isNaN(d) || d < start - 30 * 86400000 || d > end + 120 * 86400000) return false;
  }
  return true;
}

/** Words two catalogues add or drop when naming one London theatre. */
const VENUE_FILLER = new Set(['the', 'at', 'of', 'london', 'theatre', 'theater', 'centre', 'center', 'regents', 'park', 'marble', 'arch']);
const venueCore = v => foldDiacritics(v).toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9]+/).filter(w => w && !VENUE_FILLER.has(w)).join(' ');

/**
 * The diary catalogue's spelling of a listing's venue: "Barbican Theatre" is the
 * listings' "Barbican Centre", "Regent's Park Open Air Theatre" their "Open Air
 * Theatre", "The Arts at Marble Arch" their "Arts Theatre" (BRO-9879). Only
 * safe next to a title and start-date match, so it stays out of venuesMatch.
 */
function diaryVenueAgrees(diaryVenue, listingVenue) {
  if (signalVenueAgrees(diaryVenue, listingVenue)) return true;
  const core = venueCore(diaryVenue || '');
  return core !== '' && core === venueCore(listingVenue || '');
}

/** Theatregoer ratings in the diary catalogue that prove a London run was a major one (BRO-9879). */
const MIN_AUDIENCE_RATINGS = 50;

/**
 * 'audience-<ratings>' when the diary catalogue (diary-shows.json) holds this London run with enough
 * ratings, else null. WOS review titles and Olivier nominations miss runs hundreds of people logged
 * (Grease 2023, Kiss Me, Kate 2024, Jesus Christ Superstar 2019), so readers could log them but found no page.
 */
function audienceSignal(listing, diaryShows) {
  const start = Date.parse(listing.previewsStartDate || listing.openingDate || '');
  if (Number.isNaN(start)) return null;
  let best = 0;
  for (const d of diaryShows || []) {
    if (d.city !== 'London' || !(d.audienceRatingsCount >= MIN_AUDIENCE_RATINGS) || d.audienceRatingsCount <= best) continue;
    const opened = Date.parse(d.openingDate || '');
    if (Number.isNaN(opened) || Math.abs(opened - start) > 45 * 86400000) continue;
    if (titlesMatch(d.title, listing.title) && diaryVenueAgrees(d.venue, listing.venue)) best = d.audienceRatingsCount;
  }
  return best ? `audience-${best}` : null;
}

/**
 * @param {{title: string, venue: string|null, previewsStartDate?: string|null, openingDate?: string|null,
 *          closingDate?: string|null, genres?: string[], signals?: string[], season: string}} candidate
 * @param {{today?: string}} [opts] today = YYYY-MM-DD (injectable for tests)
 * @returns {{promotable: boolean, persistent: boolean, reason: string}}
 */
function decideWeHistoricalPromotion(candidate, opts = {}) {
  const today = opts.today || new Date().toISOString().slice(0, 10);
  const no = (reason, persistent) => ({ promotable: false, persistent, reason });
  if (!candidate?.title) return no('no title', true);
  if (!candidate.venue) return no('no venue', true);
  if (!isWeHistoricalVenue(candidate.venue)) return no(`not a West End or Off-West-End producing venue: ${candidate.venue}`, true);
  const start = candidate.openingDate || candidate.previewsStartDate;
  if (!start) return no('no opening or previews date', false);
  if (!isDateInSeason(start, candidate.season)) return no(`starts ${start}, outside season ${candidate.season}`, true);
  const genres = candidate.genres || [];
  const offGenre = genres.find(g => NON_THEATRE_GENRES.has(g));
  if (offGenre) return no(`non-theatre genre: ${offGenre}`, true);
  if (!candidate.closingDate) return no('no closing date', false);
  if (candidate.closingDate >= today) return no(`not closed yet (closes ${candidate.closingDate})`, false);
  // Measure the run from the FIRST performance: a late press night (Macbeth,
  // Harold Pinter 2024: previews 10-01, opening 12-08, closing 12-14) is a
  // ten-week run, not a six-day one.
  const runStart = candidate.previewsStartDate || start;
  const runDays = (Date.parse(candidate.closingDate) - Date.parse(runStart)) / 86400000;
  if (!(runDays >= MIN_RUN_DAYS)) return no(`run of ${Math.round(runDays)} days < ${MIN_RUN_DAYS}`, true);
  if (!(candidate.signals || []).length) return no('no review signal (WOS review, Olivier nomination, diary ratings)', false);
  return { promotable: true, persistent: true, reason: `signals: ${candidate.signals.join(', ')}` };
}

module.exports = {
  WE_HISTORICAL_DISCOVERY_SOURCES,
  MIN_RUN_DAYS,
  NON_THEATRE_GENRES,
  isWeHistoricalVenue,
  findDeclaredPriorRun,
  historicalCategoryForVenue,
  venueFamily,
  recordsAgree,
  signalMatchesListing,
  audienceSignal,
  decideWeHistoricalPromotion,
};
