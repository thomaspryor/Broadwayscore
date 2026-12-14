// BRO-9330: a project thread never puts a visual ask on Linear (it becomes a second ask that outlives the
// owner's answer in the thread, BRO-9315 Dec 14 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const { isProjectThread, THREAD_ASK } = require('./project-thread.js');
const { notifyBlockedApproval } = require('./linear-attach-approval.js');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('isProjectThread reads the harness entrypoint only', () => {
  assert.equal(isProjectThread({ CLAUDE_CODE_ENTRYPOINT: 'remote_projects' }), true);
  for (const v of [undefined, 'cli', 'remote', 'sdk-cli']) assert.equal(isProjectThread({ CLAUDE_CODE_ENTRYPOINT: v }), false);
});

test('the blocked visual gate does not tag Linear from a project thread', async () => {
  const r = await notifyBlockedApproval({ branch: 'bro-1-x', repo: ROOT, dir: '/nonexistent' }, { env: { CLAUDE_CODE_ENTRYPOINT: 'remote_projects' } });
  assert.equal(r.status, 'skipped');
  assert.match(r.reason, /decision card/);
  assert.ok(r.reason.includes(THREAD_ASK));
});

test('outside a thread the gate still goes on to the Linear path', async () => {
  // No issue in this branch name, so it stops at the next step: proof it got past the thread check.
  const r = await notifyBlockedApproval({ branch: 'no-card-here', repo: '/nonexistent' }, { env: {} });
  assert.equal(r.status, 'skipped');
  assert.doesNotMatch(r.reason, /project thread/);
});

test('visual-approval request refuses in a thread unless --escalate', () => {
  const run = (extra, env) => spawnSync(process.execPath, [join(ROOT, 'scripts', 'visual-approval.js'), 'request', '--issue=BRO-1', '--what=the settings page', ...extra],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env } });
  const refused = run([], { CLAUDE_CODE_ENTRYPOINT: 'remote_projects' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /decision card/);
  // --escalate gets past the thread check to the next refusal (a too-short --what), with no git or network side effects.
  const escalated = spawnSync(process.execPath, [join(ROOT, 'scripts', 'visual-approval.js'), 'request', '--issue=BRO-1', '--what=it', '--escalate'],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'remote_projects' } });
  assert.equal(escalated.status, 1);
  assert.match(escalated.stderr, /--what too short/);
});

test('the rollback switch restores the Linear ask in threads', () => {
  assert.equal(isProjectThread({ CLAUDE_CODE_ENTRYPOINT: 'remote_projects', THREAD_OWNER_TEXT_DISABLED: '1' }), false);
});
