'use strict';
// BRO-9666: the rebuild regression guard predicts which unflagged scored files the run
// dropped. A file the run itself logged an exclusion for (syndicated, pre-opening,
// non-review, cross-outlet dupe, unverifiable row...) is already explained.
function hasLoggedExclusion(byShow, showId, file) {
  const ex = byShow && byShow[showId] && byShow[showId].exclusions;
  return Array.isArray(ex) && ex.some(e => e && e.file === file);
}

// Unflagged scored files vs build output: how many of the gap are unexplained.
function unexplainedDrop({ files, newCount, byShow, showId, predicted = () => false }) {
  let explained = 0;
  for (const f of files) {
    if (hasLoggedExclusion(byShow, showId, f) || predicted(f)) explained++;
  }
  return Math.max(0, (files.length - explained) - newCount);
}

module.exports = { hasLoggedExclusion, unexplainedDrop };
