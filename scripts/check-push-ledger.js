#!/usr/bin/env node
/**
 * check-push-ledger.js — delayed re-verification for CI-side pushes (task
 * #677, the CI counterpart to scripts/verify-merge-landed.js's task #668
 * mitigation).
 *
 * push-with-retry.sh's content-survival check (task #619) only proves a
 * push landed AT THE INSTANT it ran, inside the same CI job. Because a
 * GitHub Actions runner terminates the moment its job ends, it cannot spawn
 * a background process to re-check minutes later the way a local Claude
 * Code session can (scripts/verify-merge-landed.js). The delay instead
 * comes from THIS script's own schedule: scripts/record-push-ledger.js
 * appends {sha, branch, ts, workflow} to the ledger after every successful
 * push-with-retry.sh push, and check-push-ledger.yml runs this script every
 * ~20 min, which is more than enough time for the #668/#619 revert class (a
 * push verified, then silently reverted by a concurrent operation) to have
 * already happened.
 *
 * STORAGE (2026-08-02 commit-churn rewrite, Notion 3b0637c5): the ledger
 * lives on the dedicated single-commit `push-ledger` branch, read/written
 * via scripts/lib/push-ledger-store.js — NOT as a file committed to main
 * (the old data/audit/recent-pushes.jsonl design added ~1,000 bookkeeping
 * commits/day to main). Pruning here rewrites that branch through the same
 * compare-and-swap the recorder uses; a lost CAS race just means the next
 * 20-min run prunes instead, so it retries only briefly and never fails the
 * job over rotation.
 *
 * For every ledger entry old enough to have had time to reveal a revert
 * (and not so old it's no longer actionable), re-checks reachability via
 * the GitHub compare API (scripts/lib/gh-compare-check.js — same
 * ground-truth method task #668 validated live) and files an 'auto'
 * alert-router card for anything no longer reachable from its branch tip.
 * Then prunes the ledger down to the check window — this hot-path-adjacent
 * rotation keeps scripts/record-push-ledger.js's own writes a cheap append,
 * per that script's header.
 *
 * Usage: node scripts/check-push-ledger.js
 * Exits non-zero only on a genuine script crash (this IS the sole CI-side
 * mitigation for the #668/#619 revert class, unlike verify-merge-landed.js
 * which is defense-in-depth atop other local-session checks — a silent
 * failure here has no other safety net to catch it). Per-entry gh API
 * failures are non-fatal: skip that entry, don't file a false alert, don't
 * crash the run — a single flaky compare call must not block checking
 * every other entry in the ledger.
 */
'use strict';

const { repoOwnerName, checkReachable, listReachableShas } = require('./lib/gh-compare-check');
const { parseLedgerLines, serializeEntries, selectEntriesInWindow, pruneToWindow, pruneCheckedEntries, checkEntries, entryKey } = require('./lib/push-ledger');
const { readLedger, writeLedger } = require('./lib/push-ledger-store');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = 'Usage: node scripts/check-push-ledger.js\n\nDelayed re-verification for CI-side push-with-retry.sh pushes (task #677).\nRe-checks recent push-ledger entries via the GitHub compare API and files an\nowner-alert card for anything no longer reachable (after a content-survival\nfallback check, BRO-2304). No arguments; takes no --dry-run.';

// Pruning is best-effort: a lost CAS race just means the next 20-min run
// prunes instead, so a short retry budget is plenty.
const PRUNE_ATTEMPTS = 3;

// Shared with the local delayed verifier (BRO-3346); keep the exports below
// for existing callers of this module.
const { checkContentSurvived, fetchShaWithParent, fetchBranchTip } = require('./lib/delayed-content-survival');

// push-retry-failures branch: NO revert-detection needed here (unlike the
// push-ledger success stream above) — a failure record has no "did it land"
// question to re-verify, it's just diagnostic history. This reuses this
// SAME script/cron (task: push-retry-failure telemetry, 2026-08-23,
// plan-review finding: 3 independent reviewers flagged that a durable
// branch with a write path and no prune path grows forever) rather than
// standing up a second scheduled workflow for one prune call.
// FAILURE_MAX_AGE_MS: assessPushRetryDeadman() (scripts/lib/push-retry-
// deadman.js) only ever reads the trailing 7 days; keep a wider buffer (30d)
// so a brief digest-consumer outage doesn't lose entries it would have
// wanted, without growing the branch unboundedly.
const FAILURE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

