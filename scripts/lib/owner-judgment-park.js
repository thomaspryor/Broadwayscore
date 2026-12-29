'use strict';
// person-hold-ok-file decision-needed: guard that refuses cards which hold for the owner without a question; it asks nothing itself
// BRO-9605: a session that files a card marked "VERIFY: owner-judgment" with no
// "DECISION NEEDED: <question>" line leaves it in limbo: no check command to run and
// nothing the owner is emailed about. The "Dispatch: owner-judgment cards without owner
// notification" health row filed a fresh card for that 3 times in 30 days (BRO-7952,
// BRO-8956, BRO-9544). Refuse it at creation instead. Session filers only (same scope as
// mac-only-marker.macParkRefused / prose-date-wait.parkRefusedForProse).
const { OWNER_JUDGMENT_RE } = require('./owner-judgment-marker.js');
const { parseRecheckAfter } = require('./recheck-stamp.js');
const { extractDecisionQuestion } = require('./owner-decision-notify.js');
const { evaluateVerifiability } = require('./verify-gate.js');

// Line-anchored: a sentence or code span that merely quotes the marker is not the marker.
const MARKER_LINE_RE = /^[ \t*_-]*VERIFY(?:\*\*)?(?:[ \t]*\(correction\))?:\s*owner-judgment/im;

function ownerJudgmentParkRefused({ park, source, notes, env } = {}) {
  // Only a parked card waits on the owner: --self / --dispatch cards are worked by a session or worker.
  if (typeof park !== 'string') return false;
  if ((env && env.GITHUB_WORKFLOW) || (typeof source === 'string' && /^workflow:/.test(source))) return false;
  // a fenced code block that quotes the marker is not the marker
  const text = String(notes || '').replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1[^\n]*$/gm, '');
  if (!MARKER_LINE_RE.test(text) || !OWNER_JUDGMENT_RE.test(text)) return false;
  if (evaluateVerifiability(text, []).cmd) return false; // a runnable check is not limbo
  return !extractDecisionQuestion(text);
}

// The comment path (BRO-9942, BRO-9636, BRO-10014 were all armed by a comment, which the create check never
// sees). A marker comment needs a question for the owner, a RECHECK-AFTER date, or a runnable check.
function ownerJudgmentCommentRefused({ comment, description, comments, nowMs = Date.now(), env = process.env } = {}) {
  if (env.OWNER_JUDGMENT_COMMENT_REFUSE === '0') return false;
  const text = String(comment || '').replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1[^\n]*$/gm, '');
  if (!MARKER_LINE_RE.test(text)) return false;
  if (evaluateVerifiability(text, []).cmd) return false;
  if (extractDecisionQuestion(text) || extractDecisionQuestion(String(description || ''))) return false;
  // A date long past routes nobody (48h: the recheck's own grace).
  return ![text, description, ...(comments || [])].some((t) => {
    const stamp = parseRecheckAfter(String(t || ''));
    return stamp != null && stamp + 48 * 3600000 > nowMs;
  });
}

const OWNER_JUDGMENT_COMMENT_REFUSAL = 'CARD-REFUSED: "VERIFY: owner-judgment" with no "DECISION NEEDED: <question>" and no "RECHECK-AFTER: YYYY-MM-DD" leaves the card where nobody is asked and no worker takes it (BRO-9605). Nothing was written. If you are waiting on an event, add the RECHECK-AFTER date; if the owner must decide, add the question; otherwise name a real VERIFY command.';

const OWNER_JUDGMENT_REFUSAL = 'CARD-REFUSED: this card says "VERIFY: owner-judgment" but asks the owner nothing, so nobody is emailed and it sits in limbo (BRO-9605). Add a line "DECISION NEEDED: <plain-English question>" with the options and your recommendation to --notes (docs/owner-email-guidelines.md), or give it a safe VERIFY command instead.';

module.exports = { ownerJudgmentParkRefused, OWNER_JUDGMENT_REFUSAL, ownerJudgmentCommentRefused, OWNER_JUDGMENT_COMMENT_REFUSAL };
