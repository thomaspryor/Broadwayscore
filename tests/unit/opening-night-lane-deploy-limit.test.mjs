// BRO-8909 W2c: the deploy port's dispatch-to-live limit, from measured durations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const L = require('../../scripts/lib/opening-night-lane/deploy-limit.js');
const dp = require('../../scripts/lib/opening-night-lane/deploy-port.js');

const MIN = 60000;
const NOW = Date.parse('2026-12-10T00:00:00Z');
const mk = (mins, updatedAt = '2026-12-09T00:00:00Z') => ({
  updatedAt,
  samples: mins.map((m, i) => ({ dispatchedAt: new Date(NOW - (i + 1) * 3600000).toISOString(), liveAt: new Date(NOW - (i + 1) * 3600000 + m * MIN).toISOString() })),
});

test('fallback constant matches the deploy port, so the two cannot drift', () => {
  assert.equal(L.FALLBACK_MS, dp.CEILING_MS);
});
test('missing, malformed, empty and too-few-sample files fall back', () => {
  for (const f of [null, undefined, 'x', {}, { samples: 'no' }, { updatedAt: '2026-12-09T00:00:00Z', samples: [] }, mk([12, 13, 14])]) {
    const r = L.computeDeployLimit(f, { now: NOW });
    assert.equal(r.ms, dp.CEILING_MS);
    assert.equal(r.source, 'fallback');
  }
});
test('a stale file or one with no updatedAt falls back', () => {
  assert.equal(L.computeDeployLimit(mk(Array(10).fill(16), '2026-10-01T00:00:00Z'), { now: NOW }).source, 'fallback');
  const f = mk(Array(10).fill(16)); delete f.updatedAt;
  assert.equal(L.computeDeployLimit(f, { now: NOW }).source, 'fallback');
});
test('slow real-world runs lengthen the limit: p95 + 2 min', () => {
  const r = L.computeDeployLimit(mk([12, 13, 13, 14, 14, 15, 15, 16, 16, 17]), { now: NOW });
  assert.equal(r.source, 'measured');
  assert.equal(r.ms, 19 * MIN);
});
test('fast runs never shorten it below the old 13 minutes (duplicate dispatches cost more than a late retry)', () => {
  const r = L.computeDeployLimit(mk(Array(10).fill(7)), { now: NOW });
  assert.equal(r.ms, 13 * MIN);
});
test('capped at 20 minutes; outliers over 3h and inverted samples are ignored', () => {
  assert.equal(L.computeDeployLimit(mk(Array(10).fill(40)), { now: NOW }).ms, 20 * MIN);
  const f = mk(Array(10).fill(14));
  f.samples.push({ dispatchedAt: 'x', liveAt: 'y' }, { dispatchedAt: '2026-12-09T00:00:00Z', liveAt: '2026-12-08T00:00:00Z' }, { dispatchedAt: '2026-12-09T00:00:00Z', liveAt: '2026-12-09T05:00:00Z' });
  assert.equal(L.computeDeployLimit(f, { now: NOW }).n, 10);
});
test('only the newest 60 samples count, so an old slow week ages out', () => {
  const f = mk(Array(70).fill(14));
  for (let i = 60; i < 70; i++) { f.samples[i].liveAt = new Date(Date.parse(f.samples[i].dispatchedAt) + 30 * MIN).toISOString(); }
  const r = L.computeDeployLimit(f, { now: NOW });
  assert.equal(r.n, 60);
  assert.equal(r.ms, 16 * MIN);
});
test('readDurationsFile: missing and corrupt files are null', () => {
  assert.equal(L.readDurationsFile('/nonexistent/x.json'), null);
  assert.equal(L.readDurationsFile('p', { readFileSync: () => '{bad' }), null);
  assert.deepEqual(L.readDurationsFile('p', { readFileSync: () => '{"a":1}' }), { a: 1 });
});
