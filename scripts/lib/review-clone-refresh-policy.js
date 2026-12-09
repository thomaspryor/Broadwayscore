'use strict';
// BRO-9060: what new-fix-plan does with the result of refreshing the review-texts clone. Pure so it is testable.
// status: refreshDataClone's status. hasReviewEdit: the plan reads a review oldValue. force: --force given.
// Returns { refuse, unverified }: refuse = stop before planning; unverified = a null review oldValue is not trusted.
function reviewCloneVerdict({ status, hasReviewEdit, force }) {
  if (status === 'unsafe') {
    if (!hasReviewEdit) return { refuse: false, unverified: false }; // nothing here reads the clone
    return force ? { refuse: false, unverified: false } : { refuse: true, unverified: false };
  }
  if (status === 'unknown') return { refuse: false, unverified: !force };
  return { refuse: false, unverified: false };
}
module.exports = { reviewCloneVerdict };
