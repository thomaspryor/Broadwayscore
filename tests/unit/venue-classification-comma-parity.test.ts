// BRO-9671: the site (src/lib/venue-classification.ts) and scripts
// (scripts/lib/venue-classification.js) copies of the comma-inverted venue
// rule must agree, or a show page and heal-shows file the same row differently.
import test from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { isOffWestEndVenue, commaVariants } from '../../src/lib/venue-classification';
const js = createRequire(import.meta.url)('../../scripts/lib/venue-classification.js');

const CASES = [
  'Theatre Royal Haymarket', 'Haymarket, Theatre Royal', 'Theatre Royal, Haymarket',
  'Theatre Royal, Haymarket, London', 'Theatre, Apollo', 'Apollo, Victoria',
  'Lyric Theatre, (Hammersmith)', 'Theatre Royal, Bath', 'Almeida', 'Young Vic', 'TBA', '',
];

test('commaVariants and isOffWestEndVenue agree between TS and JS', () => {
  for (const v of CASES) {
    assert.deepStrictEqual(commaVariants(v), js.commaVariants(v), v);
    assert.strictEqual(isOffWestEndVenue(v), js.isOffWestEndVenue(v), v);
  }
  assert.strictEqual(isOffWestEndVenue('Haymarket, Theatre Royal'), false);
});
