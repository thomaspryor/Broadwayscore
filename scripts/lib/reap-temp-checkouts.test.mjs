/**
 * BRO-8124: reap-temp-checkouts.js — orphan parents of known prefixes whose
 * repo is gone are reaped; anything with a file open under it, a live owner,
 * an unknown name or a symlinked path is kept.
 */
import { mkdtempSync as __bro8124Mk, rmSync as __bro8124Rm } from 'node:fs';
import { tmpdir as __bro8124Tmp } from 'node:os';
// BRO-8124: checkoutInUse -> hasLiveLease must not read the real
// data/audit/job-leases (live-data-lane); point it at an empty fixture dir.
if (!process.env.BSC_JOB_LEASE_ROOT) {
  process.env.BSC_JOB_LEASE_ROOT = __bro8124Mk(`${__bro8124Tmp()}/lease-fixture-`);
  const __leaseDir = process.env.BSC_JOB_LEASE_ROOT;
  process.on('exit', () => { try { __bro8124Rm(__leaseDir, { recursive: true, force: true }); } catch { /* best-effort */ } });
}
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const R = require('./reap-temp-checkouts.js');

const ROOTS = [];
after(() => { for (const r of ROOTS) fs.rmSync(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

function root() {
  const r = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bro8124-reap-')));
  ROOTS.push(r);
  return r;
}

const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
const liveOwner = () => ({ pid: process.pid, started: execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8' }).trim() });

/** An orphan exactly like the 109 found on 2026-11-23: main/.git points at a deleted repo. */
function orphan(rootDir, { prefix = 'linear-done-verify-', owner = { pid: deadPid(), started: 'gone' }, ageMin = 30 } = {}) {
  const parent = fs.mkdtempSync(path.join(rootDir, prefix));
  const wt = path.join(parent, 'main');
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(rootDir, 'deleted-repo', '.git', 'worktrees', 'main')}\n`);
  fs.writeFileSync(path.join(wt, 'a.txt'), 'a\n');
  if (owner) fs.writeFileSync(path.join(parent, '.acceptance-owner.json'), JSON.stringify(owner));
  const t = new Date(Date.now() - ageMin * 60000);
  for (const p of [path.join(wt, 'a.txt'), path.join(wt, '.git'), wt, parent]) fs.utimesSync(p, t, t);
  return { parent, wt };
}

test('an unregistered orphan linear-done-verify parent with a dead owner is reaped', () => {
  const r = root();
  const o = orphan(r);
  assert.equal(R.checkoutKind(o.wt), 'orphan');
  const s = R.reapTempCheckouts({ roots: [r] });
  assert.equal(s.removed, 1, JSON.stringify(s.results));
  assert.equal(fs.existsSync(o.parent), false);
});

test('a dir with a file held open by a live process is kept', async () => {
  const r = root();
  const o = orphan(r);
  const holder = spawn(process.execPath, ['-e', 'require("fs").openSync(process.argv[1], "r"); console.log("open"); setInterval(() => {}, 1000);', path.join(o.wt, 'a.txt')], { cwd: r, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    const s = R.reapTempCheckouts({ roots: [r] });
    assert.equal(s.removed, 0, JSON.stringify(s.results));
    assert.match(s.results[0].reason, /holds a file/);
    assert.ok(fs.existsSync(o.parent));
  } finally { holder.kill('SIGKILL'); }
});

test('a live owner, a too-young dead owner, and deadOnly-vs-ownerless are kept', () => {
  const r = root();
  const live = orphan(r, { owner: liveOwner() });
  const young = orphan(r, { ageMin: 2 });
  const ownerless = orphan(r, { owner: null, ageMin: 120 });
  const s = R.reapTempCheckouts({ roots: [r], deadOnly: true });
  assert.equal(s.removed, 0, JSON.stringify(s.results));
  for (const o of [live, young, ownerless]) assert.ok(fs.existsSync(o.parent));
  // Without deadOnly the long-idle ownerless one goes; the other two stay.
  const s2 = R.reapTempCheckouts({ roots: [r] });
  assert.equal(s2.removed, 1, JSON.stringify(s2.results));
  assert.equal(fs.existsSync(ownerless.parent), false);
  assert.ok(fs.existsSync(live.parent) && fs.existsSync(young.parent));
});

test('unknown prefixes and symlinked parents are never touched', () => {
  const r = root();
  const foreign = orphan(r, { prefix: 'my-scratch-' });
  const target = orphan(r);
  const link = path.join(r, 'linear-done-verify-LiNk01');
  fs.symlinkSync(target.parent, link);
  assert.equal(R.validateParent(link), null);
  assert.equal(R.validateParent(foreign.parent), null);
  assert.equal(R.decide(link, { snapshot: [] }).reap, false);
  R.reapTempCheckouts({ roots: [r] });
  assert.ok(fs.existsSync(foreign.parent), 'foreign prefix kept');
});

test('lsof failure keeps everything', () => {
  assert.equal(R.hasOpenPathUnder(null, '/private/tmp/x'), true);
  assert.equal(R.hasOpenPathUnder(['/private/tmp/xy/a'], '/private/tmp/x'), false);
  assert.equal(R.hasOpenPathUnder(['/private/tmp/x/a'], '/private/tmp/x'), true);
});

test('a truncated lsof (timeout or ENOBUFS) is a failure, exit 1 with output is usable', () => {
  assert.equal(R.pathsFromLsofError({ status: null, signal: 'SIGTERM', code: 'ETIMEDOUT', stdout: 'n/x\n' }), null);
  assert.equal(R.pathsFromLsofError({ status: null, code: 'ENOBUFS', stdout: 'n/x\n' }), null);
  assert.deepEqual(R.pathsFromLsofError({ status: 1, stdout: 'p1\nn/x\n' }), ['/x']);
  assert.equal(R.pathsFromLsofError({ status: 1, stdout: '' }), null);
});

test('relative gitdir resolves against the worktree; missing or malformed .git is kept, not orphaned', () => {
  const r = root();
  const repoGit = path.join(r, 'repo', '.git', 'worktrees', 'main');
  fs.mkdirSync(repoGit, { recursive: true });
  const parent = fs.mkdtempSync(path.join(r, 'linear-done-verify-'));
  const wt = path.join(parent, 'main');
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.relative(wt, repoGit)}\n`);
  assert.equal(R.checkoutKind(wt), 'registered');
  fs.writeFileSync(path.join(wt, '.git'), 'garbage\n');
  assert.equal(R.checkoutKind(wt), 'other');
  fs.rmSync(path.join(wt, '.git'));
  assert.equal(R.checkoutKind(wt), 'other');
  const o = orphan(r);
  fs.rmSync(path.join(o.wt, '.git'));
  const s = R.reapTempCheckouts({ roots: [r] });
  assert.equal(s.removed, 0, JSON.stringify(s.results));
  assert.ok(fs.existsSync(o.parent));
});

test('TEMP_CHECKOUT_REAP_DISABLED=1 stops every entry point, including the single-checkout path', () => {
  const r = root();
  const o = orphan(r);
  process.env.TEMP_CHECKOUT_REAP_DISABLED = '1';
  try {
    assert.equal(R.reapOne(o.parent).removed, false);
    assert.equal(R.reapTempCheckouts({ roots: [r] }).removed, 0);
    assert.notEqual(spawnSync(process.execPath, [require.resolve('./reap-temp-checkouts.js'), '--one', o.wt], { env: process.env }).status, 0);
  } finally { delete process.env.TEMP_CHECKOUT_REAP_DISABLED; }
  assert.ok(fs.existsSync(o.parent));
});

test('BRO-8124: lsof parse skips the cleaning process itself; check-run dirt is classified narrowly', () => {
  const { parseLsofPaths } = require('./reap-temp-checkouts.js');
  const { isCheckRunDirt } = require('./acceptance-checkout-owner.js');
  const out = 'p100\nn/tmp/a/main/x\np200\nn/tmp/b/main/y\n';
  assert.deepEqual(parseLsofPaths(out), ['/tmp/a/main/x', '/tmp/b/main/y']);
  assert.deepEqual(parseLsofPaths(out, 100), ['/tmp/b/main/y']);
  for (const l of [' M data/audit/stage-latency.jsonl', ' D LICENSE', 'D  b.txt', '?? .bro-3151-test-kkNL7v/hamilton-2015/x.json', '?? scripts/__pycache__/a.pyc']) assert.equal(isCheckRunDirt(l), true, l);
  for (const l of [' M scripts/lib/foo.js', '?? notes.md', 'R  a -> b', ' M data/shows.json', '?? "weird name"']) assert.equal(isCheckRunDirt(l), false, l);
});

// ── BRO-8179: generic stale /private/tmp reaper (reap-stale-tmp.js) ──
const S = require('./reap-stale-tmp.js');
const DAY_MS = 24 * 3600 * 1000;

function ageTree(p, ms) {
  const t = (Date.now() - ms) / 1000;
  const st = fs.lstatSync(p);
  if (st.isDirectory()) for (const n of fs.readdirSync(p)) ageTree(path.join(p, n), ms);
  fs.utimesSync(p, t, t);
}

test('BRO-8179 stale tmp: old idle dir removed; open-file dir, claude-*, young dir, dotfile, symlink, inner-recent dir kept', async () => {
  const r = root();
  const mk = (name, ageMs) => { const d = path.join(r, name); fs.mkdirSync(path.join(d, 'sub'), { recursive: true }); fs.writeFileSync(path.join(d, 'sub', 'f.txt'), 'x'); ageTree(d, ageMs); return d; };
  const idle = mk('orj-abc123', 2 * DAY_MS);
  const held = mk('merge-test-gate-held', 2 * DAY_MS);
  const claude = mk('claude-501', 2 * DAY_MS);
  const young = mk('bro-young', 60 * 1000);
  const dot = mk('.X11-unix-fake', 2 * DAY_MS);
  const innerRecent = mk('bromain', 2 * DAY_MS);
  fs.writeFileSync(path.join(innerRecent, 'sub', 'fresh.txt'), 'y');
  fs.utimesSync(innerRecent, (Date.now() - 2 * DAY_MS) / 1000, (Date.now() - 2 * DAY_MS) / 1000);
  const oldFile = path.join(r, 'verify-edits-chain-123');
  fs.writeFileSync(oldFile, 'z'); ageTree(oldFile, 2 * DAY_MS);
  const link = path.join(r, 'old-link');
  fs.symlinkSync(idle, link);
  // A real process holding a file open under `held`.
  const holder = spawn('tail', ['-f', path.join(held, 'sub', 'f.txt')], { stdio: 'ignore' });
  try {
    await new Promise((res) => setTimeout(res, 400));
    const s = S.reapStaleTmp({ root: r, measure: false });
    assert.equal(s.skipped, undefined, JSON.stringify(s));
    assert.equal(fs.existsSync(idle), false, 'old idle dir removed');
    assert.equal(fs.existsSync(oldFile), false, 'old idle file removed');
    assert.equal(fs.existsSync(held), true, 'old dir with an open file kept');
    assert.equal(fs.existsSync(claude), true, 'claude-* kept');
    assert.equal(fs.existsSync(young), true, 'young dir kept');
    assert.equal(fs.existsSync(dot), true, 'dotfile kept');
    assert.equal(fs.existsSync(innerRecent), true, 'dir with a recent file inside kept');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'symlink kept');
    assert.equal(s.removed, 2);
  } finally { holder.kill(); }
});

test('BRO-8179 stale tmp: lsof failure keeps everything; dry-run deletes nothing', () => {
  const r = root();
  const d = path.join(r, 'img-coverage-x'); fs.mkdirSync(d); ageTree(d, 3 * DAY_MS);
  const s1 = S.reapStaleTmp({ root: r, snapshotFn: () => null, measure: false });
  assert.equal(s1.skipped, 'lsof failed');
  assert.equal(fs.existsSync(d), true);
  const s2 = S.reapStaleTmp({ root: r, dryRun: true, snapshotFn: () => [], measure: false });
  assert.equal(s2.removed, 1);
  assert.equal(fs.existsSync(d), true, 'dry run keeps it');
  // A process opening it between scan and delete keeps it (fresh lsof).
  let calls = 0;
  const s3 = S.reapStaleTmp({ root: r, snapshotFn: () => (++calls === 1 ? [] : [path.join(r, 'img-coverage-x', 'f')]), measure: false });
  assert.equal(s3.removed, 0);
  assert.equal(fs.existsSync(d), true);
});

test('BRO-8179 stale tmp: protected names', () => {
  for (const n of ['claude-501', '.X11-unix', 'com.apple.launchd.x', 'tmux-501', 'acceptance-check-abc123']) assert.equal(S.isProtectedName(n), true, n);
  for (const n of ['orj-abc', 'bro-sb', 'merge-test-gate-x', 'verify-edits-chain-1']) assert.equal(S.isProtectedName(n), false, n);
});

test('BRO-8179 stale tmp tiers: 4h-old mkdtemp fixture reaped; 4h-old hand-named dir, lock, hook state kept; local-work clones kept, pushed clean clone reaped', () => {
  const r = root();
  const H = 3600 * 1000;
  const mk = (name, ageMs) => { const d = path.join(r, name); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'f.txt'), 'x'); ageTree(d, ageMs); return d; };
  const fixture = mk('orj-aB3xY9', 4 * H);
  const handNamed = mk('bro-sb', 4 * H);
  const lock = mk('gc.lock', 3 * DAY_MS);
  const hookState = path.join(r, 'linear-issue-claimed-e3382528-4f8a-46c4-ab01-a73a14706c00');
  fs.writeFileSync(hookState, 'x'); ageTree(hookState, 3 * DAY_MS);
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { stdio: 'ignore' });
  // An origin outside the reap root, so a clone of it has its commits on a remote.
  const originParent = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8179-origin-'));
  after(() => fs.rmSync(originParent, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const origin = path.join(originParent, 'o');
  fs.mkdirSync(origin); g(origin, 'init', '-q'); fs.writeFileSync(path.join(origin, 'a.txt'), 'a'); g(origin, 'add', '.'); g(origin, 'commit', '-qm', 'x');
  const clone = (rel) => { const d = path.join(r, rel); fs.mkdirSync(path.dirname(d), { recursive: true }); execFileSync('git', ['clone', '-q', origin, d], { stdio: 'ignore' }); return d; };
  const clean = clone('bro-clean-clone');
  const dirty = clone('bro-dirty-clone'); fs.writeFileSync(path.join(dirty, 'a.txt'), 'edited');
  const unpushed = clone('bro-unpushed'); g(unpushed, 'checkout', '-qb', 'no-upstream'); fs.writeFileSync(path.join(unpushed, 'b.txt'), 'b'); g(unpushed, 'add', '.'); g(unpushed, 'commit', '-qm', 'local');
  const stashed = clone('bro-stashed'); fs.writeFileSync(path.join(stashed, 'a.txt'), 'wip'); g(stashed, 'stash', '-q');
  const nestedTop = path.join(r, 'bro-Nest12'); clone('bro-Nest12/repo'); fs.writeFileSync(path.join(nestedTop, 'repo', 'a.txt'), 'nested edit');
  // A real session clone points at a network remote (the refs stay as cloned).
  g(path.join(nestedTop, 'repo'), 'remote', 'set-url', 'origin', 'https://github.com/example/repo.git');
  // A self-contained test sandbox: mkdtemp name, clone of a bare repo in the same dir, unpushed commit.
  const sandbox = path.join(r, 'brh-checkpoint-0c3eCS');
  fs.mkdirSync(sandbox); execFileSync('git', ['clone', '-q', '--bare', origin, path.join(sandbox, 'o.git')], { stdio: 'ignore' });
  execFileSync('git', ['clone', '-q', path.join(sandbox, 'o.git'), path.join(sandbox, 'local')], { stdio: 'ignore' });
  fs.writeFileSync(path.join(sandbox, 'local', 'c.txt'), 'c'); g(path.join(sandbox, 'local'), 'add', '.'); g(path.join(sandbox, 'local'), 'commit', '-qm', 'unpushed');
  ageTree(sandbox, 2 * DAY_MS);
  for (const d of [clean, dirty, unpushed, stashed, nestedTop]) ageTree(d, 2 * DAY_MS);
  assert.equal(S.gitHasLocalWork(clean), false, 'pushed clean clone has no local work');
  for (const d of [dirty, unpushed, stashed]) assert.equal(S.gitHasLocalWork(d), true, d);
  const s = S.reapStaleTmp({ root: r, snapshotFn: () => [], measure: false });
  assert.equal(fs.existsSync(fixture), false, 'mkdtemp fixture idle >3h removed');
  assert.equal(fs.existsSync(handNamed), true, 'hand-named dir keeps 24h');
  assert.equal(fs.existsSync(lock), true, 'lock keeps 7d');
  assert.equal(fs.existsSync(hookState), true, 'hook state keeps 7d');
  assert.equal(fs.existsSync(dirty), true, 'dirty clone kept');
  assert.equal(fs.existsSync(unpushed), true, 'commit on a branch with no upstream kept');
  assert.equal(fs.existsSync(stashed), true, 'stash kept');
  assert.equal(fs.existsSync(nestedTop), true, 'dirty clone nested in a mkdtemp-named dir kept');
  assert.equal(fs.existsSync(clean), false, 'pushed clean idle clone removed');
  assert.equal(fs.existsSync(sandbox), false, 'self-contained test sandbox (local-path remote) removed despite its unpushed commit');
  assert.equal(s.removed, 3, JSON.stringify(s));
});

