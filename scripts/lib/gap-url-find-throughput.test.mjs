// BRO-8690: the review-text link-search lane (URL_FIND) did 1-8 reviews a
// night (3,478 waiting) at ~2 min a review, one at a time, inside a flat 15-min
// slice. These pin the throughput mechanics: searches run ahead of the loop a
// bounded number at a time, paid slots are reserved race-free under
// concurrency, index pacing is per index and queue-safe, each method has a time
// budget, cheap methods run before the paid search, and the slice is sized
// from measured cost.
// Run: node --test scripts/lib/gap-url-find-throughput.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([{ id: 'julie-west-end-2018', title: 'Julie' }]));
const { createUrlFindPool, urlFindConcurrency, urlFindLookahead, inPlaceMethodBudgets } = require('./gap-url-find-pool.js');
const UF = require('./gap-url-find.js');
const PO = require('./gap-plan-order.js');
const S = require('./gap-strategies.js');

const tick = () => new Promise((r) => setImmediate(r));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test('pool: at most N searches in flight, never more than the lookahead started past the loop', async () => {
  const work = Array.from({ length: 40 }, (_, i) => ({ id: i, strategy: i % 2 ? 'URL_FIND' : 'ARCHIVE' }));
  let live = 0; let peak = 0; const started = [];
  const releases = [];
  const pool = createUrlFindPool(work, {
    concurrency: 3, lookahead: 5,
    eligible: (c) => c.strategy === 'URL_FIND',
    start: (c) => { live++; peak = Math.max(peak, live); started.push(c.id); return new Promise((r) => releases.push(() => { live--; r({ ok: false, id: c.id }); })); },
  });
  pool.advance(0);
  await tick();
  assert.deepEqual(started, [1, 3, 5]);
  // finish all three: three more start, lookahead caps unconsumed at 5
  releases.splice(0).forEach((f) => f()); await tick(); await tick();
  assert.deepEqual(started, [1, 3, 5, 7, 9]);
  assert.equal(peak, 3);
  // the loop consumes item 1: one more may start
  assert.equal((await pool.take(1)).id, 1);
  pool.advance(2); await tick();
  assert.deepEqual(started, [1, 3, 5, 7, 9, 11]);
  pool.stop();
  releases.splice(0).forEach((f) => f()); await tick(); await tick();
  pool.advance(4); await tick();
  assert.equal(started.length, 6, 'a stopped pool starts nothing new');
});

test('pool: the loop gets each item\'s own result; an item never prefetched is searched on take; errors become non-evidence', async () => {
  const work = [{ id: 'a', strategy: 'URL_FIND' }, { id: 'b', strategy: 'URL_FIND' }, { id: 'c', strategy: 'X' }];
  const pool = createUrlFindPool(work, {
    concurrency: 1,
    eligible: (c) => c.strategy === 'URL_FIND',
    start: async (c) => { if (c.id === 'b') throw new Error('boom'); if (c.id === 'c') return { ok: true, id: 'c' }; await delay(5); return { ok: true, id: c.id }; },
  });
  pool.advance(0);
  assert.equal(pool.state(0), 'running');
  assert.equal((await pool.take(0)).id, 'a');
  const b = await pool.take(1);
  assert.equal(b.ok, false); assert.equal(b.outcome, 'non_evidence'); assert.match(b.reason, /code_error: boom/);
  assert.equal(pool.state(2), 'none');
  assert.equal((await pool.take(2)).id, 'c');
});

test('pool: items the loop already passed are never started', async () => {
  const work = Array.from({ length: 10 }, (_, i) => ({ id: i, strategy: 'URL_FIND' }));
  const started = [];
  const pool = createUrlFindPool(work, { concurrency: 2, eligible: () => true, start: async (c) => { started.push(c.id); return {}; } });
  pool.advance(6); await tick(); await tick();
  assert.ok(started.every((id) => id >= 6), `started ${started}`);
});

