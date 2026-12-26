#!/usr/bin/env node
'use strict';
/**
 * Pre-commit push rescue for push-review-texts (BRO-8664).
 *
 * push-review-texts used to call push-rescue.js only after 5 failed push
 * attempts. A failure BEFORE that (stage-review-texts.js exit 1, a guard
 * crash, a failed `git commit`) exited the step under bash -e with the run's
 * new review files still uncommitted, and they died with the runner:
 * opening-night lane run 46783799214 (the-dead-1904-off-broadway-2026,
 * 2026-12-01) lost a pagesonstages show file and 5 held _pending reviews when
 * staging hit "outside of your sparse-checkout definition".
 *
 * The action's EXIT trap runs this on any non-zero exit. It builds a commit
 * holding every NEW review/_pending file in the work tree (untracked, or
 * staged but not committed) on top of our local tip, using a throwaway index:
 * the real index, branch and work tree are never touched, and sparse-checkout
 * rules do not apply (blobs go in by `update-index --cacheinfo`). It then
 * hands that commit to push-rescue.js `rescue <base> <commit>`, which pushes it
 * to a push-rescue/* branch that replay-push-rescue.yml restores through the
 * ownership gate. Unpushed local commits ride along: the range starts at the
 * merge-base with origin/main.
 *
 * Local tip: HEAD, or, when the step died mid-rebase, the branch tip the
 * rebase started from (rebase-merge|rebase-apply/orig-head), whose commits a
 * half-replayed detached HEAD does not yet hold.
 * Base: merge-base(tip, origin/main), else origin/main itself; never a local
 * commit (replay fetches the base from origin). No origin/main: no rescue.
 *
 * Only ADDED files are rescued (push-rescue replays adds only). A new file
 * that is not valid JSON (conflict markers, truncation) is left out. Files
 * the opening-night lease enforce reverted are gone before this runs; the
 * replay's own push-review-texts run re-applies lease enforcement anyway.
 *
 * Fail-open: always exits 0 and never throws to the caller. The caller is
 * already failing; this must not mask or change its exit code.
 *
 * CLI: node scripts/lib/push-review-texts-precommit-rescue.js [repoDir]
 * PUSH_RESCUE_DISABLE=1 turns it off (same switch as push-rescue.js).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { isRecoverablePath, cliRescue } = require('./push-rescue.js');

/** Pure: which candidate paths go into the rescue commit. */
function selectRescueFiles(candidates, readFile) {
  const keep = [];
  const dropped = [];
  for (const p of [...new Set(candidates)].sort()) {
    if (!isRecoverablePath(p)) continue;
    let raw;
    try { raw = readFile(p); } catch { dropped.push({ path: p, why: 'unreadable' }); continue; }
    try {
      if (/^<{7}( |$)/m.test(raw)) throw new Error('conflict markers');
      JSON.parse(raw);
      keep.push(p);
    } catch { dropped.push({ path: p, why: 'not valid JSON' }); }
  }
  return { keep, dropped };
}

function makeGit(repoDir) {
  const git = (args, env) => execFileSync('git', args, {
    cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28, env: env || process.env,
  });
  const tryGit = (args) => { try { return git(args).trim(); } catch { return ''; } };
  return { git, tryGit };
}

/** The local tip holding our commits: rebase orig-head mid-rebase, else HEAD. */
function localTip(repoDir) {
  const { git, tryGit } = makeGit(repoDir);
  for (const d of ['rebase-merge', 'rebase-apply']) {
    const f = path.resolve(repoDir, tryGit(['rev-parse', '--git-path', `${d}/orig-head`]) || `.git/${d}/orig-head`);
    if (fs.existsSync(f)) {
      const sha = tryGit(['rev-parse', '--verify', `${fs.readFileSync(f, 'utf8').trim()}^{commit}`]);
      if (sha) return { tip: sha, midRebase: true };
    }
  }
  return { tip: git(['rev-parse', '--verify', 'HEAD^{commit}']).trim(), midRebase: false };
}

/**
 * Build the rescue commit. Returns { base, commit, files, dropped, midRebase };
 * commit is null when there is nothing to rescue (no new files, no unpushed
 * commits) or no pushed base exists.
 */
