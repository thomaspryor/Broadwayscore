'use strict';
/**
 * unlanded-backup (BRO-7464): when a headless Mac job ends without landing, its commits exist only in the
 * Mac's worktree. The card note named a Mac path a cloud worker cannot open, so the work was redone while the
 * worktree sat under "Stuck pipeline items". 2026-11-27..12-27: 20 of 34 failed jobs left commits ahead of main.
 *
 * Pushes them to parked/<branch> through visual-approval's parkHeld (never lands, no workflow, never forced)
 * and returns one sentence for the card. Best effort: never throws, never blocks the caller for long.
 * Kill switch: HEADLESS_BACKUP_PUSH_OFF=1.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const JOB_WORKTREE_RE = /\/\.claude\/worktrees\/job-[^/]+\/?$/;
const STEP_TIMEOUT_MS = 60 * 1000; // per git/gitleaks call: bsc-reconcile waits for this

function gitRunner(timeout) {
  return (args, { cwd }) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();
}

/**
 * The repo is public and parkHeld skips the hooks, so every commit up to `sha` is checked here. Throws on a
 * finding, on a git-ignored file in ANY commit (private data force-added, even if deleted later: the push
 * publishes history), or when the scan did not provably read every commit: gitleaks exits 0 with
 * "0 commits scanned" when its own git call fails. An unscanned push is worse than a commit that stays on the
 * Mac. --remerge-diff adds what a merge commit changed by hand.
 */
