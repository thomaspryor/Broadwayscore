#!/usr/bin/env node
'use strict';
require('./lib/refuse-under-bare-node-test.js'); // BRO-7984: exits 0 if the node --test runner picked this file up
// BRO-8524 class guard: an ob-exempt wrong_production verdict whose URL another show holds must not stay unflagged.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { findObExemptCrossShowHolds, loadEntries } = require('./lib/ob-exempt-cross-show-hold');

const base = { url: 'https://x.test/a', rejectionReason: 'wrong_production', rejectionFlagNotApplied: 'ob-exempt', rejectionAgreeCount: 2 };
const e = (show, data) => ({ show, file: 'o--c.json', data: { ...base, ...data } });
const clean = (show) => e(show, { rejectionReason: undefined, rejectionFlagNotApplied: undefined, rejectionAgreeCount: undefined });

assert.strictEqual(findObExemptCrossShowHolds([e('ny', {}), clean('london')]).length, 1, 'held by another show: hit');
assert.strictEqual(findObExemptCrossShowHolds([e('ny', {})]).length, 0, 'held by no other show: no hit');
assert.strictEqual(findObExemptCrossShowHolds([e('ny', { wrongProduction: true }), clean('london')]).length, 0, 'already flagged: no hit');
assert.strictEqual(findObExemptCrossShowHolds([e('ny', { rejectionAgreeCount: 1 }), clean('london')]).length, 0, 'no ensemble consensus: no hit');
assert.strictEqual(findObExemptCrossShowHolds([e('ny', { url: 'https://x.test/a/?utm=1' }), clean('london')]).length, 1, 'url normalized');

// Real data, when the private review texts are present: report the count (advisory, not a ratchet).
const root = path.join(__dirname, '..', 'data', 'review-texts');
if (fs.existsSync(root)) {
  const hits = findObExemptCrossShowHolds(loadEntries(root));
  console.log(`ob-exempt cross-show holds on current data: ${hits.length}`);
}
console.log('ob-exempt-cross-show-hold: all assertions passed');
