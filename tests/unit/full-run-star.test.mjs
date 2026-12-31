// BRO-10359: "★★★" says three stars, not three out of three. The Sun-Times's three stars (of four) for the Miss Saigon
// tour stood on the site as 100. Every save now goes through one check, whichever reader produced the string.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([])); // no live show data in this batch
const { fullRunCorrection, correctFullRuns } = require('../../scripts/lib/full-run-star.js');
const { safeWriteReview } = require('../../scripts/lib/review-write-guard.js');

const fix = (raw, over = {}, o = {}) => fullRunCorrection({ outletId: 'x', ...over }, raw, { starScale: null, ...o });

test('a run of stars is read on the outlet\'s own scale, or out of five', () => {
  assert.equal(fix('3/3 stars', {}, { starScale: 4 }), '3/4 stars');
  assert.equal(fix('4/4 stars', {}, { starScale: 5 }), '4/5 stars');
  assert.equal(fix('4/4'), '4/5 stars');
  assert.equal(fix('2.5/2.5 stars'), '2.5/5 stars');
  assert.equal(fix('2.5/2.5 stars', { fullText: 'Seen by 9 out of 205.' }), '2.5/5 stars');
  assert.equal(fix('3 out of 3', {}, { starScale: 100 }), '3/5 stars');
});

test('a real perfect score stays: the outlet\'s scale, a scale read off the page, or one the text prints', () => {
  assert.equal(fix('4/4 stars', {}, { starScale: 4 }), null);
  for (const source of ['page-rating-vote', 'manual-verified', 'json-ld', 'numeric-stars']) assert.equal(fix('4/4 stars', {}, { source }), null, source);
  assert.equal(fix('4/4 stars', { fullText: 'Dear Evan HansenFour out of Four Stars, Critic' }), null);
  assert.equal(fix('4/4 stars', { fullText: 'A triumph. ****/4' }), null);
  assert.equal(fix('4/4 stars', { fullText: 'four stars (out of four)' }), null);
  assert.equal(fix('4/4 stars', { bwwExcerpt: 'Four stars out of 4' }), null);
  for (const raw of ['5/5 stars', '3/4 stars', '3/5', 'A', null, 80, '10/10']) assert.equal(fix(raw), null, String(raw));
});

test('prose that only looks like a scale is not one, and never beats the registered scale', () => {
  for (const fullText of ['It runs until 4/4/2026.', 'three out of four sisters sing', 'a 3/4 thrust stage', '★★★★ until 3/4', 'a tune in 4/4 time', '★★★★★ /4', 'four out of four hundred']) {
    assert.equal(fix('4/4 stars', { fullText }), '4/5 stars', fullText);
  }
  assert.equal(fix('4/4 stars', { fullText: 'four stars out of four' }, { starScale: 5 }), '4/5 stars');
});

const record = (over = {}) => ({ showId: 'x-2026', outletId: 'chicago-sun-times', outlet: 'Chicago Sun-Times', criticName: 'Catey Sullivan', url: 'https://chicago.suntimes.com/x',
  publishDate: '2026-12-01', contentTier: 'complete', isFullReview: true, fullText: 'The cast is strong and the score soars. '.repeat(60), scoreSource: 'anchored-v6', assignedScore: 95,
  llmScore: { score: 95, band: { floor: 91, ceiling: 100 } }, ...over });

test('the rating in use takes its score with it; a round-up\'s copy beside the outlet\'s own rating does not', () => {
  const own = record({ originalScore: '3/3 stars', originalScoreNormalized: 100, originalScoreSource: 'llm-gemini' });
  assert.equal(correctFullRuns(own).length, 1);
  assert.deepEqual([own.originalScore, own.originalScoreNormalized, own.originalScoreCorrectedFrom, own.needsRescore], ['3/4 stars', 75, '3/3 stars', true]);
  const relayed = record({ aggregatorStars: '3/3 stars' });
  correctFullRuns(relayed);
  assert.deepEqual([relayed.aggregatorStars, relayed.needsRescore], ['3/4 stars', true]);
  const again = record({ aggregatorStars: '3/3 stars', adjudicatedScore: 74 });
  correctFullRuns(again, { readDisk: () => ({ aggregatorStars: '3/4 stars' }) });
  assert.deepEqual([again.aggregatorStars, again.needsRescore, again.adjudicatedScore], ['3/4 stars', undefined, 74], 'already put right once');
  const beside = record({ originalScore: '3/4 stars', aggregatorStars: '3/3 stars', adjudicatedScore: 74 });
  correctFullRuns(beside);
  assert.deepEqual([beside.aggregatorStars, beside.needsRescore, beside.adjudicatedScore], ['3/4 stars', undefined, 74]);
  // starRating is read before originalScore, so its false band is the one the score was written in.
  const older = record({ originalScore: '3/4 stars', starRating: '3/3 stars', adjudicatedScore: 96 });
  correctFullRuns(older);
  assert.deepEqual([older.starRating, older.needsRescore, older.adjudicatedScore], ['3/4 stars', true, null]);
  assert.deepEqual(correctFullRuns(record({ originalScore: '3/3 stars', _locked: true })), []);
});

test('no save stores a full run as a perfect score', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'full-run-'));
  const file = path.join(dir, 'x-2026', 'chicago-sun-times--catey-sullivan.json');
  fs.mkdirSync(path.dirname(file));
  safeWriteReview(file, record({ aggregatorStars: '3/3 stars', originalScoreNormalized: 100 }), { force: true });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([saved.aggregatorStars, saved.originalScoreNormalized], ['3/4 stars', null]);
  fs.rmSync(dir, { recursive: true });
});
