/**
 * Pure decision functions for clear-wrong-show-blockers.js — extracted so
 * the deletion predicate and surge guard are unit-testable without touching
 * the filesystem. See scripts/clear-wrong-show-blockers.js for the CLI.
 */

const { getAggregatorExcerpts } = require('./aggregator-excerpt-labels');

// A wrongShow=true review-text file is "useful" (kept by default) if it
// carries a score, an LLM score, or aggregator data worth preserving.
// A listing quote is worth keeping while the wrongShow flag could be wrong. Once
// the url itself names another show (urlNamesOtherShow, the evidence the BRO-7204
// tombstones also require) the quote is part of the junk: the sweep that wrote it
// matched the wrong article. bwwExcerpt and showScoreExcerpt always kept a file
// before BRO-10129 and still do, so no file becomes newly deletable here.
function hasUsefulWrongShowData(data, urlNamesOtherShow = () => false) {
  const hasScore = !!(data.assignedScore || data.originalScore);
  const hasLlmScore = !!data.llmScore;
  const hasAggData = !!(data.bwwScore || data.bwwExcerpt || data.showScoreRating || data.showScoreExcerpt);
  if (hasScore || hasLlmScore || hasAggData) return true;
  return getAggregatorExcerpts(data).length > 0 && !urlNamesOtherShow();
}

function hasMeaningfulText(data) {
  return (data.fullText || data.text || '').length > 100;
}

// includeScored=true is the aggressive mode: delete even files with scores,
// since they're attributed to the wrong show anyway. Default (conservative)
// mode only deletes pure junk — no useful data AND no meaningful text.
// urlNamesOtherShow: () => truthy when data.url names a different show; only called when it decides.
function shouldDeleteWrongShowBlocker(data, includeScored, urlNamesOtherShow) {
  if (!data || !data.wrongShow) return false;
  if (includeScored) return true;
  return !hasMeaningfulText(data) && !hasUsefulWrongShowData(data, urlNamesOtherShow);
}

// Surge guard (mirrors FIX_SURGE_THRESHOLD/--force-bulk pattern from
// clear-stale-suspected-misattribution-flags.js, card #1610): refuses an
// unattended --apply run that would delete an unusually large batch, since
// this writes unattended to the private review-texts corpus weekly.
function shouldRefuseSurge(deleteCount, threshold, forceBulk) {
  return deleteCount > threshold && !forceBulk;
}

module.exports = {
  hasUsefulWrongShowData,
  hasMeaningfulText,
  shouldDeleteWrongShowBlocker,
  shouldRefuseSurge,
};
