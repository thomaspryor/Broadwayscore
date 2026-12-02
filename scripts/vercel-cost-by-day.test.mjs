// BRO-8281: pure aggregation helpers behind scripts/vercel-cost-by-day.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { aggregateCharges, aggregateDeploys, billingDayOffsetHours, topServices, parseArgs } = require('./vercel-cost-by-day.js');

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

test('aggregateDeploys counts by UTC day and state, ignoring older ones', () => {
  const since = Date.parse('2026-11-20T00:00:00Z');
  const d = aggregateDeploys([
    { createdAt: Date.parse('2026-11-21T01:00:00Z'), state: 'READY' },
    { createdAt: Date.parse('2026-11-21T23:59:00Z'), state: 'READY' },
    { createdAt: Date.parse('2026-11-21T05:00:00Z'), state: 'CANCELED' },
    { createdAt: Date.parse('2026-11-19T05:00:00Z'), state: 'READY' },
    { state: 'READY' },
  ], since);
  assert.deepEqual(d, { '2026-11-21': { READY: 2, CANCELED: 1 } });
});

test('parseArgs', () => {
  assert.deepEqual(parseArgs(['--days=7', '--qty']), { days: 7, qty: true, json: false });
  assert.equal(parseArgs(['--days=x']).days, 21);
});

test('deploys bucket on the billing-day boundary, not UTC midnight', () => {
  assert.equal(billingDayOffsetHours(rows), 8);
  assert.equal(billingDayOffsetHours([{ ChargePeriodStart: '2026-10-22T07:00:00.000Z' }]), 7);
  assert.equal(billingDayOffsetHours([]), 8);
  const d = aggregateDeploys([
    { createdAt: Date.parse('2026-11-21T03:00:00Z'), state: 'READY' }, // before 08Z -> billing day 11-20
    { createdAt: Date.parse('2026-11-21T09:00:00Z'), state: 'READY' }, // after 08Z  -> billing day 11-21
  ], 0, 8);
  assert.deepEqual(d, { '2026-11-20': { READY: 1 }, '2026-11-21': { READY: 1 } });
});
