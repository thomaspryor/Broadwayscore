import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { workflowYieldDays } = require('./workflow-yield-days.js');

test('daily workflow recording revisits the last week for runs completed after sampling', () => {
  assert.deepEqual(workflowYieldDays('2026-12-02', 1), [
    '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28',
    '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02',
  ]);
});

test('explicit longer backfills are preserved', () => {
  const days = workflowYieldDays('2026-12-02', 10);
  assert.equal(days.length, 10);
  assert.equal(days[0], '2026-11-23');
});