function buildRescueCommit(repoDir, { remoteBranch = 'origin/main' } = {}) {
  const { git, tryGit } = makeGit(repoDir);
  const local = localTip(repoDir);
  const { midRebase } = local;
  const remote = tryGit(['rev-parse', '--verify', `${remoteBranch}^{commit}`]);
  const mergeBase = remote && tryGit(['merge-base', local.tip, remote]);
  // No merge-base (shallow clone cut below the fork): carrying the local tree
  // over origin/main would replay as "adds" every file main has since deleted
  // or drained. Build on origin/main itself, so the range is just the new files.
  const tip = mergeBase ? local.tip : remote;
  const base = mergeBase || remote;
  // New paths: untracked content files, plus new files staged in the real
  // index but never committed (a failure between stage and commit).
  const untracked = git(['ls-files', '-z', '--others', '--exclude-standard']).split('\0').filter(Boolean);
  // --no-renames: a staged rename's destination must show up as an add (push-rescue.js uses the same contract).
  const stagedNew = tryGit(['diff', '--cached', '--name-only', '-z', '--no-renames', '--diff-filter=A', 'HEAD']).split('\0').filter(Boolean);
  // A path the tip already holds is already in the rescue range at its committed
  // content. Never overlay it: mid-rebase, the work tree holds an OLDER commit's
  // version (commit A's stub while orig-head has commit B's enriched copy).
  const inTip = new Set();
  const cand = [...new Set([...untracked, ...stagedNew])];
  for (let i = 0; i < cand.length; i += 500) {
    tryGit(['ls-tree', '-r', '--name-only', '-z', tip, '--', ...cand.slice(i, i + 500)]).split('\0').filter(Boolean).forEach((p) => inTip.add(p));
  }
  const { keep, dropped } = selectRescueFiles(cand.filter((p) => !inTip.has(p)), (p) => fs.readFileSync(path.join(repoDir, p), 'utf8'));
  const out = { base, commit: null, files: keep, dropped, midRebase, reason: '' };
  if (!base) return { ...out, reason: `no ${remoteBranch} to rescue against` };
  if (keep.length === 0) return base === tip ? { ...out, reason: 'no new review files and no unpushed commits' } : { ...out, commit: tip };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'precommit-rescue-'));
  try {
    // Per-spawn env only: GIT_INDEX_FILE must never leak into push-rescue's own git calls.
    const env = {
      ...process.env,
      GIT_INDEX_FILE: path.join(tmpDir, 'index'),
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'GitHub Action',
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'action@github.com',
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'GitHub Action',
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'action@github.com',
    };
    git(['read-tree', tip], env);
    for (const p of keep) {
      const sha = git(['hash-object', '-w', '--', p]).trim();
      git(['update-index', '--add', '--cacheinfo', `100644,${sha},${p}`], env);
    }
    const tree = git(['write-tree'], env).trim();
    const commit = git(['commit-tree', tree, '-p', tip, '-m',
      `push-rescue: uncommitted review files from a failed push-review-texts step (BRO-8664)\n\n${keep.length} new file(s)`], env).trim();
    return { ...out, commit };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function main(repoDir) {
  if (process.env.PUSH_RESCUE_DISABLE === '1') return;
  try {
    const r = buildRescueCommit(repoDir);
    for (const d of r.dropped) console.log(`::warning::precommit-rescue: left out ${d.path} (${d.why})`);
    if (!r.commit) { console.log(`precommit-rescue: nothing to rescue (${r.reason})`); return; }
    console.log(`precommit-rescue: ${r.files.length} uncommitted new review file(s) in rescue commit ${r.commit.slice(0, 12)}, base ${r.base.slice(0, 12)}${r.midRebase ? ', tip from the interrupted rebase' : ''}`);
    process.chdir(repoDir); // cliRescue runs git in process.cwd()
    cliRescue([r.base, r.commit], { what: 'push-review-texts step failed before pushing' });
  } catch (e) {
    console.log(`::warning::precommit-rescue: could not rescue uncommitted review files: ${String(e && e.message || e).replace(/\n/g, ' ').slice(0, 400)}`);
  }
}

module.exports = { selectRescueFiles, buildRescueCommit, localTip, main };

if (require.main === module) {
  main(path.resolve(process.argv[2] || process.cwd()));
  process.exitCode = 0;
}
