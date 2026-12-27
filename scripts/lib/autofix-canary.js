/**
 * autofix-canary.js — daily end-to-end proof the autofix dispatch pipeline
 * still works, plus a throughput row with teeth (Digest-autofix S6, task
 * #1225, owner mandate 2026-08-10 / task #1184: the drain starved to ZERO
 * dispatches 8/5-8/9 and the only trace was a launchd log in /tmp).
 *
 * TWO SEPARATE SIGNALS, BOTH PURE FUNCTIONS OF LEDGER DATA:
 *
 * 1. CANARY (foldCanaryStage/assessCanaryRow): every morning, runAutofixCanary
 *    files ONE synthetic, trivially-fixable card ("touch, commit, and push
 *    data/audit/canary-<date>.marker") and dispatches it through the REAL
 *    pipeline — card filing -> notion-tasks-sync -> bsc-next --headless ->
 *    verify gate -> completion — reusing digest-autofix.js's own fileCard/
 *    syncTasks/dispatchDetached (task #1225 code review: a second copy of
 *    that sequence would drift the next time the real one is fixed, CLAUDE.md
 *    §15). The marker file is deliberately COMMITTED, not gitignored: a
 *    dispatched session runs in an isolated per-job git worktree
 *    (scripts/lib/bsc-runner.js) entirely separate from this checkout, and
 *    close-time-verify.js checks a card's acceptance command against a FRESH
 *    checkout of origin/main (scripts/lib/acceptance-check-core.js) — never
 *    the job's own worktree. A gitignored, merely-touched marker would make
 *    every successful canary self-report FAILED (Codex adversarial review,
 *    task #1225). The NEXT morning's health-check folds this module's own
 *    ledger (data/audit/autofix-canary-ledger.jsonl) against the SHARED
 *    dispatch-ledger.jsonl job lifecycle (same foldJobs/followRetryChain
 *    correlation digest-autofix.js already trusts for its own outcome
 *    reconciliation) to find the FURTHEST STAGE the previous day's canary
 *    reached — naming exactly where the pipeline broke, not just that it did.
 *
 * 2. THROUGHPUT (assessThroughputRow): reads data/audit/digest-autofix-
 *    ledger.jsonl + data/audit/backlog-drain-ledger.jsonl and rolls up daily
 *    dispatched/passed/net counts. 2 consecutive zero-dispatch days or 3
 *    consecutive zero-pass days is itself an ERROR — the exact shape of the
 *    8/5-8/9 starvation. Per task #1221 ("health digest is blind in CI — 6
 *    untracked ledgers make their rows pass because the input is missing"),
 *    a MISSING ledger (passed as `null`, not `[]`) is explicitly NEVER scored
 *    'pass' — only 'warn' ("not measurable here") or, if the OTHER source is
 *    readable and shows the dead pattern, 'error'.
 *
 * Pure logic only below (CLAUDE.md §15) — disk/process I/O lives in
 * runAutofixCanary() and the scripts/health-check.js wrapper that calls
 * assessCanaryRow/assessThroughputRow.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const dispatchLedger = require('./dispatch-ledger.js');
const { isMachineRefusal } = require('./login-outage.js');
const dispatchReconcile = require('./dispatch-reconcile.js');
const { outcomeWindowTs } = dispatchReconcile;
// syncTasks no longer imported: Linear filings need no task-mirror sync
// (BRO-286) — the identifier fileCard returns is directly dispatchable.
const { fileCard, dispatchDetached } = require('./digest-autofix.js');
const { fetchOriginMain, pathExistsOnOriginMain, isPathAbsentFromTreeError } = require('./origin-main-path-check.js');
const { freeJobSlots } = require('./mac-job-limit.js');

const REPO = path.join(__dirname, '..', '..');
const CANARY_LEDGER_PATH = path.join(REPO, 'data', 'audit', 'autofix-canary-ledger.jsonl');
const CANARY_TITLE_PREFIX = 'CANARY: touch';
// A dispatch whose job-spawned event never arrives within this window is
// treated as refused, not "still running". Imported rather than redeclared
// (BRO-3321): this was the FOURTH independent `= 3` in the codebase, alongside
// the three reconcilers, all of which hand it straight back to
// dispatch-reconcile.classifyDispatches as `orphanTimeoutH`.
const { ORPHAN_TIMEOUT_H } = dispatchReconcile;
const ZERO_DISPATCH_ERROR_DAYS = 2;
const ZERO_PASS_ERROR_DAYS = 3;
const THROUGHPUT_WINDOW_DAYS = 7;
// BRO-9725: the Mac one-job limit (BRO-9649) had no free slot when the digest
// ran. Nothing was filed or dispatched; retryWaitingCanary (bsc-reconcile's
// 5-min tick) files + dispatches once a slot frees, the same UTC day.
const SLOT_WAIT_EVENT = 'slot-wait';
// A canary that passed the slot check but lost the slot to another starter
// before runJob (job-abandoned "Mac job limit: ...") is re-dispatched on a
// later tick, without refiling, at most this many times a day.
const SLOT_REDISPATCH_EVENT = 'slot-redispatch';
const MAX_SLOT_REDISPATCHES_PER_DAY = 6;

function canaryDateStr(d = new Date()) {
  return new Date(d).toISOString().slice(0, 10);
}

function canaryMarkerRelPath(dateStr) {
  return `data/audit/canary-${dateStr}.marker`;
}

function canaryCardTitle(dateStr) {
  return `${CANARY_TITLE_PREFIX} ${canaryMarkerRelPath(dateStr)}`;
}

// >=300 chars + all four sections to satisfy notion-brain's card-quality gate
// (same shape digest-autofix.js's buildCardNotes uses); the acceptance
// command is the one SAFE_CHECK_FORMS entry autonomous-triage-core.js arms
// for this exact family (task #1225).
function buildCanaryCardNotes(dateStr) {
  const marker = canaryMarkerRelPath(dateStr);
  return [
    '## Problem',
    `Daily proof that the autofix dispatch pipeline (card filing -> notion-tasks-sync -> bsc-next --headless -> verify gate -> task completion) still works end to end. Owner mandate 2026-08-10 (task #1184): the pipeline starved to ZERO dispatches for 4 days with no trace but a /tmp launchd log — this canary exists so a future silent failure shows up in tomorrow's health digest instead.`,
    '',
    '## Evidence',
    `Auto-filed by the morning digest's canary driver (scripts/lib/autofix-canary.js). This card carries no real product work — it is a synthetic, trivially-fixable probe of the pipeline itself.`,
    '',
    '## Suggested approach',
    `Run: \`touch ${marker}\` to create the empty marker file, then \`git add ${marker}\` and commit + push it to origin/main (this file is intentionally NOT gitignored — the acceptance check below runs against a fresh checkout of origin/main, so the marker must actually be committed, not just created locally). That is the entire fix — do not do anything else.`,
    '',
    '## Acceptance criteria',
    `\`node scripts/check-canary-marker.js --date=${dateStr}\` passes on origin/main — i.e. the marker file was committed and pushed, not merely created locally.`,
  ].join('\n');
}

// Dedup: skip filing if today's card is already recorded in OUR ledger.
function planCanaryDispatch({ ledgerEntries, dateStr }) {
  const entries = Array.isArray(ledgerEntries) ? ledgerEntries : [];
  const alreadyFiled = entries.some((e) => e && e.event === 'card-filed' && e.date === dateStr);
  return { shouldFile: !alreadyFiled };
}

// The earliest SPAWNED event for this taskId at/after the card-filed ts, then
// follow any retry chain to a terminal (or still-open) state.
//
// This was a FOURTH byte-identical copy of the same correlation logic until
// BRO-2542 — the three drains were consolidated into
// scripts/lib/dispatch-reconcile.js and this one was missed, which is exactly
// how the original drift happened (a fix landing in one copy and not its
// siblings). Aliased rather than reimplemented so it cannot drift again; the
// local name stays because this module's callers read `findCanarySpawn`.
const findCanarySpawn = dispatchReconcile.findMyJob;

/**
 * BRO-6822: true when the dispatcher REFUSED this canary's job for host disk
 * pressure (job-abandoned, reason "disk-pressure: ..."). That is an
 * infrastructure refusal, not evidence the dispatch pipeline is broken, so
 * it gets its own 'disk-pressure' stage that the health row reports as a warn
 * (10-31 and 11-01 both failed this way at ~2.8-4.8GB free vs the 5GB floor).
 */
