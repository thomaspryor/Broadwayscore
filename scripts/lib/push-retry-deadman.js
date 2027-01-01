'use strict';

/**
 * Push-retry deadman (task #394) — decision logic.
 *
 * scripts/lib/push-with-retry.sh appends a JSONL record to
 * data/audit/push-retry-failures.jsonl whenever it abandons a push — a
 * no-op-rebase abort, an EARLY loop exit (the overall-deadline abort or the
 * break to the Git Data API fallback), or full retry exhaustion. This
 * surfaces that telemetry so
 * a silent-forever push failure (the exact class that stranded the
 * alert-ledger and killed cooldown/dedup across CI) becomes a visible digest
 * row instead of a swallowed `|| echo ::warning`. Non-paging: it's a digest
 * signal, not a critical self-page — the root-cause fix (explicit-destination
 * fetch) is what actually prevents the failure, and a persisted failure
 * record already means SOME run landed a later commit carrying the log, so
 * the state is recoverable.
 *
 * SOURCE (task: push-retry-failure telemetry, 2026-08-23): originally read
 * the LOCAL data/audit/push-retry-failures.jsonl, which is gitignored and
 * dies with the runner whenever a failed push is the only write in a CI job
 * — this row reported "cannot measure" for months as a result. As of
 * 2026-08-23, health-check.js instead reads a dedicated `push-retry-failures`
 * git branch that scripts/record-push-retry-failure.js writes to
 * SYNCHRONOUSLY (independent of whether the failing push itself ever lands),
 * via scripts/lib/push-ledger-store.js's CAS pattern. The `entries === null`
 * case below now means "the branch fetch genuinely failed this run" (a real
 * network/auth error) — NOT "the branch doesn't exist yet", which readLedger()
 * treats as fetchFailed=false/empty-content (a brand-new branch reads as a
 * clean, empty ledger, not an error) — see readPushRetryFailureLedgerOrNull()
 * in health-check.js and readLedger()'s fetchFailed contract in
 * scripts/lib/push-ledger-store.js.
 *
 * ABSENT-VS-EMPTY (BRO-231 / task #1221): the original version of this check
 * could not tell "ledger unreadable" from "ledger present with 0 recent
 * failures" and reported PASS for both, which is exactly the vacuous-gate
 * class that let 59 real local push failures render green in the
 * CI-generated morning digest. Callers MUST pass `null` (never `[]`) when the
 * ledger could not be read — health-check.js's readJsonlLedgerOrNull() already
 * establishes this null-means-absent contract for the sibling autofix-canary/
 * throughput rows, and this function follows the same rule.
 */

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// One daily check plus its worst start delay, so no failure can fall between two checks.
const STILL_HAPPENING_MS = 30 * 60 * 60 * 1000;
const NAME = 'Push-retry deadman';

/**
 * BRO-10359: a workflow tried out from a land/ branch must not push that unlanded code to main, and
 * push-with-retry.sh refuses it because the branch was never part of main. That refusal is the rule
 * working. Jan 1: one such run (Weekly Secret Health Check) brought back a week of fixed failures.
 * `ref` is the branch the run had checked out, so the same reason on a main checkout still counts.
 */
function isBranchTrialRefusal(r) {
  return Boolean(r) && r.reason === 'shallow-ancestry-unrecoverable'
    && typeof r.ref === 'string' && r.ref.startsWith('land/') && r.ref !== r.branch;
}

/**
 * STILL HAPPENING (BRO-10359): a failure counts only while failures are still arriving. The row used
 * to stay red for seven days after the cause was fixed (Dec 30: 63 failures, the last one four hours
 * before the BRO-9632 fix landed), so the digest reported solved work as broken. Nothing since the
 * last daily check now passes and says when the last one was; any new one brings the week back.
 *
 * @param {Array<object>|null} entries - parsed JSONL rows, or null if the
 *   ledger file could not be read in this environment (absent, not empty).
 * @param {{now?: number}} [opts]
 */
