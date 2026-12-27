// BRO-8795: the SD credit check must not project a month of burn from 1-4
// days of usage (it spreads them over 5), but must still alarm on a real
// early-cycle incident.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { evaluateScrapingdogCredits } = require('./scrapingdog-ack.js');

const TODAY = '2026-12-05';
const LIMIT = 5_181_000;

test('2026-12-05 press-night false alarm: 95% left, day 1 of cycle -> pass', () => {
  const r = evaluateScrapingdogCredits({ requestLimit: LIMIT, requestUsed: 275_000, validity: 29 }, TODAY);
  assert.equal(r.status, 'pass', r.message);
  assert.match(r.message, /55k\/day burn \(early-cycle estimate\)/);
});

test('day 3 of cycle, normal usage -> pass', () => {
  const r = evaluateScrapingdogCredits({ requestLimit: LIMIT, requestUsed: 400_000, validity: 27 }, TODAY);
  assert.equal(r.status, 'pass', r.message);
});

test('runaway on day 1 (would empty within 3 days) still errors', () => {
  const r = evaluateScrapingdogCredits({ requestLimit: LIMIT, requestUsed: 2_000_000, validity: 29 }, TODAY);
  assert.equal(r.status, 'error', r.message);
});

test('nearly dry early in cycle still errors', () => {
  const r = evaluateScrapingdogCredits({ requestLimit: 1_000_000, requestUsed: 960_000, validity: 28 }, TODAY);
  assert.equal(r.status, 'error', r.message);
});

test('exhausted early in cycle still errors', () => {
  const r = evaluateScrapingdogCredits({ requestLimit: LIMIT, requestUsed: LIMIT, validity: 29 }, TODAY);
  assert.equal(r.status, 'error', r.message);
});

test('mid-cycle overspend still errors (projection active from day 5)', () => {
  // 10 days in, 3M used = 300k/day -> exhausts in ~7d, renewal in 20d
  const r = evaluateScrapingdogCredits({ requestLimit: LIMIT, requestUsed: 3_000_000, validity: 20 }, TODAY);
  assert.equal(r.status, 'error', r.message);
  assert.match(r.message, /BEFORE renewal/);
});

test('real spike early in cycle still errors: 50% used by day 4', () => {
  const r = evaluateScrapingdogCredits({ requestLimit: LIMIT, requestUsed: Math.round(LIMIT / 2), validity: 26 }, TODAY);
  assert.equal(r.status, 'error', r.message);
  assert.match(r.message, /BEFORE renewal/);
});

test('day 5 boundary uses the real day count (no early-cycle label)', () => {
  // validity 25 -> 5 days in; 1M used = 200k/day -> ~21d left vs 25d -> error
  const r = evaluateScrapingdogCredits({ requestLimit: LIMIT, requestUsed: 1_000_000, validity: 25 }, TODAY);
  assert.equal(r.status, 'error', r.message);
  assert.doesNotMatch(r.message, /early-cycle/);
});

test('cycle longer than 30 days falls back to pct thresholds', () => {
  const ok = evaluateScrapingdogCredits({ requestLimit: LIMIT, requestUsed: 500_000, validity: 300 }, TODAY);
  assert.equal(ok.status, 'pass', ok.message);
  assert.match(ok.message, /cycle longer than 30 days/);
  const low = evaluateScrapingdogCredits({ requestLimit: 1_000_000, requestUsed: 900_000, validity: 300 }, TODAY);
  assert.equal(low.status, 'warn', low.message);
  const dry = evaluateScrapingdogCredits({ requestLimit: 1_000_000, requestUsed: 1_000_000, validity: 300 }, TODAY);
  assert.equal(dry.status, 'error', dry.message);
});

test('validity 0 (renewal day) still projects without dividing by zero', () => {
  const r = evaluateScrapingdogCredits({ requestLimit: LIMIT, requestUsed: 5_000_000, validity: 0 }, TODAY);
  assert.ok(['pass', 'warn', 'error'].includes(r.status));
  assert.doesNotMatch(r.message, /NaN|Infinity/);
});
