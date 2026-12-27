'use strict';

// A pause must leave enough context for the next worker to resume the card.
function checkReportSummary({ status, summary }) {
  if (status !== 'paused' && status !== 'blocked') return { valid: true };
  const text = String(summary || '');
  const words = text.match(/\p{L}+/gu) || [];
  if (text.replace(/\s/gu, '').length < 20 || words.length < 2) {
    return { valid: false, reason: 'report --summary must describe the work completed, the blocker, and what should happen next (at least 20 non-space characters and two words).' };
  }
  return { valid: true };
}

module.exports = { checkReportSummary };
