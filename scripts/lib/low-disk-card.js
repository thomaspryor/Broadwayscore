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
 * A live app-test lease pauses readings for up to three hours, unless free space
 * falls below the app's hard floor. An admitted test already owns its build space.
 * The card never triggers a cleanup by itself.
 *
 * Second trigger (BRO-9649): the app repo's heartbeat step "Disk ready for a
 * build" skipped for 60+ minutes. That bar moves with the live storage leases
 * (mac-storage-budget.py: build + leases + floor), so free space can sit
 * above --floor-gb while every app test is refused. It files its own urgent card.
 *
 * Either card names the swap size and the biggest process when swap is what fills
 * the disk (BRO-9661): the cleanup scripts cannot free that.
 *
 * CLI: low-disk-card.js --repo=<main checkout> --state=<file> [--floor-gb=N] [--dry-run]
 * (default floor: readyThresholdGiB() in mac-storage-budget.js, the app-test bar beside two web workers)
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { freeGb } = require('../check-mac-disk-free.js');
const { SWAP_HOG_GIB, currentSwapUsage, currentTopProcess, swapDiskNote } = require('./swap-pressure.js');
const { sampleMacMemory, memoryLog, episodeDecision, noticeArgs, growthDecision, growthCapture } = require('./fseventsd-monitor.js');
const { APP_REPO, READY_STEP, blockedStreak, readHeartbeats, recordHeartbeat } = require('./app-heartbeat.js');

const MIN_LOW_MS = 45 * 60e3; // one hourly run to the next, with slack
const REFILE_MS = 24 * 3600e3;
const APP_TEST_LEASE_CAP_MS = 3 * 3600e3;
// The admission sum with two web workers running comes from the one shared
// formula (mac-storage-budget.js, mirrored from mac-storage-budget.py; BRO-9649).
const { appTestNeedGiB, readyThresholdGiB, APP_BUILD_GIB: APP_BUILD_GB, APP_FLOOR_GIB, WORKER_LEASE_GIB } = require('./mac-storage-budget.js');
const WORKER_LEASE_GB = WORKER_LEASE_GIB.full;
const appTestNeedGb = (workers = 2) => appTestNeedGiB(workers);

/** Read the Python budget's live app reservation on this disk, without changing
 *  it. Leases have no job label or acquisition time: the app reserves 18/5 GiB,
 *  and `start` is its owner's UTC ps lstart identity. Using process start bounds
 *  suppression conservatively, even if the reservation was acquired later. */
