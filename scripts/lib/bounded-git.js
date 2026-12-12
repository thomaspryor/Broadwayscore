'use strict';
/**
 * bounded-git.js (BRO-8863): run a network git command (fetch, ls-remote) with a hard time limit.
 *
 * A `git fetch --shallow-since=<days ago>` on main (~1,400 commits a day) ran 25+ minutes; when the caller was
 * killed by its own timeout, the orphaned fetch (and its git-remote-https / index-pack children) kept
 * .git/shallow.lock and every later fetch failed. Here git runs in its own process group, and on expiry (or when
 * this process exits or is signalled) the WHOLE group is killed, so nothing is left holding a lock.
 */
const { spawn } = require('child_process');

const DEFAULT_TIMEOUT_MS = 120 * 1000;
const live = new Set();

function killGroup(pid, sig = 'SIGKILL') {
  try { process.kill(-pid, sig); } catch { /* already gone */ }
}

let hooked = false;
function hookExit() {
  if (hooked) return;
  hooked = true;
  process.on('exit', () => { for (const pid of live) killGroup(pid); });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    // Only re-raise when nobody else handles the signal, so default behaviour (exit) is kept.
    process.on(sig, () => {
      for (const pid of live) killGroup(pid);
      if (process.listenerCount(sig) <= 1) { process.removeAllListeners(sig); process.kill(process.pid, sig); }
    });
  }
}

/**
 * Run `cmd args` in its own process group; resolve trimmed stdout, reject on a non-zero exit or on timeout.
 * The timeout error says `timeoutMessage` (callers put the human reason there).
 */
function runBounded(cmd, args, { timeoutMs = DEFAULT_TIMEOUT_MS, cwd, timeoutMessage } = {}) {
  hookExit();
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    } catch (e) { reject(e); return; }
    live.add(child.pid);
    let out = '';
    let err = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { if (err.length < 64 * 1024) err += d; });
    // SIGTERM first: git removes its lock files (shallow.lock) on a catchable signal, SIGKILL leaves them behind.
    let hardKill = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid, 'SIGTERM');
      hardKill = setTimeout(() => killGroup(child.pid), 3000);
    }, timeoutMs);
    const done = (fn) => { clearTimeout(timer); if (hardKill) clearTimeout(hardKill); live.delete(child.pid); fn(); };
    child.on('error', (e) => done(() => reject(e)));
    child.on('close', (code, signal) => done(() => {
      // Also clear any grandchild that outlived git itself (only while the group may still exist).
      if (timedOut || signal) killGroup(child.pid);
      if (timedOut) {
        const e = new Error(`${cmd} ${args[0]} timed out after ${Math.round(timeoutMs / 1000)}s and was stopped${timeoutMessage ? `: ${timeoutMessage}` : ''}`);
        e.timedOut = true;
        reject(e);
      } else if (code !== 0) {
        const e = new Error(`${cmd} ${args.join(' ')} failed (${signal || `exit ${code}`}): ${err.trim().split('\n')[0] || 'no output'}`);
        e.status = code;
        e.stderr = err;
        reject(e);
      } else resolve(out.trim());
    }));
  });
}

function gitBounded(args, opts = {}) { return runBounded('git', args, opts); }

module.exports = { runBounded, gitBounded, DEFAULT_TIMEOUT_MS };
