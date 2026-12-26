'use strict';
// A report that leaves a card open (paused / blocked) must not
// reopen a card that is already Done or Canceled. Seen on BRO-7285: one session
// closed it, a sibling session working the same card then posted a "paused"
// report and the card went back to Paused without anyone deciding to reopen it.
// Pure so the test can require() it (CLAUDE.md §15).

// in-review is left out on purpose: Linear's own integration closes a card when its PR lands, and a
// session's in-review report after that is a late report, not a reopen.
const OPEN_STATUSES = new Set(['paused', 'blocked']);
const { isTerminalStateType, TERMINAL_STATE_TYPE_SET } = require('./linear-state-types');
const CLOSED_TYPES = TERMINAL_STATE_TYPE_SET;

// --reopen needs a real reason: a bare flag or a text of 3+ characters, never false/0/no/off/empty.
function isReopen(v) {
  if (v === true) return true;
  if (typeof v !== 'string') return false;
  const x = v.trim();
  return x.length >= 3 && !/^(false|no|off|null|undefined)$/i.test(x);
}

function checkClosedCardReport({ status, issue, reopen }) {
  if (!OPEN_STATUSES.has(status)) return { refuse: false };
  const type = issue && issue.state && issue.state.type;
  if (!isTerminalStateType(type)) return { refuse: false };
  if (isReopen(reopen)) return { refuse: false, reopened: true };
  const name = (issue.state && issue.state.name) || type;
  return {
    refuse: true,
    reason: `${issue.identifier} is already ${name}. A "${status}" report would reopen it. `
      + 'If another session closed it, leave it closed. If it really needs to reopen, pass --reopen=<why>.',
  };
}

module.exports = { checkClosedCardReport, OPEN_STATUSES, CLOSED_TYPES };
