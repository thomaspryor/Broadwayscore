'use strict';

/**
 * cron-fire-rate.js — pure decisions for scripts/check-cron-fire-rate.js (BRO-7934).
 *
 * check-cron-health.yml asks "when did this workflow last SUCCEED?", which a
 * cron that fires 4% of the time still passes whenever one of its few runs
 * lands inside max_hours. Measured 2026-11-06..19: opening-night-completeness-check
 * (`*\/15`) fired 53 of 1,344 expected times, the _pending drain 67%, reverse
 * discovery 66%, with no alert. This module compares EXPECTED scheduled fires
 * (computed from the cron expressions in the workflow file) with ACTUAL
 * `event=schedule` runs, and separately flags cancelled scheduled runs
 * (`if: always()` does not run on cancel, so notify-failure never fires for them).
 *
 * No I/O: the CLI supplies counts from the GitHub API.
 */

const MIN = 60 * 1000;

function expandField(field, min, max) {
  const out = new Set();
  for (const part of String(field).split(',')) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) throw new Error(`unsupported cron field "${field}"`);
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-').map(Number);
      lo = a;
      hi = b === undefined ? (m[2] ? max : a) : b;
    }
    const step = m[2] ? Number(m[2]) : 1;
    if (!(step > 0)) throw new Error(`bad cron step in "${field}"`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** Parse "m h dom mon dow" into matcher sets. dow 7 is Sunday. */
function parseCron(expr) {
  const f = String(expr).trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`cron needs 5 fields: "${expr}"`);
  const dow = expandField(f[4], 0, 7);
  if (dow.has(7)) dow.add(0);
  return {
    minute: expandField(f[0], 0, 59),
    hour: expandField(f[1], 0, 23),
    dom: expandField(f[2], 1, 31),
    month: expandField(f[3], 1, 12),
    dow,
    domStar: f[2] === '*',
    dowStar: f[4] === '*',
  };
}

function matches(c, d) {
  if (!c.minute.has(d.getUTCMinutes()) || !c.hour.has(d.getUTCHours()) || !c.month.has(d.getUTCMonth() + 1)) return false;
  const domOk = c.dom.has(d.getUTCDate());
  const dowOk = c.dow.has(d.getUTCDay());
  // cron rule: when both day fields are restricted a day matches if EITHER does.
  if (!c.domStar && !c.dowStar) return domOk || dowOk;
  return domOk && dowOk;
}

/**
 * Distinct scheduled fire times (ms) in [fromMs, toMs) across all expressions.
 * @param {string[]} exprs
 */
function expectedFireTimes(exprs, fromMs, toMs) {
  const parsed = exprs.map(parseCron);
  const out = [];
  const start = Math.ceil(fromMs / MIN) * MIN;
  for (let t = start; t < toMs; t += MIN) {
    const d = new Date(t);
    if (parsed.some((c) => matches(c, d))) out.push(t);
  }
  return out;
}

/**
 * Verdict for one workflow.
 * @param {{workflow:string, expected:number, actual:number, cancelled?:number,
 *          minExpected?:number, minRatio?:number, cancelRatio?:number, minCancelled?:number}} a
 * @returns {{workflow:string, expected:number, actual:number, ratio:number|null,
 *            cancelled:number, shortfall:boolean, cancelAlert:boolean, status:string}}
 */
// BRO-8492: opening-night-orchestrator/poller are cancelled ON PURPOSE (Express takeover, press-night priority,
// go-live-now, an owner kill) and re-dispatched (BRO-4461), so 30-40% cancelled is routine there. The same
// 25% share that flags a workflow killed by a timeout or concurrency group filed this card four times in
// 30 days. For these only a near-total cancel share (a real break) alerts; hangs have their own timeout alert.
const DELIBERATELY_PREEMPTED = new Set(['opening-night-orchestrator.yml', 'opening-night-poller.yml']);
const PREEMPTED_CANCEL_RATIO = 0.75;

function fireRateVerdict(a) {
  const minExpected = a.minExpected ?? 4;
  const minRatio = a.minRatio ?? 0.5;
  const minCancelled = a.minCancelled ?? 3;
  const cancelRatio = a.cancelRatio ?? (DELIBERATELY_PREEMPTED.has(a.workflow) ? PREEMPTED_CANCEL_RATIO : 0.25);
  const expected = a.expected | 0;
  const actual = a.actual | 0;
  const cancelled = a.cancelled | 0;
  const ratio = expected > 0 ? actual / expected : null;
  const shortfall = expected >= minExpected && ratio < minRatio;
  const cancelAlert = cancelled >= minCancelled && actual > 0 && cancelled / actual >= cancelRatio;
  let status = 'ok';
  if (expected === 0) status = 'no-expected-fires';
  else if (expected < minExpected) status = 'too-few-expected-to-judge';
  else if (shortfall) status = 'shortfall';
  return { workflow: a.workflow, expected, actual, ratio, cancelled, shortfall, cancelAlert, status };
}

/**
 * BRO-9755: a rolling 14-day count cannot clear for days after a fix lands: the old low days must age out.
 * process-feedback.yml's redispatch (BRO-9481) restored ~18 runs a day on Dec 17, yet the 14-day row read 2%,
 * then 31%, then 42%, and each new percent in the title filed a new card (BRO-8360, BRO-8513, BRO-9716).
 * For a redispatch-covered workflow, when the trailing window (default 3 days) already meets the same ratio
 * of its band, the long window is only catching up: not a shortfall. A stalled sweep fails the recent test too.
 * @param {{expectedPerDay:number, recentActual:number|null, recentDays:number, minRatio:number}} a
 */
function recoveringWindow(a) {
  if (a.recentActual == null || !(a.expectedPerDay > 0) || !(a.recentDays > 0)) return false;
  // The long window must be longer than the trailing one, or the trailing runs reach outside what is being judged.
  if (a.days != null && !(a.days > a.recentDays)) return false;
  // Volume over 3 days is not enough: a sweep that ran 1.5 days and then died must not read as recovering, so the
  // last day alone has to meet the ratio too (REVIEW 2026-12-22: Codex, Gemini, Claude all flagged these).
  if (a.lastDayActual !== undefined && (a.lastDayActual == null || a.lastDayActual < a.expectedPerDay * a.minRatio)) return false;
  return a.recentActual >= a.expectedPerDay * a.recentDays * a.minRatio;
}

module.exports = { parseCron, expectedFireTimes, fireRateVerdict, recoveringWindow, DELIBERATELY_PREEMPTED };
