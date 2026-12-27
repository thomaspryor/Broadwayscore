#!/usr/bin/env node
'use strict';
/**
 * worktree-clone-dedupe.js (BRO-9654): make a worktree's tracked public/ and
 * data/ files APFS clones of the main checkout's identical copies, so N full
 * worktrees stop holding N private copies of ~1.8 GiB of the same bytes.
 *
 * Why nothing can be lost: a file is replaced only by a clone whose bytes were
 * compared equal to the file it replaces, right before an atomic rename, and
 * only after a re-stat shows the file did not change while we compared. Mode
 * and mtime are carried over. Modified, untracked, ignored and symlinked paths
 * are never touched (candidates come from `git ls-files -s` where the
 * worktree's index blob equals main's, minus anything `git status` reports).
 *
 * Who may be deduped (--gc mode, run hourly under the GC lock by
 * gc-merged-worktrees.sh): a registered worktree that is not the main
 * checkout, not `git worktree lock`ed, has no live job lease, no process with
 * its cwd inside it, and no file touched for --idle-min minutes. Fresh
 * worktrees (--path mode, called right after `git worktree add` by the
 * provisioner) skip the idle test: nothing has started in them yet.
 *
 * A state file in the worktree's git dir records the inode pair of every clone
 * made, so hourly reruns only stat files instead of re-reading them.
 *
 * Usage:
 *   node scripts/lib/worktree-clone-dedupe.js --path=<worktree> [--main=<checkout>] [--idle-min=60] [--dry-run]
 *   node scripts/lib/worktree-clone-dedupe.js --gc --main=<checkout> [--idle-min=60] [--budget-min=N] [--dry-run]
 * Both CLI modes apply the liveness gates; the provisioner calls dedupeWorktree()
 * directly with a deadline, before the job starts.
 * Prints one JSON line per worktree. Exit 0 = ran (even if nothing to do),
 * 2 = usage error, 3 = platform cannot clone (not darwin).
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const DEFAULT_DIRS = ['public', 'data'];
const STATE_FILE = 'bsc-clone-dedupe.json';
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

function git(cwd, args) {
  // GIT_OPTIONAL_LOCKS=0: `git status` must never take index.lock in the main
  // checkout (or a worktree) and make a live session's commit fail.
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'buffer', maxBuffer: GIT_MAX_BUFFER, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
}

/** Parse `git ls-files -s -z` output into Map(path -> {mode, blob}). Stage>0 (conflict) entries are dropped. */
function parseLsFilesStage(buf) {
  const out = new Map();
  for (const rec of buf.toString('utf8').split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [mode, blob, stage] = rec.slice(0, tab).split(' ');
    if (stage !== '0') continue;
    out.set(rec.slice(tab + 1), { mode, blob });
  }
  return out;
}

/** Paths `git status --porcelain -z` reports in any state (modified, staged, untracked, renamed: both sides). */
function parseStatusPaths(buf) {
  const out = new Set();
  const recs = buf.toString('utf8').split('\0');
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i];
    if (rec.length < 4) continue;
    out.add(rec.slice(3));
    if (rec[0] === 'R' || rec[0] === 'C') { i++; if (recs[i]) out.add(recs[i]); }
  }
  return out;
}

/**
 * Pure: which paths are worth trying. Regular (100644/100755) files tracked in
 * both with the same blob, not dirty in either checkout.
 */
function selectCandidates(wtIndex, mainIndex, dirtyWt, dirtyMain) {
  const out = [];
  for (const [p, e] of wtIndex) {
    if (e.mode !== '100644' && e.mode !== '100755') continue;
    const m = mainIndex.get(p);
    if (!m || m.blob !== e.blob || m.mode !== e.mode) continue;
    if (dirtyWt.has(p) || dirtyMain.has(p)) continue;
    out.push(p);
  }
  return out;
}

/**
 * Pure: may this worktree be deduped in --gc mode? Deny by default: any
 * unknown signal keeps it untouched.
 */
