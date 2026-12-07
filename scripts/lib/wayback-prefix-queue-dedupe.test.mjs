// BRO-8866 class guards: one queue file per PREFIX (review queries and their reviews merge into it), over-broad prefixes are refused,
// migration is lossless, the lane drains the most-unblocking query first.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const WQ = require('./wayback-query-plan.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const tmp = () => makeTmpDir(after, 'wq-dedupe-');
const Q = (url, extra = {}) => 'https://web.archive.org/cdx/search/cdx?' + new URLSearchParams({ url, matchType: 'prefix', collapse: 'urlkey', fl: 'original,timestamp,statuscode', limit: '100', ...extra }).toString();
const narrow = Q('variety.com/2001/legit/news/a-christmas-carol', { from: '2001', to: '2003' });
const hostWide = Q('broadwayworld.com/', { from: '20060101', to: '20060301', filter: 'original:.*three.*' });
const section2m = Q('theguardian.com/stage/', { from: '20060320', to: '20060520', filter: 'original:.*three.*' });
const yearA = Q('newyorktheater.me/2016/', { from: '20161004', to: '20170117', filter: 'original:.*sweat.*', limit: '2' });
const yearB = Q('newyorktheater.me/2016/', { from: '20160301', to: '20160601', filter: 'original:.*hamlet.*', limit: '2' });
const section2y = Q('billboard.com/culture/', { from: '20060101', to: '20081231', filter: 'original:.*three.*' });

test('duplicate enqueue makes one file and merges the waiting reviews', () => {
  const dir = tmp();
  assert.equal(WQ.enqueuePrefix(narrow, { showId: 'a-2001', outletId: 'variety' }, { dir }), true);
  assert.equal(WQ.enqueuePrefix(narrow, { showId: 'b-2001', outletId: 'variety' }, { dir }), false);
  assert.equal(WQ.enqueuePrefix(narrow, { showId: 'b-2001', outletId: 'variety' }, { dir }), false); // same review twice: no growth
  const q = WQ.listQueue({ dir });
  assert.equal(q.length, 1);
  assert.deepEqual(WQ.waitingOf(q[0]).map((r) => r.showId), ['a-2001', 'b-2001']);
});

test('over-broad prefixes are refused; narrow ones are not', () => {
  assert.equal(WQ.isOverBroadPrefix(hostWide), true);
  assert.equal(WQ.isOverBroadPrefix(section2y), true);
  assert.equal(WQ.isOverBroadPrefix(section2m), true); // section-wide even for a 2-month window: CDX walks the whole section
  assert.equal(WQ.isOverBroadPrefix(yearA), false); // a year segment narrows the walk
  assert.equal(WQ.isOverBroadPrefix(narrow), false);
  assert.equal(WQ.isOverBroadPrefix(Q('nytimes.com/2010/05/', { from: '2010', to: '2011' })), false);
  assert.equal(WQ.isOverBroadPrefix('https://web.archive.org/cdx/search/cdx?url=x.com%2Fa'), false); // not a prefix query
});

test('planReview marks over-broad as notApplicable, never pending (so nothing queues and closure is not blocked)', () => {
  const plan = WQ.planReview({ prefixQueries: [hostWide, narrow], priorCandidates: [], hosts: new Set(), refused: new Set(), cacheRead: () => null });
  assert.deepEqual(plan.notApplicable, [hostWide]);
  assert.deepEqual(plan.pending, [narrow]);
});

test('migration: lossless for narrow queries, drops over-broad and cached, idempotent', () => {
  const dir = tmp();
  const put = (q, o) => { const p = path.join(dir, 'queue', `${require('crypto').createHash('sha1').update(q).digest('hex').slice(0, 20)}.json`); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify({ q, host: WQ.queryHost(q), queuedAt: 1, attempts: 0, ...o })); };
  put(narrow, { showId: 'a-2001', outletId: 'variety' });
  put(hostWide, { showId: 'c-2006', outletId: 'bww' });
  put(yearA, { showId: 'd-2016', outletId: 'nyt-me' });
  WQ.writePrefixCache(yearA, { status: 'ok', body: '' }, { dir });
  const dry = WQ.migrateQueue({ dir, dryRun: true });
  assert.equal(WQ.listQueue({ dir }).length, 3); // dry run changes nothing
  const st = WQ.migrateQueue({ dir });
  assert.deepEqual([st.files, st.groups, st.droppedOverBroad, st.droppedCached], [3, 1, 1, 1]);
  assert.deepEqual(dry, st);
  const q = WQ.listQueue({ dir });
  assert.equal(q.length, 1);
  assert.deepEqual(WQ.waitingOf(q[0]), [{ showId: 'a-2001', outletId: 'variety' }]);
  assert.deepEqual(WQ.migrateQueue({ dir }).droppedOverBroad, 0);
});

