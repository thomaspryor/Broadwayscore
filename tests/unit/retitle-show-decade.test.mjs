// BRO-10249: the city-hub audit's "'90" -> "'90s" title repair was refused at apply time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { retitleProblem } = createRequire(import.meta.url)('../../scripts/lib/retitle-show-action.js');

test('a decade missing its s is a cosmetic repair', () => {
  assert.equal(retitleProblem("Cruel Intentions: The '90 Musical", "Cruel Intentions: The '90s Musical"), null);
  assert.equal(retitleProblem('Back to the ’80 Show', 'Back to the ’80s Show'), null);
});

test('other number or word changes still refuse', () => {
  assert.ok(retitleProblem("The '90 Musical", "The '80s Musical"));
  assert.ok(retitleProblem('Apollo 90', 'Apollo 90s'));
  assert.ok(retitleProblem("The '90 Musical", "The '90s Play"));
});

test('a same-city row already holding the fixed title refuses (duplicate row)', () => {
  assert.ok(retitleProblem("The '90 Musical", "The '90s Musical", ["The '90s Musical"]));
});
