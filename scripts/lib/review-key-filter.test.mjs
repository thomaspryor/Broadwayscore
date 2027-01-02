// BRO-8827
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { parseReviewKeys, unplannedKeys } = createRequire(import.meta.url)('./review-key-filter.js');

test('absent = no filter; keys parse', () => {
  assert.equal(parseReviewKeys(['--limit=20']), null);
  assert.deepEqual([...parseReviewKeys(['--review=a-2019/x--y.json, b-2020/z--w.json'])], ['a-2019/x--y.json', 'b-2020/z--w.json']);
});

test('an empty, spaced or malformed --review refuses instead of running the whole corpus', () => {
  for (const argv of [['--review='], ['--review', 'a/b.json'], ['--review=a-2019'], ['--review=,'], ['--reviews=a/b.json'], ['--review=a/b.json', '--review=']]) assert.throws(() => parseReviewKeys(argv), /--review needs/);
});

test('keys with no planned candidate are named', () => {
  assert.deepEqual(unplannedKeys(new Set(['a/1.json', 'b/2.json']), [{ reviewKey: 'a/1.json' }]), ['b/2.json']);
});
