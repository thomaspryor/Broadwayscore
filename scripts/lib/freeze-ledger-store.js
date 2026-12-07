'use strict';
/**
 * Durable home of the automation-freeze ledger (BRO-8902).
 *
 * The old ledger was a run artifact found by scanning the last 15 runs: a cancelled run between "disable" and
 * "upload" lost the record and workflows stayed disabled with nothing to re-enable them. The ledger now lives on its
 * own git branch (`automation-freeze-ledger`, file `ledger.json`, no shared history with main so it never rides a code
 * merge) and is written through git plumbing (hash-object / update-index on a private index / commit-tree), so the
 * caller's work tree is never touched. The freeze workflow is the only writer (concurrency group), so the push retries
 * on a non-fast-forward by re-reading the tip (last write wins, NOT a content compare-and-swap: that is sound only because
 * the workflow's concurrency group allows one writer at a time); every save is a fresh commit, which also gives an audit trail.
 *
 * Readers (check-cron-health, the audit) use readBranchLedger via `git ls-remote` + `git fetch`, or the contents API.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const gitGuard = require('./git-proc-guard.js'); // BRO-7458: network git timeouts kill orphaned helpers

const BRANCH = 'automation-freeze-ledger';
const FILE = 'ledger.json';
const GIT_TIMEOUT_MS = 30000;

function git(repoDir, args, { env, input, allowFail } = {}) {
  try {
    return gitGuard.runGitOrThrow(args, {
      cwd: repoDir, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], timeout: GIT_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(env || {}) },
    }).trim();
  } catch (e) {
    if (allowFail) return null;
    const err = new Error(`git ${args[0]} failed: ${String((e.stderr || e.message) || '').trim().slice(0, 300)}`);
    err.stderr = String(e.stderr || '');
    throw err;
  }
}

/** {sha, ledger}: sha null and ledger null when the branch does not exist yet. Throws on any other failure (never assume empty). */
function readBranch({ repoDir, remote = 'origin', branch = BRANCH, file = FILE }) {
  const listed = git(repoDir, ['ls-remote', '--heads', remote, `refs/heads/${branch}`]);
  if (!listed) return { sha: null, ledger: null };
  git(repoDir, ['fetch', '--no-tags', '--quiet', remote, `+refs/heads/${branch}:refs/automation-freeze/${branch}`]);
  const sha = git(repoDir, ['rev-parse', `refs/automation-freeze/${branch}`]);
  const text = git(repoDir, ['show', `${sha}:${file}`], { allowFail: true });
  if (text === null) return { sha, ledger: null };
  return { sha, ledger: JSON.parse(text) }; // corrupt JSON throws: refuse rather than read as "not frozen"
}

function commitLedger({ repoDir, parentSha, ledger, file, message }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-idx-'));
  const env = {
    GIT_INDEX_FILE: path.join(dir, 'index'),
    GIT_AUTHOR_NAME: 'automation-freeze', GIT_AUTHOR_EMAIL: 'freeze@broadwayscorecard.com',
    GIT_COMMITTER_NAME: 'automation-freeze', GIT_COMMITTER_EMAIL: 'freeze@broadwayscorecard.com',
  };
  try {
    const blob = git(repoDir, ['hash-object', '-w', '--stdin'], { input: JSON.stringify(ledger, null, 2) + '\n' });
    git(repoDir, ['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { env });
    const tree = git(repoDir, ['write-tree'], { env });
    return git(repoDir, ['commit-tree', tree, ...(parentSha ? ['-p', parentSha] : []), '-m', message], { env });
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp only */ }
  }
}

/** Save `ledger` as the new tip, retrying a lost push race against the new tip (single writer, so last write wins). */
function writeBranch({ repoDir, remote = 'origin', branch = BRANCH, file = FILE, maxAttempts = 5 }, ledger, message = 'automation freeze ledger') {
  let last = null;
  for (let i = 1; i <= maxAttempts; i++) {
    const tip = readBranch({ repoDir, remote, branch, file });
    const sha = commitLedger({ repoDir, parentSha: tip.sha, ledger, file, message });
    try {
      git(repoDir, ['push', '--quiet', remote, `${sha}:refs/heads/${branch}`]);
      return { attempts: i };
    } catch (e) {
      last = e;
      if (!/rejected|non-fast-forward|fetch first|stale info|cannot lock ref|failed to update ref/i.test(e.stderr || e.message)) throw e;
    }
  }
  throw last || new Error('freeze ledger push failed');
}

/** A store is {read(): ledger|null, write(ledger, message)}; the CLI and tests use either backend. */
function branchStore(opts) {
  return {
    kind: 'branch',
    read: () => readBranch(opts).ledger,
    write: (ledger, message) => writeBranch(opts, ledger, message),
  };
}

function fileStore(filePath) {
  return {
    kind: 'file',
    read: () => (fs.existsSync(filePath) && fs.statSync(filePath).size ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : null),
    write: (ledger) => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n'); // tmp + rename: a killed write never leaves half a ledger
      fs.renameSync(tmp, filePath);
    },
  };
}

module.exports = { BRANCH, FILE, readBranch, writeBranch, branchStore, fileStore };
