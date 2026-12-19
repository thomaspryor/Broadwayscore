// BRO-8281: pure aggregation helpers behind scripts/vercel-cost-by-day.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { aggregateCharges, aggregateDeploys, billingDay, previousDays, topServices, parseArgs } = require('./vercel-cost-by-day.js');

const rows = [
  { ChargePeriodStart: '2026-11-19T08:00:00.000Z', ServiceName: 'Build CPU', BilledCost: 3.0, ConsumedQuantity: 2000 },
  { ChargePeriodStart: '2026-11-19T08:00:00.000Z', ServiceName: 'Build CPU', BilledCost: 0.47, ConsumedQuantity: 300 },
  { ChargePeriodStart: '2026-11-19T08:00:00.000Z', ServiceName: 'ISR Writes', BilledCost: 1.42, ConsumedQuantity: 9e5 },
  { ChargePeriodStart: '2026-11-27T08:00:00.000Z', ServiceName: 'Build CPU', BilledCost: 0.2, ConsumedQuantity: 120 },
  { ChargePeriodStart: '2026-11-27T08:00:00.000Z', ServiceName: 'CDN Requests', BilledCost: 0, ConsumedQuantity: 877895 },
  { ServiceName: 'junk-without-day', BilledCost: 99 },
  null,
];

test('aggregateCharges sums cost and quantity per day per service', () => {
  const a = aggregateCharges(rows);
  assert.equal(a['2026-11-19']['Build CPU'].cost.toFixed(2), '3.47');
  assert.equal(a['2026-11-19']['Build CPU'].qty, 2300);
  assert.equal(a['2026-11-27']['CDN Requests'].cost, 0);
  assert.equal(a['2026-11-27']['CDN Requests'].qty, 877895, 'allowance days keep usage visible');
  assert.deepEqual(Object.keys(a).sort(), ['2026-11-19', '2026-11-27'], 'rows without a day are dropped');
});

test('topServices orders by total cost', () => {
  assert.deepEqual(topServices(aggregateCharges(rows), 2), ['Build CPU', 'ISR Writes']);
});

test('aggregateDeploys counts by billing day and state, ignoring older ones', () => {
  const since = Date.parse('2026-11-20T00:00:00Z');
  const d = aggregateDeploys([
    { createdAt: Date.parse('2026-11-21T09:00:00Z'), state: 'READY' },
    { createdAt: Date.parse('2026-11-22T07:59:00Z'), state: 'READY' },
    { createdAt: Date.parse('2026-11-21T12:00:00Z'), state: 'CANCELED' },
    { createdAt: Date.parse('2026-11-19T05:00:00Z'), state: 'READY' },
    { state: 'READY' },
  ], since);
  assert.deepEqual(d, { '2026-11-21': { READY: 2, CANCELED: 1 } });
});

test('parseArgs', () => {
  assert.deepEqual(parseArgs(['--days=7', '--qty']), { days: 7, qty: true, json: false });
  assert.equal(parseArgs(['--days=x']).days, 21);
});

test('charges and deploys share Los Angeles billing days across DST', () => {
  // A charge row's start (LA midnight) labels as its own day in both seasons.
  assert.equal(billingDay(Date.parse('2026-11-19T08:00:00Z')), '2026-11-19'); // PST
  assert.equal(billingDay(Date.parse('2026-10-22T07:00:00Z')), '2026-10-22'); // PDT
  const d = aggregateDeploys([
    { createdAt: Date.parse('2026-11-21T03:00:00Z'), state: 'READY' }, // 19:00 PT 11-20
    { createdAt: Date.parse('2026-11-21T09:00:00Z'), state: 'READY' }, // 01:00 PT 11-21
    { createdAt: Date.parse('2026-10-22T07:30:00Z'), state: 'READY' }, // 00:30 PDT 10-22
  ], 0);
  assert.deepEqual(d, { '2026-11-20': { READY: 1 }, '2026-11-21': { READY: 1 }, '2026-10-22': { READY: 1 } });
  const c = aggregateCharges([{ ChargePeriodStart: '2026-10-22T07:00:00.000Z', ServiceName: 'X', BilledCost: 1, ConsumedQuantity: 1 }]);
  assert.deepEqual(Object.keys(c), ['2026-10-22']);
});

test('previousDays is exact across DST and month ends', () => {
  assert.deepEqual(previousDays('2026-11-02', 3), ['2026-10-30', '2026-10-31', '2026-11-01']);
  assert.deepEqual(previousDays('2026-03-09', 2), ['2026-03-07', '2026-03-08']);
  assert.equal(previousDays('2026-12-02', 21).length, 21);
});
