// BRO-5287 class guard: a Codex runner lock names its owner, a lost push is told apart from a
// lock this run still holds, and the board-workers doc only starts the lane after a lock check.
// Requires the real functions (CLAUDE.md section 15).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const r = require('../lib/codex-runner.js');

test('runnerId names the session and pid', () => {
  const id = r.runnerId({ CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_abc' }, 'host1', 42);
  assert.equal(id, 'cse_abc/42');
  assert.equal(r.runnerId({ GITHUB_RUN_ID: '9' }, 'host1', 7), 'gha-9/7');
  assert.equal(r.runnerId({}, 'host1', 7), 'host1/7');
  assert.equal(r.runnerId({ CLAUDE_CODE_REMOTE_SESSION_ID: 's', GITHUB_RUN_ID: '9' }, 'h', 1), 's/1');
  assert.equal(r.runnerId({ CLAUDE_CODE_REMOTE_SESSION_ID: 'a b/c' }, 'h', 1), 'abc/1');
  assert.equal(r.runnerId({ CLAUDE_CODE_REMOTE_SESSION_ID: 'x'.repeat(200) }, 'h', 1), 'x'.repeat(80) + '/1');
});

test('lock body carries Run: and lockRun reads it back; old stamps give empty', () => {
  const body = r.runnerLockBody({ run: 'cse_abc/42', startedMs: 0, hardEndMs: 60000, phase: 'x' });
  assert.equal(r.lockRun(body), 'cse_abc/42');
  assert.equal(r.lockRun('locked cards=BRO-1'), '');
});

test('failed lock push: own tip is not lost, a foreign tip is', () => {
  const own = new Set(['aaa']);
  assert.equal(r.lockTipVerdict({ tip: 'aaa', ownShas: own }), 'ours');
  assert.equal(r.lockTipVerdict({ tip: 'bbb', ownShas: own }), 'lost');
  assert.equal(r.lockTipVerdict({ tip: '', ownShas: own }), 'retry');
  assert.equal(r.lockTipVerdict({ tip: 'aaa', ownShas: null }), 'lost');
});

test('a stamp that may go stale before the next block stops the run', () => {
  const staleMs = 30 * 60_000;
  assert.equal(r.lockStampTooOld({ lastStampOkMs: NaN, nowMs: 0, staleMs }), true);
  assert.equal(r.lockStampTooOld({ lastStampOkMs: 0, nowMs: 60_000, staleMs }), false);
  assert.equal(r.lockStampTooOld({ lastStampOkMs: 0, nowMs: 25 * 60_000, staleMs }), true);
  assert.equal(r.lockStampTooOld({ lastStampOkMs: 0, nowMs: 25 * 60_000 - 1, staleMs }), false);
  assert.equal(r.lockStampTooOld({ lastStampOkMs: 0, nowMs: 60_000, staleMs, nextBlockMs: 25 * 60_000 }), true);
});

test('board-workers doc checks the lock anywhere before starting Codex', () => {
  const doc = fs.readFileSync(new URL('../../docs/cloud-routines/board-workers.md', import.meta.url), 'utf8');
  assert.match(doc, /Skip this lane if[\s\S]*?pgrep -f scripts\/codex\/daily-runner\.js[\s\S]*?--lock-status[\s\S]*?exits 3/);
});

test('the daily runner still uses the lock helpers', () => {
  const src = fs.readFileSync(new URL('../codex/daily-runner.js', import.meta.url), 'utf8');
  for (const fn of ['runnerId', 'runnerLockBody', 'lockTipVerdict', 'lockStampTooOld']) {
    assert.match(src, new RegExp(`R\\.${fn}\\(`), `daily-runner.js no longer calls ${fn}`);
  }
});
