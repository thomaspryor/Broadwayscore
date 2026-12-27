// BRO-9199: a revoked Claude login must cost no card anything. The row below is
// the real 2026-12-25 one (BRO-9936). Seven of these parked four cards.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const lo = require('./login-outage.js');
const ledger = require('./dispatch-ledger.js');
// The disk budget is not under test, and a low-disk Mac must not skip these tests.
// bsc-runner takes this function when it loads, so swap it first.
assert.equal(require.cache[require.resolve('./bsc-runner.js')], undefined);
require('./mac-storage-budget.js').acquireStorage = () => () => {};
// Nor may it touch the live leases or alert ledger.
process.env.BSC_JOB_LEASE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'login-out-leases-'));
after(() => fs.rmSync(process.env.BSC_JOB_LEASE_ROOT, { recursive: true, force: true }));
require('./owner-alert-router.js').resolveCondition = () => false;
const { computeJobLaneOutcomeRate } = require('./dispatch-health.js');
const core = require('./dispatch-watchdog-core.js');
const { planContinuations } = require('./job-continuation.js');

const DETAIL = 'e":"success","api_error_status":401,"api_error_type":"authentication_error","api_error_origin":"first_party","api_error":"token_revoked","result":"Failed to authenticate: OAuth token revoked. Set CLAUDE_CODE_OAUTH_TOKEN to a new token from `claude setup-token`, or unset it and run `claude auth login';
const T = 'linear:BRO-9936';
const NOW = Date.parse('2026-12-26T01:00:00Z');
const at = (min) => new Date(NOW - min * 60000).toISOString();
const spawned = (jobId, min, x = {}) => ({ ts: at(min), event: 'job-spawned', taskId: T, jobId, cwd: '/wt/' + jobId, ...x });
const loginDeath = (jobId, min, x = {}) => ({ ts: at(min), event: 'job-failed', taskId: T, jobId, stage: 'implementer-error', costUSD: 0, detail: DETAIL, ...x });
const revoked = () => ({ ok: false, reason: 'auth-rejected', detail: 'exit 1: Failed to authenticate: OAuth token revoked.' });

test('only a zero-cost login death is a login failure', () => {
  assert.equal(lo.isLoginFailure(loginDeath('j', 1)), true, 'rows from before the stamp');
  assert.equal(lo.isLoginFailure(loginDeath('j', 1, { detail: 'cut off', failureClass: 'auth' })), true);
  assert.equal(lo.isLoginFailure(loginDeath('j', 1, { costUSD: 1.2 })), false, 'it did real work first');
  assert.equal(lo.isLoginFailure(loginDeath('j', 1, { stage: 'timeout', detail: 'killed at 7200000ms' })), false);
  assert.equal(lo.isLoginFailure(loginDeath('j', 1, { detail: 'exit 1: Overloaded' })), false);
  assert.equal(lo.isLoginFailure(loginDeath('j', 1, { costUSD: null })), false, 'unknown cost proves nothing');
  assert.equal(lo.classifyRunFailure({ ok: true, costUSD: 0, resultText: 'Not logged in · Please run /login' }), 'auth', 'logged-out CLI exiting 0');
  assert.equal(lo.classifyRunFailure({ ok: true, costUSD: 0.4, resultText: 'Failed to authenticate was the bug; fixed.' }), null);
  assert.equal(lo.classifyRunFailure({ ok: false, stage: 'implementer-error', costUSD: 0, errorResultText: 'API Error: Overloaded', errorDetail: 'hook: 401 from api.linear.app' }), null);
  assert.equal(lo.classifyRunFailure({ ok: false, stage: 'implementer-error', costUSD: 0, errorResultText: 'Failed to authenticate: OAuth token revoked.', errorDetail: 'x' }), 'auth');
});

