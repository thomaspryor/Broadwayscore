'use strict';
/**
 * opening-date-autocorrect.js (BRO-7895): the automatic fix for what
 * opening-date-contradiction.js detects.
 *
 * Why: the detector looks at every show, but the daily corrector
 * (reconcile-uk-regional-opening-dates.js) only touched review-seeded regional
 * rows. Any other machine-written date that sat after its press cluster became
 * a card a person had to clear (da-vincis-laundry-off-west-end-2025: a
 * WhatsOnStage listing said 2025-10-15, all ten outlets reviewed 10-08..10).
 *
 * This asks the detector's own predicate, so the two cannot drift, then demands
 * more before writing than the detector does before warning:
 *  - a listing or review-derived source label (MOVABLE below), never a date a
 *    person pinned or acked, or one from a press-night source;
 *  - at least 70% of outlets early (Silver Manhattan OB: 3 of 5 reviewed in
 *    previews, and its stored opening was right);
 *  - one dominant 3-day multi-outlet cluster, the same probe the West End
 *    reverse inference uses.
 * The new date is stamped with that inference's unconfirmed source, so
 * Theatremonkey/Playbill can still overwrite it. Anything short of this stays a
 * health-check row for a person.
 */
const { findOpeningDateContradiction, countsAsRunReview, isAcked, reviewDay, WINDOW_DAYS } = require('./opening-date-contradiction');
const { findDominantCluster, REVERSE_SOURCE } = require('./infer-press-night-from-reviews');
const { isUnconfirmedDateSource } = require('./date-source-confidence');
const { isWithinPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');

const DAY_MS = 86400000;
const MIN_EARLY_SHARE = 0.7;
const MIN_CLUSTER_OUTLETS = 4;
const MIN_CLUSTER_SHARE = 0.6;
// Past this gap the early cluster may be another run of the same title (a transfer
// whose previews date is missing or collapsed has no other fence), so two signs of a
// second press night stop the write: an outlet that reviewed both times, or a wave
// of outlets within SECOND_WAVE_DAYS of the stored date.
const SAME_WAVE_DAYS = 7;
const SAME_RUN_GAP_DAYS = 14;
const MAX_AUTO_GAP_DAYS = 45;
const SECOND_WAVE_DAYS = 3;
const SECOND_WAVE_OUTLETS = 2;
// The status job runs daily, so a fix still pending after this long is not happening.
const PENDING_MAX_MS = 36 * 3600000;

// Machine-written labels that are not on the unconfirmed list but are still only
// a listing's word or an earlier inference from reviews.
const MOVABLE_LISTING_SOURCES = new Set([
  'whatsonstage', 'official-london-theatre', 'theatre-record', 'theatricalia', 'broadwayworld',
  'broadwayworld-regional-listing', 'theatre-season-page', 'venue-listing', 'venue-page',
  'aggregator-roundup', 'bww-review-text', 'bww-review-text:first-performance',
  'orphan-review-dates-estimate', 'orphan-cluster-bro-7929',
  'inferred-from-reviews', 'inferred-from-reviews-mode', 'review-derived-press-night',
  'review-open-signal', 'discovery-open-signal', 'roundup-press-night', // lib/opening-signal.js
  'census-earliest-review-date', 'earliest-review-date', 'earliest-published-review-date', 'audit-review-evidence',
]);
// lib/city-season.js quotes the producer's run listing: 'production page "...March 19 - April 3..."'.
const MOVABLE_PREFIXES = ['production page "'];
// Dates a press-night source, an official page or a person stands behind. A
// contradiction there needs a person: the source's own job would write it back.
// Nothing reads this list to decide a move (unlisted labels never move); it makes
// every label the scripts write an explicit choice, which the test enforces.
const PERSON_ONLY_SOURCES = new Set([
  'ibdb', 'playbill', 'playbill-article', 'playbill-production-page',
  'playbill-production-page:announced-past-run', 'theatremonkey', 'official-site',
  'rbo.org.uk', 'hand-verified', 'human-correction', 'tourstoyou-first-engagement',
  'tourstoyou+wikipedia', 'tourstoyou+bww-roundup',
]);

function isMovableSource(show) {
  if (!show) return false;
  // Unlabelled dates count as unconfirmed here on purpose: nothing vouches for them.
  // Unconfirmed first: 'ibdb' is a person-only source except off-Broadway.
  const src = show.openingDateSource;
  return isUnconfirmedDateSource(show) || MOVABLE_LISTING_SOURCES.has(src)
    || (typeof src === 'string' && MOVABLE_PREFIXES.some((p) => src.startsWith(p)));
}

function looksLikeTwoRuns(reviews, anchorMs, openMs) {
  const byOutlet = new Map();
  for (const r of reviews) {
    const outlet = r.outletId || r.outlet;
    const day = reviewDay(r.publishDate || r.date);
    if (!outlet || !day || Math.abs(Date.parse(day) - openMs) > WINDOW_DAYS * DAY_MS) continue;
    if (!byOutlet.has(outlet)) byOutlet.set(outlet, []);
    byOutlet.get(outlet).push(Date.parse(day));
  }
  // Measured from the early cluster, not the stored date: a listing can lag the
  // second press night too, which puts both waves before it.
  const wasEarly = (d) => d <= anchorMs + SECOND_WAVE_DAYS * DAY_MS;
  const isLater = (d) => d > anchorMs + SAME_WAVE_DAYS * DAY_MS;
  let repeats = 0;
  let wave = 0;
  for (const days of byOutlet.values()) {
    if (days.some(wasEarly) && days.some(isLater)) repeats++;
    if (days.some((d) => isLater(d) && Math.abs(d - openMs) <= SECOND_WAVE_DAYS * DAY_MS)) wave++;
  }
  // Close together, late stragglers are normal, but two outlets reviewing twice is not.
  if (repeats >= 2) return true;
  return openMs - anchorMs > SAME_RUN_GAP_DAYS * DAY_MS && (repeats > 0 || wave >= SECOND_WAVE_OUTLETS);
}

/**
 * @param {object} show shows.json row
 * @param {object[]} reviews this show's reviews.json rows (or parsed review files)
 * @param {{now?: number|string, acks?: object[]}} [opts]
 * @returns {null|{openingDate, openingDateSource, clearPreviews: boolean, gapDays, outlets}}
 */
function planOpeningDateMove(show, reviews, { now, acks = [] } = {}) {
  if (!isMovableSource(show) || show.humanCorrectedOpeningDate) return null;
  // Files held back by the anticipatory gate are only evidence for a person: on
  // a-christmas-carol-west-end-2026 every one belonged to another production.
  const clean = (reviews || []).filter((r) => r && !r.wrongProduction && countsAsRunReview(r));
  const finding = findOpeningDateContradiction(show, clean, { now });
  if (!finding || isAcked(finding, acks)) return null;
  if (finding.earlyOutlets / finding.outlets < MIN_EARLY_SHARE) return null;

  const openMs = Date.parse(finding.openingDate);
  const collapsed = Boolean(show.previewsStartDate) && show.previewsStartDate >= finding.openingDate;
  const entries = clean
    .map((r) => ({ date: reviewDay(r.publishDate || r.date), outlet: r.outletId || r.outlet }))
    .filter((e) => e.date && e.outlet && Date.parse(e.date) < openMs && openMs - Date.parse(e.date) <= WINDOW_DAYS * DAY_MS)
    .filter((e) => collapsed || !show.previewsStartDate || e.date >= show.previewsStartDate)
    .filter((e) => !isWithinPriorRun(e.date, show.priorRuns) && !isWithinTourLeg(e.date, show.tourLegs))
    .sort((a, b) => a.date.localeCompare(b.date));
  const cluster = findDominantCluster(entries);
  if (!cluster || cluster.clusterSize < MIN_CLUSTER_OUTLETS) return null;
  if (cluster.clusterSize / finding.outlets < MIN_CLUSTER_SHARE) return null;
  const gapDays = Math.round((openMs - cluster.anchorMs) / DAY_MS);
  if (gapDays > MAX_AUTO_GAP_DAYS) return null;
  if (looksLikeTwoRuns(clean, cluster.anchorMs, openMs)) return null;
  return {
    openingDate: cluster.anchorIso,
    openingDateSource: REVERSE_SOURCE,
    clearPreviews: collapsed,
    gapDays,
    outlets: finding.outlets,
  };
}

/**
 * Splits health-check findings into the ones the daily job will fix on its next
 * run and the ones that need a person. The health check runs hours before that
 * job, so a show promoted overnight was carded before its automatic fix ran
 * (merrily-we-roll-along-regional-2026, BRO-6823). `moves` must come from the
 * job's own applyMoves(); a finding whose move would not clear it stays needed.
 * @param {object[]} findings scanOpeningDateContradictions().flagged
 * @param {Array<{show:{id:string}, openingDate:string}>} moves
 * @param {{firstSeen?: Object<string,string>, now?: number|string}} [opts] firstSeen is the
 *   previous run's map. A fix pending longer than PENDING_MAX_MS did not happen (the job
 *   failed, or another writer put the date back) and goes to a person.
 * @returns {{pending: object[], needsPerson: object[], firstSeen: Object<string,string>}}
 */
function splitPendingFixes(findings, moves, { firstSeen = {}, now = Date.now() } = {}) {
  const nowMs = +new Date(now);
  const seen = {};
  const byId = new Map((moves || []).map((m) => [m.show.id, m]));
  const pending = [];
  const needsPerson = [];
  for (const f of findings || []) {
    const m = byId.get(f.id);
    const clears = m && Date.parse(m.openingDate) - Date.parse(f.pressNight) <= 2 * DAY_MS;
    if (!clears) { needsPerson.push(f); continue; }
    const key = `${f.id}@${f.openingDate}`;
    seen[key] = (firstSeen && firstSeen[key]) || new Date(nowMs).toISOString();
    (nowMs - Date.parse(seen[key]) > PENDING_MAX_MS ? needsPerson : pending).push(f);
  }
  return { pending, needsPerson, firstSeen: seen };
}

module.exports = {
  planOpeningDateMove, splitPendingFixes, isMovableSource,
  MOVABLE_LISTING_SOURCES, PERSON_ONLY_SOURCES, MIN_EARLY_SHARE, MIN_CLUSTER_OUTLETS, MIN_CLUSTER_SHARE,
};
