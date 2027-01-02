// BRO-10533: the deleted web-search step wrote one made-up sentence into dtliExcerpt, showScoreExcerpt and often
// fullText. Once another list named the review too, nothing recognised it: its quote and score were published.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'x-2013', title: 'X', openingDate: '2013-10-27' }]));
const { inventedTextFields, withoutInventedText, isInventedTextScore } = require('../../scripts/lib/legacy-web-search');
const { applyScoreRelevantMigrations } = require('../../scripts/lib/rebuild-helpers');
const { selectScorableText } = require('../../scripts/lib/scorable-text');
const { isUnverifiableWebSearchRow } = require('../../scripts/lib/review-guards');
const { isCandidate } = require('../../scripts/audit-stale-score-input');

const FAKE = 'This superbly acted revival is a master class in theatrical subtlety, anchored by three stars at the height of their powers.';
const REAL = 'The evening never quite catches fire, though the lighting does its best to suggest that it might at any moment now.';
const PAGE = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} of the article describes the staging, the cast and the score in the plainest of words.`).join(' ');
const row = (over) => ({ showId: 'x-2013', outletId: 'washpost', url: 'https://example.com/a', source: 'web-search',
  sources: ['web-search', 'playbill-verdict'], dtliExcerpt: FAKE, showScoreExcerpt: FAKE, assignedScore: 87,
  llmScore: { score: 87 }, llmMetadata: { scoredAt: '2026-02-03T14:47:21Z' }, ...over });

test('the sentence in both fields, and its copy stored as the article, are recognised', () => {
  assert.deepEqual(inventedTextFields(row({ fullText: FAKE })), ['dtliExcerpt', 'showScoreExcerpt', 'fullText']);
});

test('a later Show Score listing does not vouch for a sentence the step copied into both fields', () => {
  assert.deepEqual(inventedTextFields(row({ sources: ['web-search', 'show-score-playwright'] })), ['dtliExcerpt', 'showScoreExcerpt']);
});

test('a quote its own aggregator supplied stays', () => {
  const d = row({ sources: ['web-search', 'show-score'], showScoreExcerpt: REAL });
  assert.deepEqual(inventedTextFields(d), ['dtliExcerpt']);
  assert.equal(withoutInventedText(d).showScoreExcerpt, REAL);
});

test('a quote printed on the stored page stays, and one a whole page lacks goes', () => {
  assert.deepEqual(inventedTextFields(row({ fullText: `${PAGE} ${FAKE}`, contentTier: 'complete' })), []);
  const listed = row({ sources: ['web-search', 'dtli'], showScoreExcerpt: null, fullText: PAGE, contentTier: 'complete' });
  assert.deepEqual(inventedTextFields(listed), ['dtliExcerpt']);
  assert.deepEqual(inventedTextFields({ ...listed, fullText: PAGE.slice(0, 900) }), []);
});

test('rows the step never wrote are untouched, same object back', () => {
  const d = row({ source: 'dtli', sources: ['dtli'] });
  assert.equal(withoutInventedText(d), d);
});

test('the rebuild drops it before choosing a quote, and the scorer never reads it', () => {
  const d = row({ fullText: FAKE });
  applyScoreRelevantMigrations(d);
  assert.deepEqual([d.dtliExcerpt, d.showScoreExcerpt, d.fullText, typeof d.inventedTextRemoved], [null, null, null, 'string']);
  assert.equal(selectScorableText(row({})), null);
  const mixed = selectScorableText(row({ bwwExcerpt: REAL }), { minTextLength: 50 });
  assert.equal(mixed.text, REAL);
});

test('a row with nothing else is held off the site, before and after the rebuild cleans it', () => {
  const d = row({});
  assert.equal(isUnverifiableWebSearchRow(d), true);
  applyScoreRelevantMigrations(d);
  assert.equal(isUnverifiableWebSearchRow(d), true);
});

test('a real excerpt, a page, a printed rating or a person keeps the row', () => {
  assert.equal(isUnverifiableWebSearchRow(row({ bwwExcerpt: REAL })), false);
  assert.equal(isUnverifiableWebSearchRow(row({ fullText: PAGE })), false);
  assert.equal(isUnverifiableWebSearchRow(row({ originalScore: '4/5', originalScoreSource: 'timeout-svg-stars' })), false);
  assert.equal(isUnverifiableWebSearchRow(row({ humanReviewScore: 80 })), false);
});

test('a score that may have been read from it is queued once, and a later rescore ends that', () => {
  const d = row({ bwwExcerpt: REAL });
  assert.equal(isCandidate(d), true);
  applyScoreRelevantMigrations(d);
  assert.equal(isInventedTextScore(d), true);
  assert.equal(isInventedTextScore({ ...d, llmMetadata: { scoredAt: '2027-01-03T00:00:00Z', textSource: { type: 'excerpt' } } }), false);
  assert.equal(isInventedTextScore(row({ fullText: PAGE, llmMetadata: { scoredAt: '2026-05-01T00:00:00Z', textSource: { type: 'fullText' } } })), false);
});

test('fields that differ: the one Show Score cannot vouch for goes, the critic\'s own line stays', () => {
  const d = row({ sources: ['web-search', 'bww-reviews'], dtliExcerpt: REAL, fullText: FAKE });
  assert.deepEqual(inventedTextFields(d), ['showScoreExcerpt', 'fullText']);
  assert.equal(applyScoreRelevantMigrations(d) && d.dtliExcerpt, REAL);
  assert.deepEqual(inventedTextFields(d), [], 'the real line left alone is not judged again');
  const listed = row({ sources: ['web-search', 'show-score'], showScoreExcerpt: REAL, fullText: `${PAGE} ${REAL}` });
  assert.deepEqual(inventedTextFields(listed), ['dtliExcerpt']);
});

test('a guarded write that puts the nulled article back does not launder it', () => {
  const d = row({ bwwExcerpt: REAL, fullText: FAKE });
  applyScoreRelevantMigrations(d);
  const back = { ...d, fullText: FAKE };
  assert.deepEqual(inventedTextFields(back), ['fullText']);
  assert.equal(selectScorableText(back, { minTextLength: 50 }).text, REAL);
  assert.equal(withoutInventedText(back).inventedTextRemoved, d.inventedTextRemoved);
});

test('a quote stitched from pieces of the page is on the page', () => {
  const quote = '"the staging, the cast and the score...in the plainest of words"\n\nRead more';
  assert.deepEqual(inventedTextFields(row({ dtliExcerpt: null, showScoreExcerpt: quote, fullText: PAGE })), []);
});

test('scored from the sentence, and the page is an interview or unusable: held off the site', () => {
  const cv = { isValid: false, confidence: 'high', wrongArticle: true, articleType: 'interview', articleTypeConfidence: 'high' };
  const d = row({ fullText: PAGE, contentVerification: cv, llmMetadata: { scoredAt: '2026-02-01T00:00:00Z' }, textFetchedAt: '2026-11-12T00:00:00Z' });
  assert.equal(isUnverifiableWebSearchRow(d), true);
  assert.equal(isUnverifiableWebSearchRow({ ...d, contentVerification: null }), false);
  assert.equal(isUnverifiableWebSearchRow({ ...d, llmMetadata: { scoredAt: '2026-12-01T00:00:00Z' } }), false, 'scored from the page itself');
});

test('the sweep queues a stuck rescore once the sentence is out, and leaves a printed rating alone', () => {
  const { isStaleScoreInput } = require('../../scripts/lib/rescore-flagging');
  const show = { id: 'x-2013', title: 'X', openingDate: '2013-10-27' };
  const d = row({ bwwExcerpt: REAL, needsRescore: true });
  assert.equal(isStaleScoreInput(d, show, '/r/x-2013/washpost--a.json'), true);
  assert.equal(isStaleScoreInput(withoutInventedText(d), show, '/r/x-2013/washpost--a.json'), false);
  assert.equal(isStaleScoreInput({ ...d, scoreSource: 'explicit-rating' }, show, '/r/x-2013/washpost--a.json'), false);
});

test('a page known to be another article is no evidence against a listed quote', () => {
  const d = row({ sources: ['web-search', 'dtli'], dtliExcerpt: REAL, showScoreExcerpt: null, fullText: PAGE, wrongShow: true });
  assert.deepEqual(inventedTextFields(d), []);
  assert.deepEqual(inventedTextFields({ ...d, wrongShow: false }), ['dtliExcerpt']);
});

test('a merge into another file of the review takes neither the sentence nor the score read from it', () => {
  const { mergeReviewData, mergeUniqueReviewFields } = require('../../scripts/lib/merge-review-fields');
  for (const merge of [mergeReviewData, mergeUniqueReviewFields]) {
    const target = { outletId: 'washpost', criticName: 'B', source: 'dtli', sources: ['dtli'] };
    merge(target, row({ bwwExcerpt: REAL, fullText: FAKE, contentTier: 'excerpt', textWordCount: 20, assignedScore: 87 }));
    assert.equal(target.bwwExcerpt, REAL);
    for (const k of ['dtliExcerpt', 'showScoreExcerpt', 'fullText', 'llmScore', 'assignedScore', 'inventedTextRemoved', 'contentTier', 'textWordCount']) assert.ok(target[k] == null, `${merge.name}: ${k}`);
    const fromPage = { outletId: 'washpost', criticName: 'B' };
    merge(fromPage, { source: 'dtli', sources: ['dtli'], dtliExcerpt: REAL, fullText: PAGE, llmScore: { score: 70 }, assignedScore: 70 });
    assert.equal(fromPage.dtliExcerpt, REAL);
    assert.equal(fromPage.assignedScore, 70);
    const fakeTarget = row({});
    merge(fakeTarget, { source: 'dtli', sources: ['dtli'], dtliExcerpt: REAL, llmScore: { score: 41 }, llmMetadata: { scoredAt: '2027-01-03T00:00:00Z' }, assignedScore: 41 });
    assert.equal(isInventedTextScore(fakeTarget), false, `${merge.name}: the real score keeps its date`);
    assert.equal(fakeTarget.assignedScore, 41, `${merge.name}: the score read from it kept out the real one`);
    assert.equal(fakeTarget.dtliExcerpt, REAL, `${merge.name}: the sentence on the target kept out the real quote`);
    assert.equal(fakeTarget.showScoreExcerpt, null);
  }
});

test('a merge does not pass the web-search tag, or a cleaned row\'s empty text state, to a file with its own source', () => {
  const { mergeUniqueReviewFields } = require('../../scripts/lib/merge-review-fields');
  const target = { source: 'bww-reviews', dtliExcerpt: REAL, llmScore: { score: 70 }, assignedScore: 70 };
  mergeUniqueReviewFields(target, { ...withoutInventedText(row({ fullText: FAKE, sources: ['web-search'] })), contentTier: 'excerpt' });
  assert.deepEqual(inventedTextFields(target), []);
  assert.equal(target.sources, undefined);
  assert.equal(target.contentTier, undefined);
  const bare = {};
  mergeUniqueReviewFields(bare, row({}));
  assert.equal(bare.source, 'web-search', 'a file with no source of its own keeps the warning');
  for (const mixed of [{}, { source: 'web-search' }]) {
    mergeUniqueReviewFields(mixed, row({ sources: ['web-search', 'bww-reviews'], dtliExcerpt: REAL }));
    assert.equal(mixed.dtliExcerpt, REAL);
    assert.deepEqual(inventedTextFields(mixed), [], 'and the note of what went, so its real line is not judged again');
  }
});

test('a by-hand stale run picks up such a score even when it was marked redone, and lets go once it is rescored', () => {
  const { isActionableStale } = require('../../scripts/lib/scoring-queue-counts');
  const ctx = { show: { id: 'x-2013', title: 'X', status: 'closed', openingDate: '2013-04-01', category: 'broadway' }, showTitle: null, filePath: 'x-2013/washpost--a.json' };
  const stuck = row({ sources: ['web-search', 'dtli'], dtliExcerpt: FAKE, showScoreExcerpt: FAKE, fullText: PAGE, contentTier: 'complete',
    llmScore: { score: 54 }, ensembleData: { claudeScore: 54 }, rescoreCompletedAt: '2026-02-25T15:14:38.266Z',
    llmMetadata: { scoredAt: '2026-02-25T15:14:38.266Z', textSource: { type: 'excerpt' } } });
  assert.equal(isActionableStale(stuck, ctx), true);
  assert.equal(isActionableStale({ ...stuck, needsRescore: true }, ctx), false, 'the rescore queue has it');
  assert.equal(isActionableStale({ ...stuck, _locked: true }, ctx), false, 'the push would undo it and pay again every run');
  const redone = { ...stuck, llmMetadata: { scoredAt: '2027-01-03T00:00:00Z', textSource: { type: 'fullText' } } };
  assert.equal(isActionableStale(redone, ctx), false);
});
