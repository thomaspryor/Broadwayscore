// BRO-9758: a re-run whose edits are all already in place (result no-changes, nothing refused)
// is a success, not a failed job; no-changes with refused edits still fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const yml = fs.readFileSync(new URL('../../.github/workflows/execute-approved-fix.yml', import.meta.url), 'utf8');
const step = yml.slice(yml.indexOf('name: Update GitHub issue'), yml.indexOf('name: Notify on failure'));

test('Linear-id plans: no-changes is not a failure by itself, refused edits still fail', () => {
  const line = step.split('\n').find((l) => l.includes("result !== 'fixed'") && l.includes('setFailed'));
  assert.ok(line, 'Linear-id failure line missing');
  assert.match(line, /result !== 'no-changes'/);
  assert.match(step, /else if \(refused > 0\) core\.setFailed/);
});

test('numbered issues: no-changes with zero refused gets its own non-failing branch', () => {
  const i = step.indexOf("result === 'no-changes' && refusedCount === 0");
  assert.ok(i > 0, 'no-changes branch missing');
  const branch = step.slice(i, step.indexOf("result === 'already-applied'", i));
  assert.doesNotMatch(branch, /setFailed|needs-manual-review/);
});

test('numbered issues: no-changes with refused edits fails the job', () => {
  assert.match(step, /if \(result === 'no-changes'\) core\.setFailed/);
});
