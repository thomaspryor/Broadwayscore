import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { meetsBar } = createRequire(import.meta.url)('../../scripts/check-app-store-rating.js');

test('the bar needs both more than 4.5 stars and 10 ratings', () => {
  assert.equal(meetsBar({ average: 4.6, count: 10 }), true);
  assert.equal(meetsBar({ average: 4.5, count: 50 }), false);
  assert.equal(meetsBar({ average: 5, count: 9 }), false);
  assert.equal(meetsBar({ average: 0, count: 0 }), false);
});
