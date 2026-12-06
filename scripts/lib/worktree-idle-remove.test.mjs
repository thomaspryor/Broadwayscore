// BRO-8621: drives the real decision function and the CLI the GC script calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { decideIdleRemove, decideFromArgv } = require('./worktree-idle-remove.js');
const CLI = fileURLToPath(new URL('./worktree-idle-remove.js', import.meta.url));

const ok = {
  hasBranch: true, isLocked: false, statusClean: true, idleForThreshold: true,
  hasLiveLease: false, openFiles: false, headMatchesBranch: true,
};

test('ACCEPTANCE: clean, stale, unlocked worktree is removable', () => {
  assert.equal(decideIdleRemove(ok).remove, true);
});

for (const [k, v] of Object.entries({
  hasBranch: false, isLocked: true, statusClean: false, idleForThreshold: false,
  hasLiveLease: true, openFiles: true, headMatchesBranch: false,
})) {
  test(`keeps when ${k}=${v}`, () => {
    assert.equal(decideIdleRemove({ ...ok, [k]: v }).remove, false);
  });
  test(`keeps when ${k} is unknown`, () => {
    const s = { ...ok }; delete s[k];
    assert.equal(decideIdleRemove(s).remove, false);
  });
}

test('empty / garbage input keeps', () => {
  assert.equal(decideIdleRemove().remove, false);
  assert.equal(decideIdleRemove({ statusClean: 'yes' }).remove, false);
});

test('argv parsing: garbage flag value keeps', () => {
  const base = ['--has-branch=1', '--is-locked=0', '--status-clean=1', '--idle=1',
    '--has-live-lease=0', '--open-files=0', '--head-matches=1'];
  assert.equal(decideFromArgv(base).remove, true);
  assert.equal(decideFromArgv(base.map((x) => x.replace('--idle=1', '--idle=maybe'))).remove, false);
});

test('CLI exit codes: 0 remove, 1 keep', () => {
  const base = ['--has-branch=1', '--is-locked=0', '--status-clean=1', '--idle=1',
    '--has-live-lease=0', '--open-files=0', '--head-matches=1'];
  assert.equal(spawnSync('node', [CLI, ...base]).status, 0);
  assert.equal(spawnSync('node', [CLI, ...base, '--is-locked=1']).status, 1);
});

test('GC script wires the decision CLI and the idle path never uses --force', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(fileURLToPath(new URL('../gc-merged-worktrees.sh', import.meta.url)), 'utf8');
  const m = /remove_idle_unmerged_worktree\(\) \{([\s\S]*?)\n\}\n/.exec(src);
  assert.ok(m, 'remove_idle_unmerged_worktree missing');
  assert.match(m[1], /worktree-idle-remove\.js/);
  assert.doesNotMatch(m[1], /--force/);
  assert.match(m[1], /REMOVED-IDLE/);
  assert.match(src, /WOULD-REMOVE-IDLE/);
});
