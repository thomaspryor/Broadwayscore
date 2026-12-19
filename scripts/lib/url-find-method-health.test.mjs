// BRO-8841: method alerts judge the latest runs, and a minority failure class never labels the alert.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const H = require('./url-find-method-health.js');
const NOW = Date.parse('2026-12-06T08:00:00Z');
const row = (ts, method, st, err) => ({ ts, strategy: 'URL_FIND', detail: { methods: { [method]: st }, methodErrors: err ? { [method]: err } : {} } });
const many = (n, startIso, method, st, err) => Array.from({ length: n }, (_, i) => row(new Date(Date.parse(startIso) + i * 1000).toISOString(), method, st, err));

test('a route fixed mid-window stops alerting (COMMON_CRAWL 2026-12-06 shape)', () => {
  const rows = [
    ...many(1500, '2026-12-05T15:00:00Z', 'COMMON_CRAWL', 'error', 'COMMON_CRAWL blocked_us: fetch failed'),
    ...many(300, '2026-12-06T07:00:00Z', 'COMMON_CRAWL', 'no_candidates'),
  ];
  assert.deepEqual(H.urlFindMethodErrorRates(rows, { nowMs: NOW }), []);
});

test('a route still failing in its latest runs alerts', () => {
  const rows = [
    ...many(20, '2026-12-05T15:00:00Z', 'WAYBACK_CDX', 'no_candidates'),
    ...many(80, '2026-12-06T07:00:00Z', 'WAYBACK_CDX', 'error', 'WAYBACK_CDX method_time_budget'),
  ];
  const out = H.urlFindMethodErrorRates(rows, { nowMs: NOW });
  assert.equal(out.length, 1);
  assert.equal(out[0].method, 'WAYBACK_CDX');
  assert.equal(out[0].recentErrored, H.RECENT_RUNS);
});

test('label is the majority class: one blocked_us row among time-budget failures is not "blocking us"', () => {
  const rows = [
    row('2026-12-06T07:00:00Z', 'WAYBACK_CDX', 'error', '[index_down_this_run] WAYBACK_CDX blocked_us: fetch failed'),
    ...many(40, '2026-12-06T07:01:00Z', 'WAYBACK_CDX', 'error', 'WAYBACK_CDX method_time_budget'),
  ];
  const [b] = H.urlFindMethodErrorRates(rows, { nowMs: NOW });
  assert.equal(b.failureClass, 'time_budget');
  assert.equal(b.failureLabel, 'running out of time');
});

test('a real majority block keeps its label', () => {
  const rows = many(30, '2026-12-06T07:00:00Z', 'COMMON_CRAWL', 'error', 'COMMON_CRAWL blocked_us: fetch failed');
  const [b] = H.urlFindMethodErrorRates(rows, { nowMs: NOW });
  assert.equal(b.failureLabel, 'blocking us');
});

test('a new outage after a busy good day still alerts (reviewer finding)', () => {
  const rows = [
    ...many(1000, '2026-12-05T15:00:00Z', 'COMMON_CRAWL', 'no_candidates'),
    ...many(60, '2026-12-06T07:00:00Z', 'COMMON_CRAWL', 'error', 'COMMON_CRAWL blocked_us: fetch failed'),
  ];
  const [b] = H.urlFindMethodErrorRates(rows, { nowMs: NOW });
  assert.equal(b && b.method, 'COMMON_CRAWL');
  assert.equal(b.failureLabel, 'blocking us');
});

test('the label comes from the recent failures, not an older fixed burst', () => {
  const rows = [
    ...many(500, '2026-12-05T15:00:00Z', 'WAYBACK_CDX', 'error', 'WAYBACK_CDX blocked_us: fetch failed'),
    ...many(60, '2026-12-06T07:00:00Z', 'WAYBACK_CDX', 'error', 'WAYBACK_CDX method_time_budget'),
  ];
  const [b] = H.urlFindMethodErrorRates(rows, { nowMs: NOW });
  assert.equal(b.failureLabel, 'running out of time');
});
