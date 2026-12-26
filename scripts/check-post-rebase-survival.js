#!/usr/bin/env node
/**
 * Post-rebase file-survival check.
 *
 * Sprint 5 of Opera Auto-Discovery V2. The pre-mortem secondary scenario
 * was: parallel CI jobs racing on `git push` with rebase + auto-conflict
 * resolution silently discard one job's newly-added files. Pattern:
 *
 *   1. Job A commits 5 new review-text files for show X.
 *   2. Job B commits 5 new files for show Y at the same time.
 *   3. Job A pushes first.
 *   4. Job B's push fails (non-fast-forward), retries via rebase.
 *   5. Rebase auto-resolves a conflict by accepting remote (`-X theirs`
 *      semantics) and silently drops Job B's commit changes.
 *   6. Job B pushes — its `git status` is clean, but its new files are
 *      gone from HEAD. No error surfaces.
 *
 * This script is invoked AFTER `git pull --rebase` succeeds. It compares
 * the file set added in the local commit (before rebase) against the file
 * set still added in HEAD (after rebase). If any file went missing, exit
 * non-zero with the list — push-with-retry.sh treats that as a hard
 * failure and surfaces it to the workflow.
 *
 * Usage:
 *   node scripts/check-post-rebase-survival.js \
 *     --before-sha=<sha before rebase> \
 *     [--path-prefix=data/review-texts/]
 *
 * --before-sha is required; it's the local HEAD before rebase
 * (the commit that contains the files we expect to survive).
 *
 * --path-prefix optionally restricts the check to files under that prefix
 * (defaults to data/review-texts/ — the file class this guard primarily
 * protects).
 *
 * Exit codes:
 *   0 — all originally-added files still present in HEAD
 *   1 — at least one file went missing during rebase
 *   2 — invalid arguments / git failure
 */

'use strict';

const gitGuard = require('./lib/git-proc-guard.js'); // BRO-7458: network git timeouts kill orphaned helpers

const GIT_MAX_BUFFER = 256 * 1024 * 1024; // file lists from bulk pushes run to tens of thousands of paths

function arg(name) {
  const a = process.argv.slice(2).find((x) => x.startsWith(`--${name}=`));
  return a ? a.split('=').slice(1).join('=') : null;
}

function gitDiffAddedFiles(fromSha, toRef, pathPrefix) {
  // --no-renames (BRO-4273): with rename detection on, a NEW file paired with an
  // unrelated deletion in the same range (a _pending stub the concurrent run
  // promoted) shows as R, drops out of --diff-filter=A, and a clean rebase
  // is reported as a silent drop (poller run 36511035811).
  const args = ['diff', '--no-renames', '--name-only', '--diff-filter=A', `${fromSha}..${toRef}`];
  if (pathPrefix) args.push('--', pathPrefix);
  try {
    // 30s timeout — a hung git op in CI should fail the check, not stall the
    // workflow indefinitely (Claude P3 ship-check finding).
    // maxBuffer (BRO-8432): spawnSync's 1 MB default overflowed (ENOBUFS) on a 12,911-file lane-recordings push
    // (run 50350513268), which aborted a clean rebase as a failed survival check and lost the whole import.
    const out = gitGuard.runGitOrThrow(args, { encoding: 'utf8', timeout: 30_000, maxBuffer: GIT_MAX_BUFFER });
    return out.split('\n').map((s) => s.trim()).filter(Boolean);
  } catch (e) {
    console.error(`[post-rebase-check] git diff failed: ${e.message}`);
    process.exit(2);
  }
}

// Best-effort, never-throws git helper for diagnostics only.
function gitTry(args) {
  try {
    return gitGuard.runGitOrThrow(args, { encoding: 'utf8', timeout: 30_000, maxBuffer: GIT_MAX_BUFFER }).trim();
  } catch {
    return null;
  }
}

// Diagnose WHY a dropped file is missing, so the next real failure tells us
// whether it was a genuine data loss or a legitimate remote rename/promotion
// (e.g. a concurrent run moved a _pending/ file out of staging). Logging only —
// does NOT change the exit code. Instrument-then-fix: pin the mechanism before
// touching the shared resolution logic.
function classifyMissing(file, remoteRef) {
  // Does the remote currently track this exact path?
  if (remoteRef && gitTry(['cat-file', '-e', `${remoteRef}:${file}`]) !== null) {
    return 'PRESENT-ON-REMOTE (remote kept its own version; our copy lost during conflict resolution)';
  }
  // Did the remote DELETE/rename it relative to our pre-rebase base? Rename
  // detection (-M) tells us if the content moved to a new path on the remote.
  if (remoteRef) {
    const renames = gitTry([
      'diff', '--diff-filter=R', '--name-status', '-M90%',
      `${remoteRef}`, 'HEAD', '--', // limited; informational
    ]);
    if (renames && renames.includes(file)) {
      return 'RENAMED-ON-REMOTE (likely legitimate promotion/rename — not a data loss)';
    }
    return 'ABSENT-EVERYWHERE (genuine loss: not on remote under this path; verify it was not renamed)';
  }
  return 'UNKNOWN (no remote ref passed for diagnosis)';
}

(function main() {
  const beforeSha = arg('before-sha');
  if (!beforeSha) {
    console.error('Usage: node scripts/check-post-rebase-survival.js --before-sha=<sha> [--path-prefix=data/review-texts/]');
    process.exit(2);
  }
  // Default: no path filter — check every file added in the commit. Codex
  // P2 finding: hardcoding data/review-texts/ made dropped audit JSONs and
  // shows.json edits invisible. Callers can still pass a narrow prefix to
  // scope the check.
  const pathPrefix = arg('path-prefix') || '';
  // Optional: remote ref (e.g. origin/main) enables per-file drop diagnosis.
  const remoteRef = arg('remote-ref') || '';

  // Files added between beforeSha~1 and beforeSha (i.e. in our pre-rebase commit).
  const expected = new Set(gitDiffAddedFiles(`${beforeSha}~1`, beforeSha, pathPrefix));
  if (expected.size === 0) {
    console.log(`[post-rebase-check] no files added${pathPrefix ? ' under ' + pathPrefix : ''} — skipping check`);
    process.exit(0);
  }
  // Files added between beforeSha~1 and HEAD (post-rebase). Anything in
  // `expected` that's not in `actual` was silently dropped.
  const actual = new Set(gitDiffAddedFiles(`${beforeSha}~1`, 'HEAD', pathPrefix));
  const missing = [...expected].filter((f) => !actual.has(f));

  if (missing.length === 0) {
    console.log(`[post-rebase-check] OK — all ${expected.size} added files survived rebase`);
    process.exit(0);
  }

  console.error(`[post-rebase-check] FAILED — ${missing.length} of ${expected.size} files silently dropped during rebase:`);
  for (const f of missing) {
    console.error(`  - ${f}`);
    console.error(`      diagnosis: ${classifyMissing(f, remoteRef)}`);
  }
  console.error('');
  console.error('Likely cause: auto-conflict-resolution (-X theirs) discarded local additions.');
  console.error('If diagnosis says RENAMED/PRESENT-ON-REMOTE, the drop may be a legitimate concurrent');
  console.error('promotion (e.g. a _pending/ file moved out of staging) rather than data loss.');
  console.error('Inspect the merge in the workflow log and recover genuinely-lost files before push.');
  process.exit(1);
})();
