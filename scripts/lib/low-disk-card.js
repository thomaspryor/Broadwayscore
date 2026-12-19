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
 * CLI: low-disk-card.js --repo=<main checkout> --state=<file> [--floor-gb=30] [--dry-run]
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { freeGb } = require('../check-mac-disk-free.js');

const MIN_LOW_MS = 45 * 60e3; // one hourly run to the next, with slack
const REFILE_MS = 24 * 3600e3;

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
  const kept = state && state.filedAt ? { filedAt: state.filedAt } : {};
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
    `The Mac Studio has ${free.toFixed(1)} GiB free, under ${floorGb} GiB, and was still short at least 45 minutes after the cleanup first found it low. App simulator builds are refused when free space is short (they need 23 to 40 GiB, depending on how many jobs run).`,
    '',
    'Find what grew and fix the cause:',
    '1. `bash scripts/gc-merged-worktrees.sh --dry-run` lists every worktree it keeps and why.',
    '2. `node scripts/lib/reap-stale-tmp.js --dry-run` does the same for /private/tmp.',
    '3. Free space only through those two scripts. If one keeps something it should not, fix its rule. Never delete uncommitted or unpushed work.',
    '',
    'Background and past causes: BRO-9627, BRO-8526, BRO-8178.',
    '',
    '## Acceptance criteria',
    `VERIFY: node scripts/check-mac-disk-free.js --min-gb=${floorGb}`,
  ].join('\n');
  return ['create', 'Mac Studio is low on disk after the hourly cleanup', '--priority', '2', '--dispatch',
    '--mac-only', 'worktrees and disk on the Mac Studio: only a session there can see or free them',
    '--condition-key', 'mac-low-disk', '--source', 'gc-merged-worktrees', '--notes', notes];
}

function main(argv) {
  const get = (n) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : ''; };
  const repo = get('repo');
  const stateFile = get('state');
  const floorGb = Number(get('floor-gb') || 30);
  if (!repo || !stateFile || !(floorGb > 0)) { console.error('usage: low-disk-card.js --repo=<path> --state=<file> [--floor-gb=30] [--dry-run]'); return 2; }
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
  if (argv.includes('--dry-run')) { console.log(`low-disk card (dry-run): ${what}; would ${d.file ? '' : 'not '}file`); return 0; }
  if (!save(d.state) && fileWhenUnsaved({ low: d.low, state: d.state, nowMs })) d.file = true;
  if (!d.file) { console.log(`low-disk card: ${what}; nothing to file`); return 0; }
  const out = execFileSync('node', [path.join(__dirname, '..', 'linear-brain.js'), ...cardArgs({ free, floorGb })],
    { cwd: repo, encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
  save({ ...d.state, filedAt: new Date().toISOString() });
  const id = /BRO-\d+/.exec(out);
  console.log(`low-disk card: ${what}; filed ${id ? id[0] : '(no id in output)'}`);
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) {
    console.error(`low-disk card failed: ${String(err.stderr || err.message).trim().split('\n')[0].slice(0, 300)}`);
    process.exitCode = 1;
  }
}

module.exports = { decide, fileWhenUnsaved, cardArgs, MIN_LOW_MS, REFILE_MS };
