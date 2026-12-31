'use strict';

/**
 * BRO-7894: the ONE decision "does a contentVerification.wrongProduction=true
 * verdict get promoted to the top-level wrongProduction flag?".
 *
 * rebuild-all-reviews.js used to spell this out inline at three sites (pre-pass,
 * upcoming-show pass, main loop) and the lifetime sweep
 * (opening-night-checks/cv-wrongproduction-unhandled.check.js) re-derived only
 * some of it. Each carve-out the rebuild gained (BRO-5805 own-cast evidence,
 * BRO-6716 venue/category, Balusters ensemble-advisory, BRO-4806 lanes) shipped
 * reviews the sweep still called "unhandled", so the daily health row
 * "cv-wrongproduction lifetime sweep" re-fired on every new such review and
 * workers hand-cleared them one at a time (BRO-5437, BRO-6459, BRO-6523,
 * BRO-7836). Both sides now call this function, so a new carve-out reaches
 * the sweep without anyone remembering to mirror it.
 *
 * Scope: the flag-level gates only. The callers keep their own confidence and
 * staleness pre-filters (the rebuild `continue`s on them; the sweep treats a
 * stale or low-confidence verdict as its own question).
 *
 * @param {object} data   review-text JSON
 * @param {object} show   shows.json entry (may be {})
 * @param {object} opts
 * @param {boolean} opts.cvLowButStrong  low-confidence verdict backed by a strong
 *        "different show" signal (Schmigadoon class): the content carve-outs
 *        (venue, advisory, own-cast) never apply to it.
 * @param {boolean} opts.laneHolds  laneBypasses(data, 'wrongProduction', show)
 * @returns {{promote: boolean, reason: string|null}} reason names the first
 *        gate that declined; null when promote is true or there is no verdict.
 */
function cvWrongProductionPromotion(data, show, opts = {}) {
  // Lazy: review-guards requires a large graph; keep this module cheap to load.
  const {
    shouldSkipWrongProductionAudit,
    hasHighConfidenceLlmScore,
    cvWrongProductionIsVenueCarveout,
  } = require('./review-guards');
  const { isWithinPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');
  const { ownShowTextEvidence } = require('./own-show-text-evidence');

  const cv = data && data.contentVerification;
  if (!cv || cv.wrongProduction !== true) return { promote: false, reason: null };
  if (data.wrongProduction === true) return { promote: false, reason: 'already-flagged' };
  const lowStrong = !!opts.cvLowButStrong;
  if (shouldSkipWrongProductionAudit(data)) return { promote: false, reason: 'skip-audit' };
  if (data.allowCrossMarket) return { promote: false, reason: 'allow-cross-market' };
  if (opts.laneHolds) return { promote: false, reason: 'lane' };
  // Order below matches the rebuild's stats chain precedence.
  if (cvWrongProductionIsVenueCarveout(cv, show, data.publishDate, lowStrong)) return { promote: false, reason: 'venue-carveout' };
  if (isWithinPriorRun(data.publishDate, show?.priorRuns)) return { promote: false, reason: 'prior-run' };
  if (isWithinTourLeg(data.publishDate, show?.tourLegs)) return { promote: false, reason: 'tour-leg' };
  // Balusters CLASS 1: medium-confidence CV vs a confident ensemble score = ensemble wins.
  if (!lowStrong && cv.confidence !== 'high' && hasHighConfidenceLlmScore(data)) return { promote: false, reason: 'cv-advisory' };
  // BRO-5805: the body names most of this show's listed cast.
  if (!lowStrong && ownShowTextEvidence(data.fullText, show).strong) return { promote: false, reason: 'own-cast-evidence' };
  // Last, so a carve-out with its own evidence about the production is the reason named (BRO-10375): the vote asks about
  // a row held only by this date waiver, and must not ask about one a lane, tour leg or earlier run already explains.
  if (data.allowEarlyDate) return { promote: false, reason: 'allow-early-date' };
  return { promote: true, reason: null };
}

// Decline reasons that mean "the rebuild looked at this verdict and deliberately
// shipped the review anyway because the production is vouched for" (the sweep
// counts these as handled). allow-early-date is NOT one: it waives a date guard
// and says nothing about which production a review covers. Every reason the
// function can return must sit in exactly one of these two sets (unit-tested).
const DELIBERATE_DECLINE_REASONS = new Set([
  'skip-audit', 'allow-cross-market', 'lane',
  'venue-carveout', 'prior-run', 'tour-leg', 'cv-advisory', 'own-cast-evidence',
]);
const NOT_HANDLED_REASONS = new Set(['already-flagged', 'allow-early-date']);
// A low-confidence verdict with explicit "different show" evidence (Schmigadoon)
// is set aside only by an operator decision about this production, never by a
// content carve-out (those do not apply to it anyway) or a date waiver.
const LOW_STRONG_HANDLED_REASONS = new Set(['skip-audit', 'allow-cross-market', 'lane', 'prior-run', 'tour-leg']);

module.exports = { cvWrongProductionPromotion, DELIBERATE_DECLINE_REASONS, NOT_HANDLED_REASONS, LOW_STRONG_HANDLED_REASONS };
