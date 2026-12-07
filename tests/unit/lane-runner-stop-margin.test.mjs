// BRO-8906: the lane must be over, drain included, at least 10 min before its CI step is killed (Galileo night 2026-12-06:
// 285 min cap, 270 window, the verified-live poll for the last batch ran into the cap).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const M = require('../../scripts/lib/opening-night-lane/lane-stop-margin.js');
const MIN = 60000;
const WF = fs.readFileSync(path.join(ROOT, '.github/workflows/opening-night-lane-live.yml'), 'utf8');

test('hard stop leaves at least the margin before the step cap', () => {
  for (const cap of [285, 120, 60]) {
    const t = M.laneStopTimes({ stepCapMin: cap, windowMin: 270 });
    assert.ok(cap * MIN - t.hardStopMs >= M.MIN_MARGIN_MIN * MIN, `cap ${cap}`);
  }
});

test('a margin below 10 min is raised to 10', () => {
  assert.equal(M.laneStopTimes({ stepCapMin: 285, windowMin: 270, marginMin: 1 }).hardStopMs, 275 * MIN);
});

test('the window ends early enough that a batch at the edge still gets the drain', () => {
  const t = M.laneStopTimes({ stepCapMin: 285, windowMin: 275 });
  assert.equal(t.windowMs, (285 - 10 - M.DEFAULT_DRAIN_MIN) * MIN);
  assert.ok(t.hardStopMs - t.windowMs >= M.DEFAULT_DRAIN_MIN * MIN);
});

test('a window shorter than the cap allows is kept as is', () => {
  assert.equal(M.laneStopTimes({ stepCapMin: 285, windowMin: 120 }).windowMs, 120 * MIN);
});

test('no step cap (replay, rehearsal, local run): window unchanged, no hard stop', () => {
  assert.deepEqual(M.laneStopTimes({ windowMin: 270 }), { windowMs: 270 * MIN, hardStopMs: undefined });
  assert.deepEqual(M.laneStopTimes({}), { windowMs: undefined, hardStopMs: undefined });
});

test('verify timeout is cut to the hard stop, never raised, never below one poll', () => {
  const start = 1000000; const hard = 275 * MIN; const full = 30 * MIN;
  assert.equal(M.clampVerifyTimeoutMs({ timeoutMs: full, startMs: start, hardStopMs: hard, nowMs: start + 270 * MIN + 30000 }), 5 * MIN - 30000);
  assert.equal(M.clampVerifyTimeoutMs({ timeoutMs: full, startMs: start, hardStopMs: hard, nowMs: start + 10 * MIN }), full);
  assert.equal(M.clampVerifyTimeoutMs({ timeoutMs: full, startMs: start, hardStopMs: hard, nowMs: start + 300 * MIN }), M.MIN_VERIFY_MS);
  assert.equal(M.clampVerifyTimeoutMs({ timeoutMs: full, startMs: start, hardStopMs: undefined, nowMs: start }), full);
});

test('the Galileo case: last batch at the window edge cannot poll past the hard stop', () => {
  const t = M.laneStopTimes({ stepCapMin: 285, windowMin: 270 });
  const start = 0;
  const publishedAt = t.windowMs + 3 * MIN; // a batch dispatched just after the window edge
  const timeout = M.clampVerifyTimeoutMs({ timeoutMs: 30 * MIN, startMs: start, hardStopMs: t.hardStopMs, nowMs: publishedAt });
  assert.ok(publishedAt + timeout <= t.hardStopMs);
  assert.ok(285 * MIN - (publishedAt + timeout) >= 10 * MIN);
});

test('workflow: the lane step cap env equals the step timeout-minutes (they cannot drift)', () => {
  const step = WF.split('- name: Run the lane')[1].split('- name:')[0];
  const cap = step.match(/timeout-minutes:\s*(\d+)/)[1];
  const env = step.match(/OPENING_NIGHT_LANE_STEP_CAP_MIN:\s*'(\d+)'/)[1];
  assert.equal(env, cap);
});

test('driver and runner wire the hard stop (a revert of the wiring fails here)', () => {
  const drv = fs.readFileSync(path.join(ROOT, 'scripts/lib/opening-night-lane/driver.js'), 'utf8');
  const run = fs.readFileSync(path.join(ROOT, 'scripts/lib/opening-night-lane/lane-runner.js'), 'utf8');
  assert.match(drv, /OPENING_NIGHT_LANE_STEP_CAP_MIN/);
  assert.match(drv, /hardStopMs/);
  assert.match(run, /clampVerifyTimeoutMs/);
});

const D = require('../../scripts/lib/opening-night-lane/lane-discard-leftovers.js');
const NIGHT_JOB = WF.slice(WF.indexOf('\n  night:\n'), WF.indexOf('\n  shadow:\n'));

