// BRO-8827: Wayback CDX query plan. Run: node --test scripts/lib/wayback-query-plan.test.mjs
import { test, after } from 'node:test';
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
const laneDirs = [];
after(() => { for (const d of laneDirs) fs.rmSync(d, { recursive: true, force: true }); });
function freshLane() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-lane-'));
  laneDirs.push(d);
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
  assert.deepEqual(r.pendingParts, { queued: 2, parked: 0, refused: 0, overCap: 0 }, 'BRO-9097: the breakdown a clean pass needs');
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
  const q = (host, p) => WQ.boundPrefixQuery(`https://web.archive.org/cdx/search/cdx?url=${host}/${p}/2018/&matchType=prefix`, { from: '2018', to: '2019' });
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
  assert.equal(left.find((x) => x.q === t1).attempts, 1, 'BRO-8880: a prefix-scan 503 is the query too heavy, counted toward parking it');
  assert.ok(timeouts.every((t) => t <= WQ.LANE_QUERY_MS && t >= 60000), 'lane queries get up to 120s');
  // next pass: the refused host's leftover is dropped without a request; an auth refusal stops the lane
  const authErr = async () => { const e = new Error('auth'); e.kind = 'archive_auth_required'; e.status = 403; throw e; };
  // keys present: an auth-style 403 refuses that host only, the lane carries on
  const st3 = await WQ.drainPrefixQueue({ fetchText: authErr, dir, env: { IA_S3_ACCESS_KEY: 'a', IA_S3_SECRET_KEY: 'b' } });
  assert.equal(st3.stopped, null);
  assert.ok(WQ.refusedHosts({ dir }).has('theatermania.com'));
  // no keys: every query would be refused, the lane stops
  WQ.enqueuePrefix(q('variety.com', 'z'), {}, { dir });
  const st2 = await WQ.drainPrefixQueue({ fetchText: authErr, dir, env: {} });
  assert.equal(st2.stopped, 'archive_auth_required');
});

test('pending Wayback work reads pending_index in the URL_FIND result, never error or done', () => {
  const src = fs.readFileSync(new URL('./gap-strategies.js', import.meta.url), 'utf8');
  assert.match(src, /r\.pending && !r\.candidates\.length[^\n]*status\[m\] = r\.pending === UF\.PREFIX_REFUSED \? UF\.PREFIX_REFUSED : 'pending_index'/); // BRO-8949: a refusing host alone reads prefix_refused, never an answer
  assert.match(src, /r\.pending && st === 'candidates_refused'\) st = 'pending_index'/);
  // pending_index is neither a finished status nor a failure status
  assert.ok(!UF.METHOD_DONE.has('pending_index'));
});

test('the method budget covers 3 x 60s queries plus pacing', () => {
  assert.ok(UF.METHOD_BUDGET_MS.WAYBACK_CDX >= 3 * 60000 + 60000 - 1);
  assert.equal(UF.methodBudgetMs('WAYBACK_CDX', {}), WQ.WAYBACK_BUDGET_MS);
  assert.ok(WQ.queryShareMs(WQ.WAYBACK_BUDGET_MS, 3) >= 60000);
});

test('the per-review caps reach runMethod: at most LANE_QUERIES_PER_REVIEW queued, exact lookups use EXACT_QUERY_MS', async () => {
  const dir = freshLane();
  assert.ok(WQ.LANE_QUERIES_PER_REVIEW > 0 && WQ.EXACT_QUERY_MS > 0, 'constants exported');
  const p = { hosts: ['variety.com'], prefixes: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((x) => `variety.com/2019/${x}`), datePath: null };
  const timeouts = [];
  const deps = { ...noPace, indexBreaker: {}, prefixRefusedHosts: new Set(), fetchText: async (q, o) => { timeouts.push(o.timeoutMs); return ''; } };
  const r = await UF.runMethod('WAYBACK_CDX', mk({ profile: p, hosts: ['variety.com'], priorCandidates: [{ url: 'https://variety.com/2019/legit/reviews/julie-review/' }] }), deps);
  assert.equal(WQ.listQueue({ dir }).length, WQ.LANE_QUERIES_PER_REVIEW);
  assert.ok(r.tried.some((t) => /over the per-review cap/.test(t)));
  assert.ok(timeouts.length === 1 && timeouts[0] <= WQ.EXACT_QUERY_MS, `exact timeout ${timeouts}`);
});

