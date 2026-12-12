import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { splitCombinedCredits } = require('./credit-splitting.js');

test('BRO-8655: a sample-name part is dropped from a combined credit, not kept whole', () => {
  const { result } = splitCombinedCredits([
    { name: 'Sam Gold and Jane Smith', role: 'Director' },
    { name: 'John Doe & Jane Doe', role: 'Playwright' },
    { name: 'Linus Karp and Joseph Martin', role: 'Director' },
  ]);
  assert.deepEqual(result, [
    { name: 'Sam Gold', role: 'Director' },
    { name: 'Linus Karp', role: 'Director' },
    { name: 'Joseph Martin', role: 'Director' },
  ]);
});

test('BRO-8655: what is left after dropping a sample name still gets full validation', () => {
  const { result, splitCount } = splitCombinedCredits([
    { name: 'Some Theatre Company and Jane Smith', role: 'Director' },
    { name: 'Sam Gold, Ab and Jane Smith', role: 'Director' },
    { name: 'John Doe & Jane Doe', role: 'Playwright' },
  ]);
  assert.deepEqual(result, []);
  assert.equal(splitCount, 0);
});
