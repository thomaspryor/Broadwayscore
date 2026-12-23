// BRO-9646: check-mac-disk-free.js adds back the acceptance checkout's own
// footprint (BSC_CHECKOUT_FOOTPRINT_GIB), capped, and ignores junk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { main, checkoutCreditGb, MAX_CHECKOUT_CREDIT_GIB } = require('../check-mac-disk-free.js');

const quiet = (fn) => { const log = console.log; console.log = () => {}; try { return fn(); } finally { console.log = log; } };
const run = (measured, env, min = 41) => quiet(() => main([`--min-gb=${min}`], 'darwin', { env, measure: () => measured }));

test('the live case: 39.8 measured inside a 2.4 GiB checkout passes a 41 floor', () => {
  assert.equal(run(39.8, {}), 1);
  assert.equal(run(39.8, { BSC_CHECKOUT_FOOTPRINT_GIB: '2.40' }), 0);
});

test('a real shortfall still fails with the credit', () => {
  assert.equal(run(30, { BSC_CHECKOUT_FOOTPRINT_GIB: '2.40' }), 1);
});

test('credit is capped and junk is ignored', () => {
  assert.equal(checkoutCreditGb({ BSC_CHECKOUT_FOOTPRINT_GIB: '500' }), MAX_CHECKOUT_CREDIT_GIB);
  for (const v of [undefined, '', 'abc', '-3', '0', 'NaN', 'Infinity']) {
    assert.equal(checkoutCreditGb({ BSC_CHECKOUT_FOOTPRINT_GIB: v }), 0, String(v));
  }
  assert.equal(run(20, { BSC_CHECKOUT_FOOTPRINT_GIB: '500' }), 1);
});

test('outside a Mac it still refuses to judge', () => {
  assert.equal(quiet(() => main([], 'linux', { env: { BSC_CHECKOUT_FOOTPRINT_GIB: '2' } })), 3);
});
