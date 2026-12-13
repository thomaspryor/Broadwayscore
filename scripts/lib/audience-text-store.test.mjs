// BRO-9266: written audience review collection (store, Theatr comments, collector helpers).
// Fixtures copy each source's real field shapes with made-up text: real review
// text is copyrighted and stays in the private repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const store = require('./audience-text-store.js');
const { theatrTextPlan, collectTheatrText, orderForText, textBudgetMs } = require('./theatr-comments.js');
const { selectShows, oldestFirst, describeFields, collectBroadwayCom, collectShowScore, collectMezzanine, mezzanineWhere, showScoreJSON } = require('../collect-audience-text.js');

const { makeTmpDir } = require('./tmpdir-for-tests.js');

// Shapes as returned by each API (Dec 2026).
const SHOW_SCORE_ROW = {
  adjectives: 'Funny, Moving', adjectivesWithEmojis: '', comment: 'Loved the second act a lot.',
  fiveStarScore: 4.5, helpfulVotesCount: 0, id: 'survey-1', liked: true, score: 90,
  showtimeDate: '2026-12-12T21:29:40.493-05:00', url: 'https://www.show-score.com/x', verified: true,
  author: { avatarUrl: 'a', displayName: 'Jane Q', id: 7, profileUrl: 'https://p', reviewsCount: 3 },
};
const THEATR_ROW = {
  createdAt: '2026-03-12T03:26:38.000Z', deleted: 0, id: '203', rootId: '', showId: 'abc', state: false,
  status: 'active', text: 'Great cast, a bit long.', uploadedAt: '2026-03-12T03:26:38.000Z',
  userAvatar: 'https://img', userId: 'u1', userName: 'Jed', handle: '', reported: false, watchId: 'w1',
};
const BWAY_COM_REVIEW = {
  '@type': 'Review', author: { '@type': 'Person', name: 'Pat' }, datePublished: '2026-12-07 01:25:23.336110+00:00',
  name: 'Thought provoking', reviewBody: 'Smart and tense all the way.', reviewRating: { ratingValue: 4.5, bestRating: 5 },
};

test('normalizers keep text, rating, date and never an author', (t) => {
  const ss = store.normalizeShowScore(SHOW_SCORE_ROW);
  assert.deepEqual(ss, { id: 'survey-1', rating: 90, date: '2026-12-13T02:29:40.493Z', text: 'Loved the second act a lot.', title: null, tags: ['Funny', 'Moving'] });
  const th = store.normalizeTheatr(THEATR_ROW);
  assert.equal(th.rating, null);
  assert.equal(th.text, 'Great cast, a bit long.');
  const bc = store.normalizeBroadwayCom(BWAY_COM_REVIEW);
  assert.equal(bc.rating, 90);
  assert.equal(bc.title, 'Thought provoking');
  assert.equal(bc.date, '2026-12-07T01:25:23.336Z');
  const mz = store.normalizeMezzanine({ objectId: 'm1', review: 'Fun night out.', notes: 'my private diary', rating: 4, reviewIsPrivate: false, isPrivate: false, createdAt: '2026-11-01T00:00:00Z', user: { objectId: 'u9' } });
  assert.equal(mz.rating, 80);
  for (const r of [ss, th, bc, mz]) {
    const json = JSON.stringify(r);
    for (const bad of ['Jane', 'Jed', 'Pat', 'u1', 'u9', 'profile', 'avatar', 'author', 'user', 'diary']) {
      assert.ok(!json.includes(bad), `normalized row leaked "${bad}": ${json}`);
    }
  }
});

test('normalizers drop rows that are not usable reviews', (t) => {
  assert.equal(store.normalizeShowScore({ ...SHOW_SCORE_ROW, comment: '' }), null, 'rating only');
  assert.equal(store.normalizeTheatr({ ...THEATR_ROW, rootId: '9' }), null, 'reply');
  assert.equal(store.normalizeTheatr({ ...THEATR_ROW, deleted: 1 }), null, 'deleted');
  assert.equal(store.normalizeTheatr({ ...THEATR_ROW, status: 'inactive' }), null, 'inactive');
  assert.equal(store.normalizeBroadwayCom({ ...BWAY_COM_REVIEW, '@type': 'Product' }), null);
  assert.equal(store.normalizeMezzanine({ objectId: 'm2', review: 'a public line', isPrivate: true }), null, 'private entry');
  assert.equal(store.normalizeMezzanine({ objectId: 'm3', review: 'a public line', reviewIsPrivate: true }), null, 'private review');
  assert.equal(store.normalizeMezzanine({ objectId: 'm4', notes: 'only private notes here', rating: 4 }), null, 'diary notes are never stored');
});

