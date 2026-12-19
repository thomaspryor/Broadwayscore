import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const D = require('../../scripts/lib/codex-delegate.js');
const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

test('parse defaults, flag forms, and limits', () => {
  assert.deepEqual(D.parseArgs(['--brief', 'task']), { brief: 'task', cwd: process.cwd(), minutes: 30, card: null, effort: 'high', dryRun: false });
  assert.deepEqual(D.parseArgs(['--brief=task', '--cwd', '/work', '--minutes=100', '--card', 'BRO-42', '--effort=low', '--dry-run']), { brief: 'task', cwd: '/work', minutes: 60, card: 'BRO-42', effort: 'low', dryRun: true });
  assert.equal(D.parseArgs(['--brief=x', '--minutes', '1']).minutes, 5);
  for (const args of [['--brief=x', '--card=bad'], ['--brief=x', '--allow-dirty'], ['--brief=x', '--unknown'], ['--brief=x', '--minutes=abc'], ['--brief=x', '--effort=no'], []]) assert.throws(() => D.parseArgs(args));
});

test('prompt preserves the brief and the review boundary', () => {
  const prompt = D.delegatePrompt('Make a small fix.');
  assert.match(prompt, /Do not commit, push/);
  assert.match(prompt, /## The task\nMake a small fix\./);
  assert.match(prompt, /require\(\) the real function/);
});

test('refusal order and unknown allowance', () => {
  const all = { disabled: true, briefText: ' ', weeklyPct: 60, maxWeeklyPct: 60, dirty: true };
  assert.match(D.refusal(all), /turned off/);
  assert.match(D.refusal({ ...all, disabled: false }), /empty/);
  assert.equal(D.refusal({ ...all, disabled: false, briefText: 'é'.repeat(50000) }), 'brief is too long (over 100,000 bytes with the rules); shorten it or split the task');
  assert.equal(D.refusal({ ...all, disabled: false, briefText: 'é'.repeat(49000), weeklyPct: null, dirty: false }), null);
  assert.match(D.refusal({ ...all, disabled: false, briefText: 'task' }), /allowance/);
  assert.match(D.refusal({ ...all, disabled: false, briefText: 'task', weeklyPct: null }), /commit or stash/);
  assert.equal(D.refusal({ ...all, disabled: false, briefText: 'task', weeklyPct: null, dirty: false }), null);
});

test('countLines handles empty and trailing newlines', () => {
  assert.equal(D.countLines(''), 0);
  assert.equal(D.countLines('one'), 1);
  assert.equal(D.countLines('one\ntwo\n'), 2);
});

test('summaries cover changes, binary files and outcomes', () => {
  const base = { porcelain: ' M a\n?? b\n', numstat: '12\t3\ta\n-\t-\tb\n', startedMs: 0, endedMs: 744000, weeklyPct: 22, exitCode: 0, timedOut: false };
  assert.deepEqual(D.summarize(base), { files: 2, added: 12, removed: 3, untracked: 1, minutes: 12.4, weeklyPct: 22, outcome: 'changed' });
  assert.equal(D.summarize({ ...base, porcelain: '?? b\n', numstat: '' }).outcome, 'changed');
  assert.equal(D.summarize({ ...base, porcelain: '?? b\n', numstat: '', untrackedAdded: 2 }).added, 2);
  assert.equal(D.summarize({ ...base, porcelain: '', numstat: '' }).outcome, 'no-change');
  assert.equal(D.summarize({ ...base, exitCode: 1 }).outcome, 'error');
  assert.equal(D.summarize({ ...base, exitCode: 1, timedOut: true }).outcome, 'timed-out');
});

test('notes state known or unknown allowance', () => {
  const summary = { outcome: 'changed', files: 3, added: 120, removed: 8, minutes: 12.4, weeklyPct: 22 };
  assert.equal(D.noteLine(summary), 'Codex delegate: changed, 3 files (+120/-8) in 12.4 min; weekly allowance 22%.');
  assert.match(D.noteLine({ ...summary, weeklyPct: null }), /; allowance unknown\.$/);
});

test('porcelain parser skips rename source and returns untracked paths', () => {
  assert.deepEqual(D.untrackedPaths('R  new name\0?? fake source\0?? a file\0 M tracked\0'), ['a file']);
});

test('cap notice handles unknown, under and at cap', () => {
  assert.equal(D.capNotice({ weeklyPct: null, maxWeeklyPct: 60 }), null);
  assert.equal(D.capNotice({ weeklyPct: 59, maxWeeklyPct: 60 }), null);
  assert.equal(D.capNotice({ weeklyPct: 60, maxWeeklyPct: 60 }), 'CODEX-DELEGATE: weekly allowance is now 60%, at or over the 60% cap: do not delegate again until it resets');
});

test('execution and timeout decisions cover both platforms', () => {
  const codexArgs = ['exec', 'prompt'];
  assert.deepEqual(D.execCommand({ hasTimeout: true, minutes: 5, codexArgs }), { cmd: 'timeout', args: ['--kill-after=30', '300s', 'codex', ...codexArgs], spawnTimeoutMs: 390000 });
  assert.deepEqual(D.execCommand({ hasTimeout: false, minutes: 5, codexArgs }), { cmd: 'codex', args: codexArgs, spawnTimeoutMs: 300000 });
  for (const status of [124, 137]) {
    assert.equal(D.timedOutFrom({ hasTimeout: true, status }), true);
    assert.equal(D.timedOutFrom({ hasTimeout: false, status }), false);
  }
  assert.equal(D.timedOutFrom({ hasTimeout: false, errorCode: 'ETIMEDOUT' }), true);
  assert.equal(D.timedOutFrom({ hasTimeout: true, status: 0 }), false);
});

test('exit codes map outcomes', () => {
  for (const [outcome, expected] of [['changed', 0], ['no-change', 2], ['error', 4], ['timed-out', 4]]) assert.equal(D.exitCodeFor(outcome), expected);
});

test('CLI dry run and dirty tree refusal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-test-'));
  try {
    const repo = join(dir, 'repo');
    const home = join(dir, 'home');
    const git = (...args) => {
      const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    };
    require('node:fs').mkdirSync(repo);
    require('node:fs').mkdirSync(home);
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    writeFileSync(join(repo, 'tracked'), 'initial\n');
    git('add', 'tracked');
    git('commit', '-qm', 'initial');
    const brief = join(dir, 'brief.txt');
    writeFileSync(brief, 'A distinctive brief.');
    const invoke = (disabled) => spawnSync(process.execPath, [join(root, 'scripts/codex/delegate.js'), '--brief', brief, '--cwd', repo, '--dry-run'], { encoding: 'utf8', env: { ...process.env, CODEX_HOME: home, CODEX_DELEGATE_MAX_WEEKLY_PCT: '100', CODEX_DELEGATE_DISABLED: disabled } });
    const dry = invoke('0');
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /A distinctive brief\./);
    const disabled = invoke('1');
    assert.equal(disabled.status, 3);
    assert.match(disabled.stderr, /CODEX-DELEGATE: refused: turned off/);
    writeFileSync(join(repo, 'uncommitted'), 'change');
    const dirty = invoke('0');
    assert.equal(dirty.status, 3);
    assert.match(dirty.stderr, /commit or stash first/);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});
