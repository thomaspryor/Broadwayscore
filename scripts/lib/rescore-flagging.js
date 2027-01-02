'use strict';

/**
 * rescore-flagging.js — single source of truth for the OPPOSITE lifecycle
 * transition from rescore-lifecycle.js: raising needsRescore when a review's
 * score no longer reflects its current, includable input (fullText added
 * after an excerpt-based score, or an exclusion flag cleared on a
 * previously-scored review).
 *
 * Card 3c8637c5416f81e99543e5b3c606d79c (#1902): 653 reviews measured with
 * contentTier complete/truncated but llmMetadata.textSource.type=excerpt —
 * scored off an excerpt despite full text now being on disk. 375 of those
 * are safe to flag per isScoreable(); flagging the other 278 would create
 * permanent stuck flags — the invariant stuck-rescore-flag.js exists to
 * guard: needsRescore===true ⟹ isScoreable()===true (the 2026-06-30
 * late-star bug class).
 *
 * isStaleScoreInput() is the single gate every call site shares, so the
 * write-time hook (review-file-writer.js, fullText change) and the
 * flag-clear sites (rebuild-all-reviews.js, wrongProduction auto-clear)
 * agree on exactly one definition of "this score no longer reflects its
 * input" instead of two hand-rolled conditions drifting apart.
 *
 * This is the SET side of the detect/set/clear triad:
 * stuck-rescore-flag.js (detect), this module (set), rescore-lifecycle.js (clear).
 * BRO-5587: all boolean enqueue writes go through markRescoreNeeded().
 * isStaleScoreInput() gates opportunistic excerpt/fullText upgrades. Explicit
 * invalidations (replaced text, late ratings, split children) keep their own
 * eligibility checks and request requeue to preserve their freshness stamps.
 */

const { isScoreable } = require('./is-scoreable');
const { assessFullText, getBestTextForScoring, cleanText } = require('./text-quality');
const { otherCriticsBlockStart } = require('./other-critics-block');

/**
 * BRO-7345: the scorer's text selector (text-quality.js getBestTextForScoring)
 * has been fixed several times for complete reviews it read as truncated, so a
 * curated excerpt outranked the full text: BRO-4804 (page footer, forwarded
 * contentTier, 2026-10-07), the trailer-signature work (BRO-7171) and BRO-7272
 * (2026-11-10). A rescore that completed BEFORE the latest such fix recorded
 * textSource 'excerpt' with the full text on disk; the rescoreCompletedAt loop
 * guard in isStaleScoreInput then refused to re-flag it, so ~260 complete
 * reviews stayed scored from an excerpt. Bump this when text-quality.js changes
 * what the selector picks: each file is then re-flagged once, and the loop guard
 * holds again after a rescore that ran on the new selector.
 *
 * Bumped 2026-11-23 (BRO-8093 audit): 24 selector commits after 2026-11-10
 * (BRO-7171, BRO-7943, BRO-8012, BRO-8081) left it stale. TEXT_SELECTOR_SOURCE_SHA256
 * pins the selector sources listed in TEXT_SELECTOR_SOURCES (scripts/lib/text-selector-version.js);
 * tests/unit/rescore-flagging.test.mjs fails when any of them changes without a repin.
 * The test forces the decision below; it cannot check the date was bumped when it should be.
 * On a hash mismatch: ALWAYS update the hash to
 *   node -e "console.log(require('./scripts/lib/text-selector-version').computeTextSelectorSourceHash())"
 * Bump the DATE too (to the current UTC time; later is safe, earlier loses files) only when the edit changes
 * what the selector picks; each date bump re-queues once, at real spend, every file
 * scored from an excerpt that the selector now reads as full text. Comment-only or
 * refactor edits: hash only.
 */