test('JSON-LD reviews and the Show Score id are read from page HTML', (t) => {
  const html = `<script type="application/ld+json">{"@type":"Product","aggregateRating":{"ratingValue":"4.6"},"review":[${JSON.stringify(BWAY_COM_REVIEW)}]}</script>
    <script type="application/ld+json">not json</script><div show-id='11595'></div>`;
  assert.equal(store.extractJsonLdReviews(html).length, 1);
  assert.equal(store.extractShowScoreId(html), 11595);
  assert.equal(store.extractShowScoreId('<div></div>'), null);
});

test('resolveTextDir writes only to the private checkout or an explicit dir', (t) => {
  assert.equal(store.resolveTextDir({}, () => false), null);
  assert.equal(store.resolveTextDir({ AUDIENCE_TEXT_DIR: '/x' }, () => false), '/x');
  assert.equal(store.resolveTextDir({ AUDIENCE_TEXT_DISABLED: '1', AUDIENCE_TEXT_DIR: '/x' }, () => true), null);
  assert.equal(store.resolveTextDir({}, (p) => p === '/tmp/core-data-checkout/.git'), '/tmp/core-data-checkout/audience-text');
});

test('writeShowText merges, dedupes, sorts newest first and caps', (t) => {
  const dir = makeTmpDir(t, 'atext-');
  const mk = (id, d) => ({ id, rating: null, date: `2026-12-${d}T00:00:00.000Z`, text: `t${id}`, title: null });
  let r = store.writeShowText(dir, 'theatr', 'show-2026', [mk('a', '01'), mk('b', '02')], { complete: false, resumePage: 3 }, { cap: 3 });
  assert.deepEqual(r, { added: 2, total: 2 });
  r = store.writeShowText(dir, 'theatr', 'show-2026', [mk('b', '02'), mk('c', '03'), mk('d', '04')], {}, { cap: 3 });
  assert.deepEqual(r, { added: 2, total: 3 });
  const doc = store.readShowText(dir, 'theatr', 'show-2026');
  assert.deepEqual(doc.reviews.map(x => x.id), ['d', 'c', 'b']);
  assert.equal(doc.resumePage, 3, 'meta not given is kept');
  assert.throws(() => store.textFilePath(dir, 'reddit', 'x'), /unknown/);
  assert.throws(() => store.textFilePath(dir, 'theatr', '../etc'), /bad show id/);
});

// A source with `n` reviews, newest first, `size` per page.
function fakeSource(n, size) {
  const all = Array.from({ length: n }, (_, i) => ({ id: `r${i}` }));
  let calls = 0;
  return {
    get calls() { return calls; },
    fetchPage: async (p) => { calls++; return { rows: all.slice((p - 1) * size, p * size), total: n }; },
    all,
  };
}

test('collectPaged: first run walks to the end and marks complete', async (t) => {
  const src = fakeSource(23, 10);
  const res = await store.collectPaged({ fetchPage: src.fetchPage, knownIds: [], cap: 300 });
  assert.equal(res.rows.length, 23);
  assert.equal(res.complete, true);
  assert.equal(res.resumePage, null);
});

test('collectPaged: stops at the deadline and resumes from the saved page', async () => {
  const src = fakeSource(50, 10);
  let clock = 0;
  const now = () => clock;
  const first = await store.collectPaged({ fetchPage: async (p) => { clock += 1; return src.fetchPage(p); }, knownIds: [], cap: 300, deadline: 1.5, now });
  assert.equal(first.complete, false);
  assert.equal(first.rows.length, 20);
  assert.equal(first.resumePage, 3);
  // Next run: page 1 is known, so it jumps to page 3 instead of re-reading page 2.
  const pages = [];
  const second = await store.collectPaged({
    fetchPage: async (p) => { pages.push(p); return src.fetchPage(p); },
    knownIds: first.rows.map(r => r.id), storedCount: 20, complete: false, resumePage: first.resumePage, cap: 300,
  });
  assert.deepEqual(pages.slice(0, 2), [1, 3]);
  assert.equal(second.rows.length, 30);
  assert.equal(second.complete, true);
});

