'use strict';

const { criticProfileKey } = require('./url-slug');
const { displayCriticName } = require('./critic-display-name');

/** Return unbaselined pairs that still produce separate critic pages at rebuild. */
function newSplitPairs(pairs, baseline) {
  const resolved = (p) => {
    const keys = new Set();
    // Review counts only suggest a canonical. A verified alias can point the
    // other way, so compare the actual emitted pages on BOTH sides (BRO-7855).
    for (const page of [p.canonical, p.variant]) {
      for (const name of page.spellings || [page.name]) {
        for (const outlet of page.outlets?.length ? page.outlets : [undefined]) {
          const display = displayCriticName(name, outlet);
          const key = display && criticProfileKey(display);
          if (!key) return false;
          keys.add(key);
        }
      }
    }
    return keys.size === 1;
  };
  return pairs.filter(p => !baseline.has(p.key) && !resolved(p));
}

// Unvoted 'review' pairs the gate tolerates while the settler works through them. The settler clears up to 10 a day and
// the live corpus has never shown more than 2 new ones at once, so more than this means the settler is not running.
const MAX_PENDING_REVIEW = 5;
// The settler stamps lastRunAt on every daily run. Older than this with pairs waiting means it stopped.
const MAX_SETTLER_SILENT_DAYS = 3;

/**
 * BRO-9034: which new split pairs need attention. The model vote (settle-critic-splits.js) runs once a day but the live
 * gate runs after every rebuild, so a new 'review' pair turned the gate red for hours, and one the vote could not settle
 * (retry in 30 days, unsettled, blocked) stayed red though its settled outcome is "keep both pages".
 *   failing  every 'merge' pair (the self-heal just before the gate should have written its alias), plus all pending
 *            pairs once there are more than maxPending
 *   voted    'review' pairs with a counted vote on record: the settler owns them
 *   pending  'review' pairs still waiting for a counted vote (an outage leaves a pair here)
 */
function triageSplitPairs(pairs, baseline, votes, { maxPending = MAX_PENDING_REVIEW, lastRunAt = null, now = Date.now() } = {}) {
  const fresh = newSplitPairs(pairs, baseline);
  // Only results that mean "keep both pages" count. A recorded 'merged' or 'distinct' on a pair that still splits
  // pages means the alias or distinct entry did not take, and nothing re-asks it, so it must keep failing.
  const isVoted = (p) => {
    const v = (votes || {})[p.key] || {};
    return p.verdict === 'review' && v.attempts > 0 && ['retry', 'unsettled', 'blocked'].includes(v.result);
  };
  const voted = fresh.filter(isVoted);
  const lost = (p) => ['merged', 'distinct'].includes(((votes || {})[p.key] || {}).result);
  const pending = fresh.filter(p => p.verdict === 'review' && !isVoted(p) && !lost(p));
  const stopped = now - Date.parse(lastRunAt) > MAX_SETTLER_SILENT_DAYS * 86400000; // no stamp yet -> NaN -> false
  const failing = fresh.filter(p => p.verdict !== 'review' || lost(p) || ((stopped || pending.length > maxPending) && !isVoted(p)));
  return { failing, voted, pending };
}

module.exports = { newSplitPairs, triageSplitPairs, MAX_PENDING_REVIEW, MAX_SETTLER_SILENT_DAYS };
