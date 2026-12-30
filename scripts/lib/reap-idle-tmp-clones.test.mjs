/** BRO-9627: under disk pressure, big idle temp clones that hold only copies go; anything else stays. */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const C = require('./reap-idle-tmp-clones.js');
const S = require('./reap-stale-tmp.js');

const DIRS = [];
after(() => { for (const d of DIRS) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
const tmp = (p) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p))); DIRS.push(d); return d; };
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TEMPLATE_DIR: '' };
const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const H = 3600e3;
function age(p, ms) {
  const st = fs.lstatSync(p);
  if (st.isDirectory()) for (const n of fs.readdirSync(p)) age(path.join(p, n), ms);
  const t = new Date(Date.now() - ms);
  if (!st.isSymbolicLink()) fs.utimesSync(p, t, t);
}

/** The BRO-10343 shape: a durable repo whose origin/main is ahead of its own
 *  branch, and clones of it checked out at that origin/main commit. */
function fixture() {
  const home = tmp('clones-home-');
  const root = tmp('clones-root-');
  const src = path.join(home, 'src');
  fs.mkdirSync(src);
  g(src, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(src, 'a.txt'), 'a');
  fs.writeFileSync(path.join(src, '.gitignore'), 'secret.txt\nnode_modules\n');
  g(src, 'add', '.'); g(src, 'commit', '-qm', 'one');
  const ahead = g(src, 'commit-tree', '-p', 'HEAD', '-m', 'ci', 'HEAD^{tree}');
  g(src, 'update-ref', 'refs/remotes/origin/main', ahead);
  g(src, 'remote', 'add', 'origin', 'https://github.com/example/repo.git');
  const clone = (rel) => {
    const d = path.join(root, rel);
    fs.mkdirSync(path.dirname(d), { recursive: true });
    g(root, 'clone', '-q', src, d);
    g(d, 'fetch', '-q', src, 'refs/remotes/origin/main'); fs.rmSync(path.join(d, '.git', 'FETCH_HEAD'));
    g(d, 'checkout', '-q', ahead);
    return d;
  };
  const run = (o = {}) => C.run({ root, floorGb: 45, free: () => 10, minKb: 0, snapshotFn: () => [], log: () => {}, ...o });
  return { root, src, clone, run };
}

test('two clean clones in one folder both go; the edited one and loose files stay, clocks intact', () => {
  const { root, clone, run } = fixture();
  const a = clone('bro1/a'); const b = clone('bro1/b'); const edited = clone('bro1/edited');
  fs.writeFileSync(path.join(edited, 'a.txt'), 'mine');
  const loose = path.join(root, 'bro1', 'notes.txt'); fs.writeFileSync(loose, 'n');
  age(root, 4 * H);
  assert.equal(run({ dryRun: true }).removed, 2);
  assert.ok(fs.existsSync(a), 'dry run deletes nothing');
  assert.equal(run().removed, 2);
  assert.deepEqual([a, b, edited, loose].map((p) => fs.existsSync(p)), [false, false, true, true]);
  assert.ok(Date.now() - fs.statSync(path.join(root, 'bro1')).mtimeMs > 3 * H, 'parent does not read as just touched');
});

test('anything that exists only in the clone keeps it', () => {
  const { root, clone, run } = fixture();
  const make = {
    commit: (d) => g(d, 'commit', '-q', '--allow-empty', '-m', 'mine'),
    branch: (d) => g(d, 'update-ref', 'refs/heads/mine', g(d, 'commit-tree', '-m', 'm', 'HEAD^{tree}')),
    note: (d) => g(d, 'update-ref', 'refs/notes/commits', g(d, 'commit-tree', '-m', 'n', 'HEAD^{tree}')),
    stash: (d) => { fs.writeFileSync(path.join(d, 'a.txt'), 'wip'); g(d, 'stash', '-q'); },
    reflogOnly: (d) => { g(d, 'commit', '-q', '--allow-empty', '-m', 'mine'); g(d, 'reset', '-q', '--hard', 'HEAD~1'); },
    branchReflog: (d) => { g(d, 'checkout', '-q', 'main'); g(d, 'commit', '-q', '--allow-empty', '-m', 'mine'); g(d, 'reset', '-q', '--hard', 'HEAD~1'); fs.rmSync(path.join(d, '.git', 'logs', 'HEAD')); },
    reftable: (d) => fs.mkdirSync(path.join(d, '.git', 'reftable')),
    hiddenEdit: (d) => { fs.writeFileSync(path.join(d, 'a.txt'), 'mine'); g(d, 'update-index', '--assume-unchanged', 'a.txt'); },
    untracked: (d) => fs.writeFileSync(path.join(d, 'new.txt'), 'x'),
    ignored: (d) => fs.writeFileSync(path.join(d, 'secret.txt'), 'x'),
    hook: (d) => { fs.mkdirSync(path.join(d, '.git', 'hooks'), { recursive: true }); fs.writeFileSync(path.join(d, '.git', 'hooks', 'pre-push'), 'x'); },
    linked: (d) => g(d, 'worktree', 'add', '-q', '--detach', path.join(tmp('clones-wt-'), 'w')),
  };
  const dirs = Object.entries(make).map(([k, f]) => { const d = clone(`bro-${k}/r`); f(d); return [k, d]; });
  for (const [k, d] of dirs) assert.equal(C.isRecreatable(d), false, k);
  // The 24h pass shares the reflog check.
  assert.equal(S.isDisposableClone(dirs.find(([k]) => k === 'reflogOnly')[1]), false);
  age(root, 4 * H);
  assert.equal(run().removed, 0);
  for (const [k, d] of dirs) assert.ok(fs.existsSync(d), k);
});