test('throughput: 100 searches run ahead of a loop at the default concurrency take ~1/6 of serial time', async () => {
  assert.equal(urlFindConcurrency({}), 8);
  assert.equal(urlFindConcurrency({ GAP_URL_FIND_CONCURRENCY: '0' }), 0);
  assert.equal(urlFindConcurrency({ GAP_URL_FIND_CONCURRENCY: '50' }), 12);
  // 100 URL_FIND items interleaved with 100 quick other items; each search waits 20ms on "the network".
  const work = []; for (let i = 0; i < 100; i++) work.push({ strategy: 'URL_FIND', i }, { strategy: 'ARCHIVE', i });
  const SEARCH_MS = 20;
  const run = async (concurrency) => {
    const pool = createUrlFindPool(work, { concurrency, eligible: (c) => c.strategy === 'URL_FIND', start: async () => { await delay(SEARCH_MS); return { ok: false }; } });
    const t0 = Date.now(); let blocked = 0; let done = 0;
    for (let i = 0; i < work.length; i++) {
      pool.advance(i);
      if (work[i].strategy !== 'URL_FIND') { await tick(); continue; }
      const s = Date.now(); await pool.take(i); blocked += Date.now() - s; done++;
    }
    return { wall: Date.now() - t0, blocked, done };
  };
  const serial = await run(0);
  const pooled = await run(urlFindConcurrency({}));
  assert.equal(serial.done, 100); assert.equal(pooled.done, 100);
  assert.ok(serial.wall >= 100 * SEARCH_MS * 0.9, `serial ${serial.wall}ms`);
  assert.ok(pooled.wall < serial.wall / 3, `pooled ${pooled.wall}ms vs serial ${serial.wall}ms`);
  assert.ok(pooled.blocked < serial.blocked / 3, 'the loop waits far less, so the slice buys far more items');
});

test('paid reservations hold the cap under concurrency (check-and-count before the await)', async () => {
  const prev = { s: process.env.GAP_URL_FIND_SERP_MAX, b: process.env.GAP_URL_FIND_BD_MAX };
  process.env.GAP_URL_FIND_SERP_MAX = '3'; process.env.GAP_URL_FIND_BD_MAX = '2';
  try {
    S.resetUrlFindPaid();
    // 10 concurrent reviews all reach their SERP step together
    const got = await Promise.all(Array.from({ length: 10 }, async () => { const ok = S.reserveUrlFindSerp(); await tick(); return ok; }));
    assert.equal(got.filter(Boolean).length, 3);
    assert.equal(S.urlFindPaidUsed().serp, 3);
    const bd = Array.from({ length: 5 }, () => S.reserveUrlFindBd());
    assert.deepEqual(bd, [true, true, false, false, false]);
  } finally {
    S.resetUrlFindPaid();
    if (prev.s == null) delete process.env.GAP_URL_FIND_SERP_MAX; else process.env.GAP_URL_FIND_SERP_MAX = prev.s;
    if (prev.b == null) delete process.env.GAP_URL_FIND_BD_MAX; else process.env.GAP_URL_FIND_BD_MAX = prev.b;
  }
});

test('index pacing: per index, and concurrent callers queue at the gap instead of firing together', () => {
  UF.resetIndexPacing();
  const now = 1_000_000;
  const g = UF.INDEX_MIN_GAP_MS;
  // three Wayback callers at the same instant wait 0, g, 2g
  assert.deepEqual([UF.reserveIndexSlot('WAYBACK_CDX', now), UF.reserveIndexSlot('WAYBACK_CDX', now), UF.reserveIndexSlot('WAYBACK_CDX', now)], [0, g, 2 * g]);
  // Common Crawl does not wait behind Wayback
  assert.equal(UF.reserveIndexSlot('COMMON_CRAWL', now), 0);
  UF.resetIndexPacing();
});

test('a method out of time leaves it open (error), never "no capture", and does not trip the breaker', async () => {
  UF.resetIndexPacing();
  const breaker = {};
  const deps = {
    indexBreaker: breaker,
    indexRetry: { baseMs: 0, sleep: async () => {} },
    fetchText: (_u, { timeoutMs }) => new Promise((_r, rej) => setTimeout(() => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; rej(e); }, Math.min(timeoutMs, 30))),
  };
  const profile = UF.learnOutletProfile(['https://www.telegraph.co.uk/theatre/what-to-see/nine-night-review-x/', 'https://www.telegraph.co.uk/theatre/what-to-see/hamilton-review-y/']);
  const ctx = { review: { showId: 'julie-west-end-2018', publishDate: '2018-06-08', outletId: 'telegraph' }, show: null, title: 'Julie', profile, hosts: profile.hosts, budgetMs: 3010 };
  const r = await UF.runMethod('WAYBACK_CDX', ctx, deps);
  assert.ok(r.error, 'the method reports an error');
  assert.equal(r.candidates.length, 0);
  assert.ok(!(breaker.WAYBACK_CDX >= UF.INDEX_BREAKER_LIMIT), 'budget timeouts never open the breaker');
  UF.resetIndexPacing();
});

