import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const b = require('../../scripts/lib/opening-night-lane/shadow-bd-budget');
const caps = require('../../scripts/lib/brightdata-caps');

test('default applies when BD_REQ_BUDGET is unset, 0 or garbage', () => {
  for (const v of [undefined, '', '0', '-5', 'abc']) {
    assert.equal(b.resolveShadowBdBudget({ BD_REQ_BUDGET: v }), b.DEFAULT_SHADOW_BD_BUDGET);
  }
});
test('an explicit positive operator value is kept', () => {
  assert.equal(b.resolveShadowBdBudget({ BD_REQ_BUDGET: '50' }), 50);
});
test('applied value makes the real bulk budget bind (no longer unlimited)', () => {
  const env = {};
  const v = b.applyShadowBdBudget(env);
  assert.equal(caps.resolvePerRunBudget(env), v);
  assert.equal(caps.checkPerRunBudget({ used: v, budget: v }).allowed, false);
  assert.equal(caps.checkPerRunBudget({ used: v - 1, budget: v }).allowed, true);
});
test('the shadow script wires it in', async () => {
  const fs = await import('node:fs');
  assert.match(fs.readFileSync(new URL('../../scripts/opening-night-lane-shadow.js', import.meta.url), 'utf8'), /applyShadowBdBudget\(env\)/);
});
