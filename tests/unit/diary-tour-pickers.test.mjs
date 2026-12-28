// BRO-10120: pickers and the diary page description never name a UK tour's opening town.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();
const { mergeDiaryShows } = require('../../src/lib/diary-search-merge.ts');
const { diaryDescription } = require('../../src/lib/diary-show-types.ts');

test('merged picker rows drop the town of a UK tour and keep it for a house', () => {
  const out = mergeDiaryShows([], [
    { id: 'a', title: 'A', slug: 'a', status: 'closed', venue: 'UK TOUR', city: 'Bristol', category: 'uk-regional' },
    { id: 'b', title: 'B', slug: 'b', status: 'closed', venue: 'Bristol Old Vic', city: 'Bristol', category: 'uk-regional' },
    { id: 'g', title: 'C', slug: 'c', status: 'closed', prods: [{ id: 'c', v: 'Tour - Mayflower Theatre', ci: 'Southampton', cat: 'uk-regional' }] },
  ]);
  assert.deepEqual(out.map((s) => [s.id, s.city ?? null]), [['a', null], ['b', 'Bristol'], ['c', null]]);
});

test('the page description says (UK Tour), not "at UK TOUR"', () => {
  assert.match(diaryDescription({ title: 'A', category: 'uk-regional', venue: 'UK TOUR' }), /^A \(UK Tour\)\./);
  assert.match(diaryDescription({ title: 'B', category: 'uk-regional', venue: 'Bristol Old Vic' }), /^B at Bristol Old Vic\./);
});

test('live search results go through the same rule', () => {
  const src = readFileSync(new URL('../../src/lib/mezzanine-search.ts', import.meta.url), 'utf8');
  assert.equal(src.split('.map(withoutTourTown)').length - 1, 2);
});
