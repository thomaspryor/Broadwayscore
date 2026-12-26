'use strict';

const { shouldRetryExpress } = require('./express-retry-decision');
const PREFIX = 'express-retry-still-thin:';

// Recheck only known shows with readable review files. An unavailable input is
// not evidence that an incident cleared.
function recoverStillThinAlerts({ conditions, loadShow, loadReviews, resolveCondition }) {
  const resolved = [];
  for (const [key, condition] of Object.entries(conditions || {})) {
    if (!key.startsWith(PREFIX) || condition.status !== 'open') continue;
    const showId = key.slice(PREFIX.length);
    try {
      const show = loadShow(showId);
      const reviewFiles = show && loadReviews(showId);
      if (!show || !reviewFiles || shouldRetryExpress({ reviewFiles, show, isRetry: true }).thin) continue;
      if (resolveCondition(key, { reason: 'review text coverage is no longer thin' })) resolved.push(key);
    } catch (err) {
      console.error(`[express-retry-queue] could not recheck ${showId}: ${err.message}`);
    }
  }
  return resolved;
}

module.exports = { recoverStillThinAlerts };
