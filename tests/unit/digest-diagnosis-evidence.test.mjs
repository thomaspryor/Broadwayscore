import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { diagnoseShow, loadSilentGaps } = require('../../scripts/lib/digest-diagnosis.js');

const now = new Date('2026-12-23T18:00:00Z');
const input = { row: { id: 'show', qualifies: false }, now,
  backoffAvailable: true, backoff: { lastRunAt: '2026-12-23T12:00:00Z' } };

// RULE21 BRO-9815 cousin: a recent poll alone cannot turn missing gap evidence
// into a clean audit and suppress the digest's needs-help signal.
for (const [name, audit] of [
  ['missing', null],
  ['stale', { generatedAt: '2026-12-20T18:00:00Z', gaps: [] }],
  ['invalid', { generatedAt: 'invalid', gaps: [] }],
]) {
  test(`${name} gap audit cannot diagnose waiting`, () => {
    assert.equal(diagnoseShow({ ...input, silentGaps: loadSilentGaps(audit, now) }), null);
  });
}

test('a fresh, clean audit and recent poll still diagnose waiting', () => {
  const silentGaps = loadSilentGaps({ generatedAt: '2026-12-23T17:00:00Z', gaps: [] }, now);
  assert.equal(diagnoseShow({ ...input, silentGaps }).state, 'waiting');
});

test('missing audit does not hide a known stale checker or overdue broadcast', () => {
  assert.equal(diagnoseShow({ ...input, silentGaps: null, backoff: null }).state, 'stuck');
  assert.equal(diagnoseShow({ ...input, silentGaps: null,
    backoff: { lastRunAt: '2026-12-19T18:00:00Z' } }).state, 'stuck');
  assert.equal(diagnoseShow({ ...input, silentGaps: null,
    row: { id: 'show', qualifies: true, broadcastOverdue: true } }).state, 'stuck');
});
