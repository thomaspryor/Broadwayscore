'use strict';
/**
 * BRO-6725: UK regional opening dates seeded from the first Guardian/census review
 * ('guardian-review' / 'census-review') are an upper bound on the press night, never
 * the press night itself. When another outlet reviewed earlier (The Stage, WhatsOnStage
 * and others publish the morning after press night), the stored date sits after a
 * review. reconcileOpeningDate() moves it to the earliest full-date review.
 *
 * BRO-6697: theatreinchicago rows seeded from the first review TIC listed
 * ('tic-first-review', scripts/lib/tic-stage.js) have the same shape: other outlets'
 * earlier reviews arrive after staging and the date stayed late (12 of 17 rows in the
 * "opening date vs review dates" health row, 2026-11-01).
 *
 * Pure: takes the show row and its review publish dates, returns a decision.
 * A gap wider than MAX_GAP_DAYS is not trusted (a stray review of another run or a
 * mis-dated page) and is reported for a human instead of applied.
 */
const SEEDED_SOURCES = new Set(['guardian-review', 'census-review', 'first-review-date', 'tic-first-review', 'bww-first-review',
  'census-earliest-review-date', 'earliest-review-date', 'earliest-published-review-date', 'orphan-review-dates-estimate']); // BRO-10089
/**
 * BRO-10192: labels for a press night worked out from the days critics published. No source stated the night, so these are
 * estimates too: on London shows with a Theatremonkey press night, 69 of 71 waves peaked on another day than the night
 * (2026-12-29), yet two of these labels counted as confirmed and nothing could correct them. Kept apart from
 * SEEDED_SOURCES, whose date is an upper bound that reconcileOpeningDate moves to the first review.
 */
const REVIEW_WAVE_SOURCES = new Set(['inferred-from-reviews', 'inferred-from-reviews-mode', 'inferred-from-reviews-reverse',
  'review-derived-press-night', 'review-open-signal', 'discovery-open-signal', 'roundup-press-night']);
const MAX_GAP_DAYS = 14;
// BRO-7895 (frozen-marriott-regional-2026, BRO-9324): a BroadwayWorld regional review
// can land weeks after press night (stored 2026-12-02, four outlets 2026-11-12..18).
// The 14-day cap sent that to 'manual', which nobody acts on, while the health row
// (opening-date-contradiction.js) flags gaps up to 90 days, so every 15-90 day gap on a
// review-seeded row became a card. Local-seed rows (distinct-outlet dates) may move up
// to WIDE_GAP_DAYS when WIDE_GAP_MIN_OUTLETS outlets reviewed within CLUSTER_DAYS of the
// new date: a real press cluster, not one stray page.
const WIDE_GAP_DAYS = 90;
const WIDE_GAP_MIN_OUTLETS = 3;
const CLUSTER_DAYS = 7;
const FIRST_REVIEW_SOURCE = 'first-review-date';
const isDay = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d));
const daysBetween = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / 864e5);

function regionalReconcileOptions(show, isUkVenue, isLocalOnly) {
  if (!show || show.category !== 'regional' || show.humanCorrectedOpeningDate) return null;
  const localSeed = ['theatreinchicago', 'theatreindc', 'theatreinla', 'bww-local-reviews'].includes(show.discoverySource);
  // A returning run's earlier reviews could form the cluster: no wide moves for it.
  const hasPriorRuns = Array.isArray(show.priorRuns) ? show.priorRuns.length > 0 : Boolean(show.priorRuns);
  if (localSeed) return hasPriorRuns ? { minReviews: 2 } : { minReviews: 2, wideGapDays: WIDE_GAP_DAYS };
  return isUkVenue && !isLocalOnly ? { minReviews: 1 } : null;
}

function distinctOutletDates(reviews) {
  const dates = new Map();
  for (const review of reviews || []) {
    const outlet = review.outletId || review.outlet;
    if (!outlet || !isDay(review.publishDate)) continue;
    if (!dates.has(outlet) || review.publishDate < dates.get(outlet)) dates.set(outlet, review.publishDate);
  }
  return [...dates.values()];
}

