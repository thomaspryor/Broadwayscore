/**
 * push-ledger.js — pure functions for the CI-side push ledger (task #677).
 *
 * push-with-retry.sh runs on ephemeral GitHub Actions runners: it cannot
 * spawn a background process that survives past job completion the way
 * merge-worktree-to-main.sh's local-session mitigation does (task #668,
 * scripts/verify-merge-landed.js). So the CI-side mitigation instead
 * durably records {sha, branch, ts, workflow} for every successful push on
 * the dedicated single-commit `push-ledger` branch (scripts/record-push-
 * ledger.js via scripts/lib/push-ledger-store.js — NOT commits to main;
 * see the store's header for the 2026-08-02 commit-churn rationale), and
 * a scheduled workflow (check-push-ledger.yml -> scripts/check-push-ledger.js)
 * re-checks recent entries' reachability against origin via the GitHub
 * compare API (scripts/lib/gh-compare-check.js), on a delay long enough for
 * the #668/#619 revert class to have already happened.
 *
 * Pure/testable logic lives here per CLAUDE.md's test-extraction rule; the
 * git plumbing (fetch/commit/push, gh api calls) lives in the two CLI
 * scripts above.
 */
'use strict';

function buildLedgerEntry({ sha, branch, ts, workflow, runId, runAttempt, fallbackUsed }) {
  if (!sha) throw new Error('buildLedgerEntry: sha is required');
  return JSON.stringify({
    sha,
    branch: branch || 'main',
    ts: ts || new Date().toISOString(),
    workflow: workflow || '',
    runId: runId || '',
    runAttempt: runAttempt || '',
    // task #707 canary (2026-08-16): true when this push landed via the Git
    // Data API fallback rather than a normal local rebase+push — lets the
    // digest distinguish "fallback fixed an occasional race" from "normal
    // pushes are now always exhausting first" (plan-review finding).
    fallbackUsed: Boolean(fallbackUsed),
  });
}

// Entry builder for the SEPARATE push-retry-failures ledger (task:
// push-retry-failure telemetry, 2026-08-23) — mirrors record_push_failure()'s
// existing field set in scripts/lib/push-with-retry.sh so both the local
// PUSH_FAILURE_LOG line and this durable entry carry identical data.
// Deliberately its own builder (not buildLedgerEntry): failure entries have
// no `sha` — the push never landed — so they can't share that function's
// required-field contract.
function buildFailureEntry({
  reason,
  attempt,
  maxRetries,
  branch,
  remote,
  workflow,
  ci,
  ts,
  stallPhase,
  stallService,
  unpushedCount,
  unpushedFiles,
  traceCensus,
  trace2Summary,
  conflictPaths,
  ref,
}) {
  if (!reason) throw new Error('buildFailureEntry: reason is required');
  const entry = {
    reason,
    attempt: attempt || 0,
    maxRetries: maxRetries || 0,
    branch: branch || 'main',
    remote: remote || '',
    workflow: workflow || '',
    ci: Boolean(ci),
    ts: ts || new Date().toISOString(),
    // BRO-3213: the last GIT_TRACE_CURL-classified network phase a timed-out
    // git_push_traced() attempt reached during this invocation — e.g.
    // "request-sent-awaiting-response" — or "unknown" for callers that
    // predate this field / ran before push-with-retry.sh's diagnostics CLI
    // was available. See scripts/lib/push-diagnostics.js.
    stallPhase: stallPhase || 'unknown',
    // BRO-2839: which git service the classified exchange belonged to —
    // "receive-pack" (what a push speaks), "upload-pack" (what a FETCH
    // speaks), or "unknown". Separate from stallPhase rather than folded into
    // it, because stallPhase's value space is asserted elsewhere and because
    // the two answer different questions: stallPhase says how far the exchange
    // got, stallService says whether that exchange was the push's at all. A
    // row that is not "receive-pack" describes traffic the push did not
    // generate, so its stallPhase is not evidence about the push.
    stallService: stallService || 'unknown',
  };
  // BRO-3148: the files this job committed that never reached the branch
  // (first 20, approximate). Only present when the caller knew them, so rows
  // from older callers keep their exact shape.
  if (Number.isFinite(unpushedCount) && unpushedCount > 0) {
    entry.unpushedCount = unpushedCount;
    entry.unpushedFiles = Array.isArray(unpushedFiles) ? unpushedFiles.slice(0, 20) : [];
  }
  // BRO-3465: one-line summaries of a timed-out attempt's whole curl trace
  // (receive-pack vs upload-pack request counts + request list) and, when
  // PUSH_TRACE2_DIAGNOSTICS=1, its trace2 child-process summary. Keyed in only
  // when captured so rows from non-timeout failures keep their historical
  // shape. Re-sanitized here (push-with-retry.sh already collapses them):
  // control characters dropped and length capped, because this CLI is the
  // durable write and must not trust its caller's formatting.
  const census = oneLineDiagnostic(traceCensus, 300);
  if (census) entry.traceCensus = census;
  const trace2 = oneLineDiagnostic(trace2Summary, 500);
  if (trace2) entry.trace2Summary = trace2;
  // BRO-4688: files whose uncommitted edit lost an autostash restore.
  const cpaths = oneLineDiagnostic(conflictPaths, 400);
  if (cpaths) entry.conflictPaths = cpaths;
  // BRO-10359: the branch the run had checked out, when it is not the one it pushed to.
  const checkedOut = oneLineDiagnostic(ref, 200);
  if (checkedOut && checkedOut !== entry.branch) entry.ref = checkedOut;
  return JSON.stringify(entry);
}

