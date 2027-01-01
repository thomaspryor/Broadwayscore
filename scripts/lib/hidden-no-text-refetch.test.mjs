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
const get = async (dir, html, via = 'live') => (await C.fetchTexts(bare(dir), { dir, getPage: async () => ({ html, via }) })).kinds;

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
  const moved = read(dir, `${TOUR.id}/loureviews--jo-bloggs.json`);
  assert.equal(moved.wrongProduction, false);
  assert.equal(explainExclusion(moved, TOUR), null, 'it counts there');
  assert.notEqual(moved.contentTier, 'invalid');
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
  assert.deepEqualX;
  const slow = corpus(review());
  assert.deepEqual((await C.fetchTexts(bare(slow), { dir: slow, getPage: () => new Promise(() => {}), pageMs: 5 })).kinds, { 'no-page': 1 });
});

test('another critic, a thin archive copy and a round-up are not stored; an unnamed critic is no reason to refuse', async () => {
  const by = (name) => GOOD.replace('</head>', `<meta name="author" content="${name}"><script type="application/ld+json">{"@type":"Review","author":{"@type":"Person","name":"${name}"}}</script></head>`);
  const kinds = async (over, html, via) => { const dir = corpus(review(over)); const k = await get(dir, html, via); return [Object.keys(k)[0], !!read(dir).fullText]; };
  assert.deepEqual(await kinds({}, by('Pat Hale')), ['another-critic', false]);
  assert.deepEqual(await kinds({}, by('Jo Bloggs')), ['ok', true]);
  assert.deepEqual(await kinds({ criticName: 'Unknown' }, by('Pat Hale')), ['ok', true]);
  for (const [stored, printed] of [['Liam Odell', 'Liam O’Dell'], ['Lee Lenker', 'Maureen Lee Lenker'], ['LouReviews', 'Pat Hale'], ['LouReviews North West', 'Pat Hale']]) {
    assert.deepEqual(await kinds({ criticName: stored }, by(printed)), ['ok', true], stored);
  }
  for (const [stored, printed] of [['Ian Ross', 'Brian Ross'], ['Lou', 'Pat Hale']]) assert.deepEqual(await kinds({ criticName: stored }, by(printed)), ['another-critic', false], stored);
  const short = page(Array.from({ length: 5 }, () => `<p>${PARA}</p>`).join(''));
  assert.deepEqual([await kinds({}, short, 'archive'), await kinds({}, short, 'live'), await kinds({}, GOOD, 'archive')], [['thin-archive-copy', false], ['ok', true], ['ok', true]]);
  assert.deepEqual(await kinds({ url: 'https://playbill.com/article/glass-harbour-reviews-what-do-critics-think' }, GOOD), ['round-up', false]);
});

test('an undated review stays undated, so it still needs the stricter proof', async () => {
  const dir = corpus(review({ publishDate: null }));
  await get(dir, GOOD);
  assert.ok(read(dir).fullText);
  assert.equal(read(dir).publishDate, null);
});

