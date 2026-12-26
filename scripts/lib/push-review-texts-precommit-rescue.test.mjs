// BRO-8664: a push-review-texts failure BEFORE the commit (staging, a guard,
// the commit itself) must still save the run's new review files to a
// push-rescue/* branch. Runs the action's real EXIT-trap line under the same
// `bash -eo pipefail` a composite step uses, against a local bare origin.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { selectRescueFiles } = require('./push-review-texts-precommit-rescue.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ACTION = path.join(ROOT, '.github/actions/push-review-texts/action.yml');

const ACTION_LINES = fs.readFileSync(ACTION, 'utf8').split('\n').map((l) => l.trim());
const trapAt = ACTION_LINES.findIndex((l) => l.startsWith("trap '") && l.includes('push-review-texts-precommit-rescue.js'));
// The trap line plus the RESCUE_DIR assignment right above it.
const TRAP_LINE = trapAt > 0 && ACTION_LINES[trapAt - 1].startsWith('RESCUE_DIR=') ? `${ACTION_LINES[trapAt - 1]}\n${ACTION_LINES[trapAt]}` : null;

const GIT_ENV = {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir, rel, obj) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) + '\n'); };
const review = (n) => ({ showId: 'the-dead', outletId: `o${n}`, url: `https://x.test/${n}`, fullText: `text ${n}` });

const TMP_DIRS = [];
test.after(() => { for (const d of TMP_DIRS) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

/** bare origin with one show + one _pending dir; a sparse clone checking out only the-dead/. */
function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8664-'));
  TMP_DIRS.push(tmp);
  const seed = path.join(tmp, 'seed');
  const origin = path.join(tmp, 'origin.git');
  fs.mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  write(seed, 'the-dead/existing.json', review(0));
  write(seed, '_pending/the-dead/held-0.json', review(100));
  write(seed, 'other-show/x.json', review(200));
  git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'seed');
  git(tmp, 'clone', '-q', '--bare', seed, origin);
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true'); // replay fetches the base by sha
  for (const [k, v] of [['gc.auto', '0'], ['gc.autoDetach', 'false'], ['maintenance.auto', 'false'], ['receive.autogc', 'false']]) git(origin, 'config', k, v);
  const work = path.join(tmp, 'work');
  git(tmp, 'clone', '-q', '--no-checkout', origin, work);
  git(work, 'sparse-checkout', 'set', '--cone', 'the-dead');
  git(work, 'checkout', '-q', 'main');
  return { tmp, origin, work, seed };
}

const rescueRefs = (origin) => git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/push-rescue/').split('\n').filter(Boolean);
const filesOnRef = (origin, ref) => git(origin, 'ls-tree', '-r', '--name-only', ref).split('\n');

/** Run `body` under the action's trap, exactly as the composite step shell would. */
function runStep(work, body, env = {}) {
  return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', `${TRAP_LINE}\n${body}`], {
    cwd: work, encoding: 'utf8', env: { ...process.env, ...GIT_ENV, GITHUB_WORKSPACE: ROOT, GITHUB_RUN_ID: '46783799214', GITHUB_RUN_ATTEMPT: '1', ...env },
  });
}

test('the action installs the precommit-rescue EXIT trap', () => {
  assert.ok(TRAP_LINE, 'trap line not found in push-review-texts/action.yml');
});

