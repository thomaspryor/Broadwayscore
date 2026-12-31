'use strict';

/**
 * stale-automated-text-verdict.js — an automated TEXT-QUALITY verdict
 * (not_a_review / garbage_text / truncated_text, or the heuristic+llm
 * nonReviewFlag) judges the body that was on disk when it ran. When a later
 * fetch replaced that body with a complete article, the verdict describes text
 * that no longer exists, yet it keeps excluding the review: review-guards.js
 * returns 'rejectionReason' / nonReviewFlag regardless of textFetchedAt, and
 * the LLM scorer skips the file for the same reason, so nothing re-judges it.
 *
 * Found 2026-09-29: 56 files with >=1500-char fullText fetched AFTER an
 * ensemble-scoreability-check rejection or heuristic+llm nonReviewFlag, e.g.
 * a-time-to-kill-2013/nytimes--charles-isherwood.json (garbage_text on an
 * old paywall scrape, real Isherwood review on disk now). The writers that
 * put the new text in (recover-*-browser.js fs.writeFileSync,
 * collect-review-texts.js, llm-scoring saveReviewFile) do not all go through
 * safeWriteReview, so the fix is a corpus sweep on this predicate
 * (scripts/clear-stale-automated-text-verdicts.js), not a write hook.
 *
 * The clear does NOT assert the review is genuine. It moves the verdict aside
 * into a breadcrumb, parks every score computed from the OLD text (so nothing
 * publishes until the scorer re-judges the new body) and hands the file back
 * to the normal LLM scorer, which re-rejects it (with a fresh rejectedAt newer
 * than textFetchedAt, so this predicate stops matching — no loop) when the new
 * text is junk too.
 *
 * Deliberately NOT matched by the text-quality predicate:
 *   - wrong_production / wrong_show: a re-fetch of the same URL does not
 *     refute a verdict about WHICH production/show the article covers. (A
 *     wrong_production verdict issued WITHOUT the show's declared earlier
 *     runs/tour legs in the prompt IS re-checked, by the separate
 *     isPreContextWrongProduction predicate below, BRO-4391.)
 *   - human verdicts: manual-* / human-* / audit-* rejectedBy, isNotReview,
 *     isNonReview, humanReviewScore, manualContentTier, _locked, and
 *     contradicted-flag-basis.js's hasHumanAssertedFlag.
 *
 * Pure: no fs, no process.
 */

const { hasHumanAssertedFlag } = require('./contradicted-flag-basis');
const { isTimestampAfter } = require('./review-guards');
const { toDateMs } = require('./date-utils');
const { findMatchingPriorRun, isWithinTourLeg, isWithinOptOutPriorRun } = require('./wrong-production-autoclear');
const { clearWrongProductionFlags, clearHeldReason } = require('./wrong-production-clear');
const { setScoreSourcePreservingProvenance } = require('./score-source-provenance');

const TEXT_QUALITY_REASONS = new Set(['not_a_review', 'garbage_text', 'truncated_text']);
const AUTOMATED_REJECTERS = new Set(['ensemble-scoreability-check', 'news-article-heuristic-check', 'preopening-interview-signal']);
const ENSEMBLE_REJECTER = 'ensemble-scoreability-check';
const AUTOMATED_NONREVIEW_METHODS = new Set(['heuristic+llm']);
const COMPLETE_TEXT_MIN = 1500;
// Tiers that say the body on disk is not a real article, whatever its length.
const NON_COMPLETE_TIERS = new Set(['invalid', 'stub', 'excerpt']);

const REJECTION_FIELDS = ['rejectionReason', 'rejectedAt', 'rejectedBy', 'rejectionReasoning'];
const NONREVIEW_FIELDS = ['nonReviewFlag', 'nonReviewType', 'nonReviewEvidence', 'nonReviewFlaggedAt', 'nonReviewMethod'];
const RECHECK_RESCORE_REASON = 'wrong_production verdict predates declared runs/tour legs in the scoring prompt (re-check with runs context)';
const RESCORE_REASON = 'stale automated text verdict cleared (fullText re-fetched after rejection)';

// undefined/null rejectedBy is NOT automated: 451 corpus rejections carry a
// free-text reason with no rejectedBy, and those were written by hand.
function isAutomatedRejecter(rejectedBy) {
  if (typeof rejectedBy !== 'string') return false;
  return AUTOMATED_REJECTERS.has(rejectedBy) || rejectedBy.startsWith('blocked-url-');
}

