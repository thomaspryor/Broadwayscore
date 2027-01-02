/**
 * Guarded field-merge for review-file consolidation passes.
 *
 * The rebuild's stale-filename cleanup passes (--unknown rename, outlet-prefix
 * mismatch) merge "unique fields" from a mis-named file into its canonical
 * sibling, then delete the source. Blind copying is a contamination vector:
 * on 2026-07-12 a not_a_review-flagged interview stub was folded into a live
 * scored star row (my-neighbour-totoro theupcoming), transferring
 * rejectionReason + the interview URL — the legit review silently dropped out
 * of reviews.json (Notion 39b637c5-416f-815e).
 *
 * Rules:
 *  1. An exclusion-flagged source NEVER merges — callers must leave the source
 *     file in place (inert tombstone; the validator skips flagged files, so a
 *     tombstone sharing outlet+critic with its canonical sibling is not an
 *     error). Applies regardless of the target's own flag state: transferring
 *     url/text out of an excluded file can resurrect a target through the
 *     URL-token-driven stale-flag self-heals.
 *  2. Flag, pointer, verdict, and operator-decision fields never transfer in
 *     any merge — they describe the file they sit on, not the sibling.
 *  3. A source carrying an operator assertion (a human cleared or pinned it)
 *     is never deleted either. Rule 2 means its protection cannot move to the
 *     sibling, so unlinking it silently undid the human decision: 2026-09-27
 *     Catarina / London Unattached was hand-cleared, merged away as a stale
 *     --unknown file, and the unprotected sibling was CV-promoted again
 *     (BRO-4185 follow-up). Callers treat any action other than 'merged' as
 *     "leave the source file in place".
 *
 * isExclusionFlagged mirrors the data-only flag checks of the canonical
 * predicate review-guards.js::isIncludableForRebuild (which cannot be called
 * here: it needs show/filePath context and excludes even clean fixtures
 * without it). Drift is enforced by tests/unit/merge-review-fields.test.mjs,
 * which parses isIncludableForRebuild's source and asserts every `data.<flag>`
 * exclusion it gates on is covered below. Deliberately conservative: the
 * stale-flag self-heal overrides (isLikelyStale*) are ignored — a skipped
 * merge just leaves a file in place.
 */

const { wrongShowCleared, isFullTextWrongAuthorActive } = require('./review-guards');
const { absorbMergedDuplicates } = require('./merged-duplicate-urls');
const { canonicalReviewUrl } = require('./review-url-clusters');
const { EXCERPT_FIELDS } = require('./excerpt-fields');
const { isWebSearchRow, dropInventedForMerge } = require('./legacy-web-search');

// Field families that never transfer between review files.
const NEVER_TRANSFER_PATTERN = new RegExp(
  '^(' + [
    'wrong',                 // wrongProduction*, wrongShow*, wrongUrl, wrongAttribution, ...
    'reject',                // rejectionReason/Reasoning, rejectedBy/At
    'duplicate',             // duplicateOf/Reason/TextOf/ClearReason
    'suspectedMisattribution',
    'isRoundup', 'roundup',
    'isNonReview', 'isNotReview', 'nonReview',
    'fabricatedEntry',
    'fullTextWrongAuthor',
    'isSyndicated',
    'crossOutletDuplicate',
    'bwwAggregatorAmbiguous',
    'contentVerification',   // CV verdict describes the file's own body
    'flaggedForReview', 'flagReason',
    'incompleteReason', 'incompleteDetail', // describe the source's own content state
    'manualContentTier', 'humanReview',     // operator decisions about THAT file
    'allowEarlyDate', 'allowCrossMarket', 'heldOutFlagStands',
    'allowTourSignal', 'allowFilmSignal', // (+Reason) judged on THAT file's fullText
    'allowSignalHistory',
    '_locked',
    // History of edits made to THAT file (BRO-5130, review-texts bf5fa64a0):
    // copied onto the sibling they claimed fixes/clears it never received.
    'approvedFixes',
    '_urlChangedClear',
    'previousUrl',
    'urlCorrectedFrom',
  ].join('|') + ')'
);