function wasRefusedByDiskPressure(dispatchLedgerEntries, taskId) {
  const entries = Array.isArray(dispatchLedgerEntries) ? dispatchLedgerEntries : [];
  let refused = false;
  for (const e of entries) {
    if (!e || String(e.taskId) !== String(taskId)) continue;
    if (e.event === dispatchLedger.JOB_EVENTS.SPAWNED) refused = false; // a later real spawn supersedes
    else if (e.event === dispatchLedger.JOB_EVENTS.ABANDONED) refused = isMachineRefusal(e.reason);
  }
  return refused;
}

/**
 * BRO-9725: true when this task's LATEST job event is a runJob refusal for the
 * Mac one-job limit (BRO-9649) — another job won the slot after our check.
 */
function wasRefusedByJobLimit(dispatchLedgerEntries, taskId) {
  const entries = Array.isArray(dispatchLedgerEntries) ? dispatchLedgerEntries : [];
  let refused = false;
  for (const e of entries) {
    if (!e || String(e.taskId) !== String(taskId)) continue;
    if (e.event === dispatchLedger.JOB_EVENTS.SPAWNED) refused = false;
    else if (e.event === dispatchLedger.JOB_EVENTS.ABANDONED) refused = /Mac job limit/.test(String(e.reason || ''));
  }
  return refused;
}

/**
 * Furthest stage the canary filed on `dateStr` has reached, folding our own
 * ledger (card-filed/canary-pass/canary-fail) against the shared
 * dispatch-ledger job lifecycle for anything still unresolved.
 * @returns {{stage: string, taskId: string|null, jobId?: string}}
 *   stage: 'not-filed' | 'slot-wait' | 'file-failed' | 'card-filed' | 'dispatched' | 'job-done' |
 *          'job-failed' | 'verified-pass' | <recorded canary-fail stage>
 */
function foldCanaryStage({ dateStr, canaryLedgerEntries, dispatchLedgerEntries, now = new Date() } = {}) {
  const entries = Array.isArray(canaryLedgerEntries) ? canaryLedgerEntries : [];
  const filed = entries.find((e) => e && e.event === 'card-filed' && e.date === dateStr);
  if (!filed) {
    // The driver ran but fileCard failed (Linear 429/timeout): say so instead of
    // reading as "pipeline never ran" (BRO-8309: 11-24 canary silently unfiled).
    const failedFiling = entries.some((e) => e && e.event === 'card-file-failed' && e.date === dateStr);
    if (failedFiling) return { stage: 'file-failed', taskId: null };
    // BRO-9725: waited all day for a Mac job slot that never freed.
    const slotWait = entries.some((e) => e && e.event === SLOT_WAIT_EVENT && e.date === dateStr);
    return { stage: slotWait ? 'slot-wait' : 'not-filed', taskId: null };
  }

  const resolvedPass = entries.find((e) => e && e.event === 'canary-pass' && e.date === dateStr);
  if (resolvedPass) return { stage: 'verified-pass', taskId: filed.taskId };

  const resolvedFail = entries.find((e) => e && e.event === 'canary-fail' && e.date === dateStr);
  if (resolvedFail) {
    // Fails recorded before the 'disk-pressure' stage existed (10-31, 11-01) say
    // 'card-filed'; the dispatch ledger still proves the real cause.
    const recorded = resolvedFail.stage || 'card-filed';
    const refused = recorded === 'card-filed' && wasRefusedByDiskPressure(dispatchLedgerEntries, filed.taskId);
    return { stage: refused ? 'disk-pressure' : recorded, taskId: filed.taskId };
  }

  const job = findCanarySpawn(dispatchLedgerEntries, filed.taskId, filed.ts);
  if (!job) {
    if (wasRefusedByDiskPressure(dispatchLedgerEntries, filed.taskId)) return { stage: 'disk-pressure', taskId: filed.taskId };
    return { stage: 'card-filed', taskId: filed.taskId };
  }
  if (job.event === dispatchLedger.JOB_EVENTS.DONE) {
    return { stage: 'job-done', taskId: filed.taskId, jobId: job.jobId };
  }
  if (job.event === dispatchLedger.JOB_EVENTS.FAILED || job.event === dispatchLedger.JOB_EVENTS.ORPHANED
    || job.event === dispatchLedger.JOB_EVENTS.ABANDONED
    // BRO-3442: a canary job that ended BLOCKED/STOPPED_SHORT/STRANDED is
    // just as terminally-not-done as FAILED/ORPHANED/ABANDONED — without
    // these, it fell through to the 'dispatched' (still-running) stage
    // below, which is wrong for a check that only ever looks at YESTERDAY's
    // canary (it should have reached a real terminal state long ago).
    || job.event === dispatchLedger.JOB_EVENTS.BLOCKED
    || job.event === dispatchLedger.JOB_EVENTS.STOPPED_SHORT
    || job.event === dispatchLedger.JOB_EVENTS.STRANDED) {
    return { stage: 'job-failed', taskId: filed.taskId, jobId: job.jobId };
  }
  return { stage: 'dispatched', taskId: filed.taskId, jobId: job.jobId };
}

