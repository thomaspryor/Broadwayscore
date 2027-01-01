import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
// Never read the real data/audit/job-leases (live-data-lane, BRO-8124): every
// gatherDigest call here uses an empty fixture lease root.
process.env.BSC_JOB_LEASE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-pipeline-leases-'));
// Work under a day old is never stuck (BRO-9666), so these folders' commits are two days old unless a test says otherwise.
const daysAgo = (n) => `${Math.floor(Date.now() / 1000) - n * 86400} +0000`;
process.env.GIT_COMMITTER_DATE = daysAgo(2);
const digest = require('./overnight-digest.js');
const { rowAbsentCheckCmd, rowRequiresLive } = require('./health-row-check-cmd.js');
const { isIssueMissingOnRead } = require('./linear-client.js');
const { isSkipPlaceholder } = require('./health-row-probe.js');

test('BRO-7276: every stuck-row filer uses a safe live command', () => {
  const { planAutofix, buildCardNotes, localRollupIssues } = require('./digest-autofix.js');
  const { isSafeCheckCommand } = require('./verify-gate.js');
  const command = rowAbsentCheckCmd('Stuck pipeline items');
  assert.match(command, / --live$/);
  assert.equal(rowRequiresLive(' Stuck pipeline items '), true);
  assert.equal(isSafeCheckCommand(command), true);
  for (const input of [
    { health: {}, extraIssues: localRollupIssues({ stuckCount: 1, stuckSignals: ['Unmerged work'] }) },
    { health: { warns: [{ name: 'Stuck pipeline items', message: 'Unmerged work' }] } },
  ]) {
    assert.ok(buildCardNotes(planAutofix({ ...input, tasks: [] })[0]).includes(command));
  }
  for (const name of ['Data freshness gaps', 'Dispatch health']) {
    assert.equal(rowRequiresLive(name), false);
    assert.doesNotMatch(rowAbsentCheckCmd(name), /--live/);
  }
});

test('BRO-7276: unavailable Mac sources cannot produce a clean live verdict', () => {
  const off = digest.stuckPipelineRow({ macSourcesPresent: false });
  assert.equal(isSkipPlaceholder(off), true);
  assert.equal(isSkipPlaceholder(digest.stuckPipelineRow({ macSourcesPresent: true })), false);
  assert.equal(digest.stuckPipelineRow({ macSourcesPresent: false, signals: ['Review regression'] }).status, 'warn');
  assert.equal(digest.stuckPipelineRow({ macSourcesPresent: true, errors: ['git timed out'] }).status, 'warn');
});

test('BRO-7276: a cloud worktree directory is not proof of Mac source availability', () => {
  assert.equal(digest.hasMacStuckSources({ repo: process.cwd(), platform: 'linux', exists: () => true }), false);
  assert.equal(digest.hasMacStuckSources({ repo: process.cwd(), platform: 'darwin', exists: () => false }), false);
  assert.equal(digest.hasMacStuckSources({ repo: process.cwd(), platform: 'darwin', exists: () => true }), true);
});

test('BRO-7276: missing issue reads are distinct from transient and permission errors', () => {
  assert.equal(isIssueMissingOnRead(new Error('Linear GraphQL error: Entity not found: Issue')), true);
  assert.equal(isIssueMissingOnRead({ linearErrors: [{ message: 'Entity not found: Issue' }] }), true);
  for (const message of ['fetch failed', 'HTTP 429', 'Unauthorized', 'Entity not found: IssueLabel']) {
    assert.equal(isIssueMissingOnRead(new Error(message)), false, message);
  }
});

