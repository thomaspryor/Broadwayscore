#!/usr/bin/env node
/**
 * historical-backfill-next.js — pick today's slice of the historical review
 * backfill and advance the cursor (BRO-4146).
 *
 * The backfill used to be a Mac launchd job (scripts/backfill-gather-batch.sh,
 * 04:00 ET) that dispatched one 100-show batch from scripts/backfill-batches.json
 * per day and kept its position in /tmp. Two problems: /tmp is cleared on
 * reboot, so it kept restarting from batch 0 (25 runs since 2026-08-26 over 12
 * batches), and a gather run only gets through ~25 of 100 shows before its
 * time budget, so the rest of each batch was silently skipped. It also landed
 * on the 08:00 UTC opening-night pass and held the review-write queue.
 *
 * This version runs in CI (historical-backfill.yml), stores the cursor in
 * data/audit/historical-backfill-cursor.json, and dispatches a slice small
 * enough to finish. When the list is exhausted it wraps to the start.
 *
 * Usage: node scripts/historical-backfill-next.js [--count=24] [--dry-run]
 * Writes `shows=<csv>` and `first=<id>` to $GITHUB_OUTPUT when set; prints the
 * slice otherwise. The workflow commits the cursor only after the dispatched
 * gather run has started (a queued run can be replaced in its concurrency group).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help');
const { filterToLiveShowIds, loadLiveShowIds } = require('./lib/live-show-ids');
const { readOwed, readSent } = require('./owed-gathers');

const ROOT = path.join(__dirname, '..');
const BATCHES_PATH = path.join(ROOT, 'scripts', 'backfill-batches.json');
const CURSOR_PATH = path.join(ROOT, 'data', 'audit', 'historical-backfill-cursor.json');
const DEFAULT_COUNT = 24;

/** Pure: next `count` ids from `all` starting at cursor.next (wraps once). */
function nextBackfillSlice(all, cursor, count) {
  const list = [...new Set((all || []).filter(Boolean))];
  if (list.length === 0 || !(count > 0)) return { shows: [], next: 0, cycle: (cursor && cursor.cycle) || 0 };
  let next = Number.isInteger(cursor && cursor.next) ? cursor.next : 0;
  let cycle = Number.isInteger(cursor && cursor.cycle) ? cursor.cycle : 0;
  if (next < 0 || next >= list.length) { next = 0; cycle += 1; }
  const n = Math.min(count, list.length);
  const shows = [];
  for (let i = 0; i < n; i++) shows.push(list[(next + i) % list.length]);
  let after = next + n;
  if (after >= list.length) { after -= list.length; cycle += 1; }
  return { shows, next: after, cycle };
}

/**
 * Pure (BRO-6866): like nextBackfillSlice, but drops ids that shows.json no
 * longer has (renamed or removed shows). gather-reviews fails a single-show
 * shard red for an unknown id (BRO-8502), and backfill-batches.json is static,
 * so every rename used to turn into a daily red run. A window that is entirely
 * stale is skipped so the cursor moves past it; at most one full pass is made.
 * liveIds null (no shows.json) or below the plausibility floor filters nothing.
 */
function pickLiveBackfillSlice(all, cursor, count, liveIds) {
  const total = new Set((all || []).filter(Boolean)).size;
  let cur = cursor || {};
  const dropped = [];
  let scanned = 0;
  let from = null;
  for (;;) {
    const slice = nextBackfillSlice(all, cur, count);
    if (from === null) {
      const n0 = Number.isInteger(cur.next) ? cur.next : 0;
      from = n0 >= 0 && n0 < total ? n0 : 0;
    }
    const { kept, dropped: gone } = filterToLiveShowIds(slice.shows, liveIds);
    dropped.push(...gone);
    scanned += slice.shows.length;
    if (kept.length > 0 || slice.shows.length === 0 || scanned >= total) {
      return { shows: kept, dropped: [...new Set(dropped)], next: slice.next, cycle: slice.cycle, from };
    }
    cur = { next: slice.next, cycle: slice.cycle };
  }
}

/** Pure (BRO-10035): the next owed shows that shows.json still has, or null when there are none. */
function pickOwedSlice(owed, count, liveIds) {
  const { kept } = filterToLiveShowIds(Object.keys(owed || {}), liveIds);
  return kept.length ? { shows: kept.slice(0, count), left: Math.max(0, kept.length - count) } : null;
}

const DAY = 86400000;

/**
 * Pure. `all` ordered show ids, `cursor` {next,updatedAt}, `firstSeenByShow`
 * id -> array of ms timestamps (NaN allowed), `perDay` shows visited per run.
 * Returns per-show rates for visited vs control plus the net per-show yield.
 */