/**
 * The health-check row: did YESTERDAY's canary complete end to end?
 * No history at all (feature just shipped, or ledger unreadable in this
 * environment) -> 'warn', never 'pass' and never 'error' on day one.
 */
function assessCanaryRow({ canaryLedgerEntries, dispatchLedgerEntries, now = new Date() } = {}) {
  const name = 'Autofix: daily canary (dispatch pipeline proof)';
  const entries = Array.isArray(canaryLedgerEntries) ? canaryLedgerEntries : null;

  if (entries === null) {
    // unmeasurable: the CI digest must not file a card for a ledger it can't see (BRO-4120).
    return {
      name,
      status: 'warn',
      unmeasurable: true,
      message: 'Cannot measure the autofix canary from this environment — data/audit/autofix-canary-ledger.jsonl is gitignored/per-machine and absent here.',
    };
  }
  if (!entries.length) {
    return {
      name,
      status: 'warn',
      message: 'No autofix canary history yet — it will start filing/verifying from the next morning digest run.',
    };
  }

  const yesterday = canaryDateStr(new Date(new Date(now).getTime() - 24 * 3600 * 1000));
  const { stage } = foldCanaryStage({ dateStr: yesterday, canaryLedgerEntries: entries, dispatchLedgerEntries, now });

  if (stage === 'verified-pass') {
    return {
      name,
      status: 'pass',
      message: `Autofix pipeline canary passed end-to-end for ${yesterday} (card filed -> dispatched -> fix landed -> verified).`,
    };
  }

  // 'job-done' with no recorded canary-pass/canary-fail means runAutofixCanary
  // has not yet reached a verdict for this date (its own resolution step
  // defers rather than guessing on a transient git-fetch/task-load failure —
  // see markerExistsOnOriginMain's null case). That is AMBIGUOUS, not a
  // confirmed pipeline failure: the job genuinely finished, and reporting a
  // hard ERROR here could be a false alarm over this machine's own local
  // resolution trouble rather than the dispatch pipeline (Codex re-review,
  // task #1225). Every other stage (not-filed, card-filed, dispatched,
  // job-failed, or an explicitly recorded canary-fail) IS a confirmed signal
  // and stays an error.
  if (stage === 'job-done') {
    return {
      name,
      status: 'warn',
      message: `Autofix pipeline canary for ${yesterday} finished its dispatch but is not yet confirmed (marker not yet verified on origin/main, or this machine could not check) — not a confirmed failure yet.`,
    };
  }

  // BRO-6822: the dispatcher refused the job for host disk pressure — an
  // infrastructure condition with its own disk-pressure alert, not proof the
  // dispatch pipeline is broken.
  // BRO-8309: the driver ran but Linear filing failed (rate limit/timeout). A
  // transient filing failure, not a broken dispatch pipeline; the next run retries.
  if (stage === 'file-failed') {
    return {
      name,
      status: 'warn',
      message: `Autofix pipeline canary for ${yesterday} could not be filed (Linear card create failed, likely rate-limited) — the driver ran; the dispatch pipeline itself was not exercised.`,
      hint: 'Check Linear rate limits (HTTP 429) around the morning digest run.',
    };
  }

  if (stage === 'slot-wait') {
    return {
      name,
      status: 'warn',
      message: `Autofix pipeline canary for ${yesterday} never got a free job slot (the Mac one-job limit was full every time it tried) — nothing was filed or dispatched; a host condition, not a confirmed pipeline failure.`,
      hint: 'If this repeats daily, a job is holding the only slot all day: check data/audit/dispatch-ledger.jsonl for a long-running job (BRO-9649 limit, BRO-9725).',
    };
  }

  if (stage === 'disk-pressure') {
    return {
      name,
      status: 'warn',
      message: `Autofix pipeline canary for ${yesterday} was refused by the dispatcher for host disk pressure (free space under the dispatch floor), memory pressure, a broken Claude login or the Mac job limit (another job was running) — a host condition, not a confirmed pipeline failure.`,
      hint: 'If a job was running, nothing to do. Otherwise free disk (scripts/gc-merged-worktrees.sh); see the disk-pressure alert. If the ledger reason is auth-rejected, renew the Claude login.',
    };
  }

  return {
    name,
    status: 'error',
    message: `Autofix pipeline canary FAILED at stage "${stage}" for ${yesterday} — the daily end-to-end dispatch-pipeline check (card filing -> notion-tasks-sync -> bsc-next --headless -> verify gate -> completion) did not complete. The real pipeline is broken at or before that stage.`,
    hint: 'Run `claude -p "hi"` on the dispatch host to rule out a logged-out CLI (2026-08-10 incident); cross-reference data/audit/autofix-canary-ledger.jsonl and data/audit/dispatch-ledger.jsonl for the stuck taskId.',
  };
}

