'use strict';
/**
 * Decide whether a batch-commercial-research progress file may be resumed.
 * BRO-9017 item 1: a progress file committed in June was resumed every
 * Saturday through December, re-adding ~25 stale rows to pending review.
 * A progress file older than MAX_AGE_DAYS is a leftover, not a resumable batch.
 */
const MAX_AGE_DAYS = 7;

function isProgressResumable(progress, now = Date.now(), maxAgeDays = MAX_AGE_DAYS) {
  if (!progress || typeof progress !== 'object' || !progress.shows) return { ok: false, reason: 'unreadable' };
  const t = Date.parse(progress.generatedAt);
  if (!Number.isFinite(t)) return { ok: false, reason: 'no-timestamp' };
  const ageDays = (now - t) / 86400000;
  if (ageDays > maxAgeDays) return { ok: false, reason: `stale (${ageDays.toFixed(0)}d old, max ${maxAgeDays}d)` };
  return { ok: true, ageDays };
}

module.exports = { isProgressResumable, MAX_AGE_DAYS };
