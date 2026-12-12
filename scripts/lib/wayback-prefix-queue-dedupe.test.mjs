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

const yearC = Q('newyorktheater.me/2016/', { from: '20161004', to: '20170117', filter: 'original:.*lazarus.*', limit: '2' }); // yearA's window

test('same prefix: ONE file; same window -> one merged call answering each member as its own query; other window -> its own call', async () => {
  const dir = tmp();
  WQ.enqueuePrefix(yearA, { showId: 'sweat-2017', outletId: 'nyt-me' }, { dir });
  WQ.enqueuePrefix(yearB, { showId: 'hamlet-2016', outletId: 'nyt-me' }, { dir });
  WQ.enqueuePrefix(yearC, { showId: 'lazarus-2016', outletId: 'nyt-me' }, { dir });
  const q = WQ.listQueue({ dir });
  assert.equal(q.length, 1);
  assert.equal(WQ.waitingOf(q[0]).length, 3);
  assert.equal(q[0].q, yearA); // the file's q is a real member query (an older lane reading q stays correct)
  const asked = [];
  const body = 'http://newyorktheater.me/2016/11/03/sweat-review/ 20161106143500 301\nhttp://newyorktheater.me/2016/12/lazarus/ 20161210000000 200';
  const stats = await WQ.drainPrefixQueue({ dir, hostConcurrency: 1, fetchText: async (u) => { asked.push(u); return u === yearB ? 'http://newyorktheater.me/2016/04/hamlet/ 20160410000000 200' : body; }, env: {} });
  assert.equal(asked.length, 2);
  const p = new URL(asked[0]).searchParams;
  assert.equal(p.get('from'), '20161004'); assert.equal(p.get('to'), '20170117'); assert.equal(p.get('filter'), 'original:.*(sweat|lazarus).*'); assert.equal(p.get('collapse'), 'urlkey');
  assert.equal(asked[1], yearB); // a different window is never widened into the merge (collapse=urlkey keeps the first capture per URL in the window)
  assert.equal(WQ.readPrefixCache(yearA, { dir }).body, 'http://newyorktheater.me/2016/11/03/sweat-review/ 20161106143500 301');
  assert.equal(WQ.readPrefixCache(yearC, { dir }).body, 'http://newyorktheater.me/2016/12/lazarus/ 20161210000000 200');
  assert.match(WQ.readPrefixCache(yearB, { dir }).body, /hamlet/);
  assert.equal(stats.unblocked, 3); assert.equal(stats.left, 0);
});

test('a merged answer that hits its limit answers NO member; each is then asked alone', async () => {
  const dir = tmp();
  WQ.enqueuePrefix(yearA, { showId: 'sweat-2017', outletId: 'nyt-me' }, { dir });
  WQ.enqueuePrefix(yearC, { showId: 'lazarus-2016', outletId: 'nyt-me' }, { dir });
  const full = ['a', 'b', 'c', 'd'].map((k, i) => `http://newyorktheater.me/2016/11/sweat-${k}/ 2016110${6 + i}143500 200`).join('\n');
  const asked = [];
  await WQ.drainPrefixQueue({ dir, hostConcurrency: 1, fetchText: async (u) => { asked.push(u); return asked.length === 1 ? full : `${u === yearA ? 'http://newyorktheater.me/2016/11/sweat-a/' : 'http://newyorktheater.me/2016/11/lazarus/'} 20161106143500 200`; }, env: {} });
  assert.deepEqual(asked.slice(1), [yearA, yearC]);
  assert.match(WQ.readPrefixCache(yearC, { dir }).body, /lazarus/); // not an empty 'ok' from the truncated merge
  assert.equal(WQ.listQueue({ dir }).length, 0);
});

test('a merged call that fails splits the group without counting an attempt; a lone query is parked only after its own failures', async () => {
  const dir = tmp();
  WQ.enqueuePrefix(yearA, { showId: 'sweat-2017', outletId: 'nyt-me' }, { dir });
  WQ.enqueuePrefix(yearC, { showId: 'lazarus-2016', outletId: 'nyt-me' }, { dir });
  const fail = async () => { const e = new Error('HTTP 504'); e.status = 504; throw e; };
  await WQ.drainPrefixQueue({ dir, hostConcurrency: 1, budgetMs: 60000, fetchText: fail, env: {} });
  const q = WQ.listQueue({ dir });
  assert.equal(q.length, 1); assert.equal(q[0].split, true);
  assert.equal(WQ.membersOf(q[0]).length, 2); // no member parked or lost
  assert.equal(WQ.readPrefixCache(yearC, { dir }), null);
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
  assert.equal(q[0].attempts, 2); // BRO-8949: yearA's 2 failures survive the fold (was reset to 0)
  assert.equal(q[0].tries[yearA], 2);
  assert.deepEqual(WQ.waitingOf(q[0]).map((r) => r.outletId).sort(), ['nyt-me', 'nyt-me', 'nyt-me2']);
  assert.deepEqual(WQ.migrateQueue({ dir }).groups, 1); // idempotent
  assert.equal(WQ.listQueue({ dir }).length, 1);
});

