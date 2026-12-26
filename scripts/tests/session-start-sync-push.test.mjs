import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const { trySyncCodeCheckout } = createRequire(import.meta.url)('../lib/code-checkout-staleness.js');
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function scenario(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sync-push-'));
  try {
    const remote = path.join(dir, 'remote.git');
    const seed = path.join(dir, 'seed');
    const clone = path.join(dir, 'clone');
    execFileSync('git', ['init', '--bare', '-q', remote]);
    execFileSync('git', ['init', '-q', '-b', 'main', seed]);
    git(seed, 'config', 'user.email', 'test@example.com');
    git(seed, 'config', 'user.name', 'Test');
    writeFileSync(path.join(seed, 'file'), 'first');
    git(seed, 'add', 'file');
    git(seed, 'commit', '-qm', 'first');
    git(seed, 'remote', 'add', 'origin', remote);
    git(seed, 'push', '-q', 'origin', 'main');
    execFileSync('git', ['clone', '-q', '-b', 'main', remote, clone]);
    git(clone, 'checkout', '-qb', 'claude/session');
    git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/claude/session');
    writeFileSync(path.join(seed, 'file'), 'second');
    git(seed, 'commit', '-qam', 'second');
    git(seed, 'push', '-q', 'origin', 'main');
    git(clone, 'fetch', '-q', 'origin', 'main:refs/remotes/origin/main');
    fn({ remote, seed, clone });
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
}
const remoteHead = ({ remote }) => git(remote, 'rev-parse', 'refs/heads/claude/session');
const sync = (clone, env = {}) => trySyncCodeCheckout({ repoDir: clone, behind: 1, ahead: 0, env });

test('sync advances an existing remote session branch to main', () => scenario((s) => {
  const before = remoteHead(s);
  assert.equal(sync(s.clone).synced, true);
  assert.notEqual(before, git(s.clone, 'rev-parse', 'HEAD'));
  assert.equal(remoteHead(s), git(s.clone, 'rev-parse', 'HEAD'));
}));

test('sync does not create a missing remote branch', () => scenario((s) => {
  git(s.remote, 'update-ref', '-d', 'refs/heads/claude/session');
  assert.equal(sync(s.clone).synced, true);
  assert.throws(() => remoteHead(s));
}));

test('sync preserves a divergent remote branch', () => scenario((s) => {
  git(s.seed, 'checkout', '-qb', 'other', 'HEAD~1');
  writeFileSync(path.join(s.seed, 'other'), 'local work');
  git(s.seed, 'add', 'other');
  git(s.seed, 'commit', '-qm', 'other');
  git(s.seed, 'push', '-q', 'origin', 'HEAD:refs/heads/claude/session');
  const before = remoteHead(s);
  assert.equal(sync(s.clone).synced, true);
  assert.equal(remoteHead(s), before);
}));

test('kill switch leaves remote branch behind without failing sync', () => scenario((s) => {
  const before = remoteHead(s);
  assert.equal(sync(s.clone, { CODE_SYNC_PUSH_DISABLED: '1' }).synced, true);
  assert.equal(remoteHead(s), before);
}));

test('a failed push is bounded and does not fail the checkout sync', () => scenario((s) => {
  const before = remoteHead(s);
  let attempted = false;
  const execFn = (file, args, options) => {
    if (args.includes('push')) {
      attempted = true;
      assert.equal(options.timeout, 30000);
      throw new Error('remote unavailable');
    }
    return execFileSync(file, args, options);
  };
  assert.equal(trySyncCodeCheckout({ repoDir: s.clone, behind: 1, ahead: 0, execFn }).synced, true);
  assert.equal(attempted, true);
  assert.equal(remoteHead(s), before);
}));
