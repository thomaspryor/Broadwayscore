// LIVE-DATA-LANE: reads the pending-fix plan files under data/pending-fixes/, which the apply workflow rewrites after it runs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyDataEdit } = require('../../scripts/lib/data-edit-action.js');
const plans = ['bro-9171-limited-runs', 'bro-9171-limited-runs-b', 'bro-9171-limited-runs-c'].map((n) => require(`../../data/pending-fixes/${n}.json`));

test('BRO-9171 limited-run plans set booleans only, and a non-boolean is refused', () => {
  const actions = plans.flatMap((p) => p.plan.actions);
  assert.ok(actions.length >= 70);
  for (const a of actions) {
    assert.equal(a.field, 'limitedRun');
    assert.equal(typeof a.newValue, 'boolean', `${a.showId}: ${JSON.stringify(a.newValue)}`);
  }
  const data = { shows: [{ id: 'x-2026', title: 'X', limitedRun: null }] };
  const edit = (newValue) => applyDataEdit(data, { type: 'data-edit', file: 'shows.json', showId: 'x-2026', field: 'limitedRun', oldValue: null, newValue });
  // The money email reads only a real boolean; "true" would silently fall back to the date rule.
  assert.equal(edit('true').ok, false);
  assert.equal(edit(true).ok, true);
  assert.equal(data.shows[0].limitedRun, true);
  // A reverse plan can clear it again (most records had no value before).
  assert.equal(applyDataEdit(data, { type: 'data-edit', file: 'shows.json', showId: 'x-2026', field: 'limitedRun', oldValue: true, newValue: null }).ok, true);
});
