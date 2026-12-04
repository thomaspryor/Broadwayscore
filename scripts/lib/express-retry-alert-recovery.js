'use strict';

const { shouldRetryExpress } = require('./express-retry-decision');
const PREFIX = 'express-retry-still-thin:';

// Only an actual, non-thin review sample can clear this condition. Missing
// shows or unreadable/empty review directories remain open for investigation.
function resolveRecoveredExpressAlerts({ conditions, loadShow, loadReviewFiles, resolveCondition }) {
  const resolved = [];
  for (const [key, incident] of Object.entries(conditions)) {
    if (!key.startsWith(PREFIX) || incident.status !== 'open') continue;
    const showId = key.slice(PREFIX.length);
    const show = loadShow(showId);
    if (!show) continue;
    let reviewFiles;
    try { reviewFiles = loadReviewFiles(showId); } catch { continue; }
    if (!Array.isArray(reviewFiles)) continue;
    if (shouldRetryExpress({ reviewFiles, show, isRetry: true }).thin) continue;
    if (resolveCondition(key, { reason: 'Express review coverage is no longer thin' })) resolved.push(key);
  }
  return resolved;
}

module.exports = { resolveRecoveredExpressAlerts };
