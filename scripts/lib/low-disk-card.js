#!/usr/bin/env node
'use strict';
/**
 * low-disk-card.js (BRO-9627): file a Linear card when the Mac is STILL short of
 * disk after the hourly worktree GC has cleaned what it safely can.
 *
 * Low disk used to show only in the morning digest, so on 2026-12-19 every app
 * simulator build was refused for hours first. gc-merged-worktrees.sh calls this
 * at the end of a real run. It files when free space is still under --floor-gb
 * 45+ minutes after the first low reading (one reading can be a build in
 * flight), then at most once a day while it stays low; --condition-key puts repeats on the same open card.
 * The card never triggers a cleanup by itself.
 *
 * Second trigger (BRO-9649): the app repo's heartbeat step "Disk ready for a
 * build" skipped for 60+ minutes. That bar moves with the live storage leases
 * (mac-storage-budget.py: build + leases + highest floor), so free space can sit
 * above --floor-gb while every app test is refused. It files its own urgent card.
 *
 * CLI: low-disk-card.js --repo=<main checkout> --state=<file> [--floor-gb=N] [--dry-run]
 * (default floor: readyThresholdGiB() in mac-storage-budget.js, the app-test bar beside two web workers)
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { freeGb } = require('../check-mac-disk-free.js');
const { DEFAULT_DISPATCH_DISK_FLOOR_GB } = require('./dispatch-disk-floor.js');
const { APP_REPO, READY_STEP, blockedStreak, readHeartbeats, recordHeartbeat } = require('./app-heartbeat.js');

const MIN_LOW_MS = 45 * 60e3; // one hourly run to the next, with slack
const REFILE_MS = 24 * 3600e3;
// The admission sum with two web workers running comes from the one shared
// formula (mac-storage-budget.js, mirrored from mac-storage-budget.py; BRO-9649).
const { appTestNeedGiB, readyThresholdGiB, APP_BUILD_GIB: APP_BUILD_GB, APP_FLOOR_GIB, WORKER_LEASE_GIB } = require('./mac-storage-budget.js');
const WORKER_LEASE_GB = WORKER_LEASE_GIB.full;
const appTestNeedGb = (workers = 2) => appTestNeedGiB(workers);

const filedRecently = (state, nowMs) => {
  const ms = Date.parse(state && state.filedAt);
  return Number.isFinite(ms) && nowMs - ms < REFILE_MS;
};

/** Pure: next state, and whether to file now. State is {lowSince?, filedAt?}:
 *  the GC also runs outside its hourly slot, so "still low" is measured in time,
 *  not runs. A failed filing must leave filedAt alone (see main) so the next run
 *  tries again. filedAt outlives a recovery, so free space hovering at the floor
 *  still files at most daily. */
function decide({ state, free, floorGb, nowMs }) {
  if (!Number.isFinite(free) || !Number.isFinite(floorGb)) return { file: false, low: false, state: state || {} };
  const kept = {};
  for (const k of ['filedAt', 'blockedFiledAt']) if (state && state[k]) kept[k] = state[k];
  if (free >= floorGb) return { file: false, low: false, state: kept };
  const since = Date.parse(state && state.lowSince);
  const known = Number.isFinite(since) && since <= nowMs;
  return {
    file: known && nowMs - since >= MIN_LOW_MS && !filedRecently(state, nowMs),
    low: true,
    state: { ...kept, lowSince: known ? state.lowSince : new Date(nowMs).toISOString() },
  };
}

/** Pure: a disk too full to save the state file cannot remember it was low, so
 *  file at once instead of waiting for a second reading. While that lasts, every
 *  run adds a note to the one open card: accepted, the disk is at zero. */
function fileWhenUnsaved({ low, state, nowMs }) {
  return Boolean(low) && !filedRecently(state, nowMs);
}

function cardArgs({ free, floorGb }) {
  const notes = [
    `The Mac Studio has ${free.toFixed(1)} GiB free, under ${floorGb} GiB, and was still short at least 45 minutes after the cleanup first found it low. App simulator builds are refused when free space is short (they need ${APP_BUILD_GB + APP_FLOOR_GIB} GiB alone, or about ${appTestNeedGb()} with two web workers running).`,
    '',
    'Find what grew and fix the cause:',
    '1. `bash scripts/gc-merged-worktrees.sh --dry-run` lists every worktree it keeps and why.',
    '2. `node scripts/lib/reap-stale-tmp.js --dry-run` does the same for /private/tmp.',
    '3. Free space only through those two scripts. If one keeps something it should not, fix its rule. Never delete uncommitted or unpushed work.',
    '',
    'Background and past causes: BRO-9627, BRO-8526, BRO-8178.',
    '',
    '## Acceptance criteria',
    // The default floor stays implicit, so the card follows the shared formula if it moves.
    `VERIFY: node scripts/check-mac-disk-free.js${floorGb === readyThresholdGiB() ? '' : ` --min-gb=${floorGb}`}`,
  ].join('\n');
  return ['create', 'Mac Studio is low on disk after the hourly cleanup', '--priority', '2', '--dispatch',
    '--mac-only', 'worktrees and disk on the Mac Studio: only a session there can see or free them',
    '--condition-key', 'mac-low-disk', '--source', 'gc-merged-worktrees', '--notes', notes];
}

