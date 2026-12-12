// BRO-7655 class guard: the daily drift job must heal wrong-production Show Score
// mappings itself, before the strict audit looks. Without this step each recurrence
// (BRO-5866, 6434, 6825, 7610, 9033) needed a hand-written pending-fix plan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const wf = fs.readFileSync(new URL('../../.github/workflows/check-corpus-drift.yml', import.meta.url), 'utf8');
const idx = (s) => wf.indexOf(s);

test('drift workflow runs the wrong-production purge --apply', () => {
  assert.ok(idx('purge-wrong-production-show-score.js --apply') > 0);
});

test('purge runs before the drift audits', () => {
  const purge = idx('purge-wrong-production-show-score.js --apply');
  const audits = idx('scripts/check-corpus-drift.js');
  assert.ok(audits > 0 && purge < audits, 'purge must precede check-corpus-drift.js');
});

test('purge step commits the public files it writes and pushes with retry', () => {
  const start = idx('purge-wrong-production-show-score.js --apply');
  const block = wf.slice(start, start + 700);
  assert.match(block, /git add data\/show-score-urls\.json data\/show-score\.json/);
  assert.match(block, /push-with-retry\.sh/);
});

test('audience-buzz tombstone is pushed to the private core-data repo', () => {
  const start = idx('purge-wrong-production-show-score.js --apply');
  assert.ok(wf.indexOf('.github/actions/push-core-data', start) > start);
});
