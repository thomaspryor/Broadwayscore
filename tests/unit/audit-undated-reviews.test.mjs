import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { countUndated } = createRequire(import.meta.url)('../../scripts/audit-undated-reviews.js');

test('counts reviews with a missing or empty publishDate', () => {
  const r = { reviews: [{ publishDate: '2026-01-01' }, { publishDate: '' }, {}, { publishDate: null }] };
  assert.deepEqual(countUndated(r), { total: 4, undated: 3 });
});
test('accepts a bare array and empty input', () => {
  assert.deepEqual(countUndated([{ publishDate: 'x' }]), { total: 1, undated: 0 });
  assert.deepEqual(countUndated(null), { total: 0, undated: 0 });
});