// Fields whose presence records a human decision about THIS file. One list,
// so a new override family is added here once rather than in each consumer.
const OPERATOR_ASSERTION_FIELDS = [
  'wrongProductionManualClear', 'wrongArticleManualClear', 'wrongShowManualClear',
  'wrongProductionOverride', 'wrongShowOverride', 'isNotReviewManualClear',
  'manualContentTier', 'humanReviewScore',
  'allowEarlyDate', 'allowCrossMarket', 'heldOutFlagStands', 'allowTourSignal', 'allowFilmSignal',
  'manualClearNote', 'nonReviewManualClear',
];

// Any *ManualClear breadcrumb is a person's decision about THIS file, named or
// not. BRO-5130: nonReviewManualClear was missing from the list above, so a
// person's "this is a review" file was merged into a stale wrongShow sibling
// and deleted (review-texts bf5fa64a0). A pattern, so the next new clear family
// cannot drift out of the list again. *Override is NOT matched by pattern:
// automation writes nonReviewOverride ("Auto-recovered: ...") and
// textQualityOverride (batch fixes); human *Override names are listed above.
const OPERATOR_ASSERTION_KEY_PATTERN = /ManualClear$/;

function _isSet(v) {
  return v != null && v !== false && v !== '';
}

function hasOperatorAssertion(data) {
  if (!data) return false;
  if (data.humanReviewedWrongProduction === false) return true;
  if (OPERATOR_ASSERTION_FIELDS.some(k => _isSet(data[k]))) return true;
  return Object.keys(data).some(k => OPERATOR_ASSERTION_KEY_PATTERN.test(k) && _isSet(data[k]));
}

// The fetched-text block: these describe ONE body of text and move together.
// Copying fullText alone left the stale contentTier/tierReason of the old
// body on the target, so the review still never scored (BRO-4447).
const FETCHED_TEXT_STATE_FIELDS = [
  'fullText', 'textWordCount', 'wordCount', 'contentTier', 'contentTierReason',
  'tierReason', 'textFetchedAt', 'collectedAt', 'fetchMethod', 'fetchTier',
  'textStatus', 'textQuality', 'isFullReview', 'truncationSignals', 'textIssues',
  'incompleteReason', 'incompleteDetail',
];
// Verdicts computed from the target's OLD body; wrong once the body changes.
const STALE_TEXT_VERDICT_FIELDS = [
  'rescoreBlockedReason', 'rescoreBlockedAt', 'rescoreBlockedHadExcerpt', 'rescoreBlockedTextHash',
  'rescoreBlockedTextLength', 'needsFullText', 'needsRefetch',
  'hallucinationRefusal',
];

// The source as this target may take it: nothing made up (dropInventedForMerge). Without the block describing fullText when that was the made-up part, and
// without the 'web-search' tag when the target names its own source: the tag would put the target's own quotes in doubt.
function cleanedSource(source, target) {
  if (!isWebSearchRow(source)) return source;
  const copy = { ...source };
  dropInventedForMerge(copy);
  if (!copy.fullText && (source.fullText || source.inventedTextRemoved)) {
    for (const k of FETCHED_TEXT_STATE_FIELDS) delete copy[k];
  }
  if (!isWebSearchRow(target) && target && (target.source || (target.sources || []).length)) {
    delete copy.inventedTextRemoved;
    if (copy.source === 'web-search') delete copy.source;
    const rest = [].concat(copy.sources || []).filter((x) => x !== 'web-search');
    if (rest.length) copy.sources = rest;
    else delete copy.sources;
  }
  return copy;
}
const MIN_ADOPTED_TEXT_CHARS = 200;
const UNUSABLE_TEXT_TIERS = new Set(['invalid', 'stub']);

function _textLength(d) {
  return d && typeof d.fullText === 'string' ? d.fullText.trim().length : 0;
}

/**
 * BRO-4447: a rebuild from a stale checkout renamed outlet--unknown.json to
 * outlet--critic.json BEFORE the text fetch landed, so the named target holds
 * the old textless body and the --unknown source holds the fetched review.
 * The fill-only merge kept the target's stale text state and the caller then
 * deleted the source, losing the text. When both files are the same review
 * (same canonical url on both) and the source's text is substantially
 * longer, usable and no older than the target's, the source's whole text block replaces the target's.
 * A target a person pinned (_locked, manualContentTier) keeps its text.
 * Mutates target; returns true when it adopted the source's text.
 */
