/**
 * rescore-lifecycle.js — single source of truth for retiring a needsRescore flag.
 *
 * WHY THIS EXISTS (2026-07-26 incident):
 * scripts/llm-scoring/index.ts had TWO success paths that persist a score:
 *   1. the main ensemble path (cleared needsRescore)
 *   2. the manually-cleared Haiku fallback path (did NOT — it saved and
 *      `return true`d before reaching the clear at the main path)
 * Any file that scored via path 2 kept `needsRescore: true` forever, so every
 * subsequent drain re-scored it: unbounded 3-model API spend on already-done
 * work, and a queue count that never decreases. The NYC-rollout
 * bw-v6-decompression queue sat at exactly 141 across repeated drains for
 * ~6 days because of this; 10 of those files had a fresh score on disk while
 * still flagged.
 *
 * The fix is structural, not a second copy of the clearing code: every path
 * that persists a score calls markRescoreComplete(). A new success path added
 * later is one call away from correct, and rescore-lifecycle.test.mjs asserts
 * that no scoring success path in index.ts writes a file without it.
 *
 * Cross-ref: memory/feedback_test_extraction_pattern.md (pure decision function
 * in scripts/lib/, required by both production and test).
 */

const { hasExcerpt } = require('./excerpt-fields');
const { isExemptFromBodyLengthGate } = require('./scorable-text');

/**
 * Retire the rescore queue entry on a scored review file.
 *
 * Mutates in place and returns the same object so callers can inline it into a
 * save: saveReviewFile(path, markRescoreComplete(scoredAny)).
 *
 * `rescoreReason` is deliberately PRESERVED — it is the historical record of
 * why the file was requeued (audits group by it, e.g. bw-v6-decompression).
 * Only the actionable `needsRescore` flag is cleared, plus a completion stamp
 * so a stale-queue auditor can tell "done" from "never attempted".
 *
 * @param {Object} fileData - review file object about to be persisted
 * @param {string} [completedAt] - ISO timestamp; defaults to now (injectable for tests)
 * @returns {Object} the same fileData, mutated
 */
function markRescoreComplete(fileData, completedAt) {
  if (!fileData || typeof fileData !== 'object') return fileData;
  // Both spellings appear in the corpus (snake_case from older sweeps).
  if (fileData.needsRescore || fileData.needs_rescore) {
    delete fileData.needsRescore;
    delete fileData.needs_rescore;
    // BRO-117: the enqueue stamp describes the flag it timestamps; retire both.
    delete fileData.rescoreFlaggedAt;
    fileData.rescoreCompletedAt = completedAt || new Date().toISOString();
  }
  // BRO-9129: a score landed, so earlier hallucinated_score refusals no longer count.
  for (const k of REFUSAL_MEMORY_FIELDS) delete fileData[k];
  // Task #97 adversarial review (codex, 2026-08-10): staleScoredBeforeOpening
  // (strip-stale-single-model-scores.js --before-opening) is a CLEAR_BREADCRUMBS
  // entry in review-write-guard.js that tells the push-review-texts restore not
  // to resurrect assignedScore/llmScore/llmMetadata/ensembleData while the file
  // is deliberately scoreless. Once a fresh score actually lands here, that
  // justification is resolved — leaving the stamp would let it silently swallow
  // any FUTURE unrelated score loss on this file forever. Clear it alongside
  // needsRescore so the exception is scoped to "still pending", not permanent.
  if (fileData.staleScoredBeforeOpening) {
    delete fileData.staleScoredBeforeOpening;
    delete fileData.staleScoredBeforeOpeningAt;
  }
  // Same for stale-automated-text-verdict.js's parked-score stamp.
  if (fileData.staleTextVerdictScoreParked) {
    delete fileData.staleTextVerdictScoreParked;
    delete fileData.staleTextVerdictScoreParkedAt;
  }
  return fileData;
}

