import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { runResumeWithWorkspaceRetry } = require('../../scripts/lib/resume-workspace-retry.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// BRO-9199: replay of BRO-9484 (2026-12-18): the worktree GC removed the
// folder a second after the resume started; the resume failed with
// implementer-error and the job counted as "ended without landing".
function harness({ results, existsSeq, restoreResult = 'job/bro-9484' }) {
  const calls = { run: 0, restore: 0, sleeps: [] };
  let e = 0;
  return {
    calls,
    opts: {
      cwd: '/wt/job-bro-9484',
      run: async () => results[calls.run++],
      exists: () => existsSeq[Math.min(e++, existsSeq.length - 1)],
      restore: () => { calls.restore++; return restoreResult; },
      sleep: async (ms) => { calls.sleeps.push(ms); },
      settleMs: 7,
    },
  };
}

test('folder removed mid-start: restores it and retries once', async () => {
  const h = harness({ results: [{ ok: false, stage: 'implementer-error' }, { ok: true }], existsSeq: [false, false] });
  const out = await runResumeWithWorkspaceRetry(h.opts);
  assert.equal(out.result.ok, true);
  assert.equal(out.retried, true);
  assert.equal(h.calls.run, 2);
  assert.equal(h.calls.restore, 1);
  assert.deepEqual(h.calls.sleeps, [7]);
});

test('ordinary failure with the folder still there is not retried', async () => {
  const h = harness({ results: [{ ok: false, stage: 'timeout' }], existsSeq: [true] });
  const out = await runResumeWithWorkspaceRetry(h.opts);
  assert.equal(out.retried, false);
  assert.equal(h.calls.run, 1);
  assert.equal(h.calls.restore, 0);
});

test('success is returned untouched', async () => {
  const h = harness({ results: [{ ok: true }], existsSeq: [false] });
  const out = await runResumeWithWorkspaceRetry(h.opts);
  assert.equal(out.result.ok, true);
  assert.equal(h.calls.run, 1);
});

test('branch gone too: keeps the first failure, no second run', async () => {
  const h = harness({ results: [{ ok: false, stage: 'implementer-error' }], existsSeq: [false, false], restoreResult: null });
  const out = await runResumeWithWorkspaceRetry(h.opts);
  assert.equal(out.result.stage, 'implementer-error');
  assert.equal(h.calls.run, 1);
});

test('only one retry even if the second attempt also loses the folder', async () => {
  const h = harness({ results: [{ ok: false }, { ok: false }], existsSeq: [false, false, false] });
  await runResumeWithWorkspaceRetry(h.opts);
  assert.equal(h.calls.run, 2);
});

test('resume-headless-job.js routes runJob through the retry helper', () => {
  const src = readFileSync(path.join(ROOT, 'scripts', 'resume-headless-job.js'), 'utf8');
  assert.match(src, /runResumeWithWorkspaceRetry\(\{/);
  assert.doesNotMatch(src, /const r = await runJob\(/);
});