// Daily dispatched/passed buckets for the trailing `windowDays`, most recent
// day last. `source` entries may be null (ledger unreadable in this
// environment) — callers must not conflate that with an empty-but-present []
// ledger, which is a legitimate "genuinely nothing happened" reading.
function dailyCounts(entries, dispatchEvent, windowDays, now) {
  const days = [];
  for (let i = windowDays - 1; i >= 0; i--) {
    days.push(canaryDateStr(new Date(now.getTime() - i * 24 * 3600 * 1000)));
  }
  const dispatched = Object.fromEntries(days.map((d) => [d, 0]));
  const passed = Object.fromEntries(days.map((d) => [d, 0]));
  // Rows skipped because their timestamp will not parse. Counted, not dropped:
  // this reader covers BOTH ledgers, and only the digest one has a check
  // (assessAutofixEffectiveness's `undated`) that would otherwise name the
  // writer bug. A malformed row in backlog-drain-ledger.jsonl would be
  // invisible here while still starving zeroDispatchStreak toward a false DEAD
  // banner — silence causing the exact alarm this whole change set exists to
  // stop being wrong about.
  let unreadable = 0;
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e) continue;
    // BRO-3321: a card-pass belongs to the day its dispatch RAN, not the day
    // reconciliation got around to writing it down — otherwise a late
    // reconciliation credits the pass to the wrong day (and a month-late one,
    // as happened on 2026-09-14, to a day a month away). Dispatch rows keep
    // using their own ts, because for a dispatch the write IS the event.
    const ts = e.event === dispatchEvent ? e.ts : outcomeWindowTs(e);
    if (!ts) continue;
    // A truthy-but-unparseable ts used to reach canaryDateStr, which does
    // `new Date(ts).toISOString()` and throws RangeError: Invalid time value.
    // Nothing up the stack caught it, and since BRO-3321 wired this row into
    // send-morning-digest.js's localLoopDeadMessage, that throw would escape
    // buildHtml and the owner's morning digest would simply never send —
    // turning one malformed ledger row into a silent daily outage.
    //
    // The ledger explicitly models this row shape existing: autofix-
    // effectiveness.js's undatedNote calls it out as "unreadable timestamps —
    // writer bug, investigate separately" and counts such rows rather than
    // dropping or dying on them. Same posture here: skip the row, keep the
    // report, let the writer bug be found by the check that names it.
    if (!Number.isFinite(Date.parse(ts))) { unreadable++; continue; }
    const day = canaryDateStr(ts);
    if (!(day in dispatched)) continue;
    if (e.event === dispatchEvent) dispatched[day]++;
    else if (e.event === 'card-pass') passed[day]++;
  }
  return { days, dispatched, passed, unreadable };
}

// BRO-5168: the cards both automated filers create, as Linear sees them.
// Their start and completion are the throughput CI can read; the two Mac
// ledgers above are the only other source and exist on the Mac alone.
const PIPELINE_TITLE_PREFIXES = ['BSC Daily:', 'Fix: BSC Daily:'];
const PIPELINE_DESCRIPTION_MARKERS = ['Auto-filed by owner-alert-router', 'Filed by owner-alert-router', 'Auto-filed by digest-autofix'];

/**
 * PURE. Linear issues -> ledger-shaped rows dailyCounts() understands. A card
 * counts as dispatched on the day it moved to started, and as passed (credited
 * to that same day, as BRO-3321 does for ledger passes) when it completed.
 * Canary cards are excluded: they pass daily by design and would mask a dead loop.
 */
function linearIssuesToLedgerRows(issues) {
  const rows = [];
  for (const i of Array.isArray(issues) ? issues : []) {
    if (!i || !i.startedAt || String(i.title || '').startsWith(CANARY_TITLE_PREFIX)) continue;
    rows.push({ event: 'linear-start', ts: i.startedAt });
    // A pass is credited to its dispatch day, as for the Mac ledgers (BRO-3321).
    if (i.state && i.state.type === 'completed') rows.push({ event: 'card-pass', ts: i.startedAt });
  }
  return rows;
}

/** Fetch the pipeline's Linear issues for the throughput window. Throws on failure. */
async function fetchPipelineIssues({ windowDays = THROUGHPUT_WINDOW_DAYS, client = require('./linear-client.js') } = {}) {
  return client.listIssuesByProvenance({
    since: `-P${windowDays + 1}D`,
    titlePrefixes: PIPELINE_TITLE_PREFIXES,
    descriptionMarkers: PIPELINE_DESCRIPTION_MARKERS,
  });
}

/**
 * Throughput row with teeth (task #1225): rolls up daily dispatched/passed
 * counts from BOTH dispatch sources over `windowDays`. `digestLedgerEntries`/
 * `backlogLedgerEntries` are each independently `null` (unreadable in this
 * environment) or an array (possibly empty). Both null -> 'warn', NEVER
 * 'pass' (closes the #1221 "renders green on missing input" class).
 */
