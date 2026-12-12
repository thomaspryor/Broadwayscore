'use strict';
const { outletDisplayName } = require('../outlet-display-name'); // BRO-8852: not review-completeness (its rebuild require drags data/ into the detect route)
/**
 * Trust model for the opening-night lane's review files (BRO-4782, epic BRO-4210; design:
 * docs/opening-night-autonomy-review-2026-09-28.md section 6, "Trust model for the night").
 *
 * Why it exists: on an opening night the corpus guards (wrong-production classifier, non-review classifier,
 * headline backstop, scraper-garbage reject, tour and cross-market guard, roundup-URL swap) hid correct reviews
 * 12+ times, because each one is tuned for the slow, noisy, whole-corpus pipeline. A URL that an aggregator
 * cites for THIS show on THIS night, or that appears on an outlet's own index dated opening night +/- 1 day, is
 * already production-verified by a source the guards cannot beat. Those reviews carry provenance and a
 * `productionVerified: "aggregator"` stamp, and the guards stand down for them (and only for them).
 *
 * This module is the contract and nothing else: pure functions, no I/O, no guard code touched. Wiring each
 * guard to call laneBypasses() is separate work (it edits the write guard, the rebuild inclusion path and the
 * classifiers, and the inclusion edits need scoring-delta checks), tracked as its own cards.
 *
 * Deliberately narrow: a review is a lane review only when BOTH the provenance block and the stamp are present
 * and well formed. A half-stamped file is an ordinary review and every guard applies to it.
 */
const { generateReviewFilename } = require('../review-normalization');
const { versionedReviewFilename, normalizeReviewUrl } = require('../ingest-collision');
const { THUMB_SCORES, starsToNumeric } = require('../score-extractors');
const { EXCERPT_FIELDS } = require('../excerpt-fields');

const PROVENANCE_KEY = 'openingNightLane';
const PRODUCTION_VERIFIED = 'aggregator';
// 'manual' (BRO-7741): a URL a person put in the lane's manual inbox (manual-inbox.js). It publishes through the lane
// like any lane row, but laneBypasses() never stands a guard down for it: a person's link is not an aggregator's
// production check, so the rebuild judges it exactly as it judges an ingest-urls row.
const MANUAL_SOURCE = 'manual';
const SOURCES = Object.freeze(['aggregator', 'outlet-index', MANUAL_SOURCE]);
// The guards that stand down for a lane review. laneBypasses() refuses any other name so a typo can never
// silently read as "not bypassed" or, worse, widen the bypass.
const LANE_BYPASSED_GUARDS = Object.freeze([
  'wrongProduction', 'nonReview', 'headlineBackstop', 'scraperGarbage', 'tourCrossMarket', 'roundupUrlSwap',
]);
const DAY_MS = 86400000;
// Below this many characters of article text a review counts as paywalled for scoring (a thumb or stars and an
// excerpt are all that exist); it is written and queued for re-collection, never rejected.
const MIN_FULL_TEXT_CHARS = 200;

const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const isIso = (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v));

/** The provenance block written into a lane review. Throws on anything that would make it ambiguous. */
function buildLaneProvenance({ show, night, source, seenAt } = {}) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(show || ''))) throw new Error(`lane provenance: bad show id "${show}"`);
  if (!isDay(night)) throw new Error(`lane provenance: bad night "${night}" (want YYYY-MM-DD)`);
  if (!SOURCES.includes(source)) throw new Error(`lane provenance: source must be one of ${SOURCES.join(', ')}, got "${source}"`);
  if (!isIso(seenAt)) throw new Error(`lane provenance: bad seenAt "${seenAt}"`);
  return { show, night, source, seenAt: new Date(seenAt).toISOString() };
}

// seenAt must fall close to the night it claims: from a day before to a few days after. A stamp saying night
// 2026-10-18 seen in 1999 is junk, not provenance.
const SEEN_BEFORE_DAYS = 1;
const SEEN_AFTER_DAYS = 3;

