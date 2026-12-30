#!/usr/bin/env node
'use strict';
/**
 * Should a PushNotification call reach the owner's phone? (BRO-10338)
 *
 * Owner, 2026-12-30: "Why do I keep getting many of these notifications every
 * day on my phone. They're annoying." Scheduled runs sent "finished, nothing
 * needed" pushes themselves, which a task's own notification setting does not
 * stop. Denied: a scheduled run's <routine_summary>, or any message that says
 * nothing is needed, unless it carries
 * "ACTION NEEDED: <what>" (or DECISION NEEDED). Everything else passes.
 *
 * CLI (used by .claude/hooks/block-prompting-remote-tools.sh): hook JSON on
 * stdin; prints a deny decision or nothing. Fails open.
 */

// The only thing that counts as an ask is the marker with something after it.
// Guessing at asks in free wording let "No action needed for now" through and
// lost "Top up today"; the deny text names the marker, so a real ask is resent.
const ASK_RE = /(?<!\b(?:no|no further|no other|without) )\b(?:action|decision)s? needed *[:–—-]+\s*(?!none\b|nothing\b|no\b(?!\. ?\d)|not\b|n\/a\b)[a-z0-9"'$£]/;

const QUIET_RE = /\b(?:nothing|no (?:further |other )?(?:action|decision|input|reply|approval)s?)(?: else)?(?: is| are| was)? (?:needed|required)\b|\b(?:action|decision)s? needed *[:–—-]+\s*(?:none|nothing|no|n\/a)\b|\bnothing(?: else)? (?:that )?(?:you need to do|for you to do|needs you|(?:is )?waiting (?:on|for) you)\b|\byou (?:don't|do not) (?:need|have) to do anything\b|\bno need to do anything\b/;

const DENY_REASON = 'Blocked: this would ping the owner\'s phone to say nothing is needed (BRO-10338, owner 2026-12-30: "Why do I keep getting many of these notifications every day on my phone. They\'re annoying."). If nothing is needed from the owner, do not reword it or retry: put the result in your final reply and end the turn without a push. A question that can wait goes on its Linear card as DECISION NEEDED. If the owner really must act now, send once more starting "ACTION NEEDED: <what to do>", which passes.';

function shouldDenyPush(message) {
  const m = String(message ?? '').toLowerCase().replace(/’/g, "'").replace(/\*/g, '');
  return (/<routine_summary\b/.test(m) || QUIET_RE.test(m)) && !ASK_RE.test(m);
}

module.exports = { shouldDenyPush, DENY_REASON };

if (require.main === module) {
  try {
    const input = JSON.parse(require('fs').readFileSync(0, 'utf8'));
    if (shouldDenyPush(input?.tool_input?.message)) {
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: DENY_REASON } }));
    }
  } catch { /* fail open */ }
}
