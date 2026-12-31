// BRO-10359: a stored rating nobody can account for is checked against the review's own page. War Horse (Time Out, a
// rave) showed 24 for months: its "1/5" came from a misread archive page, and the score had been written to match it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([])); // no live show data in this batch
const U = require('../../scripts/lib/unsourced-star.js');
const { readStar } = require('../../scripts/settle-unsourced-stars.js');

const NOW = Date.parse('2026-12-30T12:00:00Z');
const review = (over = {}) => ({ showId: 'moulin-rouge-2019', outletId: 'timeout', outlet: 'Time Out New York', criticName: 'Adam Feldman', url: 'https://www.timeout.com/newyork/theater/x',
  originalScore: 60, scoreSource: 'anchored-v6', assignedScore: 68, contentTier: 'complete', fullText: `Moulin Rouge! The Musical is a feast. ${'The show delights at every turn. '.repeat(40)}`,
  llmScore: { score: 68, band: { floor: 51, ceiling: 70 } }, adjudicatedScore: 62, ...over });
const four = { originalScore: '4/5', normalizedScore: 80, source: 'timeout-svg-stars' };

test('only a rating with no source, on a page we can read, not looked at in the last 30 days', () => {
  assert.equal(U.isUnsourced(review(), NOW), true);
  for (const over of [{ originalScore: null }, { originalScoreSource: 'json-ld' }, { url: '' }, { _locked: true }, { humanReviewScore: 70 }]) assert.equal(U.isUnsourced(review(over), NOW), false, JSON.stringify(over));
  const tried = { unsourcedStarCheck: { result: 'unread', rating: '60', at: '2026-12-20T00:00:00Z' } };
  assert.equal(U.isUnsourced(review(tried), NOW), false);
  assert.equal(U.isUnsourced(review({ ...tried, originalScore: 80 }), NOW), true, 'the rating changed since');
  assert.equal(U.isUnsourced(review(tried), NOW + 40 * 864e5), true);
});

test('the page decides: same rating gets its source, another rating replaces it and queues the score', () => {
  assert.equal(U.decide(review({ originalScore: '4/5 stars' }), four).result, 'confirmed');
  assert.equal(U.decide(review({ originalScore: 80 }), four).result, 'confirmed', '80 and 4/5 are the same rating');
  assert.equal(U.decide(review(), null).result, 'unread');
  const kept = U.apply(review({ originalScore: 80 }), U.decide(review({ originalScore: 80 }), four), NOW);
  assert.deepEqual([kept.originalScore, kept.originalScoreSource, kept.needsRescore, kept.adjudicatedScore], [80, 'timeout-svg-stars', undefined, 62]);
  const d = U.apply(review(), U.decide(review(), four), NOW);
  assert.deepEqual([d.originalScore, d.originalScoreNormalized, d.originalScoreSource, d.originalScoreCorrectedFrom, d.needsRescore], ['4/5', 80, 'timeout-svg-stars', 60, true]);
  assert.equal(d.adjudicatedScore ?? null, null, 'a verdict reached against the wrong star goes with it');
  assert.equal(U.isUnsourced(d, NOW + 400 * 864e5), false, 'settled for good');
  const none = U.apply(review(), { result: 'unread' }, NOW);
  assert.deepEqual([none.originalScore, none.needsRescore, U.isUnsourced(none, NOW + 864e5)], [60, undefined, false]);
});

test('the reader sees the page although the record already has a star, and a page about another show proves nothing', async () => {
  const stars = (n) => `<div data-testid="star-rating_testID"><span class="sr-only">${n} out of 5 stars</span></div>`;
  const page = (title, n) => `<html><head><title>${title} review</title></head><body><h1>${title}</h1>${stars(n)}<article>${title}. ${'The show delights at every turn. '.repeat(40)}</article></body></html>`;
  const fetchPage = (html) => async () => ({ content: html });
  const show = { id: 'moulin-rouge-2019', title: 'Moulin Rouge! The Musical' };
  const got = await readStar(review(), show, 'x/moulin-rouge-2019/timeout--adam-feldman.json', fetchPage(page('Moulin Rouge! The Musical', 4)));
  assert.equal(got && got.normalizedScore, 80);
  assert.equal(await readStar(review(), show, 'x', fetchPage(page('Cats', 1))), null);
  assert.equal(await readStar(review(), show, 'x', async () => { throw new Error('404'); }), undefined);
});