test('BRO-8179 stale tmp: walk limit = unknown, never idle', () => {
  const r = root();
  const d = path.join(r, 'big-tree'); fs.mkdirSync(d);
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(d, `f${i}`), 'x');
  ageTree(d, 3 * DAY_MS);
  assert.equal(S.walkAge(d, Date.now() - DAY_MS, 3), 'limit');
  assert.equal(S.touchedSince(d, Date.now() - DAY_MS, 3), true, 'limit counts as touched (keep)');
  assert.equal(S.walkAge(d, Date.now() - DAY_MS), 'idle');
});

test('BRO-9627 stale tmp: an idle plain export bigger than 50k files is reaped, a recent edit inside it still keeps it', () => {
  const root = fs.realpathSync(__bro8124Mk(path.join(__bro8124Tmp(), 'big-export-')));
  try {
    assert.ok(S.WALK_LIMIT >= 250000, 'a real review-texts export is ~125k files; keep headroom');
    const d = path.join(root, 'rt9129');
    for (let i = 0; i < 51; i++) {
      const sub = path.join(d, `show-${i}`);
      fs.mkdirSync(sub, { recursive: true });
      for (let j = 0; j < 1000; j++) fs.writeFileSync(path.join(sub, `${j}.json`), '');
    }
    // Judge it as of 2 days from now instead of backdating 51k files.
    const now = Date.now() + 2 * DAY_MS;
    const opts = { now, maxAgeH: 24, openNames: new Set() };
    const idle = S.decideEntry(root, 'rt9129', opts);
    assert.equal(idle.reap, true, idle.reason);
    const edited = path.join(d, 'show-50', '999.json');
    fs.utimesSync(edited, new Date(now), new Date(now));
    assert.equal(S.decideEntry(root, 'rt9129', opts).reap, false, 'recent edit deep inside keeps it');
  } finally { __bro8124Rm(root, { recursive: true, force: true }); }
});

