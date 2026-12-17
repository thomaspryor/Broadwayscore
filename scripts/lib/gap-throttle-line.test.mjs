// BRO-9488: the nightly digest line says when retry spacing, not capacity, holds the backlog.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const N = require('./gap-recovery-nightly.js');

const NOW = Date.parse('2026-12-16T12:00:00Z');
// Shape of the real 2026-12-16 nightly row (counts trimmed to what the line reads).
const base = { ts: '2026-12-16T08:06:43.623Z', status: 'ran', openTotal: 3180, openRecent: 609, openWaiting: 2698, recovered: 37, needsDecision: 174, ceiling: 200, ceilingHit: false, timeBudgetHit: false, urlFindSliceSkipped: 0, browserGate: null, pushFailed: false, alerts: [], byStrategy: { URL_FIND: { attempted: 172, accepted: 18, outcomes: { 'no_evidence:url_not_found': 107 } } } };
const line = (row) => N.renderDigestLine([row], NOW);
const COUNT = /2,698 of the 3,180 still open are waiting for a later try \(a gap between retries, a cooldown or a blocked route\)/;
const NOT_CAPACITY = /not capacity, hold the backlog back/;

test('an uncapped run gives the waiting count and says capacity is not the brake', () => {
  const l = line(base);
  assert.match(l, COUNT);
  assert.match(l, NOT_CAPACITY);
  assert.doesNotMatch(l, /retry timers|due \d/); // no timer-only claim, no date the data cannot back
});

test('any capacity signal keeps the count but drops the capacity claim', () => {
  const capped = {
    ceilingHit: { ceilingHit: true },
    timeBudgetHit: { timeBudgetHit: true },
    urlFindSliceSkipped: { urlFindSliceSkipped: 68 }, // the real 2026-12-15 night
    killSwitchStop: { killSwitchStop: true },
    browserGate: { browserGate: { reason: 'no_gui' } },
    pushFailed: { pushFailed: true },
    starved: { alerts: [{ key: 'url_find_starved', text: 'x' }] },
    budget: { byStrategy: { PAID_FETCH: { attempted: 752, accepted: 0, outcomes: { 'non_evidence:budget_capped': 727 } } } }, // 2026-12-07 shape
  };
  for (const [name, extra] of Object.entries(capped)) {
    const l = line({ ...base, ...extra });
    assert.match(l, COUNT, name);
    assert.doesNotMatch(l, NOT_CAPACITY, name);
  }
});

test('missing cap telemetry is not evidence of an uncapped run', () => {
  const { urlFindSliceSkipped, ...noSlice } = base;
  assert.doesNotMatch(line(noSlice), NOT_CAPACITY);
  assert.doesNotMatch(line({ ...base, ceilingHit: undefined }), NOT_CAPACITY);
});

test('rows written before the field existed, or with nothing waiting, stay silent', () => {
  const { openWaiting, ...old } = base;
  assert.doesNotMatch(line(old), /waiting for a later try/);
  assert.doesNotMatch(line({ ...base, openWaiting: 0 }), /waiting for a later try/);
});

test('a failed run or an impossible count never gets the clause', () => {
  assert.equal(N.throttleClause({ ...base, status: 'failed' }), null);
  assert.equal(N.throttleClause({ ...base, openWaiting: 4000 }), null);
  assert.equal(N.throttleClause(null), null);
});

test('buildNightlyRow keeps a mid-run kill-switch stop on the row', () => {
  const row = N.buildNightlyRow({ runId: 'nightly-test', status: 'ran', summary: { killSwitchStop: true, attempted: 3, byStrategy: {} }, counts: { openTotal: 10, openWaiting: 5 }, ceiling: 200, nowMs: NOW });
  assert.equal(row.killSwitchStop, true);
  assert.doesNotMatch(N.throttleClause(row) || '', NOT_CAPACITY);
});