// rejectedBy values a person (or an operator-run triage) wrote: manual-triage-bro-71,
// human-manual-cleanup, audit-unknown-outlets-triage, manual-contamination-triage, ...
function isHumanRejecter(rejectedBy) {
  return typeof rejectedBy === 'string' && /^(manual|human|audit)[-_]/i.test(rejectedBy);
}

function hasCompleteText(d) {
  if (typeof d.fullText !== 'string' || d.fullText.trim().length < COMPLETE_TEXT_MIN) return false;
  return !NON_COMPLETE_TIERS.has(d.contentTier);
}

function hasHumanVerdict(d) {
  if (d._locked) return true;
  if (d.humanReviewScore != null) return true;
  if (d.manualContentTier != null) return true;
  if (d.isNotReview === true) return true;
  // isNonReview is a separate exclusion this sweep does not clear; leaving the
  // file matched would requeue something that stays excluded (stuck flag).
  if (d.isNonReview === true) return true;
  if (hasHumanAssertedFlag(d)) return true;
  return false;
}

/**
 * True when the body on disk is byte-identical to the one the rejection was
 * stamped on (rescore-lifecycle's rejectedTextHash). A "refetch" that brought
 * back the same page is not new text, so the verdict stands. Without this a
 * pre-review listing page (Time Out London franz-marie, BRO-5166) was cleared
 * and re-rejected by the ensemble 14 times in 3 days, sitting in the T1/T2
 * silent-gap audit between rounds.
 */
function isRejectedTextUnchanged(d) {
  // Only the ensemble stamps rejectedTextHash (llm-scoring stampRejectedTextFingerprint),
  // and it is never nulled on clear, so a leftover hash must not freeze another
  // rejecter's verdict (preopening-interview-signal depends on dates, not text).
  if (!d || d.rejectedBy !== ENSEMBLE_REJECTER) return false;
  if (typeof d.rejectedTextHash !== 'string' || !d.rejectedTextHash) return false;
  return require('./rescore-lifecycle').rejectionTextFingerprint(d) === d.rejectedTextHash;
}

/**
 * Collector selection: hold a truncated file's "always retry" refetch while a
 * fresh ensemble text rejection stands. A listing page is permanently
 * 'truncated', so without this it was refetched every collector run; the push's
 * stale-checkout guard (restore-protected-fields.js) put the longer stored body
 * back, but the refetch had already cleared the verdict, so the ensemble
 * re-judged the same page (franz-and-marie: 14 rounds in 3 days, BRO-5166).
 * After the hold the page is refetched again, so a real review published later
 * at the same URL (Time Out reuses listing URLs) still lands.
 */
const REJECTED_REFETCH_HOLD_HOURS = 72;
function isRejectedRefetchOnHold(d, now = new Date()) {
  if (!isAutomatedTextRejection(d) || d.rejectedBy !== ENSEMBLE_REJECTER) return false;
  const at = Date.parse(d.rejectedAt || '');
  if (Number.isNaN(at)) return false;
  return now.getTime() - at < REJECTED_REFETCH_HOLD_HOURS * 3600000;
}

/**
 * Collector selection: an OLD page of an OLD show that we fetched in the last
 * 72h is not fetched again by an untargeted run. Pages settled as "not a
 * review" and permanently cut-off ones never satisfied the "already has good
 * text" skip, so every run re-downloaded them and asked the content check again
 * until one answer flipped: 24 fetches in a week for one real review, 4 or 5 a
 * day for a 1987 show's anniversary news item (BRO-10200).
 * Never held: a page dated in the last 14 days or undated, a show opened in the
 * last 14 days or with no opening date, a never-fetched url, a record someone
 * asked to re-scrape (needs-rescrape / needsRefetch), and `requested` (a run or
 * a stored-text trigger that wants this page on purpose).
 */
const SETTLED_AGE_MS = 14 * 24 * 3600000;
const NO_DAY = /^\s*(\d{4}([-/]\d{1,2})?|[a-z]+\.?,? \d{4})\s*$/i; // "2026-12" reads as Dec 1, so it cannot prove age
function isRecentRefetchOnHold(d, show, { requested = false, now = Date.now() } = {}) {
  if (requested || !d || !(d.fullText || d.wrongFullText)) return false;
  if (d.contentTier === 'needs-rescrape' || d.needsRefetch === true) return false;
  const settled = (v) => !NO_DAY.test(String(v)) && now - toDateMs(v) > SETTLED_AGE_MS; // unreadable date = NaN = not settled
  if (!settled(show && show.openingDate) || !settled(d.publishDate)) return false;
  const fetchedAge = now - toDateMs(d.textFetchedAt);
  return fetchedAge >= 0 && fetchedAge < REJECTED_REFETCH_HOLD_HOURS * 3600000;
}