test('BRO-9627 stale tmp: the time budget also stops the delete step', () => {
  const r = fs.realpathSync(__bro8124Mk(path.join(__bro8124Tmp(), 'budget-')));
  try {
    fs.mkdirSync(path.join(r, 'old-export'));
    // The pre-delete lsof snapshot (2nd call) outlives the budget, like a slow delete before it.
    let calls = 0;
    const snapshotFn = () => { if (++calls === 2) { const t = Date.now(); while (Date.now() - t < 400); } return new Set(); };
    const s = S.reapStaleTmp({ root: r, now: Date.now() + 2 * DAY_MS, budgetMs: 300, snapshotFn });
    assert.equal(s.removed, 0);
    assert.equal(s.kept['budget spent before delete'], 1);
    assert.ok(fs.existsSync(path.join(r, 'old-export')));
  } finally { __bro8124Rm(r, { recursive: true, force: true }); }
});

test('BRO-8179 stale tmp: unreadable git status gets 7d grace (not forever); an edit inside an untracked dir protects a clone', () => {
  const r = root();
  const fake = (name, ageMs) => { const d = path.join(r, name); fs.mkdirSync(path.join(d, '.git'), { recursive: true }); fs.writeFileSync(path.join(d, 'f'), 'x'); ageTree(d, ageMs); return d; };
  const fake2d = fake('bro-fakegit-young', 2 * DAY_MS);
  const fake8d = fake('bro-fakegit-old', 8 * DAY_MS);
  const d = path.join(r, 'bro-untracked-dir');
  execFileSync('git', ['init', '-q', d], { stdio: 'ignore' });
  fs.mkdirSync(path.join(d, 'notes')); fs.writeFileSync(path.join(d, 'notes', 'n.md'), 'draft');
  ageTree(d, 10 * DAY_MS);
  const t = (Date.now() - 2 * DAY_MS) / 1000; fs.utimesSync(path.join(d, 'notes', 'n.md'), t, t);
  S.reapStaleTmp({ root: r, snapshotFn: () => [], measure: false });
  assert.equal(fs.existsSync(fake2d), true, 'unreadable status, 2d idle: kept');
  assert.equal(fs.existsSync(fake8d), false, 'unreadable status, 8d idle: reaped');
  assert.equal(fs.existsSync(d), true, 'file edited 2d ago inside an untracked dir keeps the clone');
});

