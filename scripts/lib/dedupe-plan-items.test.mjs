import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { dedupeSteps, dedupeActions, dedupePlan } = require('./dedupe-plan-items.js');

test('adjacent identical steps collapse; inner whitespace and non-adjacent repeats stay', () => {
  const s = 'Set closingDate to 2026-12-20 for show-x';
  assert.deepEqual(dedupeSteps([s, `  ${s} `, 'Rebuild']), [s, 'Rebuild']);
  assert.equal(dedupeSteps(['Set title to "A  B"', 'Set title to "A B"']).length, 2);
  assert.equal(dedupeSteps(['Rebuild', 'Edit', 'Rebuild']).length, 3);
});

test('adjacent identical data-edit actions collapse (key order irrelevant); a re-worded description still collapses', () => {
  const a = { type: 'data-edit', showId: 'x', field: 'closingDate', newValue: '2026-12-20', description: 'Set closing date' };
  const b = { description: 'Set closing date', newValue: '2026-12-20', field: 'closingDate', showId: 'x', type: 'data-edit' };
  const c = { ...a, showId: 'y' };
  assert.deepEqual(dedupeActions([a, b, c]), [a, c]);
  assert.equal(dedupeActions([a, { ...a, description: 'other wording' }]).length, 1);
});

test('run-script batches and non-adjacent repeats are never dropped', () => {
  const run = { type: 'run-script', script: 'x.js', args: '--apply --limit=200', description: 'batch' };
  assert.equal(dedupeActions([run, { ...run }, { ...run }]).length, 3);
  const r = { type: 'rebuild' };
  const e = { type: 'data-edit', showId: 'x', field: 'f', newValue: 1 };
  assert.equal(dedupeActions([r, e, r]).length, 3);
});

test('real saved plans: no run-script action is ever dropped', () => {
  const dir = new URL('../../data/pending-fixes/', import.meta.url);
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    const p = JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8')).plan;
    if (!p || !Array.isArray(p.actions)) continue;
    const runs = p.actions.filter((a) => a && a.type === 'run-script').length;
    const q = dedupePlan(JSON.parse(JSON.stringify(p)));
    assert.equal(q.actions.filter((a) => a && a.type === 'run-script').length, runs, f);
  }
});

test('plans with run-script batches keep their steps too (email must show every run)', () => {
  const run = { type: 'run-script', script: 'x.js', args: '--apply', description: 'batch' };
  const plan = dedupePlan({ steps: ['Run x', 'Run x'], actions: [run, { ...run }] });
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.actions.length, 2);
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
