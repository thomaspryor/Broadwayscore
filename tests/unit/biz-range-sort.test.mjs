// BRO-9378: /biz All Shows weekly-cost sort places a private-source range row
// by the middle of its public bounds (it used to sort as if cost were missing),
// and the row never carries a single cost figure for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const d = require('tsx/cjs/api').require('../../src/lib/commercial-display.ts', import.meta.url);

const figure = (n) => ({ weeklyCost: n, weeklyCostRange: null });
const range = (low, high) => ({ weeklyCost: null, weeklyCostRange: { low, high } });
const none = { weeklyCost: null, weeklyCostRange: null };

test('a range sorts by its midpoint, between the figures around it', () => {
  const rows = [figure(900000), range(700000, 770000), figure(500000), none];
  const sorted = [...rows].sort((a, b) => d.getWeeklyCostSortValue(a) - d.getWeeklyCostSortValue(b) || 0);
  assert.deepEqual(sorted.map((r) => r.weeklyCost ?? (r.weeklyCostRange ? 'range' : 'none')), ['none', 500000, 'range', 900000]);
  assert.equal(d.getWeeklyCostSortValue(range(700000, 770000)), 735000);
});

test('descending puts the range between the figures too, and no-cost rows first (table negates asc)', () => {
  const rows = [figure(500000), none, range(700000, 770000), figure(900000)];
  const sorted = [...rows].sort((a, b) => { const c = d.getWeeklyCostSortValue(a) - d.getWeeklyCostSortValue(b); return -(Number.isNaN(c) ? 0 : c); });
  assert.deepEqual(sorted.map((r) => r.weeklyCost ?? (r.weeklyCostRange ? 'range' : 'none')), [900000, 'range', 500000, 'none']);
  assert.equal(d.getWeeklyCostSortValue(range(Number.NaN, 770000)), -Infinity);
});

test('a row with no cost still sorts last, a figure sorts as itself', () => {
  assert.equal(d.getWeeklyCostSortValue(none), -Infinity);
  assert.equal(d.getWeeklyCostSortValue(figure(123)), 123);
});

test('the table uses the shared sort key, not the raw weeklyCost', () => {
  const src = readFileSync(new URL('../../src/components/biz/AllShowsTable.tsx', import.meta.url), 'utf8');
  assert.match(src, /getWeeklyCostSortValue\(a\)/);
  assert.doesNotMatch(src, /a\.weeklyCost \?\? -Infinity/);
});

test('deep research prompt sends researchers to producer and GM portfolio pages (BRO-9171 Paranormal Activity)', () => {
  const { producerPageStep } = require('../../scripts/lib/producer-page-research-step.js');
  const step = producerPageStep('Paranormal Activity');
  assert.match(step, /portfolio/);
  assert.match(step, /general manager/);
  assert.match(step, /Paranormal Activity/);
  const src = readFileSync(new URL('../../scripts/deep-research-commercial.js', import.meta.url), 'utf8');
  assert.match(src, /\$\{producerPageStep\(title\)\}/);
});
