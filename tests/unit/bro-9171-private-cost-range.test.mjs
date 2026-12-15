// BRO-9171 (owner, 2026-12-14): weekly costs from private industry sources are
// shown only as a ±5% range, never the figure, on every public surface.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { costRange, costRangeText, isRangeOnlyCost } = require('../../scripts/lib/cost-range.js');
const { figureRow } = require('../../scripts/money-monthly/render.js');
const { commercialRecordErrors } = require('../../scripts/lib/commercial-record-checks.js');

test('the owner\'s example: $735K reads $700K–$770K', () => {
  assert.equal(costRangeText(735000), '$700K–$770K');
  assert.deepEqual(costRange(735000), { low: 700000, high: 770000 });
});

test('ranges never collapse to a point and cross $1M cleanly', () => {
  assert.equal(costRangeText(1500000), '$1.43M–$1.58M');
  assert.equal(costRangeText(980000), '$930K–$1.03M');
  const r = costRange(20000);
  assert.ok(r.high > r.low);
  assert.equal(costRangeText(0), null);
  assert.equal(costRangeText(NaN), null);
});

test('only a flagged record with a positive cost is range-only', () => {
  assert.equal(isRangeOnlyCost({ weeklyRunningCost: 540000, weeklyRunningCostRangeOnly: true }), true);
  assert.equal(isRangeOnlyCost({ weeklyRunningCost: 540000 }), false);
  assert.equal(isRangeOnlyCost({ weeklyRunningCost: null, weeklyRunningCostRangeOnly: true }), false);
});

test('the monthly email prints the range and never the figure or a "was"', () => {
  const html = figureRow({ slug: 'x', title: 'X', outlets: [], nut: { value: 540000, was: 500000, rangeOnly: true } });
  assert.match(html, /Weekly cost \$510K–\$570K/);
  assert.doesNotMatch(html, /\$540K|\$500K|was/);
  const plain = figureRow({ slug: 'y', title: 'Y', outlets: [], nut: { value: 540000, was: null } });
  assert.match(plain, /Weekly cost about \$540K/);
});

test('the record check refuses a range flag with no cost', () => {
  const errs = commercialRecordErrors ? commercialRecordErrors('x', { designation: 'TBD', weeklyRunningCostRangeOnly: true, weeklyRunningCost: null }) : [];
  assert.ok(errs.some((e) => /weeklyRunningCostRangeOnly/.test(e)));
});