/**
 * markRescoreFlagged: the enqueue end of the same lifecycle (BRO-117).
 *
 * Every producer that sets needsRescore truthy calls this right after, so the
 * flag always carries the moment it was raised. Two readers depend on it:
 *   - stuck-rescore-flag.js isScoredButStillQueued(): a score newer than the
 *     stamp with the flag still set means the scorer served the queue entry
 *     and failed to retire it, for ANY producer (not only the Haiku-fallback
 *     fingerprint it was first built for).
 *   - scoring-recency.js carryNewerScoring(): a requeue whose stamp is newer
 *     than the other side's score survives push-review-texts (BRO-4804);
 *     without a stamp the requeue can be silently carried away.
 *
 * Always restamps (a re-flag is a new enqueue). Preserving an older stamp
 * would let carryNewerScoring treat a fresh requeue as a stale snapshot.
 * Does not touch needsRescore itself: producers set `true` or a reason string.
 * scripts/lib/stamp-rescore-flagged-at.test.mjs scans scripts/ so a new
 * producer that forgets this call fails CI.
 *
 * @param {Object} fileData - review file object about to be persisted
 * @param {string} [flaggedAt] - ISO timestamp; defaults to now (injectable for tests)
 * @returns {Object} the same fileData, mutated
 */
function markRescoreFlagged(fileData, flaggedAt) {
  if (!fileData || typeof fileData !== 'object') return fileData;
  fileData.rescoreFlaggedAt = flaggedAt || new Date().toISOString();
  return fileData;
}

/**
 * The corpus-side DETECTOR for this bug lives with its sibling in
 * scripts/lib/stuck-rescore-flag.js as isScoredButStillQueued() — that file is
 * already the canonical home for "why is this needsRescore flag stuck?" and is
 * wired into audit-stuck-rescore-flags.js. This module owns the WRITE side only
 * (retiring the flag); keeping the predicate here too would be a second source
 * of truth for the same question.
 */

/**
 * Head-of-line blocking fix (2026-07-30, Notion 3ad637c5-416f-8169).
 *
 * A rejection/failure that is a pure function of a review's current text
 * (score-input-validator.js's body_too_short / nav_chrome_majority gates) will
 * ALWAYS reproduce on retry until the text itself changes. Before this, those
 * failures wrote nothing to disk, so the --needs-rescore selector's
 * deterministic priority sort re-picked the identical unscoreable head of the
 * queue every drain run: 112 of 181 flagged files retried forever at full
 * 3-model API cost while the scoreable tail past the 50-file cap was never
 * reached. Only the ensemble scoreability rejections (wrong_show etc., which
 * set an exclusion flag isScoreable() already checks) self-healed; this is the
 * other half of that seam — a hard failure BEFORE the model ever runs.
 *
 * stampTerminalScoringFailure/isBlockedFromRescore are that memory. They are
 * intentionally separate from markRescoreComplete: the file is NOT done, it is
 * legitimately-queued-but-currently-unscoreable work, so needsRescore stays
 * true. The fullText-length fingerprint means a later text recovery (any
 * producer that grows fullText) makes the file eligible again automatically —
 * no producer needs to remember to clear the stamp.
 */

const TEXT_VOIDING_FLAGS = ['misattributedFullText', 'wrongShow', 'wrongProduction', 'showNotMentioned'];
/** sha1 of fullText, every excerpt field and the flags that void fullText: any change can make text usable. */
function noUsableTextFingerprint(data) {
  const { EXCERPT_FIELDS: fields } = require('./excerpt-fields');
  return require('crypto').createHash('sha1').update(JSON.stringify([
    (data && data.fullText) || '', fields.map((f) => (data && data[f]) || ''), TEXT_VOIDING_FLAGS.map((f) => !!(data && data[f])),
  ])).digest('hex');
}

/** The exact error ensemble-scorer.ts / openai-scorer.ts return when buildScoringInput yields no text. */
const NO_USABLE_TEXT_ERROR = 'Review text too short or missing';