test('admission: pings only after a login death, refuses only on a real login error, fails open', () => {
  let pings = 0;
  const admit = (entries, answer) => lo.checkLoginAdmission({ readEntries: () => entries, ping: () => { pings++; return answer(); } }).ok;
  assert.equal(admit([], revoked), true);
  assert.equal(admit([loginDeath('a', 9), { event: 'job-done', taskId: 'x', jobId: 'b' }], revoked), true);
  assert.equal(pings, 0, 'a healthy fleet never pings');
  const down = [loginDeath('a', 9), { event: 'job-abandoned', taskId: 'x', jobId: 'b', reason: 'auth-rejected: x' }];
  assert.equal(admit([...down, { event: 'job-orphaned', taskId: 'x', jobId: 'c' }, loginDeath('w', 1, { stage: 'worktree-error', detail: 'git' })], revoked), false, 'an end that proves nothing about login does not disarm it');
  assert.equal(admit(down, revoked), false, 'refusals in between do not disarm the gate');
  assert.equal(admit(down, () => ({ ok: true })), true, 'clears itself once login works');
  assert.equal(admit(down, () => ({ ok: false, reason: 'auth-rejected', detail: 'exit 1: Overloaded' })), true);
  assert.equal(admit(down, () => ({ ok: false, reason: 'spawn-starved', detail: 'ETIMEDOUT' })), true);
  assert.equal(admit(down, () => ({ ok: false, reason: 'auth-rejected', detail: 'warning: noise', resultText: 'Failed to authenticate: OAuth token revoked.' })), false, 'noise on stderr does not hide it');
  assert.equal(admit(down, () => ({ ok: false, reason: 'auth-rejected', detail: 'hook: 401 from api.linear.app', resultText: 'API Error: Overloaded' })), true, 'nor does another service\'s 401 refuse');
  const err = console.error; console.error = () => {};
  try { assert.equal(admit(down, () => { throw new Error('boom'); }), true); } finally { console.error = err; }
});

test('a login death is no strike on the card and no failed job in the digest row', () => {
  const rows = [{ ts: at(31), event: 'launch', taskId: T, workspaceRef: `headless:${T}` }, spawned('j', 30), loginDeath('j', 29)];
  assert.equal(ledger.deadAttemptsForTask(T, rows).length, 0);
  assert.equal(ledger.deadAttemptsForTask(T, [loginDeath('j', 1, { detail: 'exit 1: crash' })]).length, 1);
  const r = computeJobLaneOutcomeRate(rows, { nowMs: NOW, windowDays: 1 });
  assert.deepEqual([r.failed, r.abandoned], [0, 1]);
});

test('a login death at the end of a chain does not hide the failure before it', () => {
  const chain = (end) => [{ ts: at(301), event: 'launch', taskId: T, workspaceRef: `headless:${T}` }, spawned('j1', 300), end,
    { ts: at(170), event: 'job-retried', taskId: T, jobId: 'j1', sessionId: 's1' }, spawned('r1', 169, { resumeOfSession: 's1' }), loginDeath('r1', 168)];
  const timeout = { ts: at(180), event: 'job-failed', taskId: T, jobId: 'j1', stage: 'timeout', sessionId: 's1', costUSD: 9 };
  const r = computeJobLaneOutcomeRate(chain(timeout), { nowMs: NOW, windowDays: 1 });
  assert.deepEqual([r.failed, r.abandoned], [1, 0]);
  // Nor may the orphan sweep hand the card to a fresh session: j1 is still resumable.
  const { classifyOrphanedInFlight } = require('./linear-orphaned-inflight.js');
  const issues = [{ identifier: 'BRO-9936', title: 'x', state: { type: 'started', name: 'In Progress' }, comments: { nodes: [] } }];
  const sweep = (ledgerEntries) => classifyOrphanedInFlight({ issues, ledgerEntries, nowMs: NOW }).skipped.map((s) => s.reason);
  assert.deepEqual(sweep(chain(timeout)), ['login-dead-resume']);
  const orphan = { ts: at(180), event: 'job-orphaned', taskId: T, jobId: 'j1', sessionId: 's1' };
  assert.ok(!sweep(chain(orphan)).includes('login-dead-resume'), 'nothing resumes an orphan twice, so the card must move');
  const stranded = { ts: at(180), event: 'job-stranded', taskId: T, jobId: 'j1', sessionId: 's1', costUSD: 9, sha: 'abc' };
  const late = computeJobLaneOutcomeRate(chain(stranded), { nowMs: NOW, windowDays: 1, isStrandedShaLanded: () => true });
  assert.deepEqual([late.done, late.failed], [1, 0], 'work that landed late still counts as landed');
  assert.ok(!sweep([spawned('j', 300), loginDeath('j', 299)]).includes('login-dead-resume'), 'a first run is re-dispatched');
});