// War Horse, Venus in Fur, The Road to Mecca and Man and Boy: "1/5" on a rave, no source, and a page that is gone.
test('a rating with no source and no star on its page is cleared when every model says the text cannot carry it', () => {
  const S = require('../../scripts/lib/star-doubt-settlement.js');
  const no = [{ verdict: { about: true, fits: false } }, { verdict: { about: true, fits: false } }];
  const tried = U.apply(review({ originalScore: '1/5' }), { result: 'unread' }, NOW);
  assert.equal(U.needsVote(tried), true);
  assert.equal(S.pageVerdict(tried, no, { unclear: true }, NOW).result, 'cleared');
  assert.equal(S.pageVerdict(tried, no, { unclear: true, other: true }, NOW).result, 'cleared', 'a link that now opens another review can not vouch for a star nobody can source');
  assert.equal(S.pageVerdict(tried, no, { unreachable: true }, NOW).result, 'unread', 'an unreachable page still gets its second try');
  assert.equal(S.pageVerdict(tried, no, { unclear: true, seen: true }, NOW).result, 'kept', 'some star was found on the page, so the text alone does not decide');
  assert.equal(S.pageVerdict(tried, [no[0], { verdict: { about: true, fits: true } }], { unclear: true }, NOW).result, 'kept', 'one model that disagrees is enough to keep it');
  const sourced = { ...tried, originalScoreSource: 'json-ld' };
  assert.equal(U.needsVote(sourced), false);
  assert.equal(S.pageVerdict(sourced, no, { unclear: true }, NOW).result, 'kept', 'a star we know the source of is not cleared on opinion');
  assert.equal(S.pageVerdict(sourced, no, { unclear: true, other: true }, NOW).result, 'kept', 'nor when its link opens another review');
  const kept = S.applyVerdict({ ...tried }, { result: 'kept', reason: 'r' }, { now: NOW });
  assert.equal(U.needsVote(kept), false, 'one vote per text and rating');
  const cleared = S.applyVerdict({ ...tried }, S.pageVerdict(tried, no, { unclear: true }, NOW), { now: NOW });
  assert.deepEqual([cleared.originalScore, cleared.needsRescore, cleared.originalScoreCorrectedFrom], [null, true, '1/5']);
});

test('a reader known for false hits is not believed', () => {
  assert.equal(U.decide(review({ originalScore: 75 }), { originalScore: '2/4 stars', normalizedScore: 50, source: 'css-stars' }).result, 'unread');
});

test('it runs by itself, before the step that re-scores', () => {
  const y = readFileSync(new URL('../../.github/workflows/enrich-reviews.yml', import.meta.url), 'utf8');
  assert.match(y, /node scripts\/settle-unsourced-stars\.js --apply/);
  assert.ok(y.indexOf('settle-unsourced-stars.js --apply') < y.indexOf('settle-star-doubts.js --apply'), 'the vote reads what the page check could not settle');
  assert.match(y, /settle-unsourced-stars=\$\{\{ steps\.settle-unsourced-stars\.outcome \}\}/);
});

// 82 stored letters nobody gave: Time Out "D+", New York Theatre Guide "D", amNY "D" on a rave of Moulin Rouge (shown as 37).
const long = (s) => `${s} ${'The show delights at every turn. '.repeat(40)}`;
const amny = (over = {}) => review({ outletId: 'amny', originalScore: 'D', originalScoreSource: 'letter-grade', llmScore: { score: 37, band: { floor: 35, ceiling: 40 } }, previousLlmScore: 76, ...over });

test('a letter grade from an outlet that gives none is replaced by the page star, or cleared and re-scored', () => {
  assert.equal(U.isUnsourced(amny(), NOW), true, 'whatever its source says');
  assert.equal(U.needsVote(amny({ originalScoreSource: null, unsourcedStarCheck: { result: 'unread', rating: 'D', at: '2026-12-30T00:00:00Z' } })), false, 'no vote needed');
  const cleared = U.apply(amny(), U.decide(amny(), null), NOW);
  assert.deepEqual([cleared.originalScore, cleared.originalScoreCorrectedFrom, cleared.needsRescore, U.isUnsourced(cleared, NOW)], [null, 'D', true, false]);
  const old = amny({ originalScore: null, originalRating: 'D' });
  assert.deepEqual([U.apply(old, U.decide(old, null), NOW).originalRating, old.needsRescore], [null, true], 'held in the older field');
  const star = U.apply(amny(), U.decide(amny(), { originalScore: '3/4 stars', normalizedScore: 75, source: 'json-ld' }), NOW);
  assert.deepEqual([star.originalScore, star.needsRescore], ['3/4 stars', true]);
});

