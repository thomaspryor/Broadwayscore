// BRO-8827: Wayback CDX query plan. Run: node --test scripts/lib/wayback-query-plan.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([{ id: 'julie-west-end-2018', title: 'Julie' }]));
const UF = require('./gap-url-find.js');
const WQ = require('./wayback-query-plan.js');
const AC = require('./archive-cdx.js');

const profile = { hosts: ['nytimes.com'], prefixes: ['nytimes.com/2019/03/01/theater', 'nytimes.com/2019/03/01/arts'], datePath: null };
const review = { showId: 'julie-west-end-2018', outletId: 'NYT', criticName: 'X Y', publishDate: '2019-03-01' };
const window = { from: '20190201', to: '20190401', anchor: '20190301' };
const mk = (over = {}) => ({ review, show: { id: 'julie-west-end-2018', title: 'Julie' }, title: 'Julie', profile, hosts: profile.hosts, archiveDir: '/nonexistent', templates: [], titleDirs: [], budgetMs: 0, ...over });
const noPace = { indexRetry: { baseMs: 0, sleep: async () => {} } };

test('auth header is set on every query the plan builds (prefix, title-start, exact)', () => {
  const env = { IA_S3_ACCESS_KEY: 'a', IA_S3_SECRET_KEY: 'b' };
  const qs = [
    ...UF.waybackQueries({ profile, title: 'Julie', window }),
    ...UF.titleStartQueries({ dirs: ['variety.com/{year}/legit/reviews/'], title: 'Julie', years: [2018, 2019] }),
    ...WQ.exactLookupQueries([{ url: 'https://www.nytimes.com/2019/03/01/theater/julie-review.html' }], new Set(['nytimes.com'])).map((x) => x.q),
  ];
  assert.ok(qs.length >= 4);
  for (const q of qs) assert.equal(AC.archiveRequestHeaders(q, {}, env).Authorization, 'LOW a:b', q);
});

test('every prefix query carries from, to and limit', () => {
  const qs = [
    ...UF.waybackQueries({ profile, title: 'Julie', window }),
    ...UF.titleStartQueries({ dirs: ['variety.com/{year}/legit/reviews/', 'x.com/reviews/'], title: 'Julie', years: [2018, 2019] }),
  ];
  assert.ok(qs.length >= 5);
  for (const q of qs) { const u = new URL(q); for (const k of ['from', 'to', 'limit']) assert.ok(u.searchParams.get(k), `${k} missing: ${q}`); }
  // an unbounded prefix query is bounded before it is sent
  const b = new URL(WQ.boundPrefixQuery('https://web.archive.org/cdx/search/cdx?url=a.com/&matchType=prefix', { from: '2019', to: '2020' }));
  assert.deepEqual([b.searchParams.get('from'), b.searchParams.get('to'), b.searchParams.get('limit')], ['2019', '2020', '200']);
});


// Each test gets its own lane dir (cache + queue + refused hosts).
function freshLane() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-lane-'));
  process.env.WAYBACK_PREFIX_DIR = d;
  return d;
}
const julie = 'https://www.nytimes.com/2019/03/01/theater/julie-review.html';
const hit = `${julie} 20190302 200\n`;

test('an exact-lookup hit on a candidate another method produced is found with no prefix query sent', async () => {
  freshLane();
  const seen = [];
  const deps = { ...noPace, indexBreaker: {}, prefixRefusedHosts: new Set(), fetchText: async (q) => { seen.push(q); return WQ.isPrefixQuery(q) ? '' : hit; } };
  const r = await UF.runMethod('WAYBACK_CDX', mk({ priorCandidates: [{ url: julie }] }), deps);
  assert.equal(seen.filter(WQ.isPrefixQuery).length, 0, 'no prefix query inside the review budget');
  assert.ok(seen.length >= 1 && seen.every((q) => new URL(q).searchParams.get('url') === julie));
  assert.ok(r.candidates.some((c) => c.url === julie && c.via === 'exact_lookup'));
});

test('exact lookups cover candidates on every outlet host, not only prefix-refused ones', () => {
  const xs = WQ.exactLookupQueries([{ url: 'https://variety.com/2018/legit/reviews/mean-girls-review-1202/' }, { url: 'https://other.com/x' }], new Set(['variety.com']));
  assert.equal(xs.length, 1);
  assert.equal(new URL(xs[0].q).searchParams.get('limit'), '1');
});

test('an uncached prefix query is queued for the slow lane, never fetched in budget; the method stays open', async () => {
  const dir = freshLane();
  const seen = [];
  const deps = { ...noPace, indexBreaker: {}, prefixRefusedHosts: new Set(), fetchText: async (q) => { seen.push(q); return ''; } };
  const r = await UF.runMethod('WAYBACK_CDX', mk(), deps);
  assert.equal(seen.length, 0);
  assert.equal(r.pending, 'prefix_queued');
  assert.equal(r.error, null, 'pending is not an error (never counted against the method)');
  const q = WQ.listQueue({ dir });
  assert.equal(q.length, 2);
  for (const x of q) { const u = new URL(x.q); for (const k of ['from', 'to', 'limit']) assert.ok(u.searchParams.get(k), `${k} missing`); }
  // queueing is idempotent across reviews/processes
  await UF.runMethod('WAYBACK_CDX', mk(), deps);
  assert.equal(WQ.listQueue({ dir }).length, 2);
});

