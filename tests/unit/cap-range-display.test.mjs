// BRO-9072: the page note for a comparables-guessed capitalization carries the
// model's low-to-high band, from the real data and the real display helpers.
import test from 'node:test';
import assert from 'node:assert/strict';

const { capitalizationRangeText } = (await import('../../scripts/lib/cap-range.js')).default;

test('range reads "about X to Y" with no dashes', () => {
  assert.equal(capitalizationRangeText({ value: 13e6, low: 5.7e6, high: 16e6, n: 33 }), 'about $5.7M to $16M');
  assert.equal(capitalizationRangeText({ value: 15.56e6, low: 8.425e6, high: 19.2e6, n: 14 }), 'about $8.4M to $19M');
  assert.equal(capitalizationRangeText({ value: 8e6, low: 8.01e6, high: 8.04e6, n: 3 }), 'about $8M');
  assert.doesNotMatch(capitalizationRangeText({ value: 1, low: 5.7e6, high: 16e6, n: 1 }), /[–—-]/);
});

test('bad or missing bands give no range', () => {
  assert.equal(capitalizationRangeText(undefined), null);
  assert.equal(capitalizationRangeText({ value: 1, low: 16e6, high: 5e6, n: 2 }), null);
  assert.equal(capitalizationRangeText({ value: 1, low: 0, high: 5e6, n: 2 }), null);
  assert.equal(capitalizationRangeText({ value: 1, low: NaN, high: 5e6, n: 2 }), null);
});
