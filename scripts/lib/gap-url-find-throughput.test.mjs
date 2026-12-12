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
const { createUrlFindPool, urlFindConcurrency, urlFindLookahead, inPlaceMethodBudgets, poolEligible, paidStepPlan, mergePaidCompletion, loopStep, poolShouldStop } = require('./gap-url-find-pool.js');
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
  const ctx = { review: { showId: 'julie-west-end-2018', publishDate: '2018-06-08', outletId: 'telegraph' }, show: null, title: 'Julie', profile, hosts: profile.hosts, budgetMs: 3010, priorCandidates: [{ url: 'https://www.telegraph.co.uk/theatre/what-to-see/vanessa-kirby-crown-jewel-lacklustre-julie-national-theatre/' }, { url: 'https://www.telegraph.co.uk/theatre/what-to-see/julie-review/' }] };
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

// ---- 12-05 regression: the owner raised the paid cap to 300, every planned
// item held a paid slot, the free-only pool filter left the pool empty, and
// one in-place search (~25 min) used the slice: URL_FIND attempted 1 of 230.

test('pool eligibility: every planned URL_FIND item, paid slot or not; never one pending from an earlier round', () => {
  assert.equal(poolEligible({ strategy: 'URL_FIND', urlFindFreeOnly: false, reviewKey: 'a' }), true, 'paid-slot item is pooled (free methods only)');
  assert.equal(poolEligible({ strategy: 'URL_FIND', urlFindFreeOnly: true, reviewKey: 'b' }), true);
  assert.equal(poolEligible({ strategy: 'ARCHIVE', reviewKey: 'c' }), false);
  assert.equal(poolEligible({ strategy: 'URL_FIND', reviewKey: 'd' }, new Set(['d'])), false);
});

test('paid step plan: SERP plus a Bright Data re-read of the links the free pass could not read; only for a paid slot that found nothing', () => {
  const miss = { ok: false, outcome: 'no_evidence', reason: 'url_found_unreadable', methods: { WAYBACK_CDX: 'found_unreadable', SERP: 'skipped_paid' },
    refusedCandidates: ['https://x/404'], foundUnreadable: [{ url: 'https://x/w', code: 'paywalled', method: 'WAYBACK_CDX' }, { url: 'https://x/short', code: 'too_short', method: 'OUTLET_SITEMAP' }],
    paidRetry: [{ url: 'https://x/w', method: 'WAYBACK_CDX' }, { url: 'https://x/t', method: 'OUTLET_SITEMAP' }] };
  const p = paidStepPlan(miss, { paidSlot: true });
  assert.deepEqual(p.methods, ['WAYBACK_CDX', 'OUTLET_SITEMAP', 'SERP']);
  assert.deepEqual(p.seeds, { WAYBACK_CDX: ['https://x/w'], OUTLET_SITEMAP: ['https://x/t'] });
  assert.deepEqual(p.refused.sort(), ['https://x/404', 'https://x/short'], 'SERP never refetches what the free pass handled; seeded links are re-read, not refused');
  assert.equal(paidStepPlan(miss, { paidSlot: false }), null, 'a free-only slot never pays');
  assert.equal(paidStepPlan({ ...miss, ok: true }, { paidSlot: true }), null, 'found free: no paid step');
  assert.equal(paidStepPlan({ ok: false, reason: 'code_error: boom', methods: {} }, { paidSlot: true }), null);
  assert.deepEqual(paidStepPlan(miss, { paidSlot: true, only: ['WAYBACK_CDX'] }).methods, ['WAYBACK_CDX'], 'GAP_URL_FIND_METHODS narrows it');
  assert.equal(paidStepPlan({ ...miss, paidRetry: [], methods: { SERP: 'no_candidates' } }, { paidSlot: true }), null, 'SERP already ran, nothing to re-read');
});

