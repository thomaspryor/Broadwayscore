'use strict';
/**
 * settled-recheck-verdict (BRO-10200): a review put back by a recheck stays back until its text changes.
 *
 * the-last-victorian-regional-2026 / BroadwayWorld, 2026-12-29: Claude called it a preview, another vendor's recheck and
 * the clear vote called it a review (08:39Z), then the collector fetched the identical text again (15:01Z), asked Claude
 * alone, stored "preview" over the settled verdict, and the next rebuild hid the review a second time. The first vendor
 * gets no second turn on the same words: the collector keeps the stored verdict instead of asking.
 */
const { contentHash, judgedText, familyOf } = require('./content-verifier');
const { secondModelLooked } = require('./cv-promoted-nonreview-selector');

const words = (t) => String(t || '').replace(/\s+/g, ' ').trim();

/**
 * The stored verdict when it settles exactly `text`, else null (then the page is verified as usual).
 * The whole body must match: the hash covers only its first 2,500 characters, so a new ending or a paywall cut passes it.
 */
function settledRecheckVerdict(record, text) {
  const cv = record && record.contentVerification;
  if (!cv || !cv.reverifiedFrom || cv.clearRefusal || !familyOf(cv.verifiedBy) || !secondModelLooked(cv)) return null;
  const clean = cv.isValid === true && cv.confidence === 'high' && cv.articleType === 'review'
    && !cv.wrongArticle && !cv.wrongProduction && !cv.isFilmTv;
  const body = record.fullText || record.wrongFullText;
  if (!clean || !words(body) || words(body) !== words(text)) return null;
  // A hash made before the judged text dropped a footer, or after: either form is this body (alreadyReverified).
  return cv.contentHash && [contentHash(body), contentHash(judgedText(body))].includes(cv.contentHash) ? cv : null;
}

/** What to save when a fetch brings the same words again. Readers call a verdict older than the fetch stale, so it is dated now. */
function confirmSettledVerdict(cv, savedText) {
  const hash = contentHash(savedText);
  // Both verdicts were on these words, so both carry the saved form's hash, or the next fetch would read them as two texts.
  const before = cv.previousVerification;
  const previousVerification = before && before.contentHash === cv.contentHash ? { ...before, contentHash: hash } : before;
  return { ...cv, previousVerification, settledAt: cv.settledAt || cv.verifiedAt || null, verifiedAt: new Date().toISOString(), contentHash: hash };
}

module.exports = { settledRecheckVerdict, confirmSettledVerdict };