/**
 * True iff `error` is a deterministic text-gate rejection — i.e. safe to
 * fingerprint against fullText length and permanently skip on repeat.
 *
 * Deliberately a string-prefix check, not the ensemble scorer's broader
 * `inputValidationFailed` boolean. Both real gates (score-input-validator.js,
 * called from scorer.ts and ensemble-scorer.ts) stamp their error as
 * `input_validation_failed:${reason}` — a pure function of input text.
 * ensemble-scorer.ts ALSO sets `inputValidationFailed: true` on its POST-LLM
 * `hallucinated_score` refusal, which is NOT deterministic: it depends on
 * stochastic model reasoning about text that already passed the length/
 * nav-chrome gates, so a retry can legitimately succeed. Trusting the
 * boolean there would permanently exclude those files from --needs-rescore
 * (the fullText they'd be fingerprinted against never changes).
 *
 * @param {string|undefined} error
 * @returns {boolean}
 */
function isDeterministicTextGateFailure(error) {
  if (typeof error !== 'string') return false;
  // BRO-9129: the scorer's pre-LLM "no usable text" exit (ensemble-scorer.ts /
  // openai-scorer.ts) is a pure function of the stored text too, but carries no
  // input_validation_failed prefix. Unstamped, a file whose only text is a listing-page
  // stub was re-selected by every nightly drain and pinned the needsRescore queue at 1
  // for 5+ days (yellow-face-2024/aaartsalliance, flagged 2026-11-25).
  return error.startsWith('input_validation_failed:') || error === NO_USABLE_TEXT_ERROR;
}

/**
 * Stamp a review file after a deterministic, text-driven scoring failure.
 * Mutates in place; returns the same object for saveReviewFile() inlining.
 *
 * @param {Object} fileData - review file object about to be persisted
 * @param {string} reason - e.g. 'input_validation_failed:body_too_short'
 * @param {string} [blockedAt] - ISO timestamp; defaults to now (injectable for tests)
 * @returns {Object} the same fileData, mutated
 */
function stampTerminalScoringFailure(fileData, reason, blockedAt) {
  if (!fileData || typeof fileData !== 'object') return fileData;
  fileData.rescoreAttempts = (fileData.rescoreAttempts || 0) + 1;
  fileData.rescoreBlockedReason = reason;
  fileData.rescoreBlockedAt = blockedAt || new Date().toISOString();
  fileData.rescoreBlockedTextLength = (fileData.fullText || '').length;
  // Adversarial review (2026-07-30, two independent reviewers): the scorer
  // validates whichever text getBestTextForScoring() selects, which can be
  // an aggregator excerpt rather than fullText — and excerpts are EXEMPT
  // from the body_too_short gate (score-input-validator.js isExcerpt:true).
  // A file blocked with no excerpt (fullText too short, isExcerpt:false)
  // becomes scoreable the moment ANY excerpt field is populated, even
  // though fullText.length never changes. Track excerpt presence alongside
  // the length fingerprint so isBlockedFromRescore() unblocks on that event
  // too.
  fileData.rescoreBlockedHadExcerpt = hasExcerpt(fileData);
  // Review finding (BRO-9129): "no usable text" also depends on excerpt length and the flags that void
  // fullText, which length + hasExcerpt cannot see. Fingerprint all of it for this one reason.
  if (reason === NO_USABLE_TEXT_ERROR) fileData.rescoreBlockedTextHash = noUsableTextFingerprint(fileData);
  // BRO-9129: a parked repeat refusal is fingerprinted on every text the scorer could be handed.
  if (reason === HALLUCINATION_PARK_REASON) fileData.rescoreBlockedTextHash = noUsableTextFingerprint(fileData);
  return fileData;
}

