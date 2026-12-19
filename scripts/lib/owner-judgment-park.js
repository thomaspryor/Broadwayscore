'use strict';
// BRO-9605: a session that files a card marked "VERIFY: owner-judgment" with no
// "DECISION NEEDED: <question>" line leaves it in limbo: no check command to run and
// nothing the owner is emailed about. The "Dispatch: owner-judgment cards without owner
// notification" health row filed a fresh card for that 3 times in 30 days (BRO-7952,
// BRO-8956, BRO-9544). Refuse it at creation instead. Session filers only (same scope as
// mac-only-marker.macParkRefused / prose-date-wait.parkRefusedForProse).
const { OWNER_JUDGMENT_RE } = require('./owner-judgment-marker.js');
const { extractDecisionQuestion } = require('./owner-decision-notify.js');

function ownerJudgmentParkRefused({ source, notes, env } = {}) {
  if (typeof source === 'string' || (env && env.GITHUB_WORKFLOW)) return false;
  const text = String(notes || '');
  if (!OWNER_JUDGMENT_RE.test(text)) return false;
  return !extractDecisionQuestion(text);
}

const OWNER_JUDGMENT_REFUSAL = 'CARD-REFUSED: this card says "VERIFY: owner-judgment" but asks the owner nothing, so nobody is emailed and it sits in limbo (BRO-9605). Add a line "DECISION NEEDED: <plain-English question>" with the options and your recommendation to --notes (docs/owner-email-guidelines.md), or give it a safe VERIFY command instead.';

module.exports = { ownerJudgmentParkRefused, OWNER_JUDGMENT_REFUSAL };