test('collectPaged: a complete set only reads until it meets a known review', async (t) => {
  const src = fakeSource(40, 10);
  const known = src.all.slice(5).map(r => r.id); // r0..r4 are new
  const res = await store.collectPaged({ fetchPage: src.fetchPage, knownIds: known, storedCount: 35, complete: true, cap: 300 });
  assert.deepEqual(res.rows.map(r => r.id), ['r0', 'r1', 'r2', 'r3', 'r4']);
  assert.equal(src.calls, 1);
});

test('collectPaged: stops once the cap is reached', async (t) => {
  const src = fakeSource(500, 50);
  const res = await store.collectPaged({ fetchPage: src.fetchPage, knownIds: [], cap: 120 });
  assert.ok(res.rows.length >= 120 && res.rows.length <= 150);
  assert.equal(res.complete, true);
});

test('Theatr text is never collected on a dry run or without a private dir', (t) => {
  assert.equal(theatrTextPlan({ dryRun: true, env: { AUDIENCE_TEXT_DIR: '/x' } }).collect, false);
  assert.equal(theatrTextPlan({ dryRun: false, env: {}, exists: () => false }).collect, false);
  assert.deepEqual(theatrTextPlan({ dryRun: false, env: { AUDIENCE_TEXT_DIR: '/x' } }), { collect: true, dir: '/x' });
});

test('collectTheatrText writes comments, skips replies, and survives a failing show', async (t) => {
  const dir = makeTmpDir(t, 'atext-');
  const page1 = [THEATR_ROW, { ...THEATR_ROW, id: '204', rootId: '203' }, { ...THEATR_ROW, id: '205', uploadedAt: '2026-03-01T00:00:00Z' }];
  const request = async (url, opts) => {
    assert.match(url, /comments\/query$/);
    const showId = opts.body.filters[0].value;
    if (showId === 'boom') throw new Error('socket hang up');
    const recs = opts.body.current === 1 ? page1 : [];
    return { status: 200, data: { success: true, content: { records: recs, total: 3 } } };
  };
  const logs = [];
  const sum = await collectTheatrText({
    request, authHeaders: () => ({ authorization: 'Bearer x' }), dir, sleep: async () => {}, log: (m) => logs.push(m),
    matches: [{ theatr: { id: 'boom' }, show: { id: 'bad-show' } }, { theatr: { id: 'abc' }, show: { id: 'good-show' } }],
  });
  assert.equal(sum.errors, 1);
  assert.equal(sum.shows, 1);
  const doc = store.readShowText(dir, 'theatr', 'good-show');
  assert.deepEqual(doc.reviews.map(r => r.id), ['203', '205']);
  assert.equal(doc.sourceRef, 'abc');
  assert.equal(doc.complete, true);
  assert.ok(!JSON.stringify(doc).includes('Jed'));
});

test('orderForText and selectShows put running shows first', (t) => {
  const m = [{ show: { status: 'closed' } }, { show: { status: 'previews' } }, { show: { status: 'open' } }];
  assert.deepEqual(orderForText(m).map(x => x.show.status), ['open', 'previews', 'closed']);
  const shows = [
    { id: 'old', status: 'closed', closingDate: '2020-01-01' },
    { id: 'recent', status: 'closed', closingDate: '2026-11-20' },
    { id: 'prev', status: 'previews' },
    { id: 'run', status: 'open' },
    { id: 'soon', status: 'announced' },
  ];
  const now = new Date('2026-12-13T00:00:00Z');
  assert.deepEqual(selectShows(shows, { scope: 'active', now }).map(s => s.id), ['run', 'prev', 'recent']);
  assert.equal(selectShows(shows, { scope: 'all', now }).length, 5);
  assert.deepEqual(selectShows(shows, { only: ['old'], now }).map(s => s.id), ['old']);
});

test('the Mezzanine probe reports field names and types, never values', (t) => {
  const out = describeFields([{ objectId: 'x1', notes: 'my private thoughts', rating: 4, user: { __type: 'Pointer', objectId: 'u' } }]);
  assert.deepEqual(out.notes, { type: 'string', filled: 1, maxLen: 19 });
  assert.equal(out.user.type, 'Pointer');
  assert.ok(!JSON.stringify(out).includes('private thoughts'));
  assert.ok(!JSON.stringify(out).includes('x1'));
});

// ---- Review fixes (ship-check, BRO-9266) ----

