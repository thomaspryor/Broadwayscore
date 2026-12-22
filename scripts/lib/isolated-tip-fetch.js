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

/** Env carrying the source checkout's http.*.extraheader settings (CI auth) to the throwaway repo. */
function authEnv(cwd, base = process.env) {
  let lines = [];
  try { lines = gitOut(['-C', cwd, 'config', '--get-regexp', '^http\\..*\\.extraheader$'], { timeout: 10_000 }).split('\n').filter(Boolean); } catch { /* none set */ }
  const env = { ...base };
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
 * @param {{branch?: string, filter?: string|null, timeoutMs?: number, remote?: string}} [opts]
 *   filter: e.g. 'blob:none' when only trees are needed (ls-tree); null to fetch blobs (git show <path>)
 * @returns {T}
 */
function withIsolatedTip(cwd, fn, { branch = 'main', filter = null, timeoutMs = 60_000, remote = 'origin' } = {}) {
  const url = gitOut(['-C', cwd, 'remote', 'get-url', remote], { timeout: 10_000 }).trim();
  if (!url) throw new Error(`no ${remote} remote in ${cwd}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isolated-tip-'));
  try {
    gitOut(['init', '-q', '--bare', dir], { timeout: 10_000 });
    const env = authEnv(cwd);
    const args = ['-C', dir, '-c', 'gc.auto=0', 'fetch', '--quiet', '--no-tags'];
    if (filter) args.push(`--filter=${filter}`);
    // depth1-fetch-ok: throwaway bare repo under os.tmpdir(), deleted below; the caller's checkout is never touched (BRO-8968)
    args.push('--depth=1', url, `refs/heads/${branch}`);
    require('./git-proc-guard.js').runGitOrThrow(args, { env, stdio: 'ignore', timeout: timeoutMs });
    return fn((a) => gitOut(['-C', dir, ...a], { env, timeout: 60_000 }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { withIsolatedTip, authEnv };