function oneLineDiagnostic(value, max) {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.replace(/\r?\n/g, '|').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

// Detects whether the current process is running inside a GitHub Actions
// runner, for the `ci` field on buildFailureEntry() above (task #1901).
// Deliberately narrower than the repo's other CI-detection helpers (e.g.
// owner-alert-router.js's isCIExecution(), which also checks the generic
// `CI` var) — this one exists ONLY to mirror scripts/lib/push-with-retry.sh's
// own bash check (`[ -n "${GITHUB_ACTIONS:-}" ]`), which record_push_failure()
// uses for both the local PUSH_FAILURE_LOG line and the --ci arg passed to
// scripts/record-push-retry-failure.js. Keeping the two checks structurally
// identical (both GITHUB_ACTIONS-only) is the point — a caller wanting the
// broader CI||GITHUB_ACTIONS check should use isCIExecution() instead, not
// this function.
function isGithubActionsRunner(env = process.env) {
  return Boolean(env && env.GITHUB_ACTIONS);
}

// Parses JSONL content into entries, silently skipping blank/malformed lines
// (a single corrupted line — e.g. a partial write from a killed runner —
// must never take down the whole ledger). `requiredFields` (all must be
// present as strings) lets callers reuse this parser for entry shapes other
// than the original {sha, ts} push-success ledger — e.g. the push-retry-
// failures ledger's {reason, ts} — instead of duplicating this loop's
// trim/split/JSON.parse/try-catch skeleton per ledger (code-design
// plan-review finding, 2026-08-23: near-identical modules are a permanent
// duplication tax).
function parseLedgerLines(content, requiredFields = ['sha', 'ts']) {
  if (!content) return [];
  const entries = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed);
      if (entry && requiredFields.every((f) => typeof entry[f] === 'string')) {
        entries.push(entry);
      }
    } catch {
      // skip malformed line
    }
  }
  return entries;
}

function serializeEntries(entries) {
  return entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
}

// Entries worth checking right now: old enough that a #668/#619-class
// revert would already have happened (minAgeMs), not so old that they're
// stale/no longer actionable (maxAgeMs). Malformed timestamps are excluded
// (can't reason about their age) rather than treated as always-due.
function selectEntriesInWindow(entries, { nowMs, minAgeMs, maxAgeMs }) {
  return entries.filter(e => {
    const tsMs = Date.parse(e.ts);
    if (!Number.isFinite(tsMs)) return false;
    const ageMs = nowMs - tsMs;
    return ageMs >= minAgeMs && ageMs <= maxAgeMs;
  });
}

// Entries worth keeping in the ledger going forward — drops anything past
// maxAgeMs (no longer useful to check) and anything with an unparseable
// timestamp (dead weight). Called by the scheduled checker so the hot push
// path (record-push-ledger.js) can stay a cheap append-only write.
function pruneToWindow(entries, { nowMs, maxAgeMs }) {
  return entries.filter(e => {
    const tsMs = Date.parse(e.ts);
    return Number.isFinite(tsMs) && (nowMs - tsMs) <= maxAgeMs;
  });
}

function entryKey(entry) {
  return `${entry.branch}:${entry.sha}`;
}

// BRO-10130: rotation for the push-success ledger. pruneToWindow() alone threw
// away every entry older than the window whether or not a run had looked at it,
// and GitHub fires the 20-minute cron hours apart, so ~95% were never checked.
// An entry leaves once this run confirmed it (confirmedKeys) and it is past
// recheckAgeMs, or at maxAgeMs regardless. Unchecked and lost entries stay.
function pruneCheckedEntries(entries, { nowMs, recheckAgeMs, maxAgeMs, confirmedKeys }) {
  return pruneToWindow(entries, { nowMs, maxAgeMs }).filter(e =>
    nowMs - Date.parse(e.ts) <= recheckAgeMs || !confirmedKeys.has(entryKey(e)));
}

// Decides every due entry. `listed` is the Set of entryKeys already proven
// reachable by the commits listing; only the rest pay for a compare call. Every
// entry is compared before any slow content check, so a rollback that loses many
// pushes is counted in full rather than spending the budget on the first few:
// past maxContentChecks the unreachable ones come back as `burst`, with no
// content check, for one combined alert. Entries the budget or an API error left
// undecided are `unchecked`; the caller must never drop those.
function checkEntries(entries, { listed, compare, contentSurvived, hasTime, hasTimeForContent = hasTime, maxContentChecks }) {
  const out = { confirmed: [], lost: [], burst: [], unchecked: [] };
  const unreachable = [];
  for (const entry of entries) {
    if (listed.has(entryKey(entry))) {
      out.confirmed.push({ entry, how: 'listed' });
      continue;
    }
    if (!hasTime()) {
      out.unchecked.push({ entry, why: 'out of time' });
      continue;
    }
    const result = compare(entry);
    if (result.ok === null) out.unchecked.push({ entry, why: result.error });
    else if (result.ok) out.confirmed.push({ entry, how: result.status });
    else unreachable.push({ entry, status: result.status });
  }
  if (unreachable.length > maxContentChecks) {
    out.burst = unreachable;
    return out;
  }
  for (const { entry, status } of unreachable) {
    if (!hasTimeForContent()) out.unchecked.push({ entry, why: `${status}, but out of time to check its content` });
    else if (contentSurvived(entry)) out.confirmed.push({ entry, how: 'content survived under another commit (BRO-2304)' });
    else out.lost.push({ entry, status });
  }
  return out;
}

module.exports = {
  entryKey,
  pruneCheckedEntries,
  checkEntries,
  buildLedgerEntry,
  buildFailureEntry,
  isGithubActionsRunner,
  parseLedgerLines,
  serializeEntries,
  selectEntriesInWindow,
  pruneToWindow,
};
