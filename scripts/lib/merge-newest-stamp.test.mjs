import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mergeNytSpotlightCheck, mergeFingerprintCollisions, mergePollerBackoff, mergeSerpLedger } from './merge-newest-stamp.js';
import { disqualifyingPath } from './api-fallback-disqualifier-core.js';
import registry from './reconcile-merged-json.js';

const PATHS = [
  'data/audit/nyt-spotlight-check.json',
  'data/audit/poller-backoff/some-show-2026.json',
  'data/audit/cross-show-fingerprint-collisions.json',
  'data/audit/serp-burst-ledger.json',
  'data/audit/serp-session-ledger.json',
];
const older = '2026-12-01T00:00:00.000Z';
const newer = '2026-12-02T00:00:00.000Z';

test('the poller/rebuild audit files no longer disqualify the push fallback (BRO-9712)', () => {
  for (const p of PATHS) assert.equal(disqualifyingPath([p], registry), null, p);
});

test('newest stamp wins on either side; a missing remote keeps ours', () => {
  for (const [merge, field] of [[mergeNytSpotlightCheck, 'lastCheckedAt'], [mergeFingerprintCollisions, 'timestamp']]) {
    assert.equal(merge({ [field]: older }, { [field]: newer }).merged[field], newer);
    assert.equal(merge({ [field]: newer }, { [field]: older }).merged[field], newer);
    assert.equal(merge({ [field]: older }, null).merged[field], older);
  }
});

test('poller backoff keeps the later poll and the later TB attempt', () => {
  const ours = { lastRunAt: newer, consecutiveNoOp: 1, tbDirect: { misses: 1, lastAttemptAt: older } };
  const theirs = { lastRunAt: older, consecutiveNoOp: 9, tbDirect: { misses: 4, lastAttemptAt: newer } };
  for (const [a, b] of [[ours, theirs], [theirs, ours]]) {
    const { merged } = mergePollerBackoff(a, b);
    assert.equal(merged.consecutiveNoOp, 1);
    assert.equal(merged.tbDirect.misses, 4);
  }
});

test('SERP ledgers keep the higher same-day counts and the later day', () => {
  const a = { date: '2026-12-02', globalBursts: 3, tripwireAlerted: false, perShow: { x: 2 }, lastBurstAt: { x: older } };
  const b = { date: '2026-12-02', globalBursts: 1, tripwireAlerted: true, perShow: { x: 1, y: 1 }, lastBurstAt: { x: newer } };
  assert.deepEqual(mergeSerpLedger(a, b).merged, { date: '2026-12-02', globalBursts: 3, tripwireAlerted: true, perShow: { x: 2, y: 1 }, lastBurstAt: { x: newer } });
  const yesterday = { date: '2026-12-01', globalBursts: 9, perShow: { z: 9 }, lastBurstAt: { z: older } };
  for (const [l, r] of [[a, yesterday], [yesterday, a]]) {
    const { merged } = mergeSerpLedger(l, r);
    assert.equal(merged.globalBursts, 3);
    assert.deepEqual(Object.keys(merged.lastBurstAt).sort(), ['x', 'z']);
  }
});

test('push-via-git-api-merge.js resolves every path, including an absent remote', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9712-'));
  const ours = path.join(dir, 'ours');
  const remote = path.join(dir, 'remote');
  fs.writeFileSync(ours, JSON.stringify({ lastRunAt: newer }));
  fs.writeFileSync(remote, '');
  const cli = new URL('./push-via-git-api-merge.js', import.meta.url).pathname;
  for (const p of PATHS) {
    const out = execFileSync('node', [cli, p, ours, remote], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    assert.equal(JSON.parse(out).lastRunAt, newer, p);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