test('a source that is gone or not from GitHub is no safe copy; a clone lending objects stays', () => {
  const { root, src, clone, run } = fixture();
  const d = clone('bro1/r');
  assert.equal(C.isRecreatable(d), true);
  g(root, 'clone', '-q', '--shared', d, path.join(root, 'borrower'));
  fs.writeFileSync(path.join(root, 'borrower', 'a.txt'), 'mine');
  age(root, 4 * H);
  assert.equal(run({ dryRun: true }).removed, 0, 'the dry run says the same');
  assert.equal(run().removed, 0, 'another clone borrows its objects');
  g(src, 'remote', 'set-url', 'origin', '/nowhere/else');
  assert.equal(C.isRecreatable(d), false);
  g(src, 'remote', 'set-url', 'origin', 'https://github.com/example/repo.git');
  fs.renameSync(src, `${src}-gone`);
  assert.equal(C.isRecreatable(d), false);
});

test('recent, open, session-named, small and lsof-failed clones stay; above the floor nothing runs', () => {
  const { root, clone, run } = fixture();
  const recent = clone('bro-recent/r');
  const old = clone('bro-old/r');
  const session = clone('x-e3382528-4f8a-46c4-ab01-a73a14706c00/r');
  age(root, 4 * H); age(path.join(recent, 'a.txt'), H);
  const all = () => [recent, old, session].every((p) => fs.existsSync(p));
  assert.equal(run({ free: () => 50 }).removed, 0);
  assert.equal(run({ snapshotFn: () => null }).removed, 0);
  let reads = 0; // free space unreadable after the first look
  assert.equal(run({ free: () => (reads++ ? NaN : 10) }).removed, 0);
  assert.equal(run({ snapshotFn: () => [path.join(old, 'a.txt')] }).removed, 0);
  assert.equal(run({ minKb: 200 * 1024 }).removed, 0);
  let n = 0; // opened between the scan and the delete
  assert.equal(run({ snapshotFn: () => (n++ ? [path.join(old, 'a.txt')] : []) }).removed, 0);
  n = 0; // edited between the scan and the delete
  assert.equal(run({ now: Date.now(), free: () => { if (++n === 2) fs.writeFileSync(path.join(root, 'bro-old', 'note'), 'x'); return 10; } }).removed, 0);
  fs.rmSync(path.join(root, 'bro-old', 'note')); age(path.join(root, 'bro-old'), 4 * H);
  assert.ok(all());
  assert.equal(run().removed, 1);
  assert.deepEqual([recent, old, session].map((p) => fs.existsSync(p)), [true, false, true]);
});

test('a clone inside another checkout is left alone', () => {
  const { root, clone, run } = fixture();
  const outer = clone('bro-outer'); fs.writeFileSync(path.join(outer, 'a.txt'), 'mine');
  const inner = clone('bro-outer/data/r');
  age(root, 4 * H);
  assert.equal(run().removed, 0);
  assert.ok(fs.existsSync(inner));
});

test('biggest first, and stops once free space reaches the floor', () => {
  const { root, clone, run } = fixture();
  for (const n of ['a', 'b', 'c']) clone(`bro-${n}/r`);
  fs.writeFileSync(path.join(root, 'bro-b', 'r', '.git', 'pad'), Buffer.alloc(4 << 20, 1));
  age(root, 4 * H);
  assert.equal(run({ free: () => (fs.readdirSync(root).filter((n) => fs.existsSync(path.join(root, n, 'r'))).length < 3 ? 46 : 10) }).removed, 1);
  assert.ok(!fs.existsSync(path.join(root, 'bro-b', 'r')), 'the biggest went');
});

test('the hourly worktree cleaner calls this after its cache tiers', () => {
  const sh = fs.readFileSync(new URL('../gc-merged-worktrees.sh', import.meta.url), 'utf8');
  const tiers = sh.indexOf('\nrun_headroom_tiers\n');
  assert.ok(tiers > 0 && sh.indexOf('node "$SCRIPT_DIR/lib/reap-idle-tmp-clones.js"') > tiers);
});