function earliestReviewDate(publishDates) {
  const days = (publishDates || []).filter(isDay).sort();
  return days[0] || null;
}

/**
 * `minReviews` (BRO-6697): the new date must have at least this many reviews on or
 * before it, so one stray (a preview-week blog post, a mis-dated page) cannot set it.
 * theatreinchicago rows pass 2; the UK path keeps 1.
 * `wideGapDays` + `outletDates` (BRO-7895): allow a gap past MAX_GAP_DAYS up to wideGapDays
 * when WIDE_GAP_MIN_OUTLETS distinct outlets reviewed within CLUSTER_DAYS of the new date.
 * @returns {{action:'none'|'move'|'manual', openingDate?:string, openingDateSource?:string, gapDays?:number, reason?:string}}
 */
function reconcileOpeningDate(show, publishDates, { minReviews = 1, wideGapDays = 0, outletDates = [] } = {}) {
  const days = (publishDates || []).filter(isDay).sort();
  const first = days[Math.max(0, minReviews - 1)] || null;
  if (!first || !isDay(show && show.openingDate)) return { action: 'none' };
  const gap = daysBetween(show.openingDate, first);
  if (gap <= 0) return { action: 'none' };
  if (!SEEDED_SOURCES.has(show.openingDateSource)) {
    return { action: 'manual', gapDays: gap, reason: `opening date source '${show.openingDateSource}' is not review-seeded` };
  }
  if (gap > MAX_GAP_DAYS) {
    // outletDates: one date per outlet (distinctOutletDates), so this counts outlets.
    const cluster = (outletDates || []).filter((d) => isDay(d) && Math.abs(daysBetween(d, first)) <= CLUSTER_DAYS).length;
    if (!(gap <= wideGapDays && cluster >= WIDE_GAP_MIN_OUTLETS)) {
      return { action: 'manual', gapDays: gap, reason: `earliest review is ${gap} days before the stored opening date` };
    }
  }
  // BRO-6697: opening before first preview fails validate-data; that row needs a person.
  if (isDay(show.previewsStartDate) && first < show.previewsStartDate) {
    return { action: 'manual', gapDays: gap, reason: `earliest review ${first} is before previewsStartDate ${show.previewsStartDate}` };
  }
  return { action: 'move', openingDate: first, openingDateSource: FIRST_REVIEW_SOURCE, gapDays: gap };
}

/**
 * BRO-10365: the daily status job (auto-close-expired-shows.js) moves these dates by itself, so a date is only late once a
 * review has been live for UNMOVED_HOURS, two of its turns, and the date still has not moved. Seeded UK regional rows only.
 * @param liveSinceOf (review) => ms the review started to count, or null when unknown (counts as old)
 */
const UNMOVED_HOURS = 48;
function lateSeededDate(show, reviews, liveSinceOf, now = Date.now()) {
  const step = (rows) => reconcileOpeningDate(show, rows.map((r) => r.publishDate)).action;
  const today = SEEDED_SOURCES.has(show.openingDateSource) ? step(reviews || []) : 'none';
  if (today === 'none') return 'none';
  if (today !== 'move') return 'late'; // the daily job leaves this one alone, so waiting changes nothing
  const cutoff = now - UNMOVED_HOURS * 36e5;
  return step(reviews.filter((r) => !(liveSinceOf(r) > cutoff))) === 'none' ? 'waiting' : 'late';
}

/** No published opening night, only review dates: site and app show the month, never a day (BRO-10089, BRO-10192). */
function isEstimatedOpening(show) {
  return !!(show.openingDate && !show.humanCorrectedOpeningDate && (SEEDED_SOURCES.has(show.openingDateSource) || REVIEW_WAVE_SOURCES.has(show.openingDateSource)));
}

module.exports = { lateSeededDate, UNMOVED_HOURS, REVIEW_WAVE_SOURCES, isEstimatedOpening, reconcileOpeningDate, regionalReconcileOptions, distinctOutletDates, earliestReviewDate, SEEDED_SOURCES, MAX_GAP_DAYS, WIDE_GAP_DAYS, WIDE_GAP_MIN_OUTLETS, CLUSTER_DAYS, FIRST_REVIEW_SOURCE };
