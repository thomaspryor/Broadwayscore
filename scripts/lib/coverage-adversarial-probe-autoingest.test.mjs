// BRO-8830: the probe hands its own gaps to ingest-urls.yml instead of filing a card per gap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planGapIngests, markIngestDispatched, reclassifyGaps, unhandledGaps, listGaps } = require('./coverage-adversarial-probe.js');
const { autoIngestGaps } = require('../coverage-adversarial-probe.js');

const rows = () => ([
  { showId: 's1', sampleState: 'measured', candidates: [
    { url: 'https://known.example/r1', state: 'gap', reason: null },
    { url: 'https://unknown.example/r2', state: 'gap', reason: null },
    { url: 'https://known.example/live', state: 'live', reason: null },
  ] },
  { showId: 's2', sampleState: 'measured', candidates: [{ url: 'https://known.example/r3', state: 'gap', reason: null, ingestDispatchedAt: '2026-12-01T00:00:00Z' }] },
  { showId: 's3', sampleState: 'settling', candidates: [{ url: 'https://known.example/r4', state: 'gap', reason: null }] },
]);
const outletOf = (u) => (u.includes('known.example') && !u.includes('unknown') ? { outletId: 'k' } : null);

test('planGapIngests: only measured, not-yet-sent gaps; unknown outlets held back', () => {
  const plan = planGapIngests(rows(), { outletOf });
  assert.deepEqual(plan, [{ showId: 's1', urls: ['https://known.example/r1'], unresolved: ['https://unknown.example/r2'] }]);
});

test('autoIngestGaps dispatches once per show with the probe caller and stamps the sent URLs', () => {
  const sent = [];
  const { rows: out, record } = autoIngestGaps(rows(), {
    check: () => ({ ok: true }), send: (i) => sent.push(i), outletOf, leaseOf: () => null,
    now: () => '2026-12-06T10:00:00Z', log: () => {},
  });
  assert.deepEqual(sent, [{ show_id: 's1', urls: 'https://known.example/r1', caller: 'coverage-adversarial-probe' }]);
  assert.equal(out[0].candidates[0].ingestDispatchedAt, '2026-12-06T10:00:00Z');
  assert.equal(out[0].candidates[1].ingestDispatchedAt, undefined, 'unknown outlet is never stamped');
  assert.deepEqual(record.unknownOutlet, ['https://unknown.example/r2']);
  // A second pass sends nothing new (no re-dispatch loop).
  const again = [];
  autoIngestGaps(out, { check: () => ({ ok: true }), send: (i) => again.push(i), outletOf, leaseOf: () => null, log: () => {} });
  assert.deepEqual(again, []);
});

test('autoIngestGaps leaves gaps unstamped when the lane holds the show, the cap is full, or the dispatch throws', () => {
  for (const opts of [
    { leaseOf: () => ({ holder: 'lane' }), check: () => ({ ok: true }), send: () => {} },
    { leaseOf: () => null, check: () => ({ ok: false, reason: 'cap' }), send: () => {} },
    { leaseOf: () => null, check: () => ({ ok: true }), send: () => { throw new Error('403'); } },
  ]) {
    const { rows: out } = autoIngestGaps(rows(), { ...opts, outletOf, log: () => {} });
    assert.equal(out[0].candidates[0].ingestDispatchedAt, undefined);
  }
});

test('reclassifyGaps: an ingested URL leaves the gaps, a still-missing one keeps its dispatch stamp', () => {
  const cands = [
    { url: 'https://known.example/r1', state: 'gap', reason: null, ingestDispatchedAt: 't' },
    { url: 'https://known.example/r9', state: 'gap', reason: null, ingestDispatchedAt: 't' },
  ];
  const onDisk = new Map([['https://known.example/r1', { data: { url: 'https://known.example/r1' }, filePath: 'x.json' }]]);
  const guards = { isIncludableForRebuild: () => true, explainExclusion: () => null };
  const out = reclassifyGaps(cands, { id: 's1' }, onDisk, guards);
  assert.equal(out[0].state, 'live');
  assert.deepEqual(out[1], cands[1]);
});

test('unhandledGaps / listGaps', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const gaps = listGaps(rows());
  assert.equal(gaps.length, 3, 'settling rows are not listed');
  const open = unhandledGaps(gaps, { nowMs: now });
  assert.deepEqual(open.map(g => g.url), ['https://known.example/r1', 'https://unknown.example/r2', 'https://known.example/r3']);
  assert.equal(unhandledGaps([{ url: 'u', ingestDispatchedAt: '2026-12-06T00:00:00Z' }], { nowMs: now }).length, 0);
});
