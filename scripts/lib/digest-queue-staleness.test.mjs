// BRO-7583: queued digest lines whose condition already resolved must not reach
// the digest (they filed "Landing blocked: scripts-lib-tests red" cards for
// branches that had landed), and fresh land/** refusals wait out a grace window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { splitQueuedByLedger, mergeLedgerConditions, currentLedgerConditions, linesToConsume, LAND_GRACE_HOURS } = require('./digest-queue-staleness.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');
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
  assert.match(hc, /splitQueuedByLedger\(peekedDigestItems, currentLedgerConditions\(\), \{ hold: canHold \}\)/);
  assert.match(hc, /const canHold = !digestSpoolMode\(\) && peekedDigestItems\.every\(q => q && q\.conditionKey\)/, 'spool mode and keyless lines must disable holding');
  assert.match(hc, /const queuedDigestItems = digestQueueSplit\.surface;/);
  assert.match(hc, /removeExactDigestLines\(linesToConsume\(digestQueueSplit\)\)/, 'held land lines must stay queued, not be cleared');
  const md = fs.readFileSync(path.join(ROOT, 'scripts/send-morning-digest.js'), 'utf8');
  assert.match(md, /splitQueuedByLedger\(rows, currentLedgerConditions\(\), \{ hold: false \}\)/);
  assert.match(md, /queuedAt: snapAt/, 'snapshot rows lack queuedAt; the snapshot generatedAt stands in');
});

test('a resolved EARLIER incident does not age a new refusal: it is held from its own queuedAt', () => {
  const q = line('land:land/x', new Date(NOW - 3600e3).toISOString());
  const s = splitQueuedByLedger([q], { 'land:land/x': { status: 'resolved', incidentOpenedAt: '2026-11-01T00:00:00Z', resolvedAt: '2026-11-01T02:00:00Z' } }, { nowMs: NOW });
  assert.deepEqual(s.held.map(x => x.conditionKey), ['land:land/x']);
});

test('a start far in the future (clock skew) surfaces instead of being held forever', () => {
  const s = splitQueuedByLedger([line('land:land/x', new Date(NOW + 5 * 3600e3).toISOString())], {}, { nowMs: NOW });
  assert.equal(s.surface.length, 1);
});

test('mergeLedgerConditions: on a tie the resolve wins', () => {
  const t = '2026-12-06T16:00:00Z';
  const m = mergeLedgerConditions({ k: { status: 'open', lastSeen: t } }, { k: { status: 'resolved', resolvedAt: t } });
  assert.equal(m.k.status, 'resolved');
});

test('currentLedgerConditions honors ALERT_LEDGER_PATH isolation (no tracked ledger mixed in)', () => {
  const own = { conditions: { 'land:land/a': { status: 'open', incidentOpenedAt: '2026-12-07T00:00:00Z' } } };
  const c = currentLedgerConditions({ loadLedger: () => own, env: { ALERT_LEDGER_PATH: '/x' } });
  assert.deepEqual(Object.keys(c), ['land:land/a']);
});

test('linesToConsume never removes a sibling line of a held key', () => {
  const held = line('land:land/h', '2026-12-07T10:00:00Z');
  const sibling = line('land:land/h', '2026-12-07T09:00:00Z');
  const out = linesToConsume({ surface: [line('a', '1'), sibling], resolved: [line('b', '2')], held: [held] });
  assert.deepEqual(out.map(q => q.conditionKey), ['a', 'b']);
});

test('removeExactDigestLines (real router) keeps held lines and a same-key line re-queued after the peek', (t) => {
  const dir = makeTmpDir(t, 'bro7583-queue-');
  const qp = path.join(dir, 'queue.json');
  const rows = [line('land:land/surfaced', '2026-12-07T01:00:00Z'), line('land:land/held', '2026-12-07T11:00:00Z'), line('land:land/surfaced', '2026-12-07T11:30:00Z')];
  fs.writeFileSync(qp, JSON.stringify(rows));
  const script = `const r=require(${JSON.stringify(path.join(ROOT, 'scripts/lib/owner-alert-router.js'))});
    const n=r.removeExactDigestLines([${JSON.stringify(rows[0])}]);
    process.stdout.write(JSON.stringify({n, spool:r.digestSpoolMode(), q:r.peekDigestQueue()}));`;
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { env: { ...process.env, ALERT_DIGEST_QUEUE_PATH: qp, ALERT_LEDGER_PATH: path.join(dir, 'ledger.json') }, encoding: 'utf8' }));
  assert.equal(out.spool, false);
  assert.equal(out.n, 1);
  assert.deepEqual(out.q.map(q => q.queuedAt), ['2026-12-07T11:00:00Z', '2026-12-07T11:30:00Z']);
});

test('toSnapshotQueuedRow carries queuedAt so the morning digest compares against the real queue time', () => {
  const { toSnapshotQueuedRow } = require('./owner-alert-router.js');
  assert.equal(toSnapshotQueuedRow({ conditionKey: 'k', title: 't', queuedAt: '2026-12-07T01:00:00Z' }).queuedAt, '2026-12-07T01:00:00Z');
});