test('three login refusals hold the whole sweep, like disk and memory', () => {
  const rows = [1, 2, 3].map((n) => ({ ts: at(4 - n), event: 'job-abandoned', taskId: `t${n}`, reason: 'auth-rejected: x' }));
  assert.match(core.launchRefusalStreak(rows, { now: NOW }).reason, /^auth-rejected/);
  const limit = rows.map((r) => ({ ...r, reason: 'disk-pressure: Mac job limit: j is already running' }));
  assert.equal(core.launchRefusalStreak(limit, { now: NOW }), null);
});

test('a resume that died on login uses up no continuation', () => {
  const rows = [spawned('j1', 300), { ts: at(180), event: 'job-failed', taskId: T, jobId: 'j1', stage: 'timeout', sessionId: 's1', cwd: '/wt/j1' }];
  for (const [n, min] of [[1, 170], [2, 140], [3, 110]]) {
    rows.push({ ts: at(min), event: 'job-retried', taskId: T, jobId: 'j1', sessionId: 's1' },
      spawned(`r${n}`, min - 1, { resumeOfSession: 's1' }), loginDeath(`r${n}`, min - 2));
  }
  const [d] = planContinuations(rows, { nowMs: NOW });
  assert.equal(d.action, 'continue');
  assert.equal(d.jobId, 'j1');
  assert.equal(d.continuationsRan, 0);
});

