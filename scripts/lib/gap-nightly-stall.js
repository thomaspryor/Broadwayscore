'use strict';
/**
 * gap-nightly-stall.js (BRO-8627) — pure stall decision for the gap-recovery
 * nightly. Nov 2026: the owner batch held the whole-run lock and the nightly
 * was "busy" 5+ nights with nothing alerting.
 *
 * A NIGHT is one UTC date. It is productive when any of its rows is
 * status "ran" with recovered > 0 (two rows the same date, e.g. a 03:00 retry
 * plus the 06:30 job, are one night). dry_run and disabled rows are ignored:
 * a dry run is not a night, and "disabled" is the owner's kill switch.
 * Stall = the last 2 nights are both unproductive (busy, failed, ran with 0),
 * or the latest real row is older than STALL_STALE_HOURS.
 *
 * BRO-8737: nights are SCHEDULED rows only (gap-nightly-health.rowTrigger). A manual
 * (kickstart) run is not a night; but its recoveries back off the same reviews for ~36h, so a
 * manual row that recovered something makes the NEXT scheduled night count as productive
 * instead of letting that quiet night read as a stall. Staleness is judged on scheduled rows too:
 * a hand run proves nothing about the 01:30 job.
 *
 * The alert rides on the nightly row's `alerts` (shown in the morning digest
 * every day the condition holds; see gap-recovery-nightly.js header), and
 * scripts/check-gap-nightly-stall.js runs it standalone.
 */

const STALL_NIGHTS = 2;
const STALL_STALE_HOURS = 30;
const MANUAL_CREDIT_HOURS = 36;

const { isScheduled } = require('./gap-nightly-health');

const isReal = (r) => r && r.status !== 'dry_run' && r.status !== 'disabled';
const dayOf = (r) => String(r.ts || '').slice(0, 10);
const productive = (r) => r.status === 'ran' && Number(r.recovered) > 0;

/** @returns {Array<{day:string, productive:boolean, statuses:string[]}>} oldest first */
function groupNights(rows) {
  const byDay = new Map();
  let manualCredit = NaN; // ts of a manual run that recovered something since the last scheduled row
  for (const r of (rows || []).filter(isReal)) {
    if (!isScheduled(r)) { if (productive(r)) manualCredit = Date.parse(r.ts); continue; }
    const d = dayOf(r);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    const n = byDay.get(d) || { day: d, productive: false, statuses: [] };
    // The credit is for a night that RAN but found the manual run's reviews backed off; a busy night stays unproductive.
    // Credit expires with the ~36h retry backoff it compensates for.
    const credited = r.status === 'ran' && Date.parse(r.ts) - manualCredit <= MANUAL_CREDIT_HOURS * 3600e3;
    n.productive = n.productive || productive(r) || credited;
    manualCredit = NaN;
    n.statuses.push(r.status);
    byDay.set(d, n);
  }
  return [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

/**
 * @param {Array} rows nightly rows (oldest first, any status)
 * @param {number} nowMs evaluation time (pass the row's own ts when replaying)
 * @returns {{key:string, text:string}|null}
 */
function stallAlert(rows, nowMs = Date.now(), { nights = STALL_NIGHTS, staleHours = STALL_STALE_HOURS } = {}) {
  const real = (rows || []).filter((r) => isReal(r) && isScheduled(r));
  if (!real.length) return null;
  // A row with an unparseable ts must not mask staleness: judge age on the newest parseable one.
  const dated = real.filter((r) => Number.isFinite(Date.parse(r.ts)));
  if (!dated.length) return { key: 'nightly_stalled', text: 'the nightly recovery ledger has no readable timestamps; check the Mac\'s scheduled job' };
  const last = dated[dated.length - 1];
  const ageH = (nowMs - Date.parse(last.ts)) / 3600e3;
  if (Number.isFinite(ageH) && ageH > staleHours) {
    return { key: 'nightly_stalled', text: `the nightly recovery has not recorded a run in ${Math.floor(ageH)} hours; check the Mac's scheduled job` };
  }
  const ns = groupNights(rows); // all rows: manual recoveries credit the next scheduled night
  if (ns.length < nights) return null;
  const tail = ns.slice(-nights);
  if (tail.some((n) => n.productive)) return null;
  const what = [...new Set(tail.flatMap((n) => n.statuses))].map((s) => (s === 'busy' ? 'skipped (another recovery held the lock)' : s === 'failed' ? 'failed' : 'recovered nothing')).join(', ');
  return { key: 'nightly_stalled', text: `the nightly recovery has recovered nothing for ${nights} nights in a row (${what}); the last good night was ${[...ns].reverse().find((n) => n.productive)?.day || 'never'}` };
}

module.exports = { stallAlert, groupNights, STALL_NIGHTS, STALL_STALE_HOURS };
