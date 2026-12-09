// BRO-8862 class guards: archives failing under the 16-shard sweep load.
//  1. A URL_FIND row whose Wayback / Common Crawl lookup errored (or is still pending) is never a clean pass.
//  2. One data.commoncrawl.org 403 does not latch Common Crawl down: it is a short shared backoff, retried.
//  3. A busy index (answers in the window) does not open the run-wide breaker on 8 failures in a row.
//  4. Time queued behind the shared limiter is bounded by the 3x cap, not the per-query share of the budget.
//  5. The Wayback prefix lane (low priority) never takes a slot ahead of a queued exact lookup.
// Red on main before BRO-8862 (tests 1, 2, 4, 5, 6 failed there; 3 guards existing behavior), green after.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const RE = require('./gap-route-exhaustion.js');
const UF = require('./gap-url-find.js');
const RL = require('./archive-rate-limiter.js');

const ok = { AGG_LINK: 'no_candidates', OUTLET_SITEMAP: 'not_applicable', WAYBACK_CDX: 'no_candidates', COMMON_CRAWL: 'no_candidates', SERP: 'no_candidates', SLUG_GUESS: 'not_applicable' };
const row = (methods, daysAgo = 1, methodErrors = {}) => ({
  strategy: 'URL_FIND', outcome: 'no_evidence', reason: 'url_not_found', ts: new Date(Date.now() - daysAgo * 864e5).toISOString(), runId: `r${daysAgo}`,
  detail: { policy: UF.URL_FIND_POLICY, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods, methodErrors },
});

test('a URL_FIND row with an errored or (un-itemized) pending archive method is not a clean pass', () => {
  assert.equal(RE.cleanAttempt(row(ok)).clean, true, 'control: every method answered');
  for (const [m, st, err] of [
    ['COMMON_CRAWL', 'error', 'index_down_this_run'],
    ['COMMON_CRAWL', 'error', 'COMMON_CRAWL partial: 3/4 queries failed'],
    ['WAYBACK_CDX', 'error', 'WAYBACK_CDX method_time_budget'],
    // BRO-9097: a row with no waybackQueue breakdown (written before it) cannot show every query was queued
    ['WAYBACK_CDX', 'pending_index', null],
    ['WAYBACK_CDX', 'pending_index', 'WAYBACK_CDX partial: 1/2 queries failed'],
    // Common Crawl has no lane: pending is never its answer
    ['COMMON_CRAWL', 'pending_index', null],
  ]) {
    const r = row({ ...ok, [m]: st }, 1, err ? { [m]: err } : {});
    assert.equal(RE.cleanAttempt(r).clean, false, `${m}=${st} must not count clean`);
  }
  assert.equal(RE.cleanAttempt(row({ ...ok, COMMON_CRAWL: 'not_applicable' })).clean, true, 'not_applicable is an answer');
  // The sweep shape: three passes with archives errored never exhaust the route, even with SERP + AGG_LINK answering.
  const down = { ...ok, WAYBACK_CDX: 'error', COMMON_CRAWL: 'error' };
  const ex = RE.routeExhaustion([row(down, 3), row(down, 2), row(down, 1)], 'URL_FIND');
  assert.equal(ex.clean, 0);
  assert.equal(ex.exhausted, false);
});