function scanForSecrets(cwd, sha = 'HEAD', { extraPath = ':/opt/homebrew/bin:/usr/local/bin' } = {}) {
  const git = (args, input) => execFileSync('git', args, { cwd, encoding: 'utf8', input, timeout: STEP_TIMEOUT_MS, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  const range = `origin/main..${sha}`;
  let ignored = [];
  let commits;
  try {
    const touched = [...new Set(git(['log', '--remerge-diff', '--format=', '--name-only', '-z', range]).split('\0').map((f) => f.trim()).filter(Boolean))];
    if (touched.length) {
      const onMain = new Set(git(['ls-tree', '-r', '-z', '--name-only', 'origin/main']).split('\0')); // already public
      try { ignored = git(['check-ignore', '--no-index', '-z', '--stdin'], touched.join('\0')).split('\0').filter((f) => f && !onMain.has(f)); } catch (e) { if (e.status !== 1) throw e; } // 1 = none ignored
    }
    // gitleaks counts only commits that add text, so a commit that only deletes is not expected in its count.
    commits = git(['log', '--no-merges', '--format=%x00', '--numstat', range]).split('\0').filter((c) => /^[1-9]\d*\t/m.test(c)).length;
  } catch { throw new Error('the changes could not be read for a secret scan'); }
  if (ignored.length) throw new Error('a commit adds a git-ignored file');
  const config = path.join(cwd, '.gitleaks.toml');
  const r = spawnSync('gitleaks', ['git', '--no-banner', '--no-color', '--redact', `--log-opts=--remerge-diff ${range}`, ...(fs.existsSync(config) ? ['--config', config] : []), '.'],
    { cwd, encoding: 'utf8', timeout: STEP_TIMEOUT_MS, env: { ...process.env, PATH: `${process.env.PATH || ''}${extraPath}` } }); // launchd's PATH has no Homebrew
  if (r.error && r.error.code === 'ENOENT') throw new Error('gitleaks is not installed');
  const log = `${r.stdout || ''}${r.stderr || ''}`;
  const scanned = Number((/(\d+) commits scanned/.exec(log) || [])[1] || 0);
  if (r.status !== 0) throw new Error('the secret scan did not pass');
  if (/\bERR\b|stderr is not empty/.test(log) || scanned < commits) throw new Error(`the secret scan read ${scanned} of ${commits} commits`);
}

function alreadyLanded(cwd, branch) {
  const hud = require('./headless-unlanded-detection.js');
  try { return hud.branchLandedDespiteRebase({ repo: cwd, branch, tips: hud.recentLandingTips(cwd) }).landed === true; } catch { return false; }
}

/**
 * @param {string|null} cwd the ended job's worktree
 * @returns {{saved:boolean, already:boolean, ref:string|null, note:string}} note is '' when there is nothing to
 *   say; already = origin had this exact commit before the call
 */
function saveUnlandedWork(cwd, { run = gitRunner(STEP_TIMEOUT_MS), scan = scanForSecrets, landed = alreadyLanded, env = process.env } = {}) {
  const nothing = { saved: false, already: false, ref: null, note: '' };
  if (env.HEADLESS_BACKUP_PUSH_OFF === '1' || !cwd || !JOB_WORKTREE_RE.test(cwd) || !fs.existsSync(cwd)) return nothing;
  let count;
  let branch;
  let sha;
  let dirty = '';
  const ahead = () => Number(run(['rev-list', '--count', '--no-merges', `origin/main..${sha}`], { cwd }));
  try {
    branch = run(['branch', '--show-current'], { cwd });
    sha = run(['rev-parse', 'HEAD'], { cwd }); // scan and push this commit, whatever a resumed session adds meanwhile
    if (!branch || !ahead()) return nothing;
    // A job killed right after its landing must not be called unlanded. Offline: judge by the copy we have.
    try { run(['fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'], { cwd }); } catch { /* push will say why */ }
    count = ahead();
    if (!count || landed(cwd, branch)) return nothing;
    if (run(['status', '--porcelain'], { cwd })) dirty = ' Uncommitted files in that worktree are not included.';
  } catch { return nothing; }
  const commits = `${count} unlanded commit${count === 1 ? '' : 's'}`;
  let reason;
  try {
    let already = false;
    try { already = run(['ls-remote', 'origin', `refs/heads/parked/${branch}`], { cwd }).startsWith(sha); } catch { /* the push below decides */ }
    scan(cwd, sha);
    const parked = require('./visual-approval.js').parkHeld({ cwd, branch, rev: sha, run });
    if (parked.ok) return { saved: true, already, ref: parked.ref, note: `Work saved: ${commits} on origin branch ${parked.ref}. Continue from that branch instead of redoing it.${dirty}` };
    reason = parked.reason;
  } catch (e) { reason = e.message; }
  return { saved: false, already: false, ref: null, note: `${commits} exist only on the Mac, in ${cwd} (backup push failed: ${String(reason).replace(/\s+/g, ' ').slice(0, 160)}).${dirty}` };
}

const SAVE_WINDOW_MS = 72 * 3600 * 1000;
const SAVE_RETRY_MS = 3600 * 1000;
/**
 * Pure: the ended jobs whose work bsc-reconcile should still save, oldest first. Covers what the dispatcher
 * could not do itself: it died with the job, or the network was down (BRO-7895).
 * @param {object[]} jobs folded ledger jobs   @param {Record<string, number|'done'>} notes jobId|save-work -> last try or 'done'
 */
function jobsToSave(jobs, notes, nowMs) {
  const ended = new Set(['job-failed', 'job-orphaned', 'job-blocked', 'job-stopped-short', 'job-stranded']);
  return jobs.filter((j) => {
    const age = nowMs - Date.parse(j.ts || '');
    const last = notes[`${j.jobId}|save-work`];
    return ended.has(j.event) && j.cwd && age >= 0 && age <= SAVE_WINDOW_MS && last !== 'done' && !(nowMs - last < SAVE_RETRY_MS);
  }).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

module.exports = { saveUnlandedWork, scanForSecrets, jobsToSave };

if (require.main === module) {
  const r = saveUnlandedWork(process.argv[2] && path.resolve(process.argv[2]));
  console.log(r.note || 'nothing to save (not a job worktree, or its work is on main)');
  if (r.note && !r.saved) process.exitCode = 1;
}
