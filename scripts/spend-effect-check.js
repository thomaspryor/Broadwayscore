#!/usr/bin/env node
// BRO-7552: short-horizon spend check. After landing a change to the fetch / SERP chain, run this to see
// whether paid calls per hour actually fell, per host and per flow, in the first hour(s), straight from
// data/audit/scraper-spend-ledger.jsonl. It exists because on 2026-11-15 two spend changes were called
// "verified" with the ledger numbers still pending, and the ledger showed within the hour that one saved
// nothing (24 paid renders/hour for deadline.com + hollywoodreporter.com, unchanged) and the other made
// Broadway press-night passes dearer.
//
//   node scripts/spend-effect-check.js --since=<ISO land time> [--hosts=a.com,b.com] [--vendor=scrapingbee,brightdata]
//        [--window-hours=N] [--until=<ISO>] [--ledger=<path>] [--json]
//
// "Paid" = the vendors named by --vendor (default: every vendor). SERP rows have host serp.<vendor>:
// select them with --hosts=serp. Before = the same-length window ending at --since.
// Flows (flowOf): press-night-broadway-we, press-night-off-market, other.
// The live ledger is trimmed to its newest ~2-3 days (scripts/lib/spend-ledger-trim.js), so when it starts after
// the before window, older committed snapshots of the same file are read from git history. Only commits already in
// the clone are used (it never deepens a shallow clone itself), but in a blob:none clone git downloads the file
// contents of those commits from origin.
//
// Exit: 0 measured (any verdict but pending, 'idle' included), 1 bad args, 2 ledger missing/unreadable,
// 3 verdict 'pending': nothing was measured, so a recheck card's VERIFY must not pass on it (BRO-10001).
// Pure helpers are exported for the tests.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const DEFAULT_PAID_EXCLUDE = []; // every vendor counts: scrapingdog is 94% of SERP rows, so excluding it hides SERP regressions
const OFF_MARKET_RE = /-off-(?:broadway|west-end)-/;

/**
 * PURE. 'press-night-broadway-we' | 'press-night-off-market' | 'other'. A poller row is a press-night row
 * even when `purpose` is null (7,701 of 10,638 opening-night-poller rows in the 2026-11-13..15 ledger), so
 * the flow comes from `purpose` OR from script + showId.
 */
function flowOf(row) {
  const m = /^press-night:([^:]+):/.exec(String(row && row.purpose || ''));
  const id = m ? m[1] : (row && row.script === 'opening-night-poller.js' ? String(row.showId || '') : null);
  if (!id) return 'other';
  return OFF_MARKET_RE.test(`${id}-`) ? 'press-night-off-market' : 'press-night-broadway-we';
}

// Estimated dollars per ledger row, so a page->render move (1 -> 5 credits) or a Bright Data row
// (credits: 0) is not invisible. Estimates from plan prices (2026-11-15), not billing: use for direction only.
const USD_PER_CREDIT = { scrapingbee: 0.0002, scrapingdog: 0.0001 };
const USD_PER_CALL = { brightdata: 0.0015, browserbase: 0.02 };
function usdOf(row) {
  const c = Number(row.credits) || 0;
  if (c > 0 && USD_PER_CREDIT[row.provider]) return c * USD_PER_CREDIT[row.provider];
  return USD_PER_CALL[row.provider] || (USD_PER_CREDIT[row.provider] || 0);
}

/** PURE. Host of a row (the ledger `host` field), lower-cased, `www.` stripped. */
const hostOf = (row) => String(row?.host || '').toLowerCase().replace(/^www\./, '');

/** PURE. One ledger line -> row with `t` (ms), or null for a blank, torn or undated line. */
function parseLine(line) {
  if (!line.trim()) return null;
  try {
    const r = JSON.parse(line);
    const t = Date.parse(r.ts);
    return Number.isFinite(t) ? { ...r, t } : null;
  } catch { return null; }
}

function parseLedger(text) {
  return String(text || '').split('\n').map(parseLine).filter(Boolean);
}

