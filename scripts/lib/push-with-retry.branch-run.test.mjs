// BRO-9632: a workflow started from an unlanded branch used to rebase that
// branch onto main and push all of it. Run 53133139917 (ref
// land/shared-title-proof) put two unlanded code commits on main that way;
// runs 53126821270 and 53095297171 lost the push because the checkout has no
// origin/main. Only the job's own files may reach main from such a run.
//
// Drives the real push-with-retry.sh against a local bare origin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'push-with-retry.sh');
const ID = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GITHUB_|GIT_|PUSH_)/.test(k)));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...baseEnv, ...ID }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function commit(cwd, files, message) {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), body);
  }
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', message);
}

/** main with one commit, branch `land/x` with unlanded code, then main moves on. */
function fixture(t, { ref = 'land/x', shallow = true, depth = 1, mergeMain = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'branch-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const origin = join(dir, 'origin.git');
  const seed = join(dir, 'seed');
  const runner = join(dir, 'runner');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', seed);
  git(seed, 'remote', 'add', 'origin', origin);
  commit(seed, { 'code.js': 'landed\n', 'data/a.json': '{}\n', 'data/shows.json': '{}\n' }, 'seed');
  git(seed, 'push', '-q', 'origin', 'main');
  git(seed, 'checkout', '-q', '-b', 'land/x');
  commit(seed, { 'code.js': 'UNLANDED\n' }, 'unlanded code');
  if (mergeMain) {
    git(seed, 'checkout', '-q', 'main');
    commit(seed, { 'early.json': '{}\n' }, 'main moved');
    git(seed, 'push', '-q', 'origin', 'main');
    git(seed, 'checkout', '-q', 'land/x');
    git(seed, 'merge', '-q', '--no-edit', 'main');
  }
  git(seed, 'push', '-q', 'origin', 'land/x');
  git(seed, 'checkout', '-q', 'main');

  // What actions/checkout leaves behind: one ref, tip only (or everything).
  git(dir, 'clone', '-q', ...(shallow ? [`--depth=${depth}`, '--single-branch'] : []), '--branch', ref, `file://${origin}`, runner);
  const sha = git(runner, 'rev-parse', 'HEAD');
  const mainMoves = (files) => { commit(seed, files, 'concurrent'); git(seed, 'push', '-q', 'origin', 'main'); };
  mainMoves({ 'other.json': '{"c":1}\n' });

  const failureLog = join(dir, 'failures.jsonl');
  const push = (extra = {}) => {
    const r = spawnSync('bash', [SCRIPT, '3', 'main'], {
      cwd: runner, encoding: 'utf8', timeout: 120_000,
      env: {
        ...baseEnv, ...ID, GITHUB_ACTIONS: 'true', GITHUB_SHA: sha, GITHUB_REF_NAME: ref,
        PUSH_FAILURE_LOG: failureLog, PUSH_SKIP_LEDGER: '1', PUSH_SKIP_FAILURE_LEDGER: '1', PUSH_RESCUE_DISABLE: '1',
        DISK_PREFLIGHT_FLOOR_GB: '0', PUSH_DEADLINE_SEC: '60', ...extra,
      },
    });
    return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  const onMain = (path) => {
    const r = spawnSync('git', ['show', `main:${path}`], { cwd: origin, encoding: 'utf8' });
    return r.status === 0 ? r.stdout : null;
  };
  const mainLog = () => git(origin, 'log', '--format=%s', 'main');
  const failures = () => (existsSync(failureLog) ? readFileSync(failureLog, 'utf8').trim() : '');
  return { runner, origin, seed, push, onMain, mainLog, mainMoves, failures };
}

for (const shallow of [true, false]) {
  test(`branch run lands the job's file, not the branch's code (${shallow ? 'depth-1' : 'full'} checkout)`, (t) => {
    const f = fixture(t, { shallow });
    commit(f.runner, { 'data/a.json': '{"job":1}\n' }, 'job data');
    const r = f.push();
    assert.equal(r.code, 0, r.out);
    assert.equal(f.onMain('data/a.json'), '{"job":1}\n');
    assert.equal(f.onMain('code.js'), 'landed\n', 'unlanded branch code reached main');
    assert.doesNotMatch(f.mainLog(), /unlanded code/);
    assert.equal(f.onMain('other.json'), '{"c":1}\n', 'a concurrent main commit was lost');
    assert.equal(readFileSync(join(f.runner, 'code.js'), 'utf8'), 'UNLANDED\n', 'later steps lost the branch code');
    assert.equal(f.failures(), '');
  });
}

test('a second push in the same branch run sends only what is new', (t) => {
  const f = fixture(t);
  commit(f.runner, { 'data/a.json': '{"job":1}\n' }, 'job data');
  assert.equal(f.push().code, 0);
  git(f.seed, 'pull', '-q', '--rebase', 'origin', 'main');
  f.mainMoves({ 'data/a.json': '{"newer":2}\n' });
  commit(f.runner, { 'data/b.json': '{"job":2}\n' }, 'more job data');
  const r = f.push();
  assert.equal(r.code, 0, r.out);
  assert.equal(f.onMain('data/b.json'), '{"job":2}\n');
  assert.equal(f.onMain('data/a.json'), '{"newer":2}\n', 'the first push was replayed over a newer main edit');
  assert.equal(f.onMain('code.js'), 'landed\n');
});

test('a branch whose dispatched tip is a merge of main still pushes its file', (t) => {
  const f = fixture(t, { shallow: false, mergeMain: true });
  assert.equal(git(f.runner, 'rev-list', '--merges', '--count', 'HEAD'), '1');
  commit(f.runner, { 'data/a.json': '{"job":1}\n' }, 'job data');
  const r = f.push();
  assert.equal(r.code, 0, r.out);
  assert.equal(f.onMain('data/a.json'), '{"job":1}\n');
  assert.equal(f.onMain('code.js'), 'landed\n');
});

test('a branch run whose file cannot be overlaid is refused, and is not logged as a lost race', (t) => {
  const f = fixture(t);
  const before = git(f.origin, 'rev-parse', 'main');
  commit(f.runner, { 'data/shows.json': '{"job":1}\n' }, 'job shows');
  const r = f.push();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /::error::.*Land the branch, then run the workflow on main/);
  assert.equal(git(f.origin, 'rev-parse', 'main'), before);
  assert.equal(f.failures(), '');
});

test('a branch run does not overwrite a file main has changed since', (t) => {
  const f = fixture(t);
  f.mainMoves({ 'data/a.json': '{"newer":1}\n' });
  commit(f.runner, { 'data/a.json': '{"job":1}\n' }, 'job data');
  const r = f.push();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /'data\/a\.json' on main is not the version this run started from/);
  assert.equal(f.onMain('data/a.json'), '{"newer":1}\n');
  assert.equal(f.failures(), '');
});

