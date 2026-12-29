#!/usr/bin/env node
/**
 * backlog-forecast.js — BRO-8898: will each recovery backlog actually finish? Measures the real drain rate from the
 * logs, projects a finish date against the configured drainer schedule, and fails loudly (exit 1) when one won't
 * empty within 14 days, has drained nothing in 24h, or has no drainer.
 *
 *   node scripts/backlog-forecast.js            # one plain line per backlog
 *   node scripts/backlog-forecast.js --json
 *   node scripts/backlog-forecast.js --sweep-src=<path to gap-url-find-sweep.js>   # forecast another checkout's config
 *
 * Backlogs:
 *   wayback-prefix-queue  CDX calls left in ~/.broadwayscore-state/wayback-prefix/queue/*.json, rate from the lane lines in
 *                         gap-url-find-sweep.log + gap-recovery-nightly.log; schedule = the sweep's final drain
 *                         (SWEEP_DRAIN_H, while the sweep is unfinished or draining) then the nightly lane (WAYBACK_LANE_MIN).
 *   gap-recovery-open     openLive (rows with a route left) from ~/.broadwayscore-state/gap-recovery/nightly.jsonl, net decline
 *                         over 7 days; parked rows are reported beside it and moving there is not drain (BRO-9198).
 *   paid-fetch-queue      reviews waiting on PAID_FETCH (plan.json) x 2 tries / the nightly's BD budget (BRO-8949).
 *   sweep-serp-budget     latest "est. spend serp>=N" against the sweep's "caps serp X".
 * Env: BACKLOG_FORECAST_DAYS (14). Advisory inside gap-url-find-sweep.js (forecastLines never throws).
 * Exit: 0 all ok, 1 a backlog fails.
 */
'use strict';

require('./lib/cli-help').exitOnHelp(module);

const fs = require('fs');
const os = require('os');
const path = require('path');
const F = require('./lib/backlog-forecast');

const HOME = os.homedir();
// Nightly lane runs logged before BRO-9462 have no start line; they all ran the old 25-min budget, whatever the default is now.
const LEGACY_NIGHTLY_LANE_MIN = 25;
const TAIL_BYTES = 8 * 1024 * 1024;
const SWEEP_SCAN_BYTES = 256 * 1024 * 1024; // the sweep log grew ~50MB/day under the BRO-9097 batch

/** The last `bytes` of a file as lines (first partial line dropped); [] when missing. */
function tailLines(file, bytes = TAIL_BYTES) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    if (len < size) lines.shift();
    return lines;
  } catch { return []; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
}

/**
 * The sweep's own lines ("[url-find-sweep <ts>] ...") from the last `maxBytes` of its log, oldest first.
 * The log also carries every shard's fetch chatter: under a busy batch that is ~50MB a day and pushed the drain's
 * "final drain:" start line out of an 8MB tail, so the forecast read the running drain as absent and FAILed the
 * Wayback queue at 498d (live 2026-12-09 23:58Z, BRO-8949). The sweep's own lines are ~0.4% of the file, so
 * filtering a deep scan keeps every lane, drain and spend line for days at a small, bounded cost.
 */