test('one data.commoncrawl.org 403 is a short shared backoff, not a refusal, and the retry answers', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bro8862-'));
  try {
    let t = 1_000_000;
    const now = () => t;
    const sleep = async (ms) => { t += ms; };
    let calls = 0;
    const fetchImpl = async () => { calls++; return calls === 1 ? new Response('', { status: 403 }) : new Response('abc', { status: 206, headers: { 'content-range': 'bytes 0-2/3' } }); };
    const url = 'https://data.commoncrawl.org/cc-index/collections/CC-MAIN-2024-10/indexes/cluster.idx';
    await assert.rejects(RL.rateLimitedFetch(url, {}, { fetchImpl, dir, now, sleep }), (e) => e.rateLimited === true && e.status === 429);
    const s = JSON.parse(require('fs').readFileSync(path.join(dir, `${RL.CC_DATA}.json`), 'utf8'));
    assert.ok(s.backoffMs <= 15000, `CC data backoff starts short (${s.backoffMs}ms)`);
    const r = await RL.rateLimitedFetch(url, {}, { fetchImpl, dir, now, sleep });
    assert.equal(r.status, 206);
    // A socket the server dropped under load is the same "slow down", never a breaker failure.
    const drop = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
    assert.equal(RL.isConnectLoadFailure(drop, RL.CC_DATA), true);
    assert.equal(RL.isConnectLoadFailure(drop, RL.WAYBACK), false, 'Wayback keeps its breaker for real outages');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fetchIndexWithRetry: a rate-limited Common Crawl try is retried and never opens the breaker', async () => {
  const breaker = {};
  let n = 0;
  const deps = { indexBreaker: breaker, fetchText: async () => { if (++n === 1) throw RL.rateLimitedError(RL.CC_DATA, 'HTTP 403 (shared backoff 15s)'); return 'answer'; } };
  const out = await UF.fetchIndexWithRetry('https://index.commoncrawl.org/CC-MAIN-2024-10-index?url=x', deps, { method: 'COMMON_CRAWL', sleep: async () => {}, baseMs: 0 });
  assert.equal(out, 'answer');
  assert.equal(UF.indexBreakerOpen('COMMON_CRAWL', { breaker }), false);
});

test('a busy index (answers in the window) is not latched down by 8 failures in a row; a dead one still is', async () => {
  const q = 'https://index.commoncrawl.org/CC-MAIN-2024-10-index?url=x';
  const run = async (breaker, fail) => {
    const deps = { indexBreaker: breaker, fetchText: async () => { if (fail) { const e = new Error('HTTP 503'); e.status = 503; throw e; } return 'ok'; }, proxyProbe: null };
    try { await UF.fetchIndexWithRetry(q, deps, { method: 'COMMON_CRAWL', sleep: async () => {}, baseMs: 0, tries: 1 }); } catch (_) { /* counted */ }
  };
  const busy = {};
  for (let i = 0; i < 12; i++) await run(busy, false);
  for (let i = 0; i < UF.INDEX_BREAKER_LIMIT; i++) await run(busy, true);
  assert.equal(UF.indexBreakerOpen('COMMON_CRAWL', { breaker: busy }), false, '8 failures after 12 answers: not sustained');
  const dead = {};
  for (let i = 0; i < UF.INDEX_BREAKER_LIMIT; i++) await run(dead, true);
  assert.equal(UF.indexBreakerOpen('COMMON_CRAWL', { breaker: dead }), true, 'no answers at all: down');
  // Sustained failure on the busy one still opens it eventually (3 of every 4 recent tries failing).
  for (let i = 0; i < UF.INDEX_BREAKER_WINDOW && !UF.indexBreakerOpen('COMMON_CRAWL', { breaker: busy }); i++) await run(busy, true);
  assert.equal(UF.indexBreakerOpen('COMMON_CRAWL', { breaker: busy }), true);
});

test('queue wait in the shared limiter is bounded by the 3x cap, not the per-query share of the budget', async () => {
  let seen = null;
  const deps = { indexBreaker: {}, fetchText: async (_q, o) => { seen = o.maxWaitMs; return 'ok'; } };
  const t = Date.now();
  await UF.fetchIndexWithRetry('https://web.archive.org/cdx/search/cdx?url=x', deps, { method: 'WAYBACK_CDX', budget: { deadlineMs: t + 10000, maxDeadlineMs: t + 60000 } });
  assert.ok(seen > 30000, `maxWaitMs ${seen} must reach toward the 3x cap (was the 10s share)`);
});