const HOUR = 3600000;
// Each snapshot is ~26MB and reaches back ~2-3 days, so 12 covers about a month.
const MAX_SNAPSHOTS = 12;
const SNAPSHOT_MAX_BUFFER = 256 * 1024 * 1024;
// Pick a snapshot committed this long after the earliest row so far: runners push rows late, and the overlap
// is what proves there is no gap between the two files. The second try covers a stretch with few commits.
const OVERLAPS_MS = [6 * HOUR, 24 * HOUR];

// Paid calls run around the clock (longest quiet stretch in the 2026-12-26..30 ledger: 66 minutes), so a longer
// silence than this means rows are missing, e.g. one old straggler row left in front of a trimmed ledger.
const MAX_GAP_MS = 3 * HOUR;

/** PURE. Sorted times (ms) -> [[from, to]] stretches with no silence longer than MAX_GAP_MS. */
function stretches(sorted) {
  const out = [];
  for (const t of sorted) {
    const cur = out[out.length - 1];
    if (cur && t - cur[1] <= MAX_GAP_MS) cur[1] = t;
    else out.push([t, t]);
  }
  return out;
}

/**
 * PURE. Start of the unbroken stretch that runs back from `end`: from the first time at or after `end`, or from
 * the last time when nothing is that late (compare() then judges whether it is late enough). Infinity if empty.
 */
function coveredFrom(sorted, end) {
  if (!sorted.length) return Infinity;
  const anchor = sorted.find((t) => t >= end) ?? sorted[sorted.length - 1];
  return stretches(sorted).find(([from, to]) => from <= anchor && anchor <= to)[0];
}

const byNumber = (a, b) => a - b;
const lineKey = (line) => createHash('sha1').update(line).digest('base64');

/**
 * PURE. Accumulates ledger files into the rows of [from, to) (default: all). Files are 26-77MB, so rows outside
 * the window count towards coverage and are then dropped. A line present in several files counts as often as in
 * the file that has it most: overlapping snapshots do not double it, and identical rows inside one file stay.
 * coverage() -> { from, latest }: rows are unbroken from `from` to the window end; `latest` is the newest row.
 */
function createLedgerUnion({ from = -Infinity, to = Infinity } = {}) {
  const counts = new Map(); // hash, not the line: a slice of the text would keep the whole file in memory
  const rows = [];
  const known = [];
  let start = Infinity;
  let latest = -Infinity;
  return {
    rows,
    coverage: () => ({ from: start, latest }),
    /** -> 'added' | 'hole' (the file ends before the covered stretch) | 'no-progress' (it extends nothing). */
    add(text) {
      const src = String(text || '');
      const times = [];
      const inWindow = [];
      for (let i = 0; i < src.length;) {
        const nl = src.indexOf('\n', i);
        const line = src.slice(i, nl < 0 ? src.length : nl);
        i = nl < 0 ? src.length : nl + 1;
        const row = parseLine(line);
        if (!row) continue;
        times.push(row.t);
        if (row.t >= from && row.t < to) inWindow.push([lineKey(line), row]);
      }
      if (!times.length) return 'no-progress';
      times.sort(byNumber);
      const mine = stretches(times);
      let reach = start;
      if (reach === Infinity) reach = coveredFrom(times, to);
      else {
        // Files join only where they overlap; a joined file can in turn reach an older stretch of an earlier one.
        const all = [...known, ...mine];
        for (let hit; (hit = all.find(([a, b]) => a < reach && b >= reach));) reach = hit[0];
        if (reach === start) return times[times.length - 1] < start ? 'hole' : 'no-progress';
      }
      start = reach;
      latest = Math.max(latest, times[times.length - 1]);
      known.push(...mine);
      const seen = new Map();
      for (const [key, row] of inWindow) {
        const n = (seen.get(key) || 0) + 1;
        seen.set(key, n);
        if (n > (counts.get(key) || 0)) {
          counts.set(key, n);
          rows.push(row);
        }
      }
      return 'added';
    },
  };
}

