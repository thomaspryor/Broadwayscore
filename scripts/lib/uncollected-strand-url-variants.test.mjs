// BRO-9778: one article reached as http/https, www. or with tracking params counts as ONE discovered URL.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { assessShow, looseUrlKey } = require('./uncollected-strand.js');

const nowMs = Date.parse('2026-11-22T00:00:00Z');
const show = { id: 's', status: 'open', openingDate: '2026-09-01' };
const stub = (url) => ({ outletId: 'thestage', url, fullText: '', incompleteReason: 'not_attempted', firstSeenAt: '2026-11-01T00:00:00Z' });

test('looseUrlKey folds scheme, www., tracking params, fragment and trailing slash', () => {
  const k = looseUrlKey('http://x.com/a');
  for (const u of ['https://x.com/a', 'https://www.x.com/a/', 'https://X.com/a?utm_source=rss', 'https://x.com/a?fbclid=1&gclid=2#top']) assert.equal(looseUrlKey(u), k, u);
});

test('looseUrlKey keeps real query params (WordPress ?p=123 identifies an article)', () => {
  assert.notEqual(looseUrlKey('https://x.com/?p=123'), looseUrlKey('https://x.com/?p=124'));
  assert.equal(looseUrlKey('https://x.com/?p=123&utm_medium=a'), looseUrlKey('http://www.x.com/?p=123'));
});

test('three variants of one article do not reach the 2-URL blackout threshold', () => {
  const files = ['http://x.com/a', 'https://www.x.com/a', 'https://x.com/a?utm_source=rss'].map((u, i) => ({ file: `o--${i}.json`, review: stub(u) }));
  assert.equal(assessShow(show, files, { nowMs }).discovered, 1);
});

test('two genuinely different articles still count as two', () => {
  const files = ['https://x.com/a', 'https://x.com/b'].map((u, i) => ({ file: `o--${i}.json`, review: stub(u) }));
  assert.equal(assessShow(show, files, { nowMs }).discovered, 2);
});

test('reordered query params are one key; the sibling-fetched check stays exact (scope of BRO-9778 is the count)', () => {
  assert.equal(looseUrlKey('https://x.com/?p=1&lang=en'), looseUrlKey('https://x.com/?lang=en&p=1'));
  const fetched = { ...stub('https://x.com/a'), fullText: 'x'.repeat(300) };
  const files = [{ file: 'o--1.json', review: fetched }, { file: 'o--2.json', review: stub('http://www.x.com/a') }];
  assert.equal(assessShow(show, files, { nowMs }).discovered, 1);
});
