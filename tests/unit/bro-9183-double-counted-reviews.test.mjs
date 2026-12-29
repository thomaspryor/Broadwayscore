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

// A hand row has no review file, so the rebuild's file-based reprint check never saw it (Paranormal Activity, San Francisco).
const { mergeManualEntries } = require('../../scripts/lib/manual-entry-merge.js');
const row = (outletId, extra = {}) => ({
  showId: 'x-2026', outletId, criticName: 'Jean Schiffman', assignedScore: 80, contentTier: 'complete',
  url: `https://${outletId}.example/a`, ...extra,
});
const hand = (outletId, extra = {}) => row(outletId, { manualEntry: true, manualEntryReason: 'typed from the page', ...extra });
const mergeInto = (reviews, manual, opts = {}) => ({ reviews, ...mergeManualEntries(reviews, manual, (u) => u, { baseline: new Set(), ...opts }) });
const outlets = (r) => r.reviews.map((x) => x.outletId);

test('a hand-entered reprint gives way to the original, and stays held on every later rebuild', () => {
  const first = mergeInto([row('localnewsmatters')], [hand('piedmontexedra')]);
  assert.deepEqual(outlets(first), ['localnewsmatters']);
  assert.deepEqual(first.held.map((x) => x.outletId), ['piedmontexedra']);
  const second = mergeInto([row('localnewsmatters')], [], { priorHeld: first.held });
  assert.deepEqual(outlets(second), ['localnewsmatters']);
  assert.equal(second.held.length, 1);
  // The original goes away: the held copy publishes again.
  assert.deepEqual(outlets(mergeInto([], [], { priorHeld: second.held })), ['piedmontexedra']);
});

test('a hand-entered original replaces the pipeline reprint, in either entry order', () => {
  assert.deepEqual(outlets(mergeInto([row('piedmontexedra')], [hand('localnewsmatters')])), ['localnewsmatters']);
  const both = mergeInto([], [hand('piedmontexedra'), hand('localnewsmatters')]);
  assert.deepEqual(outlets(both), ['localnewsmatters']);
  assert.deepEqual(both.held.map((x) => x.outletId), ['piedmontexedra']);
});

test('hand rows by another critic, another show or an unscored original are left alone', () => {
  assert.equal(mergeInto([row('localnewsmatters', { criticName: 'Someone Else' })], [hand('piedmontexedra')]).reviews.length, 2);
  assert.equal(mergeInto([row('localnewsmatters', { showId: 'y-2026' })], [hand('piedmontexedra')]).reviews.length, 2);
  assert.equal(mergeInto([row('localnewsmatters', { assignedScore: null })], [hand('piedmontexedra')]).reviews.length, 2);
});

test('the per-show primary swap applies to hand rows (Chris Jones on a New York opening)', () => {
  const show = { category: 'broadway', openingDate: '2026-06-01' };
  const opts = { showById: { 'x-2026': show } };
  const jones = { criticName: 'Chris Jones' };
  assert.deepEqual(outlets(mergeInto([row('nydailynews', jones)], [hand('chicagotribune', jones)], opts)), ['nydailynews']);
  assert.deepEqual(outlets(mergeInto([row('chicagotribune', jones)], [hand('nydailynews', jones)])), ['chicagotribune']);
});

test('a Yahoo copy entered by hand gives way to the original outlet', () => {
  assert.deepEqual(outlets(mergeInto([row('variety')], [hand('yahoo')])), ['variety']);
});

test('a complete hand-entered reprint beats a cut-off original', () => {
  assert.deepEqual(outlets(mergeInto([row('localnewsmatters', { contentTier: 'excerpt' })], [hand('piedmontexedra')])), ['piedmontexedra']);
});

test('the rebuild hands the merge its show list (a missing one loses the New York primary swap)', () => {
  const src = fs.readFileSync(new URL('../../scripts/rebuild-all-reviews.js', import.meta.url), 'utf8');
  assert.match(src, /mergeManualEntries\(allReviews,[^;]*showById \}\)/);
  assert.ok(src.indexOf('const showById = {}') < src.indexOf('mergeManualEntries(allReviews'));
});