function assessPushRetryDeadman(entries, opts = {}) {
  const now = opts.now || Date.now();

  if (!Array.isArray(entries)) {
    return {
      name: NAME,
      status: 'warn',
      message: 'Cannot measure push-retry failures from this environment — the durable push-retry-failures ledger branch could not be fetched (a real fetch error, not the branch simply not existing yet — see readLedger()\'s fetchFailed contract in scripts/lib/push-ledger-store.js). This row cannot judge push health from here.',
      hint: 'Run `git fetch origin push-retry-failures && git show origin/push-retry-failures:failures.jsonl` to check the branch directly, or re-run `node scripts/health-check.js` from an environment with network access to origin.',
    };
  }

  const cutoff = now - WINDOW_MS;
  const inWindow = entries.filter((r) => {
    const ts = Date.parse(r && r.ts);
    return Number.isFinite(ts) && ts >= cutoff && !isBranchTrialRefusal(r);
  });
  const lastMs = Math.max(...inWindow.map((r) => Date.parse(r.ts)));
  if (inWindow.length > 0 && lastMs < now - STILL_HAPPENING_MS) {
    const lost = inWindow.reduce((n, r) => n + (Number(r.unpushedCount) || 0), 0);
    return { name: NAME, status: 'pass', message: `No push-retry failures since ${new Date(lastMs).toISOString()} (${inWindow.length} earlier in the trailing 7d${lost ? `; those runs discarded ${lost} committed file(s)` : ''})` };
  }

  // autostash-conflict rows (BRO-3668) record a caller's uncommitted edit that
  // could not be merged back after the push; the push itself may have
  // succeeded, so they are reported alongside, never counted as push failures.
  const conflicts = inWindow.filter((r) => r && r.reason === 'autostash-conflict');
  const recent = inWindow.filter((r) => !(r && r.reason === 'autostash-conflict'));
  const conflictNote = conflicts.length > 0
    ? ` ${conflicts.length} autostash-conflict(s) (an uncommitted edit lost to an upstream change after the push; see the run's ::error:: line).`
    : '';

  if (recent.length === 0) {
    if (conflicts.length > 0) {
      return {
        name: NAME,
        status: 'warn',
        message: `No push-retry failures in the trailing 7d, but${conflictNote}`,
        hint: 'autostash-conflict means push-with-retry.sh could not 3-way merge a caller\'s uncommitted tracked file with the upstream copy, so it kept upstream. Find the workflow in the row and commit that file before calling push-with-retry.sh.',
      };
    }
    return { name: NAME, status: 'pass', message: 'No push-retry failures in the trailing 7d' };
  }

  const noops = recent.filter((r) => String(r.reason || '').startsWith('noop-rebase'));
  const branches = [...new Set(recent.map((r) => `${r.remote || '?'}:${r.branch || '?'}`))];
  // A no-op-rebase record is the #394 signature and the more serious signal (a
  // stale-ref regression); 3+ exhaustions in a week is also worth an error row.
  const status = noops.length > 0 || recent.length >= 3 ? 'error' : 'warn';
  // workflow attribution (task #1842): entries written before this field
  // existed have no `workflow` key — group those under 'unknown' rather than
  // 'undefined' or dropping them, so old + new rows both count toward the
  // per-workflow breakdown that makes this row actionable without manual
  // Actions-run-history archaeology.
  const byWorkflow = new Map();
  for (const r of recent) {
    const wf = r.workflow || 'unknown';
    byWorkflow.set(wf, (byWorkflow.get(wf) || 0) + 1);
  }
  const workflowBreakdown = [...byWorkflow.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([wf, n]) => `${wf} x${n}`)
    .join(', ');
  // BRO-3148: rows from a run that gave up carry how many committed files the
  // runner threw away. Surface the total so a lost-work week reads as one.
  const lossRows = recent.filter((r) => Number(r.unpushedCount) > 0);
  const lostFiles = lossRows.reduce((n, r) => n + Number(r.unpushedCount), 0);
  const lossNote = lossRows.length > 0 ? ` ${lostFiles} committed file(s) discarded across ${lossRows.length} run(s).` : '';
  const message =
    `${recent.length} push-retry failure(s) in the last 7d` +
    (noops.length > 0 ? ` including ${noops.length} NO-OP-rebase abort(s) (task-#394 stale-ref signature)` : '') +
    ` across ${branches.join(', ')} [${workflowBreakdown}]. Most recent reason: ${recent[recent.length - 1].reason || '?'}.` + lossNote + conflictNote;

  return {
    name: NAME,
    status,
    message,
    hint: 'A no-op-rebase abort means refs/remotes/origin/<branch> is stale after fetch (SHA-pinned checkout refspec) — verify scripts/lib/push-with-retry.sh still fetches with an explicit +refs/heads/X:refs/remotes/origin/X destination. Exhaustion does NOT by itself mean the remote could not be integrated — read the reason: api-fallback-exhausted(timeout) means every attempt was killed at the network timeout cap with no evidence the tip moved, which is a latency problem, not a contention one. reason hook-rejected (BRO-2879, exit 4) means a LOCAL pre-push hook said no: the rejection is deterministic, the push was deliberately not retried, and the hook text itself is in the run log, so fix what the hook names rather than investigating fetch/rebase or the API fallback. reason permission-denied (BRO-5306, also exit 4) means GitHub refused the push with HTTP 403 because the token cannot write: add permissions: contents: write to that workflow job; it was deliberately not retried and the API fallback was skipped (same token, same 403). A trailing (deadline) or (early-fallback) qualifier (BRO-2911) says the local loop left EARLY rather than exhausting its retries, so the attempt count is the real number of completed attempts and is expected to be BELOW maxRetries — retries-exhausted(deadline) attempt:3 of 7 is a 420s budget running out, not seven failed pushes.',
  };
}

module.exports = { assessPushRetryDeadman, isBranchTrialRefusal, NAME, WINDOW_MS, STILL_HAPPENING_MS };