test('a lane-cached prefix answer serves the review; all answered + nothing matched = done (no pending)', async () => {
  const dir = freshLane();
  const deps = { ...noPace, indexBreaker: {}, prefixRefusedHosts: new Set(), fetchText: async () => { throw new Error('no network in budget'); } };
  await UF.runMethod('WAYBACK_CDX', mk(), deps); // queues the review's prefix queries
  const qs = WQ.listQueue({ dir }).map((x) => x.q);
  assert.equal(qs.length, 2);
  // the lane answers both: one with the review, one empty
  let n = 0;
  await WQ.drainPrefixQueue({ dir, fetchText: async () => (n++ === 0 ? hit : '') });
  assert.equal(WQ.listQueue({ dir }).length, 0);
  const r = await UF.runMethod('WAYBACK_CDX', mk(), deps);
  assert.ok(r.candidates.some((c) => /julie-review/.test(c.url)));
  assert.equal(r.pending, undefined);
  assert.ok(!r.error);
  // both answered empty: nothing pending, no error -> the caller reads no_candidates (done)
  for (const q of qs) WQ.writePrefixCache(q, { status: 'ok', body: '' }, { dir });
  const r2 = await UF.runMethod('WAYBACK_CDX', mk(), deps);
  assert.deepEqual([r2.candidates.length, r2.pending, r2.error], [0, undefined, null]);
});

test('a host that refuses prefix queries (403) is exact-only: never queued, method stays open, exact lookups answer', async () => {
  const dir = freshLane();
  WQ.addRefusedHost('nytimes.com', { dir });
  const seen = [];
  const deps = { ...noPace, indexBreaker: {}, prefixRefusedHosts: new Set(), fetchText: async (q) => { seen.push(q); return WQ.isPrefixQuery(q) ? '' : hit; } };
  const r0 = await UF.runMethod('WAYBACK_CDX', mk(), deps);
  assert.equal(WQ.listQueue({ dir }).length, 0);
  assert.equal(r0.pending, 'prefix_refused');
  assert.ok(!r0.error);
  const r = await UF.runMethod('WAYBACK_CDX', mk({ priorCandidates: [{ url: julie }] }), deps);
  assert.equal(seen.filter(WQ.isPrefixQuery).length, 0);
  assert.ok(r.candidates.some((c) => c.url === julie));
});

test('slow lane: 2xx cached + dequeued; 403 refuses the host (rest of host dropped); 503 stays queued; auth refusal stops', async () => {
  const dir = freshLane();
  const q = (host, p) => WQ.boundPrefixQuery(`https://web.archive.org/cdx/search/cdx?url=${host}/${p}/&matchType=prefix`, { from: '2018', to: '2019' });
  const a1 = q('variety.com', 'a'); const n1 = q('nytimes.com', 'a'); const n2 = q('nytimes.com', 'b'); const t1 = q('theatermania.com', 'a');
  for (const x of [a1, n1, n2, t1]) WQ.enqueuePrefix(x, {}, { dir });
  const timeouts = [];
  const fetchText = async (u, { timeoutMs }) => {
    timeouts.push(timeoutMs);
    if (u === a1) return hit;
    if (u.includes('nytimes')) { const e = new Error('HTTP 403'); e.status = 403; throw e; }
    const e = new Error('HTTP 503'); e.status = 503; throw e;
  };
  const st = await WQ.drainPrefixQueue({ fetchText, dir, hostConcurrency: 2 });
  assert.equal(st.ok, 1); assert.equal(st.refused, 1); assert.equal(st.failed, 1);
  assert.equal(WQ.readPrefixCache(a1, { dir }).body, hit);
  assert.ok(WQ.refusedHosts({ dir }).has('nytimes.com'));
  const left = WQ.listQueue({ dir });
  assert.equal(left.length, 2);
  assert.equal(left.filter((x) => x.host === 'nytimes.com').length, 1, 'the second nytimes query is not sent once the host refused');
  assert.ok(left.some((x) => x.q === t1), 'theatermania kept for a later pass');
  assert.equal(left.find((x) => x.q === t1).attempts, 1);
  assert.ok(timeouts.every((t) => t <= WQ.LANE_QUERY_MS && t >= 60000), 'lane queries get up to 120s');
  // next pass: the refused host's leftover is dropped without a request; an auth refusal stops the lane
  const st2 = await WQ.drainPrefixQueue({ fetchText: async () => { const e = new Error('auth'); e.kind = 'archive_auth_required'; throw e; }, dir });
  assert.equal(st2.stopped, 'archive_auth_required');
});

test('pending Wayback work reads pending_index in the URL_FIND result, never error or done', () => {
  const src = fs.readFileSync(new URL('./gap-strategies.js', import.meta.url), 'utf8');
  assert.match(src, /r\.pending && !r\.candidates\.length[^\n]*status\[m\] = 'pending_index'/);
  assert.match(src, /r\.pending && st === 'candidates_refused'\) st = 'pending_index'/);
  // pending_index is neither a finished status nor a failure status
  assert.ok(!UF.METHOD_DONE.has('pending_index'));
});

test('the method budget covers 3 x 60s queries plus pacing', () => {
  assert.ok(UF.METHOD_BUDGET_MS.WAYBACK_CDX >= 3 * 60000 + 60000 - 1);
  assert.equal(UF.methodBudgetMs('WAYBACK_CDX', {}), WQ.WAYBACK_BUDGET_MS);
  assert.ok(WQ.queryShareMs(WQ.WAYBACK_BUDGET_MS, 3) >= 60000);
});