test('pages of rating-only reviews are not the end and do not count toward the cap', async (t) => {
  // 280 stored; pages 2-4 hold only rating-only reviews (rows [] but more: true); page 5 has 10 real ones.
  const known = Array.from({ length: 280 }, (_, i) => `k${i}`);
  const pagesSeen = [];
  const fetchPage = async (p) => {
    pagesSeen.push(p);
    if (p === 1) return { rows: [{ id: 'k0' }], more: true };
    if (p <= 4) return { rows: [], more: true };
    if (p === 5) return { rows: Array.from({ length: 10 }, (_, i) => ({ id: `n${i}` })), more: true };
    return { rows: [], more: false };
  };
  const res = await store.collectPaged({ fetchPage, knownIds: known, storedCount: 280, complete: false, cap: 300 });
  assert.equal(res.rows.length, 10);
  assert.ok(res.rows.every(r => !String(r.id).startsWith('__')));
  assert.deepEqual(pagesSeen, [1, 2, 3, 4, 5, 6]);
  assert.equal(res.complete, true);
});

test('a page error keeps what was collected and resumes at the failed page', async (t) => {
  const fetchPage = async (p) => {
    if (p <= 3) return { rows: [{ id: `p${p}a` }, { id: `p${p}b` }], more: true };
    throw new Error('HTTP 500');
  };
  const res = await store.collectPaged({ fetchPage, knownIds: [], cap: 300 });
  assert.equal(res.rows.length, 6);
  assert.equal(res.complete, false);
  assert.equal(res.resumePage, 4);
  assert.match(res.error.message, /500/);
  await assert.rejects(store.collectPaged({ fetchPage: async () => { throw new Error('down'); }, knownIds: [] }), /down/);
});

test('a source that ignores the page number does not loop to maxPages', async (t) => {
  let calls = 0;
  const res = await store.collectPaged({ fetchPage: async () => { calls++; return { rows: [{ id: 'a' }, { id: 'b' }], more: true }; }, knownIds: [], cap: 300 });
  assert.equal(calls, 2);
  assert.equal(res.rows.length, 2);
});

test('writeShowText clears resumePage when told null, and replace drops the old reviews', (t) => {
  const dir = makeTmpDir(t, 'atext-');
  const mk = (id) => ({ id, rating: null, date: '2026-12-01T00:00:00.000Z', text: 'x', title: null });
  store.writeShowText(dir, 'show-score', 'a-2026', [mk('1')], { complete: false, resumePage: 7, sourceRef: { url: 'old' } });
  store.writeShowText(dir, 'show-score', 'a-2026', [], { complete: true, resumePage: null });
  assert.equal(store.readShowText(dir, 'show-score', 'a-2026').resumePage, null);
  assert.deepEqual(store.readShowText(dir, 'show-score', 'a-2026').sourceRef, { url: 'old' }, 'missing key keeps stored value');
  store.writeShowText(dir, 'show-score', 'a-2026', [mk('2')], { sourceRef: { url: 'new' } }, { replace: true });
  assert.deepEqual(store.readShowText(dir, 'show-score', 'a-2026').reviews.map(r => r.id), ['2']);
  assert.equal(store.readShowText(null, 'show-score', 'a-2026'), null, 'dry run without a dir reads nothing');
});

test('Theatr: a 200 without a records array is an error, and the budget leaves room for the token save', async (t) => {
  const dir = makeTmpDir(t, 'atext-');
  const sum = await collectTheatrText({
    request: async () => ({ status: 200, data: { success: false, message: 'expired' } }),
    authHeaders: () => ({}), dir, sleep: async () => {}, log: () => {},
    matches: [{ theatr: { id: 'abc' }, show: { id: 'x-2026' } }],
  });
  assert.equal(sum.errors, 1);
  assert.equal(store.readShowText(dir, 'theatr', 'x-2026'), null, 'nothing written, so it is not marked complete');
  const t0 = 1_000_000;
  assert.equal(textBudgetMs(t0, t0 + 60_000), 8 * 60_000);
  assert.equal(textBudgetMs(t0, t0 + 30 * 60_000), 3 * 60_000);
  assert.equal(textBudgetMs(t0, t0 + 40 * 60_000), 0);
  const none = await collectTheatrText({ request: async () => { throw new Error('should not run'); }, authHeaders: () => ({}), dir, budgetMs: 0, matches: [{ theatr: { id: 'a' }, show: { id: 'y-2026' } }] });
  assert.equal(none.stoppedForTime, true);
  assert.equal(none.shows, 0);
});