test('BRO-7276: digest recognizes rebased patches while retaining real unlanded work', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-pipeline-'));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(root, 'base'), 'base\n');
    git(root, 'add', '.'); git(root, 'commit', '-qm', 'base');
    const base = git(root, 'rev-parse', 'HEAD');
    const wtRoot = path.join(root, '.claude', 'worktrees');
    const add = (name, contents) => {
      const wt = path.join(wtRoot, name);
      git(root, 'worktree', 'add', '-qb', name, wt, base);
      fs.writeFileSync(path.join(wt, name), contents);
      git(wt, 'add', name); git(wt, 'commit', '-qm', 'fix(BRO-7276): same subject');
      return wt;
    };
    const landed = add('landed', 'landed patch\n');
    add('stranded', 'different patch, identical subject\n');
    add('job-unlanded', 'headless work still needs landing\n');
    fs.writeFileSync(path.join(root, 'other'), 'main moved\n');
    git(root, 'add', 'other'); git(root, 'commit', '-qm', 'main moved');
    git(root, 'cherry-pick', git(landed, 'rev-parse', 'HEAD'));
    git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const result = digest.gatherDigest({ repo: root, skipFetch: true, skipCmux: true });
    assert.deepEqual(result.stuck.worktrees.map(x => x.split(':')[0]).sort(), ['job-unlanded', 'stranded']);
    assert.deepEqual(result.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('BRO-7365: a worktree whose only unlanded commit is STATE.md, after its card landed, is not stuck', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-pipeline-state-'));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(root, 'base'), 'base\n');
    git(root, 'add', '.'); git(root, 'commit', '-qm', 'base');
    const base = git(root, 'rev-parse', 'HEAD');
    const wt = path.join(root, '.claude', 'worktrees', 'BRO-9484-fix');
    git(root, 'worktree', 'add', '-qb', 'BRO-9484-fix', wt, base);
    fs.writeFileSync(path.join(wt, 'code.js'), 'v1\n');
    git(wt, 'add', 'code.js'); git(wt, 'commit', '-qm', 'fix: parser (BRO-9484)');
    // land.yml rebases: main carries the same work under a new sha, then moves on
    fs.writeFileSync(path.join(root, 'code.js'), 'v1\n');
    git(root, 'add', 'code.js'); git(root, 'commit', '-qm', 'fix: parser (BRO-9484)');
    fs.writeFileSync(path.join(root, 'code.js'), 'v2 later edit\n');
    git(root, 'add', 'code.js'); git(root, 'commit', '-qm', 'later unrelated edit');
    // the job then wrote its scratch handoff and stopped
    fs.writeFileSync(path.join(wt, 'STATE.md'), 'notes\n');
    git(wt, 'add', 'STATE.md'); git(wt, 'commit', '-qm', 'wip: STATE.md (BRO-9484)');
    // a sibling with real unlanded work stays flagged
    const real = path.join(root, '.claude', 'worktrees', 'BRO-9490-real');
    git(root, 'worktree', 'add', '-qb', 'BRO-9490-real', real, base);
    fs.writeFileSync(path.join(real, 'new.js'), 'unlanded\n');
    git(real, 'add', 'new.js'); git(real, 'commit', '-qm', 'feat: new thing (BRO-9490)');
    git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const result = digest.gatherDigest({ repo: root, skipFetch: true, skipCmux: true });
    assert.deepEqual(result.stuck.worktrees.map(x => x.split(':')[0]), ['BRO-9490-real']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('BRO-7365: a worktree a running job holds is not stuck', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-pipeline-live-'));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(root, 'base'), 'base\n');
    git(root, 'add', '.'); git(root, 'commit', '-qm', 'base');
    const base = git(root, 'rev-parse', 'HEAD');
    const mk = (name) => {
      const wt = path.join(root, '.claude', 'worktrees', name);
      git(root, 'worktree', 'add', '-qb', name, wt, base);
      fs.writeFileSync(path.join(wt, `${name}.js`), 'work\n');
      git(wt, 'add', '.'); git(wt, 'commit', '-qm', `feat: ${name}`);
      return wt;
    };
    const running = mk('job-running');
    mk('job-idle');
    git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const result = digest.gatherDigest({ repo: root, skipFetch: true, skipCmux: true, isJobRunning: (wt) => wt === running });
    assert.deepEqual(result.stuck.worktrees.map(x => x.split(':')[0]), ['job-idle']);
    // default probe with the empty fixture lease root reports nothing running
    const plain = digest.gatherDigest({ repo: root, skipFetch: true, skipCmux: true });
    assert.deepEqual(plain.stuck.worktrees.map(x => x.split(':')[0]).sort(), ['job-idle', 'job-running']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('BRO-9666: the Codex runner\'s own slot folders are never stuck work', () => {
  const { slotNames, MAX_SLOTS } = require('./codex-runner.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-pipeline-slots-'));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(root, 'base'), 'base\n');
    git(root, 'add', '.'); git(root, 'commit', '-qm', 'base');
    git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    // names come from the runner itself, so renaming its slots fails here
    const slots = [0, 1, MAX_SLOTS - 1].flatMap((k) => [slotNames(k).wt, slotNames(k).base]);
    for (const name of [...new Set(slots), 'codex-runner-fix', 'job-x']) {
      const wt = path.join(root, '.claude', 'worktrees', name);
      git(root, 'worktree', 'add', '-qb', name, wt);
      fs.writeFileSync(path.join(wt, `${name}.js`), 'work\n');
      git(wt, 'add', '.'); git(wt, 'commit', '-qm', `feat: ${name}`);
    }
    const result = digest.gatherDigest({ repo: root, skipFetch: true, skipCmux: true });
    assert.deepEqual(result.stuck.worktrees.map(x => x.split(':')[0]).sort(), ['codex-runner-fix', 'job-x']);
    assert.deepEqual(result.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('BRO-7276: a dead session is only a stuck line when nothing restarts the card by itself', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-pipeline-alerts-'));
  try {
    fs.mkdirSync(path.join(repo, 'data', 'audit'), { recursive: true });
    const line = (issue, reason) => JSON.stringify({ ts: new Date().toISOString(), kind: 'linear-orphaned-owner-alert', taskId: `linear:${issue}`, reason,
      detail: `${issue} lost its session and was NOT auto-restarted (${reason}): title` });
    // BRO-9628 is the 2026-12-20 line: the reclaim sweep requeued it 5 hours later.
    fs.writeFileSync(path.join(repo, 'data', 'audit', 'reconcile-report.jsonl'), [
      line('BRO-9628', 'attempts-exhausted:substantive'), line('BRO-1', 'watchdog-would-refuse:cap'),
      line('BRO-2', 'owner-card-session-died'), line('BRO-3', 'some-new-reason')].join('\n') + '\n');
    const { stuck } = digest.gatherDigest({ repo, skipFetch: true, skipCmux: true });
    assert.deepEqual(stuck.ownerAlerts.map((x) => x.split(' ')[0]), ['BRO-2', 'BRO-3']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('BRO-9666: finished work still in the landing line (touched today) is not stuck; the same work a day later is', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-pipeline-fresh-'));
  const git = (cwd, env, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trim();
  try {
    git(root, {}, 'init', '-q', '-b', 'main');
    git(root, {}, 'config', 'user.name', 'Test');
    git(root, {}, 'config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(root, 'base'), 'base\n');
    git(root, {}, 'add', '.'); git(root, {}, 'commit', '-qm', 'base');
    git(root, {}, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    // the three folders of the 2027-01-01 row, last touched under 8 hours before it, and one left alone for a day
    const ages = { 'job-linear-BRO-10403-mycgiw1b': 0.3, 'job-linear-BRO-10447-myco2z4y': 0.15, 'job-linear-BRO-9080-mycuy3zd': 0, 'job-left': 1.1 };
    for (const [name, age] of Object.entries(ages)) {
      const wt = path.join(root, '.claude', 'worktrees', name);
      git(root, {}, 'worktree', 'add', '-qb', name, wt);
      fs.writeFileSync(path.join(wt, `${name}.js`), 'work\n');
      git(wt, {}, 'add', '.'); git(wt, { GIT_COMMITTER_DATE: daysAgo(age).replace(/\.\d+/, '') }, 'commit', '-qm', `feat: ${name}`);
    }
    const result = digest.gatherDigest({ repo: root, skipFetch: true, skipCmux: true });
    assert.deepEqual(result.stuck.worktrees.map(x => x.split(':')[0]), ['job-left']);
    assert.deepEqual(result.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
