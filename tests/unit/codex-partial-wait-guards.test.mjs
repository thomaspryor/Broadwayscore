// BRO-8844: a Codex partial landing whose only open items are a next-run wait, an optional follow-up, or an
// already-applied plan must not go back to Todo (BRO-8608, 8615, 8805, 8704). Uses the real helpers (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const r = require('../../scripts/lib/codex-runner.js');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOW = Date.parse('2026-12-06T15:00:00Z');

// Verbatim from BRO-8608's runner note (2026-12-04).
const APPLY_THEN_WAIT = 'Apply pending fix plan bro-8608 to private shows.json via execute-approved-fix.yml, then confirm the next check-corpus-drift run clears the alert (`node scripts/check-alert-condition-absent.js --key-b64 abc`).';
const OPTIONAL = 'Optional follow-up: the three other unsourced closingDates from bro-8456-tryouts (non-launched hubs) should get sources before those cities launch.';

test('a next-run wait with a runnable check is a wait: recheck in 2 days', () => {
  const w = r.waitOnlyRemaining(['Confirm the next scheduled check run clears the alert (`node scripts/check-alert-condition-absent.js --key-b64 abc`).'], NOW);
  assert.equal(w.recheckAfter, '2026-12-08');
});

test('over-match guards: work before the run, or no runnable check, is not a wait', () => {
  const cmd = ' (`node scripts/check-alert-condition-absent.js --key-b64 abc`)';
  for (const item of ['Investigate why the next scheduled run failed' + cmd, 'Backfill reviews before the next nightly run' + cmd, 'Confirm the next scheduled check run clears the alert.']) {
    assert.equal(r.waitOnlyRemaining([item], NOW), null, item);
  }
});

test('over-match guards: optional or apply clauses never swallow real work', () => {
  assert.equal(r.trimRemaining(['Optional: fix the broken parser before launch.']).open.length, 1);
  assert.equal(r.trimRemaining(['Backfill the records (optional), then verify.']).open.length, 1);
  assert.equal(r.trimRemaining(['Apply plan bro-1 to shows.json and fix the extractor for thestage.'], { planApplied: true }).open.length, 1);
  // a plan id that was not among the applied files stays open
  assert.equal(r.trimRemaining(['Apply plan bro-9 to private data.'], { planApplied: true, appliedFiles: ['data/pending-fixes/bro-8608.json'] }).open.length, 1);
  assert.equal(r.trimRemaining(['Apply plan bro-8608 to private data.'], { planApplied: true, appliedFiles: ['data/pending-fixes/bro-8608.json'] }).open.length, 0);
});

test('a next-run wait next to real work keeps the card in Todo', () => {
  assert.equal(r.waitOnlyRemaining(['Confirm the next scheduled run clears it.', 'Fix the extractor for thestage.'], NOW), null);
});

test('an optional item does not block', () => {
  const t = r.trimRemaining([OPTIONAL, '(Optional) tidy the log.']);
  assert.deepEqual(t.open, []);
  assert.equal(t.optional.length, 2);
  assert.deepEqual(r.trimRemaining(['Backfill the three shows.']).open, ['Backfill the three shows.']);
});

test('an applied plan counts as done, only with planApplied', () => {
  assert.equal(r.trimRemaining([APPLY_THEN_WAIT], { planApplied: false }).open[0], APPLY_THEN_WAIT);
  const t = r.trimRemaining([APPLY_THEN_WAIT], { planApplied: true });
  assert.equal(t.applied.length, 1);
  assert.match(t.open[0], /^confirm the next check-corpus-drift run clears the alert/);
  assert.deepEqual(r.trimRemaining(['Apply the plan.'], { planApplied: true }).open, []);
});

test('BRO-8608 end to end: applied plan + optional + next-run wait -> Paused 2 days out with a runnable check', () => {
  const t = r.trimRemaining([APPLY_THEN_WAIT, OPTIONAL], { planApplied: true });
  const w = r.waitOnlyRemaining(t.open, NOW);
  assert.equal(w.recheckAfter, '2026-12-08');
  assert.match(w.verify || '', /check-alert-condition-absent\.js/);
});

test('class guard: settleLanded trims remaining before the wait check and the Todo move', () => {
  const src = readFileSync(join(ROOT, 'scripts/codex/daily-runner.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function settleLanded('));
  const body = fn.slice(0, fn.indexOf('\nasync function ', 10));
  const trim = body.indexOf('R.trimRemaining(');
  assert.ok(trim > 0, 'settleLanded must call R.trimRemaining');
  assert.ok(trim < body.indexOf('R.waitOnlyRemaining('), 'trim before the wait check');
  assert.match(body, /planApplied = true/, 'an applied plan is passed to the trim');
});
