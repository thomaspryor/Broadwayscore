/**
 * recheck-level-rules.js — what the three-level done rule (BRO-8797, plan BRO-8774 steps 4, 5, 7)
 * decides for a re-checked card. The nightly recheck writes each verdict to its ledger as a
 * `recheck-level-shadow` row (mode field says whether it was enforced). Since BRO-8803 the parts
 * that do not rest on the wording guess are ENFORCED (levelCloseBlock / levelHandoff below); the
 * guessed L2/L3 verdicts are still logged only.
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

const { recheckStampBlockFromCard, parseRecheckAfterFromCard, parseRecheckLevel, RECHECK_AFTER_RE } = require('./recheck-stamp.js');
const { classifyRecheckLevel, stampContext } = require('./recheck-level.js');

const DAY = 86400000;
const L3_ROUTE_AFTER_DAYS = 7;
// Only first-pass miss classes need a graded opening before they read quiet (recurrence-detector
// NO-OPPORTUNITY); any other class passing says nothing about a live event (ship-check, Codex).
const EVENT_AWARE_CMD_RE = /^node scripts\/recurrence-detector\.js\b.*--check-class[= ]\S*missed-at-first-pass/;
// Checks that read a scheduled job's output and exit 3 ("cannot verify") when that output is
// stale or missing, or that check a workflow run directly. Their pass already is the fresh run.
// check-workflow-run-status.js is NOT here (BRO-8803 ship-check, Codex): it reads the newest finished run
// whatever its age, so a green run from before the fix passes. It names its workflow (--workflow), so it
// takes the run-after-the-fix path below instead.
const RUN_EVIDENCE_CMD_RES = Object.freeze([
  /^node scripts\/recurrence-detector\.js\b/,
  /^node scripts\/check-alert-condition-absent\.js\b/,
  /^node scripts\/check-health-row-absent\.js\b/,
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

// ---------------------------------------------------------------------------------------------
// BRO-8803: applying the rule. After 15 nights of shadow rows (2026-12-05..12) only the parts that
// do not rest on the wording guess are enforced (second-opinion: the guess is for counting):
//   (a) a level the author WROTE on the stamp (`LEVEL: L2` / `LEVEL: L3`) whose rule did not say
//       would-close;
//   (b) a job-output check (RUN_EVIDENCE_CMD_RES) that passed less than 48h after the stamp: the
//       output it read may predate the fix (BRO-8894 closed this way and was reopened).
// Guessed L2/L3 verdicts stay logged only. RECHECK_LEVEL_RULES=off|shadow|on (repo variable,
// default on) is the switch; RECHECK_AUTOCLOSE_DISABLED still stops every close.
const LEVEL_RULE_MODES = Object.freeze(['off', 'shadow', 'on']);
function levelRulesMode(env = process.env) {
  const v = String(env.RECHECK_LEVEL_RULES || '').trim().toLowerCase();
  return LEVEL_RULE_MODES.includes(v) ? v : 'on';
}

const LEVEL_BLOCK_PREFIX = 'level rule:';

/**
 * Why the level rule forbids closing this card tonight, or null. PURE.
 * @param {{card:object, cmd:string|null, lv:object|null, now?:number}} o  lv: decideLevelRule's verdict
 */
function levelCloseBlock({ card, cmd = null, lv = null, now = Date.now() } = {}) {
  const c = String(cmd || '').trim();
  if (RUN_EVIDENCE_CMD_RES.some((re) => re.test(c))) {
    // A stamp only in the description has no comment time: its RECHECK-AFTER date (never before the fix)
    // stands in. Conservative, and bounded: it delays the close at most 48h past the date (ship-check).
    const written = stampWrittenMs(card) ?? parseRecheckAfterFromCard(card);
    if (written != null && now - written < RUN_EVIDENCE_MAX_AGE_MS) {
      return `${LEVEL_BLOCK_PREFIX} its check reads a scheduled job's output and the fix is under 48h old, so tonight's pass may have read a run from before the fix`;
    }
  }
  const explicit = parseRecheckLevel(recheckStampBlockFromCard(card));
  if (explicit === 'L2' || explicit === 'L3') {
    if (!lv) return `${LEVEL_BLOCK_PREFIX} LEVEL: ${explicit} is written on the stamp but its rule could not be read tonight`;
    if (lv.verdict !== 'would-close') return `${LEVEL_BLOCK_PREFIX} LEVEL: ${explicit} is written on the stamp and its rule says ${lv.verdict} (${lv.reason})`;
  }
  return null;
}

const NO_EVIDENCE_REASON_RE = /^(?:no workflow named on the card|cannot tell when the fix landed)$/;

/**
 * A hand-off the level rule asks for on a card the author stamped with a level, or null. PURE.
 * Only a card the rule can never close on its own is handed off: a written L2 that names no
 * workflow (or whose fix time is unknown), and a written L3 seven days past its date with no
 * qualifying event. A failed run lookup is not one of them (it blocks tonight only).
 */
function levelHandoff({ card, lv, now = Date.now() } = {}) {
  if (!card || !lv) return null;
  const explicit = parseRecheckLevel(recheckStampBlockFromCard(card));
  // A written L2 still not closable 7 days past its date (no run since the fix, only skipped runs, or its
  // workflow failing) goes to a worker instead of being blocked every night (ship-check: starvation).
  // A failed run listing is never a reason: that is this machine, not the card.
  if (explicit === 'L2' && lv.verdict !== 'would-close' && !lv.needsRuns && !/could not list runs/.test(String(lv.reason || ''))) {
    const due = parseRecheckAfterFromCard(card);
    if (due != null && now - due >= L3_ROUTE_AFTER_DAYS * DAY && !NO_EVIDENCE_REASON_RE.test(String(lv.reason || ''))) {
      return { reason: 'level-no-run', why: `It is stamped LEVEL: L2 and ${Math.floor((now - due) / DAY)} days past its date it still cannot close: ${lv.reason}. Check that the named workflow runs on main and ran green on the fix, then close it with that run as evidence, or fix why it does not run.` };
    }
  }
  if (explicit === 'L2' && lv.verdict === 'unknown' && NO_EVIDENCE_REASON_RE.test(String(lv.reason || ''))) {
    return { reason: 'level-no-evidence', why: `It is stamped LEVEL: L2 (closes only after a green run of its scheduled workflow on the fix) but ${lv.reason}, so the nightly run can never close it. Name the workflow next to the stamp (a .yml file name, or --workflow X on its check), or write LEVEL: L1 if its test alone proves the work.` };
  }
  if (explicit === 'L3' && lv.verdict === 'would-route') {
    const owner = lv.route === 'owner';
    return { reason: owner ? 'level-l3-owner' : 'level-l3-no-event', why: `It is stamped LEVEL: L3 (needs a live event) and ${lv.reason}. It is never closed by a timeout.${owner ? ' The stamp names a decision: ask the owner one plain DECISION NEEDED question (record-owner-answer.js), do not decide it for them.' : ' Check whether the event happened and close it with that evidence, or restamp it with the next real event date.'}` };
  }
  return null;
}

module.exports = {
  decideLevelRule, decideL2, decideL3, namedWorkflow, stampWrittenMs, L3_ROUTE_AFTER_DAYS,
  levelRulesMode, levelCloseBlock, levelHandoff, LEVEL_BLOCK_PREFIX, RUN_EVIDENCE_CMD_RES,
};
