// BRO-10517: a shallow data clone whose commits are already on the remote must not be called "diverged".
// Real git repos in a temp dir; nothing touches the network or the real data clone.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { refreshDataClone } = require('../../scripts/lib/data-clone-refresh.js');

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function commit(repo, name) {
  fs.writeFileSync(path.join(repo, name), name);
  git(repo, 'add', name);
  git(repo, 'commit', '-qm', name);
}

/** A remote, a writer clone, and a depth-1 clone whose origin/main is later fetched depth-1 (as link-only does). */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dcr-shallow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const remote = path.join(root, 'remote.git');
  const writer = path.join(root, 'writer');
  const clone = path.join(root, 'clone');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  // Global config is nulled above, so the bare repo turns git auto-maintenance off itself (it races rmSync).
  for (const [k, v] of [['gc.auto', '0'], ['gc.autoDetach', 'false'], ['maintenance.auto', 'false'], ['receive.autogc', 'false']]) git(remote, 'config', k, v);
  git(root, 'clone', '-q', remote, writer);
  commit(writer, 'a');
  commit(writer, 'b');
  git(writer, 'push', '-q', 'origin', 'HEAD:main');
  git(root, 'clone', '-q', '--depth', '1', `file://${remote}`, clone);
  const refetch = () => git(clone, 'fetch', '-q', '--depth', '1', 'origin', '+main:refs/remotes/origin/main');
  return { remote, writer, clone, refetch };
}

test('local commits that are already upstream: deepened, then fast-forwarded', (t) => {
  const { writer, clone, refetch } = fixture(t);
  commit(clone, 'c');
  commit(clone, 'd');
  git(clone, 'push', '-q', 'origin', 'HEAD:main');
  git(writer, 'pull', '-q', 'origin', 'main');
  commit(writer, 'e');
  git(writer, 'push', '-q', 'origin', 'HEAD:main');
  refetch();
  assert.throws(() => git(clone, 'merge-base', 'HEAD', 'origin/main'), 'fixture: no merge base before deepening');

  const r = refreshDataClone(clone, { dataRepo: clone, memoize: false });
  assert.equal(r.status, 'fast-forwarded', r.detail);
  assert.equal(git(clone, 'rev-parse', 'HEAD'), git(writer, 'rev-parse', 'HEAD'));
});

test('a commit that is not upstream stays unsafe and is kept', (t) => {
  const { writer, clone, refetch } = fixture(t);
  commit(clone, 'local-only');
  const head = git(clone, 'rev-parse', 'HEAD');
  commit(writer, 'c');
  git(writer, 'push', '-q', 'origin', 'HEAD:main');
  refetch();
  const trace = path.join(path.dirname(clone), 'trace.log');
  process.env.GIT_TRACE = trace;
  t.after(() => { delete process.env.GIT_TRACE; });

  const r = refreshDataClone(clone, { dataRepo: clone, memoize: false });
  delete process.env.GIT_TRACE;
  assert.equal(r.status, 'unsafe', r.detail);
  const deepens = fs.readFileSync(trace, 'utf8').split('\n').filter((l) => /built-in: git fetch .*--deepen=/.test(l));
  assert.equal(deepens.length, 2, `real divergence stops deepening early: ${deepens.join(' | ')}`);
  assert.match(r.detail, /diverged/);
  assert.equal(git(clone, 'rev-parse', 'HEAD'), head);
});