test('least recently collected shows go first, so a budget stop rotates', (t) => {
  const at = { a: '2026-12-01', b: null, c: '2026-11-01' };
  assert.deepEqual(oldestFirst(['a', 'b', 'c'], (x) => at[x]), ['b', 'c', 'a']);
  const dir = makeTmpDir(t, 'atext-');
  store.writeShowText(dir, 'theatr', 'old-2026', [], {}, { now: new Date('2026-11-01T00:00:00Z') });
  store.writeShowText(dir, 'theatr', 'new-2026', [], {}, { now: new Date('2026-12-01T00:00:00Z') });
  const m = [
    { show: { id: 'new-2026', status: 'open' } }, { show: { id: 'never-2026', status: 'open' } },
    { show: { id: 'old-2026', status: 'open' } }, { show: { id: 'closed-2020', status: 'closed' } },
  ];
  assert.deepEqual(orderForText(m, dir).map(x => x.show.id), ['never-2026', 'old-2026', 'new-2026', 'closed-2020']);
});

test('Broadway.com: a blocked page is an error, a changed URL starts fresh, blank ratings stay null', async (t) => {
  const dir = makeTmpDir(t, 'atext-');
  const ctx = (html, url = 'https://www.broadway.com/shows/x/') => ({ dir, cap: 300, dryRun: false, fetchPage: async () => html, buzz: { 'x-2026': { sources: { broadwayCom: { url, reviewCount: 5 } } } } });
  const show = { id: 'x-2026' };
  await assert.rejects(collectBroadwayCom(show, ctx('<html><title>Client Challenge</title></html>')), /no review data/);
  assert.deepEqual(await collectBroadwayCom(show, ctx('<html>' + 'x'.repeat(20000) + '</html>')), { skipped: 'no reviews in the page data' });
  const page = (r) => `<script type="application/ld+json">{"@type":"Product","aggregateRating":{"ratingValue":"4","ratingCount":"5"},"review":[${JSON.stringify(r)}]}</script>`;
  const r1 = await collectBroadwayCom(show, ctx(page(BWAY_COM_REVIEW)));
  assert.equal(r1.added, 1);
  const r2 = await collectBroadwayCom(show, ctx(page({ ...BWAY_COM_REVIEW, name: 'Other show', reviewRating: { ratingValue: '' } }), 'https://www.broadway.com/shows/y/'));
  const doc = store.readShowText(dir, 'broadway-com', 'x-2026');
  assert.equal(r2.total, 1, 'old production reviews dropped');
  assert.equal(doc.reviews[0].rating, null);
  assert.equal(store.normalizeMezzanine({ objectId: 'm', review: 'fine night', rating: 0 }).rating, null, '0 = not rated');
  assert.equal(store.normalizeMezzanine({ objectId: 'm', review: 'fine night', rating: true }).rating, null);
});

test('Mezzanine: queries only public reviews and stores the review field only', async (t) => {
  const dir = makeTmpDir(t, 'atext-');
  const w = mezzanineWhere(['p1', 'p2']);
  assert.deepEqual(w.review, { $exists: true });
  assert.deepEqual(w.reviewIsPrivate, { $ne: true });
  assert.deepEqual(w.isPrivate, { $ne: true });
  assert.equal(w.production.$in.length, 2);
  const queries = [];
  const ctx = {
    dir, cap: 300, dryRun: false,
    buzz: { 'z-2026': { sources: { mezzanine: { prodIds: ['p1'] } } } },
    queryParse: async (cls, body) => {
      queries.push(body);
      if (body.skip > 0) return { results: [] };
      return { results: [
        { objectId: 'a', review: 'Great dancing all night.', notes: 'private diary text', rating: 4.5, createdAt: '2026-12-01T00:00:00Z' },
        { objectId: 'b', review: 'Hidden one.', reviewIsPrivate: true, rating: 2 },
      ] };
    },
  };
  const r = await collectMezzanine({ id: 'z-2026' }, ctx);
  assert.equal(r.added, 1);
  const doc = store.readShowText(dir, 'mezzanine', 'z-2026');
  assert.equal(doc.reviews[0].rating, 90);
  assert.ok(!JSON.stringify(doc).includes('private diary'));
  assert.equal(queries[0].where.review.$exists, true);
  assert.equal(queries[0].skip, 0);
  assert.equal(queries[0].order, '-createdAt');
  assert.ok(!queries[0].keys.split(',').includes('notes'), 'never requests the private notes field');
  assert.ok(queries[0].keys.split(',').includes('review'));
});