test('BRO-8827: queries over the per-review cap are asked on later passes, so a review with many prefixes finishes', async () => {
  const dir = freshLane();
  const n = WQ.LANE_QUERIES_PER_REVIEW + 2;
  const p = { hosts: ['variety.com'], prefixes: [...'abcdefghijklmnop'].slice(0, n).map((x) => `variety.com/2019/${x}`), datePath: null };
  const deps = { ...noPace, indexBreaker: {}, prefixRefusedHosts: new Set(), fetchText: async () => '' };
  const pass = () => UF.runMethod('WAYBACK_CDX', mk({ profile: p, hosts: ['variety.com'], priorCandidates: [] }), deps);
  const drain = () => { for (const x of WQ.listQueue({ dir })) { for (const q of WQ.memberQueries(WQ.membersOf(x))) WQ.writePrefixCache(q, { status: 'ok', body: '' }, { dir }); fs.unlinkSync(x.queuePath); } };
  const first = await pass();
  assert.deepEqual(first.pendingParts, { queued: n - 2, parked: 0, refused: 0, overCap: 2 });
  drain();
  const second = await pass();
  assert.deepEqual(second.pendingParts, { queued: 2, parked: 0, refused: 0, overCap: 0 }, 'the cap limits new work per pass; it never hides a query for good');
  drain();
  const third = await pass();
  assert.ok(!third.pending && !third.error, `every query answered: ${JSON.stringify(third.tried)}`);
});

test('BRO-8827: every prefix too broad and no link to look up reads not applicable, never a "no candidates" answer', async () => {
  freshLane();
  const p = { hosts: ['variety.com'], prefixes: [], datePath: null };
  const deps = { ...noPace, indexBreaker: {}, prefixRefusedHosts: new Set(), fetchText: async () => { throw new Error('asked'); } };
  const ctx = mk({ profile: p, hosts: ['variety.com'], priorCandidates: [] });
  const r = await UF.runMethod('WAYBACK_CDX', ctx, deps);
  assert.ok(!r.error && !r.pending);
  assert.equal(UF.methodNotApplicable('WAYBACK_CDX', r, ctx), true);
});

test('lane: one drainer at a time; refused hosts expire; a query failing every pass is parked (not re-queued) until its cooldown', async () => {
  const dir = freshLane();
  const q1 = WQ.boundPrefixQuery('https://web.archive.org/cdx/search/cdx?url=variety.com/a/2018/&matchType=prefix', { from: '2018', to: '2019' });
  WQ.enqueuePrefix(q1, {}, { dir });
  let release;
  const slow = WQ.drainPrefixQueue({ dir, fetchText: () => new Promise((r) => { release = () => r(''); }) });
  await new Promise((r) => setTimeout(r, 20));
  const second = await WQ.drainPrefixQueue({ dir, fetchText: async () => '' });
  assert.equal(second.stopped, 'lane_busy');
  release(); await slow;
  // refused host TTL
  WQ.addRefusedHost('nytimes.com', { dir, now: Date.now() - WQ.REFUSED_HOST_TTL_MS - 1000 });
  assert.ok(!WQ.refusedHosts({ dir }).has('nytimes.com'), 'a week-old 403 is retried');
  WQ.addRefusedHost('nytimes.com', { dir });
  assert.ok(WQ.refusedHosts({ dir }).has('nytimes.com'));
  // poison query: after MAX_LANE_ATTEMPTS failed passes it is parked, and planReview neither queues it nor calls it done
  const q2 = q1.replace('variety.com%2Fa', 'variety.com%2Fb');
  WQ.enqueuePrefix(q2, {}, { dir });
  for (let i = 0; i < WQ.MAX_LANE_ATTEMPTS; i++) await WQ.drainPrefixQueue({ dir, fetchText: async () => { const e = new Error('HTTP 504'); e.status = 504; throw e; } });
  assert.equal(WQ.listQueue({ dir }).length, 0);
  const plan = WQ.planReview({ prefixQueries: [q2], priorCandidates: [], hosts: new Set(), refused: new Set(), cacheRead: (q) => WQ.readPrefixCache(q, { dir }) });
  assert.deepEqual([plan.pending.length, plan.parked.length, plan.cached.length], [0, 1, 0]);
});