function decideDedupe({ isMain, isLocked, hasLiveLease, cwdPin, idle, openFiles = false }) {
  if (isMain) return { ok: false, reason: 'main checkout' };
  if (isLocked) return { ok: false, reason: 'locked' };
  if (hasLiveLease !== false) return { ok: false, reason: 'live or unreadable job lease' };
  if (cwdPin !== 'none') return { ok: false, reason: `cwd pin (${cwdPin || 'unknown'})` };
  if (idle !== true) return { ok: false, reason: 'touched recently or idle check failed' };
  if (openFiles !== false) return { ok: false, reason: openFiles ? 'a process has a file open in it' : 'open-file check failed' };
  return { ok: true, reason: 'idle, unlocked, unleased, unpinned' };
}

// Reused across calls: allocating two 1 MiB buffers per file made garbage
// collection ~20% of a 58k-file run (profiled 2026-12-22).
const CHUNK = 1 << 20;
const BUF_A = Buffer.allocUnsafe(CHUNK);
const BUF_B = Buffer.allocUnsafe(CHUNK);
function filesEqual(a, b, size) {
  if (size === 0) return true;
  const fa = fs.openSync(a, 'r');
  let fb = null;
  try {
    fb = fs.openSync(b, 'r');
    const ba = BUF_A;
    const bb = BUF_B;
    let pos = 0;
    while (pos < size) {
      const na = fs.readSync(fa, ba, 0, CHUNK, pos);
      const nb = fs.readSync(fb, bb, 0, CHUNK, pos);
      if (na !== nb || na === 0) return false;
      if (ba.compare(bb, 0, nb, 0, na) !== 0) return false;
      pos += na;
    }
    return true;
  } finally {
    fs.closeSync(fa);
    if (fb !== null) fs.closeSync(fb);
  }
}

function sameStat(a, b) {
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function gitDirOf(wt) {
  return git(wt, ['rev-parse', '--absolute-git-dir']).toString('utf8').trim();
}

function readState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && typeof s.files === 'object' && s.files ? s : { files: {} };
  } catch { return { files: {} }; }
}

/**
 * Stat-only first look at one candidate. Returns { r, ws, ms } where r is
 * 'todo' (worth cloning) | 'already' | 'differs' | 'skipped' | 'missing' (slim checkout).
 */
function precheck(wtFile, mainFile, prior) {
  let ws; let ms;
  try { ws = fs.lstatSync(wtFile); ms = fs.lstatSync(mainFile); } catch { return { r: 'missing' }; }
  if (!ws.isFile() || !ms.isFile() || ws.dev !== ms.dev) return { r: 'skipped' };
  if (ws.size !== ms.size) return { r: 'differs' };
  // Inode AND ctime: an in-place rewrite keeps the inode but gives the file
  // private blocks; its ctime moves, so it gets re-cloned.
  if (prior && prior[0] === ws.ino && prior[1] === ms.ino && prior[2] === ws.ctimeMs && prior[3] === ms.ctimeMs) return { r: 'already', ws, ms };
  if (ws.ino === ms.ino) return { r: 'already', ws, ms }; // hard link: already shared
  return { r: 'todo', ws, ms };
}

/**
 * Swap wtFile for tmp (a fresh clone of main's copy) only if the bytes are
 * equal and wtFile did not change while we compared. Returns 'cloned' |
 * 'differs' | 'skipped'. tmp is always gone afterwards.
 */
function finishClone(tmp, wtFile, ws) {
  try {
    const ts = fs.lstatSync(tmp);
    if (!ts.isFile() || ts.size !== ws.size || !filesEqual(tmp, wtFile, ws.size)) { fs.rmSync(tmp, { force: true }); return 'differs'; }
    fs.chmodSync(tmp, ws.mode & 0o7777);
    fs.utimesSync(tmp, ws.atimeMs / 1000, ws.mtimeMs / 1000);
    // Last guard: the worktree file must not have changed while we compared.
    const again = fs.lstatSync(wtFile);
    if (!sameStat(again, ws)) { fs.rmSync(tmp, { force: true }); return 'skipped'; }
    fs.renameSync(tmp, wtFile);
    return 'cloned';
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    return 'skipped';
  }
}