test('BRO-8179 stale tmp: one reaper at a time; removed paths logged; locked worktree and dirty repo nested under a clean repo kept', () => {
  const r = root();
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { stdio: 'ignore' });
  const victim = path.join(r, 'orj-Zz9yX1'); fs.mkdirSync(victim); ageTree(victim, 2 * DAY_MS);
  // Live holder: this test process's own pid.
  fs.mkdirSync(path.join(r, '.bro-reap-stale-tmp.lock')); fs.writeFileSync(path.join(r, '.bro-reap-stale-tmp.lock', 'pid'), String(process.pid));
  const held = S.reapStaleTmp({ root: r, snapshotFn: () => [], measure: false });
  assert.match(held.skipped || '', /another reaper running/);
  assert.equal(fs.existsSync(victim), true);
  // Dead holder: taken over.
  fs.writeFileSync(path.join(r, '.bro-reap-stale-tmp.lock', 'pid'), String(deadPid()));
  // A clean outer repo with a dirty ignored nested clone (data/review-texts shape).
  const outer = path.join(r, 'bro-outer');
  fs.mkdirSync(outer); g(outer, 'init', '-q'); fs.writeFileSync(path.join(outer, '.gitignore'), 'data/\n'); g(outer, 'add', '.'); g(outer, 'commit', '-qm', 'x');
  const inner = path.join(outer, 'data', 'review-texts'); fs.mkdirSync(inner, { recursive: true }); g(inner, 'init', '-q'); fs.writeFileSync(path.join(inner, 'r.json'), '{}');
  // A locked linked worktree whose main repo lives outside the root.
  const mainParent = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8179-main-'));
  after(() => fs.rmSync(mainParent, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  g(mainParent, 'init', '-q'); fs.writeFileSync(path.join(mainParent, 'a'), 'a'); g(mainParent, 'add', '.'); g(mainParent, 'commit', '-qm', 'x');
  const wt = path.join(r, 'bro-locked-wt'); g(mainParent, 'worktree', 'add', '-q', '--detach', wt); g(mainParent, 'worktree', 'lock', wt);
  for (const d of [outer, wt]) ageTree(d, 10 * DAY_MS);
  { const t = (Date.now() - 2 * DAY_MS) / 1000; fs.utimesSync(path.join(inner, 'r.json'), t, t); }
  const logFile = path.join(r, '..', `reap-log-${process.pid}.log`);
  after(() => fs.rmSync(logFile, { force: true }));
  const s = S.reapStaleTmp({ root: r, snapshotFn: () => [], measure: false, removedLog: logFile });
  assert.equal(s.skipped, undefined, JSON.stringify(s));
  assert.equal(fs.existsSync(victim), false, 'dead holder lock taken over, victim reaped');
  assert.equal(fs.existsSync(inner), true, 'ignored nested clone with a 2d-old uncommitted file kept, though the outer repo is clean');
  assert.equal(fs.existsSync(wt), true, 'locked worktree kept');
  assert.match(fs.readFileSync(logFile, 'utf8'), /orj-Zz9yX1/);
  assert.equal(fs.existsSync(path.join(r, '.bro-reap-stale-tmp.lock')), false, 'lock released');
});

test('BRO-9646 $TMPDIR pass: only idle Maestro leftovers go; other apps\' entries are never considered', () => {
  const r = root();
  const mk = (name, ageMs) => { const d = path.join(r, name); fs.mkdirSync(path.join(d, 'Logs'), { recursive: true }); fs.writeFileSync(path.join(d, 'Logs', 'f'), 'x'); ageTree(d, ageMs); return d; };
  const driver = (name, ageMs) => { const d = mk(name, ageMs); fs.writeFileSync(path.join(d, 'maestro-driver-ios-config.xctestrun'), 'x'); ageTree(d, ageMs); return d; };
  const uuid = 'ED68D7BA-1F19-405C-BC1F-77B8981BA69B';
  const gone = [mk('maestro_xctestrunner_xcodebuild_output8674858569280574181', 2 * DAY_MS), driver(`${uuid}10240342347737551112`, 8 * DAY_MS)];
  const kept = [mk('maestro_xctestrunner_xcodebuild_output4734157385940180089', DAY_MS / 24), driver(`${uuid}6856669023873350550`, 2 * DAY_MS),
    mk(`${uuid}7777777777777777777`, 30 * DAY_MS), // same name shape, not Maestro's
    mk(uuid, 30 * DAY_MS), mk('com.apple.imagent', 30 * DAY_MS), mk('metro-cache', 30 * DAY_MS), mk('tmp-Zz9yX1', 30 * DAY_MS)];
  const open = mk('maestro_xctestrunner_xcodebuild_output111111111111', 2 * DAY_MS);
  const s = S.reapStaleTmp({ root: r, userTmp: fs.realpathSync(r), removedLog: null, snapshotFn: () => [path.join(fs.realpathSync(open), 'Logs', 'f')], measure: false });
  assert.equal(s.removed, 2, JSON.stringify(s));
  for (const d of gone) assert.equal(fs.existsSync(d), false, d);
  for (const d of [...kept, open]) assert.equal(fs.existsSync(d), true, d);
  assert.equal(S.userTmpRoot(r), null, 'a folder that is not the user temp dir is refused');
  // The CLI covers both roots by default, and only the named one when told.
  assert.deepEqual(S.rootsToReap({ env: {}, userTmp: '/u/T' }), [S.DEFAULT_ROOT, '/u/T']);
  assert.deepEqual(S.rootsToReap({ env: {}, userTmp: null }), [S.DEFAULT_ROOT]);
  assert.deepEqual(S.rootsToReap({ env: { TMP_REAP_ROOT: '/x' }, userTmp: '/u/T' }), ['/x']);
  assert.deepEqual(S.rootsToReap({ rootArg: '/y', env: {}, userTmp: '/u/T' }), ['/y']);
  // Headless jobs run with TMPDIR unset; the real folder must still be found.
  if (process.platform === 'darwin') {
    // A failed lookup (userTmp null) must still filter the real folder. Dry run, nothing "open".
    const real = S.userTmpRoot();
    const blind = S.reapStaleTmp({ root: real, userTmp: null, dryRun: true, measure: false, snapshotFn: () => [] });
    assert.equal(blind.scanned, fs.readdirSync(real).filter((n) => S.isMaestroLeftover(real, n)).length);
    const out = execFileSync(process.execPath, ['-p', `require(${JSON.stringify(require.resolve('./reap-stale-tmp.js'))}).userTmpRoot()`],
      { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    assert.match(out, /^\/private\/var\/folders\//);
  }
});

test('BRO-10266 stale tmp: an unused --no-checkout clone is not local work; anything made in it still is', () => {
  const r = root();
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] });
  const src = path.join(r, 'src');
  fs.mkdirSync(src);
  g(src, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(src, 'a.txt'), 'a');
  g(src, 'add', '.');
  g(src, 'commit', '-qm', 'one');
  // The reflog must name a network URL, as a real clone's does.
  const clone = (name) => {
    const c = path.join(r, name);
    g(r, 'clone', '-q', '--no-checkout', src, c);
    const log = path.join(c, '.git', 'logs', 'HEAD');
    fs.writeFileSync(log, fs.readFileSync(log, 'utf8').replace(/clone: from .*/, 'clone: from https://example.invalid/x.git'));
    return c;
  };
  const unused = clone('unused');
  assert.equal(S.gitLocalWork(unused), null);
  // Same clone with its remote-tracking refs gone (the shallow re-fetch case).
  g(unused, 'update-ref', '-d', 'refs/remotes/origin/main');
  assert.equal(S.gitLocalWork(unused), null);

  const branch = clone('branch');
  const made = g(branch, 'commit-tree', '-m', 'mine', 'HEAD^{tree}').trim();
  g(branch, 'update-ref', 'refs/heads/mine', made);
  assert.notEqual(S.gitLocalWork(branch), null);

  const notes = clone('notes');
  g(notes, 'update-ref', 'refs/notes/commits', g(notes, 'commit-tree', '-m', 'note', 'HEAD^{tree}').trim());
  assert.notEqual(S.gitLocalWork(notes), null);

  const linked = clone('linked');
  g(linked, 'worktree', 'add', '-q', '--detach', path.join(r, 'linked-wt'));
  assert.notEqual(S.gitLocalWork(linked), null);

  const moved = clone('moved');
  g(moved, 'update-ref', 'HEAD', g(moved, 'commit-tree', '-p', 'HEAD', '-m', 'm', 'HEAD^{tree}').trim());
  g(moved, 'update-ref', 'HEAD', 'refs/remotes/origin/main');
  assert.notEqual(S.gitLocalWork(moved), null);

  const staged = clone('staged');
  g(staged, 'read-tree', 'HEAD');
  assert.notEqual(S.gitLocalWork(staged), null);

  const file = clone('file');
  fs.writeFileSync(path.join(file, 'notes.txt'), 'x');
  assert.notEqual(S.gitLocalWork(file), null);

  const local = path.join(r, 'local');
  g(r, 'clone', '-q', '--no-checkout', src, local);
  assert.notEqual(S.gitLocalWork(local), null);
});

test('BRO-10266 git temp packs: only idle, unopened tmp_pack files go; lsof failure and dry-run keep all', () => {
  const { reapGitTmpPacks } = require('./reap-git-tmp-packs.js');
  const r = root();
  execFileSync('git', ['init', '-q', r]);
  const dir = fs.realpathSync(path.join(r, '.git', 'objects', 'pack'));
  const old = new Date(Date.now() - 7 * 3600e3);
  const file = (name, aged = true) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, 'x');
    if (aged) fs.utimesSync(p, old, old);
    return p;
  };
  const dead = file('tmp_pack_dead01');
  const held = file('tmp_pack_held01');
  const fresh = file('tmp_pack_new001', false);
  const real = file('pack-abc.pack');
  const run = (o = {}) => reapGitTmpPacks({ repos: [r], snapshotFn: () => [held], ...o });
  // Written to while lsof ran: kept.
  const resumed = () => { fs.utimesSync(dead, new Date(), new Date()); return [held]; };
  assert.equal(run({ snapshotFn: resumed }).removed, 0);
  fs.utimesSync(dead, old, old);
  assert.equal(run({ snapshotFn: () => null }).removed, 0);
  assert.equal(run({ dryRun: true }).removed, 1);
  assert.equal(fs.existsSync(dead), true);
  assert.equal(run().removed, 1);
  assert.deepEqual([dead, held, fresh, real].map((p) => fs.existsSync(p)), [false, true, true, true]);
});

