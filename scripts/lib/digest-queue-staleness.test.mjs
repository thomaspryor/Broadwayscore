// BRO-7583: queued digest lines whose condition already resolved must not reach
// the digest (they filed "Landing blocked: scripts-lib-tests red" cards for
// branches that had landed), and fresh land/** refusals wait out a grace window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { splitQueuedByLedger, mergeLedgerConditions, LAND_GRACE_HOURS } = require('./digest-queue-staleness.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const NOW = Date.parse('2026-12-07T11:39:00Z');
const line = (conditionKey, queuedAt) => ({ conditionKey, title: conditionKey, queuedAt });

test('real 2026-12-07 case: landed branches drop, a still-open old refusal surfaces, a fresh one is held', () => {
  const conditions = {
    'land:land/ss-prev-production': { status: 'resolved', incidentOpenedAt: '2026-12-06T15:19:54.721Z', resolvedAt: '2026-12-06T15:58:53.290Z' },
    'land:land/bro-8858': { status: 'resolved', incidentOpenedAt: '2026-12-07T00:23:30.587Z', resolvedAt: '2026-12-07T01:00:53.035Z' },
    'land:land/bro-8796-llm-triage-apply': { status: 'open', incidentOpenedAt: '2026-12-05T10:00:00Z' },
    'land:land/bro-8880-sweep-gaps': { status: 'open', incidentOpenedAt: '2026-12-07T10:44:00.161Z' },
  };
  const queued = [
    line('land:land/ss-prev-production', '2026-12-06T15:19:54.800Z'),
    line('land:land/bro-8858', '2026-12-07T00:23:30.600Z'),
    line('land:land/bro-8796-llm-triage-apply', '2026-12-05T10:00:01Z'),
    line('land:land/bro-8880-sweep-gaps', '2026-12-07T10:44:00.200Z'),
  ];
  const s = splitQueuedByLedger(queued, conditions, { nowMs: NOW });
  assert.deepEqual(s.resolved.map(q => q.conditionKey), ['land:land/ss-prev-production', 'land:land/bro-8858']);
  assert.deepEqual(s.surface.map(q => q.conditionKey), ['land:land/bro-8796-llm-triage-apply']);
  assert.deepEqual(s.held.map(q => q.conditionKey), ['land:land/bro-8880-sweep-gaps']);
});

test('non-land lines are never held, but resolved ones are dropped', () => {
  const conditions = {
    'review-gap:x': { status: 'resolved', resolvedAt: '2026-12-07T11:00:00Z' },
    'corpus-drift:y': { status: 'open', incidentOpenedAt: '2026-12-07T11:30:00Z' },
  };
  const s = splitQueuedByLedger([line('review-gap:x', '2026-12-07T10:00:00Z'), line('corpus-drift:y', '2026-12-07T11:30:00Z')], conditions, { nowMs: NOW });
  assert.deepEqual(s.resolved.map(q => q.conditionKey), ['review-gap:x']);
  assert.deepEqual(s.surface.map(q => q.conditionKey), ['corpus-drift:y']);
  assert.equal(s.held.length, 0);
});

test('a line queued AFTER the resolve is a newer incident and stays', () => {
  const s = splitQueuedByLedger([line('land:land/a', '2026-12-06T12:00:00Z')],
    { 'land:land/a': { status: 'resolved', resolvedAt: '2026-12-06T10:00:00Z' } }, { nowMs: NOW });
  assert.equal(s.resolved.length, 0);
  assert.equal(s.surface.length, 1);
});

test('no ledger entry: land line ages from queuedAt; keyless and unknown lines surface', () => {
  const old = new Date(NOW - (LAND_GRACE_HOURS + 1) * 3600e3).toISOString();
  const fresh = new Date(NOW - 3600e3).toISOString();
  const s = splitQueuedByLedger([line('land:land/old', old), line('land:land/fresh', fresh), { title: 'no key' }, line('other:z', fresh)], {}, { nowMs: NOW });
  assert.deepEqual(s.surface.map(q => q.conditionKey || q.title), ['land:land/old', 'no key', 'other:z']);
  assert.deepEqual(s.held.map(q => q.conditionKey), ['land:land/fresh']);
});

test('hold:false (morning digest) only drops resolved lines; missing queuedAt + resolved = drop', () => {
  const s = splitQueuedByLedger([{ conditionKey: 'land:land/a', title: 't' }, { conditionKey: 'land:land/b', title: 't' }],
    { 'land:land/a': { status: 'resolved', resolvedAt: '2026-12-07T01:00:00Z' }, 'land:land/b': { status: 'open', incidentOpenedAt: new Date(NOW).toISOString() } },
    { nowMs: NOW, hold: false });
  assert.deepEqual(s.resolved.map(q => q.conditionKey), ['land:land/a']);
  assert.deepEqual(s.surface.map(q => q.conditionKey), ['land:land/b']);
});

test('mergeLedgerConditions keeps the newer entry per key (tracked resolve beats stale local open)', () => {
  const m = mergeLedgerConditions(
    { 'land:land/a': { status: 'resolved', incidentOpenedAt: '2026-12-06T15:00:00Z', resolvedAt: '2026-12-06T16:00:00Z' } },
    { 'land:land/a': { status: 'open', incidentOpenedAt: '2026-12-06T15:00:00Z', lastSeen: '2026-12-06T15:00:00Z' }, 'x': { status: 'open' } },
  );
  assert.equal(m['land:land/a'].status, 'resolved');
  assert.equal(m.x.status, 'open');
});

test('wiring: health-check snapshot and morning digest both re-check the ledger', () => {
  const hc = fs.readFileSync(path.join(ROOT, 'scripts/health-check.js'), 'utf8');
  assert.match(hc, /splitQueuedByLedger\(peekedDigestItems, currentLedgerConditions\(\), \{ hold: allKeyed \}\)/);
  assert.match(hc, /const allKeyed = peekedDigestItems\.every\(q => q && q\.conditionKey\)/, 'a keyless line must disable holding (it cannot be removed by key)');
  assert.match(hc, /const queuedDigestItems = digestQueueSplit\.surface;/);
  assert.match(hc, /removeDigestLines\(doneKeys\)/, 'held land lines must stay queued, not be cleared');
  const md = fs.readFileSync(path.join(ROOT, 'scripts/send-morning-digest.js'), 'utf8');
  assert.match(md, /splitQueuedByLedger\(rows, currentLedgerConditions\(\), \{ hold: false \}\)/);
  assert.match(md, /queuedAt: snapAt/, 'snapshot rows lack queuedAt; the snapshot generatedAt stands in');
});
