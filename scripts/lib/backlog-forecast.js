'use strict';
/**
 * backlog-forecast.js — BRO-8898: "will this backlog actually finish?" Pure functions, no I/O.
 *
 * Every missing-review recovery gap so far had parts that worked alone while the end-to-end rate could never empty the
 * queue (a refused fixed Wayback pace; the nightly's 25-min prefix lane; a 24h post-sweep drain at ~480 cached/day
 * against ~5860 queued). These functions take a backlog's size, a measured drain rate (items per hour of drainer time)
 * and the drainer schedule (phases of hours/day the drainer actually runs), project the days to empty, and give a verdict:
 *   ok | slow (won't empty within thresholdDays) | stalled (rate 0 over the last 24h) | no-drainer (nothing runs it).
 * The reader is scripts/backlog-forecast.js.
 */

const DEFAULT_THRESHOLD_DAYS = 14;

const round1 = (n) => Math.round(n * 10) / 10;
const fmtDays = (d) => (Number.isFinite(d) ? `${round1(d)}d` : 'never');

/**
 * Days until `size` items are drained. phases: [{ label, hoursPerDay, days, ratePerHour? }] run in order; `days` may be
 * Infinity (the steady state); a phase's own ratePerHour overrides the shared one. Infinity when the schedule never empties it.
 */
function projectDays({ size, ratePerHour, phases }) {
  let left = Number(size) || 0;
  if (left <= 0) return 0;
  let elapsed = 0;
  for (const p of phases || []) {
    const rate = p.ratePerHour !== undefined && p.ratePerHour !== null ? Number(p.ratePerHour) : Number(ratePerHour);
    const perDay = Math.max(0, rate) * Math.max(0, Number(p.hoursPerDay) || 0);
    const days = p.days === undefined || p.days === null ? Infinity : Math.max(0, Number(p.days));
    if (perDay > 0 && left <= perDay * days) return elapsed + left / perDay;
    if (!Number.isFinite(days)) return Infinity; // a steady state that drains nothing never ends
    left -= perDay * days;
    elapsed += days;
  }
  return Infinity;
}

/** One-line description of a schedule, e.g. "sweep drain 16h/day for 14d, then nightly lane 0.42h/day". */
function describeSchedule(phases) {
  return (phases || []).map((p) => `${p.label || 'drainer'} ${round1(Number(p.hoursPerDay) || 0)}h/day${Number.isFinite(p.days) ? ` for ${round1(p.days)}d` : ''}`).join(', then ') || 'none';
}

/**
 * Verdict for one backlog.
 * in: { name, size, ratePerHour, rate24h (items drained in the last 24h; null = unmeasured), phases, thresholdDays }
 * out: { name, size, ratePerHour, perDayNow, daysToEmpty, verdict, ok, reason, line }
 */
function forecast({ name, size, ratePerHour, rate24h = null, phases = [], thresholdDays = DEFAULT_THRESHOLD_DAYS, unit = 'items' }) {
  const n = Math.max(0, Number(size) || 0);
  const rate = Math.max(0, Number(ratePerHour) || 0);
  const active = (phases || []).filter((p) => (Number(p.hoursPerDay) || 0) > 0 && (p.days === undefined || p.days === null || Number(p.days) > 0));
  const first = active[0];
  const perDayNow = first ? (first.ratePerHour !== undefined && first.ratePerHour !== null ? Number(first.ratePerHour) : rate) * Number(first.hoursPerDay) : 0;
  const daysToEmpty = projectDays({ size: n, ratePerHour: rate, phases });
  let verdict = 'ok';
  let reason;
  if (n === 0) reason = 'empty';
  else if (!active.length) { verdict = 'no-drainer'; reason = `${n} ${unit} queued and nothing is scheduled to drain them`; }
  else if (rate24h !== null && rate24h !== undefined && Number(rate24h) <= 0) { verdict = 'stalled'; reason = `${n} ${unit} queued and 0 drained in the last 24h`; }
  else if (rate <= 0 && active.every((p) => !(Number(p.ratePerHour) > 0))) { verdict = 'stalled'; reason = `${n} ${unit} queued and the measured rate is 0`; }
  else if (!(daysToEmpty <= thresholdDays)) {
    verdict = 'slow';
    reason = `${n} ${unit} at ${round1(rate)}/drainer-hour (${describeSchedule(phases)}) empties in ${fmtDays(daysToEmpty)}, over the ${thresholdDays}d limit`;
  } else reason = `${n} ${unit} at ${round1(rate)}/drainer-hour (${describeSchedule(phases)}) empties in ${fmtDays(daysToEmpty)}`;
  const ok = verdict === 'ok';
  const line = `${ok ? 'OK  ' : 'FAIL'} ${name}: ${verdict === 'ok' ? '' : `${verdict}: `}${reason}`;
  return { name, size: n, ratePerHour: round1(rate), perDayNow: round1(perDayNow), daysToEmpty: Number.isFinite(daysToEmpty) ? round1(daysToEmpty) : null, verdict, ok, reason, line };
}