/**
 * Read-side predicate for the --needs-rescore selector: true when this file
 * already hit a terminal text-gate failure AND fullText hasn't changed since
 * (same length = same deterministic outcome, so retrying now would just
 * reproduce the identical failure at full API cost).
 *
 * @param {Object} data - review-text record
 * @returns {boolean}
 */
function isBlockedFromRescore(data) {
  if (!data || !data.rescoreBlockedReason) return false;
  // Theatre Record capsules and short partials (BRO-5227) stamped
  // body_too_short predate their exemption at the validator call sites
  // (scorer.ts / ensemble-scorer.ts), via the same isExemptFromBodyLengthGate —
  // the gate they failed no longer applies to them, so the deterministic
  // fingerprint is void. Unblocking here (logic-side) self-heals every
  // stamped file with zero review-texts writes.
  if (
    data.rescoreBlockedReason === 'input_validation_failed:body_too_short' &&
    isExemptFromBodyLengthGate(data)
  ) {
    return false;
  }
  const currentLength = (data.fullText || '').length;
  if (currentLength !== data.rescoreBlockedTextLength) return false;
  if (data.rescoreBlockedReason === NO_USABLE_TEXT_ERROR && data.rescoreBlockedTextHash !== noUsableTextFingerprint(data)) return false;
  // An excerpt appearing/disappearing since the block changes whether the
  // scorer's isExcerpt:true bypass applies — re-evaluate rather than trust
  // a stale fullText-only fingerprint. See stampTerminalScoringFailure().
  if (hasExcerpt(data) !== !!data.rescoreBlockedHadExcerpt) return false;
  if (data.rescoreBlockedReason === HALLUCINATION_PARK_REASON) return isHallucinationParkActive(data);
  return true;
}

// ---------------------------------------------------------------------------
// Repeated hallucinated_score refusals (BRO-9129)
//
// ensemble-scorer.ts refuses to write a score when the models' reasoning
// confesses they had no real review to score (detectHallucinatedScore). That
// verdict is stochastic, so a single refusal is retried, and
// isDeterministicTextGateFailure() deliberately does not treat it as a text
// gate. But it used to write NOTHING to disk, so a file the models refuse
// every night was re-sent to all three vendors on every drain forever, and the
// "needsRescore queue (unblocked)" progress watch read it as a stalled queue
// (death-becomes-her-tour-2026/orlando-sentinel: refused 2026-12-16 and
// 2026-12-17, held the queue at 1 until it finally scored 2026-12-19).
//
// recordHallucinationRefusal counts refusals against a fingerprint of the
// text. HALLUCINATION_PARK_AFTER refusals on byte-identical text park the file
// with the shared terminal stamp. The park lifts when the text changes, when
// the file is re-flagged after the park (a new enqueue is new intent), or
// after HALLUCINATION_PARK_DAYS so a stochastic refusal still gets a periodic
// retry instead of a permanent exclusion.
// ---------------------------------------------------------------------------
const HALLUCINATION_ERROR_PREFIX = 'hallucinated_score';
const HALLUCINATION_PARK_REASON = 'hallucinated_score_repeated';
const HALLUCINATION_PARK_AFTER = 3;
const HALLUCINATION_PARK_DAYS = 14;
// The drain can run several times a day; only one refusal per ~night counts, so
// a stochastic refusal is parked after three separate nights, not three runs.
const HALLUCINATION_MIN_GAP_HOURS = 20;
// Persisted refusal memory. Carried through push-review-texts rebase, the breadcrumb
// audit and body adoption like rescoreBlocked* (class guard in rescore-lifecycle.test.mjs).
const REFUSAL_MEMORY_FIELDS = ['hallucinationRefusalCount', 'hallucinationRefusalTextHash', 'hallucinationRefusalAt'];

/** True for the scorer's post-LLM hallucinated_score refusal error string. */
function isHallucinationRefusal(error) {
  return typeof error === 'string' && error.startsWith(HALLUCINATION_ERROR_PREFIX);
}