async function pruneFailureLedger() {
  const cwd = process.cwd();
  let read;
  try {
    read = readLedger(cwd, { branch: 'push-retry-failures', file: 'failures.jsonl' });
  } catch (err) {
    console.error(`check-push-ledger: push-retry-failures read failed, skipping prune this run: ${err.message}`);
    return;
  }
  if (read.fetchFailed || !read.content) {
    // Absent (nothing has ever failed and been recorded yet) or a transient
    // fetch error — either way, nothing to prune this run.
    return;
  }
  const entries = parseLedgerLines(read.content, ['reason', 'ts']);
  const nowMs = Date.now();
  const kept = pruneToWindow(entries, { nowMs, maxAgeMs: FAILURE_MAX_AGE_MS });
  if (kept.length === entries.length) return; // nothing aged out
  let state = { tip: read.tip, entries: kept, before: entries.length };
  for (let attempt = 1; attempt <= PRUNE_ATTEMPTS; attempt++) {
    try {
      writeLedger(cwd, serializeEntries(state.entries), state.tip, { branch: 'push-retry-failures', file: 'failures.jsonl' });
      console.log(`check-push-ledger: pruned push-retry-failures from ${state.before} to ${state.entries.length} entries`);
      return;
    } catch (err) {
      console.error(`check-push-ledger: push-retry-failures prune attempt ${attempt} failed (${err.message.split('\n')[0]})`);
      if (attempt === PRUNE_ATTEMPTS) {
        console.error('check-push-ledger: leaving push-retry-failures prune to the next scheduled run');
        return;
      }
      const reread = readLedger(cwd, { branch: 'push-retry-failures', file: 'failures.jsonl' });
      const rereadEntries = parseLedgerLines(reread.content, ['reason', 'ts']);
      state = {
        tip: reread.tip,
        entries: pruneToWindow(rereadEntries, { nowMs: Date.now(), maxAgeMs: FAILURE_MAX_AGE_MS }),
        before: rereadEntries.length,
      };
    }
  }
}

// A push needs time for a concurrent-operation revert to actually happen
// before checking it is meaningful — MIN_AGE_MS mirrors the first delayed
// checkpoint in verify-merge-landed.js's default (120s), rounded up since
// this script's own cron cadence (not an in-process timer) provides the
// wait. MAX_AGE_MS is the outer bound: GitHub fires the */20 cron 3-7 hours
// apart, so at 90 min most entries aged out unseen (BRO-10130). A confirmed
// entry still leaves at RECHECK_AGE_MS, which keeps the ledger small.
const MIN_AGE_MS = 3 * 60 * 1000;
const RECHECK_AGE_MS = 90 * 60 * 1000;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
// `since` filters on committer date, which can precede the recorded push time.
const LIST_SLACK_MS = 2 * 60 * 60 * 1000;
// The job is killed at 5 minutes, checkout alone has taken over 1, and one
// content check can run 90s. No new step of each kind starts after these marks,
// so the prune and the alert commit still run. Listing has its own share because
// a single lost sha makes it read the whole window.
const LIST_UNTIL_MS = 45 * 1000;
const COMPARE_UNTIL_MS = 90 * 1000;
const CONTENT_UNTIL_MS = 100 * 1000;
// One rollback of a branch loses every push since: past this, one combined card.
const MAX_SINGLE_ALERTS = 5;

function revertConditionKey(entry) {
  return `push-ledger-revert:${entry.branch}:${entry.sha.slice(0, 12)}`;
}

// BRO-2458: an entry stays in the ledger until it is confirmed and is
// re-checked every run, so a commit an earlier run reported lost can come
// back (re-pushed, or its content landed under another sha). That is the
// condition clearing: resolve it so the sweep can close the card. A no-op
// when nothing was ever filed for this entry.
function resolveRevertAlert(entry) {
  if (resolveKey(revertConditionKey(entry), 'commit reachable again')) {
    console.log(`check-push-ledger: ${entry.sha.slice(0, 12)} recovered — resolved its revert alert`);
  }
}

function resolveKey(key, reason) {
  try {
    return require('./lib/owner-alert-router').resolveCondition(key, { reason });
  } catch (err) {
    console.error(`check-push-ledger: resolving alert ${key} failed: ${err.message}`);
    return false;
  }
}

