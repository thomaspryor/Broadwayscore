import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import * as advice from './lib/visual-qa-agent-instructions.mjs';

test('successful visual checks give scoped instructions without handing off paths', () => {
  const message = advice.OWNER_APPROVAL_INSTRUCTION;
  assert.match(message, /Step 5.*does not decide clearance/i);
  assert.match(message, /--self-clear.*actual push range.*current passing verdict.*exit 0.*"allowed":true/);
  assert.match(message, /Already cleared.*do not ask again.*return/i);
  assert.match(message, /Only if Step 5 requires owner approval.*Show the user/);
  assert.match(message, /Show the user the screenshots inline.*page.*benefit and downside/);
  assert.match(message, /plain affirmative.*specific.*bare yes.*separate choices/);
  assert.doesNotMatch(message, /APPROVED:|hash|reply with:|any plain yes|paste.*paths/i);
});

test('failed visual checks require repair and never request sign-off', () => {
  assert.match(advice.FAILED_VISUAL_INSTRUCTION, /do not ask.*fix.*rerun/i);
  assert.doesNotMatch(advice.FAILED_VISUAL_INSTRUCTION, /affirmative|ship it|reply|clears the gate/i);
});

test('the runner uses the two messages and leaves no contradictory instruction', () => {
  const src = readFileSync(new URL('./visual-qa.mjs', import.meta.url), 'utf8');
  assert.match(src, /console\.log\(overallPass \? OWNER_APPROVAL_INSTRUCTION : FAILED_VISUAL_INSTRUCTION\)/);
  assert.doesNotMatch(src, /paste.*paths|OR: a description|any plain yes|paste back to the user/i);
});

test('explain is informational even when self-clear is disabled', () => {
  const cli = fileURLToPath(new URL('./lib/visual-design-diff.js', import.meta.url));
  const run = (flag) => spawnSync(process.execPath, [cli, flag], {
    env: { ...process.env, VISUAL_FIX_SELF_CLEAR_DISABLED: '1' }, encoding: 'utf8', timeout: 10000,
  });
  const explain = run('--explain');
  assert.equal(explain.status, 0, explain.stderr);
  assert.match(explain.stdout, /disabled/i);
  const decision = run('--self-clear');
  assert.equal(decision.status, 1, decision.stderr);
  assert.equal(JSON.parse(decision.stdout).allowed, false);
});

test('confirming demo-only scope does not turn a failed check into release approval', () => {
  const src = readFileSync(new URL('./visual-qa.mjs', import.meta.url), 'utf8');
  assert.match(advice.DEMO_SCOPE_INSTRUCTION, /If intentionally demo-only.*owner.*not release approval/);
  assert.match(advice.FAILED_VISUAL_INSTRUCTION, /Do not ask for release approval/);
  for (const method of ['log', 'error']) assert.ok(src.includes('console.' + method + '(DEMO_SCOPE_INSTRUCTION)'));
  assert.doesNotMatch(src, /before treating this (?:as shippable|PASS)/);
});