/**
 * Record one hallucinated_score refusal; park the file after
 * HALLUCINATION_PARK_AFTER refusals on the same text. Mutates and returns fileData.
 *
 * @param {Object} fileData - review file object about to be persisted
 * @param {string} [at] - ISO timestamp; defaults to now (injectable for tests)
 * @returns {Object} the same fileData, mutated
 */
function recordHallucinationRefusal(fileData, at) {
  if (!fileData || typeof fileData !== 'object') return fileData;
  // Same fingerprint as the no-usable-text block: text, excerpts and text-voiding flags.
  const fp = noUsableTextFingerprint(fileData);
  const nowIso = at || new Date().toISOString();
  const sameText = fileData.hallucinationRefusalTextHash === fp;
  const lastMs = Date.parse(fileData.hallucinationRefusalAt || '');
  const tooSoon = sameText && Number.isFinite(lastMs) && fileData.hallucinationRefusalCount > 0 &&
    Date.parse(nowIso) - lastMs < HALLUCINATION_MIN_GAP_HOURS * 3600 * 1000;
  if (tooSoon) return fileData;
  fileData.hallucinationRefusalCount = sameText ? (fileData.hallucinationRefusalCount || 0) + 1 : 1;
  fileData.hallucinationRefusalTextHash = fp;
  fileData.hallucinationRefusalAt = nowIso;
  if (fileData.hallucinationRefusalCount >= HALLUCINATION_PARK_AFTER) {
    stampTerminalScoringFailure(fileData, HALLUCINATION_PARK_REASON, at);
    // Each park needs a fresh run of refusals once it lifts (expiry or re-flag).
    fileData.hallucinationRefusalCount = 0;
  }
  return fileData;
}

/**
 * The on-disk memory a FAILED scoring outcome leaves, decided in one place so it
 * is unit-tested by execution (index.ts maybeStampBlockedRescore reads, calls
 * this, and saves when it returns true).
 *
 * @param {Object} fileData - review file object as read from disk
 * @param {string|undefined} error - the scorer's result.error
 * @param {string} [at] - ISO timestamp (injectable for tests)
 * @returns {boolean} true when fileData was mutated and must be saved
 */
function applyScoringFailureMemory(fileData, error, at) {
  if (!fileData || typeof fileData !== 'object') return false;
  if (isHallucinationRefusal(error)) {
    const snap = () => JSON.stringify(REFUSAL_MEMORY_FIELDS.map((k) => fileData[k]).concat(fileData.rescoreBlockedAt));
    const before = snap();
    recordHallucinationRefusal(fileData, at);
    return before !== snap();
  }
  if (!isDeterministicTextGateFailure(error)) return false;
  stampTerminalScoringFailure(fileData, error, at);
  return true;
}

/** Read side for a HALLUCINATION_PARK_REASON stamp (length/excerpt already matched). */
function isHallucinationParkActive(data, nowMs = Date.now()) {
  const blockedMs = Date.parse(data.rescoreBlockedAt || '');
  if (!Number.isFinite(blockedMs)) return false;
  if (nowMs - blockedMs > HALLUCINATION_PARK_DAYS * 24 * 3600 * 1000) return false;
  const flaggedMs = Date.parse(data.rescoreFlaggedAt || '');
  if (Number.isFinite(flaggedMs) && flaggedMs > blockedMs) return false;
  return data.rescoreBlockedTextHash === noUsableTextFingerprint(data);
}