function assessThroughputRow({ digestLedgerEntries, backlogLedgerEntries, linearIssues, now = new Date(), windowDays = THROUGHPUT_WINDOW_DAYS } = {}) {
  const name = 'Autofix: throughput (dispatched/passed, daily)';
  const digestNull = digestLedgerEntries === null || digestLedgerEntries === undefined;
  const backlogNull = backlogLedgerEntries === null || backlogLedgerEntries === undefined;
  // BRO-5168: `linearIssues` (fetchPipelineIssues) is null/undefined when
  // Linear could not be read. When it was read, it sees every card either
  // dispatcher started, so a missing Mac ledger is no longer blindness.
  const linearNull = linearIssues === null || linearIssues === undefined;

  if (digestNull && backlogNull && linearNull) {
    return {
      name,
      status: 'warn',
      unmeasurable: true,
      message: 'Autofix throughput is not measurable from this environment: data/audit/digest-autofix-ledger.jsonl and data/audit/backlog-drain-ledger.jsonl are absent or unreadable here, and Linear pipeline activity is unavailable.',
    };
  }

  const digestDaily = dailyCounts(digestNull ? [] : digestLedgerEntries, 'auto-dispatch', windowDays, now);
  const backlogDaily = dailyCounts(backlogNull ? [] : backlogLedgerEntries, 'drain-dispatch', windowDays, now);
  // Surfaced on every verdict below, including the DEAD ones: a streak built
  // out of rows this reader silently threw away is not a measurement.
  const unreadable = digestDaily.unreadable + backlogDaily.unreadable;
  const unreadableNote = unreadable ? ` (${unreadable} ledger row(s) skipped — unparseable timestamp, writer bug)` : '';

  const linearDaily = dailyCounts(linearNull ? [] : linearIssuesToLedgerRows(linearIssues), 'linear-start', windowDays, now);

  const days = digestDaily.days;
  // A card the Mac dispatched also shows up as started in Linear, so the sums
  // can double-count; the verdicts below only ask whether a day was zero.
  const dispatchedTotal = days.map((d) => digestDaily.dispatched[d] + backlogDaily.dispatched[d] + linearDaily.dispatched[d]);
  const passedTotal = days.map((d) => digestDaily.passed[d] + backlogDaily.passed[d] + linearDaily.passed[d]);

  let zeroDispatchStreak = 0;
  for (let i = dispatchedTotal.length - 1; i >= 0 && dispatchedTotal[i] === 0; i--) zeroDispatchStreak++;
  // Skip the trailing day. Now that a pass is credited to its DISPATCH day
  // (BRO-3321), today's bucket is zero by construction on every run —
  // reconciliation for today's dispatches has not happened yet, and won't
  // until the next digest. Counting it would add a permanent +1 to this
  // streak, quietly turning ZERO_PASS_ERROR_DAYS = 3 into an effective 2.
  // Dropping the day costs no detection latency: the alarm still fires at the
  // same wall-clock moment, because the day that made the streak real is
  // yesterday either way. The constant keeps meaning what it says.
  let zeroPassStreak = 0;
  if (passedTotal[passedTotal.length - 1] === 0) {
    // Today contributed nothing, so start from yesterday — today's zero is
    // UNOBSERVED, not measured. Counting it would add a permanent +1 to this
    // streak and quietly turn ZERO_PASS_ERROR_DAYS = 3 into an effective 2.
    for (let i = passedTotal.length - 2; i >= 0 && passedTotal[i] === 0; i--) zeroPassStreak++;
  }
  // else: a pass landed today, so there is no streak at all — the loop is
  // demonstrably landing work and nothing about the preceding days changes
  // that. (Dropping the trailing day unconditionally would have thrown this
  // proof away and alarmed on a loop that had just succeeded.)

  const readable = [!digestNull && 'digest-autofix ledger', !backlogNull && 'backlog-drain ledger', !linearNull && 'Linear'].filter(Boolean);
  const partialNote = linearNull
    ? (digestNull ? ' (digest-autofix ledger unreadable here — backlog-drain only)'
      : backlogNull ? ' (backlog-drain ledger unreadable here — digest-autofix only)' : '')
    : ` (sources: ${readable.join(', ')})`;

  if (zeroDispatchStreak >= ZERO_DISPATCH_ERROR_DAYS) {
    return {
      name,
      status: 'error',
      message: `Autofix throughput DEAD: 0 dispatches on each of the last ${zeroDispatchStreak} day(s)${partialNote}${unreadableNote} — this is the exact 8/5-8/9 starvation shape (task #1184).`,
    };
  }
  if (zeroPassStreak >= ZERO_PASS_ERROR_DAYS) {
    return {
      name,
      status: 'error',
      message: `Autofix throughput DEAD: 0 passes on each of the last ${zeroPassStreak} day(s)${partialNote}${unreadableNote} — dispatches are launching but nothing is landing.`,
    };
  }

  const dSum = dispatchedTotal.reduce((a, b) => a + b, 0);
  const pSum = passedTotal.reduce((a, b) => a + b, 0);
  // A source being unreadable is partial blindness, not confirmed health —
  // the visible source alone cannot prove the UNREADABLE source isn't
  // starved. 'pass' must mean BOTH sources were actually checked (Codex
  // re-review, task #1225: the earlier version could report 'pass' off one
  // healthy source while the other silently starved).
  if (linearNull && (digestNull || backlogNull)) {
    return {
      name,
      status: 'warn',
      message: `Autofix throughput partially measurable over the last ${windowDays}d${partialNote}${unreadableNote}: ${dSum} dispatched, ${pSum} passed from the readable source — the unreadable source could be starved without this row catching it.`,
    };
  }
  return {
    name,
    status: 'pass',
    message: `Autofix throughput over the last ${windowDays}d: ${dSum} dispatched, ${pSum} passed (net ${dSum - pSum})${unreadableNote}.`,
  };
}

/**
 * Should the digest tell the owner the loop has stopped DISPATCHING?
 *
 * Extracted as a pure function (BRO-3321 follow-up) because it was a bare
 * conditional inside send-morning-digest.js, which reads files and sends mail
 * and so could not be unit tested — and it decides whether the owner gets a
 * red "DEAD" banner, which is exactly the class of decision that has cried
 * wolf before.
 *
 * Two guards, both load-bearing:
 *   - `pendingIssues`: zero dispatches with an EMPTY queue is a healthy fleet
 *     with nothing to fix. ZERO_DISPATCH_ERROR_DAYS is 2, so without this,
 *     two quiet days would email "Autofix throughput DEAD".
 *   - the zero-DISPATCH arm only: the zero-PASS arm asks the same question
 *     assessAutofixEffectiveness already answers, and surfacing both would
 *     render one condition as two banners.
 *
 * @param {{status:string, message:string}|null} row - assessThroughputRow's result
 * @param {{pendingIssues?: number}} opts
 * @returns {string|null} the message to surface, or null to stay quiet
 */
function throughputDeathMessage(row, { pendingIssues = 0 } = {}) {
  if (!pendingIssues) return null;
  if (!row || row.status !== 'error' || typeof row.message !== 'string') return null;
  return /0 dispatches/.test(row.message) ? row.message : null;
}

function appendJsonlLedger(p, entry) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.appendFileSync(p, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
}

