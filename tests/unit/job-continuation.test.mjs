// BRO-8969: the runner continues its own timed-out / stranded / stopped-short
// jobs. Each test is one hole measured on the 2026-11-24..12-08 ledger; the
// fixtures copy the real row shapes bsc-runner.js and bsc-reconcile.js write.
// Red with the planner reverted to the old collectTimeoutResumeCandidates rules
// (timeout-only, one job-retried per jobId forever, silent skips).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  planContinuations, CONTINUATION_PROMPTS, START_GRACE_MS, MAX_CONTINUATIONS_PER_TASK, LOOKBACK_MS,
} = require('../../scripts/lib/job-continuation.js');

const NOW = Date.parse('2026-12-08T06:00:00Z');
const at = (minAgo) => new Date(NOW - minAgo * 60000).toISOString();
const T = 'linear:BRO-9001';
const spawned = (jobId, minAgo, extra = {}) => ({ ts: at(minAgo), event: 'job-spawned', taskId: T, jobId, cwd: `/wt/job-${jobId}`, model: 'opus', ...extra });
const timedOut = (jobId, minAgo, sessionId = `s-${jobId}`) => ({ ts: at(minAgo), event: 'job-failed', taskId: T, jobId, stage: 'timeout', sessionId, cwd: `/wt/job-${jobId}` });
const retried = (jobId, minAgo, sessionId = `s-${jobId}`) => ({ ts: at(minAgo), event: 'job-retried', taskId: T, jobId, sessionId });
const abandonedDisk = (jobId, minAgo) => ({ ts: at(minAgo), event: 'job-abandoned', taskId: T, jobId, reason: 'disk-pressure: Storage deferred: 20.1 GiB free, 25.0 GiB needed' });
const done = (jobId, minAgo) => ({ ts: at(minAgo), event: 'job-done', taskId: T, jobId, sessionId: `s-${jobId}` });
const plan = (entries, o = {}) => planContinuations(entries, { nowMs: NOW, ...o });
const only = (entries, o) => { const d = plan(entries, o); assert.equal(d.length, 1, JSON.stringify(d)); return d[0]; };

test('a fresh timeout is continued with its own session, worktree and model', () => {
  const d = only([spawned('j1', 130), timedOut('j1', 10)]);
  assert.equal(d.action, 'continue');
  assert.equal(d.kind, 'timeout');
  assert.equal(d.sessionId, 's-j1');
  assert.equal(d.cwd, '/wt/job-j1');
  assert.equal(d.model, 'opus');
});

test('R1 (BRO-8455): a continuation refused for low disk is handed out again, not lost', () => {
  // reconcile wrote job-retried, the resume child's runJob refused for disk on a NEW jobId
  const entries = [spawned('j1', 200), timedOut('j1', 80), retried('j1', 60), abandonedDisk('j1-resume', 60)];
  const d = only(entries);
  assert.equal(d.action, 'continue');
  assert.match(d.reason, /never started/);
  assert.equal(d.continuationsRan, 0, 'a refused continuation does not use up a turn');
});

test('R1 guard: a continuation handed out moments ago is pending, never doubled', () => {
  const d = only([spawned('j1', 200), timedOut('j1', 20), retried('j1', 5)]);
  assert.equal(d.action, 'pending');
  assert.ok(START_GRACE_MS >= 10 * 60000);
});

test('a continuation that started is followed: running = nothing to do, then its own end decides', () => {
  const running = [spawned('j1', 200), timedOut('j1', 80), retried('j1', 70), spawned('j2', 69, { resumed: true, resumeOfSession: 's-j1' })];
  assert.equal(plan(running).length, 0, 'open job: no decision');
  const finished = [...running, done('j2', 5)];
  assert.equal(plan(finished).length, 0, 'continued to done: nothing to do');
  const timedAgain = [...running, timedOut('j2', 5)];
  const d = only(timedAgain);
  assert.equal(d.action, 'continue');
  assert.equal(d.jobId, 'j2');
  assert.equal(d.continuationsRan, 1);
});

