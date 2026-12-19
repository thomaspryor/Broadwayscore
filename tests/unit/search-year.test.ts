// BRO-9347: the year beside every search result comes from a real date only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { searchResultYear } from '../../src/lib/search-year';

test('opening date wins, first preview is the fallback', () => {
  assert.equal(searchResultYear({ od: '2027-01-15', pd: '2026-12-20' }), '2027');
  assert.equal(searchResultYear({ pd: '2027-03-03' }), '2027');
});

test('no real date prints nothing (never a placeholder, never the ID year)', () => {
  assert.equal(searchResultYear({}), undefined);
  assert.equal(searchResultYear({ od: 'TBA' }), undefined);
  assert.equal(searchResultYear({ od: 'TBA', pd: '2027-02-10' }), '2027');
  assert.equal(searchResultYear({ pd: '' }), undefined);
});
