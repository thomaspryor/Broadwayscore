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

// Class guard: a key made from the owner's Claude sign-in dies on every sign-in reset and only the owner can
// make a new one. A job may use one only with a fallback that keeps it working, listed here with that reason.
const SIGN_IN_KEYS_WITH_FALLBACK = {
  '.github/workflows/codex-runner.yml CLAUDE_CODE_OAUTH_TOKEN': 'falls back to ANTHROPIC_API_KEY and alerts (scripts/lib/reviewer-auth.js)',
};
const SIGN_IN_KEY = /secrets(?:\.|\[['\x22])((?=[A-Z0-9_]*(?:CLAUDE|ROUTINE|ANTHROPIC_O?AUTH|(?<![A-Z0-9])FIRE_))[A-Z0-9_]+)|(experimental-cc-routine|claude_code\/routines)/g;
const signInKeyUses = (file, text) => [...text.matchAll(SIGN_IN_KEY)].map((m) => `${file} ${m[1] || m[2]}`);

test('the sign-in key scan catches the wake job as it was, and ignores ordinary keys', () => {
  assert.deepEqual(signInKeyUses('w.yml', 'A: ${{ secrets.BOARD_WORKER_FIRE_URL }}\nB: ${{ secrets.BOARD_WORKER_FIRE_TOKEN }}'), ['w.yml BOARD_WORKER_FIRE_URL', 'w.yml BOARD_WORKER_FIRE_TOKEN']);
  assert.deepEqual(signInKeyUses('w.js', "'anthropic-beta': 'experimental-cc-routine-2026-04-01'"), ['w.js experimental-cc-routine']);
  assert.deepEqual(signInKeyUses('w.yml', "${{ secrets['CLAUDE_CODE_OAUTH_TOKEN'] }} ${{ secrets.FIRE_TOKEN }} ${{ secrets.ANTHROPIC_AUTH_TOKEN }}"), ['w.yml CLAUDE_CODE_OAUTH_TOKEN', 'w.yml FIRE_TOKEN', 'w.yml ANTHROPIC_AUTH_TOKEN']);
  assert.deepEqual(signInKeyUses('w.js', 'https://api.anthropic.com/v1/claude_code/routines/trig_x/fire'), ['w.js claude_code/routines']);
  assert.deepEqual(signInKeyUses('w.yml', '${{ secrets.ANTHROPIC_API_KEY }} ${{ secrets.GITHUB_TOKEN }}'), []);
});

test('no job depends on a key made from the owner\'s Claude sign-in without a fallback', () => {
  const root = new URL('../../', import.meta.url);
  const files = ['.github', 'scripts', 'src'].flatMap((d) => fs.readdirSync(new URL(d, root), { recursive: true }).map((f) => `${d}/${f}`)).filter((f) => /\.(ya?ml|m?js|cjs|tsx?|sh)$/.test(f) && !f.includes('node_modules/'));
  assert.ok(files.filter((f) => f.startsWith('.github/workflows/')).length > 50, 'the scan must see the workflows');
  const found = [...new Set(files.flatMap((f) => signInKeyUses(f, fs.readFileSync(new URL(f, root), 'utf8'))))].sort();
  assert.deepEqual(found, Object.keys(SIGN_IN_KEYS_WITH_FALLBACK).sort(), 'start cloud work the way docs/cloud-routines/worker-wake.md does, or list the use with its fallback');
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