test('a later fresh run supersedes an older failure (BRO-8815 / BRO-8827 shape)', () => {
  assert.equal(plan([spawned('j1', 300), timedOut('j1', 200), spawned('j9', 100), done('j9', 20)]).length, 0);
  assert.equal(plan([spawned('j1', 300), timedOut('j1', 200), spawned('j9', 100)]).length, 0, 'fresh run still going');
});

test('R3: stranded and stopped-short jobs are continued, each with its own prompt', () => {
  const stranded = { ts: at(10), event: 'job-stranded', taskId: T, jobId: 'j1', sessionId: 's-j1', sha: 'a'.repeat(40), dirty: false };
  const d = only([spawned('j1', 100), stranded]);
  assert.equal(d.action, 'continue');
  assert.equal(d.kind, 'stranded');
  assert.equal(d.cwd, '/wt/job-j1', 'cwd comes from the job-spawned row');
  const short = { ts: at(10), event: 'job-stopped-short', taskId: T, jobId: 'j1', sessionId: 's-j1', reason: 'no THIS SESSION verdict' };
  assert.equal(only([spawned('j1', 100), short]).kind, 'stopped-short');
  for (const k of ['timeout', 'stranded', 'stopped-short']) assert.ok(CONTINUATION_PROMPTS[k].length > 80, k);
  assert.match(CONTINUATION_PROMPTS.stranded, /origin\/main/);
});

test('stranded work already on main under rebased shas is reported landed, not re-run', () => {
  const stranded = { ts: at(10), event: 'job-stranded', taskId: T, jobId: 'j1', sessionId: 's-j1', sha: 'b'.repeat(40) };
  const d = only([spawned('j1', 100), stranded], { isBranchLanded: (job) => job.jobId === 'j1' });
  assert.equal(d.action, 'landed');
});

test('R2: missing session or unrecoverable worktree is reported, never silently skipped', () => {
  const noSession = { ts: at(10), event: 'job-failed', taskId: T, jobId: 'j1', stage: 'timeout' };
  assert.equal(only([spawned('j1', 100), noSession]).action, 'unresumable');
  const gone = only([spawned('j1', 100), timedOut('j1', 10)], { isWorkspaceRecoverable: () => false });
  assert.equal(gone.action, 'unresumable');
  assert.match(gone.reason, /branch/);
});

test('R4: cap and window end in a visible decision, not a silent drop', () => {
  const entries = [spawned('j0', 900), timedOut('j0', 890)];
  let prev = 'j0';
  for (let i = 1; i <= MAX_CONTINUATIONS_PER_TASK; i++) {
    const t0 = 890 - i * 130;
    entries.push(retried(prev, t0 + 5), spawned(`j${i}`, t0, { resumed: true, resumeOfSession: `s-${prev}` }), timedOut(`j${i}`, t0 - 120));
    prev = `j${i}`;
  }
  assert.equal(only(entries).action, 'exhausted');
  const old = only([spawned('j1', LOOKBACK_MS / 60000 + 200), timedOut('j1', LOOKBACK_MS / 60000 + 60)]);
  assert.equal(old.action, 'expired');
});

test('kinds this module does not own are left alone', () => {
  const orphaned = { ts: at(10), event: 'job-orphaned', taskId: T, jobId: 'j1' };
  const memCap = { ts: at(10), event: 'job-failed', taskId: T, jobId: 'j1', stage: 'error', reason: 'memory-cap 8GB' };
  const blocked = { ts: at(10), event: 'job-blocked', taskId: T, jobId: 'j1', reason: 'owner decision' };
  for (const end of [orphaned, memCap, blocked]) assert.equal(plan([spawned('j1', 100), end]).length, 0, end.event);
  assert.equal(plan([abandonedDisk('j1', 5)]).length, 0, 'a job that never spawned is not an attempt');
});

