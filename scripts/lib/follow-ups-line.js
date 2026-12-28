'use strict';
// BRO-9330 step 2: a card may not close until the follow-ups it surfaced are filed.
//
// Owner 2026-12-14 ("so many things seem to be dropped"): threads and sessions said
// "do the same for X next" or deferred scope, then closed their card, and the
// follow-up lived only in a transcript nobody reads again. The close step is the one
// place every session passes, so it asks for one line:
//
//   FOLLOW-UPS: none                      (nothing left over)
//   FOLLOW-UPS: none, <why>               (same, with a reason)
//   FOLLOW-UPS: BRO-123, BRO-456          (each leftover filed as its own card)
//
// A line that names leftovers without card ids is not enough: the point is that they
// exist on the board. Advisory until BLOCK_FROM, then the Done gate refuses (exit 5).
// Kill switch: FOLLOW_UPS_GATE_DISABLED=1. Automation that sets LINEAR_DONE_GATE_DISABLED
// is exempt the same way the rest of the Done gate is.

const BLOCK_FROM = '2026-12-21T00:00:00Z';
// Upper-case keyword only (prose "follow-up:" never counts), bold/italic around the
// colon allowed, and the value stays on its own line ([ \t], never \s).
const LINE_RE = /^[ \t>*_-]*FOLLOW-?UPS(?:\*\*|__|\*|_)?[ \t]*:(?:\*\*|__|\*|_)?[ \t]*(.*)$/gm;
// "none" / "nothing" with an optional reason; "none yet" / "none for now" is a leftover.
const NONE_RE = /^(?:none|nothing)\b(?![ \t]*(?:yet|for now)\b)/i;
const CARD_RE = /\bBRO-\d+\b/;
const AUTOMATED_CLOSE_LINE = '\n\nFOLLOW-UPS: none (automated close)';

// The line for a job that knows what it left over (the Codex runner): the cards its leftovers were filed on,
// else none. unfiled: how many optional items its note lists without a card.
function followUpsLine({ cards = [], unfiled = 0 } = {}) {
  if (!cards.length && !unfiled) return AUTOMATED_CLOSE_LINE;
  return `\n\nFOLLOW-UPS: ${cards.join(', ') || 'none'}${unfiled ? `, ${unfiled} optional item(s) listed above were not filed` : ''}`;
}

function stripFences(t) {
  return t.replace(/```[\s\S]*?```/g, '').replace(/~~~[\s\S]*?~~~/g, '');
}

// The newest FOLLOW-UPS line across past comments (oldest first) and this call's own
// comment, which wins. The description is not read: it holds the plan, often quoting
// the template, and its leftovers are only known at close.
function lastFollowUpsLine({ existingComments = [], commentText = '' } = {}) {
  let found = null;
  for (const text of [...existingComments, commentText]) {
    if (typeof text !== 'string' || !text) continue;
    for (const m of stripFences(text).matchAll(LINE_RE)) found = m[1].trim().replace(/^[*_]+|[*_]+$/g, '').trim();
  }
  return found;
}

function evaluateFollowUps(input = {}, { now = new Date(), env = process.env } = {}) {
  if (env.FOLLOW_UPS_GATE_DISABLED === '1') return { ok: true, skipped: 'disabled' };
  const blocking = now.getTime() >= Date.parse(BLOCK_FROM);
  const value = lastFollowUpsLine(input);
  const how =
    'Add one line to the closing comment: "FOLLOW-UPS: none" if nothing is left over, ' +
    'or file each leftover ("do the same for X", deferred scope, a problem you noticed) as its own card ' +
    '(node scripts/linear-brain.js create "<title>" --dispatch|--park "<reason>" --notes "...") and list them: ' +
    '"FOLLOW-UPS: BRO-123, BRO-456".';
  let problem = null;
  if (value === null) problem = 'no FOLLOW-UPS line on this card.';
  else if (!value) problem = 'the FOLLOW-UPS line is empty.';
  else if (!NONE_RE.test(value) && !CARD_RE.test(value)) {
    problem = `the FOLLOW-UPS line names leftovers but no card ("${value.slice(0, 80)}"). A leftover only in a comment gets dropped.`;
  }
  if (!problem) return { ok: true, value };
  return {
    ok: false,
    block: blocking,
    message: `follow-ups (BRO-9330${blocking ? '' : `, advisory until ${BLOCK_FROM.slice(0, 10)}`}): ${problem} ${how}`,
  };
}

module.exports = { evaluateFollowUps, lastFollowUpsLine, BLOCK_FROM, AUTOMATED_CLOSE_LINE, followUpsLine };
