'use strict';

// BRO-8697: which saved review file is behind a live reviews.json row? Several
// files can hold one URL, so "this file's URL is live" does not mean "this file
// is live". The checks that compared URLs only reported excluded twins, and
// flags the rebuild ignores, as shipped contamination.

const { explainExclusion, humanClearsWrongProduction, wrongShowExplicitlyCleared } = require('../review-guards');

/** Any of the three clears the rebuild's own gate accepts (rebuild-all-reviews.js). */
const wrongProductionCleared = (data) => !!(data.wrongProductionManualClear || data.wrongProductionOverride)
  || humanClearsWrongProduction(data);

/** wrongProduction is set and nothing cleared it. */
function wrongProductionStands(data) {
  return !!data && data.wrongProduction === true && !wrongProductionCleared(data);
}

/** wrongShow is set and nothing cleared it. */
function wrongShowStands(data) {
  return !!data && data.wrongShow === true && !wrongShowExplicitlyCleared(data);
}

const flagStands = (data) => wrongProductionStands(data) || wrongShowStands(data);

const normText = (t) => String(t || '').replace(/\s+/g, ' ').trim();

/**
 * The flag is a verdict on the article itself and `sibling` holds that same
 * article with no verdict of its own saying it is fine. Then the live row IS
 * the flagged article (my-fair-lady-regional-2026: The Stage's Pitlochry
 * review was live in December 2026 through its "unknown" copy).
 */
function sameCondemnedArticle(data, sibling) {
  const cv = data.contentVerification || {};
  if (cv.wrongProduction !== true && cv.wrongShow !== true && cv.wrongArticle !== true) return false;
  const text = normText(sibling.fullText);
  if (!text || (text !== normText(data.fullText) && text !== normText(data.wrongFullText))) return false;
  const own = sibling.contentVerification;
  const ownClean = !!own && own.isValid === true
    && own.wrongProduction !== true && own.wrongShow !== true && own.wrongArticle !== true;
  return !ownClean && !wrongProductionCleared(sibling);
}

/**
 * True when `data` carries a standing wrong-production/wrong-show flag, so the
 * rebuild leaves it out, and another file with the same URL that the rebuild
 * does include is what put the row live. Unflagged files, and flagged files
 * with no such sibling, return false and stay reportable.
 *
 * @param {string} filename
 * @param {object} data
 * @param {Array<{filename: string, data: object, filePath: string}>} saved - every readable file of the show
 * @param {object} show
 */
function shippedByAnotherFile(filename, data, saved, show) {
  if (!data || !data.url || !flagStands(data)) return false;
  const owners = saved.filter((s) => s.filename !== filename && s.data.url === data.url
    && !flagStands(s.data) && explainExclusion(s.data, show, s.filePath, { alignDuplicateOfWithRebuild: true }) === null);
  return owners.length > 0 && !owners.some((s) => sameCondemnedArticle(data, s.data));
}

module.exports = { wrongProductionStands, wrongShowStands, shippedByAnotherFile };
