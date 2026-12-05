// BRO-8797: shadow verdicts of the three-level done rule. Requires the real module (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decideLevelRule, namedWorkflow, stampWrittenMs } = require('./recheck-level-rules.js');

const DAY = 864e5;
const NOW = Date.parse('2026-12-05T12:00:00Z');
const card = (body, at = '2026-12-01T10:00:00Z', extra = {}) => ({ id: 'x', name: 'Fix', notes: '', comments: [body], commentRecords: [{ body, createdAt: at }], stateType: 'backlog', ...extra });
const run = (iso, conclusion, status = 'completed') => ({ created_at: iso, conclusion, status });
const pass = { status: 'pass' };

test('L2 closes only on a green run of the named workflow after the fix', () => {
  const c = card('Fix landed; the nightly data-health-check.yml must run on it. RECHECK-AFTER: 2026-12-03');
  const cmd = 'node --test scripts/lib/x.test.mjs';
  assert.equal(namedWorkflow(c, cmd), 'data-health-check.yml');
  assert.equal(stampWrittenMs(c), Date.parse('2026-12-01T10:00:00Z'));
  const ok = decideLevelRule({ card: c, cmd, result: pass, now: NOW, runs: [run('2026-12-02T03:00:00Z', 'success')] });
  assert.deepEqual([ok.level, ok.verdict], ['L2', 'would-close']);
  // Only a run from before the fix, a skipped run, or no listing at all: unknown, never a pass.
  for (const runs of [[run('2026-11-30T03:00:00Z', 'success')], [run('2026-12-02T03:00:00Z', 'skipped')], [run('2026-12-02T03:00:00Z', null, 'in_progress')], null]) {
    assert.equal(decideLevelRule({ card: c, cmd, result: pass, now: NOW, runs }).verdict, 'unknown', JSON.stringify(runs));
  }
  assert.equal(decideLevelRule({ card: c, cmd, result: pass, now: NOW, runs: [run('2026-12-02T03:00:00Z', 'failure')] }).verdict, 'would-wait');
  assert.equal(decideLevelRule({ card: c, cmd, result: { status: 'fail' }, now: NOW, runs: [run('2026-12-02T03:00:00Z', 'success')] }).verdict, 'would-wait');
  // A workflow named on the check wins over the words.
  assert.equal(namedWorkflow(c, 'node scripts/check-workflow-run-status.js --workflow=land'), 'land.yml');
});

test('L2 checks that refuse stale job output close on their own pass; others still need a named run', () => {
  const c = card('Root cause fixed. RECHECK-AFTER: 2026-12-03');
  for (const cmd of ['node scripts/check-alert-condition-absent.js --key=x', 'node scripts/check-health-row-absent.js --row=y', 'node scripts/recurrence-detector.js --check-class stale-gather --quiet']) {
    assert.deepEqual([decideLevelRule({ card: c, cmd, result: pass, now: NOW }).level, decideLevelRule({ card: c, cmd, result: pass, now: NOW }).verdict], ['L2', 'would-close'], cmd);
  }
  assert.equal(decideLevelRule({ card: c, cmd: 'node scripts/spend-effect-check.js --since=2026-12-01', result: pass, now: NOW }).verdict, 'unknown');
});

test('L2 with no workflow named, or a stamp only in the description, is unknown', () => {
  const noWf = card('Fix landed; confirm after the next nightly run. RECHECK-AFTER: 2026-12-03');
  assert.equal(decideLevelRule({ card: noWf, cmd: 'node --test a.test.mjs', result: pass, now: NOW, runs: [] }).reason, 'no workflow named on the card');
  const body = { id: 'y', name: 'Fix', notes: 'nightly x.yml run. RECHECK-AFTER: 2026-12-03', comments: [], commentRecords: [] };
  assert.equal(decideLevelRule({ card: body, cmd: 'node --test a.test.mjs', result: pass, now: NOW, runs: [] }).reason, 'cannot tell when the fix landed');
});