/**
 * True only for a review carrying a well-formed provenance block AND the aggregator production stamp, for the show
 * (manual-inbox rows carry the stamp too, so the lane can publish them; guards use isAggregatorVerifiedLaneReview)
 * the file belongs to (showId is required: a file with no showId cannot prove the stamp is for it).
 * The show context is optional but guard-wiring callers should always pass it. The stamped night must
 * match its effective press night, including a validated later embargo; production dates stay unchanged.
 *
 * Nothing here can prove the stamp was written by the lane (that is the write side's job: only the lane writer may
 * emit productionVerified:"aggregator" or the provenance block, and every other writer must strip them). This
 * function makes a forged or copied stamp as hard to pass as a pure check can.
 */
function isLaneReview(review, ctx = {}) {
  if (!review || typeof review !== 'object') return false;
  if (review.laneRevoked === true) return false; // BRO-4807: a human or audit revoked the stamp; every guard applies again
  if (review.productionVerified !== PRODUCTION_VERIFIED) return false;
  const p = review[PROVENANCE_KEY];
  if (!p || typeof p !== 'object') return false;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(p.show || '')) || !isDay(p.night) || !SOURCES.includes(p.source) || !isIso(p.seenAt)) return false;
  if (!review.showId || review.showId !== p.show) return false;
  const nightMs = Date.parse(`${p.night}T00:00:00Z`);
  const seenMs = Date.parse(p.seenAt);
  if (seenMs < nightMs - SEEN_BEFORE_DAYS * DAY_MS || seenMs >= nightMs + (SEEN_AFTER_DAYS + 1) * DAY_MS) return false;
  const night = ctx.reviewEmbargoAt == null ? ctx.openingDate : require('../press-night-embargo').pressNightDate(ctx);
  if (night != null && String(night).slice(0, 10) !== p.night) return false;
  return true;
}

/** How the lane found a review ('aggregator' | 'outlet-index'), or null when it is not a lane review. The rebuild
 * stamps this on reviews.json rows as `laneSource` (BRO-6623), since it drops the provenance block itself. */
function laneRowSource(review, ctx = {}) {
  return isLaneReview(review, ctx) ? review[PROVENANCE_KEY].source : null;
}

/** Whether `guard` must stand down for `review`. Unknown guard names throw. `ctx` is forwarded to isLaneReview. */
function laneBypasses(review, guard, ctx = {}) {
  if (!LANE_BYPASSED_GUARDS.includes(guard)) {
    throw new Error(`laneBypasses: unknown guard "${guard}" (known: ${LANE_BYPASSED_GUARDS.join(', ')})`);
  }
  // BRO-7593: the publisher's own "not a review" label (Guardian tone/features) is not the classifier verdict the
  // lane stands down for: Two Girls 2026 entered through a BWW roundup and was a Guardian feature.
  if (guard === 'nonReview' && require('../guardian-publication').isPublisherTaggedNonReview(review)) return false;
  return isAggregatorVerifiedLaneReview(review, ctx);
}

/**
 * A lane review whose show match came from an aggregator or the outlet's own index: the evidence the guards stand
 * down for. A manual-inbox row (BRO-7741) is a lane row for publishing (isLaneReview) but a person picked its URL, so
 * no guard trusts it. Every guard stand-down outside the lane's own publish path uses this, never isLaneReview.
 */
function isAggregatorVerifiedLaneReview(review, ctx = {}) {
  if (review && review[PROVENANCE_KEY] && review[PROVENANCE_KEY].source === MANUAL_SOURCE) return false;
  return isLaneReview(review, ctx);
}

const DEFAULT_TIME_ZONE = 'America/New_York';

/**
 * The calendar date (YYYY-MM-DD) a publish date falls on in `timeZone`. A date-only string IS that calendar date.
 * A date-time must carry a zone or offset: one without is parsed in the SERVER's zone, which makes the answer depend
 * on where the lane happens to run, so it is refused (null).
 */
function calendarDateIn(publishDate, timeZone = DEFAULT_TIME_ZONE) {
  const fmt = (t) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
  // A Date object is one unambiguous instant (the shared feed parser returns pubDate as a Date).
  if (publishDate instanceof Date) return Number.isNaN(publishDate.getTime()) ? null : fmt(publishDate.getTime());
  const raw = String(publishDate || '').trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return isDay(raw) ? raw : null;
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(raw)) return null;
  const t = Date.parse(raw);
  if (Number.isNaN(t)) return null;
  // BRO-7890: one rule with the rebuild (date-utils.normalizeDate via local-date.js): an explicit local offset keeps
  // its written day and exactly 00:00:00 UTC is a date-only value, else a lane-published day flips on the next rebuild.
  const { publishedStampToLocalDate } = require('../local-date');
  const local = publishedStampToLocalDate(raw, null, { tz: timeZone });
  return local && isDay(local) ? local : fmt(t);
}