test('fetchIndexWithRetry: a timeout our own budget shortened is a time-budget error, not an index failure', async () => {
  UF.resetIndexPacing();
  const breaker = {};
  const deps = { indexBreaker: breaker, fetchText: () => { const e = new Error('aborted'); e.name = 'TimeoutError'; return Promise.reject(e); } };
  await assert.rejects(UF.fetchIndexWithRetry('q', deps, { method: 'WAYBACK_CDX', sleep: async () => {}, deadlineMs: Date.now() + 10000 }), (e) => e.timeBudget === true);
  assert.equal(breaker.WAYBACK_CDX || 0, 0);
  // no budget left at all (and no queue to wait in): fails before any fetch
  UF.resetIndexPacing();
  let calls = 0;
  await assert.rejects(UF.fetchIndexWithRetry('q', { indexBreaker: {}, fetchText: async () => { calls++; return ''; } }, { method: 'WAYBACK_CDX', sleep: async () => {}, deadlineMs: Date.now() + 100 }), (e) => e.timeBudget === true);
  assert.equal(calls, 0);
  UF.resetIndexPacing();
});

test('run order: local/one-fetch methods first, slow indexes next, paid SERP last; METHODS (ledger order) unchanged', () => {
  assert.deepEqual([...UF.URL_FIND_RUN_ORDER].sort(), [...UF.METHODS].sort());
  assert.equal(UF.URL_FIND_RUN_ORDER[UF.URL_FIND_RUN_ORDER.length - 1], 'SERP');
  assert.ok(UF.URL_FIND_RUN_ORDER.indexOf('SLUG_GUESS') < UF.URL_FIND_RUN_ORDER.indexOf('WAYBACK_CDX'));
  assert.deepEqual(UF.METHODS, ['AGG_LINK', 'OUTLET_SITEMAP', 'WAYBACK_CDX', 'COMMON_CRAWL', 'SERP', 'SLUG_GUESS']);
  for (const m of ['WAYBACK_CDX', 'COMMON_CRAWL', 'OUTLET_SITEMAP']) assert.ok(UF.methodBudgetMs(m, {}) > 0 && UF.methodBudgetMs(m, {}) <= 240000, m);
  // the paid search cannot be cancelled, so no local timeout abandons a search that keeps spending
  assert.equal(UF.methodBudgetMs('SERP', {}), 0);
  assert.equal(UF.methodBudgetMs('WAYBACK_CDX', { GAP_URL_FIND_WAYBACK_CDX_BUDGET_MS: '5000' }), 5000);
});

test('an open breaker skips the method for that review with no call', () => {
  const breaker = { COMMON_CRAWL: UF.INDEX_BREAKER_LIMIT, 'COMMON_CRAWL:openUntil': 2000 };
  assert.equal(UF.indexBreakerOpen('COMMON_CRAWL', { breaker, now: () => 1000 }), true);
  assert.equal(UF.indexBreakerOpen('COMMON_CRAWL', { breaker, now: () => 2001 }), false, 'cool-down over: the probe may run (BRO-8542)');
  assert.equal(UF.indexBreakerOpen('WAYBACK_CDX', { breaker, now: () => 1000 }), false);
});

test('slice: flat 15 min until measured, then sized for the target from measured loop time, capped at a third of the run', () => {
  const env = { TIME_BUDGET_MIN: '90' };
  assert.equal(PO.urlFindSliceMs(env), 15 * 60000);
  assert.equal(PO.urlFindSliceMs(env, { measured: { items: 3, spentMs: 600000 } }), 15 * 60000, 'too few items to measure');
  // run-ahead searches cost the loop ~12s each: 100 items -> 20 min
  assert.equal(PO.urlFindSliceMs(env, { measured: { items: 10, spentMs: 120000 } }), 20 * 60000);
  // 2 min each (no run-ahead): capped at 30 min
  assert.equal(PO.urlFindSliceMs(env, { measured: { items: 8, spentMs: 8 * 120000 } }), 30 * 60000);
  // cheap: never below the flat slice
  assert.equal(PO.urlFindSliceMs(env, { measured: { items: 20, spentMs: 20 * 1000 } }), 15 * 60000);
  // the explicit setting still wins
  assert.equal(PO.urlFindSliceMs({ ...env, GAP_URL_FIND_SLICE_MIN: '5' }, { measured: { items: 10, spentMs: 1 } }), 5 * 60000);
  assert.equal(PO.urlFindTargetPerRun({}), 100);
});

