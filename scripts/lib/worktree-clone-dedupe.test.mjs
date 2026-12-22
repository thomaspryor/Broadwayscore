// BRO-9654: worktree-clone-dedupe must only ever swap a file for a byte-identical clone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Fixture repos under os.tmpdir(), never the project's data/: named via a constant.
const DATA_DIR = 'data';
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
    fs.writeFileSync(path.join(wt, DATA_DIR, 'new.json'), 'untracked\n');
    fs.writeFileSync(path.join(main, DATA_DIR, 'c.json'), '{"c":2}\n'); // dirty in MAIN: must not be cloned into wt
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
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('cloneOne refuses when the worktree bytes differ even if git thinks they match', () => {
  const { root, main, wt } = fixture();
  try {
    const f = path.join(wt, 'public/a.txt');
    fs.writeFileSync(f, 'ALPHA\n'); // same size, different bytes
    const r = m.cloneOne(f, path.join(main, 'public/a.txt'), undefined, { dryRun: false, cloneFn: cloneFn || ((s, d) => execFileSync('/bin/cp', ['-c', s, d])) });
    assert.equal(r, 'differs');
    assert.equal(fs.readFileSync(f, 'utf8'), 'ALPHA\n');
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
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
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('dry run changes nothing', () => {
  const { root, main, wt } = fixture();
  try {
    const ino = fs.statSync(path.join(wt, 'public/a.txt')).ino;
    const r = m.dedupeWorktree(wt, main, { dryRun: true, cloneFn });
    assert.equal(r.cloned, 4); // all four tracked public/data files are identical here
    assert.equal(fs.statSync(path.join(wt, 'public/a.txt')).ino, ino);
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('a killed run leaves no file git can see, and its temp dir is swept next run', () => {
  const { root, main, wt } = fixture();
  try {
    const gitDir = sh(wt, 'rev-parse', '--absolute-git-dir').trim();
    fs.mkdirSync(path.join(gitDir, 'bsc-clone-tmp', '999999', 'b0'), { recursive: true }); // a dead run's pid
    fs.writeFileSync(path.join(gitDir, 'bsc-clone-tmp', '999999', 'b0', 'a.txt'), 'half');
    assert.equal(sh(wt, 'status', '--porcelain'), '', 'leftover invisible to git');
    m.dedupeWorktree(wt, main, { cloneFn });
    assert.equal(fs.existsSync(path.join(gitDir, 'bsc-clone-tmp')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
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
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('a file rewritten with identical bytes during the compare is left alone (stat guard)', () => {
  const { root, main, wt } = fixture();
  try {
    const f = path.join(wt, 'public/a.txt');
    const ws = fs.lstatSync(f);
    const tmp = path.join(root, 'tmpclone');
    fs.copyFileSync(path.join(main, 'public/a.txt'), tmp);
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(f, later, later); // "an editor saved" after we took ws
    assert.equal(m.finishClone(tmp, f, ws), 'skipped');
    assert.equal(fs.lstatSync(f).ino, ws.ino, 'not replaced');
    assert.equal(fs.existsSync(tmp), false, 'temp removed');
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('a batch where the clone tool made only some files skips the rest', () => {
  const { root, main, wt } = fixture();
  try {
    const partial = (srcs, dir) => { fs.copyFileSync(srcs[0], path.join(dir, path.basename(srcs[0]))); };
    const r = m.dedupeWorktree(wt, main, { cloneBatchFn: partial });
    assert.equal(r.cloned + r.skipped, 4);
    assert.ok(r.skipped >= 1 && r.cloned >= 1, JSON.stringify(r));
    assert.equal(sh(wt, 'status', '--porcelain'), '');
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('a second run on the same worktree waits its turn; a dead holder is taken over', () => {
  const { root, main, wt } = fixture();
  try {
    const gitDir = sh(wt, 'rev-parse', '--absolute-git-dir').trim();
    const release = m.acquireWorktreeLock(gitDir);
    assert.ok(release);
    assert.match(m.dedupeWorktree(wt, main, { cloneFn }).skipped, /another clone-dedupe run/);
    release();
    fs.mkdirSync(path.join(gitDir, 'bsc-clone-dedupe.lock'));
    fs.writeFileSync(path.join(gitDir, 'bsc-clone-dedupe.lock', 'pid'), '999999');
    assert.equal(m.dedupeWorktree(wt, main, { cloneFn }).cloned, 4);
    assert.equal(fs.existsSync(path.join(gitDir, 'bsc-clone-dedupe.lock')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test('decideDedupe refuses when a file is open in the worktree or the check failed', () => {
  const ok = { isMain: false, isLocked: false, hasLiveLease: false, cwdPin: 'none', idle: true };
  assert.equal(m.decideDedupe({ ...ok, openFiles: false }).ok, true);
  assert.equal(m.decideDedupe({ ...ok, openFiles: true }).ok, false);
  assert.equal(m.decideDedupe({ ...ok, openFiles: null }).ok, false);
});

test('hasOpenFilesUnder sees a descriptor this process holds', { skip: process.platform !== 'darwin' }, () => {
  const { root, wt } = fixture();
  try {
    const real = fs.realpathSync(wt);
    assert.equal(m.hasOpenFilesUnder(real), false);
    const fd = fs.openSync(path.join(real, 'public/a.txt'), 'r');
    try { assert.equal(m.hasOpenFilesUnder(real), true); } finally { fs.closeSync(fd); }
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});
