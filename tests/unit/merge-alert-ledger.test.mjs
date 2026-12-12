// Guards push-via-git-api.sh's apiFallbackMerge path for
// data/audit/alert-ledger.json (BRO-2413). 12 independent writers via
// routeAlert() — the dangerous failure is a race silently dropping a
// DIFFERENT writer's open condition (or its freshest lastSeen), not just
// the "duplicate email" loss class this file's loss is already accepted for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mergeAlertLedger } = require('../../scripts/lib/merge-alert-ledger.js');

const cond = (extra = {}) => ({ status: 'open', lastSeen: '2026-09-01T00:00:00.000Z', notifyCount: 1, ...extra });

test('acceptance: two racing writers each add a different new condition — both survive', () => {
  const ours = { conditions: { base: cond(), a: cond() } };
  const remote = { conditions: { base: cond(), b: cond() } };
  const { merged, stats } = mergeAlertLedger(ours, remote);
  assert.deepEqual(Object.keys(merged.conditions).sort(), ['a', 'b', 'base']);
  assert.equal(stats.remoteOnly, 1);
});

test('same conditionKey on both sides: the fresher lastSeen wins', () => {
  const ours = { conditions: { x: cond({ lastSeen: '2026-09-01T00:00:00.000Z', notifyCount: 1 }) } };
  const remote = { conditions: { x: cond({ lastSeen: '2026-09-02T00:00:00.000Z', notifyCount: 2 }) } };
  const { merged, stats } = mergeAlertLedger(ours, remote);
  assert.equal(merged.conditions.x.notifyCount, 2);
  assert.equal(stats.conflictsResolvedToRemote, 1);
});

test('same conditionKey, ours is fresher — ours wins, not remote', () => {
  const ours = { conditions: { x: cond({ lastSeen: '2026-09-05T00:00:00.000Z', notifyCount: 5 }) } };
  const remote = { conditions: { x: cond({ lastSeen: '2026-09-01T00:00:00.000Z', notifyCount: 1 }) } };
  const { merged } = mergeAlertLedger(ours, remote);
  assert.equal(merged.conditions.x.notifyCount, 5);
});

test('exact tie or unparsable lastSeen keeps ours (deterministic tie-break)', () => {
  const ours = { conditions: { x: cond({ lastSeen: 'not-a-date', notifyCount: 9 }) } };
  const remote = { conditions: { x: cond({ lastSeen: 'also-not-a-date', notifyCount: 1 }) } };
  const { merged } = mergeAlertLedger(ours, remote);
  assert.equal(merged.conditions.x.notifyCount, 9);
});

test('BRO-2413 round-2 (Codex adversarial ship-check P0): a hard-deleted condition (deleteCondition()) is NOT resurrected by remote\'s stale copy when base is supplied', () => {
  const base = { conditions: { canary: cond() } };
  const ours = { conditions: {} }; // we deleteCondition()'d it (e.g. E2E canary reset)
  const remote = { conditions: { canary: cond() } }; // remote hasn't caught up yet
  const { merged, stats } = mergeAlertLedger(ours, remote, base);
  assert.deepEqual(merged.conditions, {}, 'the deleted condition must stay deleted, not come back from remote');
  assert.equal(stats.deletesHonored, 1);
  assert.equal(stats.remoteOnly, 0);
});

test('without a base argument, the OLD (more conservative) two-way behavior is preserved: remote-only conditions are always restored', () => {
  const ours = { conditions: {} };
  const remote = { conditions: { x: cond() } };
  const { merged, stats } = mergeAlertLedger(ours, remote);
  assert.deepEqual(Object.keys(merged.conditions), ['x']);
  assert.equal(stats.remoteOnly, 1);
});

test('tolerates a missing or malformed ledger on either side', () => {
  assert.deepEqual(mergeAlertLedger(null, null).merged.conditions, {});
  assert.deepEqual(Object.keys(mergeAlertLedger({ conditions: { a: cond() } }, null).merged.conditions), ['a']);
  assert.deepEqual(Object.keys(mergeAlertLedger(null, { conditions: { a: cond() } }).merged.conditions), ['a']);
});

test('real-corpus sanity: merging a large real ledger against a small remote addition never loses existing keys', () => {
  // Simulates the actual production shape (187+ conditions) without reading
  // the real file (keeps this test hermetic) — a large local object plus one
  // remote-only addition.
  const localConditions = {};
  for (let i = 0; i < 200; i++) localConditions[`k${i}`] = cond();
  const ours = { conditions: localConditions };
  const remote = { conditions: { 'new-from-other-writer': cond() } };
  const { merged, stats } = mergeAlertLedger(ours, remote);
  assert.equal(Object.keys(merged.conditions).length, 201);
  assert.ok('new-from-other-writer' in merged.conditions);
  assert.equal(stats.remoteOnly, 1);
});

// BRO-8555 (BRO-6754): resolveCondition() flips status/resolvedAt without
// advancing lastSeen. On 2026-12-08 audit-aggregator-gap.yml's Git Data API
// fallback merged its 08:20 checkout copy (open, lastSeen 2026-12-07T22:16)
// against remote (resolved 08:37 by check-corpus-drift, SAME lastSeen); the
// lastSeen tie kept ours and commit 9f246946d12 re-opened the alert.
const STALE_OPEN = { status: 'open', lastSeen: '2026-12-07T22:16:34.256Z', notifyCount: 61, linearIdentifier: 'BRO-6754', silentRefires: 1 };
const FRESH_RESOLVED = { ...STALE_OPEN, status: 'resolved', resolvedAt: '2026-12-08T08:37:39.286Z' };

