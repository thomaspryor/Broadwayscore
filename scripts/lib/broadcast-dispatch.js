'use strict';
/**
 * Coalesced dispatcher for opening-night-broadcast.yml (BRO-8658).
 *
 * The lane publishes review batches that go live without ever running "LLM Ensemble Score Reviews", the workflow
 * the broadcast listens to, so on 2026-12-01 (Inter Alia) no run fired overnight. The lane calls trigger() after
 * each verified-live batch. This module turns many calls into few dispatches: the first goes out at once, further
 * calls inside MIN_GAP_MS collapse into ONE trailing dispatch fired when the gap ends, so the last batch is never
 * dropped and a busy night is not one run per batch. The workflow's own concurrency group (broadcast-send) and its
 * --update-unsent-draft step keep the Resend draft current; this only starts the run. Draft only, never a send.
 *
 * Lives outside scripts/lib/opening-night-lane/ so the lane arm hash only changes by the one-line hook.
 * Never throws: a failed dispatch is logged; the 12:30Z cron and the hourly runs remain the backstop.
 */
const { execFileSync } = require('child_process');

const WORKFLOW = 'opening-night-broadcast.yml';
const MIN_GAP_MS = 8 * 60 * 1000;
const EXEC_TIMEOUT_MS = 30 * 1000;

/** gh argv for the dispatch. No send_to / create_draft: the default path already makes the draft (BRO-6634). */
const dispatchArgs = (ref = 'main') => ['workflow', 'run', WORKFLOW, '--ref', ref, '-f', 'lookback_days=2'];

function createBroadcastDispatcher({
  exec = execFileSync, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout,
  minGapMs = MIN_GAP_MS, log = (m) => console.warn(m),
  registerExit = (fn) => process.once('exit', fn),
} = {}) {
  let lastAt = null;
  let timer = null;
  const dispatches = [];

  function fire(reason) {
    const at = now();
    try {
      exec('gh', dispatchArgs(), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS });
      lastAt = at; // only a delivered dispatch consumes the gap, so a failed one is retried by the next batch
      dispatches.push({ at, reason, ok: true });
      log(`broadcast dispatched (${reason})`);
    } catch (e) {
      dispatches.push({ at, reason, ok: false });
      log(`broadcast dispatch failed (${String((e && (e.stderr || e.message)) || e).slice(0, 200)}); the cron and hourly runs cover it`);
    }
  }

  const api = {
    /** Call after a batch is verified live. Returns what happened, for logs and tests. */
    trigger(info = {}) {
      const label = info.show ? `lane batch live: ${info.show}` : 'lane batch live';
      if (timer) return { dispatched: false, coalesced: true };
      const wait = lastAt == null ? 0 : lastAt + minGapMs - now();
      if (wait <= 0) { fire(label); return { dispatched: true }; }
      timer = setTimer(() => { timer = null; fire(`${label} (trailing)`); }, wait);
      // Never keep the lane process alive for a trailing dispatch; the exit hook below flushes it instead.
      if (timer && typeof timer.unref === 'function') timer.unref();
      return { dispatched: false, queued: true, waitMs: wait };
    },
    /** Fire a queued trailing dispatch now (end of night). */
    flush() { if (!timer) return false; clearTimer(timer); timer = null; fire('flush'); return true; },
    dispatches: () => dispatches.slice(),
  };
  // A queued trailing dispatch must not die with the process: flush it on exit (execFileSync is synchronous).
  if (registerExit) registerExit(() => { try { api.flush(); } catch { /* never throw at exit */ } });
  return api;
}

module.exports = { createBroadcastDispatcher, dispatchArgs, WORKFLOW, MIN_GAP_MS };
