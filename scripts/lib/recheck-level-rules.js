/**
 * recheck-level-rules.js — what the three-level done rule (BRO-8797, plan BRO-8774 steps 4, 5, 7)
 * WOULD do with a re-checked card. SHADOW ONLY: the nightly recheck writes each verdict to its
 * ledger as a `recheck-level-shadow` row and acts on none of them. After 7 nights of rows the
 * would-close / would-route verdicts are compared with what really happened before any of this
 * is allowed to close or route a card.
 *
 *   L1  its own check passing is the proof (the existing close path; recorded for the count).
 *   L2  close only on a run of the named workflow at or after the fix (the stamp comment's time)
 *       that finished green. No run since, or a skipped / cancelled one, is UNKNOWN, never a pass.
 *   L3  needs a live event. Never closed by a timeout: a pass counts only when the check is
 *       event-aware (recurrence-detector --check-class now needs a graded opening). Seven days
 *       past its date with no close, it is routed: to the owner when the stamp names a decision,
 *       otherwise to a worker.
 *
 * Pure except for the injected `runsFor(workflow)` lookup.
 */

'use strict';

const { recheckStampBlockFromCard, parseRecheckAfterFromCard, RECHECK_AFTER_RE } = require('./recheck-stamp.js');
const { classifyRecheckLevel, stampContext } = require('./recheck-level.js');

const DAY = 86400000;
const L3_ROUTE_AFTER_DAYS = 7;
// Only first-pass miss classes need a graded opening before they read quiet (recurrence-detector
// NO-OPPORTUNITY); any other class passing says nothing about a live event (ship-check, Codex).
const EVENT_AWARE_CMD_RE = /^node scripts\/recurrence-detector\.js\b.*--check-class[= ]\S*missed-at-first-pass/;
// Checks that read a scheduled job's output and exit 3 ("cannot verify") when that output is
// stale or missing, or that check a workflow run directly. Their pass already is the fresh run.
const RUN_EVIDENCE_CMD_RES = Object.freeze([
  /^node scripts\/recurrence-detector\.js\b/,
  /^node scripts\/check-alert-condition-absent\.js\b/,
  /^node scripts\/check-health-row-absent\.js\b/,
  /^node scripts\/check-workflow-run-status\.js\b/,
]);
// Those checks refuse output older than 48h (recurrence-detector STALE_MS, earliest-pass
// LEDGER_MAX_AGE_H, check-health-row-absent MAX_AGE_H). A pass 48h+ after the stamp therefore read
// output written after the fix; sooner, it may be a run from before the fix.
const RUN_EVIDENCE_MAX_AGE_MS = 48 * 3600000;
const OWNER_WORDS_RE = /\bdecision\b|\bowner\b|\bapprov|\bsign-?off\b|\byes\/no\b/i;

/** The workflow file a card names: `--workflow X` on its check, else the first `.yml` near the stamp. */
function namedWorkflow(card, cmd) {
  const c = String(cmd || '');
  const m = c.match(/--workflow(?:=|[ \t]+)([\w.-]+)/);
  if (m) return /\.ya?ml$/.test(m[1]) ? m[1] : `${m[1]}.yml`;
  const y = stampContext(card).match(/\b([\w-]+\.ya?ml)\b/);
  return y ? y[1] : null;
}

/** When the newest stamp was written (the fix landed before it). null when only the body carries it. */
function stampWrittenMs(card) {
  const recs = (card && Array.isArray(card.commentRecords)) ? card.commentRecords : [];
  for (let i = recs.length - 1; i >= 0; i--) {
    if (RECHECK_AFTER_RE.test(String(recs[i].body || ''))) {
      const t = Date.parse(recs[i].createdAt || '');
      return Number.isFinite(t) ? t : null;
    }
  }
  return null;
}

/**
 * @param {{status:string, created_at:string, conclusion:string|null}[]|null} runs  newest first; null = lookup failed
 */