// Never auto-resolved: its entries leave the ledger at 24h whether or not the
// commits came back, so an empty later run proves nothing. Whoever restores them
// closes the card.
async function fileBurstAlert(repoInfo, lost) {
  try {
    const { routeAlert } = require('./lib/owner-alert-router');
    const sample = lost.slice(0, 20).map(({ entry }) => `${entry.sha.slice(0, 12)} on ${entry.branch}, ${entry.ts}, ${entry.workflow || 'unknown workflow'}`);
    await routeAlert({
      conditionKey: 'push-ledger-revert-burst',
      title: `${lost.length} CI-pushed commits disappeared at once`,
      disposition: 'auto',
      severity: 'error',
      category: 'Infra',
      description: `${lost.length} pushes that were verified when made are no longer on their branch, which points to the branch tip having been moved back rather than single lost commits. First ones:\n${sample.join('\n')}`,
      hint: `Find what moved the branch back (gh api 'repos/${repoInfo.owner}/${repoInfo.repo}/activity?ref=refs/heads/${lost[0].entry.branch}'), then restore the lost commits. The Check Push Ledger run log lists them.`,
    });
  } catch (err) {
    console.error(`check-push-ledger: burst alert dispatch failed: ${err.message}`);
  }
}

async function fileRevertAlert(repoInfo, entry, status) {
  try {
    const { routeAlert } = require('./lib/owner-alert-router');
    await routeAlert({
      conditionKey: revertConditionKey(entry),
      title: `origin/${entry.branch} lost a CI-pushed commit (${entry.workflow || 'unknown workflow'})`,
      disposition: 'auto',
      severity: 'error',
      category: 'Infra',
      description: `push-with-retry.sh pushed and verified ${entry.sha} on origin/${entry.branch} at ${entry.ts} (workflow: ${entry.workflow || 'unknown'}, run ${entry.runId || 'unknown'}), but this delayed re-check via the GitHub compare API found it no longer reachable (status: ${status}). This is the task #619/#668 failure class — some concurrent git operation moved origin/${entry.branch}'s tip backward after push-with-retry.sh's own push-time verify passed. Unlike a local Claude Code session, the CI job that pushed this has already terminated and cannot self-recover; the fix must be applied by a fresh run.`,
      hint: `Confirm with: gh api repos/${repoInfo.owner}/${repoInfo.repo}/compare/${entry.sha}...${entry.branch}. If still behind/diverged, recover the commit content via 'git show ${entry.sha}' and re-run the workflow that produced it (${entry.workflow || 'unknown — see runId'}, run ${entry.runId || 'unknown'}).`,
      fields: [
        { name: 'sha', value: entry.sha },
        { name: 'branch', value: entry.branch },
        { name: 'compare status', value: status },
        { name: 'workflow', value: entry.workflow || 'unknown' },
        { name: 'runId', value: entry.runId || 'unknown' },
        { name: 'pushed at', value: entry.ts },
      ],
    });
    return true;
  } catch (err) {
    console.error(`check-push-ledger: alert dispatch failed for ${entry.sha}: ${err.message}`);
    return false;
  }
}