test('what cannot be proven false stays, and nothing is asked twice', async () => {
  const starred = amny({ originalScore: '4/5', originalScoreSource: 'json-ld', originalRating: 'D' });
  assert.equal(U.isUnsourced(starred, NOW), false, 'a sourced star is not cleared over an old letter beside it');
  const part = amny({ contentTier: 'truncated' });
  assert.equal(U.decide(part, null).result, 'cleared', 'the page opened and prints none');
  assert.equal(U.decide(amny(), undefined).result, 'cleared', 'the complete text prints none');
  assert.equal(U.decide(part, undefined).result, 'unread', 'half a text and no page prove nothing');
  U.apply(part, { result: 'unread' }, NOW);
  assert.deepEqual([part.originalScore, U.isUnsourced(part, NOW + 864e5), U.isUnsourced(part, NOW + 40 * 864e5)], ['D', false, true]);
  assert.equal(U.isUnsourced(amny({ unsourcedStarCheck: { result: 'unread', rating: 'D', at: '2026-12-30T00:00:00Z' } }), NOW), true, 'the older star check did not judge letters');
  const old = amny({ originalScore: null, originalRating: 'B-' });
  U.apply(old, U.decide(old, { originalScore: 'B–', normalizedScore: 65, source: 'letter-grade' }), NOW);
  assert.deepEqual([old.originalRating, U.isUnsourced(old, NOW + 864e5)], ['B-', false], 'confirmed once');
  const bright = amny({ outletId: 'musical-theatre-review', originalScore: 'A', fullText: long('Star rating: three stars ★★★☆☆') });
  const got = await readStar(bright, { id: 'x', title: 'Bright Star' }, 'x', async () => { throw new Error('403'); });
  assert.equal(got && got.normalizedScore, 60, 'the page is closed, but the stored text prints the star');
});

test('letters the critic did give stay', () => {
  for (const d of [amny({ outletId: 'ew' }), amny({ outletId: 'bobs-theater-blog' }), amny({ outletId: 'culturesauce' }), amny({ originalScoreSource: 'page-rating-vote' }), amny({ fullText: long('Grade: D') }), amny({ fullText: long('BS Rating: D') }), amny({ originalScore: 'A', fullText: long('It garners an A rating.') }), amny({ originalScore: 'B+', fullText: long('I give it a B+ grade.') })]) {
    assert.equal(U.isUnsourced(d, NOW), false, `${d.outletId} ${d.originalScoreSource}`);
  }
  const plus = U.apply(amny({ originalScore: 'B', fullText: long('Grade: B+ Read the original article') }), U.decide(amny({ originalScore: 'B', fullText: long('Grade: B+ Read the original article') }), null), NOW);
  assert.deepEqual([plus.originalScore, U.isUnsourced(plus, NOW)], ['B+', false], 'the text prints the full grade');
  const onPage = U.apply(amny(), U.decide(amny(), { originalScore: 'D', normalizedScore: 35, source: 'letter-grade' }), NOW);
  assert.deepEqual([onPage.originalScore, U.isUnsourced(onPage, NOW)], ['D', false], 'the page prints it');
});

test('"a Grade A rollercoaster" is praise, not a grade, and such a letter is not stored again', async () => {
  const { extractScore } = require('../../scripts/lib/score-extractors.js');
  assert.equal(extractScore('', long('A phenom providing Grade A rollercoaster entertainment.'), 'plays-to-see'), null);
  assert.equal(extractScore('', long('It works. GRADE: B+ BASED ON THE FILM'), 'the-artswire-weekly').originalScore, 'B+');
  assert.equal(U.isUnsourced(amny({ originalScore: 'A', fullText: long('Lance Guest is an authentic, grade A Johnny Cash.') }), NOW), true);
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const dir = mkdtempSync(`${require('node:os').tmpdir()}/letter-`);
  try {
    const { safeWriteReview } = require('../../scripts/lib/review-write-guard.js');
    const file = `${dir}/amny--matt-windman.json`;
    safeWriteReview(file, amny(), { force: true });
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual([stored.originalScore, stored.needsRescore], [null, true], 'a new false letter is refused at the door, with the score read inside its band');
    writeFileSync(file, JSON.stringify(amny()));
    safeWriteReview(file, { ...amny(), dtliThumb: 'Up' }, { force: true });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).originalScore, 'D', 'one on disk waits for the page check, which also queues its re-score');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the most doubtful star is voted on first', () => {
  const { voteOrder } = require('../../scripts/settle-star-doubts.js');
  const row = (file, over) => ({ file, doubt: U.doubt(review(over)) });
  const harmless = Array.from({ length: 50 }, (_, i) => row(`plain-${i}`, { originalScore: 60 }));
  const rows = voteOrder([{ file: 'digest-row' }], [...harmless, row('unread-pan', { originalScore: '1/5' }), row('war-horse', { originalScore: '1/5', previousLlmScore: 88, bwwScore: 9 }), { ...row('tried', { originalScore: '1/5', previousLlmScore: 99 }), openReason: 'x' }]);
  assert.deepEqual([...rows.slice(0, 3).map((r) => r.file), rows.at(-1).file], ['digest-row', 'war-horse', 'unread-pan', 'tried']);
  // The Wiz, Dec 31: a digest row due its final look stood behind 379 rows no digest names, and the run ran out of time.
  const again = voteOrder([{ file: 'the-wiz', openReason: 'page not opened', dueAgain: true }, { file: 'too-soon', openReason: 'page not opened', dueAgain: false }], harmless);
  assert.deepEqual([again[0].file, again.at(-1).file], ['the-wiz', 'too-soon']);
});