test('BRO-8555 replay, no base: a resolve newer than the stale open copy wins the lastSeen tie', () => {
  const { merged } = mergeAlertLedger({ conditions: { k: { ...STALE_OPEN } } }, { conditions: { k: { ...FRESH_RESOLVED } } });
  assert.equal(merged.conditions.k.status, 'resolved');
  assert.equal(merged.conditions.k.resolvedAt, '2026-12-08T08:37:39.286Z');
});

test('BRO-8555 replay, with base: our untouched record (deep-equal base, any key order) takes remote', () => {
  const reordered = { silentRefires: 1, linearIdentifier: 'BRO-6754', notifyCount: 61, lastSeen: STALE_OPEN.lastSeen, status: 'open' };
  const { merged, stats } = mergeAlertLedger({ conditions: { k: reordered } }, { conditions: { k: { ...FRESH_RESOLVED } } }, { conditions: { k: { ...STALE_OPEN } } });
  assert.equal(merged.conditions.k.status, 'resolved');
  assert.equal(stats.untouchedTakenFromRemote, 1);
});

test('BRO-8555: an un-clocked remote change (releaseSweptTracker) survives when ours is untouched', () => {
  const baseRow = { status: 'resolved', lastSeen: '2026-12-01T00:00:00.000Z', resolvedAt: '2026-12-02T00:00:00.000Z', linearIdentifier: 'BRO-1' };
  const released = { ...baseRow, linearIdentifier: null, sweptTracker: 'BRO-1', notifyCountAtRelease: 4 };
  const { merged } = mergeAlertLedger({ conditions: { k: { ...baseRow } } }, { conditions: { k: released } }, { conditions: { k: { ...baseRow } } });
  assert.equal(merged.conditions.k.sweptTracker, 'BRO-1');
});

test('BRO-8555: remote untouched (deep-equal base) keeps our change even when remote looks fresher by activity', () => {
  const baseRow = { status: 'resolved', lastSeen: '2026-12-01T00:00:00.000Z', resolvedAt: '2026-12-09T00:00:00.000Z' };
  const ours = { status: 'open', lastSeen: '2026-12-05T00:00:00.000Z', notifyCount: 2 };
  const { merged } = mergeAlertLedger({ conditions: { k: ours } }, { conditions: { k: { ...baseRow } } }, { conditions: { k: { ...baseRow } } });
  assert.equal(merged.conditions.k.status, 'open');
});

test('BRO-8555: a reopen newer than the other side\'s resolve wins, in both directions', () => {
  const resolved = { status: 'resolved', lastSeen: '2026-12-07T00:00:00.000Z', resolvedAt: '2026-12-08T00:00:00.000Z' };
  const reopened = { status: 'open', lastSeen: '2026-12-08T06:00:00.000Z', notifyCount: 3 };
  assert.equal(mergeAlertLedger({ conditions: { k: resolved } }, { conditions: { k: reopened } }).merged.conditions.k.status, 'open');
  assert.equal(mergeAlertLedger({ conditions: { k: reopened } }, { conditions: { k: resolved } }).merged.conditions.k.status, 'open');
});

test('BRO-8555: a resolve newer than the other side\'s reopen wins, in both directions', () => {
  const reopened = { status: 'open', lastSeen: '2026-12-08T06:00:00.000Z' };
  const resolved = { status: 'resolved', lastSeen: '2026-12-08T06:00:00.000Z', resolvedAt: '2026-12-08T09:00:00.000Z' };
  assert.equal(mergeAlertLedger({ conditions: { k: reopened } }, { conditions: { k: resolved } }).merged.conditions.k.status, 'resolved');
  assert.equal(mergeAlertLedger({ conditions: { k: resolved } }, { conditions: { k: reopened } }).merged.conditions.k.status, 'resolved');
});

test('BRO-8555: resolved row without resolvedAt falls back to lastSeen (tie keeps ours)', () => {
  const ours = { status: 'open', lastSeen: '2026-12-08T00:00:00.000Z', notifyCount: 7 };
  const remote = { status: 'resolved', lastSeen: '2026-12-08T00:00:00.000Z' };
  assert.equal(mergeAlertLedger({ conditions: { k: ours } }, { conditions: { k: remote } }).merged.conditions.k.notifyCount, 7);
});

test('BRO-8555 (ship-check): a stale quiet-resolve cannot hide a fire it never saw, in both directions', () => {
  const fired = { status: 'open', lastSeen: '2026-12-08T09:00:00.000Z', notifyCount: 4 };
  const staleResolve = { status: 'resolved', lastSeen: '2026-12-01T00:00:00.000Z', resolvedAt: '2026-12-08T09:05:00.000Z' };
  const base = { conditions: { k: { status: 'open', lastSeen: '2026-12-01T00:00:00.000Z', notifyCount: 3 } } };
  assert.equal(mergeAlertLedger({ conditions: { k: fired } }, { conditions: { k: staleResolve } }, base).merged.conditions.k.status, 'open');
  assert.equal(mergeAlertLedger({ conditions: { k: staleResolve } }, { conditions: { k: fired } }, base).merged.conditions.k.status, 'open');
});

test('BRO-8555 (ship-check): a non-object remote record never replaces ours', () => {
  const row = { status: 'open', lastSeen: '2026-12-08T00:00:00.000Z' };
  assert.deepEqual(mergeAlertLedger({ conditions: { k: row } }, { conditions: { k: null } }, { conditions: { k: { ...row } } }).merged.conditions.k, row);
  assert.deepEqual(mergeAlertLedger({ conditions: { k: row } }, { conditions: { k: 'x' } }).merged.conditions.k, row);
});