test('L3 is never closed by a timeout: routed after 7 days, owner when it names a decision', () => {
  const cmd = 'node --test tests/unit/embargo.test.mjs';
  const early = card('Only observable at the next opening night. RECHECK-AFTER: 2026-12-01');
  assert.equal(decideLevelRule({ card: early, cmd, result: pass, now: NOW }).verdict, 'would-wait');
  const late = card('Only observable at the next opening night. RECHECK-AFTER: 2026-11-20');
  const w = decideLevelRule({ card: late, cmd, result: { status: 'fail' }, now: NOW });
  assert.deepEqual([w.level, w.verdict, w.route], ['L3', 'would-route', 'worker']);
  // A passing ordinary test past the date still routes: the pass does not show the event happened.
  assert.equal(decideLevelRule({ card: late, cmd, result: pass, now: NOW }).verdict, 'would-route');
  const owner = card('Needs the owner decision on the opening night copy. RECHECK-AFTER: 2026-11-20');
  assert.equal(decideLevelRule({ card: owner, cmd, result: pass, now: NOW }).route, 'owner');
  // An event-aware check (the recurrence detector now needs a graded opening) may close.
  const rc = 'node scripts/recurrence-detector.js --check-class missed-at-first-pass-west-end-stage --quiet';
  assert.equal(decideLevelRule({ card: card('x RECHECK-AFTER: 2026-11-20'), cmd: rc, result: pass, now: NOW }).verdict, 'would-close');
});

test('L1 records the existing close path', () => {
  const c = card('Fixed on main, RED-THEN-GREEN. RECHECK-AFTER: 2026-12-03');
  const r = decideLevelRule({ card: c, cmd: 'node --test tests/unit/show-format-coverage.test.mjs', result: pass, now: NOW, isSafe: () => true });
  assert.deepEqual([r.level, r.verdict], ['L1', 'would-close']);
  assert.equal(decideLevelRule({ card: c, cmd: 'node --test tests/unit/show-format-coverage.test.mjs', result: { skip: 'x' }, now: NOW, isSafe: () => true }).verdict, 'would-wait');
});

test('the nightly wiring builds a shadow row from a real mapped card', async () => {
  const { levelShadowFor } = require('../autonomous-acceptance-recheck.js');
  const c = card('Only observable at the next opening night. RECHECK-AFTER: 2026-11-20');
  const lv = await levelShadowFor({ card: c, cmd: 'node --test tests/unit/embargo.test.mjs', result: { status: 'fail' }, now: NOW });
  assert.equal(lv.verdict, 'would-route');
  assert.equal(await levelShadowFor({ card: null, cmd: null, result: {} }), null);
});

test('ship-check: newest run decides, main only, 48h freshness, miss classes only, exact --workflow flag', async () => {
  const c = card('Fix landed; the nightly data-health-check.yml must run on it. RECHECK-AFTER: 2026-12-03');
  const cmd = 'node --test scripts/lib/x.test.mjs';
  assert.equal(decideLevelRule({ card: c, cmd, result: pass, now: NOW, runs: [run('2026-12-02T03:00:00Z', 'success'), run('2026-12-04T03:00:00Z', 'failure')] }).verdict, 'would-wait');
  assert.equal(decideLevelRule({ card: c, cmd, result: pass, now: NOW, runs: [{ ...run('2026-12-02T03:00:00Z', 'success'), head_branch: 'old-pr' }] }).verdict, 'unknown');
  // A freshness-guarded check passing within 48h of the stamp may have read a pre-fix run.
  const fresh = card('Root cause fixed. RECHECK-AFTER: 2026-12-06', '2026-12-04T20:00:00Z');
  assert.equal(decideLevelRule({ card: fresh, cmd: 'node scripts/check-health-row-absent.js --row=y', result: pass, now: NOW }).verdict, 'would-wait');
  // Only miss classes are event-aware; another class passing says nothing about an opening night.
  const l3 = card('Only observable at the next opening night. RECHECK-AFTER: 2026-12-04');
  assert.equal(decideLevelRule({ card: l3, cmd: 'node scripts/recurrence-detector.js --check-class stale-gather --quiet', result: pass, now: NOW }).verdict, 'would-wait');
  assert.equal(namedWorkflow(c, 'node scripts/x.js --workflow-name=test.yml'), 'data-health-check.yml');
  // The nightly wiring asks for runs only when the rule needs them, and uses what it gets.
  const { levelShadowFor } = require('../autonomous-acceptance-recheck.js');
  let asked = null;
  const lv = await levelShadowFor({ card: c, cmd, result: pass, now: NOW, runsFor: (wf) => { asked = wf; return [run('2026-12-02T03:00:00Z', 'success')]; } });
  assert.equal(asked, 'data-health-check.yml');
  assert.equal(lv.verdict, 'would-close');
});