// BRO-8969 part 3: the daily digest row.
test('digest row: gave-up jobs are an error naming the cards; continued-only is a warn; nothing is ok', () => {
  const { summarizeUnlandedJobs } = require('../../scripts/lib/job-continuation.js');
  const nowMs = Date.parse('2026-12-08T12:00:00Z');
  const at = (h) => new Date(nowMs - h * 3600 * 1000).toISOString();
  const rate = { failed: 2, stranded: 1, stoppedShort: 0 };
  const rows = [
    { ts: at(1), kind: 'timeout-resume', taskId: 'linear:BRO-1', jobId: 'j1' },
    { ts: at(2), kind: 'stranded-resume', taskId: 'linear:BRO-2', jobId: 'j2' },
    { ts: at(3), kind: 'continuation-exhausted', taskId: 'linear:BRO-3', jobId: 'j3' },
    { ts: at(30), kind: 'continuation-unresumable', taskId: 'linear:BRO-4', jobId: 'j4' }, // older than a day
    { ts: at(1), kind: 'continuation-landed', taskId: 'linear:BRO-5', jobId: 'j5' }, // landed is not giving up
  ];
  const r = summarizeUnlandedJobs({ rate, reportRows: rows, nowMs });
  assert.equal(r.status, 'error');
  assert.deepEqual(r.counts, { failed: 2, stranded: 1, stoppedShort: 0, ended: 3, continued: 2, gaveUp: 1 });
  assert.match(r.message, /3 ended without landing/);
  assert.match(r.message, /BRO-3 \(exhausted\)/);
  assert.doesNotMatch(r.message, /BRO-4|BRO-5/);
  assert.equal(summarizeUnlandedJobs({ rate, reportRows: rows.slice(0, 2), nowMs }).status, 'warn');
  assert.equal(summarizeUnlandedJobs({ rate: { failed: 0, stranded: 0, stoppedShort: 0 }, reportRows: [], nowMs }).status, 'ok');
});

