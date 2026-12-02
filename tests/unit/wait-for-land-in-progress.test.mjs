// BRO-8687: wait-for-land reported NO RUN while the land.yml run for the current
// tip was in_progress, because cancelled older-tip push runs were listed first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readLatestLandRun } = require('../../scripts/lib/land-run-identity.js');
const { landVerdict } = require('../../scripts/lib/wait-for-land.js');

const TIP = '2de99d35176097efa088d71c4ca420452dac9d56';
const OLD = 'b'.repeat(40);
const run = (id, sha, status, conclusion, created) => ({ id, event: 'push', head_branch: 'land/seatplan-venue', head_sha: sha, run_attempt: 1, status, conclusion, created_at: created, updated_at: created });
// Recorded shape: older cancelled runs ahead of the current-tip in_progress run.
const payload = [
  run(46933000001, OLD, 'completed', 'cancelled', '2026-12-02T10:05:00Z'),
  run(46933961139, TIP, 'in_progress', null, '2026-12-02T10:04:00Z'),
  run(46932000000, OLD, 'completed', 'cancelled', '2026-12-02T10:00:00Z'),
];
const read = (e) => (e.includes('event=push') ? { workflow_runs: payload } : { workflow_runs: [] });

test('the in-progress run for the current tip is found, not the cancelled older-tip run', () => {
  const got = readLatestLandRun('land/seatplan-venue', { repo: 'o/r', read, readText: () => '', cache: new Map(), tipSha: TIP });
  assert.equal(got.id, 46933961139);
  const v = landVerdict({ refSha: TIP, lastSha: TIP, run: got, nowMs: Date.parse('2026-12-02T10:30:00Z') });
  assert.equal(v.verdict, 'waiting');
  assert.match(v.why, /in_progress/);
  assert.doesNotMatch(v.why, /older tip/);
});
