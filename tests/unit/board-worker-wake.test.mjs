// BRO-6715, BRO-10179: a run of board-worker-wake.yml is a request; the hourly task reads the newest one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { newestWakeRequest, runsPath } = require('../../scripts/lib/board-worker-wake.js');
const now = Date.parse('2026-12-29T02:00:00Z');
const run = (created_at, conclusion = 'success') => ({ created_at, conclusion });

test('the newest request wins, whatever its result and order', () => {
  assert.equal(newestWakeRequest({ workflow_runs: [run('2026-12-29T00:10:00Z'), run('2026-12-29T01:40:00Z', 'cancelled'), run('2026-12-29T01:00:00Z', 'failure')] }, { now }), '2026-12-29T01:40:00.000Z');
});

test('nothing in the window is null; old, future and broken rows do not count', () => {
  assert.equal(newestWakeRequest({ workflow_runs: [] }, { now }), null);
  assert.equal(newestWakeRequest({ workflow_runs: [run('2026-12-28T22:59:00Z'), run('2026-12-29T02:05:00Z'), run('nope'), null] }, { now }), null);
});

test('a request stamped a few seconds ahead of our clock still counts', () => {
  assert.equal(newestWakeRequest({ workflow_runs: [run('2026-12-29T02:00:20Z')] }, { now }), '2026-12-29T02:00:20.000Z');
});

test('an answer that is not a run list throws, so a failed look is never "nothing waiting"', () => {
  for (const bad of [null, {}, { message: 'Bad credentials' }]) assert.throws(() => newestWakeRequest(bad, { now }), /no run list/);
});

test('the query asks for the window only', () => {
  assert.match(runsPath(now), /board-worker-wake\.yml\/runs\?.*created=%3E%3D2026-12-28T23%3A00%3A00/);
});

test('no file that starts a worker reads a stored key (it died with the Dec 25 sign-in reset)', () => {
  for (const f of ['.github/workflows/board-worker-wake.yml', 'scripts/wake-board-worker.js', 'scripts/lib/board-worker-wake.js']) {
    assert.doesNotMatch(fs.readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8'), /secrets\.|BOARD_WORKER_FIRE/, f);
  }
});

test('requestWake only dispatches inside GitHub Actions and never throws', async () => {
  const { requestWake } = require('../../scripts/lib/board-worker-wake.js');
  let calls = 0;
  const fetchImpl = async (u, o) => { calls++; assert.match(u, /actions\/workflows\/board-worker-wake\.yml\/dispatches$/); return { ok: true }; };
  assert.equal((await requestWake({ env: { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }, fetchImpl })).why, 'not-in-actions');
  assert.equal(calls, 0, 'a dev machine or a unit test never starts a run');
  assert.equal((await requestWake({ env: { GITHUB_ACTIONS: 'true', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }, fetchImpl })).why, 'not-in-actions', 'opt-in flag required');
  assert.equal(calls, 0);
  const env = { BOARD_WORKER_WAKE_ENABLED: 'true', GITHUB_ACTIONS: 'true', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' };
  assert.equal((await requestWake({ env, fetchImpl, reason: 'BRO-1' })).requested, true);
  assert.equal((await requestWake({ env, fetchImpl: async () => ({ ok: false, status: 403 }) })).why, 'http-403');
  assert.match((await requestWake({ env, fetchImpl: async () => { throw new Error('net'); } })).why, /^error: net/);
});
