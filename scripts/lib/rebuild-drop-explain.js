'use strict';
// BRO-9666: the rebuild regression guard predicts which unflagged scored files the run
// dropped. A file the run itself logged an exclusion for (syndicated, pre-opening,
// non-review, cross-outlet dupe, unverifiable row...) is already explained.
// Reasons that mean the build LOST a valid scored review (a crash, a score that vanished,
// a dedup swap) are never explanations: those are exactly what the guard must still flag.
const NOT_AN_EXPLANATION = new Set([
  'skippedProcessingError',
  'skippedNoScore',
  'skippedFingerprintDedupSwapped',
]);

function hasLoggedExclusion(byShow, showId, file) {
  const ex = byShow && byShow[showId] && byShow[showId].exclusions;
  return Array.isArray(ex) && ex.some(e => e && e.file === file && !NOT_AN_EXPLANATION.has(e.reason));
}

// A file the run lost to an error: no fallback prediction may explain it away.
function hasErrorExclusion(byShow, showId, file) {
  const ex = byShow && byShow[showId] && byShow[showId].exclusions;
  return Array.isArray(ex) && ex.some(e => e && e.file === file && NOT_AN_EXPLANATION.has(e.reason));
}

module.exports = { hasLoggedExclusion, hasErrorExclusion, NOT_AN_EXPLANATION };