// BRO-8117: text-quality.js photo-credit corruption regex tightened (114 complete full texts were read as 'corrupted').
// BRO-10342: the selector supplies no outlet ID, so Stage cleanup does not change its selection.
const TEXT_SELECTOR_CHANGED_AT = '2026-11-23T12:00:00Z';
// BRO-7842: WhatsOnStage footer stripper is verifier-only, selection unchanged.
// BRO-5318: repinned without a CHANGED_AT bump: the picker change only drops invented excerpts of legacy web-search rows (3 scoreable, none excerpt-scored on a complete page); a bump would queue paid rescores.
// BRO-9446: Guardian #gdnreview callout joins the topics-footer trailer; repinned without a CHANGED_AT bump:
// getBestTextForScoring picks fullText for all 11 files the regex can reach, before and after (checked).
// BRO-7702: stripTimesFooter trailer change, repinned without a CHANGED_AT bump: no excerpt-scored file flips to
// fullText under it (old vs new selector compared over all 976 excerpt-scored complete files).
// BRO-10401: the picked text gains the show's own section when the trailing-junk cut removed it (45 live files);
// repinned without a CHANGED_AT bump: those files already read as fullText, so no excerpt-scored file flips.
// BRO-10419: the picked text keeps closing prose the old cut dropped and loses comment forms; repinned without a CHANGED_AT bump, because the
// files it affects were scored from full text already and are re-queued by isCutVerdictScore below.
// BRO-10449: the picked text loses the strip of other critics' lines; repinned without a CHANGED_AT bump: re-queued by isOtherCriticsScore below.
// BRO-10342: Stage footer rules widened (older copyright, awards advert); the selector calls
// stripKnownTrailers without an outlet id, so selection is unchanged: repinned without a CHANGED_AT bump.
// BRO-10533: the picker no longer reads a made-up excerpt; repinned without a CHANGED_AT bump: isInventedTextScore re-queues those files.
// BRO-10380: Around the Town navigation strip is keyed on outlet id; the selector supplies none: repinned, no CHANGED_AT bump.
// BRO-10380: save-path outlet list added; the selector passes no outlet id: repinned, no CHANGED_AT bump.
const TEXT_SELECTOR_SOURCE_SHA256 = '0b5f8fa1508f455570b7300c3a04ba1de7d5e132b3f3c51c54a76ff98914d2fb';

/**
 * Scored from an excerpt by an OLD selector, and the CURRENT selector now picks
 * the full text. Pure function of file state + the constant above.
 */
function isExcerptScoreFromOldSelector(data) {
  if (!data || typeof data !== 'object' || !data.fullText || data.contentTier !== 'complete') return false;
  const src = data.llmMetadata && data.llmMetadata.textSource;
  if (!src || src.type !== 'excerpt') return false;
  const scoredAt = Date.parse((data.llmMetadata && data.llmMetadata.scoredAt) || '');
  if (!Number.isFinite(scoredAt) || scoredAt >= Date.parse(TEXT_SELECTOR_CHANGED_AT)) return false;
  return getBestTextForScoring(data).type === 'fullText';
}

/**
 * Scored from a fullText the scorer itself judged truncated (a paywall cut),
 * and the file now holds newer text that reads as complete.
 *
 * BRO-4486: the NYT Degenerates review (Critic's Pick) was scored 74 on a
 * paywall-cut copy at 16:46; the 877-word text landed at 18:33 and nothing
 * re-flagged it, because a 'fullText' textSource was always treated as final.
 * Both conditions are required: textFetchedAt is restamped on every collect,
 * and a body that still reads as truncated would re-score into the same
 * 'truncated' verdict and be flagged again after the next fetch.
 */
function isTruncatedScoreNowComplete(data) {
  const src = data && data.llmMetadata && data.llmMetadata.textSource;
  if (!src || src.type !== 'fullText' || src.status !== 'truncated') return false;
  const scoredAt = Date.parse(data.llmMetadata.scoredAt || '');
  const fetchedAt = Date.parse(data.textFetchedAt || '');
  if (!Number.isFinite(scoredAt) || !Number.isFinite(fetchedAt) || fetchedAt <= scoredAt) return false;
  // BRO-4804: judge the new text the way the scorer will (tier-aware), or a
  // footer-ended complete file never reads as "now complete" and stays stale.
  return assessFullText(data.fullText, true, { trustedComplete: data.contentTier === 'complete' }) === 'complete';
}

