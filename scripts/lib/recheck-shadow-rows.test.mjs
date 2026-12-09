// BRO-8803: nights-of-shadow-data gate. Requires the real module (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { summarizeShadowRows, parseLines } = require('./recheck-shadow-rows.js');

const row = (day, extra = {}) => ({ ts: `${day}T23:00:00.000Z`, event: 'recheck-level-shadow', runId: `r-${day}`, cardId: 'BRO-1', level: 'L2', verdict: 'would-close', ...extra });
const days = (n) => Array.from({ length: n }, (_, i) => `2026-12-${String(5 + i).padStart(2, '0')}`);

test('seven distinct nights of valid rows pass; six do not', () => {
  assert.equal(summarizeShadowRows(days(7).flatMap((d) => [row(d), row(d)])).ok, true);
  const six = summarizeShadowRows(days(6).map((d) => row(d)));
  assert.equal(six.ok, false);
  assert.equal(six.nights, 6);
});

test('many rows on one night are one night', () => {
  const s = summarizeShadowRows(Array.from({ length: 50 }, () => row('2026-12-05')));
  assert.equal(s.nights, 1);
  assert.equal(s.rowsPerNight['2026-12-05'], 50);
});

test('a row missing a required field fails the gate even with 7 nights', () => {
  const s = summarizeShadowRows([...days(7).map((d) => row(d)), row('2026-12-12', { runId: '' })]);
  assert.equal(s.invalid, 1);
  assert.equal(s.ok, false);
});

test('other events and torn lines are ignored', () => {
  const rows = parseLines(`${JSON.stringify({ ts: '2026-12-05T00:00:00Z', event: 'recheck-route' })}\n{torn\n${JSON.stringify(row('2026-12-06'))}\n`);
  assert.equal(summarizeShadowRows(rows).nights, 1);
  assert.equal(summarizeShadowRows(rows).invalid, 0);
});