function adoptNewerFetchedText(target, source) {
  if (!target || !source) return false;
  if (target._locked === true || _isSet(target.manualContentTier)) return false;
  // Both files must name the same review. An empty url proves nothing: the
  // rebuild pairs files by critic filename, so it could be another review.
  if (!target.url || !source.url) return false;
  if (canonicalReviewUrl(target.url) !== canonicalReviewUrl(source.url)) return false;
  const srcLen = _textLength(source);
  if (srcLen < MIN_ADOPTED_TEXT_CHARS) return false;
  if (_textLength(target) >= srcLen * 0.8) return false;
  // Longer is not better when the longer body is junk (paywall, roundup,
  // wrong article) or older than the target's own fetch (a deliberate trim).
  if (UNUSABLE_TEXT_TIERS.has(source.contentTier)) return false;
  if (source.contentVerification && source.contentVerification.wrongArticle === true) return false;
  if (source.isRoundupArticle === true || source.isNonReview === true) return false;
  const srcAt = Date.parse(source.textFetchedAt || '');
  const tgtAt = Date.parse(target.textFetchedAt || '');
  if (Number.isFinite(srcAt) && Number.isFinite(tgtAt) && srcAt < tgtAt) return false;
  for (const key of FETCHED_TEXT_STATE_FIELDS) {
    if (source[key] != null) target[key] = source[key];
    else delete target[key];
  }
  // The CV verdict describes a body of text: take the source's, or drop the
  // target's, which was about the body just replaced.
  if (source.contentVerification) target.contentVerification = source.contentVerification;
  else delete target.contentVerification;
  for (const key of STALE_TEXT_VERDICT_FIELDS) delete target[key];
  require('./rescore-flagging').markRescoreNeeded(target, 'fullText adopted from merged same-url sibling (BRO-4447)', undefined, { requeue: true });
  return true;
}

function isTransferableField(key) {
  return !NEVER_TRANSFER_PATTERN.test(key);
}

function _wrongProductionCleared(d) {
  return d.wrongProductionManualClear === true ||
    d.wrongProductionOverride === true ||
    d.humanReviewedWrongProduction === false;
}

// A wrong-production or wrong-show flag that nobody has since cleared.
function isWrongRunFlagged(data) {
  if (!data) return false;
  if (data.wrongProduction === true && !_wrongProductionCleared(data)) return true;
  return data.wrongShow === true && !wrongShowCleared(data);
}

function isExclusionFlagged(data) {
  if (!data) return false;
  if (isWrongRunFlagged(data)) return true;
  if (data.wrongAttribution === true) return true;
  if (data.duplicateOf || data.duplicateTextOf) return true;
  if (data.isRoundupArticle === true) return true;
  if (
    data.isNonReview === true || data.isNotReview === true ||
    data.nonReviewFlag === true || data.nonReviewContent === true
  ) return true;
  if (data.fabricatedEntry === true) return true;
  if (isFullTextWrongAuthorActive(data)) return true;
  if (data.isSyndicatedDuplicate === true) return true;
  if (data.crossOutletDuplicate === true) return true;
  if (data.bwwAggregatorAmbiguous === true && !data.bwwAggregatorAmbiguousClearedNote) return true;
  if (data.suspectedMisattribution === true) return true;
  if (data.contentVerification && data.contentVerification.wrongArticle === true &&
      data.contentVerification.confidence === 'high') return true;
  if (data.rejectionReason) return true;
  if (data.rejectedBy && Array.isArray(data.rejectedBy) && data.rejectedBy.length >= 2) return true;
  if (data.rejectedAt && typeof data.rejectedAt === 'string') return true;
  return false;
}