test('BRO-9199: a gave-up job whose card is already closed is not an error; an open one still is', () => {
  const { summarizeUnlandedJobs } = require('../../scripts/lib/job-continuation.js');
  const nowMs = Date.parse('2026-12-08T12:00:00Z');
  const rows = [{ ts: new Date(nowMs - 3600000).toISOString(), kind: 'continuation-expired', taskId: 'linear:BRO-7', jobId: 'j7' },
    { ts: new Date(nowMs - 3600000).toISOString(), kind: 'continuation-exhausted', taskId: 'linear:BRO-8', jobId: 'j8' }];
  const rate = { failed: 2, stranded: 0, stoppedShort: 0 };
  const open = summarizeUnlandedJobs({ rate, reportRows: rows, nowMs });
  assert.equal(open.status, 'error');
  assert.deepEqual(open.gaveUpTaskIds.sort(), ['linear:BRO-7', 'linear:BRO-8']);
  const half = summarizeUnlandedJobs({ rate, reportRows: rows, nowMs, closedTaskIds: new Set(['linear:BRO-7']) });
  assert.equal(half.status, 'error');
  assert.doesNotMatch(half.message, /BRO-7 \(/);
  assert.match(half.message, /BRO-8 \(exhausted\)/);
  const all = summarizeUnlandedJobs({ rate, reportRows: rows, nowMs, closedTaskIds: new Set(['BRO-7', 'BRO-8']) });
  assert.equal(all.status, 'warn');
  assert.equal(all.counts.closedGaveUp, 2);
});

test('BRO-9199: resolved digest helper closes gave-up cards via the injected lookup, unreadable stays open', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { readUnlandedJobsDigestResolved } = require('../../scripts/lib/job-continuation.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unl-'));
  fs.mkdirSync(path.join(root, 'data', 'audit'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'audit', 'dispatch-ledger.jsonl'), '');
  const nowMs = Date.now();
  fs.writeFileSync(path.join(root, 'data', 'audit', 'reconcile-report.jsonl'),
    JSON.stringify({ ts: new Date(nowMs - 1000).toISOString(), kind: 'continuation-expired', taskId: 'linear:BRO-7' }) + '\n'
    + JSON.stringify({ ts: new Date(nowMs - 1000).toISOString(), kind: 'continuation-expired', taskId: 'linear:BRO-8' }) + '\n');
  try {
    const getIssue = async (id) => { if (id === 'BRO-8') throw new Error('down'); return { state: { type: 'completed' } }; };
    const row = await readUnlandedJobsDigestResolved({ root, nowMs, isStrandedShaLanded: () => false }, { getIssue });
    assert.equal(row.status, 'error');
    assert.deepEqual(row.gaveUpTaskIds, ['linear:BRO-8']);
    assert.equal(row.counts.closedGaveUp, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('ship-check: a continuation refused 3 times stops being handed out (no budget runaway)', () => {
  const twice = [spawned('j1', 300), timedOut('j1', 280), retried('j1', 200), abandonedDisk('r1', 200), retried('j1', 100), abandonedDisk('r2', 100)];
  assert.equal(only(twice).action, 'continue', 'two refusals still re-arm');
  const thrice = [...twice, retried('j1', 30), abandonedDisk('r3', 30)];
  const d = only(thrice);
  assert.equal(d.action, 'exhausted');
  assert.match(d.reason, /handed out 3 times and never started/);
});

test('live-ledger check: a job acked as landed (landed-acked) is resolved, never continued', () => {
  const stranded = { ts: at(60), event: 'job-stranded', taskId: T, jobId: 'j1', sessionId: 's-j1', sha: 'a'.repeat(40) };
  assert.equal(only([spawned('j1', 120), stranded]).action, 'continue');
  const acked = { ts: at(30), event: 'landed-acked', taskId: T, jobId: 'j1' };
  assert.equal(plan([spawned('j1', 120), stranded, acked]).length, 0);
});

test('unlanded digest identifies failed, stranded and stopped-short tasks with a bounded list', () => {
  const { summarizeUnlandedJobs } = require('../../scripts/lib/job-continuation.js');
  const rate = { failed: 1, stranded: 1, stoppedShort: 1, failedTaskIds: ['linear:BRO-11'], strandedTaskIds: ['linear:BRO-12'], stoppedShortTaskIds: ['linear:BRO-13'] };
  const row = summarizeUnlandedJobs({ rate, nowMs: Date.now() });
  assert.equal(row.status, 'warn');
  for (const id of ['BRO-11 (failed)', 'BRO-12 (stranded)', 'BRO-13 (stopped short)']) assert.ok(row.message.includes(id));
  const many = summarizeUnlandedJobs({ rate: { failed: 9, failedTaskIds: Array.from({ length: 9 }, (_, i) => `linear:BRO-${i}`) }, nowMs: Date.now() });
  assert.match(many.message, /BRO-7 \(failed\)/);
  assert.doesNotMatch(many.message, /BRO-8 \(failed\)/);
});

test('unlanded row cannot be verified from a CI snapshot', async () => {
  const { UNLANDED_DIGEST_NAME } = require('../../scripts/lib/job-continuation.js');
  const { rowRequiresLive, rowAbsentCheckCmd } = require('../../scripts/lib/health-row-check-cmd.js');
  const { probeHealthRowLive } = require('../../scripts/lib/health-row-probe.js');
  assert.equal(rowRequiresLive(UNLANDED_DIGEST_NAME), true);
  assert.match(rowAbsentCheckCmd(UNLANDED_DIGEST_NAME), / --live$/);
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unlanded-missing-'));
  try { assert.equal((await probeHealthRowLive(UNLANDED_DIGEST_NAME, { root })).verdict, 'unknown'); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
});
