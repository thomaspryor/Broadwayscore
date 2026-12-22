// LIVE-DATA-LANE: reads the pending-fix plan file under data/pending-fixes/, which the apply workflow rewrites after it runs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyDataEdit } = require('../../scripts/lib/data-edit-action.js');
const check = require('../../scripts/lib/opening-night-checks/revival-unverified.check.js');
const plan = require('../../data/pending-fixes/bro-8984.json');

test('the returning Stick Man plan clears its warning without clearing another revival', () => {
  const data = { shows: [
    { id: 'stick-man-off-west-end-2025', title: 'Stick Man', category: 'off-west-end', openingDate: '2025-12-04', status: 'closed', isRevival: true },
    { id: 'stick-man-off-west-end-2026', title: 'Stick Man', category: 'off-west-end', openingDate: '2026-12-06', status: 'open' },
    { id: 'other-2025', title: 'Other', category: 'broadway', openingDate: '2025-01-01', status: 'closed', isRevival: true },
    { id: 'other-2026', title: 'Other', category: 'broadway', openingDate: '2026-01-01', status: 'open' },
  ] };
  const context = { shows: data.shows, reviewTextsRoot: '/nonexistent' };
  const verdict = id => check.run(data.shows.find(show => show.id === id), context);
  assert.equal(verdict('stick-man-off-west-end-2026').ok, false);
  assert.equal(verdict('other-2026').ok, false);
  assert.equal(plan.plan.actions.length, 1);
  assert.equal(applyDataEdit(data, plan.plan.actions[0]).ok, true);
  assert.equal(verdict('stick-man-off-west-end-2026').ok, true);
  assert.equal(verdict('other-2026').ok, false);
});