/** One file end to end (tests, small callers). cloneFn(src, dst) makes dst a clone of src. */
function cloneOne(wtFile, mainFile, prior, { dryRun, cloneFn, tmpDir }) {
  const { r, ws } = precheck(wtFile, mainFile, prior);
  if (r !== 'todo') return r;
  // Dry run is an estimate (same size, same git blob): no byte reads, so the
  // GC's --dry-run stays fast. The real path always compares bytes.
  if (dryRun) return 'cloned';
  // Temp clone lives in the worktree's git dir (same filesystem, so rename is
  // atomic; invisible to git status/add if a timeout kills us mid-copy).
  const tmp = path.join(tmpDir || path.dirname(wtFile), `clone-${process.pid}`);
  try { cloneFn(mainFile, tmp); } catch { try { fs.rmSync(tmp, { force: true }); } catch { /* */ } return 'skipped'; }
  return finishClone(tmp, wtFile, ws);
}

// Node cannot clone on macOS: COPYFILE_FICLONE silently makes a full copy and
// FICLONE_FORCE is ENOSYS (measured 2026-12-22, node 25). So clone with
// `cp -c`, batched per source directory: one spawn per BATCH files instead of
// one per file (a per-file spawn made a fresh worktree take ~100 s).
const BATCH = 1024;
function cpCloneBatch(srcs, dstDir) {
  execFileSync('/bin/cp', ['-c', ...srcs, `${dstDir}/`], { stdio: 'ignore', timeout: 120000 });
}

