'use strict';
/**
 * vacuous-verify-comment-guard.js — BRO-7333: stop a session from leaving an
 * open card on an acceptance check that already passes.
 *
 * Root cause of the recurring health row "Data: armed-but-vacuous backlog
 * cards" (BRO-5456, BRO-7007, BRO-7219): BRO-5456 refused a vacuous
 * `test -f <file already on main>` VERIFY at card CREATION only. But the card's
 * effective VERIFY is the NEWEST armed document (verify-gate.js
 * evaluateVerifiability, comments newest-first), and every case after the
 * BRO-5456 fix got its vacuous check later, through a comment:
 *   - BRO-7075: a `report --status=paused` carried "VERIFY: test -f
 *     scripts/lib/email-type-floor.js" (a file its own work had shipped),
 *     superseding the rearm comment that had just fixed it.
 *   - BRO-6917: a paused report plus a `VERIFY (correction): test -f
 *     src/lib/google-one-tap.ts` comment, written on purpose so the nightly
 *     recheck would not close the card while it waited on real traffic.
 *   - BRO-6965: a description `test -f` on a file the work created (honest at
 *     filing), still the card's check after the work landed and the card was
 *     left open.
 * A session pausing on "only observable later" reached for `test -f` on what
 * it had just shipped, because nothing at the comment door said no.
 *
 * This guard runs before linear-session.js report (any status that leaves the
 * card open) and linear-brain.js update --comment post anything:
 *   - the new comment itself arms a vacuous check → refuse;
 *   - the card stays open (paused / in-review) and, after this comment, its
 *     effective check is vacuous → refuse: the report is the moment to either
 *     close the card or name a check that can still fail.
 * Same classifier as the audit, the enricher and the create guard
 * (card-premises-auditor.js classifyVacuousCheck). Fails open on any error or
 * an unresolvable path. LINEAR_COMMENT_VACUOUS_VERIFY_REFUSE=0 downgrades to a
 * warning.
 */

const GUIDANCE = 'Name a check that fails until the work holds: a test or audit that goes red on the problem, '
  + 'check-health-row-absent.js for a health row, check-workflow-run-status.js for a workflow. '
  + 'If only the owner can judge the outcome (a real email, real traffic), write "VERIFY: owner-judgment" with a "DECISION NEEDED:" question or a "RECHECK-AFTER:" date instead. '
  + 'If the work is done, report --status=done.';

const COMMENT_READ_CAP = 250;

function refuseEnabled(env = process.env) {
  return env.LINEAR_COMMENT_VACUOUS_VERIFY_REFUSE !== '0';
}

/**
 * PURE (given existsFn). Why posting `newBody` on this issue would leave it on
 * a check that already passes, or null.
 * @param {object} p
 * @param {string} p.newBody            the comment about to be posted
 * @param {string} [p.description]      the issue description
 * @param {string[]} [p.comments]       existing comment bodies, OLDEST FIRST
 * @param {boolean} p.staysOpen         true when the card is left open by this post
 *                                       (paused / in-review / blocked / comment-only)
 * @param {boolean} [p.checkEffective]  also check the card's effective VERIFY after the post
 *                                       (paused / in-review reports: the card is parked on it)
 * @param {(relPath:string)=>boolean|null} [p.existsFn]
 * @returns {string|null}
 */
function vacuousCommentReason({ newBody, description = '', comments = [], staysOpen, checkEffective = false, existsFn }) {
  if (!staysOpen) return null;
  const { vacuousVerifyReason } = require('./linear-issue-create.js');
  const own = existsFn ? vacuousVerifyReason(newBody || '', existsFn) : vacuousVerifyReason(newBody || '');
  if (own) return `this comment's ${own}. ${GUIDANCE}`;
  // getIssue reads at most 250 comments; past that an older armed comment may be missing,
  // so the inherited check cannot be judged (fail open, never a false refusal).
  if (!checkEffective || (comments || []).length >= COMMENT_READ_CAP) return null;
  const gate = require('./verify-gate.js').evaluateVerifiability(description || '', [...(comments || []), newBody || '']);
  if (!gate.armed || !gate.cmd) return null;
  const line = `VERIFY: ${gate.cmd}`;
  const eff = existsFn ? vacuousVerifyReason(line, existsFn) : vacuousVerifyReason(line);
  if (!eff) return null;
  const where = gate.source === 'description' ? 'the card description' : 'an earlier comment';
  return `the card stays open on its current check (from ${where}): ${eff}. Add a VERIFY line to this report. ${GUIDANCE}`;
}

/** Fail-open wrapper. Returns {refuse:boolean, reason:string|null}. */
function checkVacuousComment(params, env = process.env) {
  let reason = null;
  try {
    reason = vacuousCommentReason(params);
  } catch (e) {
    console.error(`⚠️  vacuous-verify check skipped (fail open): ${String(e && e.message).slice(0, 160)}`);
    return { refuse: false, reason: null, error: e.message };
  }
  return { refuse: !!reason && refuseEnabled(env), reason };
}

module.exports = { vacuousCommentReason, checkVacuousComment, refuseEnabled, GUIDANCE, COMMENT_READ_CAP };