test('BRO-8949: the lane folds legacy one-file-per-review queries and drops over-broad scans before it drains', async () => {
  const dir = tmp();
  const mk = (n, q, show) => { fs.mkdirSync(path.join(dir, 'queue'), { recursive: true }); fs.writeFileSync(path.join(dir, 'queue', `${n}.json`), JSON.stringify({ q, host: WQ.queryHost(q), queuedAt: 1, attempts: 0, showId: show, outletId: 'v', waiting: [{ showId: show, outletId: 'v' }] })); };
  const a = Q('newyorktheater.me/2016/', { from: '20161004', to: '20170117', filter: 'original:.*lazarus.*', limit: '2' });
  const b = Q('newyorktheater.me/2016/', { from: '20161004', to: '20170117', filter: 'original:.*sweat.*', limit: '2' });
  const broad = Q('theguardian.com/stage/', { from: '2016', to: '2018' });
  mk('l1', a, 's1'); mk('l2', b, 's2'); mk('l3', broad, 's3');
  const asked = [];
  const stats = await WQ.drainPrefixQueue({ dir, hostConcurrency: 1, fetchText: async (u) => { asked.push(u); return ''; }, env: {} });
  assert.equal(asked.length, 1, 'two same-prefix files answered by ONE merged call; the over-broad scan never asked');
  assert.equal(stats.left, 0);
});

test('BRO-8949: folding the queue keeps per-query failure counts, so a failing query still gets parked', () => {
  const dir = tmp();
  const a = Q('newyorktheater.me/2016/', { from: '20161004', to: '20170117', filter: 'original:.*lazarus.*', limit: '2' });
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'x.json'), JSON.stringify({ q: a, host: WQ.queryHost(a), queuedAt: 1, attempts: 4, members: [{ q: a, showId: 's1', outletId: 'v' }], tries: { [a]: 4 } }));
  fs.writeFileSync(path.join(dir, 'queue', 'y.json'), JSON.stringify({ q: a, host: WQ.queryHost(a), queuedAt: 2, attempts: 2, showId: 's2', outletId: 'v', waiting: [{ showId: 's2', outletId: 'v' }] }));
  fs.writeFileSync(path.join(dir, 'queue', 'z.json'), JSON.stringify({ q: a, host: WQ.queryHost(a), queuedAt: 3, attempts: 0, split: true, members: [{ q: a, showId: 's3', outletId: 'v' }] }));
  WQ.migrateQueue({ dir });
  WQ.migrateQueue({ dir }); // every drain folds again: counts must not decay
  assert.equal(WQ.listQueue({ dir })[0].split, true, 'a learned split survives a fold from any source');
  const q = WQ.listQueue({ dir });
  assert.equal(q.length, 1);
  assert.equal(q[0].tries[a], 4);
  assert.equal(q[0].attempts, 4);
});

test('BRO-8949: a group file another process creates during the fold is never overwritten', () => {
  const dir = tmp();
  const a = Q('newyorktheater.me/2016/', { from: '20161004', to: '20170117', filter: 'original:.*lazarus.*', limit: '2' });
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'legacy.json'), JSON.stringify({ q: a, host: WQ.queryHost(a), queuedAt: 1, attempts: 0, showId: 'old', outletId: 'v', waiting: [{ showId: 'old', outletId: 'v' }] }));
  // Simulate the race: the snapshot sees only the legacy file; the group file appears before the write.
  const real = WQ.listQueue({ dir });
  WQ.enqueuePrefix(a, { showId: 'new', outletId: 'v' }, { dir, now: 2 });
  const fsMod = require('node:fs'); const orig = fsMod.readdirSync;
  let once = true;
  fsMod.readdirSync = (p, ...r) => { if (once && String(p).endsWith('queue')) { once = false; return real.map((x) => path.basename(x.queuePath)); } return orig(p, ...r); };
  try { WQ.migrateQueue({ dir }); } finally { fsMod.readdirSync = orig; }
  const shows = WQ.listQueue({ dir }).flatMap((x) => WQ.waitingOf(x).map((r) => r.showId)).sort();
  assert.ok(shows.includes('new'), `the concurrently queued member survives (got ${shows})`);
});
