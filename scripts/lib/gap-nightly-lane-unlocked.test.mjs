// BRO-8215: the nightly's 120-min Wayback prefix lane must run with the whole-run recovery lock RELEASED.
// From 2026-12-17 (BRO-9462 raised the lane 25 -> 120 min) the nightly held the lock through the lane, so the
// 20-min opening-window job (gap-recovery-opening-window.js: The Stage / NYT subscriber text for tonight's
// openings) got exit 3 "another review-text recovery run holds the run lock" every tick until ~10:05Z.
// Run: node --test scripts/lib/gap-nightly-lane-unlocked.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NIGHTLY = path.join(HERE, '..', 'gap-recovery-nightly.js');
const LOCK_LIB = path.join(HERE, 'recovery-run-lock.js');

function mainBody(src) {
  const i = src.indexOf('function main(');
  assert.ok(i > 0, 'gap-recovery-nightly.js has a main()');
  return src.slice(i);
}

test('the Wayback lane is spawned only by runWaybackLane, never inline in main() (BRO-8215)', () => {
  const src = fs.readFileSync(NIGHTLY, 'utf8');
  const spawns = [...src.matchAll(/wayback-prefix-lane\.js/g)].map((m) => m.index);
  const fnStart = src.indexOf('function runWaybackLane(');
  const fnEnd = src.indexOf('\n}\n', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'runWaybackLane exists');
  assert.ok(spawns.length >= 1, 'the nightly still runs the lane');
  for (const at of spawns) assert.ok(at > fnStart && at < fnEnd, 'wayback-prefix-lane.js is spawned outside runWaybackLane');
});

test('main() releases the whole-run lock before every runWaybackLane call, after the row is published (BRO-8215)', () => {
  const body = mainBody(fs.readFileSync(NIGHTLY, 'utf8'));
  const calls = [...body.matchAll(/runWaybackLane\(/g)].map((m) => m.index);
  assert.ok(calls.length >= 1, 'main() runs the lane');
  const release = body.indexOf('releaseRunLock()');
  assert.ok(release > 0, 'main() releases the run lock');
  const lastLockedStep = Math.max(body.indexOf('finishRow(row'), body.indexOf("gap-backlog-report.js"), body.indexOf('gap-terminal.js'), body.indexOf('recover-pending-subscriber-browser.js'), body.indexOf('gap-close-corroborated.js'));
  assert.ok(release > lastLockedStep, 'the lock is released only after every step that needs it');
  for (const at of calls) assert.ok(at > release, 'runWaybackLane runs while the whole-run lock is still held');
});

test('after releaseRunLock a second run (the opening-window driver) can take the lock while the nightly lives on', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8215-lock-'));
  const env = { ...process.env, RECOVERY_RUN_LOCK_PATH: path.join(dir, 'run.lock') };
  const probe = `const L=require(${JSON.stringify(LOCK_LIB)});try{L.acquireRunLock('opening-window-probe');console.log('ACQUIRED')}catch(e){console.log(e.code||e.message)}`;
  const nightly = `
    const { spawnSync } = require('child_process');
    const L = require(${JSON.stringify(LOCK_LIB)});
    L.acquireRunLock('gap-recovery-nightly');
    const held = spawnSync(process.execPath, ['-e', ${JSON.stringify(probe)}], { encoding: 'utf8', env: process.env }).stdout.trim();
    L.releaseRunLock();
    const lane = spawnSync(process.execPath, ['-e', ${JSON.stringify(probe)}], { encoding: 'utf8', env: process.env }).stdout.trim();
    console.log(JSON.stringify({ held, lane }));`;
  const r = spawnSync(process.execPath, ['-e', nightly], { encoding: 'utf8', env });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.held, 'ERUNLOCKBUSY', 'while the nightly holds the lock the opening-window run is refused');
  assert.equal(out.lane, 'ACQUIRED', 'once released (lane phase) the opening-window run gets the lock');
});