function readAppTestLease(directory, leaseFile = path.join(os.homedir(), '.bsc-mac-runner-storage', 'budget-v1', 'leases.json')) {
  try {
    const entries = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return null;
    const device = fs.statSync(directory).dev;
    let oldest = Infinity;
    for (const lease of Object.values(entries)) {
      if (!lease || lease.device !== device || lease.bytes !== APP_BUILD_GB * 1024 ** 3
        || lease.floor !== APP_FLOOR_GIB * 1024 ** 3 || !Number.isInteger(lease.pid) || lease.pid < 2
        || typeof lease.start !== 'string') continue;
      const startMs = Date.parse(`${lease.start} UTC`);
      if (!Number.isFinite(startMs)) continue;
      try {
        // An exact process-start match rejects exited owners and recycled PIDs.
        const current = execFileSync('/bin/ps', ['-p', String(lease.pid), '-o', 'lstart='],
          { encoding: 'utf8', timeout: 1000, killSignal: 'SIGKILL',
            env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        if (current === lease.start) oldest = Math.min(oldest, startMs);
      } catch { /* unreadable or dead owner: never suppress an alert */ }
    }
    return Number.isFinite(oldest) ? { startedAt: new Date(oldest).toISOString() } : null;
  } catch { return null; } // missing or corrupt budget: retain normal alert behavior
}

// BRO-9661: 11.3 GiB of loose git objects hid behind a cleanup that failed every
// night, and neither script the cards name looks inside .git.
const GIT_STEP = '`git -C ~/Broadwayscore count-objects -vH`: `size` is what the nightly git cleanup has not packed yet. Over about 4 GiB, read `node scripts/mac-resilience-guard.js --gc-health`, then run `node scripts/mac-resilience-guard.js --gc-now`.';

const filedRecently = (state, nowMs) => {
  const ms = Date.parse(state && state.filedAt);
  return Number.isFinite(ms) && nowMs - ms < REFILE_MS;
};

/** Pure: next state, and whether to file now. State is {lowSince?, filedAt?}:
 *  the GC also runs outside its hourly slot, so "still low" is measured in time,
 *  not runs. A failed filing must leave filedAt alone (see main) so the next run
 *  tries again. filedAt outlives a recovery, so free space hovering at the floor
 *  still files at most daily. */
function decide({ state, free, floorGb, nowMs, appTestLease }) {
  if (!Number.isFinite(free) || !Number.isFinite(floorGb)) return { file: false, low: false, state: state || {} };
  const leaseStart = Date.parse(appTestLease && appTestLease.startedAt);
  if (free >= APP_FLOOR_GIB && Number.isFinite(leaseStart)
    && leaseStart <= nowMs && nowMs - leaseStart < APP_TEST_LEASE_CAP_MS) {
    // Ignore the reading, including apparent recovery: neither start nor clear
    // lowSince. low=false also prevents the failed-state-write fallback filing.
    return { file: false, low: false, state: state || {} };
  }
  const kept = {};
  for (const k of ['filedAt', 'blockedFiledAt', 'fseventsd', 'fseventsdGrowth']) if (state && state[k]) kept[k] = state[k];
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

function cardArgs({ free, floorGb, swapNote = '' }) {
  const notes = [
    `The Mac Studio has ${free.toFixed(1)} GiB free, under ${floorGb} GiB, and was still short at least 45 minutes after the cleanup first found it low. App simulator builds are refused when free space is short (they need ${APP_BUILD_GB + APP_FLOOR_GIB} GiB alone, or about ${appTestNeedGb()} with two web workers running).`,
    ...(swapNote ? ['', swapNote] : []),
    '',
    'Find what grew and fix the cause:',
    '1. `bash scripts/gc-merged-worktrees.sh --dry-run` lists every worktree it keeps and why.',
    '2. `node scripts/lib/reap-stale-tmp.js --dry-run` does the same for /private/tmp.',
    `3. ${GIT_STEP}`,
    '4. Free space only through those scripts. If one keeps something it should not, fix its rule. Never delete uncommitted or unpushed work.',
    '',
    'Background and past causes: BRO-9646, BRO-9627, BRO-8526, BRO-8178.',
    '',
    '## Acceptance criteria',
    // The default floor stays implicit, so the card follows the shared formula if it moves.
    `VERIFY: node scripts/check-mac-disk-free.js${floorGb === readyThresholdGiB() ? '' : ` --min-gb=${floorGb}`}`,
  ].join('\n');
  return ['create', 'Mac Studio is low on disk after the hourly cleanup', '--priority', '2', '--dispatch',
    '--mac-only', 'worktrees and disk on the Mac Studio: only a session there can see or free them',
    '--condition-key', 'mac-low-disk', '--source', 'gc-merged-worktrees', '--notes', notes];
}

function blockedCardArgs({ free, since, swapNote = '' }) {
  const need = appTestNeedGb();
  const notes = [
    `The app heartbeat step "${READY_STEP}" has been skipped in every finished run since ${since}, so app simulator tests do not start on the Mac Studio. The usual cause is free disk, but that step also fails for an unsafe runner checkout: read the log first. The Mac has ${free.toFixed(1)} GiB free; with two web workers running a test needs about ${need} GiB (${APP_BUILD_GB} build + 2 x ${WORKER_LEASE_GB} worker leases + ${need - APP_BUILD_GB - 2 * WORKER_LEASE_GB} reserve).`,
    ...(swapNote ? ['', swapNote] : []),
    '',
    '1. The newest skipped run logs what it needed and who held it: `gh run list -R ' + APP_REPO + ' -w mac-runner-heartbeat.yml`, then `gh run view <id> -R ' + APP_REPO + ' --log`.',
    '2. If free space is the problem: `bash scripts/gc-merged-worktrees.sh --dry-run` and `node scripts/lib/reap-stale-tmp.js --dry-run` list what is kept and why. Free space only through those scripts and the next one.',
    `3. ${GIT_STEP}`,
    '4. If the leases are the problem, too many Mac jobs run at once. Do not lower the build budget or the floors without a measured peak.',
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

function main(argv, { file = fileCard, heartbeats = readHeartbeats, free: measure = freeGb, swap = currentSwapUsage, top = currentTopProcess, memory = sampleMacMemory, growth = growthCapture, lease = readAppTestLease } = {}) {
  const get = (n) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : ''; };
  const repo = get('repo');
  const stateFile = get('state');
  const floorGb = Number(get('floor-gb') || readyThresholdGiB());
  if (!repo || !stateFile || !(floorGb > 0)) { console.error('usage: low-disk-card.js --repo=<path> --state=<file> [--floor-gb=N, default readyThresholdGiB()] [--dry-run]'); return 2; }
  let state = null;
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first run */ }
  const free = measure(repo);
  const nowMs = Date.now();
  const appTestLease = lease(repo);
  const d = decide({ state, free, floorGb, nowMs, appTestLease });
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
  // Log before heartbeat/network calls, on every hourly run, including healthy
  // disk and active app leases. The six-hour digest throttle cannot hide this.
  let sample = null;
  try { sample = memory(); } catch (err) { console.error(`Mac memory sample failed: ${err.message}`); }
  const episode = episodeDecision(state?.fseventsd, sample?.fseventsd);
  if (sample) console.log(memoryLog(sample, free, nowMs));
  if (episode.state) d.state = { ...d.state, fseventsd: episode.state };
  else { d.state = { ...d.state }; delete d.state.fseventsd; }
  const rise = growthDecision(state?.fseventsdGrowth, sample?.fseventsd);
  if (rise.capture) {
    const { line, complete } = growth(sample.fseventsd, nowMs);
    console.log(line);
    rise.state.done = complete;
  }
  if (rise.state) d.state.fseventsdGrowth = rise.state;
  else delete d.state.fseventsdGrowth;
  if (argv.includes('--dry-run')) {
    console.log(`fseventsd notice (dry-run): would ${episode.notify ? '' : 'not '}file`);
  } else if (episode.notify) {
    // Persist only successful notices. Failed filing retries next hour, while a
    // missing sample never clears a previous success. The condition key also
    // keeps a disk-full state-write failure on the same card.
    try {
      const id = file(repo, noticeArgs(sample));
      d.state.fseventsd = { ...episode.state, notifiedAt: new Date(nowMs).toISOString() };
      save(d.state);
      console.log(`fseventsd notice: filed ${id}`);
      return 0;
    } catch (err) { console.error(`fseventsd notice failed: ${String(err.message).split('\n')[0]}`); }
  }
  const what = `${free.toFixed(1)}GiB free, floor ${floorGb}, ${d.low ? `low since ${d.state.lowSince}` : 'not low'}`;
  let streak = { blocked: false, since: null };
  let beat;
  try {
    const beats = heartbeats();
    // The card's own VERIFY reads this where GitHub is out of reach (BRO-9661).
    if (!argv.includes('--dry-run')) recordHeartbeat(repo, beats[0]);
    streak = blockedStreak(beats, nowMs);
    beat = streak.blocked ? `app tests blocked since ${streak.since}` : 'app tests not blocked for an hour';
  } catch (err) { beat = `app heartbeat unreadable (${String(err.stderr || err.message).trim().split('\n')[0].slice(0, 120)})`; }
  const fileBlocked = streak.blocked && !filedRecently({ filedAt: d.state.blockedFiledAt }, nowMs);
  const used = d.low || fileBlocked ? swap() : undefined;
  const swapNote = used === undefined ? '' : swapDiskNote({ swap: used, top: used && used.totalMB / 1024 >= SWAP_HOG_GIB ? top() : null });
  if (swapNote) console.log(`swap: ${swapNote}`); // in the GC log every low run, not only when a card is filed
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
      const id = file(repo, blockedCardArgs({ free, since: streak.since, swapNote }));
      next = { ...next, blockedFiledAt: new Date().toISOString() };
      save(next);
      console.log(`app-test card: ${beat}; filed ${id}`);
      return 0;
    } catch (err) { console.error(`app-test card failed: ${String(err.stderr || err.message).trim().split('\n')[0].slice(0, 300)}`); }
  } else console.log(`app-test card: ${beat}; nothing to file`);
  if (!d.file) { console.log(`low-disk card: ${what}; nothing to file`); return 0; }
  const id = file(repo, cardArgs({ free, floorGb, swapNote }));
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

module.exports = { main, decide, readAppTestLease, fileWhenUnsaved, cardArgs, blockedCardArgs, appTestNeedGb, MIN_LOW_MS, REFILE_MS };
