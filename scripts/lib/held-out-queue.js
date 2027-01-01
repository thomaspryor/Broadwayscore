'use strict';
/**
 * Held-out review queue (BRO-7999 R3).
 *
 * R0 measured it: a fresh random sample of reviews held off the site by an
 * automated rule found real reviews under cvWrongArticleHighConfidence (3 of 6),
 * wrongShow (1 of 6) and the nonReview classifier (two false positives, "died
 * aged" obituary and "first look at" preview patterns). This module picks the
 * held-out files worth a second look (since BRO-9281 a model vote, never a person): held by one of those rules, no human
 * ever ruled on them, and the stored text looks like a finished review of this
 * show (content tier complete, names the show's cast, carries a score), on a
 * show that opened recently.
 *
 * Pure (CLAUDE.md §15): the CLI walks the corpus and passes records in. Rows
 * carry ids, file names, rule names and counts only. Never review text.
 */

const QUEUE_RULES = Object.freeze([
  'cvWrongArticleHighConfidence', 'wrongShow', 'wrongProduction', 'nonReview', 'rejectionReason',
]);
// wrongAttribution is left out on purpose: R4/R5 cover it.

// Fields a person sets when they rule on a flag.
const HUMAN_MARKERS = Object.freeze([
  'wrongProductionManualClear', 'wrongShowManualClear', 'wrongProductionOverride', 'allowCrossMarket', 'allowEarlyDate', 'nonReviewManualClear', 'wrongArticleManualClear', 'isNotReviewManualClear', 'heldOutFlagStands',
]);
// Reason fields where a leading "manual" records a human verdict.
const HUMAN_REASON_FIELDS = Object.freeze(['rejectionReasoning', 'isNonReviewReason', 'wrongProductionReason', 'wrongShowReason']);

function humanRuled(data) {
  if (!data || typeof data !== 'object') return false;
  if (HUMAN_MARKERS.some((f) => data[f] === true) || data.humanReviewedWrongArticle === false) return true;
  return HUMAN_REASON_FIELDS.some((f) => typeof data[f] === 'string' && /^\s*manual/i.test(data[f]));
}

function hasScore(data) {
  for (const k of ['humanReviewScore', 'assignedScore', 'score', 'originalScore']) {
    const v = data[k];
    if (v !== undefined && v !== null && v !== '') return true;
  }
  const llm = data.llmScore;
  if (llm && typeof llm === 'object' && llm.score !== null && llm.score !== '' && Number.isFinite(Number(llm.score))) return true;
  return typeof llm === 'number' && Number.isFinite(llm);
}

const DAY_MS = 86400000;
/** Every hidden review with a stored text was read by two companies' models on this day (BRO-10370). */
const HIDDEN_READ_IN_FULL_AT = Date.parse('2027-01-01T00:00:00Z');
/**
 * The review's date falls inside the run, up to two weeks after the last performance. Nobody reviews a run before its
 * first performance (an earlier date is a tour stop or a reprint), so two weeks of lead apply only when just the opening
 * is known and previews went unrecorded.
 */
function datedInRun(data, show) {
  const { toDateMs } = require('./date-utils');
  const day = toDateMs(data.publishDate);
  const preview = toDateMs(show.previewsStartDate);
  const from = preview || toDateMs(show.openingDate) - 14 * DAY_MS;
  const to = toDateMs(show.closingDate);
  return !!day && Number.isFinite(from) && day >= from && (!to || day <= to + 14 * DAY_MS);
}

/**
 * The tier the text would have without its wrong-production / wrong-show flag. The classifier files every flagged review
 * as 'invalid', so a flag used to remove the very signal that would have sent it to the vote (BRO-10427). A flagged
 * review dated outside this run keeps its tier: the same cast in a tryout, a return or a film is rightly held.
 */
