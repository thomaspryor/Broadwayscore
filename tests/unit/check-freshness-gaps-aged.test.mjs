import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findAgedGaps, knownSince } = require('../../scripts/check-freshness-gaps-aged.js');

const NOW = Date.parse('2026-12-06T00:00:00Z');
const gap = (id, type = 'missing_tickets', severity = 'high') => ({ id, title: id, issues: [{ type, severity }] });
const report = (...rows) => ({ dataQuality: { hasIssues: rows } });

test('a show discovered 3 days ago is not aged (the inflow the old row counted)', () => {
  const r = findAgedGaps(report(gap('new-regional')), [{ id: 'new-regional', discoveredAt: '2026-12-03', openingDate: '2026-09-01' }], { now: NOW });
  assert.equal(r.total, 1);
  assert.deepEqual(r.aged, []);
});

test('a show with a gap for months is aged (stuck, not inflow)', () => {
  const r = findAgedGaps(report(gap('inala')), [{ id: 'inala', openingDate: '2026-01-15' }], { now: NOW });
  assert.equal(r.aged.length, 1);
  assert.equal(r.aged[0].id, 'inala');
  assert.ok(r.aged[0].ageDays > 300);
});

test('without discoveredAt the later of previews/opening is used', () => {
  assert.equal(knownSince({ previewsStartDate: '2026-11-01', openingDate: '2026-11-27' }, NOW), Date.parse('2026-11-27'));
  // a future opening date cannot anchor "known since"; previews can
  assert.equal(knownSince({ previewsStartDate: '2026-11-30', openingDate: '2027-01-10' }, NOW), Date.parse('2026-11-30'));
});

test('no usable date counts as aged, never a silent pass', () => {
  const r = findAgedGaps(report(gap('mystery')), [{ id: 'mystery', openingDate: null }], { now: NOW });
  assert.equal(r.aged.length, 1);
  assert.equal(r.aged[0].ageDays, null);
});

test('low-severity issues are ignored and --max-days moves the bar', () => {
  const shows = [{ id: 'a', discoveredAt: '2026-11-26' }, { id: 'b', discoveredAt: '2026-11-01' }];
  const rep = report(gap('a'), gap('b', 'missing_age_rec', 'low'));
  assert.equal(findAgedGaps(rep, shows, { now: NOW }).total, 1);
  assert.equal(findAgedGaps(rep, shows, { now: NOW, maxDays: 14 }).aged.length, 0);
  assert.equal(findAgedGaps(rep, shows, { now: NOW, maxDays: 7 }).aged.length, 1);
});

test('--help never reads as a pass (exit 2)', async () => {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, ['scripts/check-freshness-gaps-aged.js', '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
});
