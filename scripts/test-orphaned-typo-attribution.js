#!/usr/bin/env node
'use strict';
require('./lib/refuse-under-bare-node-test.js'); // BRO-7984: exits 0 if the node --test runner picked this file up
// BRO-8524 class guard: a typo-variant wrongAttribution flag must have a live sibling, or it hides the only copy of a review.
const assert = require('assert');
const { findOrphanedTypoFlags, isTypoFlag } = require('./lib/orphaned-typo-attribution');

const live = { fullText: 'x', contentTier: 'complete' };
const flagged = { ...live, wrongAttribution: true, _c2FixReason: 'typo-variant' };

// The oedipus-2025 shape: flagged Lipton file, the Lipon sibling gone.
let r = findOrphanedTypoFlags([{ file: 'cititour--brian-scott-lipton.json', data: flagged }]);
assert.deepStrictEqual(r.map((x) => x.file), ['cititour--brian-scott-lipton.json'], 'a lone typo-flagged file is reported');

// A healthy pair: typo file flagged, the correct sibling live.
r = findOrphanedTypoFlags([
  { file: 'cititour--brian-scott-lipon.json', data: { ...live, wrongAttribution: true, wrongAttributionReason: 'Typo of brian-scott-lipton (Levenshtein 1)' } },
  { file: 'cititour--brian-scott-lipton.json', data: live },
]);
assert.strictEqual(r.length, 0, 'a flagged typo with a live correct sibling is fine');

// Sibling itself excluded: both hidden.
r = findOrphanedTypoFlags([
  { file: 'cititour--brian-scott-lipon.json', data: flagged },
  { file: 'cititour--brian-scott-lipton.json', data: { ...live, wrongProduction: true } },
]);
assert.strictEqual(r.length, 1, 'a sibling that is itself excluded does not protect the flag');

// A sibling at another outlet does not count; a distant critic name does not count.
r = findOrphanedTypoFlags([
  { file: 'cititour--brian-scott-lipon.json', data: flagged },
  { file: 'nytimes--brian-scott-lipton.json', data: live },
  { file: 'cititour--jesse-green.json', data: live },
]);
assert.strictEqual(r.length, 1, 'only a same-outlet near-identical name counts as the correct copy');

// Other flag reasons are not this class.
assert.strictEqual(isTypoFlag({ wrongAttribution: true, _c2FixReason: 'name-in-byline' }), false);
assert.strictEqual(isTypoFlag({ wrongAttribution: true, wrongAttributionReason: 'Typo of x (Levenshtein 2)' }), true);
console.log('orphaned typo attribution: ok');