test('time queued behind the index pacing is not charged to the method budget (6 reviews share one Wayback queue)', async () => {
  UF.resetIndexPacing();
  // The queue is already 20s deep; the query itself answers at once.
  UF.reserveIndexSlot('WAYBACK_CDX', Date.now(), 20000);
  const clock = { deadlineMs: Date.now() + 10000 }; // 10s of own time left
  const slept = [];
  const out = await UF.fetchIndexWithRetry('q', { indexBreaker: {}, fetchText: async () => 'ok' }, { method: 'WAYBACK_CDX', sleep: async (ms) => { slept.push(ms); }, budget: clock });
  assert.equal(out, 'ok', 'answered, not refused for time');
  assert.ok(slept[0] > 15000, 'it did queue');
  assert.ok(clock.deadlineMs - Date.now() > 20000, 'the queue wait was added back to the budget');
  UF.resetIndexPacing();
});

test('Bright Data is reserved at the moment of paying, never held through the free tiers', async () => {
  const calls = [];
  const deps = {
    // free tier: fails slowly; archive: nothing; Bright Data: answers
    fetchPage: async (_u, { tiers }) => { calls.push(tiers.join()); return { content: '<html><body><article>' + 'x '.repeat(2000) + '</article></body></html>' }; },
  };
  let reserved = 0;
  const reserve = () => { reserved++; return false; }; // cap reached: refuse
  const S2 = require('./gap-strategies.js');
  const origFree = S2.refetchFree; const origArch = S2.archive;
  S2.refetchFree = async () => { assert.equal(reserved, 0, 'no slot taken during the free tier'); return { ok: false, outcome: 'no_evidence', reason: 'fetch_error' }; };
  S2.archive = async () => ({ ok: false, outcome: 'no_evidence', reason: 'archive_empty' });
  try {
    const got = await UF.fetchCandidateText('https://example.com/r', { allowBd: reserve }, deps);
    assert.equal(reserved, 1, 'asked once, at the paid step');
    assert.equal(got.ok, false);
    assert.ok(!calls.includes('brightdata'), 'a refused reservation pays nothing');
  } finally { S2.refetchFree = origFree; S2.archive = origArch; }
});

test('candidate fetch semaphore: never more than the limit at once, queued callers all run', async () => {
  const sem = S.semaphore(() => 2);
  let live = 0; let peak = 0;
  await Promise.all(Array.from({ length: 7 }, async () => { await sem.acquire(); live++; peak = Math.max(peak, live); await delay(3); live--; sem.release(); }));
  assert.equal(peak, 2); assert.equal(sem.active, 0);
});

test('a breaker probe that runs out of budget hands the probe back (no stuck open breaker)', async () => {
  UF.resetIndexPacing();
  let t = 10_000;
  const b = { WAYBACK_CDX: UF.INDEX_BREAKER_LIMIT, 'WAYBACK_CDX:openUntil': 5_000, 'WAYBACK_CDX:cooldownMs': 600000 };
  await assert.rejects(UF.fetchIndexWithRetry('q', { indexBreaker: b, fetchText: async () => 'ok' }, { method: 'WAYBACK_CDX', now: () => t, sleep: async () => {}, budget: { deadlineMs: Date.now() + 100 } }), (e) => e.timeBudget === true);
  assert.equal(b['WAYBACK_CDX:openUntil'], t, 'the next review may probe at once');
  UF.resetIndexPacing();
});

// BRO-8690 (2026-12-03 nightly, measured): the loop spends ~60 min on other
// strategies and serial in-place searches before it reaches the free-only
// URL_FIND items. With lookahead 3 x concurrency the pool did 24 of its 120
// planned searches, then sat idle; URL_FIND ended at 52 for the night.
test('lookahead: every planned free search may run ahead (not 3 x concurrency); env override; floor 3 x concurrency', () => {
  assert.equal(urlFindLookahead({}, { concurrency: 8, eligible: 120 }), 120);
  assert.equal(urlFindLookahead({}, { concurrency: 8, eligible: 5 }), 24, 'never below 3 x concurrency');
  assert.equal(urlFindLookahead({ GAP_URL_FIND_LOOKAHEAD: '40' }, { concurrency: 8, eligible: 120 }), 40);
  assert.equal(urlFindLookahead({ GAP_URL_FIND_LOOKAHEAD: '2' }, { concurrency: 8, eligible: 120 }), 8, 'never below concurrency');
  assert.equal(urlFindLookahead({ GAP_URL_FIND_LOOKAHEAD: 'x' }, { concurrency: 8, eligible: 120 }), 120);
});

