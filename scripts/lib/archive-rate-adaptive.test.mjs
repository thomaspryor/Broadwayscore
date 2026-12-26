// BRO-8898: the shared archive pace learns. A fixed 10/min still drew a web.archive.org refusal every ~4 minutes from the
// 16-shard sweep (2026-12-07 15:28-15:58Z: 17 refusals, 1320 of 1800s paused), because each backoff reset to the same
// pace that had just been refused. Each refusal now doubles the shared gap (capped), and a clean streak eases it back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const L = require('./archive-rate-limiter.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'archive-rate-adaptive-'));
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, `${L.WAYBACK}.json`), 'utf8'));

test('each refusal after a backoff ends doubles the shared Wayback gap, capped at one request a minute', async () => {
  const dir = tmp(); let t = 1_000_000; const now = () => t;
  const gaps = [];
  for (let i = 0; i < 6; i++) {
    await L.reportFailure(L.WAYBACK, { dir, now, reason: 'ECONNREFUSED' });
    gaps.push(state(dir).gapMs);
    t = state(dir).backoffUntilMs + 1;
  }
  assert.deepEqual(gaps, [12000, 24000, 48000, 60000, 60000, 60000]);
  // a refusal absorbed inside a running backoff is the same incident: no extra doubling
  await L.reportFailure(L.WAYBACK, { dir, now, reason: 'ECONNREFUSED' });
  t += 1000;
  await L.reportFailure(L.WAYBACK, { dir, now, reason: 'ECONNREFUSED' });
  assert.equal(state(dir).gapMs, 60000);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('callers are spaced by the learned gap, not the configured floor', async () => {
  const dir = tmp(); let t = 5_000_000; const now = () => t;
  await L.reportFailure(L.WAYBACK, { dir, now, reason: 'ECONNREFUSED' }); // gap 6s -> 12s, 60s backoff
  t = state(dir).backoffUntilMs;
  const a = await L.acquire(L.WAYBACK, { dir, now, sleep: async () => {} });
  const b = await L.acquire(L.WAYBACK, { dir, now, sleep: async () => {} });
  assert.equal(b.slotMs - a.slotMs, 12000);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('thirty answered requests in a row ease the learned gap by a quarter, never below the floor', async () => {
  const dir = tmp(); let t = 9_000_000; const now = () => t;
  await L.reportFailure(L.WAYBACK, { dir, now, reason: 'HTTP 503' });
  await L.reportFailure(L.WAYBACK, { dir, now: () => state(dir).backoffUntilMs + 1, reason: 'HTTP 503' }); // 24s
  t = state(dir).backoffUntilMs + 1;
  for (let i = 0; i < 29; i++) await L.reportSuccess(L.WAYBACK, { dir, now });
  assert.equal(state(dir).gapMs, 24000, 'no easing before the streak completes');
  assert.equal(state(dir).backoffMs, 0, 'the backoff doubling is forgotten once its window passed');
  await L.reportSuccess(L.WAYBACK, { dir, now });
  assert.equal(state(dir).gapMs, 18000);
  for (let i = 0; i < 300; i++) await L.reportSuccess(L.WAYBACK, { dir, now });
  assert.equal(state(dir).gapMs, 6000, 'eases down to the configured floor and stops');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a refusal resets the clean streak', async () => {
  const dir = tmp(); let t = 20_000_000; const now = () => t;
  await L.reportFailure(L.WAYBACK, { dir, now, reason: 'ECONNREFUSED' }); // 12s
  t = state(dir).backoffUntilMs + 1;
  for (let i = 0; i < 20; i++) await L.reportSuccess(L.WAYBACK, { dir, now });
  await L.reportFailure(L.WAYBACK, { dir, now, reason: 'ECONNREFUSED' }); // 24s, streak 0
  t = state(dir).backoffUntilMs + 1;
  for (let i = 0; i < 20; i++) await L.reportSuccess(L.WAYBACK, { dir, now });
  assert.equal(state(dir).gapMs, 24000);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('with no learned gap, a success writes nothing (no lock on the hot path)', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, `${L.WAYBACK}.json`), JSON.stringify({ nextSlotMs: 0, backoffUntilMs: 0, backoffMs: 0 }));
  const before = fs.statSync(path.join(dir, `${L.WAYBACK}.json`)).mtimeMs;
  await L.reportSuccess(L.WAYBACK, { dir });
  assert.equal(fs.statSync(path.join(dir, `${L.WAYBACK}.json`)).mtimeMs, before);
  assert.equal(fs.existsSync(path.join(dir, `${L.WAYBACK}.lock`)), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