/** Dedupe one worktree against main. No liveness checks here: callers decide. */
function dedupeWorktree(wt, main, { dirs = DEFAULT_DIRS, dryRun = false, cloneFn, cloneBatchFn = cpCloneBatch, deadlineMs = Infinity, checkpointEvery = 2000 } = {}) {
  const batchFn = cloneFn ? (srcs, dir) => { for (const src of srcs) cloneFn(src, path.join(dir, path.basename(src))); } : cloneBatchFn;
  const t0 = Date.now();
  const wtReal = fs.realpathSync(wt);
  const mainReal = fs.realpathSync(main);
  if (wtReal === mainReal) return { path: wt, skipped: 'main checkout' };
  if (fs.statSync(wtReal).dev !== fs.statSync(mainReal).dev) return { path: wt, skipped: 'different filesystem' };
  const wtIndex = parseLsFilesStage(git(wtReal, ['ls-files', '-s', '-z', '--', ...dirs]));
  const mainIndex = parseLsFilesStage(git(mainReal, ['ls-files', '-s', '-z', '--', ...dirs]));
  const dirtyWt = parseStatusPaths(git(wtReal, ['status', '--porcelain', '-z', '--untracked-files=no', '--', ...dirs]));
  const dirtyMain = parseStatusPaths(git(mainReal, ['status', '--porcelain', '-z', '--untracked-files=no', '--', ...dirs]));
  const candidates = selectCandidates(wtIndex, mainIndex, dirtyWt, dirtyMain);
  const gitDir = gitDirOf(wtReal);
  const stateFile = path.join(gitDir, STATE_FILE);
  const tmpRoot = path.join(gitDir, 'bsc-clone-tmp');
  const tmpDir = path.join(tmpRoot, String(process.pid));
  let release = () => {};
  if (!dryRun) {
    // One run per worktree at a time (GC, provisioner, a manual run).
    release = acquireWorktreeLock(gitDir);
    if (!release) return { path: wt, skipped: 'another clone-dedupe run holds this worktree' };
    sweepDeadTemp(tmpRoot);
    fs.mkdirSync(tmpDir, { recursive: true });
  }
  try {
  const state = readState(stateFile);
  const next = {};
  const writeState = () => {
    // Keep entries not yet revisited, so a deadline-cut run loses no progress.
    const files = { ...state.files, ...next };
    const tmp = `${stateFile}.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), main: mainReal, files }));
    fs.renameSync(tmp, stateFile);
  };
  let stoppedEarly = false;
  let sinceCheckpoint = 0;
  const counts = { cloned: 0, already: 0, differs: 0, skipped: 0, missing: 0 };
  let clonedBytes = 0;
  // Pass 1, stat only: what is left to do, grouped by directory so basenames
  // inside one batch never collide.
  const todoByDir = new Map();
  for (const rel of candidates) {
    const wf = path.join(wtReal, rel);
    const mf = path.join(mainReal, rel);
    const pc = precheck(wf, mf, state.files[rel]);
    if (pc.r === 'todo') {
      const d = path.dirname(rel);
      if (!todoByDir.has(d)) todoByDir.set(d, []);
      todoByDir.get(d).push({ rel, wf, mf, ws: pc.ws, ms: pc.ms });
      continue;
    }
    counts[pc.r]++;
    if (pc.r === 'already') next[rel] = [pc.ws.ino, pc.ms.ino, pc.ws.ctimeMs, pc.ms.ctimeMs];
  }
  // Pass 2: clone in batches, verify bytes per file, rename.
  let batchNo = 0;
  outer: for (const items of todoByDir.values()) {
    for (let i = 0; i < items.length; i += BATCH) {
      const chunk = items.slice(i, i + BATCH);
      if (Date.now() >= deadlineMs) { stoppedEarly = true; break outer; }
      if (dryRun) { counts.cloned += chunk.length; for (const it of chunk) clonedBytes += it.ws.size; continue; }
      const batchDir = path.join(tmpDir, `b${batchNo++}`);
      fs.mkdirSync(batchDir);
      try { batchFn(chunk.map((it) => it.mf), batchDir); } catch { /* whatever was not made counts as skipped */ }
      for (const it of chunk) {
        if (Date.now() >= deadlineMs) { stoppedEarly = true; break; }
        const tmp = path.join(batchDir, path.basename(it.rel));
        const r = fs.existsSync(tmp) ? finishClone(tmp, it.wf, it.ws) : 'skipped';
        counts[r]++;
        if (r !== 'cloned') continue;
        clonedBytes += it.ws.size;
        // Main's stat from BEFORE the clone: if main's file was replaced
        // meanwhile, the next run sees a different inode and re-clones.
        try { const w = fs.lstatSync(it.wf); next[it.rel] = [w.ino, it.ms.ino, w.ctimeMs, it.ms.ctimeMs]; } catch { /* rechecked next run */ }
        if (++sinceCheckpoint >= checkpointEvery) { writeState(); sinceCheckpoint = 0; }
      }
      fs.rmSync(batchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      if (stoppedEarly) break outer;
    }
  }
  if (!dryRun) {
    if (stoppedEarly) writeState();
    else { // full pass: drop entries for paths no longer candidates
      const tmp = `${stateFile}.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), main: mainReal, files: next }));
      fs.renameSync(tmp, stateFile);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    try { fs.rmdirSync(tmpRoot); } catch { /* another run's dir, or not empty */ }
    // Inodes changed, so refresh git's stat cache once now instead of on the
    // session's next `git status`. Content is identical: no entry changes.
    if (counts.cloned > 0 && !fs.existsSync(path.join(gitDir, 'index.lock'))) {
      try { git(wtReal, ['update-index', '-q', '--refresh']); } catch { /* status refreshes it later */ }
    }
  }
  return { path: wt, candidates: candidates.length, ...counts, clonedMiB: Math.round(clonedBytes / 1048576), dryRun, stoppedEarly, ms: Date.now() - t0 };
  } finally { release(); }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** mkdir lock in the worktree's git dir; a dead holder's lock is taken over. Returns a release fn or null. */
function acquireWorktreeLock(gitDir) {
  const dir = path.join(gitDir, 'bsc-clone-dedupe.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'pid'), String(process.pid));
      return () => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') return null;
      let holder = NaN;
      try { holder = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8').trim()); } catch { /* being written */ }
      if (pidAlive(holder) || Number.isNaN(holder)) return null;
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { return null; }
    }
  }
  return null;
}

