'use strict';
/**
 * settled-recheck-verdict (BRO-10200): a review put back by a recheck stays back until its text changes.
 *
 * the-last-victorian-regional-2026 / BroadwayWorld, 2026-12-29: Claude called it a preview, another vendor's recheck and
 * the clear vote called it a review (08:39Z), then the collector fetched the identical text again (15:01Z), asked Claude
 * alone, stored "preview" over the settled verdict, and the next rebuild hid the review a second time. The first vendor
 * gets no second turn on the same words: the collector keeps the stored verdict instead of asking.
 */
const { contentHash, familyOf } = require('./content-verifier');

/** The stored verdict when it settles exactly `text`, else null (then the page is verified as usual). */
function settledRecheckVerdict(record, text) {
  const cv = record && record.contentVerification;
  if (!cv || !cv.reverifiedFrom || cv.clearRefusal) return null;
  const clean = cv.isValid === true && cv.confidence === 'high' && cv.articleType === 'review'
    && !cv.wrongArticle && !cv.wrongProduction && !cv.isFilmTv;
  if (!clean || !cv.contentHash || cv.contentHash !== contentHash(text)) return null;
  const by = familyOf(cv.verifiedBy);
  const before = familyOf(cv.previousVerification && cv.previousVerification.verifiedBy);
  return by && before && by !== before ? cv : null;
}

module.exports = { settledRecheckVerdict };
