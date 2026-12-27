// BRO-9171: what the site and app receive for a private-source weekly cost.
// Runs in the tsx batch (imports src TS). The record holds only public bounds,
// so the serialized public object must carry no single cost figure at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const d = require('tsx/cjs/api').require('../../src/lib/commercial-display.ts', import.meta.url);

const RANGE = { low: 510000, high: 570000 };
const record = {
  designation: 'TBD', capitalization: 9000000, recouped: null,
  weeklyRunningCost: null, weeklyRunningCostRange: RANGE,
  weeklyRunningCostSource: 'Industry source (Nov 20, 2026): weekly operating budget', costMethodology: 'producer-confirmed',
};

test('the public object carries the bounds, the range text and no figure', () => {
  const pub = d.toPublicShowCommercial(record);
  assert.deepEqual(pub.weeklyRunningCostRange, RANGE);
  assert.equal(pub.weeklyRunningCost ?? null, null);
  assert.equal(d.weeklyCostRangeText(pub), '$510K–$570K');
  assert.equal(d.getWeeklyCostSourceLabel(pub), 'Industry source (shown as a range)');
  assert.equal(pub.weeklyRunningCostSource ?? null, null);
  // No number in the payload except the two published bounds and the capitalization.
  const numbers = JSON.stringify(pub).match(/\d{5,}/g) || [];
  for (const n of numbers) assert.ok(['510000', '570000', '9000000'].includes(n), `unexpected figure ${n} in public payload`);
});

test('a range never becomes a break-even (no gap or percent can be computed from it)', () => {
  assert.equal(d.getBreakEven(record), null);
});

test('records without a range are unchanged', () => {
  const plain = { ...record, weeklyRunningCostRange: undefined, weeklyRunningCost: 760000 };
  assert.equal(d.weeklyCostRangeText(plain), null);
  assert.equal(d.toPublicShowCommercial(plain).weeklyRunningCost, 760000);
  assert.equal('weeklyRunningCostRange' in d.toPublicShowCommercial(plain), false);
});

test('the % recouped cell never says running costs are unreported next to a range', () => {
  const row = { designation: 'TBD', capitalization: 1500000, modelDataQuality: 'low' };
  assert.equal(d.getRecoupedCellSummary(row).text, 'Running costs not reported');
  const withRange = { ...row, weeklyCostRangeText: '$480K–$530K' };
  assert.notEqual(d.getRecoupedCellSummary(withRange).text, 'Running costs not reported');
});