function readJsonlLedger(p) {
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { /* skip corrupt line */ }
  }
  return out;
}

// Ground-truth check for whether the marker landed on origin/main — NOT a
// local fs.existsSync(REPO, ...) check. Dispatched sessions run in an
// isolated, per-job git worktree (scripts/lib/bsc-runner.js) entirely
// separate from this checkout, and close-time-verify.js (the gate that
// decides whether a card may move to Done) runs the card's acceptance
// command in a FRESH checkout of origin/main (scripts/lib/
// acceptance-check-core.js) — never the job's own worktree, never this
// process's local disk. A local existsSync check would see the marker as
// permanently absent even on a fully successful fix (Codex adversarial
// review, task #1225).
// @returns {boolean|null} true=present, false=CONFIRMED absent from the tree,
//   null=could not resolve this run (fetch failed, or any other git
//   error) — deliberately distinct from `false`: a transient network/git
//   hiccup must never be scored the same as a confirmed-absent marker, or a
//   genuinely successful canary could be recorded canary-fail on a bad
//   connection alone (Codex re-review, task #1225). Callers must treat null
//   as "still unresolved", same as an in-flight dispatch under the orphan
//   bound — not as failure evidence.
function markerExistsOnOriginMain(dateStr, log = () => {}) {
  const opts = { repo: REPO, log, attempts: 1 };
  if (!fetchOriginMain(opts)) return null;
  return pathExistsOnOriginMain(canaryMarkerRelPath(dateStr), opts);
}

// Stages with no card-filed row: nothing was dispatched, so there is no marker
// or job to resolve. Resolving them anyway ran a git fetch and appended a
// junk canary-fail (BRO-9725 review).
const NEVER_FILED_STAGES = new Set(['not-filed', 'file-failed', 'slot-wait']);

/**
 * Daily driver, called once per morning digest run (fail-soft throughout —
 * never throws, never blocks the digest send, mirrors digest-autofix.js's
 * runAutofix / backlog-drain.js conventions exactly):
 *   1. Resolve YESTERDAY's still-pending canary (marker committed to
 *      origin/main + task completion), appending canary-pass/canary-fail.
 *   2. File + dispatch TODAY's canary if not already filed.
 */
function runAutofixCanary({ dryRun = false, log = () => {}, now = new Date(), loadTasksFn = null, deps = {} } = {}) {
  const ledgerPath = deps.ledgerPath || CANARY_LEDGER_PATH;
  let tasks = [];
  let tasksLoadFailed = false;
  try {
    if (loadTasksFn) tasks = loadTasksFn();
    else { const bn = require('../bsc-next.js'); tasks = bn.loadTasks(bn.TASKS_DIR); }
  } catch (err) {
    tasksLoadFailed = true;
    log(`[autofix-canary] WARN could not load tasks (dedup/resolution degraded): ${String(err.message).slice(0, 120)}`);
  }
  const tasksById = new Map(tasks.map((t) => [String(t.id), t]));

  let ledgerEntries = readJsonlLedger(ledgerPath);
  let dispatchLedgerEntries = [];
  try { dispatchLedgerEntries = dispatchLedger.readEntries(); } catch { /* degrades to card-filed-only stage folding */ }

  // 1. Resolve yesterday's pending canary.
  const yesterday = canaryDateStr(new Date(now.getTime() - 24 * 3600 * 1000));
  const yState = foldCanaryStage({ dateStr: yesterday, canaryLedgerEntries: ledgerEntries, dispatchLedgerEntries, now });
  const alreadyResolved = ledgerEntries.some((e) => e && (e.event === 'canary-pass' || e.event === 'canary-fail') && e.date === yesterday);
  if (tasksLoadFailed) {
    // A broken task-list read must not masquerade as "task not completed" —
    // that would record a false canary-fail for a genuinely successful
    // canary purely because THIS run couldn't read local task state (Codex
    // re-review, task #1225). Defer entirely, same as an unresolved marker
    // check.
    log(`[autofix-canary] ${yesterday} canary: task list unreadable this run — resolution deferred, not evidence of failure`);
  } else if (!alreadyResolved && !NEVER_FILED_STAGES.has(yState.stage)) {
    const markerExists = markerExistsOnOriginMain(yesterday, log); // true | false | null (unresolved)
    // BRO-286: Linear-tracked canaries ('linear:BRO-N' taskIds) have no
    // Notion-mirror task to check — the committed marker + job DONE already
    // prove the pipeline end-to-end, and the Phase-3 board Done-audit is the
    // independent check that the issue itself closed.
    const isLinearCanary = /^linear:/.test(String(yState.taskId || ''));
    const task = (!isLinearCanary && yState.taskId) ? tasksById.get(String(yState.taskId)) : null;
    const taskCompleted = isLinearCanary ? true : !!(task && task.status === 'completed');
    if (yState.stage === 'job-done' && markerExists === true && taskCompleted) {
      if (!dryRun) appendJsonlLedger(ledgerPath, { event: 'canary-pass', date: yesterday, taskId: yState.taskId });
      log(`[autofix-canary] ${yesterday} canary PASSED (marker committed to origin/main, task completed)`);
    } else if (markerExists === null) {
      // A git fetch/check failure is NOT evidence of absence — resolving on
      // this signal alone could fail a genuinely successful canary over a
      // transient network hiccup (Codex re-review, task #1225).
      log(`[autofix-canary] ${yesterday} canary: could not confirm marker state on origin/main this run — resolving next run`);
    } else {
      // Still genuinely in flight (dispatched/job-done but under the orphan
      // bound, marker not yet visible) — don't call it a failure prematurely.
      const filed = ledgerEntries.find((e) => e && e.event === 'card-filed' && e.date === yesterday);
      const ageH = filed ? (now.getTime() - new Date(filed.ts).getTime()) / 3600e3 : Infinity;
      if (ageH < ORPHAN_TIMEOUT_H && yState.stage !== 'job-failed') {
        log(`[autofix-canary] ${yesterday} canary still in flight at stage "${yState.stage}" (${ageH.toFixed(1)}h old) — resolving next run`);
      } else {
        if (!dryRun) {
          appendJsonlLedger(ledgerPath, {
            event: 'canary-fail', date: yesterday, taskId: yState.taskId,
            stage: wasRefusedByDiskPressure(dispatchLedgerEntries, yState.taskId) ? 'disk-pressure' : yState.stage,
            note: markerExists ? 'marker on origin/main but task not marked completed' : 'marker never landed on origin/main',
          });
        }
        log(`[autofix-canary] ${yesterday} canary FAILED at stage "${yState.stage}"`);
      }
    }
    ledgerEntries = readJsonlLedger(ledgerPath);
  }

  // 2. File + dispatch today's canary.
  const today = canaryDateStr(now);
  const { shouldFile } = planCanaryDispatch({ ledgerEntries, dateStr: today });
  if (!shouldFile) return { filed: false, reason: 'already filed today' };
  if (dryRun) return { filed: false, reason: 'dry-run' };
  return fileAndDispatchCanary({ today, tasks, ledgerEntries, dispatchLedgerEntries, log, deps });
}

