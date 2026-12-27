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

// Second class (BRO-10056, owner 2026-12-27: "I have told many sessions that I don't want to have to interact with
// cards myself"). A board worker's report ended "Approve or reject on the card: <linear link>", and the check above
// skipped it: "approve" counted as a plain reply, and the line sat outside the owner block.
// Two scopes. Inside the owner block every act-on-a-card wording counts. Elsewhere only a clause addressed to the
// reader counts ("please", "you can", "to answer", a bare approve/reject, or "reply on the card"), because sessions
// also write notes such as "Comment on BRO-1 explains the cause" or "Next: comment on BRO-1 with the Outcome".
const PLACE = String.raw`(?:(?:on|in|via|at|to)\s+(?:(?:the|this|that|its|their|your)\s+)?(?:linear\b|\[?BRO-\d+|(?<!decision )cards?\b(?!\s+(?:page|menu|grid|layout|component|reader)))|https?:\/\/linear\.app\/)`;
const TARGET = String.raw`(?:\[?BRO-\d+\b(?!['\u2019])|(?:the|this|that) (?:linear )?card\b(?!\s+(?:page|menu|grid|layout|component|reader)))`;
const VERB = String.raw`(?:approve|reject|answer|reply|respond|comment|choose|pick|vote|confirm|sign off|decide|say (?:so|yes|no)|(?:leave|write|drop|add|post) (?:a|your) (?:comment|note|reply|answer)|(?:tap|press|hit|click) (?:approve|reject|yes|no|option)|remove the [^\n]{0,24}label|clear the \w+ (?:tag|label))`;
const TO_YOU = String.raw`(?:(?:just|then|or|and|either)\s+)*(?:please|(?:can|could|would) you|(?:once|when|if|after|until|for) you(?: to)?|you (?:can|could|need to|should|must|may|have to)|you'll need to|(?:in order )?to)\s+(?:(?:just|please|either)\s+)*`;
const ACT_RES = [
  new RegExp(String.raw`(?:^|\b(?:waiting|wait) )${TO_YOU}${VERB}\b[^\n]{0,90}?${PLACE}`, 'i'),
  new RegExp(String.raw`^(?:(?:can|could|would) you|please|you (?:can|need to|should|must|have to))\s+(?:review and )?(?:approve|reject|answer|reply to|sign off on)\s+${TARGET}`, 'i'),
  new RegExp(String.raw`^(?:approve|reject|approve or reject|sign off on)\s+(?:(?:it|this|them|or reject)\s+)*(?:${TARGET}|${PLACE})`, 'i'),
  new RegExp(String.raw`^(?:answer|reply|respond|pick|vote|(?:leave|drop|write) (?:a|your) (?:comment|note|reply|answer)|(?:tap|press|click) (?:approve|reject|yes|no))\s+(?:(?:it|this|them|one)\s+)?${PLACE}`, 'i'),
  new RegExp(String.raw`^comment\s+${PLACE}[^\n]{0,40}?\b(?:with (?:just )?(?:your|the letter|a letter|one)|if you)\b`, 'i'),
  new RegExp(String.raw`\b(?:need|needs|waiting (?:on|for)|awaiting) your (?:approval|answer|reply|decision|yes)\b[^\n]{0,30}?${PLACE}|${TARGET} (?:needs|is waiting (?:on|for)) your (?:approval|answer|reply|decision|yes)\b`, 'i'),
  // "Open the card to read the options, then comment on it with the letter" (an old decision email).
  new RegExp(String.raw`\b(?:open|go to|visit)\s+(?:(?:the|this|that|its) (?:linear )?(?:card|issue|link)|linear|\[?BRO-\d+)\b[^\n]{0,60}?\b(?:and|then|to)\s+${VERB}\b`, 'i'),
];
const LINE_RE = ACT_RES[ACT_RES.length - 1];
// "Say yes or no on your decision list" (a Dec 26 worker report): the owner wants asks in the chat, not on a page.
const DECISION_LIST_RE = /\bon (?:your|the) (?:decision|decisions|approval) list\b/i;
const EMPTY_LIST_RE = /\b(?:nothing|no (?:questions?|items?|asks?|decisions?))(?: (?:is|are|new|left|waiting|open))*\s+on (?:your|the) \w+ list\b|\b(?:no longer|not|never)\b[^\n;.]{0,40}\blist\b/i;
const OWNER_BLOCK_RE = new RegExp(String.raw`\b${VERB}\b[^\n]{0,90}?(?:${PLACE}|${TARGET})`, 'i');
// A card tapped in the chat is the right place. "The Linear card linked below" is not.
const CHAT_CARD_RE = /\b(?:decision|one-tap|question) card\b|\bcards?\s+(?:\w+\s+){0,3}?(?:above|below|in (?:the|this|your) (?:thread|chat|project))\b|\bcall sheet\b|\b(?:credit|debit|payment|gift|sim|bank) card\b/i;
const chatCard = (t) => CHAT_CARD_RE.test(t) && !/\blinear\b|\blinked\b/i.test(t);

/** PURE. A clause that tells the owner to approve, answer, reply or comment on a Linear card, or null. */
function findCardActAsk(message) {
  const clean = (t) => String(t || '').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, ' ').replace(/\*\*|__/g, '');
  const scan = (text, res) => {
    for (const line of clean(text).split('\n')) {
      if (/^\s*>/.test(line)) continue;
      const l = line.replace(/^\s*(?:\d+[.)]|[-*\u2022])\s+/, '').replace(/"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g, ' ').trim();
      if (LINE_RE.test(l) && !chatCard(l) && !NEGATED_RE.test(l)) return l;
      if (DECISION_LIST_RE.test(l) && !EMPTY_LIST_RE.test(l)) return l;
      for (const c of l.split(/(?<=[.!?;])\s+|\s[\u2014\u2013-]\s|:\s+(?!https?:)|[(),]\s*/).map((x) => x.trim()).filter(Boolean)) {
        if (res.some((r) => r.test(c)) && !chatCard(c) && !NEGATED_RE.test(c)) return c;
      }
    }
    return null;
  };
  return scan(message, ACT_RES) || scan(ownerBlock(clean(message)), [...ACT_RES, OWNER_BLOCK_RE]);
}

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

const CARD_ACT_MESSAGE = [
  'BLOCKED (BRO-10056): this message sends the owner to a Linear card or a "decision list" to approve, answer, reply or comment. The owner does not work cards and cannot tell whether anything there is read.',
  'Rewrite it: ask here in the chat (in a project thread, on a decision card with the pictures).',
  // person-hold-ok: prompt rule telling workers where to put a real owner call; asks nothing itself
  'If this is an unattended worker nobody is talking to, write "One question is coming in the project chat: <the question>." and put it on the card as a `DECISION NEEDED: <question>` line in the description; the hourly sweep posts it to them.',
].join('\n');

module.exports = { findCardCloseAsk, CARD_CLOSE_MESSAGE, findCardActAsk, CARD_ACT_MESSAGE };
