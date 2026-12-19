'use strict';
// A closing message must never hand the owner a Linear card to close, mark Done or move, nor ask them to approve a
// forced close. The owner does not work the board (owner 2026-12-10: "Why do I keep getting told to close cards
// myself?!"). Incident: the BRO-9044 session's Done move was refused by linear-brain.js's Done gate, the auto-mode
// classifier denied --force, and the session ended "You need to: close BRO-9044 yourself (or re-run the close with a
// force override)". Several sessions that day ended the same way.
//
// Judges only the owner-action block (ownerBlock: the "You need to:" lines and the ACTION NEEDED FROM YOU line), so a
// report that says "I closed BRO-9044" or "the card stays open" passes. Used by owner-steps-stop.mjs (Stop check).
// Pinned by card-close-ask.test.mjs.
const { ownerBlock } = require('./owner-steps.js');

// Targets are anchored to the board so payment cards, support tickets and DNS overrides are not judged (ship-check):
// a BRO id, Linear, a board state ("to Done", "as Paused"), or "the board".
const BOARD_TARGET = String.raw`(?:BRO-\d+|\blinear\b|\b(?:in|to|as|into)\s+(?:done|paused|canceled|cancelled|backlog)\b|\bthe board\b)`;
const BOARD_VERB = String.raw`\b(?:close|mark|move|set|resolve|finish|complete|archive|cancel|put|take|drag)\b`;
const BOARD_RE = new RegExp(String.raw`${BOARD_VERB}[^\n]{0,60}?${BOARD_TARGET}|${BOARD_TARGET}[^\n]{0,40}?${BOARD_VERB}`, 'i');
// A bare "card" only with close/reopen, and not a payment card ("close the card reader", "the card on file").
const BARE_CARD_RE = /\b(?:close|reopen|re-open)\b[^\n]{0,30}?\b(?<!(?:credit|debit|payment|gift|sim|bank) )cards?\b(?!\s+(?:reader|number|on file|details|form))/i;
const CLOSE_IT_RE = /\bclose (?:it|this|that)(?: one)? yourself\b/i;
// A forced close: --force anywhere, "force(d) close/override", or "override" on a line that is about closing a card.
const FORCE_RE = /--force\b|\bforce(?:d)?[ -](?:override|close)\b/i;
const OVERRIDE_RE = /\boverride\b/i;
const CLOSE_CONTEXT_RE = /\bclos(?:e|ing)\b|\bdone gate\b|\bcards?\b|BRO-\d+/i;
// Only a pure reply leaves the closing to the session ("reply yes to close BRO-9044"); "check Linear and close X" does not.
const REPLY_RE = /^\W*(?:reply|answer|say|choose|pick|approve)\b/i;
const NEGATED_RE = /\b(?:don'?t|do not|never|no need to|nothing to)\b/i;

const isBoardAsk = (c) => BOARD_RE.test(c) || BARE_CARD_RE.test(c) || CLOSE_IT_RE.test(c);

/** PURE. The owner-block clause that asks the owner to close a card or force a close, or null. */
function findCardCloseAsk(message) {
  const block = ownerBlock(message);
  if (!block) return null;
  for (const line of block.split('\n')) {
    const l = line.replace(/^\s*(?:\d+[.)]|[-*\u2022])\s+/, '').trim();
    if (!l) continue;
    if (FORCE_RE.test(l) || (OVERRIDE_RE.test(l) && CLOSE_CONTEXT_RE.test(l))) return l;
    const clauses = l.split(/[;(]\s*|\.\s+|,\s*(?:and\s+)?then\b|\band\b|,\s*or\b/).map((c) => c.trim()).filter(Boolean);
    for (const c of clauses) {
      if (REPLY_RE.test(c) || NEGATED_RE.test(c)) continue;
      if (isBoardAsk(c)) return c;
    }
  }
  return null;
}

const CARD_CLOSE_MESSAGE = [
  'BLOCKED: the closing asks the owner to close, mark Done or move a Linear card (or to approve a forced close). The owner never closes cards.',
  'Instead:',
  '1. If the Done gate refused because the check could not run here, re-run the Done update (or record PR-EVIDENCE: merged deployed checked (<url>) when the work is merged and live).',
  '2. If the card\'s VERIFY line names the wrong check, add a VERIFY (correction): line with an equal or stronger check for this card, with your reason, and re-run the Done update.',
  '3. A check that needs a token or the private review texts never runs inside the Done gate (here or in CI): correct it the same way, to a check that proves this card\'s claim without them, or record PR-EVIDENCE.',
  '4. Otherwise leave the card open (Paused) with an evidence comment.',
  'If the card stays open, say so in the closing and that nothing is needed from the owner.',
  'Rewrite the "You need to:" / ACTION NEEDED part without the card ask.',
].join('\n');

module.exports = { findCardCloseAsk, CARD_CLOSE_MESSAGE };
