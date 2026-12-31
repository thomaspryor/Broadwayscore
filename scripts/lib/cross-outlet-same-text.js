'use strict';

const { sharedWordShare } = require('./page-critic-mismatch');

// Short excerpts and boilerplate are not enough to identify a surviving article.
function sameReviewText(a, b) {
  const first = a && a.fullText;
  const second = b && b.fullText;
  if (typeof first !== 'string' || typeof second !== 'string' || first.length < 1500 || second.length < 1500) return false;
  return sharedWordShare(first, second) >= 0.85;
}

module.exports = { sameReviewText };
