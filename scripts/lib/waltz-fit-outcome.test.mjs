import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { fitWarning } = require('./waltz-fit-outcome');

test('each non-dry no-write outcome has a safe, specific warning', () => {
  for (const [outcome, reason] of Object.entries({ unavailable: 'archive unavailable', noPosts: 'no relevant posts', noRows: 'no usable rows', buildError: 'building rows failed', summaryError: 'summarizing failed', writeError: 'writing report failed' })) {
    assert.equal(fitWarning(outcome, false), `::warning::Weekly model fit not written: ${reason}.`);
    assert.equal(fitWarning(outcome, true), null);
  }
  assert.equal(fitWarning('written', false), null);
  assert.equal(fitWarning('preview', true), null);
});
