'use strict';
/**
 * BRO-8968: read origin/main's tip WITHOUT touching the caller's checkout.
 *
 * WHY: `git fetch --depth=1 origin main` inside a checkout writes the fetched tip into
 * .git/shallow. That file is repo-wide: the tip becomes a parentless graft for every later
 * command, `--is-shallow-repository` flips to true on a complete clone, and HEAD stops sharing
 * a merge-base with origin/main (a later non-depth fetch does not undo it). push-with-retry.sh's
 * orphan guard then refuses the push ("no merge-base; refresh skipped"). validate-data.js ->
 * image-pointers.js did exactly this right before collect-review-texts' final push (runs
 * 50516337122, 49385752815). A "read-only, only reads FETCH_HEAD" waiver does not make a depth-1
 * fetch safe: the graft is written whatever ref you read afterwards.
 *
 * withIsolatedTip() fetches main's tip at depth 1 into a throwaway bare repo under os.tmpdir(),
 * runs `fn(git)` there (git(args) -> stdout, ref 'FETCH_HEAD'), and deletes it. The caller's
 * checkout gets no objects, no refs and no shallow entry. Auth: the caller's
 * http.<url>.extraheader values (actions/checkout's token) are passed via GIT_CONFIG_* env, never argv.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function gitOut(args, opts = {}) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024, ...opts });
}

// Variables that route git to another repository regardless of -C; inherited, they would point the
// "isolated" fetch back at the caller's checkout (the exact shallow-graft this module prevents).
const REPO_ROUTING_VARS = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_SHALLOW_FILE'];

function isolatedEnv(base = process.env) {
  const env = { ...base };
  for (const k of REPO_ROUTING_VARS) delete env[k];
  return env;
}

/** Env carrying the source checkout's http.*.extraheader settings (CI auth) to the throwaway repo. */
function authEnv(cwd, base = process.env) {
  let lines = [];
  try { lines = gitOut(['-C', cwd, 'config', '--local', '--get-regexp', '^http\\..*\\.extraheader$'], { timeout: 10_000, env: isolatedEnv(base) }).split('\n').filter(Boolean); } catch { /* none set */ }
  const env = isolatedEnv(base);
  let n = Number(env.GIT_CONFIG_COUNT) || 0;
  for (const l of lines) {
    const sp = l.indexOf(' ');
    if (sp <= 0) continue;
    env[`GIT_CONFIG_KEY_${n}`] = l.slice(0, sp);
    env[`GIT_CONFIG_VALUE_${n}`] = l.slice(sp + 1);
    n++;
  }
  env.GIT_CONFIG_COUNT = String(n);
  return env;
}

/**
 * @param {string} cwd       the checkout whose `origin` remote to read (never written to)
 * @param {(git: (args: string[]) => string) => T} fn  runs inside the throwaway repo; read 'FETCH_HEAD'
 * @param {{branch?: string, timeoutMs?: number, remote?: string}} [opts]
 * The tip is fetched blobless (trees only): `ls-tree` costs nothing more, and `git show FETCH_HEAD:<path>`
 * lazily fetches just that one blob from the promisor remote instead of the whole ~2 GB tip.
 * @returns {T}
 */
function withIsolatedTip(cwd, fn, { branch = 'main', timeoutMs = 60_000, remote = 'origin' } = {}) {
  const url = gitOut(['-C', cwd, 'remote', 'get-url', remote], { timeout: 10_000, env: isolatedEnv() }).trim();
  if (!url) throw new Error(`no ${remote} remote in ${cwd}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isolated-tip-'));
  try {
    const env = authEnv(cwd);
    const g = (a, t = 10_000) => gitOut(['-C', dir, ...a], { env, timeout: t });
    gitOut(['init', '-q', '--bare', dir], { timeout: 10_000, env });
    g(['remote', 'add', 'origin', url]);
    g(['config', 'remote.origin.promisor', 'true']);
    g(['config', 'remote.origin.partialclonefilter', 'blob:none']);
    // depth1-fetch-ok: throwaway bare repo under os.tmpdir(), deleted below; the caller's checkout is never touched (BRO-8968)
    const args = ['-C', dir, '-c', 'gc.auto=0', 'fetch', '--quiet', '--no-tags', '--filter=blob:none', '--depth=1', 'origin', `refs/heads/${branch}`];
    require('./git-proc-guard.js').runGitOrThrow(args, { env, stdio: 'ignore', timeout: timeoutMs });
    return fn((a) => g(a, timeoutMs));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { withIsolatedTip, authEnv, isolatedEnv, REPO_ROUTING_VARS };