test('the low-priority prefix lane never takes a Wayback slot ahead of a queued exact lookup', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bro8862-'));
  try {
    mkdirSync(dir, { recursive: true });
    let t = 5_000_000;
    const gap = 3000;
    writeFileSync(path.join(dir, `${RL.WAYBACK}.json`), JSON.stringify({ nextSlotMs: t + 10 * gap, backoffUntilMs: 0, backoffMs: 0 }));
    let hi = null;
    let first = true;
    const now = () => t;
    const sleep = async (ms) => {
      if (first) { first = false; hi = await RL.acquire(RL.WAYBACK, { gapMs: gap, dir, now, sleep: async (m) => { t += 0 * m; } }); }
      t += ms;
    };
    const lo = await RL.acquire(RL.WAYBACK, { gapMs: gap, dir, now, sleep, priority: 'low' });
    assert.ok(hi, 'the exact lookup queued while the lane waited');
    assert.ok(lo.slotMs > hi.slotMs, `lane slot ${lo.slotMs} must come after the exact lookup's ${hi.slotMs}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ship-check follow-ups (Codex + Claude reviewers, 2026-12-07)
test('low priority honors maxWaitMs and ages into the normal queue instead of starving', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bro8862-'));
  try {
    let t = 7_000_000;
    const gap = 3000;
    const now = () => t;
    const file = path.join(dir, `${RL.WAYBACK}.json`);
    writeFileSync(file, JSON.stringify({ nextSlotMs: t + 3 * gap, backoffUntilMs: 0, backoffMs: 0 }));
    await assert.rejects(RL.acquire(RL.WAYBACK, { gapMs: gap, dir, now, sleep: async (m) => { t += m; }, priority: 'low', maxWaitMs: 0 }), (e) => e.waitTooLong === true);
    // A queue that never drains (every poll a driver reserves again): the lane still gets a slot after the defer limit.
    const sleep = async (m) => { t += m; const s = JSON.parse(require('fs').readFileSync(file, 'utf8')); s.nextSlotMs = t + 3 * gap; writeFileSync(file, JSON.stringify(s)); };
    const got = await RL.acquire(RL.WAYBACK, { gapMs: gap, dir, now, sleep, priority: 'low' });
    assert.ok(got.waitedMs >= RL.LOW_PRIORITY_MAX_DEFER_MS, `aged after ${got.waitedMs}ms`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a breaker that already opened is not closed by the not-sustained clamp', async () => {
  const q = 'https://index.commoncrawl.org/CC-MAIN-2024-10-index?url=x';
  const b = { COMMON_CRAWL: UF.INDEX_BREAKER_LIMIT, 'COMMON_CRAWL:openUntil': 1, 'COMMON_CRAWL:cooldownMs': 600000, 'COMMON_CRAWL:win': Array(19).fill(0) };
  // cool-down expired: this caller probes; its failure must re-open (never clamp shut)
  const deps = { indexBreaker: b, fetchText: async () => { const e = new Error('HTTP 503'); e.status = 503; throw e; } };
  await assert.rejects(UF.fetchIndexWithRetry(q, deps, { method: 'COMMON_CRAWL', sleep: async () => {}, baseMs: 0 }));
  assert.equal(UF.indexBreakerOpen('COMMON_CRAWL', { breaker: b }), true);
});

test('a Common Crawl file lookup has ONE queue allowance, not one per range read', async () => {
  const Z = require('./cc-zipnum-index.js');
  const seen = [];
  // First read returns a tiny cluster.idx (one block), second read is that block: each waits 4s in the queue.
  const line = 'com,example)/ 20240101000000\tcdx-00000.gz\t0\t100\t1\n';
  const fetchRange = async (_u, _a, _b, o) => { seen.push(o.maxWaitMs); o.onWait(4000); if (seen.length === 1) return { buf: Buffer.from(line.repeat(3)), total: 1000 }; const e = new Error('HTTP 503'); e.status = 503; throw e; };
  await assert.rejects(Z.lookup({ collection: 'CC-MAIN-2024-10', url: 'example.com/x' }, { fetchRange, maxWaitMs: 10000, timeoutMs: 30000, cacheDir: mkdtempSync(path.join(tmpdir(), 'bro8862-cc-')) }));
  assert.deepEqual(seen, [10000, 6000]);
});

test('the exhaustion policy version moved, so v6 terminal records are re-judged under the stricter rule', () => {
  assert.ok(RE.ROUTE_EXHAUSTION_VERSION >= 7);
});
