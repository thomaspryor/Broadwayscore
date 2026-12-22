'use strict';

// BRO-8697: which saved review file is behind a live reviews.json row? Several
// files can hold one URL, so "this file's URL is live" does not mean "this file
// is live". The checks that compared URLs only reported excluded twins, and
// flags the rebuild ignores, as shipped contamination.

const {
  explainExclusion, humanClearsWrongProduction, wrongShowExplicitlyCleared,
  canonicalizeUrlForDedup, areSameCriticFuzzy, textsConfirmedDifferent,
} = require('../review-guards');

/** The canonical exclusion verdict, with duplicate pointers read the way the rebuild reads them. */
const exclusionReason = (file, show) => explainExclusion(file.data, show, file.filePath, { alignDuplicateOfWithRebuild: true });

const wrongProductionCleared = (data) => !!(data.wrongProductionManualClear || data.wrongProductionOverride)
  || humanClearsWrongProduction(data);

/**
 * The wrongProduction/wrongShow flags on this file that still count.
 * explainExclusion decides: a file it includes had its flag cleared, freshly
 * auto-cleared or vetoed (in-window / single classifier), so nothing stands.
 * When it names an unrelated reason that may only be masking the flag (e.g.
 * previewPlaceholder is checked first), the flag stands unless explicitly
 * cleared. wrongShow is checked after wrongProduction, so that reason means
 * the wrongProduction flag was already let through.
 *
 * @param {{data: object, filePath?: string}} file
 * @param {object} [show]
 * @returns {Array<'wrongProduction'|'wrongShow'>}
 */
function standingFlags(file, show) {
  const { data } = file;
  if (!data || (data.wrongProduction !== true && data.wrongShow !== true)) return [];
  const reason = exclusionReason(file, show);
  if (reason === null) return [];
  const out = [];
  if (data.wrongProduction === true && reason !== 'wrongShow' && !wrongProductionCleared(data)) out.push('wrongProduction');
  if (data.wrongShow === true && !wrongShowExplicitlyCleared(data)) out.push('wrongShow');
  return out;
}

// Verdicts that this copy's own content is unusable. Structural reasons
// (duplicateOf, no text) are left out: the checks have their own rules there.
const UNUSABLE_COPY_REASONS = new Set([
  'wrongProduction', 'wrongShow', 'isRoundupArticle', 'roundupPageAsReview', 'nonReview', 'previewPlaceholder',
  'contentTierInvalid', 'wrongContentFlagsUncleared',
]);

const criticKey = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const isUnnamed = (name) => ['', 'unknown', 'unnamed'].includes(criticKey(name));

/**
 * Did `sibling` win the rebuild's one-row-per-URL dedup? The live row says so:
 * it carries the winner's byline. An unnamed copy can also be behind a named
 * row (the rebuild lends it a twin's byline), but only when its text is not a
 * different article from the excluded file.
 */
function isLiveRowOwner(sibling, file, rows) {
  return rows.some((r) => {
    if (isUnnamed(sibling.data.criticName)) return !textsConfirmedDifferent(sibling.data.fullText, file.data.fullText || file.data.wrongFullText);
    return criticKey(r.criticName) === criticKey(sibling.data.criticName) || areSameCriticFuzzy(r.criticName, sibling.data.criticName);
  });
}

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
 * True when the rebuild leaves `file` out because of its own content and
 * another file with the same URL, which the rebuild includes, is what put the
 * row live. Anything else returns false and stays reportable.
 *
 * @param {{filename: string, filePath: string, data: object}} file
 * @param {Array<{filename: string, filePath: string, data: object}>} saved - every readable file of the show
 * @param {object} show
 * @param {Array<object>} shippedReviews - the show's reviews.json rows
 */
function shippedByAnotherFile(file, saved, show, shippedReviews) {
  const url = canonicalizeUrlForDedup(file.data.url);
  if (!url) return false;
  const siblings = saved.filter((s) => s.filename !== file.filename && canonicalizeUrlForDedup(s.data.url) === url);
  if (siblings.length === 0 || !UNUSABLE_COPY_REASONS.has(exclusionReason(file, show))) return false;
  const rows = shippedReviews.filter((r) => canonicalizeUrlForDedup(r.url) === url);
  const owners = siblings.filter((s) => exclusionReason(s, show) === null && isLiveRowOwner(s, file, rows));
  return owners.length > 0 && !owners.some((s) => sameCondemnedArticle(file.data, s.data));
}

module.exports = { standingFlags, shippedByAnotherFile };
