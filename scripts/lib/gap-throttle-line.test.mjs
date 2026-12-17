// BRO-9488: the nightly digest line says when retry spacing, not capacity, holds the backlog.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const N = require('./gap-recovery-nightly.js');

const NOW = Date.parse('2026-12-16T12:00:00Z');
// Shape of the real 2026-12-16 nightly row (counts trimmed to what the line reads).
const base = { ts: '2026-12-16T08:06:43.623Z', status: 'ran', openTotal: 3180, openRecent: 609, openWaiting: 2698, recovered: 37, needsDecision: 174, ceiling: 200, ceilingHit: false, timeBudgetHit: false, alerts: [] };
const line = (row) => N.renderDigestLine([row], NOW);

test('a run that tried everything says the rest are waiting on spacing', () => {
  const l = line(base);
  assert.match(l, /2,698 of the 3,180 still open are only waiting for their next scheduled try/);
  assert.match(l, /spacing between tries is the brake, not capacity/);
  assert.doesNotMatch(l, /retry timers|due \d/); // no timer-only claim, no date the data cannot back
});

test('a capacity-bound run (ceiling or time cap) does not claim spacing is the brake', () => {
  assert.doesNotMatch(line({ ...base, ceilingHit: true }), /waiting for their next scheduled try/);
  assert.doesNotMatch(line({ ...base, timeBudgetHit: true }), /waiting for their next scheduled try/);
  // the real 2026-12-15 night: no ceiling hit, but 68 URL_FIND rows skipped for time
  assert.doesNotMatch(line({ ...base, urlFindSliceSkipped: 68 }), /waiting for their next scheduled try/);
});

test('an impossible count (waiting > open) prints nothing', () => {
  assert.equal(N.throttleClause({ ...base, openWaiting: 4000 }), null);
});

test('rows written before the field existed, or with nothing waiting, stay silent', () => {
  const { openWaiting, ...old } = base;
  assert.doesNotMatch(line(old), /waiting for their next/);
  assert.doesNotMatch(line({ ...base, openWaiting: 0 }), /waiting for their next/);
});

test('a failed run never gets the clause', () => {
  assert.equal(N.throttleClause({ ...base, status: 'failed' }), null);
  assert.equal(N.throttleClause(null), null);
});