test('staging failure in a sparse lane checkout: new files land on a push-rescue/* ref, exit code kept', () => {
  const { origin, work } = setup();
  write(work, 'the-dead/pagesonstages--new.json', review(1));
  for (let i = 1; i <= 5; i++) write(work, `_pending/the-dead/held-${i}.json`, review(100 + i));
  write(work, 'the-dead/screenshot.png', 'png'); // not content: must stay out
  // The 2026-12-01 failure: a plain `git add` of a path outside the sparse cone.
  const r = runStep(work, 'git add -- _pending/the-dead/held-1.json the-dead/pagesonstages--new.json\necho unreachable');
  assert.notEqual(r.status, 0, 'step must still fail');
  assert.ok(!r.stdout.includes('unreachable'));
  const refs = rescueRefs(origin);
  assert.equal(refs.length, 1, `expected one rescue ref, got ${refs}; out=${r.stdout} err=${r.stderr}`);
  assert.match(refs[0], /^push-rescue\/\d{8}T\d{6}Z-46783799214\.1\.[0-9a-f]{6}-[0-9a-f]{40}$/);
  const files = filesOnRef(origin, refs[0]);
  for (const f of ['the-dead/pagesonstages--new.json', ...[1, 2, 3, 4, 5].map((i) => `_pending/the-dead/held-${i}.json`)]) assert.ok(files.includes(f), `${f} missing from rescue ref`);
  assert.ok(!files.includes('the-dead/screenshot.png'));
  // HEAD's tree is carried whole (outside-cone files are not deleted by the throwaway index).
  assert.ok(files.includes('other-show/x.json'));
  // Base in the ref name is a commit origin has.
  const base = refs[0].split('-').pop();
  git(origin, 'cat-file', '-e', `${base}^{commit}`);
  // Branch untouched; the real index holds only what the failed `git add` itself staged.
  assert.equal(git(work, 'rev-parse', 'HEAD'), git(origin, 'rev-parse', 'main'));
  assert.ok(!git(work, 'diff', '--cached', '--name-only').includes('_pending/'));
  // End to end: the hourly replay restores every rescued file onto a fresh clone of main.
  const fresh = path.join(path.dirname(work), 'fresh');
  git(path.dirname(work), 'clone', '-q', origin, fresh);
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/lib/push-rescue.js'), 'replay', `--manifest=${path.join(path.dirname(work), 'manifest.json')}`],
    { cwd: fresh, encoding: 'utf8', env: { ...process.env, ...GIT_ENV, GITHUB_OUTPUT: '' } });
  for (const f of ['the-dead/pagesonstages--new.json', '_pending/the-dead/held-5.json']) {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fresh, f), 'utf8')), JSON.parse(fs.readFileSync(path.join(work, f), 'utf8')), `${f} not restored by replay`);
  }
});

test('failure after staging but before commit: staged-new files are rescued', () => {
  const { origin, work } = setup();
  write(work, 'the-dead/staged.json', review(7));
  git(work, 'add', '--', 'the-dead/staged.json');
  const r = runStep(work, 'false');
  assert.equal(r.status, 1);
  const refs = rescueRefs(origin);
  assert.equal(refs.length, 1);
  assert.ok(filesOnRef(origin, refs[0]).includes('the-dead/staged.json'));
});

test('died mid-rebase: unpushed local commits (orig-head) ride along', () => {
  const { origin, work, seed } = setup();
  write(work, 'the-dead/existing.json', { ...review(0), fullText: 'local edit' });
  write(work, 'the-dead/committed-new.json', review(8));
  git(work, 'add', '-A'); git(work, 'commit', '-qm', 'local');
  // A second local commit the stopped rebase has not replayed yet: only orig-head holds it.
  // It also enriches commit 1's new file; the stopped rebase leaves commit 1's stub in the work tree.
  write(work, 'the-dead/second-commit-new.json', review(10));
  write(work, 'the-dead/committed-new.json', { ...review(8), fullText: 'ENRICHED by commit 2' });
  git(work, 'add', '-A'); git(work, 'commit', '-qm', 'local 2');
  write(seed, 'the-dead/existing.json', { ...review(0), fullText: 'upstream edit' });
  git(seed, 'commit', '-qam', 'upstream'); git(seed, 'push', '-q', origin, 'main');
  git(work, 'fetch', '-q', 'origin');
  const r1 = spawnSync('git', ['rebase', 'origin/main'], { cwd: work, env: { ...process.env, ...GIT_ENV } });
  assert.notEqual(r1.status, 0, 'rebase should stop on the conflict');
  write(work, 'the-dead/untracked-new.json', review(9));
  const r = runStep(work, 'exit 3');
  assert.equal(r.status, 3);
  const refs = rescueRefs(origin);
  assert.equal(refs.length, 1, r.stdout + r.stderr);
  const files = filesOnRef(origin, refs[0]);
  assert.ok(files.includes('the-dead/committed-new.json'), 'local commit lost');
  assert.ok(files.includes('the-dead/second-commit-new.json'), 'not-yet-replayed local commit lost');
  assert.match(git(origin, 'show', `${refs[0]}:the-dead/committed-new.json`), /ENRICHED by commit 2/, 'stale stub from the work tree overwrote the enriched copy');
  assert.ok(files.includes('the-dead/untracked-new.json'));
  assert.ok(fs.existsSync(path.join(work, '.git/rebase-merge')) || fs.existsSync(path.join(work, '.git/rebase-apply')), 'rebase state must be left as found');
});