test('Mezzanine: a finished walk drops reviews that were deleted or made private', async (t) => {
  const dir = makeTmpDir(t, 'atext-');
  let rows = [
    { objectId: 'a', review: 'Great dancing all night.', rating: 4, createdAt: '2026-12-02T00:00:00Z' },
    { objectId: 'b', review: 'Lovely score, slow start.', rating: 3, createdAt: '2026-12-01T00:00:00Z' },
  ];
  const ctx = {
    dir, cap: 300, dryRun: false,
    buzz: { 'z-2026': { sources: { mezzanine: { prodIds: ['p1'] } } } },
    queryParse: async (cls, body) => ({ results: body.skip > 0 ? [] : rows }),
  };
  await collectMezzanine({ id: 'z-2026' }, ctx);
  assert.equal(store.readShowText(dir, 'mezzanine', 'z-2026').count, 2);
  // Member makes review b private; a new review c arrives.
  rows = [{ objectId: 'c', review: 'Best night out this year.', rating: 5, createdAt: '2026-12-03T00:00:00Z' }, rows[0]];
  const r = await collectMezzanine({ id: 'z-2026' }, ctx);
  const doc = store.readShowText(dir, 'mezzanine', 'z-2026');
  assert.deepEqual(doc.reviews.map(x => x.id).sort(), ['a', 'c']);
  assert.equal(r.added, 1);
  assert.equal(r.removed, 1);
});

test('Mezzanine: a walk cut short by an error keeps what is stored', async (t) => {
  const dir = makeTmpDir(t, 'atext-');
  const page1 = Array.from({ length: 100 }, (_, i) => ({ objectId: `r${i}`, review: `Review number ${i} text.`, rating: 4, createdAt: '2026-12-01T00:00:00Z' }));
  let fail = false;
  const ctx = {
    dir, cap: 300, dryRun: false,
    buzz: { 'z-2026': { sources: { mezzanine: { prodIds: ['p1'] } } } },
    queryParse: async (cls, body) => {
      if (body.skip === 0) return { results: fail ? page1.slice(0, 10) : page1 };
      if (fail) throw new Error('network');
      return { results: body.skip === 100 ? [{ objectId: 'old', review: 'An older review here.', rating: 2 }] : [] };
    },
  };
  await collectMezzanine({ id: 'z-2026' }, ctx);
  assert.equal(store.readShowText(dir, 'mezzanine', 'z-2026').count, 101);
  fail = true;
  await collectMezzanine({ id: 'z-2026' }, ctx);
  assert.equal(store.readShowText(dir, 'mezzanine', 'z-2026').count, 101, 'partial walk must not delete');
});

test('Show Score: 204 (no reviews yet) is an empty page, not a trip through the paid chain', async () => {
  let fellBack = 0;
  const fallback = async () => { fellBack++; return { reviews: [{ id: 'x' }] }; };
  assert.deepEqual(await showScoreJSON('u', { get: async () => ({ status: 204, body: '' }), fallback }), { reviews: [], totalCount: 0, noContent: true });
  assert.deepEqual(await showScoreJSON('u', { get: async () => ({ status: 200, body: '{"reviews":[],"totalCount":3}' }), fallback }), { reviews: [], totalCount: 3 });
  assert.equal(fellBack, 0);
  await showScoreJSON('u', { get: async () => ({ status: 403, body: 'blocked' }), fallback });
  await showScoreJSON('u', { get: async () => { throw new Error('tls'); }, fallback });
  await showScoreJSON('u', { get: async () => ({ status: 200, body: '<html>' }), fallback });
  assert.equal(fellBack, 3);
});

test('Show Score: a 204 mid-walk keeps the resume point instead of marking the show complete', async (t) => {
  const dir = makeTmpDir(t, 'atext-');
  const url = 'https://www.show-score.com/broadway-shows/x';
  store.writeShowText(dir, 'show-score', 'x-2026', [], { sourceRef: { url, showId: 9 } });
  const page1 = Array.from({ length: 50 }, (_, i) => ({ ...SHOW_SCORE_ROW, id: `s${i}` }));
  const ctx = {
    dir, cap: 300, dryRun: false, deadline: Infinity,
    showScoreUrls: { 'x-2026': url },
    showScoreJSON: async (api) => (/page=1&/.test(api) ? { reviews: page1, totalCount: 500 } : { reviews: [], totalCount: 0, noContent: true }),
  };
  const r = await collectShowScore({ id: 'x-2026' }, ctx);
  const doc = store.readShowText(dir, 'show-score', 'x-2026');
  assert.equal(doc.count, 50);
  assert.equal(doc.complete, false);
  assert.equal(doc.resumePage, 2);
  assert.match(r.warning, /204 mid-walk/);
});
