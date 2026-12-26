// BRO-7843: the skeptic reviewer's numbers must reach the daily digest (scripts/health-check.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { computeSkepticReviewDigest } = require('../lib/skeptic-review-digest.js');
const healthSrc = fs.readFileSync(new URL('../health-check.js', import.meta.url), 'utf8');

test('digest row carries the counts from fixture log rows', () => {
  const r = computeSkepticReviewDigest([
    { outcome: 'block', session: 'a' }, { outcome: 'pass', session: 'a' }, { outcome: 'bypass', session: 'b' },
    { outcome: 'error' }, { outcome: 'over-budget' },
  ]);
  assert.equal(r.name, 'Skeptic review: gate telemetry');
  assert.equal(r.status, 'pass');
  assert.match(r.message, /^Skeptic review: 3 reviews \(1 passed, 1 blocked, 1 would-block over budget\), 1 bypasses, 1 errors, 2 sessions/);
});

test('health-check.js emits the skeptic row into the digest (fails if the wiring is removed)', () => {
  assert.ok(healthSrc.includes('function checkSkepticReview('), 'checkSkepticReview removed');
  assert.ok(/^\s*\.\.\.checkSkepticReview\(\),/m.test(healthSrc), 'checkSkepticReview() is not in the check list');
  assert.ok(healthSrc.includes("require('./lib/skeptic-review-digest.js')"), 'health-check does not use the real digest function');
});

test('checkSkepticReview runs for real and returns one row (unmeasurable where the log is absent)', () => {
  const { checkSkepticReview } = require('../health-check.js');
  const os = require('os'); const path = require('path');
  // A fixture root, never the live ledger (BRO-8998: the live-data-lane gate keeps bot data out of blocking tests).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skeptic-digest-'));
  const absent = checkSkepticReview(root);
  assert.equal(absent.length, 1);
  assert.equal(absent[0].name, 'Skeptic review: gate telemetry');
  assert.equal(absent[0].status, 'warn');
  assert.equal(absent[0].unmeasurable, true);
  fs.mkdirSync(path.join(root, 'data', 'audit'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'audit', 'session-retro.jsonl'), JSON.stringify({ sessionId: 's', recordedAt: new Date().toISOString(), gates: {}, skeptic: { runs: 1, gapsFound: 1, gapsAnswered: 1, errors: 0 } }) + '\n');
  const rows = checkSkepticReview(root);
  assert.equal(rows.length, 1);
  assert.ok(['pass', 'warn'].includes(rows[0].status));
  assert.ok(!rows[0].unmeasurable, 'a retro file in the root is read');
  fs.rmSync(root, { recursive: true, force: true });
});

test('writer logs to the same canonical root the digest reads (worktree rows must not be lost)', () => {
  const src = fs.readFileSync(new URL('../lib/skeptic-review-stop.mjs', import.meta.url), 'utf8');
  assert.match(src, /const LOG = path\.join\(canonicalRoot\(\), '\.cache', 'skeptic-review-stop\.log'\)/);
  // BRO-8998: the root is a parameter (tests pass a fixture) whose default is still the canonical ledger root.
  assert.match(healthSrc, /function checkSkepticReview\(root = infraReviewLedgerRoot\(\)\)/);
  assert.match(healthSrc, /path\.join\(root, '\.cache', 'skeptic-review-stop\.log'\)/);
});