// ---------------------------------------------------------------------------
// Sticky not_a_review rejections (BRO-5047)
//
// When the ensemble rejects a review as not_a_review, index.ts sets
// contentTier='invalid'. For reviews that still count through an aggregator
// thumb or star (hasIndependentExcerptScore), that tier is the ONLY thing
// keeping isScoreable() false, and every rebuild recomputes contentTier from
// the text (classifyContentTier ignores rejectionReason) and writes it back.
// So the next scoring run paid all three vendors to reject the same unchanged
// text again: ~17 files, about 3 times an hour (beetlejuice-tour-2022 Charleston
// Scene was rejected ~20 times on 2026-10-10). classifyContentTier must NOT
// learn rejectionReason: that would drop those thumb-scored reviews from
// reviews.json. Instead the rejection records a fingerprint of the text it saw,
// and the unscored selector skips the file until that text changes.
//
// Only not_a_review is sticky: wrong_show / wrong_production rejections set
// their own durable flags, and manual clears route those to the Haiku
// fallback, which this must never block. The block also lifts when the scoring
// prompt changes (the rejection's promptVersion no longer matches): --outdated
// only selects files with llmMetadata, which a never-scored rejected file does
// not have, so the unscored path is the only one that would re-judge it.
// Only the ensemble's own rejection is sticky. The pre-opening interview check
// is free (no LLM call) and depends on the show's opening date, which this
// fingerprint does not cover, so it keeps re-running.
// ---------------------------------------------------------------------------
const crypto = require('crypto');
const { EXCERPT_FIELDS } = require('./excerpt-fields');
const { readScoringPromptVersion } = require('./scoring-prompt-version');

const STICKY_REJECTERS = new Set(['ensemble-scoreability-check']);

/** sha1 over fullText plus every excerpt field: any text the scorer could be handed. */
function rejectionTextFingerprint(data) {
  const parts = [(data && data.fullText) || ''];
  for (const f of EXCERPT_FIELDS) parts.push((data && data[f]) || '');
  return crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex');
}

/** Write side: call wherever a sticky rejection is stamped. Mutates and returns fileData. */
function stampRejectedTextFingerprint(fileData) {
  if (!fileData || typeof fileData !== 'object') return fileData;
  fileData.rejectedTextHash = rejectionTextFingerprint(fileData);
  return fileData;
}

function isManuallyCleared(data) {
  return data.wrongProductionManualClear === true ||
    data.wrongProductionOverride === true ||
    data.wrongShowManualClear === true ||
    data.wrongShowOverride === true ||
    data.humanReviewedWrongProduction === false ||
    data.isCombinedReview === true ||
    data.wrongProductionCleared === true ||
    data.wrongShowCleared === true;
}

/**
 * Read side: true when this file was rejected as not_a_review, its text is
 * byte-identical to what the rejection saw, and the scoring prompt has not
 * changed since, so scoring it again would only reproduce the rejection at
 * full vendor cost.
 *
 * @param {Object} data review-text record
 * @param {{promptVersion?: string}} [opts] current PROMPT_VERSION (index.ts
 *   passes it; the JS counter reads it from config.ts)
 */
function isBlockedByStickyRejection(data, opts = {}) {
  if (!data || typeof data !== 'object') return false;
  const currentPrompt = opts.promptVersion || readScoringPromptVersion();
  if (!currentPrompt || data.promptVersion !== currentPrompt) return false;
  if (data.rejectionReason !== 'not_a_review') return false;
  if (!STICKY_REJECTERS.has(data.rejectedBy)) return false;
  if (!data.rejectedTextHash) return false; // pre-fingerprint rejections get one more pass, then carry it
  if (data.needsRescore || isManuallyCleared(data)) return false;
  return data.rejectedTextHash === rejectionTextFingerprint(data);
}

module.exports = {
  markRescoreComplete,
  markRescoreFlagged,
  stampTerminalScoringFailure,
  isBlockedFromRescore,
  isDeterministicTextGateFailure,
  rejectionTextFingerprint,
  stampRejectedTextFingerprint,
  isBlockedByStickyRejection,
  isHallucinationRefusal,
  recordHallucinationRefusal,
  applyScoringFailureMemory,
  REFUSAL_MEMORY_FIELDS,
  HALLUCINATION_PARK_REASON,
  HALLUCINATION_PARK_AFTER,
  HALLUCINATION_PARK_DAYS,
};
