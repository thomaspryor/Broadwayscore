import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasLocalCommitDiff, readLocalGit } from '../helpers/local-git-history.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'local-git-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const git = (...args) => execFileSync('git', args, { cwd: dir, env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'gc.auto', '0');
  git('config', 'core.hooksPath', '/dev/null');
  writeFileSync(join(dir, 'file.txt'), 'before\n');
  writeFileSync(join(dir, 'context.txt'), 'unchanged context\n');
  git('add', '.'); git('commit', '-qm', 'before');
  const oldBlob = git('rev-parse', 'HEAD:file.txt');
  writeFileSync(join(dir, 'file.txt'), 'after\n');
  git('commit', '-qam', 'after');
  const sha = git('rev-parse', 'HEAD');
  return { dir, git, sha, oldBlob };
}

test('local replay needs the parent and every changed blob, not just the commit', t => {
  const { dir, git, sha, oldBlob } = fixture(t);
  assert.equal(hasLocalCommitDiff(dir, sha), true);
  assert.equal(readLocalGit(dir, ['show', `${sha}:file.txt`]), 'after\n');
  rmSync(join(dir, '.git', 'objects', oldBlob.slice(0, 2), oldBlob.slice(2)));
  assert.doesNotThrow(() => git('cat-file', '-e', `${sha}^{commit}`));
  assert.equal(hasLocalCommitDiff(dir, sha), false);
  assert.equal(hasLocalCommitDiff(dir, sha, { paths: ['unrelated.txt'] }), true, 'only replay inputs matter');
  assert.equal(hasLocalCommitDiff(dir, '0'.repeat(40)), false);
});

test('unchanged replay context and shallow parents are checked too', t => {
  const { dir, git, sha } = fixture(t);
  const blob = git('rev-parse', 'HEAD:context.txt');
  rmSync(join(dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
  assert.equal(hasLocalCommitDiff(dir, sha), true);
  assert.equal(hasLocalCommitDiff(dir, sha, { readPaths: ['context.txt'] }), false);
  assert.equal(hasLocalCommitDiff(dir, sha, { readPaths: ['absent.txt'] }), true);
  const parent = git('rev-parse', 'HEAD^');
  rmSync(join(dir, '.git', 'objects', parent.slice(0, 2), parent.slice(2)));
  assert.equal(hasLocalCommitDiff(dir, sha), false);
});

test('partial-clone checks never contact the promisor remote', t => {
  const { dir, git, sha, oldBlob } = fixture(t);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const marker = join(dir, 'fetch-attempted');
  writeFileSync(join(bin, 'git-remote-history-test'), '#!/bin/sh\ntouch "$HISTORY_FETCH_MARKER"\nexit 1\n', { mode: 0o755 });
  git('remote', 'add', 'origin', 'history-test::unused');
  git('config', 'remote.origin.promisor', 'true');
  git('config', 'remote.origin.partialclonefilter', 'blob:none');
  rmSync(join(dir, '.git', 'objects', oldBlob.slice(0, 2), oldBlob.slice(2)));
  for (const [key, value] of Object.entries({ PATH: `${bin}:${process.env.PATH}`, HISTORY_FETCH_MARKER: marker, GIT_ALLOW_PROTOCOL: 'history-test', GIT_NO_LAZY_FETCH: '0' })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  assert.equal(hasLocalCommitDiff(dir, sha), false);
  assert.equal(hasLocalCommitDiff(dir, '1'.repeat(40)), false);
  assert.throws(() => readLocalGit(dir, ['show', `${sha}^:file.txt`]));
  assert.equal(existsSync(marker), false);
});
