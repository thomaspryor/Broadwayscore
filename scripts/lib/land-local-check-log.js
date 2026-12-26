'use strict';

/**
 * land-local-check-log.js (BRO-5730): where land-local-check.js records each verdict, and how the
 * land push hook (land-preflight.mjs) reads it back.
 *
 * One JSON line per finished check, {ts, head, tree, verdict}, in <main checkout>/.claude/
 * land-local-check.jsonl (the git common dir's parent, the same rule as land-preflight.jsonl, so
 * every worktree of a checkout shares one log). verdict: clean | new-failures | not-ready | skipped.
 * No dependencies on purpose: the push hook loads it and must stay cheap and load-safe.
 * Every function fails silent; a log problem never changes a verdict or blocks a push.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const LOG_NAME = 'land-local-check.jsonl';
// land-local-check.js exit code -> recorded verdict. 2 (bad usage) and --help are not checks.
const VERDICT_BY_EXIT = { 0: 'clean', 1: 'new-failures', 3: 'not-ready', 4: 'skipped', 124: 'timed-out' };
const READ_TAIL_BYTES = 256 * 1024;

function gitOut(cwd, args) {
  // git-net-timeout-ok: local rev-parse only; this file is copied alone into a pushed tree (land-preflight), so it cannot require git-proc-guard (BRO-7458)
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000 });
  return r.status === 0 ? String(r.stdout || '').trim() : '';
}

/** -> absolute log path for the checkout `cwd` belongs to, or null outside a repo. */
function logPath(cwd) {
  const common = gitOut(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return common ? path.join(path.dirname(common), '.claude', LOG_NAME) : null;
}

/** Append the verdict for `head` (the commit the check judged; default the HEAD `cwd` has checked out now). Unknown exit codes are not recorded. */
function recordEntry(cwd, verdict, { file = logPath(cwd), now = new Date(), head: judgedHead, durationMs, budgetMs, mode, pid } = {}) {
  if (!verdict || !file) return null;
  try {
    const head = judgedHead || gitOut(cwd, ['rev-parse', 'HEAD']);
    const tree = head ? gitOut(cwd, ['rev-parse', `${head}^{tree}`]) : null;
    if (!head) return null;
    const entry = { ts: now.toISOString(), head, tree, verdict, durationMs, budgetMs, mode, pid };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
    return entry;
  } catch {
    return null;
  }
}

function recordVerdict(cwd, exitCode, options = {}) {
  return recordEntry(cwd, VERDICT_BY_EXIT[exitCode], options);
}

// Persist before the worker starts: even SIGKILL leaves evidence that it ran.
function recordStart(cwd, options = {}) {
  return recordEntry(cwd, 'running', { ...options, pid: process.pid });
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function resolveRunning(entry, now = Date.now(), alive = processAlive) {
  if (entry.verdict !== 'running') return entry;
  // A dead supervisor left no finish timestamp. Time since it started is NOT
  // its runtime (the next push might be days later), so do not invent one.
  if (!alive(entry.pid)) return { ...entry, verdict: 'interrupted' };
  const durationMs = Math.max(0, now - Date.parse(entry.ts));
  if (durationMs >= entry.budgetMs) return { ...entry, verdict: 'timed-out', durationMs };
  return { ...entry, durationMs };
}

/**
 * Newest record for a commit `sha` or, failing that, the same `tree` (an amend or a re-commit of
 * identical content). -> the record, or null when there is none or the log is unreadable.
 */
function latestVerdict({ sha, tree, file }) {
  if (!file || (!sha && !tree)) return null;
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    const len = Math.min(size, READ_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n').reverse();
    let byTree = null;
    for (const line of lines) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || !e.verdict) continue;
      if (sha && e.head === sha) return resolveRunning(e);
      if (!byTree && tree && e.tree === tree) byTree = e;
    }
    return byTree ? resolveRunning(byTree) : null;
  } catch {
    return null;
  }
}

/** Recorded verdict for `ref` (a rev) in the checkout `cwd`: {status, sha}; status is the verdict, 'none' (no record) or 'unknown' (cannot resolve/read). Used by visual-approval request (BRO-7501); land-preflight.mjs localCheckWarning does the same lookup inline. */
function verdictForRef(cwd, ref = 'HEAD') {
  const sha = gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!sha) return { status: 'unknown', sha: '' };
  const tree = gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{tree}`]);
  const file = logPath(cwd);
  if (!file) return { status: 'unknown', sha };
  const rec = latestVerdict({ sha, tree, file });
  return { status: rec ? rec.verdict : 'none', sha };
}

module.exports = { LOG_NAME, VERDICT_BY_EXIT, logPath, recordStart, recordVerdict, resolveRunning, latestVerdict, verdictForRef };
