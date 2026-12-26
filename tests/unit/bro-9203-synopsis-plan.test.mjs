// LIVE-DATA-LANE: reads data/pending-fixes/bro-9203.json, which the approved-fix executor may archive once applied
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const check = require('../../scripts/lib/opening-night-checks/placeholder-synopsis.check.js');

test('planned synopsis resolves the alert without masking empty or placeholder text', () => {
  const plan = JSON.parse(readFileSync('data/pending-fixes/bro-9203.json', 'utf8'));
  const action = plan.plan.actions.find(a => a.showId === 'charles-dickens-a-christmas-carol-regional-2026' && a.field === 'synopsis');
  assert.ok(action, 'the plan must correct the synopsis');
  const show = { id: action.showId, status: 'upcoming' };
  assert.equal(check.run(show, {}).ok, false);
  assert.equal(check.run({ ...show, synopsis: 'A play.' }, {}).ok, false);
  assert.equal(check.run({ ...show, synopsis: action.newValue }, {}).ok, true);
});
