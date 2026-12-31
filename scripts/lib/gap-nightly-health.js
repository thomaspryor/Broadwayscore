'use strict';
/**
 * gap-nightly-health.js (BRO-8737) — pure health rules for the gap-recovery nightly,
 * added after the 2026-12-03 audit found five silent-failure paths:
 *
 *   trigger            'scheduled' | 'manual' on every row. A `launchctl kickstart` run wrote a
 *                      row indistinguishable from the 01:30 one; stall/progress rules now read
 *                      scheduled rows only (legacy rows: inferred from the runId start time).
 *   backlog_not_shrinking  the open count fell < 3% over the last 7 days of scheduled nights.
 *   nightly_busy_streak    2+ scheduled nights in a row skipped because another run held the lock,
 *                      naming the holder (pid + command).
 *   pending_push_stuck_files  recovered texts still not uploaded > 24h after the next run's retry.
 *   plist_drift        the env launchd gave this run differs from the repo plist.
 *   browser_launch_failed  every browser attempt failed to launch the browser program (BRO-8841)
 *   browser_login_needed   the browser route could not start on a scheduled night (no logged-in
 *                      session); once per streak, not every night.
 *
 * Dependency-free on purpose: the morning digest loads gap-recovery-nightly, which loads this.
 */

const SCHEDULE_DEFAULT = { hour: 1, minute: 30 };
// A scheduled run starts at the calendar time; launchd fires a missed one on wake, so allow a window.
const SCHEDULE_WINDOW_MIN = 4 * 60;
const LEGACY_TZ = 'America/New_York'; // the Mac's zone; legacy rows carry no trigger
const PROGRESS_DAYS = 7;
const PROGRESS_MIN_DROP = 0.03;
const PROGRESS_MIN_NIGHTS = 5;
const BUSY_STREAK_NIGHTS = 2;
const LAUNCHD_LABEL = 'com.broadwayscore.gap-recovery-nightly';

/** Minutes past local midnight of `ms` in `tz` (undefined = this process's zone). */
function localMinutes(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  const get = (t) => Number((parts.find((p) => p.type === t) || {}).value);
  return get('hour') * 60 + get('minute');
}

/** True when `ms` (local in `tz`) is within SCHEDULE_WINDOW_MIN after the calendar time. */
function inScheduleWindow(ms, { schedule = SCHEDULE_DEFAULT, tz, windowMin = SCHEDULE_WINDOW_MIN } = {}) {
  if (!Number.isFinite(ms)) return false;
  const at = schedule.hour * 60 + schedule.minute;
  const since = (localMinutes(ms, tz) - at + 1440) % 1440;
  return since < windowMin;
}

/**
 * Tonight's trigger. Scheduled = launched by launchd (the plist's GAP_NIGHTLY_TRIGGER=scheduled,
 * or launchd's XPC_SERVICE_NAME for a plist loaded before that key existed) AND started in the
 * calendar window. A kickstart is launchd too, so the time decides it.
 */
function decideTrigger({ env = {}, startMs, schedule = SCHEDULE_DEFAULT, tz } = {}) {
  if (env.GAP_NIGHTLY_TRIGGER === 'catchup') return 'manual'; // BRO-10359: inherits launchd's env, credited to the night it follows
  const viaLaunchd = env.GAP_NIGHTLY_TRIGGER === 'scheduled' || env.XPC_SERVICE_NAME === LAUNCHD_LABEL;
  return viaLaunchd && inScheduleWindow(startMs, { schedule, tz }) ? 'scheduled' : 'manual';
}