// BRO-10302: a killed job left 17GB of review-text clones in /private/tmp/bro10343.
const jobScratch = () => {
  const base = root();
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] });
  // The Mac's own checkout: main is on GitHub, tag "local" is not.
  const source = path.join(base, 'source');
  fs.mkdirSync(source);
  g(source, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(source, 'a.txt'), 'a');
  g(source, 'add', '.');
  g(source, 'commit', '-qm', 'one');
  g(source, 'commit', '-q', '--allow-empty', '-m', 'two');
  g(source, 'remote', 'add', 'origin', 'https://example.invalid/x.git');
  g(source, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(base, 'tmp')));
  const job = path.join(tmp, 'bro10343');
  fs.mkdirSync(job);
  // A detached older commit plus a tag: "on no remote" as far as the clone itself knows.
  const clone = (name, dir = job) => {
    const c = path.join(dir, name);
    g(base, 'clone', '-q', '--shared', source, c);
    g(c, 'tag', 'here');
    g(c, 'update-ref', '-d', 'refs/remotes/origin/main');
    return c;
  };
  const age = (h) => {
    const t = Date.now() / 1000 - h * 3600;
    for (const p of [tmp, ...fs.readdirSync(tmp, { recursive: true }).map((f) => path.join(tmp, f))]) fs.lutimesSync(p, t, t);
  };
  const reap = (o = {}) => S.reapStaleTmp({ root: tmp, userTmp: null, snapshotFn: () => [], ...o });
  return { g, source, tmp, job, clone, age, reap };
};