function blockedCardArgs({ free, since }) {
  const need = appTestNeedGb();
  const notes = [
    `The app heartbeat step "${READY_STEP}" has been skipped in every finished run since ${since}, so app simulator tests do not start on the Mac Studio. The usual cause is free disk, but that step also fails for an unsafe runner checkout: read the log first. The Mac has ${free.toFixed(1)} GiB free; with two web workers running a test needs about ${need} GiB (${APP_BUILD_GB} build + 2 x ${WORKER_LEASE_GB} worker leases + ${DEFAULT_DISPATCH_DISK_FLOOR_GB} reserve).`,
    '',
    '1. The newest skipped run logs what it needed and who held it: `gh run list -R ' + APP_REPO + ' -w mac-runner-heartbeat.yml`, then `gh run view <id> -R ' + APP_REPO + ' --log`.',
    '2. If free space is the problem: `bash scripts/gc-merged-worktrees.sh --dry-run` and `node scripts/lib/reap-stale-tmp.js --dry-run` list what is kept and why. Free space only through those scripts.',
    '3. If the leases are the problem, too many Mac jobs run at once. Do not lower the build budget or the floors without a measured peak.',
    '',
    'Background and past causes: BRO-9649, BRO-9627.',
    '',
    '## Acceptance criteria',
    'VERIFY: node scripts/check-mac-disk-free.js --app-tests',
  ].join('\n');
  return ['create', 'App simulator tests blocked on the Mac Studio for an hour', '--priority', '1', '--dispatch',
    '--mac-only', 'worktrees and disk on the Mac Studio: only a session there can see or free them',
    '--condition-key', 'mac-app-tests-disk-blocked', '--source', 'gc-merged-worktrees', '--notes', notes];
}

function fileCard(repo, args) {
  const out = execFileSync('node', [path.join(__dirname, '..', 'linear-brain.js'), ...args],
    { cwd: repo, encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
  const id = /BRO-\d+/.exec(out);
  return id ? id[0] : '(no id in output)';
}

function main(argv) {
  const get = (n) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : ''; };
  const repo = get('repo');
  const stateFile = get('state');
  const floorGb = Number(get('floor-gb') || readyThresholdGiB());
  if (!repo || !stateFile || !(floorGb > 0)) { console.error('usage: low-disk-card.js --repo=<path> --state=<file> [--floor-gb=N, default readyThresholdGiB()] [--dry-run]'); return 2; }
  let state = null;
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first run */ }
  const free = freeGb(repo);
  const nowMs = Date.now();
  const d = decide({ state, free, floorGb, nowMs });
  // Best effort: on a completely full disk this write fails, and that is exactly
  // when the card must still be filed. Temp + rename never truncates the old state.
  const save = (s) => {
    const tmp = `${stateFile}.${process.pid}.tmp`;
    try { fs.writeFileSync(tmp, `${JSON.stringify(s)}\n`); fs.renameSync(tmp, stateFile); return true; } catch (err) {
      console.error(`low-disk card: state not saved (${err.code || err.message})`);
      try { fs.unlinkSync(tmp); } catch { /* never created */ }
      return false;
    }
  };
  const what = `${free.toFixed(1)}GiB free, floor ${floorGb}, ${d.low ? `low since ${d.state.lowSince}` : 'not low'}`;
  let streak = { blocked: false, since: null };
  let beat;
  try {
    const beats = readHeartbeats();
    // The card's own VERIFY reads this where GitHub is out of reach (BRO-9661).
    if (!argv.includes('--dry-run')) recordHeartbeat(repo, beats[0]);
    streak = blockedStreak(beats, nowMs);
    beat = streak.blocked ? `app tests blocked since ${streak.since}` : 'app tests not blocked for an hour';
  } catch (err) { beat = `app heartbeat unreadable (${String(err.stderr || err.message).trim().split('\n')[0].slice(0, 120)})`; }
  const fileBlocked = streak.blocked && !filedRecently({ filedAt: d.state.blockedFiledAt }, nowMs);
  if (argv.includes('--dry-run')) {
    console.log(`low-disk card (dry-run): ${what}; would ${d.file ? '' : 'not '}file`);
    console.log(`app-test card (dry-run): ${beat}; would ${fileBlocked ? '' : 'not '}file`);
    return 0;
  }
  if (!save(d.state) && fileWhenUnsaved({ low: d.low, state: d.state, nowMs })) d.file = true;
  let next = d.state;
  // Urgent first. One card per run: both describe the same disk, so the general
  // one waits for the next run instead of dispatching a second job beside it.
  // A failed filing is logged, retried next run, and never stops the general one.
  if (fileBlocked) {
    try {
      const id = fileCard(repo, blockedCardArgs({ free, since: streak.since }));
      next = { ...next, blockedFiledAt: new Date().toISOString() };
      save(next);
      console.log(`app-test card: ${beat}; filed ${id}`);
      return 0;
    } catch (err) { console.error(`app-test card failed: ${String(err.stderr || err.message).trim().split('\n')[0].slice(0, 300)}`); }
  } else console.log(`app-test card: ${beat}; nothing to file`);
  if (!d.file) { console.log(`low-disk card: ${what}; nothing to file`); return 0; }
  const id = fileCard(repo, cardArgs({ free, floorGb }));
  save({ ...next, filedAt: new Date().toISOString() });
  console.log(`low-disk card: ${what}; filed ${id}`);
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) {
    console.error(`low-disk card failed: ${String(err.stderr || err.message).trim().split('\n')[0].slice(0, 300)}`);
    process.exitCode = 1;
  }
}

module.exports = { decide, fileWhenUnsaved, cardArgs, blockedCardArgs, appTestNeedGb, MIN_LOW_MS, REFILE_MS };
