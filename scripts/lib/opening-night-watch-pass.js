/**
 * opening-night-watch-pass.js (BRO-7152): the repeat passes of the opening-night live watch.
 *
 * The "Opening night live watch (Broadway)" scheduled task used to repeat its checks by sleeping
 * 30 minutes inside one cloud run; background work there can be killed once the reply ends, and on
 * 2026-10-21 the watch stopped after one pass. The repeats now belong to press-night-watchdog.yml
 * (every 10 min from the lane start to embargo +3h, live on Broadway nights). Every 30 minutes of
 * that watch it records a pass line in the routine-log ledger (BRO-6130), under the same
 * "Opening-night watch <night>" title the scheduled task logs its first pass with.
 *
 * Pure helpers only; scripts/press-night-watchdog.js does the posting.
 */
'use strict';

const PASS_EVERY_MIN = 30;
const MIN = 60 * 1000;

// The ledger title the scheduled task uses. Always the opening night, never today's date: the
// watch crosses midnight UTC (and sometimes ET), and the title must not move with it.
function ledgerTitle(night) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(night))) throw new Error(`night must be YYYY-MM-DD, got ${night}`);
  return `Opening-night watch ${night}`;
}

// A pass is due on the first tick, then once PASS_EVERY_MIN has gone by since the last one posted.
function passDue(lastPostMs, nowMs, everyMin = PASS_EVERY_MIN) {
  if (!Number.isFinite(lastPostMs)) return true;
  return nowMs - lastPostMs >= everyMin * MIN;
}

// Whether this tick posts a pass: posting is on, and a pass is due or this is the watch's last tick.
function shouldPost({ posting, lastPassMs, nowMs, last }) {
  return !!posting && (last || passDue(lastPassMs, nowMs));
}

// The pass counter after one post attempt. outcome: 'ok' (recorded), 'timeout' (Linear did not
// answer in time; the comment may still land, so it counts as posted to avoid a duplicate next
// tick) or 'failed' (not recorded; the next tick retries under the same number).
function afterPost({ lastPassMs, passN }, outcome, nowMs) {
  if (outcome === 'ok' || outcome === 'timeout') return { lastPassMs: nowMs, passN: passN + 1 };
  return { lastPassMs, passN };
}

// The ledger comment body for one pass. `row` is the watchdog's tick summary
// ({ at, sinceEmbargoMin, found, live, pending[], dropped[], pipelineActive }) plus its actions and notes.
function formatPass({ showId, night, n, row, actions = [], notes = [], final = false }) {
  const pending = Array.isArray(row.pending) && row.pending.length ? row.pending.join(', ') : 'none';
  const dropped = Array.isArray(row.dropped) && row.dropped.length ? row.dropped.join(', ') : '';
  const lines = [
    `WATCHDOG PASS ${n}${final ? ' (final)' : ''}: ${showId} ${night}`,
    `At ${row.at} (${row.sinceEmbargoMin >= 0 ? '+' : ''}${row.sinceEmbargoMin} min from the embargo).`,
    `Review files found: ${row.found}. Live on the site: ${row.live}. Still waiting: ${pending}.`,
    ...(dropped ? [`DROPPED after scoring (scored, then gone after a rebuild): ${dropped}.`] : []),
    `Pipeline running: ${row.pipelineActive ? 'yes' : 'no'}. Actions: ${actions.length ? actions.join('; ') : 'none'}.`,
  ];
  if (notes.length) lines.push(`Notes: ${notes.join('; ')}.`);
  if (final) lines.push('The watchdog has stopped (embargo +3h). The 06:47 ET morning-after audit covers the rest.');
  return lines.join('\n');
}

module.exports = { PASS_EVERY_MIN, ledgerTitle, passDue, shouldPost, afterPost, formatPass };
