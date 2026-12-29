'use strict';

// Only fixed, local descriptions are sent to the public Actions log.
const REASONS = {
  unavailable: 'archive unavailable',
  noPosts: 'no relevant posts',
  partialWindow: 'some posts in the window could not be read',
  noRows: 'no usable rows',
  buildError: 'building rows failed',
  summaryError: 'summarizing failed',
  writeError: 'writing report failed',
};

function fitWarning(outcome, dryRun) {
  if (dryRun || outcome === 'written' || outcome === 'preview') return null;
  const reason = REASONS[outcome] || 'unexpected outcome';
  return `::warning::Weekly model fit not written: ${reason}.`;
}

module.exports = { fitWarning };
