'use strict';

function shouldRecordInvariantPass({ completed, violations, autofixOnly, manualDryRun, testSend, sent }) {
  return completed && violations.length === 0 && !manualDryRun && !testSend && (autofixOnly || sent);
}

module.exports = { shouldRecordInvariantPass };
