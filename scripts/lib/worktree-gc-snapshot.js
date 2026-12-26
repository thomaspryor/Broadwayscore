#!/usr/bin/env node
/**
 * BRO-8526: reclaim a LANDED, long-idle job worktree that still holds
 * uncommitted code edits, without losing them.
 *
 * gc-merged-worktrees.sh removes a merged worktree only when it is clean,
 * generated churn (is_safe_dirty) or session notes (worktree-gc-salvage.js).
 * Anything else logged "merged but worktree dirty; not forcing" forever:
 * on 2026-11-29 job-linear-BRO-7338 had sat 19 days that way (1.8GB) and four
 * more merged job worktrees (~8GB) were heading the same way while the disk
 * stayed under the 40GB headroom floor.
 *
 * This module snapshots the full working-tree state (tracked edits, staged
 * edits, untracked non-ignored files) into a commit on
 * refs/gc-snapshots/<worktree-name> whose parent is the worktree's HEAD, using
 * a TEMPORARY index (the worktree's own index is never written), verifies the
 * snapshot tree still matches the working tree, and only then lets the caller
 * `git worktree remove --force`. Recover with:
 *   git worktree add <dir> refs/gc-snapshots/<name>
 *
 * The caller has ALREADY established: job-* worktree, branch fully landed, not
 * locked, no live cwd, no live lease, ignored inputs disposable, idle >= the
 * retire threshold. This answers "can every dirty path be captured exactly?"
 *
 * CLI (exit 0 = eligible [and snapshotted unless --check-only], 1 = not):
 *   worktree-gc-snapshot.js --path=<worktree> [--check-only]
 *   worktree-gc-snapshot.js --path=<worktree> --verify-ref=<ref>   (pre-remove re-check)
 * One JSON line on stdout: {eligible, reason, files, bytes, ref, commit}.
 * Dry-run uses --check-only so the prediction matches the real run (BRO-2607).
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { hasOpenHandles } = require('./worktree-gc-salvage.js');

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const REF_PREFIX = 'refs/gc-snapshots/';

/** `git status --porcelain -z --untracked-files=all` -> [{xy, path}]. */
function parseStatusZ(raw) {
  const parts = String(raw).split('\0');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    const xy = p.slice(0, 2);
    out.push({ xy, path: p.slice(3) });
    if (/[RC]/.test(xy)) i++; // origin path field (index- or worktree-side rename/copy)
  }
  return out;
}

/**
 * Pure: can these status entries be captured exactly by a working-tree
 * snapshot? `sizeOf(path)` returns bytes for an untracked/modified file, or
 * null when it is not a regular file or symlink (a nested repo, a socket...).
 */
function classifyEntries(entries, sizeOf) {
  if (!entries.length) return { eligible: false, reason: 'clean (nothing to snapshot)' };
  let bytes = 0;
  for (const e of entries) {
    const [x, y] = e.xy;
    if (x === 'U' || y === 'U' || e.xy === 'AA' || e.xy === 'DD') return { eligible: false, reason: `merge conflict on ${e.path}` };
    // Staged AND further modified: the index version differs from the working
    // tree and a working-tree snapshot would drop it.
    if (x !== ' ' && x !== '?' && y !== ' ') return { eligible: false, reason: `staged and unstaged edits on ${e.path}` };
    if (e.path.endsWith('/')) return { eligible: false, reason: `nested repository or directory entry ${e.path}` };
    if (y === 'D' || (x === 'D' && y === ' ')) continue;
    const sz = sizeOf(e.path);
    if (sz == null) return { eligible: false, reason: `not a regular file: ${e.path}` };
    if (sz > MAX_FILE_BYTES) return { eligible: false, reason: `file over 20MB: ${e.path}` };
    bytes += sz;
    if (bytes > MAX_TOTAL_BYTES) return { eligible: false, reason: 'dirty files total over 200MB' };
  }
  return { eligible: true, reason: 'snapshot-able', files: entries.length, bytes };
}