test('merge: a paid find wins; a paid miss keeps re-read methods\' free status (never done from a re-read) and recomputes the outcome', () => {
  const free = { ok: false, outcome: 'no_evidence', reason: 'url_found_unreadable', methods: { AGG_LINK: 'no_candidates', WAYBACK_CDX: 'found_unreadable', SERP: 'skipped_paid' },
    refusedCandidates: ['https://x/a'], foundUnreadable: [{ url: 'https://x/w', code: 'paywalled', method: 'WAYBACK_CDX' }], timings: { WAYBACK_CDX: 100 }, methodErrors: {} };
  const hit = mergePaidCompletion(free, { ok: true, rawText: 'T', url: 'https://x/r', via: 'url-find:SERP:free', foundBy: 'SERP', methods: { SERP: 'found' }, refusedCandidates: [], foundUnreadable: [], timings: { SERP: 9 } }, UF.urlFindOutcome, { seeded: [] });
  assert.equal(hit.ok, true); assert.equal(hit.url, 'https://x/r'); assert.equal(hit.foundBy, 'SERP');
  assert.deepEqual(hit.methods, { AGG_LINK: 'no_candidates', WAYBACK_CDX: 'found_unreadable', SERP: 'found' });
  assert.deepEqual(hit.timings, { WAYBACK_CDX: 100, SERP: 9 });
  // the Bright Data re-read of the walled Wayback link got a 404 (refused on evidence): the link leaves
  // foundUnreadable, but WAYBACK_CDX keeps its free status, never 'candidates_refused' (= done).
  const missed = mergePaidCompletion(free, { ok: false, outcome: 'no_evidence', reason: 'url_not_found', methods: { WAYBACK_CDX: 'candidates_refused', SERP: 'no_candidates' }, refusedCandidates: ['https://x/w'], foundUnreadable: [], timings: { WAYBACK_CDX: 5, SERP: 8 } }, UF.urlFindOutcome, { seeded: ['WAYBACK_CDX'] });
  assert.equal(missed.ok, false);
  assert.equal(missed.methods.SERP, 'no_candidates', 'the ledger sees the paid search ran');
  assert.equal(missed.methods.WAYBACK_CDX, 'found_unreadable');
  assert.deepEqual(missed.refusedCandidates, ['https://x/a', 'https://x/w']);
  assert.deepEqual(missed.foundUnreadable, []);
  assert.deepEqual(missed.timings, { WAYBACK_CDX: 105, SERP: 8 });
  assert.notEqual(missed.reason, 'url_not_found_all_methods');
  // a re-read that found it upgrades the method
  const reread = mergePaidCompletion(free, { ok: true, rawText: 'T', url: 'https://x/w', foundBy: 'WAYBACK_CDX', methods: { WAYBACK_CDX: 'found' }, refusedCandidates: [], foundUnreadable: [] }, UF.urlFindOutcome, { seeded: ['WAYBACK_CDX'] });
  assert.equal(reread.methods.WAYBACK_CDX, 'found');
  // a re-read never replaces the free pass's walled-fallback status (it saw only a few links)
  const wf = mergePaidCompletion({ ...free, methodsIfWalledRefused: { WAYBACK_CDX: 'more_candidates' } },
    { ok: false, methods: { WAYBACK_CDX: 'found_unreadable', SERP: 'no_candidates' }, methodsIfWalledRefused: { WAYBACK_CDX: 'candidates_refused', SERP: 'no_candidates' }, refusedCandidates: [], foundUnreadable: [] }, UF.urlFindOutcome, { seeded: ['WAYBACK_CDX'] });
  assert.deepEqual(wf.methodsIfWalledRefused, { WAYBACK_CDX: 'more_candidates', SERP: 'no_candidates' });
  assert.equal(mergePaidCompletion(free, null, UF.urlFindOutcome), free);
});