/**
 * BRO-8555: the target holds a DIFFERENT article than the source. Folding would delete the only
 * copy of the source's review and record its url in the target's mergedDuplicateUrls, which every
 * writer then refuses to re-adopt. On 2026-11-30 the --unknown rename pass did this twice in one
 * rebuild: Paul Vale's 5-star Stage review of robin-hood-and-the-merry-mandem-off-west-end-2026
 * folded into his wrongShow London Palladium review, and Sam Waite's Other Palace review of
 * feeling-afraid-...-off-west-end-2026 folded into his (unflagged) Bush Theatre review of the
 * earlier run, which then went live with the new review's date.
 * Scope: an EXCLUDED target only. An unflagged target can hold the same article under a renamed
 * slug (culturesauce BRO-4414, pinned in merged-duplicate-urls.test.mjs), which url shape alone
 * cannot tell apart from the feeling-afraid case, so unflagged targets still merge.
 */
function targetHoldsOtherArticle(target, source) {
  if (!source || !source.url || !target || !target.url) return false;
  if (!isExclusionFlagged(target)) return false;
  return !require('./review-url-collision').sameArticleUrl(target.url, source.url);
}

/**
 * Merge source's fields into target (mutating target) where target lacks them
 * (null/undefined; explicit false/0/'' on the target are preserved).
 *
 * @returns {{ action: 'merged'|'skip-flagged-source'|'skip-protected-source'|'skip-other-article-target', changed: boolean }}
 *   Any action other than 'merged' → target untouched; caller must NOT delete the source.
 */
function mergeUniqueReviewFields(target, source) {
  if (isExclusionFlagged(source)) {
    return { action: 'skip-flagged-source', changed: false };
  }
  if (hasOperatorAssertion(source)) {
    return { action: 'skip-protected-source', changed: false };
  }
  if (targetHoldsOtherArticle(target, source)) {
    return { action: 'skip-other-article-target', changed: false };
  }
  const clean = cleanedSource(source, target);
  // First, so a made-up sentence on the target cannot keep out the real quote of a source the caller then deletes.
  let changed = dropInventedForMerge(target);
  if (adoptNewerFetchedText(target, clean)) changed = true;
  for (const [key, val] of Object.entries(clean || {})) {
    if (!isTransferableField(key)) continue;
    if (val != null && target[key] == null) {
      target[key] = val;
      changed = true;
    }
  }
  // BRO-4414: the source file is about to be deleted by the caller; its URL must
  // outlive it or the next writer pass re-adopts it and wipes this target.
  if (absorbMergedDuplicates(target, source)) changed = true;
  return { action: 'merged', changed };
}

/** The weekly duplicate cleanup's merge (cleanup-dedup-comprehensive.js): a fixed list of fields, filled where target has none. */
function mergeReviewData(target, rawSource) {
  const source = cleanedSource(rawSource, target);
  dropInventedForMerge(target);
  // A longer same-url body moves with its tier/verdict block and only when it
  // is usable and no older (BRO-4447); fullText alone left the stale tier.
  if (!adoptNewerFetchedText(target, source) && source.fullText && !target.fullText) target.fullText = source.fullText;
  if (source.llmScore != null && target.llmScore == null) {
    target.llmScore = source.llmScore;
    if (source.llmMetadata) target.llmMetadata = source.llmMetadata; // when and from what it was read
  }
  if (source.llmConfidence && !target.llmConfidence) target.llmConfidence = source.llmConfidence;
  if (source.scoreSource && !target.scoreSource) target.scoreSource = source.scoreSource;
  if (source.assignedScore != null && target.assignedScore == null) target.assignedScore = source.assignedScore;
  if (source.url && !target.url) target.url = source.url;
  for (const f of [...EXCERPT_FIELDS, 'playbillExcerpt']) {
    if (source[f] && !target[f]) target[f] = source[f];
  }
  for (const f of ['bwwThumb','dtliThumb','showScoreThumb','publishDate','originalRating']) {
    if (source[f] && !target[f]) target[f] = source[f];
  }
  return target;
}

module.exports = {
  mergeReviewData,
  mergeUniqueReviewFields,
  targetHoldsOtherArticle,
  adoptNewerFetchedText,
  FETCHED_TEXT_STATE_FIELDS,
  isWrongRunFlagged, isExclusionFlagged,
  isTransferableField,
  hasOperatorAssertion,
  OPERATOR_ASSERTION_FIELDS,
  OPERATOR_ASSERTION_KEY_PATTERN,
  NEVER_TRANSFER_PATTERN,
};