/**
 * Should the lane take this candidate at all? Aggregator-cited URLs are admitted without a date check (the aggregator
 * already tied them to the show); an outlet-index find needs a publish date within opening night +/- 1 CALENDAR day
 * in the market's time zone (America/New_York for Broadway and Off-Broadway, Europe/London for the West End).
 * @returns {{admit: boolean, reason: string}}
 */
function admitLaneCandidate({ source, aggregatorCited = false, publishDate = null, night, timeZone = DEFAULT_TIME_ZONE, force = false } = {}) {
  if (!isDay(night)) throw new Error(`admitLaneCandidate: bad night "${night}"`);
  if (source === 'aggregator') {
    return aggregatorCited === true ? { admit: true, reason: 'aggregator-cited' } : { admit: false, reason: 'not-cited-by-an-aggregator' };
  }
  if (source === 'outlet-index') {
    const date = calendarDateIn(publishDate, timeZone);
    if (!date) return { admit: false, reason: 'no-publish-date' };
    const day = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${night}T00:00:00Z`)) / DAY_MS);
    return day >= -1 && day <= 1 ? { admit: true, reason: 'outlet-index-on-night' } : { admit: false, reason: 'outside-night-window' };
  }
  // BRO-7741: a person vouched for the show; the date still has to be tonight's (+/- 1 day) unless they forced it.
  // An undated page is admitted: the lane stamps the inbox entry's day as a provisional date (manualFallbackDate).
  if (source === MANUAL_SOURCE) {
    if (force === true || publishDate == null || publishDate === '') return { admit: true, reason: 'manual-inbox' };
    const date = calendarDateIn(publishDate, timeZone);
    if (!date) return { admit: true, reason: 'manual-inbox' };
    const day = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${night}T00:00:00Z`)) / DAY_MS);
    return day >= -1 && day <= 1 ? { admit: true, reason: 'manual-inbox' } : { admit: false, reason: `manual-outside-night-window (${date})` };
  }
  return { admit: false, reason: 'unknown-source' };
}

/**
 * The provisional date for a roundup-cited review whose own page carries none (Cititour's never does): the roundup's
 * calendar date, marked dateSource 'roundup-article' exactly as the regular pipeline stamps it (publish-date-provenance.js
 * roundupEntryDateFields), so the next text fetch replaces it with a page date. Only when the roundup is dated within one
 * day of the night (a stale or other-production roundup gives nothing). Never from the opening date.
 * @returns {{publishDate: string, dateSource: 'roundup-article'}|null}
 */
function roundupFallbackDate({ aggregatorDate, night } = {}) {
  if (!isDay(night) || !isDay(aggregatorDate)) return null;
  const day = Math.round((Date.parse(`${aggregatorDate}T00:00:00Z`) - Date.parse(`${night}T00:00:00Z`)) / DAY_MS);
  return Math.abs(day) <= 1 ? { publishDate: aggregatorDate, dateSource: 'roundup-article' } : null;
}

/**
 * BRO-8910: the provisional roundup date for an UNDATED review of a show with an earlier run (transfer or revival).
 * Galileo (2026-12-06): Cititour's review carries no date; the fallback above is off for such shows because the roundup
 * also cites the earlier run's reviews, so it waited hours until a person added it by hand. Accept only with positive
 * evidence the review is about THIS production:
 *   1. the roundup is dated on or one day after the night (roundupFallbackDate, never before: a roundup dated before the
 *      night is the earlier run's or a preview roundup),
 *   2. the URL is not one of the earlier run's known reviews (absence is not proof, so this is only a veto), and
 *   3. the page text names tonight's theatre, or says it is the Broadway opening.
 * An earlier-run theatre named without tonight's is contradictory evidence. Critic names are never used: a critic may
 * review both runs.
 * @returns {{action:'accept', fields:{publishDate:string,dateSource:'roundup-article'}, evidence:string[]}
 *         | {action:'reject', alert:false, reason:string}
 *         | {action:'hold', alert:true, reason:string}}
 */