test('urlFind: a free-only pass reports links it could not read for want of a paid fetch; seeds re-read them with no index query', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uf-seed-'));
  fs.mkdirSync(path.join(tmp, 'julie-west-end-2018'));
  const fp = path.join(tmp, 'julie-west-end-2018', 'telegraph--x.json');
  fs.writeFileSync(fp, JSON.stringify({ showId: 'julie-west-end-2018', outletId: 'telegraph', criticName: 'X Y', url: null, fullText: 'short' }));
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const origRun = UF.runMethod; const origFetch = UF.fetchCandidateText;
  const ran = []; const fetched = [];
  UF.runMethod = async (m) => { ran.push(m); return { candidates: m === 'WAYBACK_CDX' ? [{ url: 'https://t/a' }, { url: 'https://t/gone' }] : [], tried: [], error: null }; };
  UF.fetchCandidateText = async (url, o) => { fetched.push([url, typeof o.allowBd]); return url === 'https://t/gone' ? { ok: false, tried: ['free:not_found/http_404', 'wayback:no_evidence/no_capture'] } : { ok: false, tried: ['free:non_evidence/timeout'] }; };
  try {
    const opts = { dir: tmp, rootDir: root, methods: ['WAYBACK_CDX'], freeOnly: true };
    const deps = { indexBreaker: {}, gate: async () => ({ ok: false }) };
    const free = await S.urlFind({ filePath: fp, showId: 'julie-west-end-2018' }, opts, deps);
    assert.deepEqual(free.paidRetry.map((r) => r.url), UF.fetchRefusedOnEvidence(['free:not_found/http_404', 'wayback:no_evidence/no_capture']) ? ['https://t/a'] : ['https://t/a', 'https://t/gone']);
    assert.ok(fetched.every(([, bd]) => bd === 'boolean'), 'free pass: no Bright Data');
    ran.length = 0; fetched.length = 0;
    await S.urlFind({ filePath: fp, showId: 'julie-west-end-2018' }, { ...opts, freeOnly: false, seeds: { WAYBACK_CDX: ['https://t/a'] } }, deps);
    assert.deepEqual(ran, [], 'seeded method: no index query');
    assert.deepEqual(fetched, [['https://t/a', 'function']], 'the re-read may reserve Bright Data');
    // a short free read (teaser) the gate refuses is re-read with Bright Data too; a full-length one is not
    UF.fetchCandidateText = async (url) => ({ ok: true, rawText: url === 'https://t/a' ? 'teaser '.repeat(20) : 'x'.repeat(UF.CANDIDATE_MIN_CHARS + 10), html: '', tried: [] });
    const teaser = await S.urlFind({ filePath: fp, showId: 'julie-west-end-2018' }, opts, { indexBreaker: {}, gate: async () => ({ ok: false, code: 'too_short' }) });
    assert.deepEqual(teaser.paidRetry.map((r) => r.url), ['https://t/a']);
  } finally { UF.runMethod = origRun; UF.fetchCandidateText = origFetch; fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('loop step: defer running/queued pooled searches while other work is left; drain re-defers a running one behind a finished one', () => {
  assert.equal(loopStep({ poolState: 'running', workLeftAfter: 5 }), 'defer');
  assert.equal(loopStep({ poolState: 'none', queued: true, workLeftAfter: 5 }), 'defer', 'pooled, not started yet');
  assert.equal(loopStep({ poolState: 'done', workLeftAfter: 5 }), 'ready');
  assert.equal(loopStep({ poolState: 'running', workLeftAfter: 0 }), 'ready', 'nothing else left: wait for it');
  assert.equal(loopStep({ poolState: 'running', deferred: true, workLeftAfter: 3 }), 'ready', 'deferred once, nothing finished or running behind it: wait on it');
  assert.equal(loopStep({ poolState: 'running', deferred: true, workLeftAfter: 3, laterRunning: true }), 'wait', 'others running too: wait for the first to finish');
  assert.equal(loopStep({ poolState: 'running', deferred: true, workLeftAfter: 3, laterDone: true }), 'defer', 'a finished one is waiting behind it');
  assert.equal(loopStep({ poolState: 'none', queued: true, deferred: true, workLeftAfter: 3 }), 'ready', 'deferred, not started: start it now');
  assert.equal(loopStep({ poolState: 'none', sliceSpent: false }), 'inplace');
  assert.equal(loopStep({ poolState: 'none', sliceSpent: true }), 'skip');
  assert.equal(loopStep({ poolState: 'running', sliceSpent: true, workLeftAfter: 0 }), 'ready', 'a started search is never thrown away for the slice');
});

test('pool: a deferred item the loop went past is still started (keep); items passed and not kept never are, even after a kept one', async () => {
  const work = Array.from({ length: 8 }, (_, i) => ({ id: i, strategy: 'URL_FIND' }));
  const started = [];
  const pool = createUrlFindPool(work, { concurrency: 1, lookahead: 8, eligible: () => true, start: async (c) => { started.push(c.id); await delay(2); return { ok: false }; } });
  pool.advance(0); // starts 0
  assert.equal(pool.queued(1), true);
  pool.keep(1); // deferred
  pool.advance(4); // the loop went past 1, 2, 3
  assert.equal(pool.queued(1), true, 'kept: still queued');
  assert.equal(pool.queued(2), false, 'passed and not kept');
  for (let n = 0; n < 6; n++) { await delay(4); await tick(); }
  assert.ok(started.includes(1), `kept item started: ${started}`);
  assert.ok(!started.includes(2) && !started.includes(3), `skipped items never started: ${started}`);
  assert.ok(started.includes(4), `the loop's current item follows: ${started}`);
});

// The driver loop's URL_FIND scheduling at 1/60000 scale (1 ms = 1 min): a
// 15 ms slice, 230 paid-slot items among 920 other items, searches of 3 ms,
// one of 25 ms (the 12-05 search). Decisions come from the driver's own
// loopStep/paidStepPlan; `legacy` replays the pre-fix driver (free-only pool
// filter, no deferral, the slice stops the pool).
async function simulate({ legacy = false, paidStepMs = 0 }) {
  const work = [];
  for (let i = 0; i < 1150; i++) work.push(i % 5 === 3 ? { strategy: 'URL_FIND', urlFindFreeOnly: false, reviewKey: `k${i}` } : { strategy: 'OTHER' });
  let n = 0;
  for (const c of work) if (c.strategy === 'URL_FIND') c.ms = n++ === 0 ? 25 : 3;
  const SLICE = 15;
  const eligible = legacy ? (c) => c.strategy === 'URL_FIND' && c.urlFindFreeOnly === true : (c) => poolEligible(c);
  const pool = createUrlFindPool(work, { concurrency: 8, lookahead: work.filter(eligible).length, eligible,
    start: async (c) => { await delay(c.ms); return { ok: false, outcome: 'no_evidence', reason: 'url_not_found', methods: { SERP: 'skipped_paid' }, paidRetry: [] }; } });
  let spent = 0; let attempted = 0; let skipped = 0; let waits = 0;
  const order = work.map((_, i) => i); const deferred = new Set();
  for (let k = 0; k < order.length; k++) {
    const i = order[k]; const c = work[i];
    pool.advance(i);
    if (c.strategy !== 'URL_FIND') { if (legacy && spent >= SLICE) pool.stop(); if (i % 20 === 0) await delay(1); continue; }
    const st = pool.state(i);
    let step;
    if (legacy) { step = st === 'done' ? 'ready' : st !== 'none' ? 'ready' : spent >= SLICE ? 'skip' : 'inplace'; if (st !== 'done' && spent >= SLICE) { pool.stop(); if (st === 'none') step = 'skip'; } }
    else {
      const later = st === 'running' && deferred.has(i) ? order.slice(k + 1) : [];
      const laterRunning = later.filter((j) => pool.state(j) === 'running');
      step = loopStep({ poolState: st, queued: pool.queued(i), deferred: deferred.has(i), workLeftAfter: order.length - k - 1, laterDone: later.some((j) => pool.state(j) === 'done'), laterRunning: laterRunning.length > 0, sliceSpent: spent >= SLICE });
      if (step === 'defer') { deferred.add(i); pool.keep(i); order.push(i); continue; }
      if (step === 'wait') { waits++; await pool.waitAny([i, ...laterRunning]); order.push(i); continue; }
    }
    if (step === 'skip') { skipped++; continue; }
    attempted++;
    const t0 = Date.now();
    const got = step === 'ready' ? await pool.take(i) : (await delay(c.ms), null);
    const uncharged = step === 'ready' && !legacy && k >= work.length ? Date.now() - t0 : 0;
    if (paidStepMs && step === 'ready' && paidStepPlan(got, { paidSlot: true }) && spent + (Date.now() - t0 - uncharged) < SLICE) await delay(paidStepMs);
    spent += Date.now() - t0 - uncharged;
  }
  return { attempted, skipped, waits };
}

test('throughput (12-05 shape): all-paid-slot night, one 25-min search: all 230 attempted; the pre-fix driver does a handful', async () => {
  const before = await simulate({ legacy: true });
  const after = await simulate({});
  assert.ok(before.attempted <= 5, `pre-fix: ${before.attempted} attempted (12-05 real: 1)`);
  assert.equal(after.attempted, 230, `fixed: ${after.attempted} attempted, ${after.skipped} skipped`);
});

test('pool stop: by the run time budget (10 min reserve, a third for short runs), never by the slice', () => {
  const M = 60000;
  assert.equal(poolShouldStop({ elapsedMs: 50 * M, budgetMs: 90 * M }), false);
  assert.equal(poolShouldStop({ elapsedMs: 81 * M, budgetMs: 90 * M }), true);
  assert.equal(poolShouldStop({ elapsedMs: 10 * M, budgetMs: 20 * M }), false);
  assert.equal(poolShouldStop({ elapsedMs: 14 * M, budgetMs: 20 * M }), true);
  assert.equal(poolShouldStop({ elapsedMs: 5, budgetMs: 0 }), false);
});

test('throughput (12-05 shape) with a paid step on every item: the paid steps are slice-bounded, free searches still all run', async () => {
  const r = await simulate({ paidStepMs: 1 });
  assert.equal(r.attempted, 230, `${r.attempted} attempted`);
});

// ---- class guard: a starved link search raises an ACTION alert on the nightly row.
const NR = require('./gap-recovery-nightly.js');

test('url_find_starved: 12-05 (1 of 230) and 12-02 (8 of 36) alert; 12-04 (49 of 132) and tiny plans do not; early stops have their own lines', () => {
  assert.equal(NR.urlFindStarvedAlert({ planned: 230, attempted: 1 }).key, 'url_find_starved');
  assert.equal(NR.urlFindStarvedAlert({ planned: 132, attempted: 49 }), null);
  assert.equal(NR.urlFindStarvedAlert({ planned: 36, attempted: 8 }).key, 'url_find_starved', '12-02 (8 of 36 slots), the night this card was filed on');
  assert.equal(NR.urlFindStarvedAlert({ planned: 36, attempted: 35 }), null);
  assert.equal(NR.urlFindStarvedAlert({ planned: 12, attempted: 0 }), null, 'too small a plan to judge');
  assert.equal(NR.urlFindStarvedAlert({ planned: 230, attempted: 1, ceilingHit: true }), null);
  assert.equal(NR.urlFindStarvedAlert({ planned: 230, attempted: 1, timeBudgetHit: true }), null);
  assert.equal(NR.urlFindStarvedAlert({ planned: null, attempted: 1 }), null, 'old summaries without the count: no alert');
  assert.equal(NR.urlFindStarvedAlert({ planned: 230, attempted: 1, stoppedEarly: true }), null, 'kill switch / lost parent / error stop');
});

test('nightly row carries urlFindPlanned/urlFindSliceSkipped and raises url_find_starved from the driver summary', () => {
  const row = NR.buildNightlyRow({ runId: 'r', status: 'ran', counts: null, ceiling: 200, nowMs: Date.parse('2026-12-05T07:32:51Z'),
    summary: { attempted: 942, accepted: 7, urlFindPlanned: 230, urlFindSliceSkipped: 216, byStrategy: { URL_FIND: { attempted: 1, accepted: 0, outcomes: {} } } } });
  assert.equal(row.urlFindPlanned, 230);
  assert.equal(row.urlFindSliceSkipped, 216);
  assert.ok(row.alerts.some((a) => a.key === 'url_find_starved'), JSON.stringify(row.alerts));
  const ok = NR.buildNightlyRow({ runId: 'r', status: 'ran', counts: null, ceiling: 200, nowMs: Date.parse('2026-12-07T07:32:51Z'),
    summary: { attempted: 942, urlFindPlanned: 230, urlFindSliceSkipped: 0, byStrategy: { URL_FIND: { attempted: 210, accepted: 4, outcomes: {} } } } });
  assert.ok(!ok.alerts.some((a) => a.key === 'url_find_starved'));
  const killed = NR.buildNightlyRow({ runId: 'r', status: 'ran', counts: null, ceiling: 200, nowMs: Date.parse('2026-12-07T07:32:51Z'),
    summary: { attempted: 3, urlFindPlanned: 230, killSwitchStop: true, byStrategy: { URL_FIND: { attempted: 1, accepted: 0, outcomes: {} } } } });
  assert.ok(!killed.alerts.some((a) => a.key === 'url_find_starved'), 'kill-switch stop has no starved line');
});