/** Remove temp dirs of runs whose pid is gone (a timeout or kill mid-copy). */
function sweepDeadTemp(tmpRoot) {
  let names = [];
  try { names = fs.readdirSync(tmpRoot); } catch { return; }
  for (const n of names) {
    if (!/^\d+$/.test(n) || pidAlive(Number(n))) continue;
    try { fs.rmSync(path.join(tmpRoot, n), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* */ }
  }
}

/**
 * Does any process of ours hold a file open under wt? Cwd pins miss an editor
 * that opened a file from elsewhere; a write through such a descriptor after
 * the rename would land in the old, unlinked inode. null = could not tell.
 */
function hasOpenFilesUnder(wt) {
  try {
    const out = execFileSync('/usr/sbin/lsof', ['-w', '-F', 'n'], { encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER, timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] });
    const prefix = wt.endsWith(path.sep) ? wt : wt + path.sep;
    const alt = prefix.startsWith('/private/') ? prefix.slice('/private'.length) : `/private${prefix}`;
    return out.split('\n').some((l) => l[0] === 'n' && (l.startsWith(prefix, 1) || l.startsWith(alt, 1) || l.slice(1) === wt));
  } catch (e) {
    // lsof exits 1 with output when some processes could not be read.
    if (e && typeof e.stdout === 'string' && e.stdout.length > 0) {
      const prefix = wt + path.sep;
      return e.stdout.split('\n').some((l) => l[0] === 'n' && l.startsWith(prefix, 1));
    }
    return null;
  }
}

