'use strict';
// BRO-10568: a session that asked the owner about a visual change, and was overtaken by a clearing (OWNER-CLEARED:)
// on the same card, reported "paused, waiting on the owner's visual yes" and put a settled question back in front
// of the owner (BRO-10389). Such a report is refused and shown the clearing. Pure (CLAUDE.md section 15).

const { visualAskClearing } = require('./visual-approval.js');
const OPEN_STATUSES = new Set(['paused', 'blocked', 'in-review']);
// "Waiting on the owner" or "needs the owner's yes", never "the owner's Mac" (a real block, not a question).
const WAITS_ON_OWNER_RE = new RegExp([
  "\\b(?:wait(?:s|ing)?|awaits?|awaiting|pending)\\b[^.\\n]{0,30}\\b(?:owner|tom)\\b(?!-)(?!['\u2019]s\\s+(?:mac|laptop|machine|computer|account|login|key))",
  "\\b(?:needs?|until|held|pending|blocked)\\b[^.\\n]{0,40}\\b(?:owner|tom)['\u2019]s\\s+(?:\\w+\\s+)?(?:yes|ok|okay|approval|answer|decision|call|tap|reply|go-ahead)\\b",
].join('|'), 'i');
const NEW_QUESTION_RE = /^[ \t]*(?:\*\*)?DECISION NEEDED\b/im;

// Only a negation of the waiting itself ("no longer waiting", "nothing is waiting"); "not merged yet, waiting on the owner" still waits.
const NEGATED_BEFORE_RE = /\b(?:no longer|not|nothing(?:'s| is)?|never|isn't|stopped|without)\s+(?:[\w-]+\s+)?$/i;
function waitsOnOwner(text) {
  return text.split(/(?<=[.;!?])\s+|\n/).some((s) => {
    const m = WAITS_ON_OWNER_RE.exec(s);
    return Boolean(m) && !NEGATED_BEFORE_RE.test(s.slice(0, m.index));
  });
}

/** -> { refuse, reason }. comments: nodes with body and createdAt. A report carrying its own new DECISION NEEDED block passes. */
function checkClearedAskReport({ status, summary, verification, comments }) {
  if (!OPEN_STATUSES.has(status)) return { refuse: false };
  const text = `${summary || ''}\n${verification || ''}`;
  if (NEW_QUESTION_RE.test(text) || !waitsOnOwner(text)) return { refuse: false };
  const clearing = visualAskClearing(comments);
  if (!clearing) return { refuse: false };
  return {
    refuse: true,
    reason: `This report says the card waits on the owner, but that question was cleared on ${String(clearing.createdAt || '').slice(0, 16)}Z after it was asked. `
      + `Do what the clearing says instead of waiting:\n\n${String(clearing.body || '').trim().slice(0, 1500)}`,
  };
}

module.exports = { checkClearedAskReport };