function earlierRunUndatedVerdict({ show = {}, night, aggregatorDate, url, fullText, priorRunUrls = [], priorRunVenues = [] } = {}) {
  const fold = (t) => ' ' + String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&amp;/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
  const core = (v) => fold(v).replace(/ (theatre|theater|playhouse|hall|center|centre) /g, ' ').trim();
  const canon = (u) => String(u || '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/#.*$/, '').replace(/[?&]utm_[^&]*/g, '').replace(/\?$/, '').replace(/\/+$/, '');
  const prior = new Set((priorRunUrls instanceof Set ? [...priorRunUrls] : priorRunUrls || []).map(canon).filter(Boolean));
  if (url && prior.has(canon(url))) return { action: 'reject', alert: false, reason: 'url is one of the earlier run\'s known reviews' };
  const fb = roundupFallbackDate({ aggregatorDate, night });
  if (!fb) return { action: 'hold', alert: true, reason: 'the roundup carries no date within a day of the night' };
  if (aggregatorDate < night) return { action: 'hold', alert: true, reason: 'the roundup is dated before the night (an earlier run\'s or preview roundup)' };
  const text = fold(fullText);
  const venueCore = core(show.venue);
  const namesTonight = venueCore.length >= 4 && text.includes(` ${venueCore} `);
  const opening = /\b(opens? on broadway|broadway (opening|debut|premiere))\b/.test(text);
  const earlierVenues = [...priorRunVenues, ...((Array.isArray(show.priorRuns) ? show.priorRuns : []).map((r) => r && r.venue))].map(core).filter((v) => v.length >= 4 && v !== venueCore);
  const namesEarlier = earlierVenues.some((v) => text.includes(` ${v} `));
  if (namesEarlier) return { action: 'hold', alert: true, reason: namesTonight ? 'the page names both the earlier run\'s theatre and tonight\'s' : 'the page names the earlier run\'s theatre and not tonight\'s' };
  if (!namesTonight && !opening) return { action: 'hold', alert: true, reason: 'the page does not name tonight\'s theatre or the Broadway opening' };
  return { action: 'accept', fields: fb, evidence: ['roundup-dated-on-night', 'url-not-in-earlier-run', namesTonight ? 'page-names-tonights-theatre' : 'page-names-broadway-opening'] };
}

/**
 * The file a lane review is written to. Never the plain `outlet--critic.json` slot (that file may be an older,
 * flagged review of another production): a slot collision creates a NEW file keyed by outlet + critic + night.
 * Re-running for the same URL reuses its file (idempotent); a different URL on the same name gets a URL-hash suffix.
 * @param {Map<string,string>|Object} existing filename -> review url for the show's directory
 * @returns {{filename: string, reuse: boolean}}
 */
function laneReviewFilename({ outletId, criticName, night, url, existing = new Map() } = {}) {
  if (!isDay(night)) throw new Error(`laneReviewFilename: bad night "${night}"`);
  if (!url) throw new Error('laneReviewFilename: url is required');
  const map = existing instanceof Map ? existing : new Map(Object.entries(existing || {}));
  // Values may be the review url or a record carrying one.
  const urlOf = (v) => (typeof v === 'string' ? v : (v && typeof v.url === 'string' ? v.url : null));
  const sameUrl = (v) => { const u = urlOf(v); return !!u && normalizeReviewUrl(u) === normalizeReviewUrl(url); };
  const base = generateReviewFilename(outletId, criticName || 'unknown').replace(/\.json$/, '');
  const filename = `${base}--on-${night}.json`;
  if (!map.has(filename)) return { filename, reuse: false };
  if (sameUrl(map.get(filename))) return { filename, reuse: true };
  // The base slot holds a different review: this URL gets its own URL-hash file, and a re-run finds that file again.
  const versioned = versionedReviewFilename(filename, url);
  if (map.has(versioned) && sameUrl(map.get(versioned))) return { filename: versioned, reuse: true };
  return { filename: versioned, reuse: false };
}

/**
 * A score for a review whose text could not be fetched (paywalled T1): the aggregator's thumb or stars, at low
 * confidence, queued for re-collection. Never a rejection. Returns null when the aggregator gave neither.
 */
function paywallFallbackScore({ thumb, stars } = {}) {
  if (thumb != null && Object.prototype.hasOwnProperty.call(THUMB_SCORES, thumb)) {
    return { assignedScore: THUMB_SCORES[thumb], scoreSource: 'lane-aggregator-thumb' };
  }
  // A number or a numeric string only: Number('') and Number(false) are 0 and would publish a 0 for a blank field.
  // 0 stars means unrated, not a score.
  const isNum = typeof stars === 'number' || (typeof stars === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(stars));
  const n = isNum ? Number(stars) : NaN;
  if (Number.isFinite(n) && n > 0 && n <= 5) {
    return { assignedScore: starsToNumeric(n, 5), scoreSource: 'lane-aggregator-stars' };
  }
  return null;
}

/**
 * Assemble the review record the lane writes. Text-bearing reviews carry no score here (the inline scorer sets it);
 * a paywalled one gets the aggregator fallback score at low confidence and needsRecollection.
 */
function buildLaneReview({
  showId, night, source, seenAt, outletId, outlet, criticName, url, publishDate = null, fullText = '',
  aggregator = {}, excerpts = {}, bylineConflict = null,
} = {}) {
  if (!url) throw new Error('buildLaneReview: url is required');
  if (!outletId) throw new Error('buildLaneReview: outletId is required');
  const provenance = buildLaneProvenance({ show: showId, night, source, seenAt });
  const text = typeof fullText === 'string' ? fullText.trim() : '';
  const review = {
    // BRO-7196: the registry's display name, never the raw id (Wanted showed "chicagotribune" on its cards).
    showId, outletId, outlet: outletDisplayName(outletId) || outlet || outletId, criticName: criticName || null, url, publishDate,
    fullText: text, source: 'opening-night-lane',
    [PROVENANCE_KEY]: provenance, productionVerified: PRODUCTION_VERIFIED,
  };
  // BRO-7780: the page's structured author is not the byline it prints (the regular pipeline's field, BRO-7745).
  if (bylineConflict && bylineConflict.structured && bylineConflict.visible) review.bylineConflict = { structured: String(bylineConflict.structured), visible: String(bylineConflict.visible) };
  if (aggregator.excerpt) review.showScoreExcerpt = String(aggregator.excerpt);
  // The aggregator verdicts the scorer was shown as context (BRO-9088), kept on the row as the regular pipeline keeps them
  // (scrape-bww-reviews.js bwwThumb, re-extract-aggregator-reviews.js dtliThumb), so a score can be audited later.
  for (const f of ['bwwThumb', 'dtliThumb']) {
    const v = typeof aggregator[f] === 'string' ? aggregator[f].trim() : '';
    if (v) review[f] = v.charAt(0).toUpperCase() + v.slice(1).toLowerCase();
  }
  // Each aggregator's quote in its own review-file field (bwwExcerpt, dtliExcerpt ...): what the scorer reads for a
  // paywalled review, and what the regular pipeline keeps for one.
  for (const [field, text] of Object.entries(excerpts || {})) if (EXCERPT_FIELDS.includes(field) && text) review[field] = String(text);
  if (text.length >= MIN_FULL_TEXT_CHARS) {
    review.isFullReview = true;
    review.needsRecollection = false;
    return review;
  }
  review.isFullReview = false;
  review.needsRecollection = true;
  review.textStatus = 'paywalled-awaiting-recollection';
  const fallback = paywallFallbackScore(aggregator);
  if (fallback) {
    review.assignedScore = fallback.assignedScore;
    review.scoreSource = fallback.scoreSource;
    review.scoreConfidence = 'low';
  }
  return review;
}

module.exports = {
  PROVENANCE_KEY, PRODUCTION_VERIFIED, SOURCES, MANUAL_SOURCE, LANE_BYPASSED_GUARDS, MIN_FULL_TEXT_CHARS, SEEN_BEFORE_DAYS, SEEN_AFTER_DAYS,
  buildLaneProvenance, isLaneReview, isAggregatorVerifiedLaneReview, laneRowSource, laneBypasses, calendarDateIn, admitLaneCandidate, roundupFallbackDate, earlierRunUndatedVerdict, laneReviewFilename, paywallFallbackScore, buildLaneReview,
};