test('log-absent fallback counts [VE:SKEPTIC] hits from session-retro rows in the last 7 days (fails without the fallback)', () => {
  const { computeSkepticFromRetro } = require('../lib/skeptic-review-digest.js');
  const now = Date.parse('2026-11-20T00:00:00Z');
  const r = computeSkepticFromRetro([
    { sessionId: 'a', recordedAt: '2026-11-19T10:00:00Z', gates: { '[VE:SKEPTIC]': { blocks: 2 } } },
    { sessionId: 'b', recordedAt: '2026-11-19T11:00:00Z', gates: { '[VE:SKEPTIC]': { blocks: 0, logged: 1 } } },
    { sessionId: 'c', recordedAt: '2026-11-19T12:00:00Z', gates: {} },
    { sessionId: 'old', recordedAt: '2026-11-01T12:00:00Z', gates: { '[VE:SKEPTIC]': { blocks: 9 } } },
  ], now);
  assert.equal(r.blocks, 2);
  assert.equal(r.blockedSessions, 1);
  assert.equal(r.sessions, 3);
  assert.equal(r.withGate, 2);
  assert.match(r.message, /2 blocks in 1 of 3 recorded sessions/);
  assert.ok(healthSrc.includes('computeSkepticFromRetro'), 'health-check no longer falls back to session-retro');
});

test('BRO-7872: digest shows ship-check skeptic outcomes (runs, gaps found/answered, errors) from retro rows', () => {
  const { computeSkepticFromRetro, computeSkepticReviewDigest, skepticOutcomesFromRetro } = require('../lib/skeptic-review-digest.js');
  const now = Date.parse('2026-11-20T00:00:00Z');
  const rows = [
    { sessionId: 'a', recordedAt: '2026-11-19T10:00:00Z', gates: {}, skeptic: { runs: 1, gapsFound: 5, gapsAnswered: 0, errors: 0 } },
    { sessionId: 'a', recordedAt: '2026-11-19T12:00:00Z', gates: {}, skeptic: { runs: 2, gapsFound: 1, gapsAnswered: 1, errors: 0 } },
    { sessionId: 'b', recordedAt: '2026-11-19T11:00:00Z', gates: {}, skeptic: { runs: 2, gapsFound: 3, gapsAnswered: 1, gapsRanBeforeLastEdit: 1, errors: 1 } },
    { sessionId: 'c', recordedAt: '2026-11-19T11:00:00Z', gates: {}, skeptic: { runs: 0, gapsFound: 0, gapsAnswered: 0, errors: 0 } },
    { sessionId: 'old', recordedAt: '2026-11-01T12:00:00Z', skeptic: { runs: 9, gapsFound: 9, gapsAnswered: 0, errors: 0 } },
  ];
  assert.deepEqual(skepticOutcomesFromRetro(rows, now), { sessions: 2, runs: 4, gapsFound: 4, gapsAnswered: 2, gapsRanBeforeLastEdit: 1, gapsUnrunnable: 0, errors: 1, sessionsWithUnanswered: 1 }, 'latest row per session (a row without gapsRanBeforeLastEdit reads as 0)');
  assert.match(computeSkepticFromRetro(rows, now).message, /ship-check skeptic runs: 4 runs in 2 sessions, 4 gaps found, 2 answered \(1 sessions left gaps unanswered; 1 "ran" answers older than a later code edit\), 1 errors/);
  assert.match(computeSkepticReviewDigest([], skepticOutcomesFromRetro(rows, now)).message, /4 gaps found, 2 answered/);
  assert.doesNotMatch(computeSkepticReviewDigest([]).message, /ship-check skeptic/, 'log-only call unchanged');
  assert.ok(healthSrc.includes('skepticOutcomesFromRetro'), 'health-check log path no longer reports outcomes');
});

test('BRO-8998: a gap with no runnable check is not counted as left unanswered', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  const rows = [{ sessionId: 'u', recordedAt: '2026-12-08T11:00:00Z', gates: {}, skeptic: { runs: 1, gapsFound: 2, gapsAnswered: 1, gapsUnrunnable: 1, errors: 0 } }];
  const { skepticOutcomesFromRetro } = require('../lib/skeptic-review-digest.js');
  const o = skepticOutcomesFromRetro(rows, now);
  assert.equal(o.sessionsWithUnanswered, 0);
  assert.equal(o.gapsUnrunnable, 1);
  assert.match(computeSkepticReviewDigest([], o).message, /1 had no runnable check/);
});