/**
 * BRO-4804: scored while the scorer called a COMPLETE-tier fullText truncated
 * only because of a page footer (no final punctuation). The prompt then told the
 * ensemble the verdict may be missing and confidence went low. True iff the
 * recorded textSource says truncated AND the canonical predicate agrees the text
 * is complete once contentTier is trusted (assessFullText without vs with
 * trustedComplete), AND the file is safe to requeue.
 */
function isFalseTruncationScore(data, show, filePath) {
  if (!data || typeof data !== 'object') return false;
  if (typeof data.assignedScore !== 'number') return false;
  if (data.contentTier !== 'complete' || !data.fullText) return false;
  const src = data.llmMetadata && data.llmMetadata.textSource;
  if (!src || src.type !== 'fullText' || src.status !== 'truncated') return false;
  if (data.needsRescore === true) return false;
  if (data.humanReviewScore != null) return false;
  // push-review-texts restores every protected field on a _locked file, so a rescore is reverted at push
  // and the file would be flagged and paid for again on every pass.
  if (data._locked === true) return false;
  if (data.scoreSource && !isLlmScoreSource(data.scoreSource)) return false;
  // The recorded 'truncated' status is the evidence the scorer hedged; a footer strip may since make the
  // untrusted read complete too, so only the tier-trusted read is required here.
  if (assessFullText(data.fullText, true, { trustedComplete: true }) !== 'complete') return false;
  return isScoreable(data, show, filePath);
}

/**
 * BRO-2610: scores whose LLM input was contaminated by the NYT bot-wall stub.
 *  - Before BOT_STUB_FIX_AT (BRO-36, commit 827599e4) text-quality.js did not
 *    strip the stub, so a file whose fullText carries it was scored with
 *    "We are having trouble retrieving the article content..." in the input.
 *  - From BOT_STUB_FIX_AT until BRO-2610 tightened the pattern, the bare
 *    "please enable javascript" anchor also matched comment-form / player
 *    chrome on other outlets, and text-quality.js cut the review off there,
 *    so a file matching only that loose pattern was scored on a stub of itself.
 *    Scores from BOT_STUB_TIGHTENED_AT on used the tight pattern, so that
 *    window is closed (set a little after BRO-2610 landed; an overshoot only
 *    re-scores a file once, an undershoot would miss a cut-off score).
 * A file already re-scored for this reason is never picked again
 * (rescoreReason survives markRescoreComplete).
 */
const BOT_STUB_FIX_AT = '2026-08-31T15:01:32Z';
const BOT_STUB_TIGHTENED_AT = '2026-10-14T00:00:00Z';
const BOT_STUB_RESCORE_REASON = 'bot-stub-text';
const LOOSE_BOT_STUB_PATTERN = /please\s+enable\s+javascript/i;

function isBotStubContaminatedScore(data, show, filePath) {
  if (!data || typeof data !== 'object') return false;
  if (typeof data.assignedScore !== 'number' || !data.fullText) return false;
  const scoredAt = data.llmMetadata && data.llmMetadata.scoredAt;
  if (!scoredAt) return false;
  if (data.rescoreReason === BOT_STUB_RESCORE_REASON) return false;
  if (data.needsRescore === true) return false;
  if (data.humanReviewScore != null) return false;
  if (data._locked === true) return false;
  if (data.scoreSource && !isLlmScoreSource(data.scoreSource)) return false;
  const { TRUNCATION_SIGNALS } = require('./content-quality');
  const realStub = TRUNCATION_SIGNALS.severeAnywhere.some(p => p.test(data.fullText));
  const scoredMs = Date.parse(scoredAt);
  if (Number.isNaN(scoredMs)) return false;
  const preFix = scoredMs < Date.parse(BOT_STUB_FIX_AT);
  const looseWindow = !preFix && scoredMs < Date.parse(BOT_STUB_TIGHTENED_AT);
  const contaminated = realStub
    ? preFix
    : (looseWindow && LOOSE_BOT_STUB_PATTERN.test(data.fullText));
  if (!contaminated) return false;
  return isScoreable(data, show, filePath);
}