/** Pure: `git ls-files -s -v -z` -> [{tag, blob, path}] for entries git
 *  status cannot see changes to (assume-unchanged = lowercase tag,
 *  skip-worktree = S). */
function hiddenFromStatus(lsFilesSV) {
  const out = [];
  for (const l of String(lsFilesSV).split('\0')) {
    const m = /^([a-zS]) \d+ ([0-9a-f]+) \d\t(.+)$/.exec(l);
    if (m) out.push({ tag: m[1], blob: m[2], path: m[3] });
  }
  return out;
}

/** Pure: which hidden entries could hide an edit? A skip-worktree file absent
 *  from disk is a sparse-checkout omission (every job worktree has ~37k): the
 *  snapshot keeps its index blob, nothing is lost. A hidden file that IS on
 *  disk is fine only when its content hashes to the index blob. */
function riskyHidden(hidden, { exists, hashOf }) {
  const present = hidden.filter((h) => !(h.tag === 'S' && !exists(h.path)));
  if (!present.length) return null;
  const hashes = hashOf(present.map((h) => h.path));
  const bad = present.find((h, i) => hashes[i] !== h.blob);
  return bad ? bad.path : null;
}

/** Pure: ref name for a worktree directory (git check-ref-format safe). */
function snapshotRef(worktreePath, now = new Date()) {
  const base = path.basename(worktreePath).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '') || 'worktree';
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  return `${REF_PREFIX}${base}-${stamp}`;
}