/** Spend runway against a hard cap. Fails only when the cap is already spent. */
function forecastBudget({ name, cap, spent, spentPerDay = null }) {
  const remaining = Math.max(0, Number(cap) - Number(spent));
  const runwayDays = spentPerDay > 0 ? remaining / spentPerDay : null;
  const ok = remaining > 0;
  const rate = spentPerDay === null ? 'spend rate unmeasured' : `${Math.round(spentPerDay)}/day over the last 24h`;
  const reason = ok
    ? `${Math.round(spent)} of ${cap} spent, ${Math.round(remaining)} left; ${rate}${runwayDays !== null ? `, runway ${fmtDays(runwayDays)}` : ''}`
    : `${Math.round(spent)} of ${cap} spent: the cap is reached, the sweep stops`;
  return { name, cap: Number(cap), spent: Number(spent), remaining, spentPerDay, runwayDays: runwayDays === null ? null : round1(runwayDays), verdict: ok ? 'ok' : 'exhausted', ok, reason, line: `${ok ? 'OK  ' : 'FAIL'} ${name}: ${ok ? '' : 'exhausted: '}${reason}` };
}

// ---- log parsing (pure: lines in, events out) ----

const TS_RE = /^\[(?:url-find-sweep|gap-nightly) ([0-9TZ:.-]+)\]/;

/**
 * Wayback prefix lane events from sweep / nightly log lines. Start lines: "wayback prefix lane (<why>): N min".
 * Exit lines: "wayback prefix lane: exit X; ... ran A, cached C, ... L left; stopped: S". A sweep exit pairs with the
 * start before it (its duration); a nightly exit has no start line, so its duration is the configured budget (fallbackMin).
 * out: [{ source, why, startMs, endMs, hours, cached, ran, left, exit, stopped }]
 */
function parseLaneEvents(lines, { source = 'sweep', fallbackMin = null } = {}) {
  const out = [];
  let start = null;
  for (const line of lines || []) {
    const ts = TS_RE.exec(line);
    if (!ts) continue;
    const ms = Date.parse(ts[1]);
    const s = /wayback prefix lane \(([^)]*)\): (\d+) min/.exec(line);
    if (s) { start = { ms, why: s[1], min: Number(s[2]) }; continue; }
    const e = /wayback prefix lane: exit (\S+?);(.*)$/.exec(line);
    if (!e) continue;
    const tail = e[2];
    const num = (re) => { const m = re.exec(tail); return m ? Number(m[1]) : null; };
    const startMs = start ? start.ms : (fallbackMin ? ms - fallbackMin * 60e3 : null);
    out.push({
      source, why: start ? start.why : source, startMs, endMs: ms,
      hours: startMs !== null ? Math.max(0, (ms - startMs) / 3600e3) : null,
      cached: num(/cached (\d+)/) || 0, ran: num(/\bran (\d+)/), left: num(/(\d+) left/), exit: e[1],
      stopped: (/stopped: (\S+)/.exec(tail) || [])[1] || null,
    });
    start = null;
  }
  return out;
}

/**
 * Measured lane rate over events ending within the window: cached per lane-hour, cached in the window, lane-hours,
 * and the drain duty cycle (lane-hours / wall-hours across consecutive pass-gap / final-drain chunks, where the lane
 * rests between chunks). Events without a duration are ignored for the rate.
 */
function laneRate(events, { nowMs, windowH = 24 } = {}) {
  const since = nowMs - windowH * 3600e3;
  const win = (events || []).filter((e) => e.endMs >= since && e.endMs <= nowMs);
  const timed = win.filter((e) => e.hours !== null && e.hours > 0);
  const laneHours = timed.reduce((a, e) => a + e.hours, 0);
  const cachedTimed = timed.reduce((a, e) => a + e.cached, 0);
  const cached = win.reduce((a, e) => a + e.cached, 0);
  const drainLike = timed.filter((e) => /pass gap|final drain/.test(e.why)).sort((a, b) => a.startMs - b.startMs);
  let duty = null;
  if (drainLike.length >= 2) {
    const wall = drainLike[drainLike.length - 1].endMs - drainLike[0].startMs;
    const busy = drainLike.reduce((a, e) => a + e.hours, 0);
    duty = wall > 0 ? Math.min(1, (busy * 3600e3) / wall) : null;
  }
  return { runs: win.length, cached, laneHours: round1(laneHours), ratePerLaneHour: laneHours > 0 ? cachedTimed / laneHours : 0, duty };
}

/** Latest "est. spend serp>=N" and the spend over the window (latest minus earliest in it). */
function serpSpend(lines, { nowMs, windowH = 24 } = {}) {
  const pts = [];
  for (const line of lines || []) {
    const ts = TS_RE.exec(line); const m = /est\. spend serp>=(\d+)/.exec(line);
    if (ts && m) pts.push({ ms: Date.parse(ts[1]), serp: Number(m[1]) });
  }
  if (!pts.length) return null;
  const latest = pts[pts.length - 1];
  const win = pts.filter((p) => p.ms >= nowMs - windowH * 3600e3);
  const spanH = win.length >= 2 ? (win[win.length - 1].ms - win[0].ms) / 3600e3 : 0;
  const spentPerDay = spanH >= 1 ? ((win[win.length - 1].serp - win[0].serp) / spanH) * 24 : null;
  return { spent: latest.serp, at: new Date(latest.ms).toISOString(), spentPerDay };
}