// Runs the real runJob with a stub `claude`, always: if the gate under test is ever
// missing, runJob goes on to spawn, and that must never be a real worker.
async function withRunner(t, opts, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-out-'));
  // Long tail after the sentence: errorDetail alone would lose it.
  const envelope = JSON.stringify({ type: 'result', is_error: true, result: 'Failed to authenticate: OAuth token revoked.', session_id: 's', total_cost_usd: 0, pad: 'y'.repeat(900) });
  fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\ncat >/dev/null\ntouch '${dir}/spawned'\necho '${envelope}'\nexit 1\n`, { mode: 0o755 });
  const env = { CLAUDE_BIN: path.join(dir, 'claude'), BSC_DISPATCH_DISK_FLOOR_GB: '0' };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const rows = [];
  const saved = ledger.appendEntry;
  const savedErr = console.error;
  ledger.appendEntry = (e) => { rows.push(e); return e; };
  console.error = () => {};
  Object.assign(process.env, env);
  try {
    const res = await require('./bsc-runner.js').runJob({
      prompt: 'x', killSwitchEnv: 'NO_SUCH_SWITCH', memoryPressureFn: () => null, jobToWaitForFn: () => null,
      isolate: false, cwd: dir, taskId: `test:login-${process.pid}-${t.name.length}`, ...opts,
    });
    fn(res, rows, fs.existsSync(path.join(dir, 'spawned')));
  } finally {
    ledger.appendEntry = saved; console.error = savedErr;
    for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('runJob spawns nothing while login is broken', (t) => withRunner(t, { loginAdmissionFn: () => ({ ok: false, detail: 'token revoked' }) }, (res, rows, didSpawn) => {
  assert.equal(didSpawn, false);
  assert.equal(res.stage, 'auth-rejected');
  assert.deepEqual(rows.map((r) => r.event), ['job-abandoned']);
  assert.ok(lo.isMachineRefusal(rows[0].reason));
}));

test('runJob asks checkLoginAdmission by default', async (t) => {
  const real = lo.checkLoginAdmission;
  lo.checkLoginAdmission = () => ({ ok: false, detail: 'default gate' });
  try {
    await withRunner(t, {}, (res, rows, didSpawn) => {
      assert.equal(didSpawn, false);
      assert.equal(res.detail, 'default gate');
    });
  } finally { lo.checkLoginAdmission = real; }
});

test('runJob stamps the worker that hit the login error', (t) => withRunner(t, { loginAdmissionFn: () => ({ ok: true }) }, (res, rows, didSpawn) => {
  assert.equal(didSpawn, true);
  assert.equal(res.failureClass, 'auth');
  const failed = rows.find((r) => r.event === 'job-failed');
  assert.equal(failed.failureClass, 'auth');
  assert.ok(lo.isLoginFailure(failed));
}));

// The held claim is what parked the four cards: the next dispatch refused
// ("another dispatch attempt claimed it very recently") and never launched.
function linearNext(result) {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const issue = {
      id: 'uuid-9398', identifier: 'BRO-9398', title: 'Login outage fixture',
      description: '## Acceptance criteria\\n\`node --test scripts/lib/login-outage.test.mjs\`',
      url: 'https://linear.app/x/issue/BRO-9398/x', priority: 1,
      state: { id: 't', name: 'Todo', type: 'unstarted' },
      labels: { nodes: [{ name: 'mac-only' }] }, comments: { nodes: [] },
    };
    main(['--id', issue.identifier, '--no-detach', '--mac-headless'], {
      getIssue: async () => issue,
      launchCmux: () => { throw new Error('no tab expected'); },
      runJobFn: async () => (${JSON.stringify(result)}),
      cmuxAvailable: () => true, listWorkspaces: () => [], isDoneTitle: () => false,
      claudeAliveIn: () => false, terminalSurfaceAliveIn: () => false,
      readLedgerEntries: () => [], appendLedgerEntry: () => {},
      listOpenIssuesWithDescriptions: async () => [], loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => ({ ok: true, nonce: 'n' }), releaseDispatchClaim: () => console.error('CLAIM_RELEASED'),
      listWorkBranchStatuses: () => [],
      linear: { createComment: async () => { console.error('CARD_COMMENT'); }, getTeam: async () => ({ states: [] }), getIssue: async () => issue, updateIssue: async () => {}, TEAM_KEY: 'BRO' },
    });
  `;
  const env = { ...process.env };
  delete env.CLAUDE_CODE_REMOTE;
  delete env.LINEAR_NEXT_DISABLED;
  return spawnSync(process.execPath, ['-e', script], { cwd: path.resolve(import.meta.dirname, '../..'), encoding: 'utf8', timeout: 30000, env });
}

for (const [name, result] of [
  ['refused before spawn', { ok: false, jobId: 'j', stage: 'auth-rejected' }],
  ['died at login', { ok: false, jobId: 'j', stage: 'implementer-error', failureClass: 'auth' }],
]) {
  test(`linear-next releases the card when the worker ${name}`, () => {
    const { status, stderr } = linearNext(result);
    assert.match(stderr, /CLAIM_RELEASED/, stderr);
    assert.doesNotMatch(stderr, /CARD_COMMENT/);
    assert.equal(status, 1);
  });
}

test('linear-next still holds the claim when a worker really failed', () => {
  const { stderr } = linearNext({ ok: false, jobId: 'j', stage: 'implementer-error', failureClass: null });
  assert.doesNotMatch(stderr, /CLAIM_RELEASED|did not run/, stderr);
});