/** Run start from a runId like "nightly-2026-12-03T0630-92923" (UTC), else NaN. */
function runIdStartMs(runId) {
  const m = /^nightly-(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})-/.exec(String(runId || ''));
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:00Z`) : NaN;
}

/** A row's trigger: recorded, else inferred from when it started (runId, else ts) in the Mac's zone. */
function rowTrigger(r) {
  if (!r) return 'manual';
  if (r.trigger === 'scheduled' || r.trigger === 'manual') return r.trigger;
  const s = runIdStartMs(r.runId);
  return inScheduleWindow(Number.isFinite(s) ? s : Date.parse(r.ts), { tz: LEGACY_TZ }) ? 'scheduled' : 'manual';
}

const isScheduled = (r) => rowTrigger(r) === 'scheduled';
const isReal = (r) => r && r.status !== 'dry_run' && r.status !== 'disabled';
const dayOf = (r) => String(r.ts || '').slice(0, 10);
// openLive (BRO-8736) once both ends of the window carry it; a mixed window compares openTotal to openTotal.
const openOf = (r, field = 'openTotal') => r[field];

/** Scheduled real rows grouped one per UTC date: [{day, rows}] oldest first. */
function scheduledNights(rows) {
  const by = new Map();
  for (const r of (rows || []).filter((x) => isReal(x) && isScheduled(x))) {
    const d = dayOf(r);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    if (!by.has(d)) by.set(d, { day: d, rows: [] });
    by.get(d).rows.push(r);
  }
  return [...by.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

const fmt = (n) => Number(n).toLocaleString('en-US');

const BUCKET_LABEL = {
  openWaiting: 'waiting on a retry timer or a blocked route',
  needsDecision: 'older reviews out of automatic options, no longer retried (closed nightly once the evidence rule is met)',
  reopened: 'recovered then reopened this week because the text was lost again',
  recheck_recent: 'recent-show reviews with nothing left to try',
  given_up_historic: 'older reviews with nothing left to try',
  adapter_off: 'reviews whose logged-in browser route is switched off',
  probably_complete: 'reviews that are probably complete already',
};

/** The biggest blocking bucket on `last`, plus the window's reopen total. Pure. */
function biggestBucket(last, reopenedInWindow) {
  const cands = [];
  for (const k of ['openWaiting', 'needsDecision']) if (Number(last[k]) > 0) cands.push([k, Number(last[k])]);
  for (const [k, v] of Object.entries(last.parked || {})) if (k !== 'excluded' && Number(v) > 0) cands.push([k, Number(v)]);
  if (reopenedInWindow > 0) cands.push(['reopened', reopenedInWindow]);
  cands.sort((a, b) => b[1] - a[1]);
  return cands.length ? { bucket: cands[0][0], count: cands[0][1], label: BUCKET_LABEL[cands[0][0]] || cands[0][0] } : null;
}

/**
 * Rule 1: the owner-facing open count (openLive once it exists, else openTotal) has not fallen
 * PROGRESS_MIN_DROP over the last PROGRESS_DAYS days of scheduled nights. Needs PROGRESS_MIN_NIGHTS
 * scheduled nights in the window (busy/failed nights count: the nightly not working is the point)
 * and two of them with a count. Baseline = the earliest scheduled count in the window.
 * @param {Array} rows nightly rows including tonight's, oldest first
 */
function progressAlert(rows, nowMs = Date.now(), { days = PROGRESS_DAYS, minDrop = PROGRESS_MIN_DROP, minNights = PROGRESS_MIN_NIGHTS } = {}) {
  const since = nowMs - days * 86400e3;
  const nights = scheduledNights(rows).filter((n) => n.rows.some((r) => Date.parse(r.ts) > since && Date.parse(r.ts) <= nowMs));
  if (nights.length < minNights) return null;
  const inWin = nights.flatMap((n) => n.rows).filter((r) => Date.parse(r.ts) > since);
  const has = (f) => (r) => Number.isFinite(r[f]) && r[f] >= 0;
  const withTotal = inWin.filter(has('openTotal'));
  const field = withTotal.length && withTotal.every(has('openLive')) ? 'openLive' : 'openTotal';
  const counted = inWin.filter(has(field));
  if (counted.length < 2) return null;
  const first = counted[0];
  const last = counted[counted.length - 1];
  // Judged only on tonight's own scheduled row with a fresh count: a busy/failed/manual row carries no
  // new count (the busy-streak/stall alerts cover those), and must not repeat yesterday's verdict.
  if (last !== (rows || [])[(rows || []).length - 1]) return null;
  if (!(openOf(first, field) > 0)) return null;
  const drop = (openOf(first, field) - openOf(last, field)) / openOf(first, field);
  if (drop >= minDrop) return null;
  const reopened = nights.flatMap((n) => n.rows).reduce((s, r) => s + Math.max(0, Number(r.reopened || 0) - Number(r.superseded || 0) - Number(r.removed || 0)), 0);
  const recovered = nights.flatMap((n) => n.rows).reduce((s, r) => s + Number(r.recovered || 0), 0);
  const b = biggestBucket(last, reopened);
  const moved = openOf(last, field) <= openOf(first, field) ? `went from ${fmt(openOf(first, field))} to ${fmt(openOf(last, field))}` : `grew from ${fmt(openOf(first, field))} to ${fmt(openOf(last, field))}`;
  return {
    key: 'backlog_not_shrinking',
    text: `the reviews still missing full text ${moved} over the last ${days} days (${nights.length} scheduled nights; less than a ${Math.round(minDrop * 100)}% drop) although ${fmt(recovered)} were recovered${b ? `; the biggest blocker is ${fmt(b.count)} ${b.label}` : ''}`,
    bucket: b ? b.bucket : null,
  };
}

/** Rule 4: the last BUSY_STREAK_NIGHTS+ scheduled nights were all busy; names the lock holder. */
function busyStreakAlert(rows, { nights = BUSY_STREAK_NIGHTS } = {}) {
  // About tonight only: an old busy streak must not mask a later missed or stalled schedule.
  const tonight = (rows || [])[(rows || []).length - 1];
  if (!tonight || tonight.status !== 'busy' || !isScheduled(tonight)) return null;
  const ns = scheduledNights(rows);
  let streak = 0;
  for (let i = ns.length - 1; i >= 0 && ns[i].rows.every((r) => r.status === 'busy'); i--) streak++;
  if (streak < nights) return null;
  const lastBusy = ns[ns.length - 1].rows[ns[ns.length - 1].rows.length - 1];
  const h = lastBusy.busyHolder;
  const who = h && h.pid
    ? `process ${h.pid}${h.command ? ` (${String(h.command).slice(0, 120)})` : h.label ? ` (${h.label})` : ''}${h.since ? `, holding it since ${h.since}` : ''}`
    : 'a process the run did not record';
  return { key: 'nightly_busy_streak', text: `the nightly recovery was skipped ${streak} scheduled nights in a row because another recovery run held the lock: ${who}; stop it or let it finish` };
}

/** Rule 3: recovered texts still waiting to upload after the retry; lists the review files. */
function pendingStuckFilesAlert(files) {
  const f = (files || []).filter(Boolean);
  if (!f.length) return null;
  const shown = f.slice(0, 5).join(', ');
  return { key: 'pending_push_stuck_files', text: `${f.length} recovered text${f.length === 1 ? ' is' : 's are'} still not uploaded more than a day later, after tonight's retry: ${shown}${f.length > 5 ? ` and ${f.length - 5} more` : ''}` };
}

