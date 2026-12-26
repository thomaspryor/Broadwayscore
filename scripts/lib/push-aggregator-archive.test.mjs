// BRO-6510: push-aggregator-archive must survive several shards pushing at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { MAX_ATTEMPTS, contentionDelaySeconds, maxContentionDelaySeconds } = require('./push-aggregator-archive.js');
const ACTION = path.resolve(import.meta.dirname, '../../.github/actions/push-aggregator-archive/action.yml');

test('budget is larger than the old 5 attempts', () => {
  assert.ok(MAX_ATTEMPTS >= 8);
});

test('jitter: bounded, varies, and widens with the attempt number', () => {
  assert.equal(contentionDelaySeconds(1, () => 0), 5);
  assert.ok(contentionDelaySeconds(1, () => 0.999) <= 20);
  assert.ok(maxContentionDelaySeconds(9) > maxContentionDelaySeconds(1));
  const seen = new Set(Array.from({ length: 50 }, () => contentionDelaySeconds(3)));
  assert.ok(seen.size > 3, 'delays must be randomised, not flat');
  assert.equal(contentionDelaySeconds('garbage', () => 0), 5);
});

test('worst-case total sleep fits well inside the gather job timeout', () => {
  let total = 0;
  for (let a = 1; a < MAX_ATTEMPTS; a++) total += maxContentionDelaySeconds(a);
  assert.ok(total < 15 * 60, `worst case ${total}s`);
});

