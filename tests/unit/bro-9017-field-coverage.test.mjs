import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildCoverage, summarize } = require('../../scripts/lib/commercial-field-coverage.js');
const now = Date.parse('2026-12-08');
const show = (id, o = {}) => ({ id, slug: id, category: 'broadway', status: 'open', openingDate: '2026-06-01', ...o });
test('flags missing and unsourced fields, stale only past 30 days', () => {
  const commercial = {
    a: { capitalization: 5, capitalizationSource: 'SEC', weeklyRunningCost: 1, weeklyRunningCostSource: 'x', designation: 'Fizzle', lastUpdated: '2026-12-01' },
    b: { capitalization: 5, weeklyRunningCost: 1, designation: 'TBD', lastUpdated: '2026-10-01' },
  };
  const rows = buildCoverage([show('a'), show('b'), show('c')], commercial, now);
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.deepEqual(by.a.gaps, []);
  assert.deepEqual(by.b.gaps, ['capitalization:unsourced', 'weeklyRunningCost:unsourced', 'designation:missing']);
  assert.equal(by.b.stale, true);
  assert.deepEqual(by.c.gaps, ['no-record']);
  assert.equal(summarize(rows).staleGaps, 2);
});
test('shows outside Broadway or the two-year window are skipped', () => {
  const rows = buildCoverage([show('o', { category: 'off-broadway' }), show('old', { status: 'closed', openingDate: '2022-01-01' })], {}, now);
  assert.equal(rows.length, 0);
});
