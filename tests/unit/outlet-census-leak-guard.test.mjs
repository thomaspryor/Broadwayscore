// BRO-10023: the leak guard compares whole URLs. Matching a prefix stopped two UK listings being
// written, because one review's address began with another, excluded one's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { assertNoHeldExcludedRows } = require('../../scripts/lib/outlet-census.js');

const HIDDEN = 'https://www.theatermania.com/news/review-giant-hidden';
const check = (text) => () => assertNoHeldExcludedRows({ items: [{ url: text }] }, new Set([HIDDEN]));

test('a longer slug that starts with an excluded URL is another review', () => {
  assert.doesNotThrow(check(`${HIDDEN}-2026`));
});

test('the excluded URL itself is refused, also after a longer one in the same text', () => {
  for (const tail of ['', '/', '?utm=1', '#top']) {
    assert.throws(check(`${HIDDEN}${tail}`), /excluded review URL/);
    assert.throws(check(`${HIDDEN}-2026 ${HIDDEN}${tail}`), /excluded review URL/);
  }
});