/** Browser-route attempts that could not start a browser (no GUI session, ioreg, no cookie jar). */
function browserUnavailableCount(row) {
  return browserBlocked(row).count;
}

/** {blocked, count}: the run's browser gate was shut (row.browserGate) or attempts recorded browser_unavailable. */
const gateShut = (row) => !!(row && row.browserGate);

function browserBlocked(row) {
  const gate = !!(row && row.browserGate);
  const o = ((row && row.byStrategy) || {}).BROWSER_SESSION;
  let n = 0;
  let launch = 0;
  for (const [k, v] of Object.entries((o && o.outcomes) || {})) {
    // cookie_renew_lock_held is another process renewing cookies for a moment, not a missing session.
    if (k.startsWith('browser_unavailable') && !k.includes('cookie_renew_lock_held')) {
      n += Number(v) || 0;
      // BRO-8841: the browser program itself would not start (missing install), not a login problem.
      if (k.includes('launch_failed')) launch += Number(v) || 0;
    }
  }
  return { blocked: gate || n > 0, count: n, launchFailed: launch };
}

/**
 * Rule 6: browser route unavailable on a scheduled night. Once per streak: only the first
 * scheduled run night of a streak carries the alert (the previous scheduled run had none).
 */
function browserLoginAlert(rows) {
  const runs = (rows || []).filter((r) => (r.status === 'ran' || r.status === 'failed') && isScheduled(r));
  if (!runs.length) return null;
  const last = runs[runs.length - 1];
  // Only tonight's own scheduled run row: a busy/manual row tonight must not repeat yesterday's alert.
  if (last !== rows[rows.length - 1]) return null;
  const b = browserBlocked(last);
  if (!b.blocked) return null;
  if (runs.length > 1 && browserBlocked(runs[runs.length - 2]).blocked) return null;
  const n = b.count;
  if (!gateShut(last) && n > 0 && b.launchFailed === n) {
    return { key: 'browser_launch_failed', text: `the browser program on the Mac would not start, so ${fmt(n)} subscriber review${n === 1 ? '' : 's'} could not be tried tonight; the next run tries to reinstall it, and the nightly log has the exact error (shown once until it recovers)` };
  }
  return { key: 'browser_login_needed', text: `the Mac needs a logged-in session for the browser route${n ? `: ${fmt(n)} subscriber review${n === 1 ? '' : 's'} could not be tried tonight` : ', so tonight no subscriber review could be tried'} (shown once until it recovers)` };
}

