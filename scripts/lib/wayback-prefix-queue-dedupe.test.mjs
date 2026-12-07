// BRO-8866 class guards: one queue file per query (reviews merge into it), over-broad prefixes are refused,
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
  assert.equal(WQ.isOverBroadPrefix(section2m), false);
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
  put(section2m, { showId: 'd-2006', outletId: 'guardian' });
  WQ.writePrefixCache(section2m, { status: 'ok', body: '' }, { dir });
  const dry = WQ.migrateQueue({ dir, dryRun: true });
  assert.equal(WQ.listQueue({ dir }).length, 3); // dry run changes nothing
  const st = WQ.migrateQueue({ dir });
  assert.deepEqual([st.files, st.kept, st.droppedOverBroad, st.droppedCached], [3, 1, 1, 1]);
  assert.deepEqual(dry, st);
  const q = WQ.listQueue({ dir });
  assert.equal(q.length, 1);
  assert.deepEqual(q[0].waiting, [{ showId: 'a-2001', outletId: 'variety' }]);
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