test('BRO-10302 stale tmp: clones with nothing unsaved go after 24h, not 7 days', () => {
  const { job, clone, age, reap } = jobScratch();
  clone('s-1');
  age(23);
  assert.equal(reap().removed, 0, 'inside a day');
  age(25);
  assert.equal(reap({ snapshotFn: () => [path.join(job, 's-1', 'a.txt')] }).removed, 0, 'open file');
  assert.equal(reap().removed, 1);
  assert.equal(fs.existsSync(job), false);
});

test('BRO-10302 stale tmp: a sibling with ignored output, hidden edits, a submodule, a borrower or a link is kept', () => {
  const { g, tmp, job, clone, age, reap } = jobScratch();
  fs.writeFileSync(path.join(clone('rt'), 'a.txt'), 'edited');
  const ignored = clone('s-1');
  fs.appendFileSync(path.join(ignored, '.git', 'info', 'exclude'), 'results.json\n');
  fs.writeFileSync(path.join(ignored, 'results.json'), '{}');
  const nested = clone('s-2');
  fs.appendFileSync(path.join(nested, '.git', 'info', 'exclude'), 'data/\n');
  fs.mkdirSync(path.join(nested, 'data'));
  fs.writeFileSync(path.join(clone('data/texts', nested), 'unsaved.json'), '{}');
  const lender = clone('s-3');
  const outside = path.join(tmp, 'other');
  g(tmp, 'clone', '-q', '--shared', lender, outside);
  fs.writeFileSync(path.join(outside, 'a.txt'), 'edited');
  const bareLender = clone('s-4');
  g(tmp, 'clone', '-q', '--shared', '--bare', bareLender, path.join(job, 'b.git'));
  const linked = clone('s-5');
  fs.symlinkSync('../s-5', path.join(job, 'rt', 'link'));
  const hidden = clone('s-6');
  g(hidden, 'update-index', '--skip-worktree', 'a.txt');
  fs.writeFileSync(path.join(hidden, 'a.txt'), 'edited');
  const assumed = clone('s-7');
  g(assumed, 'update-index', '--assume-unchanged', 'a.txt');
  fs.writeFileSync(path.join(assumed, 'a.txt'), 'edited');
  const submodule = clone('s-8');
  fs.mkdirSync(path.join(submodule, '.git', 'modules', 'sm'), { recursive: true });
  const github = clone('s-9');
  g(github, 'remote', 'set-url', 'origin', 'https://example.invalid/x.git');
  g(github, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const plain = clone('s-0');
  // The real layout (Dec 30): a loose code export linking to its clone, which must not hold it.
  fs.mkdirSync(path.join(job, 's-0-code', 'data'), { recursive: true });
  fs.symlinkSync('../../s-0', path.join(job, 's-0-code', 'data', 'review-texts'));
  const all = [ignored, nested, lender, bareLender, linked, hidden, assumed, submodule, github];
  age(25);
  assert.equal(reap().removed, 1);
  assert.equal(fs.existsSync(plain), false, 'the one with nothing special goes');
  assert.deepEqual(all.filter((p) => !fs.existsSync(p)), []);
});

test('BRO-10302 stale tmp: a folder with ignored output, hidden edits or a stash keeps the 7-day rule', () => {
  const { g, job, clone, age, reap } = jobScratch();
  const c = clone('s-1');
  const kept = (why) => { age(25); assert.equal(reap().removed, 0, why); assert.equal(fs.existsSync(c), true, why); };
  fs.appendFileSync(path.join(c, '.git', 'info', 'exclude'), 'results.json\n');
  fs.writeFileSync(path.join(c, 'results.json'), '{}');
  kept('ignored output');
  fs.rmSync(path.join(c, 'results.json'));
  g(c, 'update-index', '--skip-worktree', 'a.txt');
  kept('hidden edits');
  g(c, 'update-index', '--no-skip-worktree', 'a.txt');
  g(c, 'config', 'user.name', 't'); g(c, 'config', 'user.email', 't@t');
  fs.writeFileSync(path.join(c, 'a.txt'), 'edited');
  g(c, 'stash');
  kept('stash');
  g(c, 'stash', 'drop');
  age(25);
  assert.equal(reap().removed, 1, 'nothing left to lose');
  assert.equal(fs.existsSync(job), false);
});

test('BRO-10302 stale tmp: a whole clone is kept while a clone elsewhere borrows its objects', () => {
  const { g, tmp, clone, age, reap } = jobScratch();
  const lender = clone('lender', tmp);
  const other = path.join(tmp, 'other');
  g(tmp, 'clone', '-q', '--shared', lender, other);
  fs.writeFileSync(path.join(other, 'a.txt'), 'edited');
  age(25);
  assert.equal(reap().kept['another clone borrows its objects'], 1);
  assert.equal(fs.existsSync(lender), true);
});

test('BRO-10302 stale tmp: one checkout with local work keeps itself, not its clean siblings', () => {
  const { g, job, clone, age, reap } = jobScratch();
  const dirty = clone('rt');
  fs.writeFileSync(path.join(dirty, 'a.txt'), 'edited');
  const clean = clone('s-1');
  const commit = clone('s-2');
  g(commit, 'config', 'user.name', 't'); g(commit, 'config', 'user.email', 't@t');
  g(commit, 'commit', '-q', '--allow-empty', '-m', 'only here');
  const lender = clone('s-3');
  const borrower = path.join(job, 'z-borrows');
  g(job, 'clone', '-q', '--shared', lender, borrower);
  fs.writeFileSync(path.join(borrower, 'a.txt'), 'edited');
  fs.writeFileSync(path.join(job, 'plan.json'), '{}');
  age(25);
  assert.equal(reap({ dryRun: true }).removed, 1);
  assert.equal(fs.existsSync(clean), true, 'dry run deletes nothing');
  assert.equal(reap().removed, 1);
  assert.deepEqual([clean, dirty, commit, lender, borrower, path.join(job, 'plan.json')].map((p) => fs.existsSync(p)),
    [false, true, true, true, true, true]);
});

test('BRO-10302 stale tmp: a commit counts as pushed only when the source has it on its own network remote', () => {
  const { g, source, clone } = jobScratch();
  const c = clone('s-1');
  assert.equal(S.pushedViaSource(c), true);
  const tagged = clone('s-3');
  g(tagged, 'config', 'user.name', 't'); g(tagged, 'config', 'user.email', 't@t');
  g(tagged, 'tag', '-a', 'notes', '-m', 'only here');
  assert.equal(S.pushedViaSource(tagged), false, 'annotated tag with its own notes');
  g(source, 'commit', '-q', '--allow-empty', '-m', 'unpushed in the source');
  const ahead = clone('s-2');
  assert.equal(S.pushedViaSource(ahead), false, 'source has it but never pushed it');
  g(source, 'tag', 'kept-here');
  assert.equal(S.pushedViaSource(clone('s-4')), true, 'a local-only tag the source itself keeps');
  assert.equal(S.pushedViaSource(clone('s-5'), path.dirname(source)), false, 'but not a source that is itself temporary');
  g(source, 'tag', '-d', 'kept-here');
  g(source, 'remote', 'add', 'local', '/somewhere/else');
  g(source, 'update-ref', 'refs/remotes/local/main', 'HEAD');
  assert.equal(S.pushedViaSource(ahead), false, 'known only to a path remote');
  g(source, 'remote', 'remove', 'origin');
  assert.equal(S.pushedViaSource(c), false, 'source with no network remote');
});
