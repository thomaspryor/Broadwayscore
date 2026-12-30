// BRO-10339: a review hidden as another production before its article was downloaded was never downloaded after (the
// collector skips hidden files), so the vote that brings reviews back had nothing to read. These tests run the settler's
// own download step on files on disk: the article is stored, the review stays hidden, and the vote can then move it.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const LONDON = { id: 'glass-harbour-west-end-2014', title: 'Glass Harbour', category: 'west-end', venue: 'Harold Pinter Theatre', openingDate: '2014-10-28', closingDate: '2015-10-24', status: 'closed' };
const TOUR = { id: 'glass-harbour-uk-tour-regional-2025', title: 'Glass Harbour', category: 'regional', venue: 'Palace Theatre, Manchester (UK Tour)', openingDate: '2025-09-20', closingDate: '2026-05-30', status: 'closed' };
const SHOWS = [LONDON, TOUR];
process.on('exit', require('./shows-json-fixture.js').useShowsFixture(SHOWS));
const C = require('../settle-hidden-sibling-reviews.js');
const R = require('./hidden-sibling-refile.js');
const { explainExclusion } = require('./review-guards.js');
const { reconcileProtectedFields } = require('./restore-protected-fields.js');

const NOW = Date.now();
const REL = `${LONDON.id}/loureviews--jo-bloggs.json`;
const PARA = 'Glass Harbour arrives at the Palace Theatre on its UK tour with a warm and assured company, and the band plays with real bite from the first number.';
const page = (body, date = '') => `<html><head><title>Review</title>${date}</head><body><nav>${'menu '.repeat(120)}</nav><article>${body}</article></body></html>`;
const GOOD = page(Array.from({ length: 9 }, (_, i) => `<p>${PARA} That is note ${i}, and it matters to the story.</p>`).join(''), '<meta property="article:published_time" content="2026-04-01T10:00:00Z">');
const review = (over = {}) => ({
  showId: LONDON.id, outletId: 'loureviews', outlet: 'LouReviews', criticName: 'Jo Bloggs', publishDate: '2026-04-01',
  url: 'https://loureviews.example/glass-harbour-manchester/', source: 'manual', fullText: null, contentTier: 'invalid',
  incompleteReason: 'wrong_content',
  wrongProduction: true, wrongProductionReason: 'Date guard: review 2026-04-01 is 3800d after close', ...over,
});
function corpus(d) {
  const dir = makeTmpDir(after, 'refetch-');
  fs.mkdirSync(path.join(dir, LONDON.id));
  fs.writeFileSync(path.join(dir, REL), JSON.stringify(d));
  return dir;
}
const read = (dir, rel = REL) => JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
const bare = (dir, now = NOW) => C.collectRows(SHOWS, dir, { now, textless: true }).rows;
const waiting = (dir) => C.collectRows(SHOWS, dir, { now: NOW }).rows;
const get = (dir, html) => C.fetchTexts(bare(dir), { dir, getHtml: async () => html, apply: true });

test('the article is stored, the review stays hidden, and the vote then moves it to the run it is about', async () => {
  const dir = corpus(review());
  assert.equal(waiting(dir).length, 0, 'nothing to read yet');
  assert.deepEqual(await get(dir, GOOD), { ok: 1 });
  const d = read(dir);
  assert.ok(d.fullText.length > 600 && d.fullText.includes('note 8'));
  assert.equal(d.wrongProduction, true);
  assert.equal(explainExclusion(d, LONDON), 'wrongProduction');
  assert.equal(d.incompleteReason, null);
  assert.equal(bare(dir).length, 0, 'not downloaded twice');
  const voters = ['openai', 'gemini'].map((model) => ({ model, ask: async (prompt) => JSON.stringify({ verdict: prompt.split('\n').find((l) => l.includes('Palace Theatre, Manchester'))[0] }) }));
  const { results } = await C.settle(waiting(dir), { shows: SHOWS, dir, voters, castVote: require('./model-vote.js').castVote, apply: true });
  assert.equal(results[0].action, `move -> ${TOUR.id}`);
  assert.equal(read(dir, `${TOUR.id}/loureviews--jo-bloggs.json`).wrongProduction, false);
});

test('a page with no review on it stores nothing and is left alone for a while', async () => {
  for (const [html, why, days] of [
    [null, 'no-page', 14], [page('<p>Subscribe to read.</p>'), 'no-article', 60],
    [GOOD.replaceAll('Glass Harbour', 'Some Other Play'), 'never-names-the-show', 60],
  ]) {
    const dir = corpus(review());
    assert.deepEqual(await get(dir, html), { [why]: 1 });
    const d = read(dir);
    assert.deepEqual([d.fullText, d.incompleteReason, d[R.FETCH_STAMP].result], [null, 'wrong_content', why]);
    assert.deepEqual([bare(dir, NOW + (days - 1) * 864e5).length, bare(dir, NOW + (days + 1) * 864e5).length], [0, 1], why);
    fs.writeFileSync(path.join(dir, REL), JSON.stringify({ ...d, url: 'https://loureviews.example/right-address/' }));
    assert.equal(bare(dir).length, 1, 'a corrected address is tried at once');
  }
});

test('a page that throws or never answers does not stop the others', async () => {
  const dir = corpus(review());
  assert.deepEqual(await C.fetchTexts(bare(dir), { dir, getHtml: async () => { throw new Error('refused'); }, apply: true }), { 'no-page': 1 });
  const slow = corpus(review());
  assert.deepEqual(await C.fetchTexts(bare(slow), { dir: slow, getHtml: () => new Promise(() => {}), pageMs: 5, apply: true }), { 'no-page': 1 });
});

test('an undated review takes the date its page states; a stored date is kept', async () => {
  const undated = corpus(review({ publishDate: null }));
  await get(undated, GOOD);
  assert.equal(read(undated).publishDate, '2026-04-01');
  const dated = corpus(review({ publishDate: '2026-03-30' }));
  await get(dated, GOOD);
  assert.equal(read(dated).publishDate, '2026-03-30');
});

test('only reviews with an address and hidden as another run are downloaded, and the stamp survives a stale push', () => {
  const n = (over) => bare(corpus(review(over))).length;
  assert.deepEqual([n({ url: null }), n({ wrongProduction: false }), n({ wrongShow: true }), n({ fullText: `${PARA} `.repeat(6) })], [0, 0, 0, 0]);
  const stamped = { ...review(), [R.FETCH_STAMP]: { at: new Date(NOW).toISOString(), url: 'x', result: 'no-page' } };
  const stale = review();
  reconcileProtectedFields(stale, stamped, null);
  assert.deepEqual(stale[R.FETCH_STAMP], stamped[R.FETCH_STAMP]);
});
