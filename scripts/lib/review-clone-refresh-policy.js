'use strict';
// BRO-9060: what new-fix-plan does with the result of refreshing the review-texts clone. Pure so it is testable.
// status: refreshDataClone's status. actions: the parsed plan actions. force: --force given.
// Returns { refuse, unverified }: refuse = stop before planning; unverified = a null review oldValue is not trusted.
// Only an edit that must READ its oldValue depends on the clone (one that carries oldValue never reads it).
function readsReviewClone(actions) {
  return (actions || []).some((x) => x && x.type === 'review-field-edit' && !('oldValue' in x));
}
function reviewCloneVerdict({ status, actions, force }) {
  const reads = readsReviewClone(actions);
  if (status === 'unsafe') {
    if (!reads) return { refuse: false, unverified: false }; // nothing here reads the clone
    // --force lifts the refusal only; the clone is known stale, so a null read still is not trusted.
    return { refuse: !force, unverified: true };
  }
  if (status === 'unknown') return { refuse: false, unverified: reads && !force };
  return { refuse: false, unverified: false };
}
module.exports = { reviewCloneVerdict, readsReviewClone };
