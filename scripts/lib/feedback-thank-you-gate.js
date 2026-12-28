'use strict';

/**
 * Whether a reader message gets its thank-you drafted at intake.
 *
 * Only when there is nothing to do about it (feedback-needs-work.js) and it is
 * not spam. Anything that starts work gets one reply, drafted when that work
 * closes and saying what happened (BRO-10023), so a thank-you can never stand
 * in for the work.
 *
 * Takes only the settled item, never a dispatch result: whether the work later
 * succeeds must not change this decision (BRO-129).
 */
function shouldSendThankYouNow(item) {
  if (!item) return false;
  return item.needsWork === false && item.nothingToDo !== 'spam';
}

module.exports = { shouldSendThankYouNow };
