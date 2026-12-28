import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { inheritUrlFromDuplicateLosers } = require('./duplicate-fold-url');

const files = {
  'ft--hemming.json': { url: null },
  'ft--unknown.json': { url: 'https://www.ft.com/content/abc', duplicateOf: 'ft--hemming.json' },
  'other.json': { url: 'https://x.com/a', duplicateOf: 'something-else.json' },
};
const load = (n) => files[n] || null;
const names = Object.keys(files);

test('winner without url inherits the loser url', () => {
  assert.strictEqual(inheritUrlFromDuplicateLosers('ft--hemming.json', files['ft--hemming.json'], names, load), 'https://www.ft.com/content/abc');
});
test('winner with a url is untouched', () => {
  assert.strictEqual(inheritUrlFromDuplicateLosers('ft--hemming.json', { url: 'https://keep.me/x' }, names, load), null);
});
test('empty-string winner url counts as missing', () => {
  assert.strictEqual(inheritUrlFromDuplicateLosers('ft--hemming.json', { url: '  ' }, names, load), 'https://www.ft.com/content/abc');
});
test('losers pointing elsewhere or without http url are ignored', () => {
  assert.strictEqual(inheritUrlFromDuplicateLosers('nobody.json', { url: null }, names, load), null);
  assert.strictEqual(inheritUrlFromDuplicateLosers('w.json', { url: null }, ['l.json'], () => ({ duplicateOf: 'w.json', url: 'not-a-url' })), null);
});
test('multiple losers pick deterministically', () => {
  const m = { 'a.json': { duplicateOf: 'w.json', url: 'https://z.com/1' }, 'b.json': { duplicateOf: 'w.json', url: 'https://a.com/1' } };
  const get = (n) => m[n];
  assert.strictEqual(inheritUrlFromDuplicateLosers('w.json', {}, ['a.json', 'b.json'], get), 'https://a.com/1');
  assert.strictEqual(inheritUrlFromDuplicateLosers('w.json', {}, ['b.json', 'a.json'], get), 'https://a.com/1');
});

// BRO-10115: bloody-bloody-andrew-jackson-2010 ap--mark-kennedy.json. The settler removed the dead Google-hosted link
// from the winner; the folded ap--unknown.json still held it and every rebuild published it again.
test('a link removed from the winner is not inherited back from its duplicate', () => {
  const url = 'https://www.outlet.com/2015/12/some-other-article/';
  const loser = { url: 'http://outlet.com/2015/12/some-other-article', duplicateOf: 'w.json' };
  assert.strictEqual(inheritUrlFromDuplicateLosers('w.json', { url: null, junkUrl: url }, ['l.json'], () => loser), null);
  // A different link on the duplicate is still a good donor.
  assert.strictEqual(inheritUrlFromDuplicateLosers('w.json', { url: null, junkUrl: 'https://www.outlet.com/other' }, ['l.json'], () => loser), loser.url);
});
test('an aggregator, blocked or gone page on the duplicate is never inherited, and a good second duplicate still is', () => {
  const blocked = { url: 'https://www.google.com/hostednews/ap/article/ALeqM5jCtp6?docId=D9IR4UN80', duplicateOf: 'w.json' };
  const search = { url: 'https://www.google.com/search?q=some+show+review', duplicateOf: 'w.json' };
  const roundup = { url: 'https://www.broadwayworld.com/article/Review-Roundup-SOME-SHOW-20101014', duplicateOf: 'w.json' };
  const gone = { url: 'https://a.com/gone', urlDead: true, urlDeadUrl: 'https://a.com/gone', duplicateOf: 'w.json' };
  const good = { url: 'https://z.com/review', duplicateOf: 'w.json' };
  for (const bad of [blocked, search, roundup, gone]) {
    assert.strictEqual(inheritUrlFromDuplicateLosers('w.json', { url: null }, ['b.json'], () => bad), null, bad.url);
    const m = { 'b.json': bad, 'g.json': good };
    assert.strictEqual(inheritUrlFromDuplicateLosers('w.json', { url: null }, Object.keys(m), (n) => m[n]), good.url);
  }
  // A winner whose own page was retired by its host still takes a duplicate's live link.
  assert.strictEqual(inheritUrlFromDuplicateLosers('w.json', { url: blocked.url }, ['g.json'], () => good), good.url);
});