/** A model's own score, made from the full text before `fixAt`, that may be redone once for `reason`. What the scorer would read today is the caller's question. */
function isModelScoreFromTextBefore(data, fixAt, reason) {
  if (!data || typeof data !== 'object') return false;
  if (typeof data.assignedScore !== 'number' || !data.fullText) return false;
  const meta = data.llmMetadata || {};
  if (meta.textSource && meta.textSource.type !== 'fullText') return false; // older scores carry no source
  const scoredMs = Date.parse(meta.scoredAt || '');
  if (!Number.isFinite(scoredMs) || scoredMs >= Date.parse(fixAt)) return false;
  if (data.rescoreReason === reason) return false;
  if (data.needsRescore === true) return false;
  if (data.humanReviewScore != null) return false;
  if (data._locked === true) return false;
  return !data.scoreSource || isLlmScoreSource(data.scoreSource);
}

/**
 * BRO-10449: scores whose input held other critics' verdicts: the lines New York Theatre Guide and London Theatre print
 * under their own review went to the scorer as part of it until OTHER_CRITICS_FIX_AT (set after the landing, as above).
 */
const OTHER_CRITICS_FIX_AT = '2027-01-04T00:00:00Z';
const OTHER_CRITICS_RESCORE_REASON = 'other-critics-text';

function isOtherCriticsScore(data, show, filePath) {
  return isModelScoreFromTextBefore(data, OTHER_CRITICS_FIX_AT, OTHER_CRITICS_RESCORE_REASON)
    && otherCriticsBlockStart(data.fullText, data.outletId) >= 0 && isScoreable(data, show, filePath);
}

/**
 * BRO-10419: scores whose input lost its closing paragraphs. Until CUT_VERDICT_FIX_AT the trailing-junk
 * cut in text-quality.js took ordinary sentences ("The second act is different: Everyone ...", "highly
 * recommended to ...") for page furniture and dropped the rest of the review. True when the old cut
 * removed at least CUT_VERDICT_MIN_CHARS that the scorer now reads. The date only has to be at or after
 * the landing: later re-scores a file once, earlier would miss one. Never picked twice (rescoreReason
 * survives markRescoreComplete).
 */
const CUT_VERDICT_FIX_AT = '2027-01-04T00:00:00Z';
const CUT_VERDICT_RESCORE_REASON = 'closing-verdict-cut';
const CUT_VERDICT_MIN_CHARS = 150;

function isCutVerdictScore(data, show, filePath) {
  if (!isModelScoreFromTextBefore(data, CUT_VERDICT_FIX_AT, CUT_VERDICT_RESCORE_REASON)) return false;
  if (getBestTextForScoring(data).type !== 'fullText') return false;
  const lost = cleanText(data.fullText).length - cleanText(data.fullText, { legacyCuts: true }).length;
  return lost >= CUT_VERDICT_MIN_CHARS && isScoreable(data, show, filePath);
}

/**
 * True iff `data` currently carries a score that was computed on less than
 * the best available text, AND is safe to requeue (isScoreable would accept
 * it — the 278-file guard against permanent stuck flags).
 *
 * Deliberately does NOT take the caller's specific trigger (fullText change
 * vs flag clear) as an input — both triggers just mean "something about
 * eligibility or input changed"; this predicate decides purely from current
 * file state, so every caller agrees on one answer.
 *
 * @param {Object} data - review-text record (already reflecting the
 *   caller's change, e.g. fullText set or wrongProduction cleared)
 * @param {Object} [show] - forwarded to isScoreable
 * @param {string} [filePath] - forwarded to isScoreable
 * @returns {boolean}
 */
