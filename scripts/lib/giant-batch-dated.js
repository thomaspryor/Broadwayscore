'use strict';
/**
 * giant-batch-dated.js — PURE rules for the one-off "settle every dated card now"
 * batch (BRO-8995, owner-approved 2026-12-08 on BRO-8774).
 *
 * A dated card (a RECHECK-AFTER stamp) normally waits for its date before the nightly
 * recheck runs its check. This batch runs the check now and decides per card:
 *   close      the card's real test passed on fresh origin/main
 *   keep       the check needs more time (a quiet window not yet over), the check could
 *              not give a verdict, or the command is too generic to prove the work
 *   handback   the check really failed: back to Todo with the output (BRO-8966 path)
 *   skip       never touched: an owner question, money/spend/accounts/emails/public
 *              posts, a card being worked, or a card a sibling batch owns
 *
 * The driver is scripts/board-giant-batch-dated.js; the test reading the ledger is
 * tests/unit/board-giant-batch-dated.test.mjs.
 */

const LEDGER_REL = 'data/audit/board-giant-batch-dated-2026-12.jsonl';
const DATED_CATEGORIES = Object.freeze(['dated-future', 'dated-past', 'dated-past-failed']);
// Never touched by this batch (BRO-8995 parent note).
const NEVER_TOUCH = Object.freeze(['BRO-8774', 'BRO-8995', 'BRO-8996', 'BRO-8997']);

// Money, spend, accounts, real-person emails, public posts. Matched on the title, where
// the card says what it is about. Deliberately broad: a wrong skip costs one open card,
// a wrong close costs the owner's trust.
const MONEY_RE = /\b(money|spend|spending|spenders?|cost|costs|budget|billing|billed|invoice|payment|price|pricing|plan[- ]limit|free plan|subscri\w*|accounts?|e-?mails?|newsletter|broadcasts?|social|autopost|tweet|public post|donor|sponsor|revenue|commercial|recoup\w*|capitali[sz]ation|\$\d)/i;
// An owner question: a DECISION NEEDED block or an owner hold, on the card or in a comment.
const OWNER_RE = /DECISION NEEDED|OWNER-QUESTION|owner question|waiting on (the )?owner|needs the owner|owner'?s? (yes|answer|call)/i;
// Board traits that mean "this one is the owner's": held for an answer, or a real block.
const OWNER_TRAITS = Object.freeze(['waiting-owner', 'owner-question-unclear', 'parked-real-block', 'parked-owner-wording', 'owner-gated-no-question', 'being-worked']);

/** Why this card must not be touched, or null. card: mapIssueToCard shape + traits. */
function exclusionReason(card, { heldParkLine = () => false } = {}) {
  if (!card) return 'no card';
  if (NEVER_TOUCH.includes(card.id)) return 'owned by another batch or the parent card';
  if (card.stateType && !['backlog', 'unstarted'].includes(card.stateType)) return `being worked (${card.status || card.stateType})`;
  const traits = Array.isArray(card.traits) ? card.traits : [];
  const ownerTrait = traits.find((t) => OWNER_TRAITS.includes(t));
  if (ownerTrait) return `owner trait: ${ownerTrait}`;
  if (MONEY_RE.test(String(card.name || ''))) return `money/accounts/email/post: "${String(card.name).match(MONEY_RE)[0]}"`;
  if (OWNER_RE.test(String(card.notes || ''))) return 'owner question in the description';
  if (heldParkLine(card.notes)) return 'held park line (owner hold)';
  if ((card.comments || []).some((c) => OWNER_RE.test(String(c)))) return 'owner question in a comment';
  return null;
}

/** "last case 12d ago, needs 21" from a recurrence --check-class run, or null. */
function parseStreak(detail) {
  const s = String(detail || '');
  let m = s.match(/last case (\d+)d ago, needs (\d+)/);
  if (m) return { quietDays: Number(m[1]), needDays: Number(m[2]), unit: 'days' };
  m = s.match(/had a new case (\d+) day\(s\) ago .*needs (\d+) quiet days/);
  if (m) return { quietDays: Number(m[1]), needDays: Number(m[2]), unit: 'days' };
  // check-alert-condition-absent.js: "last fired <iso> (7.8h ago, within 168h)". Days, fractional.
  m = s.match(/last fired \S+ \(([\d.]+)h ago, within (\d+)h\)/);
  if (m) return { quietDays: Number(m[1]) / 24, needDays: Number(m[2]) / 24, unit: 'hours' };
  return null;
}