/** Newest-file check: true iff no file outside node_modules/Pods/.git changed in the last idleMin minutes. */
function isIdle(wt, idleMin) {
  try {
    const out = execFileSync('find', [wt, '(', '-path', '*/node_modules', '-o', '-path', '*/Pods', '-o', '-path', '*/.git', ')', '-prune', '-o',
      '-type', 'f', '-mmin', `-${idleMin}`, '-print', '-quit'], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim() === '';
  } catch { return null; }
}

/** Liveness gates for one worktree; returns decideDedupe() verdict. */
function gateWorktree(real, mainReal, isLocked, idleMin) {
  const { hasLiveLease } = require('./worktree-live-lease-check.js');
  const { cwdPinStatus } = require('./gc-worktree-liveness.js');
  const isMain = real === mainReal;
  // Only the repo's own session worktrees: temp fixtures and foreign checkouts are not ours.
  if (!isMain && !real.startsWith(path.join(mainReal, '.claude', 'worktrees') + path.sep)) return { ok: false, reason: 'outside .claude/worktrees' };
  let lease = null; let pin = 'unknown'; let idle = null; let openFiles = null;
  if (!isMain && !isLocked) {
    try { lease = hasLiveLease(real); } catch { lease = null; }
    if (lease === false) { try { pin = cwdPinStatus(real).pin; } catch { pin = 'unknown'; } }
    if (lease === false && pin === 'none') idle = isIdle(real, idleMin);
    if (idle === true) openFiles = hasOpenFilesUnder(real);
  }
  return decideDedupe({ isMain, isLocked, hasLiveLease: lease, cwdPin: pin, idle, openFiles });
}

function gcMode(main, { idleMin, dryRun, dirs, budgetMs = Infinity, onResult = () => {} }) {
  const start = Date.now();
  const { parseWorktreePorcelain } = require('./worktree-lock-parse.js');
  const mainReal = fs.realpathSync(main);
  const entries = parseWorktreePorcelain(git(mainReal, ['worktree', 'list', '--porcelain']).toString('utf8'));
  const results = [];
  // Streamed, so a timeout kill still leaves every finished worktree in the log.
  const emit = (r) => { results.push(r); onResult(r); };
  for (const e of entries) {
    const p = e.path;
    if (!p || !fs.existsSync(p)) continue;
    let real; try { real = fs.realpathSync(p); } catch { continue; }
    if (Date.now() - start >= budgetMs) { emit({ path: p, skipped: 'run budget spent; next run continues' }); continue; }
    const d = gateWorktree(real, mainReal, !!e.locked, idleMin);
    if (!d.ok) { emit({ path: p, skipped: d.reason }); continue; }
    try { emit(dedupeWorktree(real, mainReal, { dirs, dryRun, deadlineMs: start + budgetMs })); } catch (err) { emit({ path: p, error: String(err.message || err).slice(0, 200) }); }
  }
  return results;
}

function main(argv) {
  const get = (k) => { const a = argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : undefined; };
  const dryRun = argv.includes('--dry-run');
  const dirs = (get('dirs') || DEFAULT_DIRS.join(',')).split(',').filter(Boolean);
  if (process.platform !== 'darwin' && !process.env.BSC_CLONE_DEDUPE_ANY_OS) { console.error('clone dedupe needs APFS (darwin)'); return 3; }
  if (process.env.BSC_CLONE_DEDUPE_DISABLED === '1') { console.error('clone dedupe disabled (BSC_CLONE_DEDUPE_DISABLED=1)'); return 0; }
  if (argv.includes('--gc')) {
    const m = get('main');
    if (!m) { console.error('usage: --gc --main=<checkout>'); return 2; }
    const idleMin = Number(get('idle-min') || 60);
    if (!Number.isFinite(idleMin) || idleMin < 1) { console.error('--idle-min must be >= 1'); return 2; }
    const budgetMin = Number(get('budget-min') || 0);
    const budgetMs = budgetMin > 0 ? budgetMin * 60000 : Infinity;
    gcMode(m, { idleMin, dryRun, dirs, budgetMs, onResult: (r) => console.log(JSON.stringify(r)) });
    return 0;
  }
  const p = get('path');
  if (!p) { console.error('usage: --path=<worktree> [--main=<checkout>] [--dry-run] | --gc --main=<checkout>'); return 2; }
  let m = get('main');
  if (!m) {
    // Main checkout = first entry of `git worktree list`.
    m = git(p, ['worktree', 'list', '--porcelain']).toString('utf8').split('\n')[0].replace(/^worktree /, '');
  }
  // By hand, a worktree must pass the same gates as the hourly GC.
  const pReal = fs.realpathSync(p);
  const locked = require('./worktree-lock-parse.js').parseWorktreePorcelain(git(pReal, ['worktree', 'list', '--porcelain']).toString('utf8'))
    .some((e) => e.locked && fs.existsSync(e.path) && fs.realpathSync(e.path) === pReal);
  const d = gateWorktree(pReal, fs.realpathSync(m), locked, Number(get('idle-min') || 60));
  if (!d.ok) { console.log(JSON.stringify({ path: p, skipped: d.reason })); return 0; }
  console.log(JSON.stringify(dedupeWorktree(p, m, { dirs, dryRun })));
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

/** Best-effort hook for freshly added worktrees: never throws, bounded by budgetMs. */
function dedupeFreshWorktree(wt, main, { budgetMs = 45000, log = () => {} } = {}) {
  if (process.platform !== 'darwin' || process.env.BSC_CLONE_DEDUPE_DISABLED === '1') return null;
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) budgetMs = 45000;
  try {
    const r = dedupeWorktree(wt, main, { deadlineMs: Date.now() + budgetMs });
    log(`clone-dedupe: ${JSON.stringify(r)}`);
    return r;
  } catch (err) {
    log(`clone-dedupe skipped: ${String(err && err.message || err).slice(0, 200)}`);
    return null;
  }
}

module.exports = { parseLsFilesStage, parseStatusPaths, selectCandidates, decideDedupe, gateWorktree, hasOpenFilesUnder, acquireWorktreeLock, sweepDeadTemp, precheck, finishClone, cloneOne, dedupeWorktree, dedupeFreshWorktree, filesEqual, isIdle, gcMode, STATE_FILE };