/**
 * File + dispatch today's canary — shared by the morning run and
 * retryWaitingCanary so the two paths cannot drift. Checks the Mac job limit
 * FIRST (BRO-9725): with no free slot nothing is filed or dispatched, one
 * slot-wait row is recorded, and the day's attempt is kept for a later pass.
 * runJob's own lease order (mac-job-limit.jobToWaitFor) stays the final
 * arbiter, so a racing starter can still win the slot after this check.
 */
function fileAndDispatchCanary({ today, tasks = [], ledgerEntries = [], dispatchLedgerEntries = [], log = () => {}, deps = {} }) {
  const {
    freeJobSlotsFn = freeJobSlots,
    fileCardFn = fileCard,
    dispatchFn = dispatchDetached,
    ledgerPath = CANARY_LEDGER_PATH,
  } = deps;
  let slots;
  try { slots = freeJobSlotsFn(); } catch (err) {
    slots = Infinity; // fail-open: runJob still enforces the limit
    log(`[autofix-canary] WARN could not read free job slots (${String(err.message).slice(0, 80)}) — dispatching anyway`);
  }
  if (slots <= 0) {
    if (!ledgerEntries.some((e) => e && e.event === SLOT_WAIT_EVENT && e.date === today)) {
      appendJsonlLedger(ledgerPath, { event: SLOT_WAIT_EVENT, date: today });
    }
    log(`[autofix-canary] ${today} canary waiting for a free job slot (Mac job limit) — nothing filed; bsc-reconcile retries later today`);
    return { filed: false, dispatched: false, reason: 'waiting for a free job slot' };
  }

  const title = canaryCardTitle(today);
  // Live task-list cross-check BEFORE filing (same reasoning as
  // digest-autofix.js's matchOpenTask): the ledger-only dedup above only
  // catches a card THIS process already recorded. A prior run whose sync
  // lagged (filed the card, but resolved no taskId before this run started —
  // see the sync-lag branch below) would otherwise re-file a duplicate every
  // morning until sync finally caught up. An open task with today's exact
  // title is authoritative regardless of what our own ledger says.
  const existingTask = tasks.find((t) => t && (t.status === 'pending' || t.status === 'in_progress') && t.subject === title);
  if (existingTask) {
    appendJsonlLedger(ledgerPath, { event: 'card-filed', date: today, taskId: String(existingTask.id) });
    // Was it actually dispatched? A prior run's sync-lag branch (below) can
    // leave a card filed+synced with NO spawn ever attempted — backfilling
    // the ledger without checking would strand that canary at 'card-filed'
    // forever (Codex re-review, task #1225: found via a matching taskId with
    // no card-filed entry yet still not dispatched).
    const alreadySpawned = !!findCanarySpawn(dispatchLedgerEntries, String(existingTask.id), new Date(0).toISOString());
    if (alreadySpawned) {
      log(`[autofix-canary] today's canary already has an open, dispatched task (#${existingTask.id}) — backfilling ledger only`);
      return { filed: true, dispatched: false, taskId: String(existingTask.id), reason: 'already dispatched' };
    }
    log(`[autofix-canary] today's canary has an open, never-dispatched task (#${existingTask.id}) from a prior sync-lag run — dispatching now`);
    try {
      // allowAutofixFiled (BRO-2499): this is the canary's own card, which
      // autofixFiledIssueGuard refuses by title/provenance. Passed on both
      // branches even though this one resolves to a legacy numeric task id
      // (bsc-next path, where dispatchDetached never appends the flag) — so
      // if the sync-lag branch is ever repointed to a `linear:` id it stays
      // dispatchable instead of silently starting to refuse.
      // allowAutomationParked (BRO-3060): same reasoning, second guard —
      // fileCard's --park also means this card carries PARKED_SENTINEL,
      // which autofixFiledIssueGuard's waiver does NOT cover.
      dispatchFn(existingTask.id, log, 0, null, { allowAutofixFiled: true, allowAutomationParked: true });
      return { filed: true, dispatched: true, taskId: String(existingTask.id) };
    } catch (err) {
      log(`[autofix-canary] WARN dispatch spawn failed for canary #${existingTask.id}: ${String(err.message).slice(0, 120)}`);
      return { filed: true, dispatched: false, taskId: String(existingTask.id) };
    }
  }

  // BRO-286: fileCard files a Linear issue and returns its identifier
  // immediately — the old syncTasks → reload → title-match → sync-lag dance
  // existed only because Notion card ids had to round-trip through the task
  // mirror to become dispatchable numbers. The Linear identifier is
  // dispatchable the moment it exists.
  const filedIssue = fileCardFn(title, buildCanaryCardNotes(today), { log });
  if (!filedIssue.ok) {
    appendJsonlLedger(ledgerPath, { event: 'card-file-failed', date: today });
    return { filed: false, reason: 'card create failed' };
  }
  const canaryTaskId = `linear:${filedIssue.identifier}`;

  // Claim BEFORE dispatch (BRO-9725 review): narrows the window in which an
  // overlapping digest run and reconcile retry both dispatch (fileCard's title
  // dedup already prevents a duplicate card; runJob's lease refuses a second job).
  appendJsonlLedger(ledgerPath, { event: 'card-filed', date: today, taskId: canaryTaskId });
  try {
    // allowAutofixFiled (BRO-2499) — the canary card is titled
    // "CANARY: touch ..." and carries digest-autofix's PARKED provenance, so
    // autofixFiledIssueGuard would refuse it without this waiver. This is the
    // live path: without it the daily end-to-end canary never dispatches.
    // allowAutomationParked (BRO-3060) — that same PARKED provenance is ALSO
    // headless-dispatchability.js's independent PARKED_SENTINEL blocker,
    // which autofixFiledIssueGuard's waiver never covered: the canary was
    // dispatching itself into a guaranteed refusal every day.
    dispatchFn(canaryTaskId, log, 0, null, { allowAutofixFiled: true, allowAutomationParked: true });
    return { filed: true, dispatched: true, taskId: canaryTaskId };
  } catch (err) {
    log(`[autofix-canary] WARN dispatch spawn failed for canary ${canaryTaskId}: ${String(err.message).slice(0, 120)}`);
    return { filed: true, dispatched: false, taskId: canaryTaskId };
  }
}

