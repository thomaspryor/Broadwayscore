'use strict';

/**
 * BRO-7898: a byline-less aggregator stub must not outlive the outlet's real review.
 *
 * The rebuild drops an Unknown-critic row when a NAMED critic's row is kept at
 * the same outlet (skippedUnknownCriticDedup). When the outlet's real, complete
 * review is itself excluded as a known syndication secondary (Chris Jones:
 * Chicago Tribune primary, NY Daily News secondary), nothing named is kept at
 * that outlet, so the stub (BWW roundup excerpt, no critic, no URL) went live
 * and the outlet counted twice (Tribune 79 + stub 61).
 *
 * Pure decisions, required by rebuild-all-reviews.js and its test.
 */

const STUB_TIERS = new Set(['truncated', 'excerpt', 'stub']);
const MIN_COMPLETE_CHARS = 1000;

function isUnknownCritic(data) {
  return /^(unknown|unnamed)$/i.test(String((data && data.criticName) || 'unknown').trim());
}

/** True when `data` is a named, complete review (not a stub): the kind whose exclusion leaves the outlet without a real row. */
function isCompleteNamedReview(data) {
  if (!data || isUnknownCritic(data)) return false;
  if (STUB_TIERS.has(String(data.contentTier || '').toLowerCase())) return false;
  return String(data.fullText || '').length >= MIN_COMPLETE_CHARS;
}

/** True when `data` is an aggregator stub with no usable article text of its own. */
function isBylinelessAggregatorStub(data) {
  if (!data || !isUnknownCritic(data)) return false;
  if (data.isFullReview === true) return false;
  return String(data.fullText || '').length < MIN_COMPLETE_CHARS;
}

/**
 * Record an excluded-as-syndicated file. Call from each syndication exclusion.
 * @param {Set<string>} set per-show set of outlet keys
 */
function noteSyndicatedExclusion(set, outletKey, data) {
  if (outletKey && isCompleteNamedReview(data)) set.add(outletKey);
}

/** True when the stub should be dropped because its outlet's real review was excluded as a syndicated duplicate. */
function dropStubBesideSyndicated(set, outletKey, data) {
  return !!outletKey && set.has(outletKey) && isBylinelessAggregatorStub(data);
}

module.exports = { isCompleteNamedReview, isBylinelessAggregatorStub, noteSyndicatedExclusion, dropStubBesideSyndicated };
