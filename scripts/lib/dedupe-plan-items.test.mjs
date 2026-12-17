import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { dedupeItems, dedupePlan } = require('./dedupe-plan-items.js');

test('identical closing-date steps collapse to one', () => {
  const s = 'Set closingDate to 2026-12-20 for show-x';
  assert.deepEqual(dedupeItems([s, ` ${s.toUpperCase()}  `, 'Rebuild']), [s, 'Rebuild']);
});

test('identical actions collapse regardless of key order; distinct ones stay', () => {
  const a = { type: 'data-edit', showId: 'x', field: 'closingDate', newValue: '2026-12-20' };
  const b = { newValue: '2026-12-20', field: 'closingDate', showId: 'x', type: 'data-edit' };
  const c = { ...a, showId: 'y' };
  const plan = dedupePlan({ steps: ['a'], actions: [a, b, c] });
  assert.deepEqual(plan.actions, [a, c]);
});

test('non-arrays pass through', () => {
  assert.equal(dedupePlan(null), null);
  assert.deepEqual(dedupePlan({ summary: 's' }), { summary: 's' });
});

test('generate-remediation-plan dedupes the planner output before saving (class guard)', () => {
  const src = fs.readFileSync(new URL('../generate-remediation-plan.js', import.meta.url), 'utf8');
  assert.match(src, /dedupePlan\(plan\)/);
});