test('the newer-file check runs again after a lost race', (t) => {
  const f = fixture(t);
  // The first update of main is rejected, and main gains a newer data/a.json meanwhile.
  commit(f.seed, { 'data/a.json': '{"newer":1}\n' }, 'concurrent edit');
  git(f.seed, 'push', '-q', 'origin', 'main:refs/heads/pending');
  const hook = join(f.origin, 'hooks', 'update');
  writeFileSync(hook, '#!/bin/sh\n[ "$1" = refs/heads/main ] || exit 0\n[ -f raced ] && exit 0\ntouch raced\ngit update-ref refs/heads/main refs/heads/pending\nexit 1\n', { mode: 0o755 });
  commit(f.runner, { 'data/a.json': '{"job":1}\n' }, 'job data');
  const r = f.push();
  assert.ok(existsSync(join(f.origin, 'raced')), r.out);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /\(attempt 2\) — refusing/);
  assert.equal(f.onMain('data/a.json'), '{"newer":1}\n');
});

// collect-free-reviews.yml and others pull --rebase before calling the script.
for (const shallow of [true, false]) {
  test(`a branch rebased onto main by the step itself is refused (${shallow ? 'shallow, no origin/main' : 'full'} checkout)`, (t) => {
    const f = fixture(t, { shallow, depth: 2 });
    const before = git(f.origin, 'rev-parse', 'main');
    commit(f.runner, { 'data/a.json': '{"job":1}\n' }, 'job data');
    git(f.runner, 'pull', '-q', '--rebase', 'origin', 'main');
    const r = f.push();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /rebased that branch's own commits onto main/);
    assert.equal(git(f.origin, 'rev-parse', 'main'), before);
    assert.equal(f.failures(), '');
  });
}

test('a job on a land ref that checked out main (land.yml) still pushes normally', (t) => {
  const f = fixture(t, { shallow: false });
  git(f.runner, 'checkout', '-q', '-b', 'main', 'origin/main'); // GITHUB_SHA stays in the clone
  commit(f.runner, { 'data/a.json': '{"ledger":1}\n' }, 'ledger');
  const r = f.push();
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /started from branch/);
  assert.equal(f.onMain('data/a.json'), '{"ledger":1}\n');
  assert.equal(f.onMain('code.js'), 'landed\n');
});

test('a branch run that committed nothing does not push the branch', (t) => {
  const f = fixture(t);
  const before = git(f.origin, 'rev-parse', 'main');
  const r = f.push();
  assert.equal(r.code, 0, r.out);
  assert.equal(git(f.origin, 'rev-parse', 'main'), before);
});

test('control: a run on main still uses the local fetch and rebase loop', (t) => {
  const f = fixture(t, { ref: 'main' });
  commit(f.runner, { 'data/shows.json': '{"job":1}\n' }, 'job shows');
  const r = f.push();
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /started from branch/);
  assert.match(r.out, /Push succeeded after conflict resolution/);
  assert.equal(f.onMain('data/shows.json'), '{"job":1}\n');
  assert.equal(f.onMain('other.json'), '{"c":1}\n');
});