test('pending_index is neither a run nor a failure in the method-health alert, and never counts toward the completion ceiling', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const rows = [...Array(60)].map((_, i) => ({ strategy: 'URL_FIND', ts: new Date(now - (i + 1) * 60000).toISOString(), detail: { methods: { WAYBACK_CDX: 'pending_index' }, methodErrors: { WAYBACK_CDX: 'WAYBACK_CDX partial: 1/2 queries failed' } } }));
  const out = UF.urlFindMethodErrorRates(rows, { nowMs: now });
  assert.deepEqual(out, []);
  const all = Object.fromEntries(UF.METHODS.map((m) => [m, 'no_candidates']));
  const pass = (methods) => ({ strategy: 'URL_FIND', outcome: 'no_evidence', ts: '2026-12-01T00:00:00Z', runId: 'r', detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods } });
  const pendingPasses = [...Array(UF.URL_FIND_MAX_COMPLETE_PASSES + 2)].map(() => pass({ ...all, WAYBACK_CDX: 'pending_index' }));
  assert.equal(UF.urlFindDone(pendingPasses), false, 'pending Wayback never closes the review');
});

// ship-check 2026-12-06 (Codex): pending_index with FAILED exact lookups is a real failure, not "waiting on the lane".
test('pending_index hides only lane waits: failed exact lookups still count in health and as a degraded index row', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const row = (err) => ({ strategy: 'URL_FIND', ts: new Date(now - 60000).toISOString(), detail: { methods: { WAYBACK_CDX: 'pending_index' }, methodErrors: err ? { WAYBACK_CDX: err } : {} } });
  const rows = (err) => [...Array(60)].map(() => row(err));
  assert.deepEqual(UF.urlFindMethodErrorRates(rows(null), { nowMs: now }), [], 'a clean lane wait is not a run');
  const bad = UF.urlFindMethodErrorRates(rows('WAYBACK_CDX partial: 3/3 queries failed'), { nowMs: now });
  assert.equal(bad.length, 1, 'all exact lookups failing must alert even while prefix work is pending');
  const YR = require('./url-find-yield-report.js');
  assert.equal(YR.freeIndexDegraded({ WAYBACK_CDX: 'pending_index' }, {}), false);
  assert.equal(YR.freeIndexDegraded({ WAYBACK_CDX: 'pending_index' }, { WAYBACK_CDX: 'WAYBACK_CDX partial: 3/3 queries failed' }), true,
    'a row whose Wayback lookups failed must stay out of the SERP-yield denominator (it drives the adaptive budget)');
});