test('throughput (12-03 shape): 120 free searches at the end of a long loop are all done by the time the loop gets there', async () => {
  // 60 slow other items first (the loop's own work), then 120 pooled free URL_FIND items.
  const work = [];
  for (let i = 0; i < 60; i++) work.push({ strategy: 'ARCHIVE', i });
  for (let i = 0; i < 120; i++) work.push({ strategy: 'URL_FIND', urlFindFreeOnly: true, i });
  const eligible = (c) => c.strategy === 'URL_FIND' && c.urlFindFreeOnly === true;
  const run = async (lookahead) => {
    const pool = createUrlFindPool(work, { concurrency: 8, lookahead, eligible, start: async () => { await delay(5); return { ok: false }; } });
    let readyOnArrival = 0;
    for (let i = 0; i < work.length; i++) {
      pool.advance(i);
      if (!eligible(work[i])) { await delay(4); continue; } // 60 x 4ms of other work: room for 120 x 5ms / 8
      if (pool.state(i) === 'done') readyOnArrival++;
      await pool.take(i);
    }
    return readyOnArrival;
  };
  const old = await run(24);
  const now = await run(urlFindLookahead({}, { concurrency: 8, eligible: work.filter(eligible).length }));
  assert.ok(old <= 24, `old lookahead: ${old} ready`);
  assert.ok(now >= 100, `new lookahead: ${now} of 120 ready when the loop arrives (cost the slice nothing)`);
});

test('in-place budgets: off by default (normal budgets, operator env wins); opt-in per method via env', () => {
  assert.equal(inPlaceMethodBudgets({}), null);
  assert.equal(inPlaceMethodBudgets({ GAP_URL_FIND_INPLACE_WAYBACK_CDX_BUDGET_MS: '0' }), null);
  assert.equal(inPlaceMethodBudgets({ GAP_URL_FIND_INPLACE_WAYBACK_CDX_BUDGET_MS: 'x' }), null);
  assert.deepEqual(inPlaceMethodBudgets({ GAP_URL_FIND_INPLACE_WAYBACK_CDX_BUDGET_MS: '60000' }), { WAYBACK_CDX: 60000 });
});

test('urlFind passes per-method budgets to runMethod (in place), and none when not given (pooled)', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-budget-'));
  fs.mkdirSync(path.join(tmp, 'julie-west-end-2018'));
  const fp = path.join(tmp, 'julie-west-end-2018', 'telegraph--x.json');
  fs.writeFileSync(fp, JSON.stringify({ showId: 'julie-west-end-2018', outletId: 'telegraph', criticName: 'X Y', url: null, fullText: 'short' }));
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const orig = UF.runMethod;
  const seen = [];
  UF.runMethod = async (m, ctx) => { seen.push([m, ctx.budgetMs]); return { candidates: [], tried: [], error: null }; };
  try {
    const opts = { dir: tmp, rootDir: root, methods: ['WAYBACK_CDX', 'SLUG_GUESS'], freeOnly: true };
    await S.urlFind({ filePath: fp, showId: 'julie-west-end-2018' }, { ...opts, budgets: inPlaceMethodBudgets({ GAP_URL_FIND_INPLACE_WAYBACK_CDX_BUDGET_MS: '60000' }) }, { indexBreaker: {}, gate: async () => ({ ok: false }) });
    assert.deepEqual(Object.fromEntries(seen.splice(0)), { WAYBACK_CDX: 60000, SLUG_GUESS: undefined });
    await S.urlFind({ filePath: fp, showId: 'julie-west-end-2018' }, opts, { indexBreaker: {}, gate: async () => ({ ok: false }) });
    assert.deepEqual(Object.fromEntries(seen.splice(0)), { WAYBACK_CDX: undefined, SLUG_GUESS: undefined });
  } finally { UF.runMethod = orig; fs.rmSync(tmp, { recursive: true, force: true }); }
});