function isStaleScoreInput(data, show, filePath) {
  if (!data || typeof data !== 'object') return false;
  // No prior score means "not yet scored" — that's the unscored pipeline's
  // job, not a rescore. Flagging these would reproduce the exact bug the
  // write-time hook must avoid: treating "about to be scored for the first
  // time" as "stale."
  if (typeof data.assignedScore !== 'number') return false;
  // BRO-10533: possibly read from the sentence the old web-search step made up. Self-ending: a rescore dates it past the fix.
  // Judged on the cleaned record, which the sweep saves: with the sentence stored as its article a file reads as a
  // too-short page and a rescore already asked for could never run.
  const { isInventedTextScore, withoutInventedText } = require('./legacy-web-search');
  if (isInventedTextScore(data) && !(data.scoreSource && !isLlmScoreSource(data.scoreSource))) {
    const clean = withoutInventedText(data);
    return (data.needsRescore !== true || clean !== data) && isScoreable(clean, show, filePath);
  }
  // Already scored off the full text — nothing stale about the input, unless
  // that "full text" was a paywall-cut copy and a complete one landed since.
  if (data.llmMetadata?.textSource?.type === 'fullText' && !isTruncatedScoreNowComplete(data)) return false;
  // NOTE: deliberately does NOT exclude ensembleData. An earlier draft of
  // this predicate assumed modern ensemble scoring always selects the best
  // available text at score time, so a later fullText arrival couldn't make
  // it stale. Measured against the real corpus (card #1902 baseline run,
  // 2026-08-26) that assumption was false: 668 of 696 candidates carry
  // ensembleData AND textSource.type==='excerpt' with fullText now on disk —
  // ensemble scoring selects the best text AVAILABLE AT SCORE TIME, and text
  // arriving afterward goes stale exactly like the single-model case.
  // Excluding ensembleData would have suppressed ~96% of the real backlog.
  // Already queued — idempotent no-op for the caller.
  if (data.needsRescore === true) return false;
  // Authoritative non-LLM scores: a human score or a published star/grade
  // extraction wins over the ensemble, so rescoring the excerpt-based LLM
  // score can only waste spend or, via --needs-rescore's bypass of the
  // star-rating skip (llm-scoring/index.ts), override the real rating (the
  // Innocence 2026-04-27 incident).
  if (data.humanReviewScore != null) return false;
  if (data.scoreSource && !isLlmScoreSource(data.scoreSource)) return false;
  // Loop guard (School Girls 2026-09-29 review): when the scorer judges the
  // fullText unusable it still records textSource 'excerpt', so without this
  // every sweep would re-flag the same file after each rescore — one paid
  // 3-model call per sweep, forever. Once a rescore completed with the current
  // text already on disk, only newer text can make the input stale again.
  if (data.rescoreCompletedAt) {
    const completed = Date.parse(data.rescoreCompletedAt);
    const fetched = Date.parse(data.textFetchedAt || '');
    // BRO-7345: unless that rescore ran on an older text selector than today's.
    if ((!Number.isFinite(fetched) || !Number.isFinite(completed) || completed >= fetched)
        && !isExcerptScoreFromOldSelector(data)) return false;
  }
  return isScoreable(data, show, filePath);
}

/**
 * BRO-7345: classify a complete, long-fullText file whose recorded textSource is
 * an excerpt and which is not queued. 'actionable' is the only class the guard
 * (scripts/audit-excerpt-scored-fulltext.js) fails on; the rest are legitimate
 * reasons a rescore would change nothing or never run:
 *  excluded      isScoreable() false (nonReview, cvWrongArticle, duplicates, ...)
 *  non-llm-score the score is an extracted star/grade/human rating, the LLM read does not set it
 *  unscored      no assignedScore yet (the unscored pipeline's job)
 *  settled       a rescore already ran on the current selector, or the selector
 *                still prefers the excerpt, so another rescore would loop
 * Returns null when the file is not in the population at all.
 */