/** An automated text-quality rejection (reason + rejecter), regardless of timing. */
function isAutomatedTextRejection(d) {
  return !!d && TEXT_QUALITY_REASONS.has(d.rejectionReason) && isAutomatedRejecter(d.rejectedBy);
}

/**
 * BRO-9024: a record whose url is itself a non-review page (a Ground News
 * /article/ aggregator repost, a listing page) keeps its automated
 * not_a_review verdict across refetches. A refetch re-reads the same page, so
 * "fresh body, void the verdict" only re-opens the record to scoring: 29
 * ground--unknown.json files were cleared, rescored (72) and paid-fetched again
 * after four ensemble not_a_review verdicts. listingPageUrlManualClear (a human
 * saying the url is a real review) lifts the hold.
 */
function isNonReviewUrlRecord(d) {
  if (!d || typeof d.url !== 'string' || d.listingPageUrlManualClear === true) return false;
  const reason = require('./non-review-url-patterns').listingPageUrlReason(d.url);
  // 'bare-host' (a homepage url) is exempt at ingest too (review-file-writer): the body may be a real review.
  return !!reason && reason !== 'bare-host';
}

/**
 * Which stale automated text verdicts the record carries.
 *
 * @param {object} d - review record
 * @returns {Array<'rejection'|'nonReview'>} empty when nothing is stale-and-clearable
 */
function staleAutomatedTextVerdicts(d) {
  if (!d || typeof d !== 'object') return [];
  if (!hasCompleteText(d) || !d.textFetchedAt) return [];
  if (hasHumanVerdict(d)) return [];
  if (isNonReviewUrlRecord(d)) return []; // BRO-9024
  // A live rejection we must NOT clear (wrong_production, a human's, a fresh
  // one) keeps the file excluded anyway; clearing a sibling nonReviewFlag
  // underneath it would only requeue a dead file. A null rejectionReason with
  // a leftover rejectedBy/rejectedAt (BRO-79 residue) is not a live verdict.
  const hasRejection = d.rejectionReason != null;
  const rejectionStale = hasRejection &&
    isAutomatedTextRejection(d) &&
    isTimestampAfter(d.textFetchedAt, d.rejectedAt) &&
    !isRejectedTextUnchanged(d);
  const nonReviewStale = d.nonReviewFlag === true &&
    AUTOMATED_NONREVIEW_METHODS.has(d.nonReviewMethod) &&
    isTimestampAfter(d.textFetchedAt, d.nonReviewFlaggedAt);
  if (hasRejection && !rejectionStale) return [];
  if (d.nonReviewFlag === true && !nonReviewStale) return [];
  const out = [];
  if (rejectionStale) out.push('rejection');
  if (nonReviewStale) out.push('nonReview');
  return out;
}

/** True iff the record carries at least one stale, clearable automated text verdict. */
function isStaleAutomatedTextVerdict(d) {
  return staleAutomatedTextVerdicts(d).length > 0;
}

// Score sources computed from the review's TEXT (LLM ensemble/anchored, the
// older keyword sentiment pass) — or unlabelled. These were scored on the body
// the stale verdict rejected, so they must not publish once the verdict goes.
// Anything else (guardian-api, *-svg-stars, *-star-rating, lbo-css-stars, ...)
// is an outlet's own rating and stays.
function isTextDerivedScoreSource(scoreSource) {
  if (scoreSource == null) return true;
  return /^(llm|ensemble|anchored-v6|sentiment|manual-cleared-haiku-fallback)/.test(String(scoreSource));
}

/**
 * Park every score computed from the old text (pattern: fix-garbage-scores.js
 * invalidateScore). llmScore / ensembleData / adjudicatedScore always go; a
 * text-derived assignedScore goes too, replaced by originalScoreNormalized
 * when the outlet published an explicit rating. Stamps the
 * staleTextVerdictScoreParked(+At) breadcrumb so safeWriteReview and the
 * push-review-texts restore honor the null instead of resurrecting the old
 * score from disk (review-write-guard.js CLEAR_BREADCRUMBS). Mutates.
 *
 * @returns {object|null} the parked values, or null when nothing was parked
 */
