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
  assert.deepEqual(D.parseArgs(['--brief', 'task']), { brief: 'task', cwd: process.cwd(), minutes: 30, card: null, effort: 'high', allowDirty: false, dryRun: false });
  assert.deepEqual(D.parseArgs(['--brief=task', '--cwd', '/work', '--minutes=100', '--card', 'BRO-42', '--effort=low', '--allow-dirty', '--dry-run']), { brief: 'task', cwd: '/work', minutes: 90, card: 'BRO-42', effort: 'low', allowDirty: true, dryRun: true });
  assert.equal(D.parseArgs(['--brief=x', '--minutes', '1']).minutes, 5);
  for (const args of [['--brief=x', '--card=bad'], ['--brief=x', '--unknown'], ['--brief=x', '--minutes=abc'], ['--brief=x', '--effort=no'], []]) assert.throws(() => D.parseArgs(args));
});

test('prompt preserves the brief and the review boundary', () => {
  const prompt = D.delegatePrompt('Make a small fix.');
  assert.match(prompt, /Do not commit, push/);
  assert.match(prompt, /## The task\nMake a small fix\./);
  assert.match(prompt, /require\(\) the real function/);
});

test('refusal order and unknown allowance', () => {
  const all = { disabled: true, briefText: ' ', weeklyPct: 60, maxWeeklyPct: 60, dirty: true, allowDirty: false };
  assert.match(D.refusal(all), /turned off/);
  assert.match(D.refusal({ ...all, disabled: false }), /empty/);
  assert.equal(D.refusal({ ...all, disabled: false, briefText: 'x'.repeat(60001) }), 'brief is over 60,000 characters; shorten it or split the task');
  assert.equal(D.refusal({ ...all, disabled: false, briefText: 'x'.repeat(60000), weeklyPct: null, allowDirty: true }), null);
  assert.match(D.refusal({ ...all, disabled: false, briefText: 'task' }), /allowance/);
  assert.match(D.refusal({ ...all, disabled: false, briefText: 'task', weeklyPct: null }), /commit or stash/);
  assert.equal(D.refusal({ ...all, disabled: false, briefText: 'task', weeklyPct: null, allowDirty: true }), null);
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

test('CLI dry run prints brief and disabled switch refuses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-test-'));
  try {
    const brief = join(dir, 'brief.txt');
    writeFileSync(brief, 'A distinctive brief.');
    const invoke = (disabled) => spawnSync(process.execPath, [join(root, 'scripts/codex/delegate.js'), '--brief', brief, '--cwd', root, '--allow-dirty', '--dry-run'], { encoding: 'utf8', env: { ...process.env, CODEX_HOME: dir, CODEX_DELEGATE_MAX_WEEKLY_PCT: '100', CODEX_DELEGATE_DISABLED: disabled } });
    const dry = invoke('0');
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /A distinctive brief\./);
    const disabled = invoke('1');
    assert.equal(disabled.status, 3);
    assert.match(disabled.stderr, /CODEX-DELEGATE: refused: turned off/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
