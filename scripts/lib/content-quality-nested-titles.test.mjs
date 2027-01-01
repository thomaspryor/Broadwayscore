/**
 * BRO-10459: one mention is one show. A catalogue title printed inside a longer
 * title ("Saigon" in "Miss Saigon") was counted as a second show, which pushed
 * real reviews over the multi-show limit and had them refused as garbage.
 * Run: node --test scripts/lib/content-quality-nested-titles.test.mjs
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const TITLES = ['Crowds Shun', 'Miss Saigon', 'Saigon', 'Midnight at the Never Get', 'Midnight', 'A View from the Bridge',
  'The Bridge', 'Love Me', 'Love', 'Mary Jane', 'Mary', "All the World's a Stage", 'All the World', 'The Boy from Oz', 'The Boy', 'Hamlet', 'Oh, Mary!', 'Hamilton',
  'Stranger Things: The First Shadow', 'The First', 'A 24 Hr Day', '24 Hr'];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-10459-'));
const previous = process.env.SHOWS_JSON_PATH;
process.env.SHOWS_JSON_PATH = path.join(dir, 'shows.json');
fs.writeFileSync(process.env.SHOWS_JSON_PATH, JSON.stringify({
  shows: TITLES.map((title) => ({ id: `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-2020`, title })),
}));
after(() => {
  if (previous === undefined) delete process.env.SHOWS_JSON_PATH; else process.env.SHOWS_JSON_PATH = previous;
  fs.rmSync(dir, { recursive: true, force: true });
});
const require = createRequire(import.meta.url);
const { detectMultiShowContent, assessTextQuality } = require('./content-quality.js');
const { longerTitleSpans, insideSpan } = require('./title-containment.js');

// No short word of the titles above sits inside "crowds" or "shun": detectMultiShowContent skips a title that shares one.
const SHOW = 'crowds-shun-2020';
// About 650 characters: the limit for a text this short is 3 shows.
const PROSE = 'The actor holds the stage alone for the evening, and the director lets the play breathe. The set is a plain room with one chair and a window, lit in amber. '
  + 'The performance builds slowly and the theatre was silent by the end of the second act. The writing is sharp and the staging never fusses over it. ';
const review = (mentions) => `${PROSE}${mentions} ${PROSE}`;

test('two long titles that contain two short ones are two shows, not four', () => {
  const r = detectMultiShowContent(review('It recalls Miss Saigon and A View from the Bridge.'), SHOW);
  assert.deepEqual(r.showsFound.sort(), ['a view from the bridge', 'miss saigon']);
  assert.equal(r.detected, false);
});

test('a real review that never prints its own title is no longer refused as garbage', () => {
  const text = review('It recalls Midnight at the Never Get and Love Me.');
  assert.notEqual(assessTextQuality(text, SHOW, 'Crowds Shun').quality, 'garbage');
});

test('a short title that also stands alone is still counted', () => {
  const r = detectMultiShowContent(review('It recalls Miss Saigon. Later the author wrote Saigon.'), SHOW);
  assert.deepEqual(r.showsFound.sort(), ['miss saigon', 'saigon']);
});

test('the longer title may be the show under review', () => {
  const r = detectMultiShowContent(review('The Boy from Oz is back. The Boy from Oz sings.'), 'the-boy-from-oz-2020');
  assert.deepEqual(r.showsFound, []);
});

test('a longer title the matcher misses still counts once, through the shorter one', () => {
  const curly = detectMultiShowContent(review('It borrows from All the World’s a Stage.'), SHOW);
  assert.deepEqual(curly.showsFound, ['all the world']);
  // \b cannot match after "!", so "Oh, Mary!" is counted as "Mary"; dropping it let this listing through.
  const listing = detectMultiShowContent(review('Oh, Mary! Hamlet. Hamilton.'), SHOW);
  assert.deepEqual(listing.showsFound.sort(), ['hamilton', 'hamlet', 'mary']);
  assert.equal(listing.detected, true);
});

test('the show under review owns its subtitle when the show id is shorter than the title', () => {
  const r = detectMultiShowContent(review('Stranger Things: The First Shadow is back.'), 'stranger-things-2024');
  assert.deepEqual(r.showsFound, []);
});

test('a long title skipped only by the loose expected-show test does not hide the short one', () => {
  // "a" sits inside "zanzibar", so the long title is skipped; the mention must still count once.
  const r = detectMultiShowContent(review('It recalls A View from the Bridge.'), 'zanzibar-2020');
  assert.deepEqual(r.showsFound, ['the bridge']);
  const short = detectMultiShowContent(review('It recalls A 24 Hr Day.'), 'zanzibar-2020');
  assert.deepEqual(short.showsFound, ['24 hr'], 'a title of only short words is no proof of the show under review');
});

test('a listing of different shows is still refused, nested pairs and all', () => {
  const r = detectMultiShowContent(review('Miss Saigon. A View from the Bridge. Mary Jane. Hamlet.'), SHOW);
  assert.equal(r.detected, true);
  assert.equal(r.showsFound.length, 4);
});

test('longerTitleSpans returns offsets into the original text', () => {
  const text = 'İ saw “Miss Saigon” and Saigon';
  const spans = longerTitleSpans(text, 'Saigon', TITLES);
  assert.deepEqual(spans.map(([a, b]) => text.slice(a, b)), ['Miss Saigon']);
  assert.equal(insideSpan(spans, text.indexOf('Saigon'), 6), true);
  assert.equal(insideSpan(spans, text.lastIndexOf('Saigon'), 6), false);
});

test('the scorer\'s detector does not read "Mary Jane" as two other shows', async () => {
  require('tsx/cjs');
  const { detectMultiShow } = require('../llm-scoring/multi-show-detector.ts');
  const named = detectMultiShow(`${PROSE}${'Mary Jane stands at the window. '.repeat(6)}`, SHOW);
  assert.deepEqual(named.otherShows, [{ title: 'mary jane', mentions: 6 }]);
  assert.equal(named.isMultiShowReview, false);
  const both = detectMultiShow(`${PROSE}${'Mary Jane meets Mary at the window. '.repeat(6)}`, SHOW);
  assert.equal(both.otherShows.length, 2, 'Mary also stands alone, so both count');
  assert.equal(both.recommendation, 'skip');
});