test('cache expiry is status-aware: refused/failed entries expire at their cooldown for planner AND drainer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wqp-ttl-'));
  try {
    const q = WQ.boundPrefixQuery('https://web.archive.org/cdx/search/cdx?url=variety.com/x/2018/&matchType=prefix', { from: '2018', to: '2019' });
    const t0 = Date.parse('2026-12-01T00:00:00Z');
    const later = t0 + WQ.FAILED_COOLDOWN_MS + 3600000;
    for (const status of ['failed', 'refused']) {
      WQ.writePrefixCache(q, { status }, { dir, now: t0 });
      assert.equal(WQ.readPrefixCache(q, { dir, now: later }), null, `${status} past its cooldown is a miss`);
    }
    WQ.writePrefixCache(q, { status: 'ok', body: 'x' }, { dir, now: t0 });
    assert.equal(WQ.readPrefixCache(q, { dir, now: later }).body, 'x', 'ok answers keep the 30-day TTL');
    // the drainer runs a re-queued query whose failed cache entry is past its cooldown (not silently dropped)
    WQ.writePrefixCache(q, { status: 'failed' }, { dir, now: t0 });
    WQ.enqueuePrefix(q, {}, { dir, now: later });
    let ran = 0;
    const st = await WQ.drainPrefixQueue({ dir, now: () => later, fetchText: async () => { ran++; return 'y'; } });
    assert.equal(ran, 1); assert.equal(st.ok, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the lane round-robins hosts (a long failing host cannot starve the rest) and bounds the limiter wait', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wqp-rr-'));
  try {
    const q = (host, p) => WQ.boundPrefixQuery(`https://web.archive.org/cdx/search/cdx?url=${host}/${p}/2018/&matchType=prefix`, { from: '2018', to: '2019' });
    let t = Date.parse('2026-12-06T00:00:00Z');
    for (let i = 0; i < 5; i++) WQ.enqueuePrefix(q('bad.com', `p${i}`), {}, { dir, now: t + i });
    WQ.enqueuePrefix(q('good.com', 'a'), {}, { dir, now: t + 10 });
    const order = []; const waits = [];
    const fetchText = async (u, { maxWaitMs }) => {
      order.push(new URL(u).searchParams.get('url').split('/')[0]); waits.push(maxWaitMs);
      if (u.includes('good.com')) return 'ok';
      const e = new Error('HTTP 504'); e.status = 504; throw e;
    };
    const st = await WQ.drainPrefixQueue({ dir, fetchText, hostConcurrency: 1 });
    assert.ok(order.indexOf('good.com') <= 1, `good.com ran behind the whole bad.com queue: ${order.join(',')}`);
    assert.equal(st.ok, 1);
    assert.ok(waits.every((w) => Number.isFinite(w) && w > 0), 'every lane fetch carries a finite maxWaitMs');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the lane stops (does not spin through the queue) once the shared backoff outlasts its budget', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wqp-bo-'));
  try {
    const q = (host, p) => WQ.boundPrefixQuery(`https://web.archive.org/cdx/search/cdx?url=${host}/${p}/2018/&matchType=prefix`, { from: '2018', to: '2019' });
    for (let i = 0; i < 6; i++) WQ.enqueuePrefix(q(`h${i}.com`, 'a'), {}, { dir });
    let calls = 0;
    const fetchText = async () => { calls++; throw Object.assign(new Error('rate_limited: web.archive.org shared backoff, 120s to wait'), { rateLimited: true, kind: 'rate_limited', status: 429, waitTooLong: true }); };
    const st = await WQ.drainPrefixQueue({ dir, fetchText, hostConcurrency: 1 });
    assert.equal(calls, 1, 'one refused admission is enough to know the rest would be refused too');
    assert.equal(st.stopped, 'backoff_exceeds_budget');
    assert.equal(st.failed, 0); assert.equal(st.left, 6, 'nothing dropped or re-written');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('BRO-8880: the lane stops after LANE_MAX_CONSECUTIVE_503 prefix-scan 503s in a row; a success resets the run', async () => {
  const q = (i) => WQ.boundPrefixQuery(`https://web.archive.org/cdx/search/cdx?url=host${i}.com/r/2018/&matchType=prefix`, { from: '2018', to: '2019' });
  const e503 = () => { const e = new Error('HTTP 503'); e.status = 503; return e; };
  const dir = freshLane();
  for (let i = 0; i < 20; i++) WQ.enqueuePrefix(q(i), {}, { dir });
  let n = 0;
  const st = await WQ.drainPrefixQueue({ dir, hostConcurrency: 1, fetchText: async () => { n++; throw e503(); } });
  assert.equal(st.stopped, 'archive_503_run');
  assert.equal(n, WQ.LANE_MAX_CONSECUTIVE_503);
  // alternating 503 / ok never reaches the stop
  const dir2 = freshLane();
  for (let i = 0; i < 20; i++) WQ.enqueuePrefix(q(i), {}, { dir: dir2 });
  let k = 0;
  const st2 = await WQ.drainPrefixQueue({ dir: dir2, hostConcurrency: 1, fetchText: async () => { if (k++ % 2) return ''; throw e503(); } });
  assert.equal(st2.stopped, null);
  assert.equal(k, 20);
});

// BRO-8949 (owner 2026-12-11: no waiting on small quotas): the lane can ask its prefix scans through the paid proxy.
test('proxyLaneFetchText: empty answer is "no captures", a skip stops the lane, a proxy error never carries a host status', async () => {
  const q = WQ.boundPrefixQuery('https://web.archive.org/cdx/search/cdx?url=variety.com/x/2018/&matchType=prefix', { from: '2018', to: '2019' });
  const seen = [];
  const ok = WQ.proxyLaneFetchText(async (u, o) => { seen.push([u, o.renderJs]); return { content: 'https://variety.com/x/2018/r 20180301000000 200\n' }; });
  assert.match(await ok(q), /variety\.com\/x\/2018\/r/);
  assert.deepEqual(seen, [[q, false]]);
  assert.equal(await WQ.proxyLaneFetchText(async () => ({ content: '' }))(q), '');
  const skip = await WQ.proxyLaneFetchText(async (u, o) => { o.onSkip('sb-breaker'); return null; })(q).catch((e) => e);
  assert.equal(skip.rateLimited, true); assert.equal(skip.waitTooLong, true);
  // live 2026-12-11: fetchWithScrapingBee resolves null on its own 45s timeout (no onSkip): a failed query, never a lane stop
  const timedOut = await WQ.proxyLaneFetchText(async () => null)(q).catch((e) => e);
  assert.equal(timedOut.rateLimited, true, 'a proxy-side failure is an outage, never counted toward parking'); assert.equal(timedOut.waitTooLong, undefined); assert.equal(timedOut.status, undefined);
  const e403 = await WQ.proxyLaneFetchText(async () => { const e = new Error('ScrapingBee HTTP 403: key'); e.statusCode = 403; throw e; })(q).catch((e) => e);
  assert.equal(e403.status, undefined); assert.equal(e403.waitTooLong, undefined);
  const html = await WQ.proxyLaneFetchText(async () => ({ content: '<html>Temporarily Offline</html>' }))(q).catch((e) => e);
  assert.match(html.message, /not CDX rows/); assert.equal(html.status, undefined);
  const txt = await WQ.proxyLaneFetchText(async () => ({ content: 'Service Unavailable, try again later' }))(q).catch((e) => e);
  assert.match(txt.message, /not CDX rows/);
});

test('drainPrefixQueue via the proxy: answers cache, a proxy 403 never marks the host refused, a proxy skip stops the lane', async () => {
  const dir = freshLane();
  const q = (host, p) => WQ.boundPrefixQuery(`https://web.archive.org/cdx/search/cdx?url=${host}/${p}/2018/&matchType=prefix`, { from: '2018', to: '2019' });
  const a1 = q('variety.com', 'a'); const b1 = q('nytimes.com', 'a'); const c1 = q('theatermania.com', 'a');
  for (const x of [a1, b1, c1]) WQ.enqueuePrefix(x, {}, { dir });
  const st = await WQ.drainPrefixQueue({ dir, hostConcurrency: 2, fetchText: WQ.proxyLaneFetchText(async (u) => {
    if (u === b1) { const e = new Error('ScrapingBee HTTP 403'); e.statusCode = 403; throw e; }
    if (u === c1) return null; // the proxy's own timeout
    return { content: '' };
  }) });
  assert.equal(st.ok, 1); assert.equal(st.refused, 0); assert.equal(st.failed, 2); assert.equal(st.stopped, null);
  assert.ok(WQ.listQueue({ dir }).every((x) => !x.attempts && !Object.values(x.tries || {}).some(Boolean)), 'proxy failures never count toward parking');
  assert.equal(WQ.readPrefixCache(a1, { dir }).status, 'ok');
  assert.equal(WQ.refusedHosts({ dir }).has('nytimes.com'), false);
  const st2 = await WQ.drainPrefixQueue({ dir, hostConcurrency: 1, fetchText: WQ.proxyLaneFetchText(async (u, o) => { o.onSkip('sb-credits-low'); return null; }) });
  assert.equal(st2.stopped, 'backoff_exceeds_budget');
  assert.equal(WQ.listQueue({ dir }).length, 2, 'unanswered queries stay queued');
});
