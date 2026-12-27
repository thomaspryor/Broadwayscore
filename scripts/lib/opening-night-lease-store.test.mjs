// BRO-10003: a partial clone can fetch a lease tip and still fail to read
// its blob. Exercise the real store with two local Git repos and scoped faults.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const store = require('./opening-night-lane/lease-store');
const guard = require('./git-proc-guard');
const held = { leases: { show: { holder: 'a' } } };

function fixture(t, file = store.DEFAULT_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-read-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const env = {
    PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'file', GIT_AUTHOR_NAME: 'test', GIT_COMMITTER_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  const remote = (...args) => git('-C', 'remote', ...args);
  git('init', '-q', '-b', 'main', 'remote');
  git('init', '-q', '-b', 'main', 'client');
  git('-C', 'client', 'remote', 'add', 'origin', path.join(dir, 'remote'));
  const opts = { repoDir: path.join(dir, 'client'), file };
  const ref = 'refs/heads/' + store.DEFAULT_BRANCH;
  const tip = () => remote('rev-parse', ref);
  const publish = value => {
    const p = path.join(dir, 'remote', file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (value !== undefined) fs.writeFileSync(p, JSON.stringify(value));
    remote('add', '-A');
    remote('commit', '-qm', 'state', '--allow-empty');
    remote('update-ref', ref, 'HEAD');
    return tip();
  };
  const run = guard.runGitOrThrow;
  const calls = [];
  const fault = {};
  t.mock.method(guard, 'runGitOrThrow', (args, options) => {
    calls.push(args);
    fault[args[0]]?.();
    return run(args, { ...options, env });
  });
  return { opts, fault, calls, publish, tip, dir };
}

test('an unreadable existing lease blocks transitions and leaves the prior local state untouched', t => {
  const { opts, fault, calls, publish, tip, dir } = fixture(t);
  const sha = publish(held);
  const local = path.join(dir, 'snapshot');
  fs.writeFileSync(local, 'prior');
  fault.show = () => { throw Error('unavailable blob'); };
  let applied = 0;
  const result = store.casTransition(opts, () => { applied++; return { ok: false }; });
  assert.equal(result.reason, 'state-unreadable');
  assert.equal(applied, 0);
  assert.throws(() => store.syncLocalFile(opts, local));
  assert.equal(fs.readFileSync(local, 'utf8'), 'prior');
  assert.equal(calls.some(([cmd]) => ['commit-tree', 'push'].includes(cmd)), false);
  assert.equal(tip(), sha);
  delete fault.show;
  calls.length = 0;
  assert.deepEqual(store.syncLocalFile(opts, local), held);
  assert.equal(calls.some(([cmd]) => cmd === 'ls-tree'), false);
});

test('an absent branch or absent entry initializes empty, a failed tree query never does', t => {
  const { opts, fault, publish } = fixture(t);
  assert.deepEqual(store.readRemote(opts).state.leases, {});
  const sha = publish();
  const empty = store.readRemote(opts);
  assert.equal(empty.sha, sha);
  assert.deepEqual(empty.state.leases, {});
  fault['ls-tree'] = () => { throw Error('unavailable tree'); };
  assert.throws(() => store.readRemote(opts));
  delete fault['ls-tree'];
  publish({ bad: true });
  assert.throws(() => store.readRemote(opts), /no leases object/);
});

test('the shared inbox reader checks the fetched tip even if the remote moves during show', t => {
  const { opts, fault, calls, publish, tip } = fixture(t, 'data/opening-night/inbox.json');
  const sha = publish(held);
  fault.show = () => { publish({ leases: {} }); throw Error('read failed'); };
  assert.throws(() => store.readRemote(opts));
  assert.notEqual(tip(), sha);
  assert.ok(calls.some(args => args[0] === 'ls-tree' && args.includes(sha) && args.includes(opts.file)));
});