function parkTextDerivedScore(d, at) {
  const parked = {};
  for (const f of ['llmScore', 'ensembleData', 'adjudicatedScore']) {
    if (d[f] != null) { parked[f] = d[f]; d[f] = null; }
  }
  if (isTextDerivedScoreSource(d.scoreSource)) {
    // BRO-6053: a method label (llm-v6) may be hiding a page-parsed star; stamp that before the
    // label is parked, or the body-less gate reads the file as aggregator-relayed.
    setScoreSourcePreservingProvenance(d, d.scoreSource);
    for (const f of ['assignedScore', 'bucket', 'scoreSource']) {
      if (d[f] != null) { parked[f] = d[f]; d[f] = null; }
    }
    if (typeof d.originalScoreNormalized === 'number' && Number.isFinite(d.originalScoreNormalized)) {
      d.assignedScore = d.originalScoreNormalized;
      setScoreSourcePreservingProvenance(d, 'explicit-after-stale-verdict-clear');
    }
  }
  if (!Object.keys(parked).length) return null;
  d.staleTextVerdictScoreParked = true;
  d.staleTextVerdictScoreParkedAt = at;
  return parked;
}

function _clearInto(d, fields, prior) {
  for (const f of fields) {
    if (d[f] != null) prior[f] = d[f];
    d[f] = null;
  }
}

function _pushBreadcrumb(d, prior) {
  const history = Array.isArray(d.priorAutomatedTextVerdicts) ? d.priorAutomatedTextVerdicts : [];
  d.priorAutomatedTextVerdicts = [...history, prior];
}

function _markRescore(d, at) {
  // Lazy: rescore-flagging → is-scoreable → review-guards; keep this module's
  // load light for collect-review-texts.js.
  require('./rescore-flagging').markRescoreNeeded(d, RESCORE_REASON, at);
}

/**
 * Move the stale verdict(s) aside, null-assign the live fields (never
 * delete — push-review-texts' restore resurrects deleted fields) and park the
 * old-text score. Does NOT raise needsRescore — the sweep decides that after
 * checking isScoreable. Mutates.
 *
 * @param {object} d
 * @param {string} [now] - ISO timestamp (injectable for tests)
 * @returns {Array<string>} the kinds cleared ([] = no-op)
 */
function neutralizeStaleAutomatedTextVerdict(d, now) {
  const kinds = staleAutomatedTextVerdicts(d);
  if (!kinds.length) return kinds;
  const at = now || new Date().toISOString();
  const prior = { clearedAt: at, clearedBy: 'stale-automated-text-verdict', textFetchedAt: d.textFetchedAt };
  if (kinds.includes('rejection')) _clearInto(d, REJECTION_FIELDS, prior);
  if (kinds.includes('nonReview')) _clearInto(d, NONREVIEW_FIELDS, prior);
  const parked = parkTextDerivedScore(d, at);
  if (parked) prior.parkedScore = parked;
  _pushBreadcrumb(d, prior);
  return kinds;
}

/**
 * BRO-8097: an ensemble not_a_review rejection written on a teaser (body under THIN_BODY_CHARS) for a file an
 * aggregator lists or whose URL is a review page. Real second reviews were hidden this way (Waverly Gallery NY
 * Post, Red TheaterMania). One re-judge per file: the breadcrumb clearedBy retires the predicate, and the
 * writer guard (shouldSuppressThinTextNotAReview) stops a re-rejection on the same thin body.
 */
const THIN_CLEARED_BY = 'thin-text-not-a-review';
function isThinTextNotAReview(d) {
  const { isThinBody, hasListingOrReviewUrlEvidence } = require('./excerpt-wrongshow-guard');
  if (!d || typeof d !== 'object') return false;
  if (d.rejectionReason !== 'not_a_review' || d.rejectedBy !== ENSEMBLE_REJECTER) return false;
  if (d.duplicateOf || d.wrongShow === true || hasHumanVerdict(d)) return false;
  if (isNonReviewUrlRecord(d)) return false; // BRO-9024
  if (!isThinBody(d) || !hasListingOrReviewUrlEvidence(d)) return false;
  const history = Array.isArray(d.priorAutomatedTextVerdicts) ? d.priorAutomatedTextVerdicts : [];
  return !history.some((h) => h && h.clearedBy === THIN_CLEARED_BY);
}