/** Latest sweep cap from "caps serp X bd Y" start lines. */
function serpCap(lines) {
  let cap = null;
  for (const line of lines || []) { const m = /caps serp (\d+)/.exec(line); if (m) cap = Number(m[1]); }
  return cap;
}

/**
 * Net drain rate of a count series (rows [{ ts, value }], oldest first) over the window: items per hour (decline), and
 * the decline across the last 24h (null when no two rows bracket it).
 */
function trendRate(rows, { nowMs, windowDays = 7 } = {}) {
  const pts = (rows || []).filter((r) => Number.isFinite(r.value) && Number.isFinite(Date.parse(r.ts))).map((r) => ({ ms: Date.parse(r.ts), v: r.value })).sort((a, b) => a.ms - b.ms);
  const win = pts.filter((p) => p.ms >= nowMs - windowDays * 86400e3);
  if (win.length < 2) return { ratePerHour: null, drained24h: null, points: win.length };
  const a = win[0]; const b = win[win.length - 1];
  const hours = (b.ms - a.ms) / 3600e3;
  // last 24h: the newest row against the newest row at least ~20h older (a nightly series has one row a day)
  const prev = [...win].reverse().find((p) => b.ms - p.ms >= 20 * 3600e3 && b.ms - p.ms <= 36 * 3600e3);
  return { ratePerHour: hours > 0 ? Math.max(0, (a.v - b.v) / hours) : null, drained24h: prev ? prev.v - b.v : null, points: win.length, from: a.v, to: b.v, days: round1(hours / 24) };
}

/** Numeric default of `const x = Number(process.env.NAME ... ? <default> : ...)`-style source; null when absent. */
function sourceDefault(src, name) {
  const re = new RegExp(`process\\.env\\.${name}\\b[^\\n;]*?(?:\\?|\\|\\|)\\s*(\\d+(?:\\.\\d+)?)`);
  const m = re.exec(String(src || ''));
  return m ? Number(m[1]) : null;
}

/** <key>K</key><string>V</string> pairs of a launchd plist's EnvironmentVariables (text parse, no plutil). Pure. */
function plistEnv(text) {
  const out = {};
  const m = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(String(text || ''));
  if (!m) return out;
  const re = /<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g;
  let kv;
  while ((kv = re.exec(m[1]))) out[kv[1].trim()] = kv[2];
  return out;
}

/**
 * BRO-8949: the nightly health alert for backlogs that will not finish (owner rule: no gap waits for someone to ask).
 * build = backlog-forecast.js build() output. One ACTION alert naming every failing backlog, or null when all finish.
 * Pure.
 */
const PLAIN = {
  'wayback-prefix-queue': 'the Wayback archive lookups queue',
  'gap-recovery-open': 'the missing review texts',
  'paid-fetch-queue': 'the paid-fetch queue',
  'sweep-serp-budget': 'the search-budget for the link sweep',
};
function forecastAlert(build) {
  const fails = ((build && build.results) || []).filter((r) => r && r.ok === false);
  if (!fails.length) return null;
  const limit = (build && build.thresholdDays) || DEFAULT_THRESHOLD_DAYS;
  const bits = fails.map((r) => {
    const what = PLAIN[r.name] || r.name;
    if (r.verdict === 'exhausted') return `${what} is used up`;
    if (r.verdict === 'slow') return `${what} (${r.size} left) will take ${r.daysToEmpty === null ? 'forever' : `about ${Math.round(r.daysToEmpty)} days`} at the current pace`;
    if (r.verdict === 'stalled') return `${what} (${r.size} left) made no progress in the last day`;
    return `${what} (${r.size} left) has nothing scheduled to work through it`;
  });
  return { key: 'backlog_will_not_finish', text: `backlog forecast FAIL: ${bits.join('; ')}, so ${fails.length > 1 ? 'they' : 'it'} will not finish within ${limit} days`, failing: fails.map((r) => r.name) };
}

/** BRO-8949: put the forecast verdicts and its alert on a nightly row (what scripts/health-check.js reads). Mutates row. */
function applyForecast(row, build) {
  row.backlogForecast = ((build && build.results) || []).map((r) => ({ name: r.name, ok: r.ok, verdict: r.verdict, size: r.size ?? null, daysToEmpty: r.daysToEmpty ?? null }));
  const a = forecastAlert(build);
  if (a) { row.alerts = row.alerts || []; row.alerts.push({ key: a.key, text: a.text }); }
  return row;
}

module.exports = { applyForecast, forecastAlert, DEFAULT_THRESHOLD_DAYS, projectDays, describeSchedule, forecast, forecastBudget, parseLaneEvents, laneRate, serpSpend, serpCap, trendRate, sourceDefault, plistEnv };
