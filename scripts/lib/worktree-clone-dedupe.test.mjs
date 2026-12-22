// BRO-9654: worktree-clone-dedupe must only ever swap a file for a byte-identical clone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const m = require('./worktree-clone-dedupe.js');

// Off a Mac, `cp -c` does not exist: a plain copy stands in so the safety logic still runs.
const copyFn = (src, dst) => fs.copyFileSync(src, dst);
const cloneFn = process.platform === 'darwin' ? undefined : copyFn;

function sh(cwd, ...args) { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9654-'));
  const main = path.join(root, 'main');
  fs.mkdirSync(path.join(main, 'public'), { recursive: true });
  fs.mkdirSync(path.join(main, 'data'), { recursive: true });
  fs.writeFileSync(path.join(main, 'public/a.txt'), 'alpha\n');
  fs.writeFileSync(path.join(main, 'public/b.txt'), 'bravo\n');
  fs.writeFileSync(path.join(main, 'data/c.json'), '{"c":1}\n');
  fs.writeFileSync(path.join(main, 'data/run.sh'), '#!/bin/sh\n');
  fs.chmodSync(path.join(main, 'data/run.sh'), 0o755);
  fs.writeFileSync(path.join(main, 'other.txt'), 'outside\n');
  sh(main, 'init', '-q', '-b', 'main');
  sh(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.');
  sh(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  const wt = path.join(root, 'wt');
  sh(main, 'worktree', 'add', '-q', wt, '-b', 'feature');
  return { root, main, wt };
}

test('selectCandidates keeps only same-blob regular files clean in both checkouts', () => {
  const wt = new Map([['p/a', { mode: '100644', blob: 'x' }], ['p/b', { mode: '100644', blob: 'y' }], ['p/l', { mode: '120000', blob: 'z' }], ['p/d', { mode: '100644', blob: 'w' }], ['p/e', { mode: '100755', blob: 'v' }]]);
  const main = new Map([['p/a', { mode: '100644', blob: 'x' }], ['p/b', { mode: '100644', blob: 'OTHER' }], ['p/l', { mode: '120000', blob: 'z' }], ['p/d', { mode: '100644', blob: 'w' }], ['p/e', { mode: '100644', blob: 'v' }]]);
  assert.deepEqual(m.selectCandidates(wt, main, new Set(['p/d']), new Set()), ['p/a']);
});

test('decideDedupe denies by default on every unknown signal', () => {
  const ok = { isMain: false, isLocked: false, hasLiveLease: false, cwdPin: 'none', idle: true };
  assert.equal(m.decideDedupe(ok).ok, true);
  assert.equal(m.decideDedupe({ ...ok, isMain: true }).ok, false);
  assert.equal(m.decideDedupe({ ...ok, isLocked: true }).ok, false);
  assert.equal(m.decideDedupe({ ...ok, hasLiveLease: true }).ok, false);
  assert.equal(m.decideDedupe({ ...ok, hasLiveLease: null }).ok, false);
  assert.equal(m.decideDedupe({ ...ok, cwdPin: 'unknown' }).ok, false);
  assert.equal(m.decideDedupe({ ...ok, cwdPin: 'live-session' }).ok, false);
  assert.equal(m.decideDedupe({ ...ok, idle: null }).ok, false);
  assert.equal(m.decideDedupe({ ...ok, idle: false }).ok, false);
});

test('parseStatusPaths captures both sides of a rename', () => {
  const buf = Buffer.from(' M data/x\0R  public/new\0public/old\0?? data/u\0');
  assert.deepEqual([...m.parseStatusPaths(buf)].sort(), ['data/u', 'data/x', 'public/new', 'public/old']);
});

test('dedupe clones identical files, keeps mode+mtime, never touches modified, untracked or outside files', () => {
  const { root, main, wt } = fixture();
  try {
    const old = new Date('2026-01-02T03:04:05Z');
    fs.utimesSync(path.join(wt, 'public/a.txt'), old, old);
    fs.writeFileSync(path.join(wt, 'public/b.txt'), 'UNSAVED EDIT\n'); // modified in worktree
    fs.writeFileSync(path.join(wt, 'data/new.json'), 'untracked\n');
    fs.writeFileSync(path.join(main, 'data/c.json'), '{"c":2}\n'); // dirty in MAIN: must not be cloned into wt
    const inoBefore = fs.statSync(path.join(wt, 'public/a.txt')).ino;
    const r = m.dedupeWorktree(wt, main, { cloneFn });
    assert.equal(r.cloned, 2, JSON.stringify(r)); // a.txt + run.sh
    assert.equal(fs.readFileSync(path.join(wt, 'public/b.txt'), 'utf8'), 'UNSAVED EDIT\n');
    assert.equal(fs.readFileSync(path.join(wt, 'data/c.json'), 'utf8'), '{"c":1}\n');
    assert.equal(fs.readFileSync(path.join(wt, 'data/new.json'), 'utf8'), 'untracked\n');
    const a = fs.statSync(path.join(wt, 'public/a.txt'));
    assert.notEqual(a.ino, inoBefore, 'file replaced');
    assert.equal(a.mtimeMs, old.getTime(), 'mtime kept');
    assert.equal(fs.statSync(path.join(wt, 'data/run.sh')).mode & 0o777, 0o755, 'mode kept');
    assert.equal(fs.readFileSync(path.join(wt, 'public/a.txt'), 'utf8'), 'alpha\n');
    assert.equal(sh(wt, 'status', '--porcelain', '--untracked-files=no'), ' M public/b.txt\n');
    assert.deepEqual(fs.readdirSync(path.join(wt, 'public')).filter((f) => f.includes('bsc-clone')), [], 'no temp files left');
    const again = m.dedupeWorktree(wt, main, { cloneFn });
    assert.equal(again.cloned, 0);
    assert.equal(again.already, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('cloneOne refuses when the worktree bytes differ even if git thinks they match', () => {
  const { root, main, wt } = fixture();
  try {
    const f = path.join(wt, 'public/a.txt');
    fs.writeFileSync(f, 'ALPHA\n'); // same size, different bytes
    const r = m.cloneOne(f, path.join(main, 'public/a.txt'), undefined, { dryRun: false, cloneFn: cloneFn || ((s, d) => execFileSync('/bin/cp', ['-c', s, d])) });
    assert.equal(r, 'differs');
    assert.equal(fs.readFileSync(f, 'utf8'), 'ALPHA\n');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('symlinked worktree files are skipped', () => {
  const { root, main, wt } = fixture();
  try {
    const f = path.join(wt, 'public/a.txt');
    const target = path.join(root, 'elsewhere.txt');
    fs.writeFileSync(target, 'alpha\n');
    fs.rmSync(f); fs.symlinkSync(target, f);
    assert.equal(m.cloneOne(f, path.join(main, 'public/a.txt'), undefined, { dryRun: false, cloneFn: copyFn }), 'skipped');
    assert.ok(fs.lstatSync(f).isSymbolicLink());
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('dry run changes nothing', () => {
  const { root, main, wt } = fixture();
  try {
    const ino = fs.statSync(path.join(wt, 'public/a.txt')).ino;
    const r = m.dedupeWorktree(wt, main, { dryRun: true, cloneFn });
    assert.equal(r.cloned, 4); // all four tracked public/data files are identical here
    assert.equal(fs.statSync(path.join(wt, 'public/a.txt')).ino, ino);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a killed run leaves no file git can see, and its temp dir is swept next run', () => {
  const { root, main, wt } = fixture();
  try {
    const gitDir = sh(wt, 'rev-parse', '--absolute-git-dir').trim();
    fs.mkdirSync(path.join(gitDir, 'bsc-clone-tmp'), { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'bsc-clone-tmp', 'clone-999'), 'half');
    assert.equal(sh(wt, 'status', '--porcelain'), '', 'leftover invisible to git');
    m.dedupeWorktree(wt, main, { cloneFn });
    assert.equal(fs.existsSync(path.join(gitDir, 'bsc-clone-tmp')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a deadline-cut run keeps its progress and the next run finishes the rest', () => {
  const { root, main, wt } = fixture();
  try {
    let calls = 0;
    const counting = (s, d) => { calls++; (cloneFn || ((a, b) => execFileSync('/bin/cp', ['-c', a, b])))(s, d); };
    const first = m.dedupeWorktree(wt, main, { cloneFn: counting, deadlineMs: 0 });
    assert.equal(first.stoppedEarly, true);
    assert.equal(first.cloned, 0);
    const second = m.dedupeWorktree(wt, main, { cloneFn: counting, checkpointEvery: 1 });
    assert.equal(second.cloned, 4);
    const third = m.dedupeWorktree(wt, main, { cloneFn: counting });
    assert.equal(third.already, 4);
    assert.equal(calls, 4, 'no file cloned twice');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
