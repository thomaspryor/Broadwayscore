'use strict';
// person-hold-ok-file decision-needed: guard that refuses cards which hold for the owner without a question; it asks nothing itself
// BRO-9605: a session that files a card marked "VERIFY: owner-judgment" with no
// "DECISION NEEDED: <question>" line leaves it in limbo: no check command to run and
// nothing the owner is emailed about. The "Dispatch: owner-judgment cards without owner
// notification" health row filed a fresh card for that 3 times in 30 days (BRO-7952,
// BRO-8956, BRO-9544). Refuse it at creation instead. Session filers only (same scope as
// mac-only-marker.macParkRefused / prose-date-wait.parkRefusedForProse).
const { OWNER_JUDGMENT_RE } = require('./owner-judgment-marker.js');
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

const OWNER_JUDGMENT_REFUSAL = 'CARD-REFUSED: this card says "VERIFY: owner-judgment" but asks the owner nothing, so nobody is emailed and it sits in limbo (BRO-9605). Add a line "DECISION NEEDED: <plain-English question>" with the options and your recommendation to --notes (docs/owner-email-guidelines.md), or give it a safe VERIFY command instead.';

module.exports = { ownerJudgmentParkRefused, OWNER_JUDGMENT_REFUSAL };