test('the action loop uses the shared budget and jitter, not a hardcoded 5', () => {
  const y = fs.readFileSync(ACTION, 'utf8');
  assert.doesNotMatch(y, /for i in 1 2 3 4 5/);
  assert.match(y, /push-aggregator-archive\.js" max|push-aggregator-archive\.js max/);
  assert.match(y, /push-aggregator-archive\.js" delay|push-aggregator-archive\.js delay/);
});

// Run the retry block from the action itself. A copy of that loop used to
// pass even if a new commit invalidated every refresh during the next wait.
const { run } = require('js-yaml').load(fs.readFileSync(ACTION, 'utf8')).runs.steps[0];
const start = run.search(/^MAX=/m);
assert.ok(start > 0);
const retry = run.slice(start);

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agg-push-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const env = {
    PATH: process.env.PATH, HOME: root, TMPDIR: root,
    GITHUB_WORKSPACE: path.resolve(import.meta.dirname, '../..'),
    GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (dir, ...args) => execFileSync('git', args, { cwd: path.join(root, dir), env, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('.', 'init', '-q', '--bare', '-b', 'main', 'remote.git');
  // This fixture ignores global Git settings, including CI's maintenance guard.
  git('remote.git', 'config', 'gc.auto', '0');
  git('remote.git', 'config', 'gc.autoDetach', 'false');
  git('remote.git', 'config', 'maintenance.auto', 'false');
  git('remote.git', 'config', 'receive.autogc', 'false');
  git('.', 'clone', '-q', 'remote.git', 'seed');
  const commit = (dir, file, text) => {
    const folder = path.join(root, dir, 'aggregator-archive');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, file), text);
    git(dir, 'add', 'aggregator-archive');
    git(dir, 'commit', '-qm', text);
  };
  commit('seed', 'seed.html', 'original');
  git('seed', 'push', '-q', 'origin', 'main');
  function writer(id, file = id + '.html') {
    git('.', 'clone', '-q', 'remote.git', id);
    commit(id, file, id);
    return (setup = '') => {
      const script = `
        set -eo pipefail
        git_net() { shift; git "$@"; }
        sleep() { :; }
        ${setup}
        ${retry}`;
      return new Promise((resolve, reject) => {
        execFile('bash', ['-c', script], { cwd: path.join(root, id), env, timeout: 30000 }, (error, stdout, stderr) => {
          if (error && error.code !== 1) return reject(error);
          resolve({ code: error?.code ?? 0, stdout, stderr });
        });
      });
    };
  }
  return { root, git, commit, writer };
}

test('six concurrent shards publish every file through the actual action', async t => {
  const { git, writer } = sandbox(t);
  const writers = Array.from({ length: 6 }, (_, i) => writer('shard' + i));
  const results = await Promise.all(writers.map(push => push()));
  for (const r of results) assert.equal(r.code, 0, r.stderr);
  assert.equal(git('remote.git', 'ls-tree', '-r', '--name-only', 'main').split('\n').length, writers.length + 1);
});

test('another writer during every backoff cannot invalidate the following refresh', async t => {
  const { git, commit, writer } = sandbox(t);
  const push = writer('local', 'seed.html');
  commit('seed', 'seed.html', 'upstream');
  git('seed', 'push', '-q', 'origin', 'main');
  const result = await push(`
    sleep() {
      echo "$i" >> ../seed/aggregator-archive/concurrent.html
      git -C ../seed add aggregator-archive
      git -C ../seed commit -qm "during wait $i"
      git -C ../seed push -q origin main
    }`);
  assert.equal(result.code, 0, result.stdout);
  assert.match(result.stdout, /pushed successfully \(attempt 2\)/);
  assert.equal(git('remote.git', 'show', 'main:aggregator-archive/concurrent.html'), '1');
  assert.equal(git('remote.git', 'show', 'main:aggregator-archive/seed.html'), 'local');
  assert.equal(git('remote.git', 'rev-list', '--count', 'main'), '4');
});

test('rate limit is read from push stderr, with no sleep or pull after the final rejection', async t => {
  const { root, writer } = sandbox(t);
  const result = await writer('busy')(`
    git_net() {
      echo "$1 $2"
      if [ "$2" = push ]; then echo "API rate limit exceeded" >&2; return 1; fi
    }
    sleep() { echo wait; }`);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /rate limit \(attempt 1\/10\)/);
  assert.match(result.stdout, /Failed to push aggregator-archive after 10 attempts/);
  const events = result.stdout.match(/^(?:120 push|300 pull|wait)$/gm);
  assert.deepEqual(events, [...Array(MAX_ATTEMPTS - 1).fill(['120 push', 'wait', '300 pull']).flat(), '120 push']);
  assert.deepEqual(fs.readdirSync(root).filter(x => x.startsWith('tmp.')), []);
});

test('time spent waiting or refreshing counts against the retry budget', async t => {
  const { writer } = sandbox(t);
  const push = writer('slow');
  for (const phase of ['push', 'wait', 'pull']) {
    const r = await push(`
      tick() { echo "$1"; if [ "$1" = "${phase}" ]; then SECONDS=$((START_S+DEADLINE_S)); fi; }
      git_net() { tick "$2"; [ "$2" = pull ]; }
      sleep() { tick wait; }`);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /Failed to push aggregator-archive after 1 attempt/);
    const steps = ['push', 'wait', 'pull'];
    assert.deepEqual(r.stdout.match(/^(?:push|wait|pull)$/gm), steps.slice(0, steps.indexOf(phase) + 1));
  }
});

test('a failed pull with unresolved rebase state never leads to a second push', async t => {
  const { writer } = sandbox(t);
  const r = await writer('blocked')(`
    git_net() {
      echo "$2"
      if [ "$2" = pull ]; then mkdir -p .git/rebase-apply; fi
      return 1
    }`);
  assert.equal(r.code, 1);
  assert.deepEqual(r.stdout.match(/^(?:push|pull)$/gm), ['push', 'pull']);
});

test('a clean transient fetch error can retry, but a dirty index or wrong branch cannot', async t => {
  const { writer } = sandbox(t);
  for (const [id, setup, canRetry] of [
    ['clean', ':', true],
    ['untracked', 'echo ignored > other', true],
    ['dirty', 'echo changed >> aggregator-archive/seed.html', false],
    ['added', 'echo changed > added; git add added', false],
    ['staged', 'echo changed > staged; git add staged; rm staged', false],
    ['detached', 'git checkout -q --detach', false],
  ]) {
    const result = await writer(id)(`
      git_net() {
        echo "$2"
        if [ "$2" = pull ]; then ${setup}; return 1; fi
        [ "$i" = 2 ]
      }`);
    assert.equal(result.code, canRetry ? 0 : 1, id);
    assert.deepEqual(result.stdout.match(/^(?:push|pull)$/gm),
      canRetry ? ['push', 'pull', 'push'] : ['push', 'pull'], id);
  }
});
