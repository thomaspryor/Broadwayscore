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
const { ownerBlock, REPLY_ONLY_RE } = require('./owner-steps.js');

const CARD = String.raw`(?:cards?|BRO-\d+|linear (?:issue|ticket)|tickets?)`;
const CLOSE_VERB = String.raw`(?:close|mark|move|set|resolve|finish|complete|archive|cancel)`;
const CARD_CLOSE_RE = new RegExp(String.raw`\b${CLOSE_VERB}\b[^.\n]{0,40}?\b${CARD}(?![\w-])`, 'i');
// A forced close is never the owner's job either, however it is phrased ("tell me to try the override again").
const FORCE_RE = /(?:--force\b|\bforce(?:d)?[ -](?:override|close)\b|\b(?:the |a )?override\b)/i;

/** PURE. The owner-block clause that asks the owner to close a card or force a close, or null. */
function findCardCloseAsk(message) {
  const block = ownerBlock(message);
  if (!block) return null;
  const clauses = block.split('\n')
    .flatMap((l) => l.replace(/^\s*(?:\d+[.)]|[-*•])\s+/, '').split(/[;(]\s*|,\s*(?:and\s+)?then\b|\band then\b/))
    .map((c) => c.trim()).filter(Boolean);
  for (const c of clauses) {
    if (FORCE_RE.test(c)) return c;
    if (!REPLY_ONLY_RE.test(c) && CARD_CLOSE_RE.test(c)) return c;
  }
  return null;
}

const CARD_CLOSE_MESSAGE = [
  'BLOCKED: the closing asks the owner to close, mark Done or move a Linear card (or to approve a forced close). The owner never closes cards.',
  'Instead:',
  '1. If the Done gate refused because the check could not run here, re-run the Done update (or record PR-EVIDENCE: merged deployed checked (<url>) when the work is merged and live).',
  '2. If the card\'s VERIFY line names the wrong check, add a VERIFY (correction): line with an equal or stronger check for this card, with your reason, and re-run the Done update.',
  '3. Otherwise leave the card Paused with an evidence comment and say in the closing that the card stays open and nothing is needed from the owner.',
  'Rewrite the "You need to:" / ACTION NEEDED part without the card ask.',
].join('\n');

module.exports = { findCardCloseAsk, CARD_CLOSE_MESSAGE };