const SWEEP_LINE = /^\[url-find-sweep /;
const NIGHTLY_LINE = /^\[gap-nightly /;
function ownLogLines(file, { maxBytes = SWEEP_SCAN_BYTES, chunkBytes = TAIL_BYTES, own = SWEEP_LINE } = {}) {
  let fd;
  const kept = [];
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const floor = Math.max(0, size - maxBytes);
    let end = size;
    let carry = Buffer.alloc(0); // bytes, not text: a UTF-8 character split across chunks must not be garbled
    while (end > floor) {
      const start = Math.max(floor, end - chunkBytes);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const all = Buffer.concat([buf, carry]);
      const nl = all.indexOf(10);
      // The bytes before the first newline may start mid-line: finished by the next (earlier) chunk, whole at byte 0,
      // or cut by the scan floor and dropped.
      const head = nl < 0 ? all : all.subarray(0, nl);
      carry = start > floor || start === 0 ? Buffer.from(head) : Buffer.alloc(0);
      const parts = nl < 0 ? [] : all.subarray(nl + 1).toString('utf8').split('\n');
      for (let i = parts.length - 1; i >= 0; i--) if (own.test(parts[i])) kept.push(parts[i]);
      end = start;
    }
    const firstLine = carry.toString('utf8');
    if (firstLine && own.test(firstLine)) kept.push(firstLine);
  } catch { return []; /* missing or unreadable, even mid-scan: no lines, never a silently truncated set */ } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
  return kept.reverse();
}

/**
 * Sweeps other than the default one (own SWEEP_STATE_PATH, e.g. url-find-sweep-nowait.json) that hold a live lock and
 * have not finished their passes: each will run its own final drain afterwards. A dead or recycled lock holder, a
 * finished checkpoint, or the default sweep (handled by the caller) never counts. Returns their state file names.
 */
function liveUnfinishedSweeps(dir, probe = {}) {
  const { holderAlive } = require('./lib/review-texts-lock');
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => /^url-find-sweep-.+\.json\.lock$/.test(f)); } catch { return []; }
  const out = [];
  for (const lock of names) {
    const stateFile = lock.slice(0, -'.lock'.length);
    let mtimeMs = null; // an empty body (mid-create) is judged by THIS lock's age, not review-texts' lock
    try { mtimeMs = fs.statSync(path.join(dir, lock)).mtimeMs; } catch { continue; }
    if (!holderAlive(readSafe(path.join(dir, lock)) || '', { mtimeMs, ...probe })) continue;
    let st = null;
    try { st = JSON.parse(readSafe(path.join(dir, stateFile)) || 'null'); } catch { /* torn */ }
    if (st && st.sweepId && !st.done) out.push(stateFile);
  }
  return out;
}

const readSafe = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const envNum = (env, k) => (env[k] === undefined || env[k] === '' ? null : Number(env[k]));