/**
 * pid/label/since of the run-lock holder (RunLockBusyError.holder) plus its command line, for the
 * busy-streak alert. IO via `ps` (built-in child_process only); `run` is injectable for tests.
 */
function lockHolderInfo(h, run) {
  if (!h || !h.pid) return null;
  let command = null;
  try {
    const exec = run || ((pid) => require('child_process').spawnSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 }).stdout);
    command = String(exec(h.pid) || '').trim().slice(0, 200) || null;
  } catch { /* gone */ }
  return { pid: h.pid, label: h.label || null, since: h.acquiredAt || null, command };
}

/** EnvironmentVariables of a launchd plist (string values only). Pure. */
function plistEnv(text) {
  const m = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(String(text || ''));
  const env = {};
  if (!m) return env;
  const body = m[1].replace(/<!--[\s\S]*?-->/g, '');
  for (const kv of body.matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g)) env[kv[1]] = kv[2];
  return env;
}

/** StartCalendarInterval {hour, minute} of a plist, or the default. Pure. */
function plistSchedule(text) {
  const m = /<key>StartCalendarInterval<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(String(text || ''));
  if (!m) return SCHEDULE_DEFAULT;
  const h = /<key>Hour<\/key>\s*<integer>(\d+)<\/integer>/.exec(m[1]);
  const mi = /<key>Minute<\/key>\s*<integer>(\d+)<\/integer>/.exec(m[1]);
  return { hour: h ? Number(h[1]) : SCHEDULE_DEFAULT.hour, minute: mi ? Number(mi[1]) : SCHEDULE_DEFAULT.minute };
}

/**
 * Rule 5: keys whose value in this run's env differs from the repo plist. Judged only for a
 * launchd run (XPC_SERVICE_NAME is the label); a hand run has no plist env. Pure.
 * @returns {Array<{key:string, want:string, got:string|null}>}
 */
function plistDrift(repoPlistText, env = {}) {
  if (env.XPC_SERVICE_NAME !== LAUNCHD_LABEL) return [];
  const want = plistEnv(repoPlistText);
  const out = [];
  for (const [k, v] of Object.entries(want)) {
    const got = env[k] == null ? null : String(env[k]);
    if (got !== v) out.push({ key: k, want: v, got });
  }
  return out;
}

function plistDriftAlert(drift) {
  if (!drift || !drift.length) return null;
  const what = drift.slice(0, 6).map((d) => `${d.key} is ${d.got == null ? 'missing' : d.got} (repo: ${d.want})`).join(', ');
  return { key: 'plist_drift', text: `the Mac's nightly job is running with old settings: ${what}; reinstall it from scripts/launchd/com.broadwayscore.gap-recovery-nightly.plist` };
}

module.exports = {
  SCHEDULE_DEFAULT,
  SCHEDULE_WINDOW_MIN,
  PROGRESS_DAYS,
  PROGRESS_MIN_DROP,
  BUSY_STREAK_NIGHTS,
  LAUNCHD_LABEL,
  localMinutes,
  inScheduleWindow,
  decideTrigger,
  rowTrigger,
  isScheduled,
  scheduledNights,
  biggestBucket,
  progressAlert,
  busyStreakAlert,
  pendingStuckFilesAlert,
  browserUnavailableCount,
  browserBlocked,
  browserLoginAlert,
  lockHolderInfo,
  plistEnv,
  plistSchedule,
  plistDrift,
  plistDriftAlert,
};