test('workflow resets tracked leftovers after the lane and before any push step', () => {
  const lane = WF.indexOf('- name: Run the lane');
  const i = WF.indexOf("- name: Discard the lane's local leftovers on tracked files");
  assert.ok(lane > 0 && i > lane, 'after the lane step');
  assert.ok(i < WF.indexOf('- name: Push scored reviews to review-texts', lane), 'before the first push step');
  assert.ok(i < WF.indexOf('- name: Record lane stood down', lane), 'before the stood-down push');
  assert.ok(i < WF.indexOf('- name: Commit alert ledger', lane), 'before the alert ledger push');
  assert.ok(i < WF.indexOf('- name: Commit scraper-spend ledger', lane), 'before the spend ledger push');
  assert.match(WF.slice(i, i + 2200), /run: node scripts\/lib\/opening-night-lane\/lane-discard-leftovers\.js/);
});

// The keep-list must be exactly what the job stages: a staged file that was reset loses the lane's work, a missing keep
// entry brings the autostash conflict back. Derived from the job's own `git add` lines, not copied (BRO-8906).
function gitAddTargets(text) {
  const out = new Set();
  // Literal paths only: `git add "$f"` (push-review-texts) runs inside the nested data/review-texts repo, not this one.
  for (const m of text.matchAll(/^\s*git add\s+([^;&|\n]+)/gm)) {
    for (const tok of m[1].trim().split(/\s+/)) if (!tok.startsWith('-') && !/^\d*[<>]/.test(tok) && !/[$"'`]/.test(tok)) out.add(tok);
  }
  return out;
}
test('discard keep-list equals the paths the night job stages with git add (job steps + composite actions it uses)', () => {
  const staged = gitAddTargets(NIGHT_JOB);
  for (const m of NIGHT_JOB.matchAll(/uses:\s*\.\/\.github\/actions\/([\w-]+)/g)) {
    const f = path.join(ROOT, '.github/actions', m[1], 'action.yml');
    if (fs.existsSync(f)) for (const t of gitAddTargets(fs.readFileSync(f, 'utf8'))) staged.add(t);
  }
  assert.ok(staged.size >= 6, `found only ${staged.size} git add targets: parser broke`);
  assert.deepEqual([...staged].sort(), [...D.KEEP_PATHS].sort());
});

test('night job never stages everything (that would stage the leftovers again)', () => {
  const texts = [NIGHT_JOB];
  for (const m of NIGHT_JOB.matchAll(/uses:\s*\.\/\.github\/actions\/([\w-]+)/g)) {
    const f = path.join(ROOT, '.github/actions', m[1], 'action.yml');
    if (fs.existsSync(f)) texts.push(fs.readFileSync(f, 'utf8'));
  }
  for (const t of texts) assert.doesNotMatch(t, /git add\s+(-\w*A\w*|--all|-u|\.)(\s|$)|git commit\s[^\n]*\s-\w*a\b/);
});

test('discard step runs even when the lane step was skipped', () => {
  const m = NIGHT_JOB.match(/name: Discard the lane's local leftovers[^\n]*\n\s+if: ([^\n]+)/);
  assert.ok(m, 'discard step not found');
  assert.equal(m[1].trim(), 'always()');
});

test('discard resets any dirty tracked file that is not staged, including ones nobody listed', () => {
  const dirty = [
    'public/data/shows/galileo-2026.json', 'data/audience-reviews-lbo.json', 'data/awards.json',
    'data/some-future-core-file.json', // a leftover no one has seen yet
    'data/audit/alert-ledger.json', 'data/audit/scraper-spend-ledger.jsonl',
    'data/opening-night/lane-stood-down/galileo-2026__2026-12-06.json',
  ];
  assert.deepEqual(D.pathsToDiscard(dirty), [
    'public/data/shows/galileo-2026.json', 'data/audience-reviews-lbo.json', 'data/awards.json', 'data/some-future-core-file.json',
  ]);
  assert.deepEqual(D.pathsToDiscard([]), []);
});

test('nothing the job stages is a leftover path, and the old hard-coded list is gone', () => {
  assert.doesNotMatch(NIGHT_JOB, /git checkout -- public\/data/);
  for (const k of D.KEEP_PATHS) assert.ok(!k.startsWith('public/data'), k);
});

test('drain does not start another publish after the hard stop (re-queued rows would loop past the cap)', () => {
  const run = fs.readFileSync(path.join(ROOT, 'scripts/lib/opening-night-lane/lane-runner.js'), 'utf8');
  assert.match(run, /const pastHardStop = \(\) => hardStopMs >= 0 && now\(\) - t0 >= hardStopMs/);
  assert.match(run, /!abandonPending\(\) && !pastHardStop\(\) && guard\+\+ < 20/);
  assert.match(run, /!abandonPending\(\) && !pastHardStop\(\) && publishErrors\(\)/);
});

test('maybePublish itself refuses past the hard stop, and pastHardStop is defined before first use', () => {
  const run = fs.readFileSync(path.join(ROOT, 'scripts/lib/opening-night-lane/lane-runner.js'), 'utf8');
  assert.match(run, /abandonPending\(\) \|\| pastHardStop\(\)\) return;/);
  assert.ok(run.indexOf('const pastHardStop') < run.indexOf('const maybePublish'));
});