// Checks whose failure can mean "the quiet window has not run out yet" rather than "broken".
const isStreakCommand = (cmd) => /recurrence-detector\.js --check-class |check-alert-condition-absent\.js /.test(String(cmd || ''));

/**
 * The decision for one card. PURE.
 * @param {{card:object, cmd:string|null, strong:boolean, prepassed:boolean, commentedAfterStamp?:boolean, result:{status:string,detail?:string|null}|null,
 *          stampAtMs:number|null, nowMs:number}} o
 * @returns {{action:'close'|'keep'|'handback', why:string}}
 */
function decide({ cmd, strong, prepassed = false, commentedAfterStamp = false, result, stampAtMs = null, nowMs = Date.now() }) {
  if (!cmd) return { action: 'keep', why: 'no runnable acceptance command on the card' };
  if (!result) return { action: 'keep', why: 'check was not run' };
  const detail = String(result.detail || '');
  if (result.status === 'pass') {
    if (/retry/i.test(detail)) return { action: 'keep', why: 'passed only on the flake retry, not proof' };
    if (!strong) return { action: 'keep', why: 'check passes, but it is a generic check (file exists, whole build or whole data validation), not proof of this card' };
    if (prepassed) return { action: 'keep', why: 'VERIFY-PREPASSED: this command passed before the work, so a pass proves nothing' };
    // The nightly rule (commentsAfterStampBlockClose): a person or session wrote on the card after its stamp, so the
    // stamp's test may no longer be the whole story (BRO-8949: an owner decision landed after it). Gemini ship-check finding.
    if (commentedAfterStamp) return { action: 'keep', why: 'check passes, but someone commented after the RECHECK-AFTER stamp, so the test may not be the whole proof' };
    return { action: 'close', why: 'real test passed on fresh origin/main' };
  }
  if (result.status === 'fail') {
    const streak = isStreakCommand(cmd) ? parseStreak(detail) : null;
    if (streak) {
      const lastCaseMs = nowMs - streak.quietDays * 86400000;
      const shown = (n) => (Number.isInteger(n) ? n : n.toFixed(1));
      // A case AFTER the fix was stamped means the fix did not hold: a real failure.
      // Whole days (recurrence) are floored, so allow one day of slack; alert hours are exact.
      const slackMs = streak.unit === 'days' ? 86400000 : 0;
      if (stampAtMs != null && lastCaseMs > stampAtMs + slackMs) {
        return { action: 'handback', why: `the problem came back after the fix: last case ${shown(streak.quietDays)} day(s) ago, after the RECHECK-AFTER stamp` };
      }
      // Owner correction 2026-12-08 (relayed by the parent session): close ONLY on a passing real
      // test. A window that has not run out stays open, however much of it has passed.
      return { action: 'keep', why: `needs time: quiet ${shown(streak.quietDays)} of ${shown(streak.needDays)} days, no case since the fix; its check passes once the window runs out` };
    }
    return { action: 'handback', why: `check failed: ${detail.slice(0, 300)}` };
  }
  return { action: 'keep', why: `no verdict: ${detail.slice(0, 300) || result.status}` };
}

function buildKeepComment({ cmd, sha, detail, why, now = new Date() }) {
  return [
    `Giant dated-card batch (BRO-8995) ran this card's check on ${now.toISOString().slice(0, 10)} and left it open.`,
    `Command: \`${cmd || '(none)'}\``,
    `Commit: ${sha || 'unknown'}`,
    `Output: ${String(detail || '').trim().slice(0, 300) || '(none)'}`,
    `Why still open: ${why}.`,
  ].join('\n');
}

module.exports = { LEDGER_REL, DATED_CATEGORIES, NEVER_TOUCH, MONEY_RE, OWNER_RE, OWNER_TRAITS, exclusionReason, parseStreak, isStreakCommand, decide, buildKeepComment };