/**
 * BRO-9725: the cheap later pass, run every bsc-reconcile tick (5 min).
 * - Waiting (slot-wait today, nothing filed): file + dispatch once a slot is
 *   free. Same UTC day only — a day that never got a slot stays 'slot-wait'
 *   (a warn row) and tomorrow's digest files fresh. Stops after a
 *   card-file-failed so a Linear outage is not retried every 5 minutes.
 * - Filed today but refused by the Mac job limit: re-dispatch (no refile).
 * Otherwise one ledger read (plus a dispatch-ledger read once filed today).
 * The tasks-mirror (existingTask) branch is legacy-numeric only; Linear
 * canaries never reach it, so the retry passes no task list.
 */
function retryWaitingCanary({ now = new Date(), log = () => {}, dryRun = false, deps = {} } = {}) {
  const ledgerPath = deps.ledgerPath || CANARY_LEDGER_PATH;
  const today = canaryDateStr(now);
  const ledgerEntries = readJsonlLedger(ledgerPath);
  const onToday = (ev) => ledgerEntries.filter((e) => e && e.event === ev && e.date === today);
  const filed = onToday('card-filed')[0];
  if (filed) return redispatchRefusedCanary({ today, filed, redispatches: onToday(SLOT_REDISPATCH_EVENT).length, log, dryRun, deps });
  if (!onToday(SLOT_WAIT_EVENT).length) return { acted: false, reason: 'nothing waiting' };
  if (onToday('card-file-failed').length) return { acted: false, reason: 'filing failed today' };
  if (dryRun) return { acted: false, reason: 'dry-run' };
  const r = fileAndDispatchCanary({ today, ledgerEntries, log, deps });
  return { acted: !!r.filed, ...r };
}

// Filed today, but runJob refused it for the Mac job limit (another starter
// took the slot between our check and the job start). Re-dispatch the same
// card once a slot is free; capped per day so a refusal loop stays bounded.
function redispatchRefusedCanary({ today, filed, redispatches, log, dryRun, deps }) {
  const {
    freeJobSlotsFn = freeJobSlots,
    dispatchFn = dispatchDetached,
    readDispatchLedgerFn = () => dispatchLedger.readEntries(),
    ledgerPath = CANARY_LEDGER_PATH,
  } = deps;
  if (redispatches >= MAX_SLOT_REDISPATCHES_PER_DAY) return { acted: false, reason: 'redispatch cap reached' };
  let dispatchEntries;
  try { dispatchEntries = readDispatchLedgerFn(); } catch { return { acted: false, reason: 'dispatch ledger unreadable' }; }
  if (!wasRefusedByJobLimit(dispatchEntries, filed.taskId)) return { acted: false, reason: 'already filed today' };
  let slots;
  try { slots = freeJobSlotsFn(); } catch { slots = Infinity; }
  if (slots <= 0) return { acted: false, reason: 'no free job slot' };
  if (dryRun) return { acted: false, reason: 'dry-run' };
  appendJsonlLedger(ledgerPath, { event: SLOT_REDISPATCH_EVENT, date: today, taskId: filed.taskId });
  try {
    dispatchFn(filed.taskId, log, 0, null, { allowAutofixFiled: true, allowAutomationParked: true });
  } catch (err) {
    log(`[autofix-canary] WARN redispatch failed for canary ${filed.taskId}: ${String(err.message).slice(0, 120)}`);
    return { acted: true, filed: true, dispatched: false, taskId: filed.taskId, redispatch: true };
  }
  log(`[autofix-canary] ${today} canary ${filed.taskId} was refused by the Mac job limit — re-dispatched (${redispatches + 1}/${MAX_SLOT_REDISPATCHES_PER_DAY})`);
  return { acted: true, filed: true, dispatched: true, taskId: filed.taskId, redispatch: true };
}

module.exports = {
  throughputDeathMessage,
  linearIssuesToLedgerRows,
  fetchPipelineIssues,
  PIPELINE_TITLE_PREFIXES,
  PIPELINE_DESCRIPTION_MARKERS,
  CANARY_LEDGER_PATH,
  CANARY_TITLE_PREFIX,
  ZERO_DISPATCH_ERROR_DAYS,
  ZERO_PASS_ERROR_DAYS,
  THROUGHPUT_WINDOW_DAYS,
  canaryDateStr,
  canaryMarkerRelPath,
  canaryCardTitle,
  buildCanaryCardNotes,
  planCanaryDispatch,
  foldCanaryStage,
  wasRefusedByDiskPressure,
  assessCanaryRow,
  assessThroughputRow,
  runAutofixCanary,
  fileAndDispatchCanary,
  retryWaitingCanary,
  SLOT_WAIT_EVENT,
  SLOT_REDISPATCH_EVENT,
  MAX_SLOT_REDISPATCHES_PER_DAY,
  wasRefusedByJobLimit,
  isPathAbsentFromTreeError,
  readJsonlLedger,
  appendJsonlLedger,
};
