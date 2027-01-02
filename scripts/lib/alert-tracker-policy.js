'use strict';

// BRO-10472: these alerts summarize work already on the board. Filing another
// card cannot clear the condition (and makes an issue-cap breach worse).
// Keep the policy at the routing boundary, shared with legacy digest/drain
// readers, so rows queued before this rule cannot re-create the trackers.
const NO_TRACKER_KEYS = new Set(['priority-queue:overdue', 'linear:issue-cap']);
const AGGREGATE_TITLE_RE = /^(?:(?:Fix: )?BSC Daily: )?(?:Overdue P0\/P1 queue: \d+ P0 older|Linear board near its free-plan issue cap(?:$|\s*\())/;

function isNoTrackerAlert({ conditionKey, title, description, noTracker } = {}) {
  if (noTracker === true || NO_TRACKER_KEYS.has(conditionKey)) return true;
  // Old cards and queued digest rows sometimes retained only their title.
  if (AGGREGATE_TITLE_RE.test(String(title || ''))) return true;
  return /^\s*\[conditionKey:(priority-queue:overdue|linear:issue-cap)\]\s*$/m.test(String(description || ''));
}

module.exports = { isNoTrackerAlert };