function decideL2({ card, cmd, status, runs, now = Date.now() }) {
  if (status !== 'pass') return { verdict: 'would-wait', reason: 'its check did not pass' };
  if (RUN_EVIDENCE_CMD_RES.some((re) => re.test(String(cmd || '').trim()))) {
    const written = stampWrittenMs(card);
    if (written == null) return { verdict: 'unknown', reason: 'cannot tell when the fix landed' };
    if (now - written < RUN_EVIDENCE_MAX_AGE_MS) return { verdict: 'would-wait', reason: 'the job output it read may predate the fix (stamp under 48h old)' };
    return { verdict: 'would-close', reason: 'its check refuses job output older than 48h, and the fix is older than that, so the pass read a run after the fix' };
  }
  const workflow = namedWorkflow(card, cmd);
  if (!workflow) return { verdict: 'unknown', reason: 'no workflow named on the card' };
  const since = stampWrittenMs(card);
  if (since == null) return { verdict: 'unknown', reason: 'cannot tell when the fix landed', workflow };
  if (!Array.isArray(runs)) return { verdict: 'unknown', reason: `could not list runs of ${workflow}`, workflow, needsRuns: true };
  // Main only: a green run on an old branch says nothing about the fix on main (ship-check).
  const after = runs.filter((r) => r && r.status === 'completed' && (r.head_branch == null || r.head_branch === 'main') && Date.parse(r.created_at) >= since);
  if (!after.length) return { verdict: 'unknown', reason: `no finished run of ${workflow} since the fix`, workflow };
  // The newest finished run that really ran decides: green then red is red (ship-check).
  const ran = after.filter((r) => r.conclusion === 'success' || r.conclusion === 'failure')
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  if (!ran.length) return { verdict: 'unknown', reason: `${workflow} only skipped or was cancelled since the fix`, workflow };
  if (ran[0].conclusion === 'success') return { verdict: 'would-close', reason: `${workflow} ran green on main after the fix (input freshness not checked)`, workflow };
  return { verdict: 'would-wait', reason: `${workflow} failed on its newest run after the fix`, workflow };
}

function decideL3({ card, cmd, status, now }) {
  if (status === 'pass' && EVENT_AWARE_CMD_RE.test(String(cmd || ''))) return { verdict: 'would-close', reason: 'its check only passes after the live event happened' };
  const due = parseRecheckAfterFromCard(card);
  if (due != null && now - due >= L3_ROUTE_AFTER_DAYS * DAY) {
    const toOwner = OWNER_WORDS_RE.test(recheckStampBlockFromCard(card));
    return { verdict: 'would-route', route: toOwner ? 'owner' : 'worker', reason: `${Math.floor((now - due) / DAY)} days past its date with no qualifying event; ${toOwner ? 'names a decision' : 'needs a worker'}` };
  }
  return { verdict: 'would-wait', reason: status === 'pass' ? 'a passing test does not show the live event happened' : 'waiting for its live event' };
}

/**
 * @param {{card:object, cmd:string|null, result:{status?:string, skip?:string}, now?:number,
 *          isSafe?:(c:string)=>boolean, runs?:object[]|null}} o
 * @returns {{level:string, verdict:'would-close'|'would-wait'|'would-route'|'unknown', reason:string, route?:string, workflow?:string}}
 */
function decideLevelRule({ card, cmd = null, result = {}, now = Date.now(), isSafe = () => false, runs = null }) {
  const { level, reason: why } = classifyRecheckLevel(card, { cmd, isSafe });
  const status = result.skip ? null : result.status;
  if (level === 'L1') return { level, verdict: status === 'pass' ? 'would-close' : 'would-wait', reason: why };
  if (level === 'L2') return { level, ...decideL2({ card, cmd, status, runs, now }) };
  return { level, ...decideL3({ card, cmd, status, now }) };
}

module.exports = { decideLevelRule, decideL2, decideL3, namedWorkflow, stampWrittenMs, L3_ROUTE_AFTER_DAYS };
