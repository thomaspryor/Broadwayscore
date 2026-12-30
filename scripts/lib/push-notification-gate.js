#!/usr/bin/env node
'use strict';
/**
 * Should a PushNotification call reach the owner's phone? (BRO-10338)
 *
 * Owner, 2026-12-30: "Why do I keep getting many of these notifications every
 * day on my phone. They're annoying." Scheduled runs sent "finished, nothing
 * needed" pushes themselves, which a task's own notification setting does not
 * stop. Denied: a scheduled run's <routine_summary>, or any message that says
 * nothing is needed, when it names no owner action. Everything else passes.
 *
 * CLI (used by .claude/hooks/block-prompting-remote-tools.sh): hook JSON on
 * stdin; prints a deny decision or nothing. Fails open.
 */

// Removed before looking for an ask, so "ACTION NEEDED: none" is not one and
// "ACTION NEEDED: approve the send. Nothing else needed." still is.
const QUIET_RE = new RegExp([
  String.raw`(action|decision|input|reply|approval)s? (needed|required)( from you)? *[:–—-]+ *(none|nothing)\b`,
  String.raw`you need to( do)?: *(none|nothing)\b`,
  String.raw`(nothing|no (further |other )?(action|decision|input|reply|approval)s?)( else)?( is| are| was)? (needed|required)( from (you|the owner)| on your (end|side|part))?( (right now|now|at this time|today|tonight))?(?= *([.!,;:<)–—-]|$))`,
  String.raw`(nothing|no action) for you to do`,
  String.raw`nothing( else)? (that )?you need to do`,
  String.raw`you (don't|do not) (need|have) to do anything`,
  String.raw`no need to do anything`,
  String.raw`nothing( is)? waiting (on|for) you`,
  String.raw`nothing needs you\b`,
  String.raw`none needs? (you\b|your [a-z]+)`,
].join('|'), 'g');

const ASK_RE = /(action|decision|input|reply|approval) (needed|required)|needs? you\b|you need to|waiting (on|for) you|your (yes|ok|approval|answer|decision|reply)|please (approve|reply|answer|choose|pick|confirm|check|sign)/;

const DENY_REASON = 'Blocked: this would ping the owner\'s phone to say nothing is needed (BRO-10338, owner 2026-12-30: "Why do I keep getting many of these notifications every day on my phone. They\'re annoying."). If nothing is needed from the owner, do not reword it or retry: put the result in your final reply and end the turn without a push. An ordinary question goes on its Linear card as DECISION NEEDED. Only if something urgent really needs the owner now, send once more starting "ACTION NEEDED: <what to do>", which passes.';

function shouldDenyPush(message) {
  const m = String(message ?? '').toLowerCase().replace(/’/g, "'").replace(/\*/g, '');
  const rest = m.replace(QUIET_RE, ' ');
  return (/<routine_summary\b/.test(m) || rest !== m) && !ASK_RE.test(rest);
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
