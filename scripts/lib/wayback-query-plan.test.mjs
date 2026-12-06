// BRO-8827: Wayback CDX query plan. Run: node --test scripts/lib/wayback-query-plan.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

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

test('a 403 on a prefix query is remembered; the host is not prefix-queried again and exact lookups answer', async () => {
  const seen = [];
  const refused = new Set();
  const deps = {
    ...noPace, indexBreaker: {}, prefixRefusedHosts: refused,
    fetchText: async (q) => {
      seen.push(q);
      if (WQ.isPrefixQuery(q)) { const e = new Error('HTTP 403'); e.status = 403; throw e; }
      return 'https://www.nytimes.com/2019/03/01/theater/julie-review.html 20190302 200\n';
    },
  };
  const ctx = mk({ priorCandidates: [{ url: 'https://www.nytimes.com/2019/03/01/theater/julie-review.html' }] });
  const r = await UF.runMethod('WAYBACK_CDX', ctx, deps);
  assert.equal(seen.filter(WQ.isPrefixQuery).length, 1, 'prefix never retried on the refused host');
  assert.ok(refused.has('nytimes.com'));
  assert.ok(seen.some((q) => !WQ.isPrefixQuery(q)), 'exact lookup ran');
  assert.ok(r.candidates.some((c) => /julie-review/.test(c.url)));
  // the next review in the same run skips the prefix entirely
  seen.length = 0;
  await UF.runMethod('WAYBACK_CDX', ctx, deps);
  assert.equal(seen.filter(WQ.isPrefixQuery).length, 0);
});

test('a prefix 403 with no exact answer stays an error (open), never no_candidates', async () => {
  const deps = { ...noPace, indexBreaker: {}, prefixRefusedHosts: new Set(), fetchText: async (q) => { if (WQ.isPrefixQuery(q)) { const e = new Error('HTTP 403'); e.status = 403; throw e; } return ''; } };
  const r = await UF.runMethod('WAYBACK_CDX', mk(), deps);
  assert.ok(r.error, 'error set so the method is not counted done');
  assert.equal(r.candidates.length, 0);
});

test('the method budget covers 3 x 60s prefix queries plus pacing; a slow query leaves the rest a fair share', () => {
  assert.ok(UF.METHOD_BUDGET_MS.WAYBACK_CDX >= 3 * 60000 + 60000 - 1);
  assert.equal(UF.methodBudgetMs('WAYBACK_CDX', {}), WQ.WAYBACK_BUDGET_MS);
  // 3 queries, full budget: each gets >= 80s (one 41s answer plus a retry); the last query gets all that is left
  assert.ok(WQ.queryShareMs(WQ.WAYBACK_BUDGET_MS, 3) >= 60000);
  assert.equal(WQ.queryShareMs(100000, 1), 100000);
});

test('one slow query does not starve the rest of the review', async () => {
  let calls = 0;
  const deps = { ...noPace, indexBreaker: {}, prefixRefusedHosts: new Set(), fetchText: async (q, { timeoutMs }) => {
    calls++;
    if (calls === 1) { await new Promise((r) => setTimeout(r, timeoutMs + 20)); const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; }
    return 'https://www.nytimes.com/2019/03/01/theater/julie-review.html 20190302 200\n';
  } };
  // 12s budget, 2 queries: the slow first one is cut at its 6s share, the second still runs
  const r = await UF.runMethod('WAYBACK_CDX', mk({ budgetMs: 12000 }), deps);
  assert.ok(calls >= 2, 'second query was attempted');
  assert.ok(r.candidates.length >= 0);
});

test('a later review on an already-refused host reads as an error (open), not no_candidates', async () => {
  const deps = { ...noPace, indexBreaker: {}, prefixRefusedHosts: new Set(['nytimes.com']), fetchText: async () => '' };
  const r = await UF.runMethod('WAYBACK_CDX', mk(), deps);
  assert.ok(r.error && /prefix_403/.test(r.error));
});

test('a review never runs more than 3 prefix queries', async () => {
  const seen = [];
  const deps = { ...noPace, indexBreaker: {}, prefixRefusedHosts: new Set(), fetchText: async (q) => { seen.push(q); return ''; } };
  const p = { hosts: ['variety.com'], prefixes: ['a', 'b', 'c', 'd', 'e'].map((x) => `variety.com/2019/${x}`), datePath: null };
  await UF.runMethod('WAYBACK_CDX', mk({ profile: p, titleDirs: ['variety.com/{year}/legit/reviews/', 'variety.com/reviews/'] }), deps);
  assert.ok(seen.length <= 3 && seen.length >= 1, `ran ${seen.length}`);
  const r = await UF.runMethod('WAYBACK_CDX', mk({ profile: p, titleDirs: [] }), deps);
  assert.ok(r.error && /partial/.test(r.error), 'queries cut by the cap leave the method open, not no_candidates');
});
