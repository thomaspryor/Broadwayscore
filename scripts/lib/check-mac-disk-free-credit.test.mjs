// BRO-9646: check-mac-disk-free.js adds back the acceptance checkout's own
// footprint (BSC_CHECKOUT_FOOTPRINT_GIB), capped, only inside a real checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const disk = require('../check-mac-disk-free.js');
const { main, checkoutCreditGb, inAcceptanceCheckout, ACCEPTANCE_OWNER_FILE, MAX_CHECKOUT_CREDIT_GIB } = disk;
const core = require('./acceptance-check-core.js');
const { OWNER_FILE } = require('./acceptance-checkout-owner.js');

const quiet = (fn) => { const log = console.log; console.log = () => {}; try { return fn(); } finally { console.log = log; } };
const run = (measured, env, { min = 41, inCheckout = true } = {}) =>
  quiet(() => main([`--min-gb=${min}`], 'darwin', { env, measure: () => measured, inCheckout }));

test('the live case: 38.3 measured inside a 3.9 GiB checkout passes a 41 floor', () => {
  assert.equal(run(38.3, {}), 1);
  assert.equal(run(38.3, { BSC_CHECKOUT_FOOTPRINT_GIB: '3.87' }), 0);
});

test('a real shortfall still fails with the credit', () => {
  assert.equal(run(30, { BSC_CHECKOUT_FOOTPRINT_GIB: '3.87' }), 1);
});

test('outside an acceptance checkout the variable is ignored', () => {
  assert.equal(run(38.3, { BSC_CHECKOUT_FOOTPRINT_GIB: '3.87' }, { inCheckout: false }), 1);
  assert.equal(checkoutCreditGb({ BSC_CHECKOUT_FOOTPRINT_GIB: '3' }, false), 0);
  // BRO-9786: no assertion about the repo this test runs from: the Done gate and the
  // nightly recheck run it inside an acceptance checkout, where that is true. Only
  // explicit roots below, so the test gives the same answer wherever it runs.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-credit-'));
  try {
    fs.mkdirSync(path.join(dir, 'main'));
    assert.equal(inAcceptanceCheckout(path.join(dir, 'main')), false);
    fs.writeFileSync(path.join(dir, OWNER_FILE), '{}');
    assert.equal(inAcceptanceCheckout(path.join(dir, 'main')), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the owner-file name matches acceptance-checkout-owner.js', () => {
  assert.equal(ACCEPTANCE_OWNER_FILE, OWNER_FILE);
});

test('credit is capped and junk is ignored', () => {
  assert.equal(checkoutCreditGb({ BSC_CHECKOUT_FOOTPRINT_GIB: '500' }, true), MAX_CHECKOUT_CREDIT_GIB);
  for (const v of [undefined, '', 'abc', '-3', '0', 'NaN', 'Infinity']) {
    assert.equal(checkoutCreditGb({ BSC_CHECKOUT_FOOTPRINT_GIB: v }, true), 0, String(v));
  }
  assert.equal(run(20, { BSC_CHECKOUT_FOOTPRINT_GIB: '500' }), 1);
});

test('outside a Mac it still refuses to judge', () => {
  assert.equal(quiet(() => main([], 'linux', { env: { BSC_CHECKOUT_FOOTPRINT_GIB: '2' }, inCheckout: true })), 3);
});

test('footprint = min(free-space drop, checkout dir size): other writers cannot inflate it', () => {
  const m = (before, now, size) => core.measureCheckoutFootprint('/x', before, { freeNow: () => now, du: () => size });
  assert.equal(m(42, 40, 3.9), 2); // dir size over-reads (clones): the drop wins
  assert.equal(m(42, 33, 3.9), 3.9); // another job wrote 5 GiB meanwhile: capped at the dir's size
  assert.equal(m(42, 41, 3.9), 1); // something freed space meanwhile: smaller (safe) credit
  assert.equal(m(42, 45, 3.9), 0);
  assert.equal(m(null, 38, 3.9), null);
  assert.equal(m(42, null, 3.9), null);
  assert.equal(m(42, 38, null), null);
});

test('runVerify finds a registered checkout by realpath, and nothing else', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-credit-reg-'));
  try {
    const wt = path.join(dir, 'main');
    fs.mkdirSync(wt);
    const reg = new Map([[dir, { dir, wt: fs.realpathSync(wt), footprintGiB: 3.87 }]]);
    assert.equal(core.checkoutFootprintFor(wt, reg), 3.87); // tmpdir symlink (/var -> /private/var) still matches
    assert.equal(core.checkoutFootprintFor(dir, reg), null);
    assert.equal(core.checkoutFootprintFor(wt, new Map([[dir, { dir, wt, footprintGiB: null }]])), null);
    assert.equal(core.checkoutFootprintFor(path.join(dir, 'gone'), reg), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