/** Clear the thin-text verdict + park the teaser-derived score. Does NOT raise needsRescore. Mutates. */
function neutralizeThinTextNotAReview(d, now) {
  if (!isThinTextNotAReview(d)) return false;
  const at = now || new Date().toISOString();
  const prior = { clearedAt: at, clearedBy: THIN_CLEARED_BY, textFetchedAt: d.textFetchedAt || null };
  _clearInto(d, REJECTION_FIELDS, prior);
  if (d.promptVersion != null) { prior.promptVersion = d.promptVersion; d.promptVersion = null; }
  const parked = parkTextDerivedScore(d, at);
  if (parked) prior.parkedScore = parked;
  _pushBreadcrumb(d, prior);
  return true;
}

/**
 * BRO-4391: an automated wrong_production rejection on a review dated inside
 * one of the show's DECLARED priorRuns/tourLegs windows, never re-judged with
 * that runs context. The ensemble rejected these (The Car Man at Curve
 * Leicester, 2026-08-03) before tourLegs reached the prompt (BRO-4154/4148) or
 * before the priorRuns were declared; audit-autoclear-vs-ensemble then restored
 * wrongProduction from the "unanimous" pre-context verdict, so a real review
 * stayed excluded forever. One re-check per file: productionVerdictRecheckedAt
 * (PROTECTED_FIELDS) retires the predicate, and a re-rejection WITH context
 * stands.
 *
 * @param {object} d - review record
 * @param {object} show - shows.json entry (priorRuns / tourLegs)
 */
function isPreContextWrongProduction(d, show) {
  if (!d || !show || typeof d !== 'object') return false;
  if (d.rejectionReason !== 'wrong_production' || d.rejectedBy !== 'ensemble-scoreability-check') return false;
  if (d.productionVerdictRecheckedAt) return false;
  if (!d.publishDate) return false;
  // A body too short to judge cannot be re-scored into a different verdict.
  if (typeof d.fullText !== 'string' || d.fullText.trim().length < COMPLETE_TEXT_MIN) return false;
  if (hasHumanVerdict(d)) return false;
  if (d.wrongProductionManualClear === true || d.wrongProductionOverride === true ||
      d.humanReviewedWrongProduction != null || d.wrongShow === true || d.duplicateOf) return false;
  if (isWithinOptOutPriorRun(d.publishDate, show.priorRuns)) return false; // BRO-5724
  return !!findMatchingPriorRun(d.publishDate, show.priorRuns) || isWithinTourLeg(d.publishDate, show.tourLegs);
}

/**
 * Clear a pre-context wrong_production verdict + flag, park the score from
 * that verdict, stamp productionVerdictRecheckedAt, breadcrumb it. Does NOT
 * raise needsRescore (the sweep checks isScoreable first). Mutates.
 *
 * @returns {boolean} true when cleared
 */
function neutralizePreContextWrongProduction(d, show, now) {
  if (!isPreContextWrongProduction(d, show)) return false;
  if (clearHeldReason(d)) return false; // BRO-9093: approved fix / _locked
  const at = now || new Date().toISOString();
  const prior = {
    clearedAt: at, clearedBy: 'pre-context-wrong-production-recheck', textFetchedAt: d.textFetchedAt,
    wrongProduction: d.wrongProduction ?? null, rejectionAgreeCount: d.rejectionAgreeCount ?? null,
  };
  _clearInto(d, REJECTION_FIELDS, prior);
  if (d.promptVersion != null) { prior.promptVersion = d.promptVersion; d.promptVersion = null; }
  // noOverrideStamp: this is a re-judge request, not a human "genuine" verdict;
  // wrongProductionOverride would exempt the file from every later guard.
  clearWrongProductionFlags(d, { source: 'pre-context-wrong-production-recheck', reason: 'ensemble wrong_production verdict predates declared runs/tour legs (BRO-4391)', noOverrideStamp: true });
  delete d.wrongProductionRestoredNote;
  const parked = parkTextDerivedScore(d, at);
  if (parked) prior.parkedScore = parked;
  d.productionVerdictRecheckedAt = at;
  _pushBreadcrumb(d, prior);
  return true;
}

/**
 * collect-review-texts.js re-fetch path: the file just got a fresh body, so an
 * automated text-quality rejection of the OLD body is void. Clears it, parks
 * the old-text score and requeues the file. Leaves wrong_production /
 * wrong_show, human rejections and rejections with no rejectedBy untouched.
 * Mutates.
 *
 * @returns {boolean} true when a rejection was cleared
 */