test('no rescue on success, with RESCUE_DONE, with the kill switch, or with nothing new', () => {
  const { origin, work } = setup();
  write(work, 'the-dead/new.json', review(1));
  assert.equal(runStep(work, 'true').status, 0);
  assert.equal(runStep(work, 'RESCUE_DONE=1; false').status, 1);
  assert.equal(runStep(work, 'false', { PUSH_RESCUE_DISABLE: '1' }).status, 1);
  assert.equal(rescueRefs(origin).length, 0);
  fs.rmSync(path.join(work, 'the-dead/new.json'));
  const r = runStep(work, 'false');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /nothing to rescue/);
  assert.equal(rescueRefs(origin).length, 0);
});

test('selectRescueFiles keeps valid new review/_pending JSON only', () => {
  const files = {
    'show/a.json': '{"a":1}',
    'show/bad.json': '{"a":',
    'show/conflict.json': '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> x\n',
    '_pending/show/p.json': '{}',
    'failed-fetches.json': '{}',
    'show/shot.png': 'x',
    'deep/a/b.json': '{}',
  };
  const { keep, dropped } = selectRescueFiles(Object.keys(files), (p) => files[p]);
  assert.deepEqual(keep, ['_pending/show/p.json', 'show/a.json']);
  assert.deepEqual(dropped.map((d) => d.path).sort(), ['show/bad.json', 'show/conflict.json']);
});

test('staged rename: the destination is rescued as an add', () => {
  const { origin, work } = setup();
  git(work, 'mv', 'the-dead/existing.json', 'the-dead/renamed.json');
  assert.equal(runStep(work, 'false').status, 1);
  const refs = rescueRefs(origin);
  assert.equal(refs.length, 1);
  assert.ok(filesOnRef(origin, refs[0]).includes('the-dead/renamed.json'));
});

test('shallow clone with no merge-base: build on origin/main, never resurrect files main deleted', () => {
  const { tmp, origin, seed } = setup();
  const work = path.join(tmp, 'shallow');
  git(tmp, 'clone', '-q', '--depth=1', `file://${origin}`, work);
  // main moves on: drains the held stub, then one more commit.
  git(seed, 'rm', '-q', '_pending/the-dead/held-0.json'); git(seed, 'commit', '-qm', 'drain');
  write(seed, 'other-show/y.json', review(300)); git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'more');
  git(seed, 'push', '-q', origin, 'main');
  git(work, 'fetch', '-q', '--depth=1', 'origin', '+main:refs/remotes/origin/main');
  assert.throws(() => git(work, 'merge-base', 'HEAD', 'origin/main'), 'fixture must have no merge-base');
  write(work, 'the-dead/new-in-shallow.json', review(11));
  assert.equal(runStep(work, 'false').status, 1);
  const refs = rescueRefs(origin);
  assert.equal(refs.length, 1);
  const files = filesOnRef(origin, refs[0]);
  assert.ok(files.includes('the-dead/new-in-shallow.json'));
  assert.ok(!files.includes('_pending/the-dead/held-0.json'), 'drained stub resurrected');
  assert.equal(git(origin, 'rev-parse', `${refs[0]}^`), git(origin, 'rev-parse', 'main'));
});

test('two jobs of one run failing from the same base get two rescue branches, not one refused push', () => {
  const { origin, work, tmp } = setup();
  const work2 = path.join(tmp, 'work2');
  git(tmp, 'clone', '-q', origin, work2);
  write(work, 'the-dead/shard-1.json', review(21));
  write(work2, 'the-dead/shard-2.json', review(22));
  assert.equal(runStep(work, 'false').status, 1);
  assert.equal(runStep(work2, 'false').status, 1);
  const refs = rescueRefs(origin);
  assert.equal(refs.length, 2, refs.join(','));
  assert.equal(new Set(refs.map((r) => r.split('-').pop())).size, 1, 'same base');
});
