// BRO-9021: circuit breaker, pacing and miss cache for trade-search routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { routeBreaker, paceDelay, classifyOutcome, createRunBreaker, newRouteState } = require('./trade-search-breaker.js');
const { searchTrade, discoverFreeFirst } = require('./trade-search.js');

test('opens after 2 consecutive 429s, not after 1', () => {
  let s = routeBreaker(newRouteState(), '429');
  assert.equal(s.open, false);
  s = routeBreaker(s, '429');
  assert.equal(s.open, true);
});

test('a non-429 outcome resets the streak', () => {
  let s = routeBreaker(newRouteState(), '429');
  s = routeBreaker(s, 'miss');
  s = routeBreaker(s, '429');
  assert.equal(s.open, false);
  assert.equal(s.consecutive429, 1);
});

test('open stays open and input is not mutated', () => {
  const open = { consecutive429: 2, open: true, lastCallAt: 0 };
  assert.equal(routeBreaker(open, 'ok').open, true);
  const s0 = newRouteState();
  routeBreaker(s0, '429');
  assert.equal(s0.consecutive429, 0);
});

test('paceDelay waits out the remaining gap', () => {
  assert.equal(paceDelay(newRouteState(), 5000), 0);
  assert.equal(paceDelay({ lastCallAt: 1000 }, 1400, { gapMs: 1000 }), 600);
  assert.equal(paceDelay({ lastCallAt: 1000 }, 3000, { gapMs: 1000 }), 0);
});

test('classifyOutcome', () => {
  assert.equal(classifyOutcome(new Error('HTTP 429 https://x'), null), '429');
  assert.equal(classifyOutcome(new Error('HTTP 403 https://x'), null), 'error');
  assert.equal(classifyOutcome(null, []), 'miss');
  assert.equal(classifyOutcome(null, [{}]), 'ok');
});

const MONEY_TEXT = 'Hamilton Test Show has recouped its investors capital in full after a long run on Broadway this year.';
const mkRoutes = (calls) => [
  { name: 'Flaky', run: async (t) => { calls.flaky++; throw new Error('HTTP 429 https://flaky'); } },
  { name: 'Good', run: async (t) => { calls.good++; return [{ source: 'Good', url: `https://g/${t}`, date: null, text: MONEY_TEXT }]; } },
];

test('discoverFreeFirst stops calling a route after 2 straight 429s and keeps the others', async () => {
  const calls = { flaky: 0, good: 0 };
  const routes = mkRoutes(calls);
  const shows = ['Hamilton Test Show', 'Hamilton Test Show', 'Hamilton Test Show', 'Hamilton Test Show'].map((title) => ({ title }));
  const breaker = createRunBreaker({ gapMs: 0 });
  const search = (title, o) => searchTrade(title, { ...o, routes, get: async () => null });
  const out = await discoverFreeFirst(shows, { search, breaker, delayMs: 0 });
  assert.equal(calls.flaky, 2);
  assert.equal(calls.good, 4);
  assert.equal(out.freeAnswered, 4);
  assert.match(out.results[3].errors[0].error, /circuit open/);
});

test('a route that missed a title is not asked again for it', async () => {
  let n = 0;
  const routes = [{ name: 'Empty', run: async () => { n++; return []; } }];
  const breaker = createRunBreaker({ gapMs: 0 });
  await searchTrade('Same Show', { routes, breaker });
  await searchTrade('Same Show', { routes, breaker });
  await searchTrade('Other Show', { routes, breaker });
  assert.equal(n, 2);
});

test('pacing sleeps between calls to the same route', async () => {
  let t = 0; const slept = [];
  const breaker = createRunBreaker({ gapMs: 1000, now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; } });
  await breaker.pace('R'); t += 200; await breaker.pace('R');
  assert.deepEqual(slept, [800]);
});

test('without a breaker searchTrade behaves as before', async () => {
  const calls = { flaky: 0, good: 0 };
  const r = await searchTrade('Hamilton Test Show', { routes: mkRoutes(calls), get: async () => null });
  assert.equal(r.hits.length >= 1, true);
  assert.equal(r.errors.length, 1);
});

test('429s on per-article gets that the route swallows still open the breaker', async () => {
  let articleCalls = 0;
  const get = async (url) => { if (url.includes('/post/')) { articleCalls++; throw new Error(`HTTP 429 ${url}`); } return { posts: [1, 2, 3] }; };
  const routes = [{ name: 'Journal', run: async (t, g) => { await g('https://x/archive'); for (const i of [1, 2, 3]) { try { await g(`https://x/post/${i}`); } catch { /* swallowed like broadwayJournal */ } } return []; } }];
  const breaker = createRunBreaker({ gapMs: 0 });
  const r1 = await searchTrade('A Show', { routes, breaker, get });
  assert.equal(breaker.isOpen('Journal'), true);
  assert.equal(articleCalls, 2, 'third article request is refused once open');
  assert.equal(r1.hits.length, 0);
  const r2 = await searchTrade('B Show', { routes, breaker, get });
  assert.match(r2.errors[0].error, /circuit open/);
  assert.equal(articleCalls, 2);
});

test('a call with swallowed errors is not cached as a miss', async () => {
  let n = 0;
  const get = async () => { throw new Error('HTTP 500 x'); };
  const routes = [{ name: 'R', run: async (t, g) => { n++; try { await g('u'); } catch { /* swallowed */ } return []; } }];
  const breaker = createRunBreaker({ gapMs: 0 });
  await searchTrade('Same', { routes, breaker, get });
  await searchTrade('Same', { routes, breaker, get });
  assert.equal(n, 2);
});

test('every request in a multi-get route is paced', async () => {
  let t = 0; const slept = [];
  const breaker = createRunBreaker({ gapMs: 1000, now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; } });
  const routes = [{ name: 'R', run: async (title, g) => { await g('a'); await g('b'); await g('c'); return []; } }];
  await searchTrade('S', { routes, breaker, get: async () => ({}) });
  assert.deepEqual(slept, [1000, 1000]);
});

test('a route that makes no request is never paced', async () => {
  let t = 0; const slept = [];
  const breaker = createRunBreaker({ gapMs: 1000, now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; } });
  const routes = [{ name: 'Ghost', run: async () => [] }];
  await searchTrade('S', { routes, breaker });
  await searchTrade('S2', { routes, breaker });
  assert.deepEqual(slept, []);
});

test('concurrent callers queue on the pacing slot', async () => {
  const slept = [];
  const breaker = createRunBreaker({ gapMs: 1000, now: () => 0, sleep: async (ms) => { slept.push(ms); } });
  await Promise.all([breaker.pace('R'), breaker.pace('R'), breaker.pace('R')]);
  assert.deepEqual(slept, [1000, 2000]);
});
