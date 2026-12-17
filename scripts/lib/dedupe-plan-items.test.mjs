import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { dedupeSteps, dedupeActions, dedupePlan } = require('./dedupe-plan-items.js');

test('identical closing-date steps collapse; inner whitespace is kept', () => {
  const s = 'Set closingDate to 2026-12-20 for show-x';
  assert.deepEqual(dedupeSteps([s, `  ${s} `, 'Rebuild']), [s, 'Rebuild']);
  assert.equal(dedupeSteps(['Set title to "A  B"', 'Set title to "A B"']).length, 2);
});

test('adjacent identical actions collapse even when descriptions differ', () => {
  const a = { type: 'data-edit', showId: 'x', field: 'closingDate', newValue: '2026-12-20', description: 'Set closing date' };
  const b = { newValue: '2026-12-20', field: 'closingDate', showId: 'x', type: 'data-edit', description: 'Update the closing date' };
  const c = { ...a, showId: 'y' };
  assert.deepEqual(dedupeActions([a, b, c]), [a, c]);
});

test('non-adjacent repeats are kept: rebuild, edit, rebuild runs both rebuilds', () => {
  const r = { type: 'rebuild' };
  const e = { type: 'data-edit', showId: 'x', field: 'f', newValue: 1 };
  assert.equal(dedupeActions([r, e, r]).length, 3);
});

test('non-arrays pass through', () => {
  assert.equal(dedupePlan(null), null);
  assert.deepEqual(dedupePlan({ summary: 's' }), { summary: 's' });
});

test('generate-remediation-plan dedupes the planner output right after parsing (class guard)', () => {
  const src = fs.readFileSync(new URL('../generate-remediation-plan.js', import.meta.url), 'utf8');
  const parse = src.indexOf('plan = JSON.parse(jsonMatch[0])');
  const call = src.indexOf('dedupePlan(plan)');
  const save = src.indexOf('fs.writeFileSync(planFile');
  assert.ok(parse > 0 && call > parse && call < save);
});
