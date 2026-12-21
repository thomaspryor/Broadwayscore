'use strict';

/**
 * resume-workspace-retry — BRO-9199: run a headless-job resume, and if the
 * worktree vanished under it while it started, restore it and try once more.
 *
 * Incident (BRO-9484, 2026-12-18, Mac Studio): bsc-reconcile handed a stranded
 * job to resume-headless-job.js at 16:15:31Z. gc-merged-worktrees.sh had
 * judged the same branch landed at 16:15:20Z and its `git worktree remove`
 * finished at 16:15:32Z, so the resume died at 16:15:33Z with stage
 * implementer-error ("The current directory no longer exists") and the job
 * showed in the "ended without landing" health row. The GC's live-lease guard
 * cannot close this: the resume only takes its lease once it starts, after the
 * GC already decided. The job/ branch survives removal, so the fix is on the
 * resume side: a failed attempt whose cwd is now gone is a workspace race, not
 * a job failure. Wait for the removal to finish, check the branch back out,
 * and run once more. Once running, the resume holds a lease, which the GC
 * honours, so one retry is enough.
 *
 * Pure orchestration: every side effect is injected so the test drives it.
 */

const DEFAULT_SETTLE_MS = 5000;

/**
 * @param {object} o
 * @param {string} o.cwd worktree the resume runs in
 * @param {() => Promise<{ok:boolean, stage?:string}>} o.run one resume attempt
 * @param {(cwd:string) => boolean} o.exists
 * @param {(cwd:string) => string|null} o.restore returns the branch restored, or null
 * @param {(ms:number) => Promise<void>} [o.sleep]
 * @param {(msg:string) => void} [o.log]
 * @param {number} [o.settleMs]
 * @returns {Promise<{result:object, retried:boolean, restoredFrom?:string|null}>}
 */
async function runResumeWithWorkspaceRetry({ cwd, run, exists, restore, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, settleMs = DEFAULT_SETTLE_MS }) {
  const first = await run();
  if (first && first.ok) return { result: first, retried: false };
  if (exists(cwd)) return { result: first, retried: false };
  log(`worktree ${cwd} disappeared during the resume (stage ${first && first.stage}); waiting ${settleMs}ms for the cleanup to finish, then restoring it (BRO-9199)`);
  await sleep(settleMs);
  const restoredFrom = exists(cwd) ? 'present' : restore(cwd);
  if (!restoredFrom) {
    log(`could not restore ${cwd}; leaving the first failure as the result`);
    return { result: first, retried: false, restoredFrom: null };
  }
  log(`restored ${cwd} (${restoredFrom}); retrying the resume once`);
  const second = await run();
  return { result: second, retried: true, restoredFrom };
}

module.exports = { runResumeWithWorkspaceRetry, DEFAULT_SETTLE_MS };