function measureYield(all, cursor, firstSeenByShow, perDay = 24) {
  // Day granularity: visit days are UTC midnights so the clock time of the last run does not matter.
  const end = Math.floor(new Date(cursor.updatedAt).getTime() / DAY) * DAY;
  if (!(cursor.next > 0)) return { cycleStart: null, visited: { shows: 0, newSinceVisit: 0 }, control: { shows: 0, newSinceCycleStart: 0 }, visitedPerShow: 0, controlPerShow: 0, netPerShow: 0, verdict: 'no-data', assumption: 'cursor at 0: no revisit yet' };
  // updatedAt is the last run of this cycle, so the first run was (runs - 1) days earlier.
  const cycleStart = end - (Math.ceil(cursor.next / perDay) - 1) * DAY;
  const v = { shows: 0, files: 0, newSinceVisit: 0, showDays: 0 };
  const c = { shows: 0, files: 0, newSinceCycleStart: 0, showDays: 0 };
  all.forEach((id, i) => {
    const stamps = firstSeenByShow[id];
    if (!stamps) return;
    if (i < cursor.next) {
      const visitDay = cycleStart + Math.floor(i / perDay) * DAY;
      v.shows++; v.files += stamps.length; v.showDays += Math.max((end - visitDay) / DAY, 1);
      v.newSinceVisit += stamps.filter((t) => t >= visitDay).length;
    } else {
      c.shows++; c.files += stamps.length; c.showDays += Math.max((end - cycleStart) / DAY, 1);
      c.newSinceCycleStart += stamps.filter((t) => t >= cycleStart).length;
    }
  });
  const rate = (n, d) => (d ? n / d : 0);
  // Windows differ (a visited show is counted from its visit, a control show from the
  // cycle start), so compare per show-day and scale to a 30-day month.
  const visitedPerShow = rate(v.newSinceVisit, v.showDays) * 30;
  const controlPerShow = rate(c.newSinceCycleStart, c.showDays) * 30;
  return {
    cycleStart: new Date(cycleStart).toISOString().slice(0, 10),
    visited: v,
    control: c,
    visitedPerShow,
    controlPerShow,
    netPerShow: visitedPerShow - controlPerShow,
    assumption: `${perDay} shows per day, one advance per day (skipped or forced runs shift the estimate)`,
    verdict: visitedPerShow > 2 * controlPerShow && v.newSinceVisit > 0 ? 'keep' : 'low-yield',
  };
}

const USAGE = `historical-backfill-next.js — pick the next slice of the historical review backfill and advance its cursor.

Usage: node scripts/historical-backfill-next.js [--count=24] [--dry-run] [--force]
  --force     run even if today's slice was already dispatched
  --count=N   shows to pick (positive integer, default ${DEFAULT_COUNT})
  --dry-run   print the slice without writing the cursor`;

/** Pure: did the cursor advance earlier on the same UTC day as `nowMs`? */
function alreadyRanToday(cursor, nowMs = Date.now()) {
  const t = cursor && cursor.updatedAt ? new Date(cursor.updatedAt).getTime() : NaN;
  if (Number.isNaN(t)) return false;
  return new Date(t).toISOString().slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10);
}

function main() {
  const args = process.argv.slice(2);
  if (hasHelpFlag(args)) { console.log(USAGE); return; }
  const countArg = args.find((a) => a.startsWith('--count='));
  const count = countArg ? parseInt(countArg.split('=')[1], 10) : DEFAULT_COUNT;
  if (!(count >= 1)) {
    console.error(`--count must be a positive integer (got ${countArg}); cursor unchanged`);
    process.exit(2);
  }
  const dryRun = args.includes('--dry-run');
  const force = args.includes('--force');
  const all = JSON.parse(fs.readFileSync(BATCHES_PATH, 'utf8')).flat();
  const liveIds = loadLiveShowIds(path.join(ROOT, 'data', 'shows.json'));
  // Added shows whose gather found no free slot go first and leave the cursor alone.
  const owed = pickOwedSlice(readOwed(), count, liveIds);
  if (owed && readSent().length) {
    // One owed sweep at a time: two would hold both gather slots when the 08:00 UTC opening-night pass needs one.
    console.log(`Owed gathers: the last sweep has not finished; ${owed.shows.length + owed.left} still waiting`);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'shows=\nfirst=\n');
    return;
  }
  if (owed) {
    console.log(`Owed gathers: sending ${owed.shows.length} show(s), ${owed.left} still waiting`);
    console.log(owed.shows.join(','));
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Owed gathers: ${owed.shows.length} sent, ${owed.left} still waiting\n`);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `shows=${owed.shows.join(',')}\nfirst=${owed.shows[0]}\nowed=true\n`);
    return;
  }
  let cursor = {};
  try { cursor = JSON.parse(fs.readFileSync(CURSOR_PATH, 'utf8')); } catch { /* first run */ }
  // historical-backfill.yml has a backup cron (GitHub sometimes drops a
  // scheduled run, as it did for the first 06:37 run on 2026-10-09). Once
  // today's slice has started, later runs the same UTC day do nothing.
  if (!force && alreadyRanToday(cursor)) {
    console.log(`Historical backfill: today's slice already dispatched (cursor updated ${cursor.updatedAt}); nothing to do`);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'shows=\nfirst=\n');
    return;
  }
  if (!liveIds) console.log('::warning::historical-backfill: data/shows.json not found, so stale ids are not filtered (BRO-6866)');
  const { shows, dropped, next, cycle, from } = pickLiveBackfillSlice(all, cursor, count, liveIds);
  if (dropped.length) console.log(`Skipped ${dropped.length} id(s) no longer in shows.json (renamed or removed; prune them from scripts/backfill-batches.json): ${dropped.join(',')}`);
  console.log(`Historical backfill: ${shows.length} show(s) from position ${from} of ${all.length} (cycle ${cycle}); next position ${next}`);
  console.log(shows.join(','));
  // BRO-7551: make the cycle and cursor visible in the job summary. Cost per
  // cycle: node scripts/probe-historical-backfill-yield.js.
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Historical backfill: cycle ${cycle}, ${shows.length} show(s) from position ${from} of ${all.length}, next cursor ${next}\n`);
  }
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `shows=${shows.join(',')}\n`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `first=${shows[0] || ''}\n`);
  if (!dryRun) {
    fs.mkdirSync(path.dirname(CURSOR_PATH), { recursive: true });
    fs.writeFileSync(CURSOR_PATH, JSON.stringify({ next, cycle, total: all.length, updatedAt: new Date().toISOString() }, null, 2) + '\n');
  }
}

if (require.main === module) main();
module.exports = { nextBackfillSlice, pickLiveBackfillSlice, pickOwedSlice, measureYield, alreadyRanToday, DEFAULT_COUNT };