function tierBeforeFlag(data, show) {
  if (data.contentTier !== 'invalid' || (data.wrongProduction !== true && data.wrongShow !== true)) return data.contentTier;
  if (!datedInRun(data, show)) return data.contentTier;
  const { classifyContentTier } = require('./content-quality');
  return classifyContentTier({ ...data, wrongProduction: false, wrongShow: false }).contentTier;
}

/** True when the show opened within `recentDays` before `today` (or opens later). */
function isRecentShow(show, today, recentDays) {
  const t = Date.parse(show && show.openingDate);
  if (!Number.isFinite(t)) return false;
  const ageDays = (today.getTime() - t) / 86400000;
  return ageDays <= recentDays;
}

/**
 * @param {object} data  review file JSON
 * @param {object} show  shows.json entry
 * @param {string} filePath  path handed to explainExclusion
 * @param {{today?:Date, recentDays?:number, minSignals?:number, explain?:Function, ownShowEvidence?:Function}} [opts]
 * @returns {null | {rule:string, signals:string[], signalCount:number}}
 */
function queueCandidate(data, show, filePath, opts = {}) {
  const { today = new Date(), recentDays = 45, minSignals = 3 } = opts;
  const explain = opts.explain || require('./review-guards').explainExclusion;
  const evidence = opts.ownShowEvidence || require('./own-show-text-evidence').ownShowTextEvidence;
  if (!data || !show || humanRuled(data)) return null;
  // BRO-9281: the model vote already ruled on this body (flag stands, split, or released); asked again only after a
  // refetch or its recheck date.
  // A live verdict from any class settles it (an X or M hold must not be re-voted as H, BRO-9281, BRO-10085).
  const { liveSettlement, CLASSES } = require('./held-out-settlement');
  if (CLASSES.some((c) => liveSettlement(data, c, today.getTime()))) return null;
  // BRO-9286: a flag the live wrong-production vote placed is a settled model ruling too; the held-out vote must not
  // re-ask it and release it (two settlers overturning each other on separately drawn votes).
  const lwp = require('./live-wrong-production-settlement').liveSettlement(data, today.getTime());
  if (lwp && lwp.verdict === 'other_production' && data.wrongProduction === true) return null;
  // BRO-9409: same for a flag the unnamed-show vote placed.
  const usm = require('./unnamed-show-settlement').liveSettlement(data, today.getTime());
  if (usm && usm.verdict === 'other_production' && data.wrongProduction === true) return null;
  if (!isRecentShow(show, today, recentDays)) return null;
  const rule = explain(data, show, filePath);
  if (!rule || !QUEUE_RULES.includes(rule)) return null;
  const signals = [];
  if (tierBeforeFlag(data, show) === 'complete') signals.push('contentTierComplete');
  if (evidence(data.fullText, show).strong) signals.push('ownShowTextEvidence');
  if (hasScore(data)) signals.push('scorePresent');
  // BRO-10370: a date inside the run counts as evidence too. Most wrongly hidden reviews name no cast member we hold
  // (small shows, two-show columns), so the cast check alone kept real ones out of the vote for good. Reviews first seen
  // before the full reading of every hidden review on 2027-01-01 were judged there; only newer ones need the vote.
  if (datedInRun(data, show) && Date.parse(data.firstSeenAt) >= HIDDEN_READ_IN_FULL_AT) signals.push('datedInRun');
  if (signals.length < minSignals) return null;
  return { rule, signals, signalCount: signals.length };
}

const RULE_ORDER = QUEUE_RULES.reduce((m, r, i) => { m[r] = i; return m; }, {});

/** Highest-yield rules first (R0 measured them), then by show and file for a stable order. */
function sortQueue(rows) {
  return rows.slice().sort((a, b) => (RULE_ORDER[a.rule] - RULE_ORDER[b.rule])
    || a.showId.localeCompare(b.showId) || a.file.localeCompare(b.file));
}

module.exports = { QUEUE_RULES, HUMAN_MARKERS, HUMAN_REASON_FIELDS, humanRuled, hasScore, isRecentShow, queueCandidate, sortQueue };
