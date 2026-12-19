// LIVE-DATA-LANE: asserts on the pending-fix plan file itself (the plan is the data under test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const plan = require('../../data/pending-fixes/bro-9248.json');
const { applyDataEdit } = require('../../scripts/lib/data-edit-action.js');
const check = require('../../scripts/lib/opening-night-checks/revival-unverified.check.js');

test('the verified returns leave the revival sweep without settling an unrelated show', () => {
  const ids = ['a-christmas-carol-regional-2026-goodman-theatre', 'its-a-wonderful-life-live-in-chicago-regional-2026'];
  const data = { shows: ids.concat('unrelated-2026').flatMap((id, i) => [
    { id, title: `Work ${i}`, venue: `Theatre ${i}`, category: 'regional', status: 'open', openingDate: '2026-12-01' },
    { id: `prior-${i}`, title: `Work ${i}`, venue: `Theatre ${i}`, category: 'regional', status: 'closed', openingDate: '2023-01-01' },
  ]) };
  const context = { shows: data.shows, reviewTextsRoot: '/nonexistent' };
  const findings = () => data.shows.filter(s => s.status === 'open' && !check.run(s, context).ok).map(s => s.id);
  assert.deepEqual(findings(), [...ids, 'unrelated-2026']);
  for (const action of plan.plan.actions) assert.equal(applyDataEdit(data, action).ok, true);
  assert.deepEqual(findings(), ['unrelated-2026']);
});