// BRO-9312: the page's date used to be dropped here, and 849 of 1,277 downloaded reviews stayed undated for good.
test('an undated review gets its own page\'s date once the vote has placed it, unless that date does not fit the run', async () => {
  const placed = async (html, change = {}, verdictFor = 'Palace Theatre, Manchester', via = 'live', shows = SHOWS) => {
    const dir = corpus(review({ publishDate: null, wrongProductionReason: 'Date guard: review is 3800d after close' }));
    await get(dir, html, via);
    fs.writeFileSync(path.join(dir, REL), JSON.stringify({ ...read(dir), ...change }));
    const voters = ['openai', 'gemini', 'claude'].map((model) => ({ model, ask: async (prompt) => JSON.stringify({ verdict: prompt.split('\n').find((l) => l.includes(verdictFor))[0] }) }));
    const { results } = await C.settle(C.collectRows(shows, dir, { now: NOW }).rows, { shows, dir, voters, castVote: require('./model-vote.js').castVote, apply: true });
    const host = verdictFor === 'Palace Theatre, Manchester' ? TOUR : LONDON;
    assert.match(results[0].action, host === TOUR ? /^move -> / : /^back on its own page/);
    const d = read(dir, `${host.id}/loureviews--jo-bloggs.json`);
    assert.equal(explainExclusion(d, host), null, 'it counts there');
    return [d.publishDate, d.dateSource];
  };
  const on = (day) => GOOD.replace('2026-04-01T', `${day}T`);
  assert.deepEqual(await placed(GOOD), ['2026-04-01', 'html-page']);
  assert.deepEqual(await placed(GOOD, {}, undefined, 'archive'), ['2026-04-01', 'html-archive']);
  assert.deepEqual(await placed(on('2014-11-02'), {}, 'Harold Pinter Theatre'), ['2014-11-02', 'html-page']);
  assert.equal((await placed(on('2019-02-03')))[0], null, 'a page re-dated or about an earlier staging');
  assert.equal((await placed(GOOD, { url: 'https://loureviews.example/right-address/' }))[0], null, 'the address the date was read from was corrected');
  assert.equal((await placed(GOOD, { textFetchedAt: '2026-12-31T00:00:00.000Z' }))[0], null, 'the text was replaced since');
  const printed = GOOD.replace(/<meta[^>]*>/, '').replace('<article>', '<article><p class="post-date">1 April 2026</p>');
  assert.equal((await placed(printed))[0], null, 'a date only printed on the page is left to the backfill, which asks the site');
  const openEnded = [{ ...LONDON, closingDate: null }, TOUR];
  assert.equal((await placed(on('2019-02-03'), {}, 'Harold Pinter Theatre', 'live', openEnded))[0], null, 'years after a closed run with no closing date');
  assert.equal((await placed(on('2014-11-02'), {}, 'Harold Pinter Theatre', 'live', openEnded))[0], '2014-11-02');
});

test('an address corrected during the download keeps nothing of the old page, and a dead page is given up after three tries', async () => {
  const dir = corpus(review());
  const fixed = { ...review(), url: 'https://loureviews.example/right-address/' };
  const r = await C.fetchTexts(bare(dir), { dir, getPage: async () => { fs.writeFileSync(path.join(dir, REL), JSON.stringify(fixed)); return { html: GOOD, via: 'live' }; } });
  assert.deepEqual([r.kinds, read(dir)], [{ 'changed-meanwhile': 1 }, fixed]);
  const dead = corpus(review());
  for (let i = 1; i <= 3; i++) {
    await C.fetchTexts(bare(dead, NOW + i * 20 * 864e5), { dir: dead, getPage: async () => null });
    assert.equal(read(dead)[R.FETCH_STAMP].tries, i);
  }
  assert.equal(bare(dead, NOW + 900 * 864e5).length, 0);
});

test('a result that cannot be saved is a problem, not a success', async () => {
  const dir = corpus(review());
  const nodeFs = require('node:fs');
  const real = { w: nodeFs.writeFileSync, r: nodeFs.renameSync };
  nodeFs.writeFileSync = nodeFs.renameSync = () => { throw new Error('disk full'); };
  try {
    assert.equal((await C.fetchTexts(bare(dir), { dir, getPage: async () => ({ html: GOOD, via: 'live' }) })).problems, 1);
  } finally { nodeFs.writeFileSync = real.w; nodeFs.renameSync = real.r; }
});

test('only reviews with an address and hidden as another run are downloaded, and the stamp survives a stale push', () => {
  const n = (over) => bare(corpus(review(over))).length;
  assert.deepEqual([n({ url: null }), n({ wrongProduction: false }), n({ wrongShow: true }), n({ fullText: `${PARA} `.repeat(6) })], [0, 0, 0, 0]);
  const stamped = { ...review(), [R.FETCH_STAMP]: { at: new Date(NOW).toISOString(), url: 'x', result: 'no-page' } };
  const stale = review();
  reconcileProtectedFields(stale, stamped, null);
  assert.deepEqual(stale[R.FETCH_STAMP], stamped[R.FETCH_STAMP]);
});