function classifyExcerptScoredFullText(data, show, filePath) {
  if (!data || typeof data !== 'object') return null;
  if (data.contentTier !== 'complete' || typeof data.fullText !== 'string' || data.fullText.length < 1500) return null;
  if (!data.llmMetadata || !data.llmMetadata.textSource || data.llmMetadata.textSource.type !== 'excerpt') return null;
  if (data.needsRescore === true) return null;
  if (typeof data.assignedScore !== 'number') return 'unscored';
  if (data.humanReviewScore != null) return 'non-llm-score';
  if (data.scoreSource && !isLlmScoreSource(data.scoreSource)) return 'non-llm-score';
  if (!isScoreable(data, show, filePath)) return 'excluded';
  return isStaleScoreInput(data, show, filePath) ? 'actionable' : 'settled';
}

/**
 * BRO-6225: a scored file whose newer CV verdict says "not a review" from the
 * head of a longer article. That verdict is advisory and keeps the file out
 * only until the ensemble has read the current text (review-guards.js
 * isCvPartialWindowAdvisory), so queue that read. Loop guard: a rescore that
 * completed after the verdict settles it, whatever the score's confidence.
 */
function needsRescoreForCvPartialWindow(data, show, filePath) {
  if (!data || data.needsRescore === true) return false;
  if (!data.llmScore || !Number.isFinite(data.llmScore.score)) return false; // unscored files reach the scorer anyway
  const guards = require('./review-guards');
  if (guards.ensembleScoredSinceCv(data)) return false;
  const verified = Date.parse((data.contentVerification && data.contentVerification.verifiedAt) || '');
  const completed = Date.parse(data.rescoreCompletedAt || '');
  if (!Number.isFinite(verified)) return false; // no verdict date: a rescore could never settle it
  if (Number.isFinite(completed) && completed >= verified) return false;
  if (!guards.isCvPartialWindowAdvisory(data, { forScoring: true })) return false;
  return isScoreable(data, show, filePath);
}

// scoreSource values written by the LLM scorers (llm-scoring/*, anchored-v6
// WE path). Anything else (explicit-rating, guardian-api, *-star-rating,
// human-review, …) is an extracted or human score.
function isLlmScoreSource(scoreSource) {
  const s = String(scoreSource);
  return s.startsWith('llm') || s === 'anchored-v6' || s.startsWith('ensemble');
}

/**
 * Raise the rescore flag, idempotently, with a reason + freshness stamp.
 * Mutates in place and returns the same object (mirrors markRescoreComplete's
 * inline-into-save shape: saveReviewFile(path, markRescoreNeeded(data, ...))).
 *
 * @param {Object} fileData
 * @param {string} reason - short human-readable cause, stored in rescoreReason
 * @param {string} [flaggedAt] - ISO timestamp; defaults to now (injectable for tests)
 * @param {Object} [options]
 * @param {boolean} [options.requeue=false] - explicit new invalidation; replace
 *   the queued reason and stamp even when already flagged. Callers must check
 *   their trigger first. Ordinary stale-input sweeps remain idempotent.
 * @returns {Object} the same fileData, mutated
 */
function markRescoreNeeded(fileData, reason, flaggedAt, { requeue = false } = {}) {
  if (!fileData || typeof fileData !== 'object') return fileData;
  if (fileData.needsRescore === true && !requeue) return fileData;
  fileData.needsRescore = true;
  fileData.rescoreReason = reason;
  require('./rescore-lifecycle').markRescoreFlagged(fileData, flaggedAt);
  return fileData;
}

/**
 * BRO-6964: a rating just landed on a file whose score was produced by a model without it (llm-v6 etc.).
 * Queue the normal anchored rescore so the score is read against the critic's band, not just clamped by the
 * rebuild. Call BEFORE the writer overwrites scoreSource. Returns true when it flagged the file.
 */
