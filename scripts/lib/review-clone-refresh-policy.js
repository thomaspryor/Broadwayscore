'use strict';
// BRO-9060: what new-fix-plan does with the result of refreshing the review-texts clone. Pure so it is testable.
// status: refreshDataClone's status. actions: the parsed plan actions. force: --force given.
// Returns { refuse, unverified }: refuse = stop before planning; unverified = a null review oldValue is not trusted.
// A plan that touches review texts at all depends on the clone (oldValue reads, file-op sources, lane routing);
// a data-only plan does not, so a dirty review-texts clone must not block it.
const touchesReviews = (actions) => (actions || []).some((x) => x && (x.type === 'review-field-edit' || x.type === 'review-file-op'));
const readsOldValue = (actions) => (actions || []).some((x) => x && x.type === 'review-field-edit' && !('oldValue' in x));
function reviewCloneVerdict({ status, actions, force }) {
  if (status === 'unsafe') {
    if (!touchesReviews(actions)) return { refuse: false, unverified: false };
    // --force lifts the refusal only; the clone is known stale, so a null read still is not trusted.
    return { refuse: !force, unverified: readsOldValue(actions) };
  }
  if (status === 'unknown') return { refuse: false, unverified: readsOldValue(actions) && !force };
  return { refuse: false, unverified: false };
}
// BRO-8595: the mirror case. A review-texts-only plan never reads core data (shows.json etc.), so another
// session's uncommitted shows.json edit in the core clone must not refuse it. Any other action type may.
const touchesCoreData = (actions) => (actions || []).some((x) => x && x.type !== 'review-field-edit' && x.type !== 'review-file-op');
module.exports = { reviewCloneVerdict, touchesReviews, readsOldValue, touchesCoreData };