function git(wt, args, env) {
  const r = spawnSync('git', ['--no-optional-locks', '-C', wt, ...args], {
    encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', ...(env || {}) }, timeout: 120000, maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.error || '').toString().trim().slice(0, 200)}`);
  return r.stdout;
}

function hashPaths(wt, paths) {
  const r = spawnSync('git', ['-C', wt, 'hash-object', '--stdin-paths'], { input: paths.join('\n') + '\n', encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error('git hash-object failed');
  return r.stdout.trim().split('\n');
}

function statusOf(wt) {
  return git(wt, ['status', '--porcelain', '-z', '--untracked-files=all']);
}

/** Working-tree tree id, built in a throwaway copy of the worktree's index. */
function workingTree(wt) {
  const realIndex = path.resolve(wt, git(wt, ['rev-parse', '--git-path', 'index']).trim());
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-snapshot-'));
  const tmpIndex = path.join(tmpDir, 'index');
  try {
    if (fs.existsSync(realIndex)) fs.copyFileSync(realIndex, tmpIndex);
    const env = { GIT_INDEX_FILE: tmpIndex };
    git(wt, ['add', '-A', '--', '.'], env);
    return git(wt, ['write-tree'], env).trim();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function evaluate(wt, { openHandles = hasOpenHandles } = {}) {
  const risky = riskyHidden(hiddenFromStatus(git(wt, ['ls-files', '-s', '-v', '-z'])), {
    exists: (p) => { try { fs.lstatSync(path.join(wt, p)); return true; } catch { return false; } },
    hashOf: (paths) => hashPaths(wt, paths),
  });
  if (risky) return { raw: '', verdict: { eligible: false, reason: `assume-unchanged/skip-worktree path ${risky}` } };
  const raw = statusOf(wt);
  const entries = parseStatusZ(raw);
  const verdict = classifyEntries(entries, (p) => {
    try {
      const st = fs.lstatSync(path.join(wt, p));
      return st.isFile() || st.isSymbolicLink() ? st.size : null;
    } catch { return null; }
  });
  // Same guard the session-note salvage uses: a process holding a file open
  // could write after the snapshot (an editor, a stray build). Last check
  // because lsof +D is the slow one.
  if (verdict.eligible && openHandles(wt)) return { raw, verdict: { eligible: false, reason: 'a process has a file open in the worktree' } };
  return { raw, verdict };
}

/** Existing snapshot ref for this worktree whose tree is `tree` (a retry after
 *  a failed remove reuses it instead of piling up an hourly ref). */
function existingSnapshot(wt, tree) {
  const base = path.basename(snapshotRef(wt)).replace(/-\d{8}-\d{6}$/, '');
  const out = git(wt, ['for-each-ref', '--format=%(refname) %(objectname)', `${REF_PREFIX}${base}-[0-9]*`]);
  for (const line of out.split('\n').filter(Boolean)) {
    const [ref, commit] = line.split(' ');
    if (git(wt, ['rev-parse', `${commit}^{tree}`]).trim() === tree) return { ref, commit };
  }
  return null;
}

/** Does the working tree (status + content) still equal snapshot `ref`? The
 *  shell calls this right before `git worktree remove --force`. */
function verifyAgainst(wt, ref) {
  try {
    const raw = statusOf(wt);
    if (!parseStatusZ(raw).length) return { eligible: false, reason: 'worktree is clean now (nothing to force)' };
    const tree = workingTree(wt);
    const want = git(wt, ['rev-parse', '--verify', `${ref}^{tree}`]).trim();
    return tree === want ? { eligible: true, reason: 'unchanged since snapshot', ref } : { eligible: false, reason: 'worktree changed since snapshot', ref };
  } catch (e) { return { eligible: false, reason: String(e.message || e).slice(0, 200), ref }; }
}

function snapshot(wt, { checkOnly = false, now = new Date(), openHandles } = {}) {
  const { raw, verdict } = evaluate(wt, { openHandles });
  if (!verdict.eligible || checkOnly) return verdict;
  const head = git(wt, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  const tree = workingTree(wt);
  const prior = existingSnapshot(wt, tree);
  if (prior) {
    if (statusOf(wt) !== raw) return { eligible: false, reason: 'worktree changed during snapshot' };
    return { ...verdict, ...prior, reused: true };
  }
  const ref = snapshotRef(wt, now);
  const msg = `gc snapshot of ${path.basename(wt)} before worktree removal (BRO-8526)\n\n` +
    `Uncommitted state of a landed, idle job worktree. Parent = its HEAD.\n` +
    `Recover: git worktree add <dir> ${ref}\n`;
  const commit = git(wt, ['commit-tree', tree, '-p', head, '-m', msg], {
    GIT_AUTHOR_NAME: 'worktree-gc', GIT_AUTHOR_EMAIL: 'worktree-gc@localhost',
    GIT_COMMITTER_NAME: 'worktree-gc', GIT_COMMITTER_EMAIL: 'worktree-gc@localhost',
  }).trim();
  // Create-only (zero old value): never move an existing ref.
  git(wt, ['update-ref', ref, commit, '0000000000000000000000000000000000000000']);
  // Verify nothing changed while we captured it, and the ref holds it.
  if (statusOf(wt) !== raw || workingTree(wt) !== tree) {
    // Nothing is removed on this path, so the half-captured ref is dropped.
    git(wt, ['update-ref', '-d', ref, commit]);
    return { eligible: false, reason: 'worktree changed during snapshot' };
  }
  if (git(wt, ['rev-parse', '--verify', `${ref}^{tree}`]).trim() !== tree) {
    return { eligible: false, reason: 'snapshot ref does not hold the captured tree', ref, commit };
  }
  return { ...verdict, ref, commit };
}

module.exports = { parseStatusZ, classifyEntries, hiddenFromStatus, riskyHidden, snapshotRef, snapshot, verifyAgainst, REF_PREFIX, MAX_FILE_BYTES };

if (require.main === module) {
  const arg = (k) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };
  const wt = arg('path');
  let out;
  try {
    if (!wt || !fs.existsSync(wt)) throw new Error('--path=<worktree> required');
    const verifyRef = arg('verify-ref');
    out = verifyRef ? verifyAgainst(path.resolve(wt), verifyRef)
      : snapshot(path.resolve(wt), { checkOnly: process.argv.includes('--check-only') });
  } catch (e) {
    out = { eligible: false, reason: String(e.message || e).slice(0, 300) };
  }
  process.stdout.write(JSON.stringify(out) + '\n');
  process.exit(out.eligible ? 0 : 1);
}