/** Git in `cwd`, ignoring an inherited GIT_DIR (hooks set it). In a blob:none clone `git show` fetches the blob. */
function runGit(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX']) delete env[k];
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: SNAPSHOT_MAX_BUFFER, timeout: 5 * 60000, stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Walk back through committed snapshots of `ledger`, adding them to `union` until it covers `target` (ms).
 * -> { snapshots, stop, shallow, error }; stop: 'covered' | 'no-snapshot' | 'hole' | 'no-progress' | 'limit' | 'git-error'
 */
function extendFromHistory(union, ledger, target, { git = runGit, maxSnapshots = MAX_SNAPSHOTS } = {}) {
  const cwd = path.dirname(path.resolve(ledger));
  const file = `./${path.basename(ledger)}`;
  let snapshots = 0;
  let shallow = false;
  const covered = () => union.coverage().from;
  const done = (stop, error = '') => ({ snapshots, stop, shallow, error });
  // One step back: 'added', or why no candidate snapshot extends the rows.
  const step = () => {
    let why = 'no-snapshot';
    let tried = null;
    if (!Number.isFinite(covered())) return why; // no dated row to overlap with
    for (const overlap of OVERLAPS_MS) {
      const before = new Date(covered() + overlap).toISOString().replace(/\.\d+Z$/, 'Z');
      const sha = git(cwd, ['log', '-1', '--format=%H', `--before=${before}`, '--', file]).trim();
      if (!sha || sha === tried) continue;
      tried = sha;
      const outcome = union.add(git(cwd, ['show', `${sha}:${file}`]));
      if (outcome === 'added') return outcome;
      if (why !== 'hole') why = outcome;
    }
    return why;
  };
  try {
    shallow = git(cwd, ['rev-parse', '--is-shallow-repository']).trim() === 'true';
    while (covered() > target) {
      if (snapshots >= maxSnapshots) return done('limit');
      const outcome = step();
      if (outcome !== 'added') return done(outcome);
      snapshots += 1;
    }
    return done('covered');
  } catch (e) { // not a repo, no git, or the blob could not be downloaded
    return done('git-error', String(e.stderr || e.message).trim().split('\n')[0]);
  }
}

/** PURE. What the history walk did, for stderr. */
function historyNote({ snapshots, stop, shallow, error }, coveredSince, target) {
  const from = Number.isFinite(coveredSince) ? new Date(coveredSince).toISOString() : 'no dated row';
  const read = `Read ${snapshots} older ledger snapshot(s) from git history; rows are unbroken from ${from}`;
  if (stop === 'covered') return `${read}.`;
  const why = {
    'no-snapshot': 'no older snapshot in local history',
    'no-progress': 'the next snapshot reaches no further back',
    hole: 'the next snapshot ends before that, and a gap cannot count as covered',
    limit: 'snapshot limit reached, use a shorter --window-hours',
    'git-error': `git history is not readable here: ${error}`,
  }[stop];
  const lines = [`${read}, short of ${new Date(target).toISOString()} (${why}).`];
  if (shallow && ['no-snapshot', 'no-progress', 'git-error'].includes(stop)) {
    lines.push(`This clone is shallow. Deepen it, then re-run: git fetch --shallow-since=${new Date(target).toISOString().slice(0, 10)} origin main`);
  }
  return lines.join('\n');
}

const isPaid = (row, vendors) => {
  if (!row.provider || row.fn === 'run-memo-skip' || row.fn === 'serp-cap-hit') return false;
  return vendors.include ? vendors.include.includes(row.provider) : !vendors.exclude.includes(row.provider);
};

/**
 * PURE. Paid calls and credits per hour in [from, to) per `host|flow` bucket.
 * -> Map<key, {host, flow, calls, credits}>
 */
function bucketWindow(rows, from, to, { hosts = null, vendors = { exclude: DEFAULT_PAID_EXCLUDE } } = {}) {
  const out = new Map();
  for (const r of rows) {
    if (r.t < from || r.t >= to || !isPaid(r, vendors)) continue;
    const host = hostOf(r);
    if (hosts && !hosts.some((h) => host === h || host.endsWith(`.${h}`) || host.startsWith(`${h}.`))) continue;
    const flow = flowOf(r);
    const key = `${host}|${flow}`;
    const b = out.get(key) || { host, flow, calls: 0, credits: 0, usd: 0 };
    b.calls += 1;
    b.usd += usdOf(r);
    b.credits += Number(r.credits) || 0;
    out.set(key, b);
  }
  return out;
}

/**
 * PURE. Before/after comparison. `since` is the land time (ms). The windows are equal length:
 * min(windowHours, time between since and until), so a 52-minute "after" is compared with 52 minutes before.
 * Verdict per row is on estimated dollars (calls and credits are shown too): 'saved' (after < 70% of before),
 * 'NO CHANGE' (70-130%), 'WORSE' (>130%), 'new' (before 0, after > 0), 'idle' (no rows either side).
 * Overall `verdict`: 'pending' when the evidence cannot decide (under 15 minutes elapsed, or the ledger does
 * not reach back a full window before `since` without a silence longer than MAX_GAP_MS), else WORSE > new > NO CHANGE > saved > idle across rows.
 * `coverage` (createLedgerUnion) stands in for the rows a caller has dropped; by default it is computed from `rows`.
 * -> { windowHours, baselineComplete, verdict, rows, totals }
 */
function compare(rows, { since, until = Date.now(), windowHours = 24, hosts = null, vendors, coverage = null } = {}) {
  const spanH = Math.max(0, (until - since) / 3600000);
  const hours = Math.min(windowHours, spanH);
  const ms = hours * 3600000;
  const opts = { hosts, ...(vendors ? { vendors } : {}) };
  const before = bucketWindow(rows, since - ms, since, opts);
  const after = bucketWindow(rows, since, since + ms, opts);
  const times = coverage ? [] : rows.map((r) => r.t).sort(byNumber);
  const { from: coveredSince, latest } = coverage || { from: coveredFrom(times, since + ms), latest: times.length ? times[times.length - 1] : -Infinity };
  const baselineComplete = hours > 0 && coveredSince <= since - ms;
  // The ledger is committed by CI: a checkout that has not pulled since the change has before-rows and no
  // after-rows, which would read as "saved". Require rows up to (almost) the end of the after window.
  const afterComplete = hours > 0 && latest >= Math.min(until, since + ms) - Math.min(2 * 3600000, ms / 2);
  const keys = [...new Set([...before.keys(), ...after.keys()])].sort();
  const per = (n) => (hours > 0 ? n / hours : 0);
  const zero = { calls: 0, credits: 0, usd: 0 };
  const outRows = keys.map((k) => {
    const b = before.get(k) || zero;
    const a = after.get(k) || zero;
    const [host, flow] = k.split('|');
    let verdict;
    if (!b.calls && !a.calls) verdict = 'idle';
    else if (!b.calls) verdict = 'new';
    else if (a.usd < 0.7 * b.usd) verdict = 'saved';
    else if (a.usd > 1.3 * b.usd) verdict = 'WORSE';
    else verdict = 'NO CHANGE';
    return { host, flow, beforeCalls: b.calls, afterCalls: a.calls, beforePerHour: per(b.calls), afterPerHour: per(a.calls), beforeCredits: b.credits, afterCredits: a.credits, beforeUsd: b.usd, afterUsd: a.usd, verdict };
  });
  const sum = (f) => outRows.reduce((s, r) => s + r[f], 0);
  let verdict = 'idle';
  if (hours < 0.25 || !baselineComplete || !afterComplete) verdict = 'pending';
  else for (const v of ['WORSE', 'new', 'NO CHANGE', 'saved']) if (outRows.some((r) => r.verdict === v)) { verdict = v; break; }
  return { windowHours: hours, baselineComplete, afterComplete, verdict, rows: outRows, totals: { beforeCalls: sum('beforeCalls'), afterCalls: sum('afterCalls'), beforeCredits: sum('beforeCredits'), afterCredits: sum('afterCredits'), beforeUsd: sum('beforeUsd'), afterUsd: sum('afterUsd') } };
}

function format(result) {
  const lines = [`Paid calls per hour, ${result.windowHours.toFixed(2)}h before vs ${result.windowHours.toFixed(2)}h after the change (est. $ uses plan prices, direction only)`];
  if (result.windowHours <= 0) lines.push('No time has passed since --since: nothing to measure yet. Re-run later; do not call this verified.');
  else if (!result.afterComplete) lines.push('WARNING: the ledger has no rows near the end of the after window (git pull first: CI commits it). Verdicts below are not a measurement.');
  else if (!result.baselineComplete) lines.push('WARNING: the ledger does not reach back a full window before --since without a gap (deepen git history so older snapshots can be read, or shorten --window-hours). Verdicts below are not a baseline comparison.');
  const pad = (s, n) => String(s).padEnd(n);
  lines.push(`${pad('host', 26)}${pad('flow', 25)}${pad('before/h', 9)}${pad('after/h', 9)}${pad('calls b->a', 12)}${pad('est$ b->a', 16)}verdict`);
  for (const r of result.rows) {
    lines.push(`${pad(r.host, 26)}${pad(r.flow, 25)}${pad(r.beforePerHour.toFixed(1), 9)}${pad(r.afterPerHour.toFixed(1), 9)}${pad(`${r.beforeCalls}->${r.afterCalls}`, 12)}${pad(`${r.beforeUsd.toFixed(3)}->${r.afterUsd.toFixed(3)}`, 16)}${r.verdict}`);
  }
  const t = result.totals;
  lines.push(`TOTAL calls ${t.beforeCalls} -> ${t.afterCalls}, credits ${t.beforeCredits} -> ${t.afterCredits}, est $ ${t.beforeUsd.toFixed(3)} -> ${t.afterUsd.toFixed(3)}`);
  lines.push(`OVERALL VERDICT: ${result.verdict}`);
  return lines.join('\n');
}

function arg(argv, name) {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

function main(argv) {
  const sinceRaw = arg(argv, 'since');
  const since = Date.parse(sinceRaw || '');
  if (!Number.isFinite(since)) {
    process.stderr.write('usage: spend-effect-check.js --since=<ISO land time> [--hosts=a,b] [--vendor=scrapingbee,brightdata] [--window-hours=N] [--until=<ISO>] [--ledger=<path>] [--json]\n');
    return 1;
  }
  const untilRaw = arg(argv, 'until');
  const until = untilRaw ? Date.parse(untilRaw) : Date.now();
  const hostsRaw = arg(argv, 'hosts');
  const vendorRaw = arg(argv, 'vendor');
  const ledger = arg(argv, 'ledger') || path.resolve(__dirname, '..', 'data', 'audit', 'scraper-spend-ledger.jsonl');
  let text;
  try { text = fs.readFileSync(ledger, 'utf8'); } catch (e) { process.stderr.write(`cannot read ledger ${ledger}: ${e.message}\n`); return 2; }
  const windowHours = Number(arg(argv, 'window-hours')) || 24;
  const spanMs = Math.max(0, Math.min(windowHours * HOUR, until - since));
  const target = since - spanMs;
  const union = createLedgerUnion({ from: target, to: since + spanMs });
  union.add(text);
  if (spanMs > 0 && union.coverage().from > target) {
    const history = extendFromHistory(union, ledger, target);
    process.stderr.write(`${historyNote(history, union.coverage().from, target)}\n`);
  }
  const result = compare(union.rows, {
    since, until, windowHours, coverage: union.coverage(),
    hosts: hostsRaw ? hostsRaw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean) : null,
    vendors: vendorRaw ? { include: vendorRaw.split(',').map((v) => v.trim()).filter(Boolean) } : undefined,
  });
  process.stdout.write((argv.includes('--json') ? JSON.stringify(result, null, 2) : format(result)) + '\n');
  return result.verdict === 'pending' ? 3 : 0;
}

module.exports = { DEFAULT_PAID_EXCLUDE, flowOf, parseLedger, createLedgerUnion, extendFromHistory, bucketWindow, compare, format, main };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