test('lane drains the query with the most waiting reviews first and counts unblocked reviews', async () => {
  const dir = tmp();
  const one = Q('variety.com/2001/legit/news/solo', { from: '2001', to: '2003' });
  const many = Q('variety.com/2002/legit/news/popular', { from: '2002', to: '2004' });
  WQ.enqueuePrefix(one, { showId: 's1', outletId: 'v' }, { dir, now: 1 });
  for (const s of ['p1', 'p2', 'p3']) WQ.enqueuePrefix(many, { showId: s, outletId: 'v' }, { dir, now: 2 });
  const order = [];
  const stats = await WQ.drainPrefixQueue({ dir, hostConcurrency: 1, fetchText: async (q) => { order.push(q); return ''; }, env: {} });
  assert.deepEqual(order, [many, one]);
  assert.equal(stats.ok, 2); assert.equal(stats.unblocked, 4); assert.equal(stats.left, 0);
});

test('same prefix, different review windows and filters: ONE file, one merged query, each member answered as its own query', async () => {
  const dir = tmp();
  WQ.enqueuePrefix(yearA, { showId: 'sweat-2017', outletId: 'nyt-me' }, { dir });
  WQ.enqueuePrefix(yearB, { showId: 'hamlet-2016', outletId: 'nyt-me' }, { dir });
  const q = WQ.listQueue({ dir });
  assert.equal(q.length, 1);
  assert.equal(WQ.waitingOf(q[0]).length, 2);
  const asked = [];
  const body = 'http://newyorktheater.me/2016/11/03/sweat-review/ 20161106143500 301\nhttp://newyorktheater.me/2016/04/hamlet/ 20160410000000 200\nhttp://newyorktheater.me/2016/12/hamlet-late/ 20161210000000 200';
  const stats = await WQ.drainPrefixQueue({ dir, hostConcurrency: 1, fetchText: async (u) => { asked.push(u); return body; }, env: {} });
  assert.equal(asked.length, 1);
  const p = new URL(asked[0]).searchParams;
  assert.equal(p.get('from'), '20160301'); assert.equal(p.get('to'), '20170117'); assert.equal(p.get('filter'), 'original:.*(sweat|hamlet).*');
  assert.match(WQ.readPrefixCache(yearA, { dir }).body, /sweat-review/);
  assert.doesNotMatch(WQ.readPrefixCache(yearA, { dir }).body, /hamlet/);
  assert.equal(WQ.readPrefixCache(yearB, { dir }).body, 'http://newyorktheater.me/2016/04/hamlet/ 20160410000000 200'); // hamlet-late is outside its window
  assert.equal(stats.unblocked, 2); assert.equal(stats.left, 0);
});

test('a merged answer that hits its limit answers only members with rows; the rest are asked one by one', async () => {
  const dir = tmp();
  WQ.enqueuePrefix(yearA, { showId: 'sweat-2017', outletId: 'nyt-me' }, { dir });
  WQ.enqueuePrefix(yearB, { showId: 'hamlet-2016', outletId: 'nyt-me' }, { dir });
  const full = 'http://newyorktheater.me/2016/11/sweat-a/ 20161106143500 200\nhttp://newyorktheater.me/2016/11/sweat-b/ 20161107143500 200\nhttp://newyorktheater.me/2016/11/sweat-c/ 20161108143500 200\nhttp://newyorktheater.me/2016/11/sweat-d/ 20161109143500 200';
  const asked = [];
  await WQ.drainPrefixQueue({ dir, hostConcurrency: 1, fetchText: async (u) => { asked.push(u); return asked.length === 1 ? full : ''; }, env: {} });
  assert.equal(asked.length, 2);
  assert.equal(asked[1], yearB); // the split member, asked with its own query
  assert.ok(WQ.readPrefixCache(yearA, { dir }));
  assert.equal(WQ.readPrefixCache(yearB, { dir }).body, '');
  assert.equal(WQ.listQueue({ dir }).length, 0);
});

test('migration folds per-review files of one prefix into one file without losing a review', () => {
  const dir = tmp();
  const put = (q, o) => { const p = path.join(dir, 'queue', `${require('crypto').createHash('sha1').update(q + JSON.stringify(o)).digest('hex').slice(0, 20)}.json`); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify({ q, host: WQ.queryHost(q), queuedAt: 1, attempts: 0, ...o })); };
  put(yearA, { showId: 'sweat-2017', outletId: 'nyt-me', attempts: 2 });
  put(yearA, { showId: 'sweat-2017', outletId: 'nyt-me2' });
  put(yearB, { showId: 'hamlet-2016', outletId: 'nyt-me' });
  const st = WQ.migrateQueue({ dir });
  assert.equal(st.groups, 1); assert.equal(st.memberQueries, 2); assert.equal(st.waitingReviews, 3);
  const q = WQ.listQueue({ dir });
  assert.equal(q.length, 1);
  assert.equal(q[0].attempts, 0);
  assert.deepEqual(WQ.waitingOf(q[0]).map((r) => r.outletId).sort(), ['nyt-me', 'nyt-me', 'nyt-me2']);
  assert.deepEqual(WQ.migrateQueue({ dir }).groups, 1); // idempotent
  assert.equal(WQ.listQueue({ dir }).length, 1);
});