function queueRescoreForLateRating(data, via) {
  if (!data || typeof data !== 'object') return false;
  if (!data.scoreSource || !isLlmScoreSource(data.scoreSource)) return false;
  if (data.humanReviewScore != null) return false;
  markRescoreNeeded(data, `outlet rating landed after the score (${via || 'late rating'}; BRO-6964)`, undefined, { requeue: true });
  return true;
}

/**
 * BRO-305: the counterpart of queueRescoreForLateRating. A star was just CLEARED from a file whose
 * score an LLM produced with that star in its prompt (anchored-v6 holds the score inside the star's
 * band), so the score is still the junk star's. Lehman Trilogy (Evening Standard): a gallery counter
 * "1/10" was cleared, but the anchored 20 would have kept shipping on a warm review. Not a requeue:
 * a rescore already queued reads the file after the clear anyway. Returns true when it flagged.
 */
function queueRescoreForClearedRating(data, why) {
  if (!data || typeof data !== 'object') return false;
  // An anchored read (llmScore.band) counts even after an extractor relabelled scoreSource
  // (rebuild-helpers getBestScore reads those too).
  const anchored = !!(data.llmScore && data.llmScore.band);
  // BRO-8350: a score the fallback scorers took straight from the stored rating ('extracted-grade') IS that rating.
  const ratingDerived = data.scoreSource === 'extracted-grade';
  if (!anchored && !ratingDerived && (!data.scoreSource || !isLlmScoreSource(data.scoreSource))) return false;
  // A provisional human score is still replaced by the LLM read (rebuild-helpers P0), so it does not block.
  if (data.humanReviewScore != null && data.humanReviewScoreProvisional !== true) return false;
  if (data.needsRescore === true) return false;
  // Same safety as isFalseTruncationScore: a _locked file is restored at push (paid rescore every pass),
  // and the needsRescore => isScoreable invariant must hold or the flag is stuck.
  if (data._locked === true) return false;
  if (!isScoreable(data)) return false;
  markRescoreNeeded(data, `outlet rating cleared after the score (${why || 'cleared rating'}; BRO-305)`);
  return true;
}

const CV_PARTIAL_WINDOW_RESCORE_REASON = 'CV not-a-review verdict from the head of a longer article is newer than the score (BRO-6225)';

/**
 * BRO-6233: raise the rescore flag when needsRescoreForCvPartialWindow says
 * so. Both rebuild CV pre-passes (main and upcoming-show) call this, so the
 * hook cannot drift between them. Returns true when it flagged the file; the
 * caller writes it.
 */
function queueRescoreForCvPartialWindow(data, show, filePath) {
  if (!needsRescoreForCvPartialWindow(data, show, filePath)) return false;
  markRescoreNeeded(data, CV_PARTIAL_WINDOW_RESCORE_REASON);
  return true;
}

module.exports = { TEXT_SELECTOR_CHANGED_AT, TEXT_SELECTOR_SOURCE_SHA256, isExcerptScoreFromOldSelector, classifyExcerptScoredFullText, CV_PARTIAL_WINDOW_RESCORE_REASON, queueRescoreForCvPartialWindow, isFalseTruncationScore, isBotStubContaminatedScore, isCutVerdictScore, CUT_VERDICT_FIX_AT, CUT_VERDICT_RESCORE_REASON, isOtherCriticsScore, OTHER_CRITICS_FIX_AT, OTHER_CRITICS_RESCORE_REASON, BOT_STUB_FIX_AT, BOT_STUB_TIGHTENED_AT, BOT_STUB_RESCORE_REASON, isStaleScoreInput, isTruncatedScoreNowComplete, markRescoreNeeded, needsRescoreForCvPartialWindow, queueRescoreForLateRating, queueRescoreForClearedRating, isLlmScoreSource };
