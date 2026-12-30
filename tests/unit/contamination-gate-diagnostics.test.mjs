import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { classASample } = require('../../scripts/lib/contamination-gate.js');

test('reports only potentially live class-A sample identifiers', () => {
  const output = `--- A_cross_market ---\n  {"showId":"alpha","file":"review.json","sibId":"beta","live":true}\n  {"showId":"pending","file":"pending.json","sibId":"other","live":false}\n  {"showId":"legacy","file":"old.json","sibId":"rival"}\n--- B_false_positive_wp ---\n  {"showId":"unrelated","file":"x","sibId":"y"}\n`;
  assert.deepEqual(classASample(output), ['alpha/review.json (vs beta)', 'legacy/old.json (vs rival)']);
});

test('ignores malformed or missing samples', () => {
  assert.deepEqual(classASample('--- A_cross_market ---\n  {broken}\n'), []);
  assert.deepEqual(classASample('no samples'), []);
});