async function main() {
  const repoInfo = repoOwnerName();
  if (!repoInfo) {
    console.error('check-push-ledger: could not resolve owner/repo from origin remote — nothing to check');
    process.exit(0);
  }

  const cwd = process.cwd();
  const { tip, content, fetchFailed } = readLedger(cwd);
  if (fetchFailed) {
    // NOT the branch-absent case — a network/auth/timeout failure fetching
    // the ledger branch. Exiting 0 here would silently disable the sole
    // CI-side revert-detection arm (this script's own header contract), so
    // fail the run and let the workflow's notify-failure surface it.
    console.error('check-push-ledger: fetching the push-ledger branch FAILED (not branch-absent) — failing the run so the outage is visible');
    process.exit(1);
  }
  if (!content) {
    console.log('check-push-ledger: no ledger on the push-ledger branch yet — nothing to check');
    process.exit(0);
  }

  const allEntries = parseLedgerLines(content);
  const nowMs = Date.now();
  const dueEntries = selectEntriesInWindow(allEntries, { nowMs, minAgeMs: MIN_AGE_MS, maxAgeMs: MAX_AGE_MS });

  console.log(`check-push-ledger: ${allEntries.length} entries in ledger, ${dueEntries.length} due for checking`);

  const startedAt = Date.now();
  const before = ms => () => Date.now() - startedAt < ms;
  const listed = new Set();
  for (const branch of new Set(dueEntries.map(e => e.branch))) {
    const ofBranch = dueEntries.filter(e => e.branch === branch);
    const sinceMs = Math.min(...ofBranch.map(e => Date.parse(e.ts))) - LIST_SLACK_MS;
    const { found, pages, error } = listReachableShas(repoInfo.owner, repoInfo.repo, branch,
      { wanted: ofBranch.map(e => e.sha), sinceMs, shouldContinue: before(LIST_UNTIL_MS) });
    for (const sha of found) listed.add(entryKey({ branch, sha }));
    console.log(`check-push-ledger: origin/${branch}: ${found.size} of ${ofBranch.length} found in ${pages} page(s) of history${error ? ` (listing stopped: ${error.split('\n')[0]})` : ''}`);
  }

  const { confirmed, lost, burst, unchecked } = checkEntries(dueEntries, {
    listed,
    hasTime: before(COMPARE_UNTIL_MS),
    hasTimeForContent: before(CONTENT_UNTIL_MS),
    maxContentChecks: MAX_SINGLE_ALERTS,
    compare: e => checkReachable(repoInfo.owner, repoInfo.repo, e.sha, e.branch),
    contentSurvived: e => checkContentSurvived(cwd, e),
  });
  for (const { entry, how } of confirmed) {
    if (how !== 'listed') console.log(`check-push-ledger: ${entry.sha.slice(0, 12)} confirmed on origin/${entry.branch} (${how})`);
    resolveRevertAlert(entry);
  }
  for (const { entry, why } of unchecked) {
    console.error(`check-push-ledger: ${entry.sha.slice(0, 12)} not checked this run, kept for the next one (${why.split('\n')[0]})`);
  }
  for (const { entry, status } of lost) {
    console.error(`check-push-ledger: ${entry.sha.slice(0, 12)} NO LONGER on origin/${entry.branch} (${status}) and content not confirmed — filing alert`);
    await fileRevertAlert(repoInfo, entry, status);
  }
  for (const { entry, status } of burst) {
    console.error(`check-push-ledger: ${entry.sha.slice(0, 12)} NO LONGER on origin/${entry.branch} (${status}) — covered by the combined alert`);
  }
  if (burst.length > 0) await fileBurstAlert(repoInfo, burst);

  // Rotate the ledger so record-push-ledger.js's hot-path writes stay cheap.
  // Only confirmed entries leave early; unchecked ones (API outage, out of
  // time) and lost ones stay until MAX_AGE_MS. Written back through the store's
  // CAS: if a concurrent recorder wins the race, re-read (picking up its new
  // entry) and re-prune; after a few tries the next scheduled run prunes.
  const confirmedKeys = new Set(confirmed.map(c => entryKey(c.entry)));
  const prune = list => pruneCheckedEntries(list, { nowMs, recheckAgeMs: RECHECK_AGE_MS, maxAgeMs: MAX_AGE_MS, confirmedKeys });
  const expired = allEntries.length - pruneToWindow(allEntries, { nowMs, maxAgeMs: MAX_AGE_MS }).length;
  if (expired > 0) {
    // Red on purpose: a push nobody could verify must not vanish in a green run.
    console.error(`::error::check-push-ledger: ${expired} entries passed 24h without being confirmed and are dropped`);
    process.exitCode = 1;
  }
  const keptEntries = prune(allEntries);
  if (keptEntries.length !== allEntries.length) {
    let pruneState = { tip, entries: keptEntries, before: allEntries.length };
    for (let attempt = 1; attempt <= PRUNE_ATTEMPTS; attempt++) {
      try {
        writeLedger(cwd, serializeEntries(pruneState.entries), pruneState.tip);
        console.log(`check-push-ledger: pruned ledger from ${pruneState.before} to ${pruneState.entries.length} entries`);
        break;
      } catch (err) {
        console.error(`check-push-ledger: prune attempt ${attempt} failed (${err.message.split('\n')[0]})`);
        if (attempt === PRUNE_ATTEMPTS) {
          console.error('check-push-ledger: leaving prune to the next scheduled run');
          break;
        }
        const reread = readLedger(cwd);
        const rereadEntries = parseLedgerLines(reread.content);
        pruneState = {
          tip: reread.tip,
          entries: prune(rereadEntries),
          before: rereadEntries.length,
        };
      }
    }
  }

  console.log(`check-push-ledger: done — checked ${confirmed.length + lost.length + burst.length}, flagged ${lost.length + burst.length}, skipped ${unchecked.length}`);

  // Unrelated branch, same cron slot (task: push-retry-failure telemetry) —
  // see pruneFailureLedger()'s own header for why this rides here rather
  // than a dedicated workflow. Never allowed to fail this job: a prune miss
  // just means the branch stays one entry bigger until the next run.
  try {
    await pruneFailureLedger();
  } catch (err) {
    console.error(`check-push-ledger: push-retry-failures prune crashed (non-fatal): ${err.message}`);
  }
}

module.exports = { checkContentSurvived, fetchShaWithParent, fetchBranchTip, revertConditionKey, resolveRevertAlert };

if (require.main === module) {
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); process.exit(0); }
  main().catch(err => {
    console.error(`check-push-ledger: fatal: ${err.message}`);
    process.exit(1); // NOT fail-open — this is the sole CI-side mitigation for the #668/#619 revert class
  });
}
