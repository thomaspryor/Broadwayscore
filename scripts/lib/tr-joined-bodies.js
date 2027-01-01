'use strict';

const { theatreRecordOutletId } = require('./theatre-record-outlet');
const { isUnknownCritic } = require('./review-text-identity');
const { criticIsCompatibleMergeTarget } = require('./review-normalization');

// Compare distinct credited reviews, including other PDF rows. Require most
// of the sibling to match, so a shared fragment cannot reject a clean review.
function findSiblingOverlap(review, siblings) {
  const words = text => (text || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const outletId = item => item.outletId || (item.outlet && theatreRecordOutletId(item.outlet));
  const own = words(review.fullText);
  const width = 8;
  if (own.length < 30) return false;
  const runs = new Set();
  for (let i = 0; i <= own.length - width; i++) runs.add(own.slice(i, i + width).join(' '));
  return siblings.some(sibling => {
    if (!outletId(review) || !outletId(sibling) || isUnknownCritic(review.critic) || isUnknownCritic(sibling.critic) ||
        outletId(review) === outletId(sibling) || criticIsCompatibleMergeTarget(review.critic, sibling.critic)) return false;
    const other = words(sibling.fullText);
    // The shorter sibling must not be rejected merely because a longer
    // contaminated body contains it.
    if (other.length < 30 || own.length < other.length + 10) return false;
    const covered = new Uint8Array(other.length);
    for (let i = 0; i <= other.length - width; i++) {
      if (runs.has(other.slice(i, i + width).join(' '))) covered.fill(1, i, i + width);
    }
    return covered.reduce((sum, word) => sum + word, 0) / other.length >= 0.7;
  });
}
module.exports = { findSiblingOverlap };
