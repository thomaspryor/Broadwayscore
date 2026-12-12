import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findStaleStatusNotes, findUnsourcedWeeklyCosts } = require('../../scripts/lib/commercial-stale-rows.js');

const shows = { a: { status: 'open' }, b: { status: 'open' }, c: { status: 'closed' }, d: { status: 'previews' } };
const resolve = (k) => shows[k] || null;

test('flags open shows whose note says upcoming / still in previews', () => {
  const r = findStaleStatusNotes([
    ['a', { notes: 'Upcoming limited Broadway engagement.' }],
    ['b', { notes: 'Still in previews; no figures.' }],
  ], resolve);
  assert.deepEqual(r.map(x => x.key).sort(), ['a', 'b']);
});

test('does not flag a history sentence ("Was in previews when Broadway shut down")', () => {
  const r = findStaleStatusNotes([['c', { notes: 'Was in previews when Broadway shut down in 2020. Closing Jan 3.' }]], resolve);
  assert.equal(r.length, 0);
});

test('does not flag a show that is genuinely in previews', () => {
  assert.equal(findStaleStatusNotes([['d', { notes: 'Upcoming, in previews.' }]], resolve).length, 0);
});

test('flags a "no data" placeholder on an open show even when figures exist', () => {
  const r = findStaleStatusNotes([['a', { notes: 'No Broadway-specific financial data found.', capitalization: 7910000 }]], resolve);
  assert.equal(r.length, 1);
  assert.equal(r[0].kind, 'no-data-placeholder');
});

test('unsourced weekly cost: flagged only when claimed as reported with no source and no estimate flag', () => {
  const r = findUnsourcedWeeklyCosts([
    ['a', { weeklyRunningCost: 1, costMethodology: 'deep-research' }],
    ['b', { weeklyRunningCost: 1, costMethodology: 'deep-research', weeklyRunningCostSource: 'https://x.test/y' }],
    ['c', { weeklyRunningCost: 1, costMethodology: 'trade-reported', isEstimate: { weeklyRunningCost: true } }],
    ['d', { weeklyRunningCost: 1, costMethodology: 'industry-estimate' }],
    ['a2', { weeklyRunningCost: null, costMethodology: 'deep-research' }],
  ], resolve);
  assert.deepEqual(r.map(x => x.key), ['a']);
});