function build({ extraRows = [], env = process.env, now = Date.now(), sweepSrc = path.join(__dirname, 'gap-url-find-sweep.js'), sweepCode: sweepCodeIn = null, drainH = null, thresholdDays = null, home = HOME, plistPath = path.join(__dirname, 'launchd', 'com.broadwayscore.gap-recovery-nightly.plist'), probe = {} } = {}) {
  const logDir = path.join(home, 'Library', 'Logs', 'broadwayscore');
  const state = path.join(home, '.broadwayscore-state');
  const threshold = thresholdDays || envNum(env, 'BACKLOG_FORECAST_DAYS') || F.DEFAULT_THRESHOLD_DAYS;
  const notes = [];

  // ---- schedule config (env wins, else the source default) ----
  const sweepCode = sweepCodeIn !== null ? sweepCodeIn : readSafe(sweepSrc); // the sweep passes the source it loaded
  const drainHours = drainH !== null ? drainH : (envNum(env, 'SWEEP_DRAIN_H') ?? F.sourceDefault(sweepCode, 'SWEEP_DRAIN_H') ?? 0);
  const laneMin = envNum(env, 'WAYBACK_LANE_MIN') ?? F.sourceDefault(readSafe(path.join(__dirname, 'gap-recovery-nightly.js')), 'WAYBACK_LANE_MIN') ?? 0;

  // ---- logs (tails only) ----
  const sweepLines = ownLogLines(path.join(logDir, 'gap-url-find-sweep.log'));
  // Same for the nightly log: a 2MB tail reached back only 4 of the 7 days its lane rate is measured over (2026-12-09).
  const nightlyLines = ownLogLines(path.join(logDir, 'gap-recovery-nightly.log'), { own: NIGHTLY_LINE });
  const sweepEvents = F.parseLaneEvents(sweepLines, { source: 'sweep' });
  const nightlyEvents = F.parseLaneEvents(nightlyLines, { source: 'nightly', fallbackMin: LEGACY_NIGHTLY_LANE_MIN + 3 });
  const sweepRate = F.laneRate(sweepEvents, { nowMs: now, windowH: 24 });
  const nightlyRate = F.laneRate(nightlyEvents, { nowMs: now, windowH: 24 * 7 });
  const cached24h = sweepRate.cached + F.laneRate(nightlyEvents, { nowMs: now, windowH: 24 }).cached;

  // Is the sweep still going to drain? Unfinished checkpoint => the whole final drain is ahead; a drain in progress =>
  // what is left of it; finished => none.
  let sweepState = null;
  try { sweepState = JSON.parse(readSafe(path.join(state, 'gap-recovery', 'url-find-sweep.json')) || 'null'); } catch { /* unreadable */ }
  let drainLeftH = 0;
  // Only the drain's own start ("final drain: N ... up to Hh") and end ("final drain stop:empty: ..." / "final drain
  // stopped: ...") lines count: the drain's "final drain start: forecast ..." lines would otherwise hide its start and
  // read as no drain at all (live 2026-12-08 11:07Z: wayback queue FAIL 441d while the drain ran) (BRO-8949).
  const drainStart = [...sweepLines].reverse().find((l) => /\] final drain(?:: |\s+stop(?:ped|:\S+):)/.test(l));
  if (drainStart && /\] final drain: /.test(drainStart)) {
    const startMs = Date.parse((/^\[url-find-sweep ([^\]]+)\]/.exec(drainStart) || [])[1]);
    const upTo = Number((/up to ([\d.]+)h/.exec(drainStart) || [])[1]);
    drainLeftH = Math.max(0, (Number.isFinite(upTo) ? upTo : drainHours) - (now - startMs) / 3600e3);
    notes.push(`final drain in progress (${Math.round(drainLeftH)}h left)`);
  } else if (sweepState && !sweepState.done) drainLeftH = drainHours;
  // Any other sweep still running its passes under its own SWEEP_STATE_PATH ends in its own final drain, from then:
  // the BRO-9097 batch's ignored drain read a queue it was filling as 24d (live 2026-12-10 01:00Z) (BRO-8949).
  const other = liveUnfinishedSweeps(path.join(state, 'gap-recovery'), probe);
  if (other.length) {
    drainLeftH = Math.max(drainLeftH, drainHours);
    notes.push(`${other.length} other sweep(s) still in passes (${other.join(', ')}): a final drain of up to ${drainHours}h follows`);
  }

  // ---- wayback prefix queue ----
  let queued = null;
  // BRO-8949: count the CDX calls left (the unit of the lane's "cached N" rate), not queue files; file count as fallback.
  const laneDir = path.join(state, 'wayback-prefix');
  try { queued = fs.readdirSync(path.join(laneDir, 'queue')).filter((f) => f.endsWith('.json')).length; } catch { notes.push('wayback prefix queue dir unreadable'); }
  if (queued) {
    try { const W = require('./lib/wayback-query-plan'); queued = W.pendingCalls(W.listQueue({ dir: laneDir }), { cacheRead: (q) => W.readPrefixCache(q, { dir: laneDir, now }), refused: W.refusedHosts({ dir: laneDir, now }) }); } catch (e) { notes.push(`wayback queue counted as files (${String((e && e.message) || e).slice(0, 80)})`); }
  }
  const laneRate = sweepRate.ratePerLaneHour > 0 ? sweepRate.ratePerLaneHour : nightlyRate.ratePerLaneHour;
  const duty = sweepRate.duty !== null ? sweepRate.duty : 2 / 3; // 30-min chunks with 15-min rests
  const nightlyLaneRate = nightlyRate.runs ? nightlyRate.ratePerLaneHour : laneRate; // unmeasured nightly: assume the sweep's rate
  const phases = [];
  if (drainLeftH > 0) phases.push({ label: 'sweep drain', hoursPerDay: 24 * duty, days: drainLeftH / 24 });
  if (laneMin > 0) phases.push({ label: 'nightly lane', hoursPerDay: laneMin / 60, days: Infinity, ratePerHour: nightlyLaneRate });
  const results = [];
  if (queued !== null) {
    const r = F.forecast({ name: 'wayback-prefix-queue', size: queued, ratePerHour: laneRate, rate24h: cached24h, phases, thresholdDays: threshold, unit: 'CDX calls' });
    r.measured = { cached24h, sweepRuns24h: sweepRate.runs, sweepLaneHours24h: sweepRate.laneHours, duty: duty === null ? null : Math.round(duty * 100) / 100, nightlyRuns7d: nightlyRate.runs, nightlyCached7d: nightlyRate.cached, nightlyRatePerLaneHour: Math.round(nightlyLaneRate * 10) / 10, drainH: drainHours, drainLeftH: Math.round(drainLeftH), laneMin };
    r.line += `; measured ${cached24h} cached in 24h (${sweepRate.runs} sweep lane runs, ${sweepRate.laneHours} lane-h), nightly lane ${nightlyRate.cached} cached in ${nightlyRate.runs} run(s) over 7d; SWEEP_DRAIN_H=${drainHours} WAYBACK_LANE_MIN=${laneMin}`;
    results.push(r);
  }

  // ---- gap-recovery open reviews ----
  const { field: openField, rows } = F.openSeries((readSafe(path.join(state, 'gap-recovery', 'nightly.jsonl')) || '').split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    // BRO-8949: the nightly passes its own row (not appended yet), so tonight's counts are in tonight's forecast.
    .concat(extraRows || []));
  if (rows.length) {
    const t = F.trendRate(rows.map((r) => ({ ts: r.ts, value: r.drainValue })), { nowMs: now, windowDays: 7 });
    const { value: latest, parked } = rows[rows.length - 1];
    // A nightly row is >36h old: the series has stopped, so the last-24h decline is unknown, not 0.
    const r = F.forecast({ name: 'gap-recovery-open', size: latest, ratePerHour: t.ratePerHour || 0, rate24h: t.drained24h, phases: [{ label: 'all drainers (net)', hoursPerDay: 24, days: Infinity }], thresholdDays: threshold, unit: 'open reviews' });
    r.parked = parked;
    r.measured = { field: openField, from: t.from, to: t.to, days: t.days, drained24h: t.drained24h, netPerDay: t.ratePerHour === null ? null : Math.round(t.ratePerHour * 24) };
    r.line += `; net drain ${r.measured.netPerDay}/day over ${t.days}d${parked ? `; ${parked} more are parked (nothing to try now; parking is not counted as drain)` : ''}`;
    results.push(r);
  } else notes.push('no gap-recovery nightly summaries');

  // ---- paid-fetch queue (BRO-8949) ----
  // The nightly's BD request budget is the paid route's whole drain: queue x K tries / budget per night.
  // Mirrors the nightly: the launchd plist's env (BD_REQ_BUDGET floor etc.) under this process's env.
  const N = require('./lib/gap-recovery-nightly');
  let paidPlan = null;
  try { paidPlan = JSON.parse(readSafe(path.join(state, 'gap-recovery', 'plan.json')) || 'null'); } catch { /* unreadable */ }
  if (paidPlan && Array.isArray(paidPlan.candidates)) {
    const queue = N.paidFetchQueue(paidPlan.candidates);
    const nightlyEnv = { ...F.plistEnv(readSafe(plistPath) || ''), ...env };
    const pb = N.paidFetchBudget({ queue, env: nightlyEnv });
    const perNight = pb.budget;
    const r = F.forecast({ name: 'paid-fetch-queue', size: queue * N.PAID_FETCH_K, ratePerHour: perNight / 24, phases: [{ label: 'nightly BD budget', hoursPerDay: 24, days: Infinity }], thresholdDays: threshold, unit: 'paid tries' });
    r.measured = { queue, budgetPerNight: perNight, floor: pb.floor, max: pb.max };
    r.line += `; capacity, not measured: ${queue} reviews x${N.PAID_FETCH_K} tries, ${perNight} BD requests/night (${pb.why}); the daily BD breaker and 30-day lifecycle cooldowns can slow it`;
    results.push(r);
  } else notes.push('no gap-recovery plan.json (paid-fetch queue unknown)');

  // ---- sweep SERP budget runway ----
  const spend = F.serpSpend(sweepLines, { nowMs: now, windowH: 24 });
  const cap = F.serpCap(sweepLines) ?? (sweepState && sweepState.caps && sweepState.caps.serp) ?? envNum(env, 'SWEEP_SERP_MAX');
  if (spend && cap) results.push(F.forecastBudget({ name: 'sweep-serp-budget', cap, spent: spend.spent, spentPerDay: spend.spentPerDay }));

  return { at: new Date(now).toISOString(), thresholdDays: threshold, ok: results.every((r) => r.ok), results, notes };
}

/** Plain lines for logging from another script (the sweep). Advisory: never throws. */
function forecastLines(opts = {}) {
  try {
    const b = build(opts);
    return [...b.results.map((r) => `forecast ${r.line}`), ...b.notes.map((n) => `forecast note: ${n}`)];
  } catch (e) { return [`forecast unavailable: ${e.message}`]; }
}

module.exports = { build, forecastLines, tailLines, ownLogLines, NIGHTLY_LINE, liveUnfinishedSweeps };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const src = (argv.find((a) => a.startsWith('--sweep-src=')) || '').split('=')[1];
  const b = build(src ? { sweepSrc: path.resolve(src) } : {});
  if (argv.includes('--json')) console.log(JSON.stringify(b, null, 2));
  else { for (const r of b.results) console.log(r.line); for (const n of b.notes) console.log(`note: ${n}`); }
  process.exitCode = b.ok ? 0 : 1;
}
