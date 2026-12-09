'use strict';
/**
 * pull-quote-pick-list (BRO-8678): last step when the model's pull quote is still over
 * MAX_QUOTE_LENGTH after the length-hint retry (it keeps returning the critic's best,
 * single, 310-560 character sentence). Instead of shipping a heuristic fallback line
 * (Inter Alia / Talkin' Broadway showed a plot summary), the model picks from a numbered
 * list of the review's sentences that already fit the length bounds.
 *
 * Pure (CLAUDE.md §15): prompt builder and reply parser only. The extractor owns the
 * model call, the guards on the chosen sentence and the negative-cache stamp.
 */

const PICK_SYSTEM_PROMPT = `You choose one sentence from a numbered list of sentences taken from a theatre review. Pick the sentence that best states the critic's own overall verdict on the named production: its quality, its performances, its direction or its writing.
Rules:
- Prefer a sentence that judges the production over one that summarises the plot or describes the set.
- The sentence must make sense on its own, out of context.
- Answer with the number only. If no sentence is a verdict on the named production, answer 0.`;

function buildPickUserPrompt(showTitle, sentences) {
  const title = String(showTitle || 'this show').trim() || 'this show';
  const lines = sentences.map((s, i) => `${i + 1}. ${s}`).join('\n');
  return `Named production: ${title}\n\nSentences:\n${lines}\n\nWhich number best states the critic's verdict on ${title}? Answer with the number only (0 if none).`;
}

/** @returns {number|null} 0-based index into the list, or null when the reply picks none / is unreadable. */
function parsePickReply(reply, count) {
  const m = String(reply == null ? '' : reply).trim().match(/^(?:answer\s*:?\s*)?(\d{1,3})\.?$/i);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return n >= 1 && n <= count ? n - 1 : null;
}

module.exports = { PICK_SYSTEM_PROMPT, buildPickUserPrompt, parsePickReply };
