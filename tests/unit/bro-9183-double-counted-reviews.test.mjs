// BRO-9183: one review counted twice for a show, and the audit that has to tell that from two real reviews.
// Requires the real functions (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { getSyndicationPrimaries } = require('../../scripts/lib/syndication-pairs.js');
const { canonicalizeUrlForDedup } = require('../../scripts/lib/review-guards.js');
const {
  areSeparateTexts, separateByText, provedSeparate, findUnexplainedSameCriticPairs,
} = require('../../scripts/audit-syndicated-critic-pairs.js');

const prose = (tag, n = 120) => Array.from({ length: n }, (_, i) => `${tag}${i}`).join(' ');

test('the Sunday Telegraph is not a blanket reprint of the Telegraph (Tim Walker, The Play That Goes Wrong)', () => {
  assert.deepEqual(getSyndicationPrimaries('Tim Walker', 'sunday-telegraph'), []);
});

test('each reprint pair names its original outlet', () => {
  for (const [critic, copy, original] of [
    ['David Rooney', 'billboard', 'hollywood-reporter'],
    ['Jean Schiffman', 'piedmontexedra', 'localnewsmatters'],
    ['Rachel Weinberg', 'rachelweinbergreviews', 'broadwayworld'],
    ['Jonathan Baz', 'jonathan-baz', 'jewishnews'],
    ['Robert Beale', 'theatrereviewsnorth', 'artsdesk'],
  ]) {
    assert.ok(getSyndicationPrimaries(critic, copy).includes(original), `${critic}: ${copy} should defer to ${original}`);
    assert.ok(!getSyndicationPrimaries(critic, original).includes(copy), `${original} must not defer to ${copy}`);
  }
});

test('one Times article under its several addresses is one key; two articles stay two', () => {
  const slug = '101-dalmatians-review-wild-woofs-of-approval-rxhnpclmk';
  const keys = [
    `https://www.thetimes.com/article/${slug}`,
    `https://www.thetimes.co.uk/article/${slug}?region=global`,
    `https://www.thetimes.com/culture/theatre-dance/article/${slug}/`,
  ].map(canonicalizeUrlForDedup);
  assert.equal(new Set(keys).size, 1, keys.join('\n'));
  assert.notEqual(
    canonicalizeUrlForDedup('https://www.thetimes.com/article/51bc03b7-bdf2-4856-97be-6fb7aa5a7e9b'),
    canonicalizeUrlForDedup('https://www.thetimes.com/culture/theatre-dance/article/the-producers-review-lmkt79vkw'),
  );
  assert.equal(canonicalizeUrlForDedup('https://www.example.com/arts/article/x-1'), 'https://www.example.com/arts/article/x-1');
});

test('texts prove two reviews only when both are long and share almost nothing', () => {
  assert.equal(areSeparateTexts(prose('a'), prose('b')), true);
  assert.equal(areSeparateTexts(prose('a'), prose('a')), false);
  assert.equal(areSeparateTexts(`${prose('a', 60)} ${prose('b', 60)}`, `${prose('a', 60)} ${prose('c', 60)}`), false, 'half shared');
  assert.equal(areSeparateTexts(prose('a'), prose('b', 20)), false, 'an excerpt proves nothing');
  assert.equal(areSeparateTexts(prose('a'), ''), false);
});

test('separateByText reads the live files; a hidden copy does not count and a missing text is not proof', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-9183-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'x-2020'));
  const put = (name, r) => fs.writeFileSync(path.join(dir, 'x-2020', name), JSON.stringify({ criticName: 'Jo Doe', ...r }));
  const pair = { showId: 'x-2020', criticName: 'Jo Doe', outlets: ['one', 'two'] };
  put('one--jo-doe.json', { outletId: 'one', fullText: prose('a') });
  assert.equal(separateByText(dir)(pair), false, 'no file at the second outlet');
  put('two--jo-doe.json', { outletId: 'two', fullText: prose('b') });
  assert.equal(separateByText(dir)(pair), true);
  put('two--jo-doe-2.json', { outletId: 'two', fullText: prose('a') });
  assert.equal(separateByText(dir)(pair), false, 'one of two live files is the same review');
  put('two--jo-doe-2.json', { outletId: 'two', fullText: prose('a'), duplicateOf: 'two--jo-doe.json' });
  assert.equal(separateByText(dir)(pair), true, 'the same file, already hidden');
  assert.equal(separateByText(path.join(dir, 'nope'))(pair), false);
});

test('different texts clear a pair only when the critic wrote for both outlets that year; a wrong byline is still reported', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-9183-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'x-2009'));
  for (const outletId of ['variety', 'hollywood-reporter']) {
    fs.writeFileSync(path.join(dir, 'x-2009', `${outletId}--jo-doe.json`), JSON.stringify({ criticName: 'Jo Doe', outletId, fullText: prose(outletId.slice(0, 3)) }));
  }
  const at = (outletId, showId, publishDate) => ({ showId, outletId, criticName: 'Jo Doe', publishDate });
  const base = [at('variety', 'x-2009'), at('hollywood-reporter', 'x-2009'), at('variety', 'a-2009'), at('variety', 'b-2009')];
  const count = (rows) => findUnexplainedSameCriticPairs(rows, [], provedSeparate(rows, dir)).separate.length;
  assert.equal(count(base), 0, 'one review at the second outlet');
  assert.equal(count([...base, at('hollywood-reporter', 'c-2012'), at('hollywood-reporter', 'd-2013')]), 0, 'joined it later');
  assert.equal(count([...base, at('hollywood-reporter', 'c-2010', 'May 3, 2009'), at('hollywood-reporter', 'd-2009')]), 1);
});

test('a pair proved separate leaves the unexplained list and is still counted', () => {
  const rows = [{ showId: 'x', outletId: 'one', criticName: 'Jo Doe' }, { showId: 'x', outletId: 'two', criticName: 'Jo Doe' }];
  const { unexplained, separate } = findUnexplainedSameCriticPairs(rows, [], () => true);
  assert.equal(unexplained.length, 0);
  assert.deepEqual(separate.map((p) => p.outlets), [['one', 'two']]);
});
