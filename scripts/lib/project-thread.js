'use strict';
/**
 * project-thread.js (BRO-9330): is this session a Claude project thread, and how it asks the owner.
 *
 * In a project thread the owner reads and answers decision cards in the thread itself (owner decision 2026-12-11:
 * thread questions go on a card in the thread, never a DECISION NEEDED line or awaiting-owner tag on Linear unless
 * the thread escalates on purpose after 24 hours). A Linear ask from a thread is a second copy of the question: the
 * owner answers the card, the Linear copy stays open, and the Call Sheet and decision email ask again (BRO-9315,
 * Dec 14 2026: "Looks great" in the thread, "Decision needed" email three hours later).
 */

// THREAD_OWNER_TEXT_DISABLED=1 (the kill switch for reading owner messages in threads, transcript-scan.mjs) also turns
// this off, so a rollback restores the Linear ask instead of leaving a gate nobody can clear.
function isProjectThread(env = process.env) {
  return env.CLAUDE_CODE_ENTRYPOINT === 'remote_projects' && env.THREAD_OWNER_TEXT_DISABLED !== '1';
}

const THREAD_ASK =
  'In a project thread, ask the owner on a decision card in the thread (request_decision) with the screenshots, not on Linear. ' +
  'Their reply or card pick in the thread clears the visual gate (transcript-scan.mjs reads thread owner messages, BRO-9330). ' +
  'Escalate to Linear only on purpose, after 24 hours unanswered on work that cannot wait. ' +
  'If the owner later answers that same escalated question in the thread, record the answer on the Linear card with scripts/record-owner-answer.js so it is not asked again; verify the question and choice first.';

function escalationReminder(issueId, env = process.env) {
  if (!isProjectThread(env) || !/^BRO-\d+$/.test(issueId)) return '';
  return `If the owner answers this escalated question in the thread, verify the question and choice, then record it on ${issueId} using node scripts/record-owner-answer.js ${issueId} --choice <choice> --text "<owner answer>". Visual approvals have special handling; check the recorder's instructions.`;
}

module.exports = { isProjectThread, THREAD_ASK, escalationReminder };