function clearAutomatedTextRejectionOnRefetch(d, now) {
  if (!d || !isAutomatedTextRejection(d) || hasHumanVerdict(d) || isRejectedTextUnchanged(d)) return false;
  if (isNonReviewUrlRecord(d)) return false; // BRO-9024
  const at = now || new Date().toISOString();
  const prior = { clearedAt: at, clearedBy: 'collect-review-texts-refetch' };
  _clearInto(d, REJECTION_FIELDS, prior);
  if (d.promptVersion != null) { prior.promptVersion = d.promptVersion; d.promptVersion = null; }
  const parked = parkTextDerivedScore(d, at);
  if (parked) prior.parkedScore = parked;
  _pushBreadcrumb(d, prior);
  _markRescore(d, at);
  return true;
}

/**
 * BRO-6747: the body itself was just REPLACED (a clean fetch over a page-dump
 * body), so any automated rejection of the old body is void, including the
 * ensemble residue that carries rejectedBy/rejectedAt/rejectionReasoning with a
 * null rejectionReason (the WhatsOnStage consent-banner case), which the
 * reason-gated predicates above never match. Unlike the refetch sweep this does
 * not need the text-fingerprint test: the caller knows the text changed.
 * wrong_production / wrong_show and every human verdict are left alone.
 * clearedBy labels the breadcrumb (BRO-6716 passes 'wrong-body-replacement',
 * with allowCvNonReview so a CV-promoted isNonReview flag does not block it).
 * Mutates.
 *
 * @returns {boolean} true when a rejection was cleared
 */
function voidRejectionOnBodyReplacement(d, now, clearedBy = 'junk-body-replacement', { allowCvNonReview = false } = {}) {
  if (!d || typeof d !== 'object') return false;
  // BRO-6716: a wrong-article swap replaces the very text an automated
  // isNonReview verdict (model-classified, never manualNonReviewSet) judged,
  // so that flag is not a human verdict here.
  const cvNonReview = allowCvNonReview && d.isNonReview === true && d.manualNonReviewSet !== true;
  if (hasHumanVerdict(cvNonReview ? { ...d, isNonReview: false } : d)) return false;
  const at = now || new Date().toISOString();
  const prior = { clearedAt: at, clearedBy };
  let touched = false;
  // BRO-9024: on a non-review url the url, not the body, made it a non-review; keep the verdict (score parking still runs).
  const rejectionVoid = !isNonReviewUrlRecord(d) && isAutomatedRejecter(d.rejectedBy)
    && (d.rejectionReason == null || TEXT_QUALITY_REASONS.has(d.rejectionReason));
  if (rejectionVoid) {
    _clearInto(d, REJECTION_FIELDS, prior);
    if (d.rejectedTextHash != null) { prior.rejectedTextHash = d.rejectedTextHash; d.rejectedTextHash = null; }
    if (d.promptVersion != null) { prior.promptVersion = d.promptVersion; d.promptVersion = null; }
    touched = true;
  }
  // A score computed from the junk body is stale even when nobody rejected it.
  const parked = parkTextDerivedScore(d, at);
  if (parked) { prior.parkedScore = parked; touched = true; }
  if (!touched) return false;
  _pushBreadcrumb(d, prior);
  // Only a scoreable file may carry the flag (rescore-flagging invariant).
  if (require('./is-scoreable').isScoreable(d)) _markRescore(d, at);
  return true;
}

module.exports = {
  isNonReviewUrlRecord,
  isThinTextNotAReview,
  neutralizeThinTextNotAReview,
  THIN_CLEARED_BY,
  voidRejectionOnBodyReplacement,
  isHumanRejecter,
  isAutomatedRejecter,
  isAutomatedTextRejection,
  isStaleAutomatedTextVerdict,
  staleAutomatedTextVerdicts,
  neutralizeStaleAutomatedTextVerdict,
  clearAutomatedTextRejectionOnRefetch,
  isRejectedTextUnchanged,
  isRejectedRefetchOnHold,
  isRecentRefetchOnHold,
  REJECTED_REFETCH_HOLD_HOURS,
  isPreContextWrongProduction,
  neutralizePreContextWrongProduction,
  parkTextDerivedScore,
  isTextDerivedScoreSource,
  TEXT_QUALITY_REASONS,
  COMPLETE_TEXT_MIN,
  RESCORE_REASON,
  RECHECK_RESCORE_REASON,
};
