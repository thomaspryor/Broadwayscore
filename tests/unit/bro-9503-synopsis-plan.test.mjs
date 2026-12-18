import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const check = require('../../scripts/lib/opening-night-checks/placeholder-synopsis.check.js');

test('Sherlock synopsis plan supplies the requested specific two-sentence synopsis', () => {
  const plan = JSON.parse(readFileSync('data/pending-fixes/bro-9503.json', 'utf8'));
  assert.equal(plan.plan.actions.length, 1);
  const action = plan.plan.actions[0];
  assert.equal(action.showId, 'sherlocks-last-tape-off-west-end-2026');
  assert.equal(action.field, 'synopsis');
  assert.equal(action.newValue.match(/[.!?](?:\s|$)/g)?.length, 2);
  assert.match(action.newValue, /two boys.*disappeared/i);
  assert.equal(check.run({ id: action.showId, status: 'open', synopsis: action.newValue }, {}).ok, true);
  assert.equal(check.run({ id: action.showId, status: 'open', synopsis: '' }, {}).ok, false);
});
