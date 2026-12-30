'use strict';

// BRO-8697: which saved review file is behind a live reviews.json row? Several
// files can hold one URL, so "this file's URL is live" does not mean "this file
// is live". The checks that compared URLs only reported excluded twins, and
// flags the rebuild ignores, as shipped contamination.

const {
  explainExclusion, humanClearsWrongProduction, wrongShowExplicitlyCleared,
  canonicalizeUrlForDedup, areSameCriticFuzzy, textsConfirmedDifferent, ownCvAffirmsReview,
} = require('./review-guards');
const { foldDiacritics } = require('./url-slug');
const { votedReviewOfThisRun, approvedFixBinding } = require('./approved-fix-flag');

/** The canonical exclusion verdict, with duplicate pointers read the way the rebuild reads them. */
const exclusionReason = (file, show) => explainExclusion(file.data, show, file.filePath || '', { alignDuplicateOfWithRebuild: true });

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

const criticKey = (name) => foldDiacritics(String(name || '')).toLowerCase().replace(/[^a-z0-9]/g, '');
const isUnnamed = (name) => ['', 'unknown', 'unnamed'].includes(criticKey(name));

const sameByline = (a, b) => !isUnnamed(a) && !isUnnamed(b)
  && (criticKey(a) === criticKey(b) || areSameCriticFuzzy(a, b));

/**
 * Both files hold real text and it is confirmed to be two different articles.
 * Missing or short text on either side proves nothing, so it returns false.
 * The overlap test treats a slightly different scrape as the same article.
 */
function holdsDifferentArticle(sibling, file) {
  const own = [file.data.fullText, file.data.wrongFullText].filter(Boolean);
  return own.length > 0 && own.every((text) => textsConfirmedDifferent(sibling.data.fullText, text));
}

/**
 * Something vouches for the sibling: an explicit clear, or its own
 * verification affirming it at high confidence. One that was never verified is
 * accepted only when `file`'s flag is not a verdict on the article (a date
 * guard, say). A weak or negative verification without a clear never is.
 */
function siblingVouchedFor(sibling, file) {
  const own = sibling.data.contentVerification;
  const productionCleared = wrongProductionCleared(sibling.data);
  if (own && own.wrongProduction === true && !productionCleared) return false;
  if (productionCleared || wrongShowExplicitlyCleared(sibling.data)) return true;
  if (own) return ownCvAffirmsReview(sibling.data);
  const cv = file.data.contentVerification || {};
  return cv.wrongProduction !== true && cv.wrongShow !== true && cv.wrongArticle !== true;
}

/**
 * Positive evidence that `sibling`, not `file`, is the live row: the row
 * carries the sibling's byline and not this file's, and the sibling holds a
 * different article that is vouched for. An unnamed sibling never qualifies:
 * the my-fair-lady-regional-2026 leak (December 2026) was the flagged article
 * live through its "unknown" copy.
 */
function isLiveRowOwner(sibling, file, rows) {
  return rows.length > 0
    && rows.every((r) => sameByline(r.criticName, sibling.data.criticName) && !sameByline(r.criticName, file.data.criticName))
    && holdsDifferentArticle(sibling, file)
    && siblingVouchedFor(sibling, file);
}

// A rejected, bodyless duplicate can share the published excerpt and byline.
// Require the direct included source and several independent published fields;
// an actual body, ambiguous score, or short quote keeps the alarm intact.
function excerptRowOwner(sibling, file, rows) {
  const d = file.data, s = sibling.data;
  const cv = s.contentVerification || {};
  return d.duplicateOf === sibling.filename && !d.fullText && s.contentTier === 'excerpt'
    && cv.wrongProduction !== true && cv.wrongShow !== true && cv.wrongArticle !== true
    && cv.isValid !== false
    && Number.isFinite(s.assignedScore) && Number.isFinite(d.assignedScore) && s.assignedScore !== d.assignedScore
    && rows.length > 0 && rows.every((r) => r.contentTier === 'excerpt'
      && r.assignedScore === s.assignedScore && r.outletId === s.outletId
      && sameByline(r.criticName, s.criticName) && sameByline(r.criticName, d.criticName)
      && typeof r.pullQuote === 'string' && r.pullQuote.trim().length >= 40
      && [s, d].every((copy) => [copy.dtliExcerpt, copy.bwwExcerpt, copy.pullQuote, copy.criticsTake]
        .some((text) => typeof text === 'string' && text.includes(r.pullQuote))));
}

/**
 * BRO-10241 (Dracula, Financial Times, 2026-12-30): one article saved twice under one byline. A single model had called
 * it another production; the model vote then read the live copy's text and put it back, and the leftover copy kept its
 * old flag. The vote is about the same article, so the old flag is answered. A bare clear is not enough (it does not say
 * what was read), and the live copy's own verification must agree.
 */
function votedRowOwner(sibling, file, rows) {
  // A copy that holds other words may be another article under the same address: that hit stays.
  const words = String(file.data.fullText || file.data.wrongFullText || '').trim();
  const sameWords = !words || approvedFixBinding({ ...file.data, fullText: words }).contentHash === approvedFixBinding(sibling.data).contentHash;
  return file.data.duplicateOf === sibling.filename && sameWords && file.data.wrongShow !== true
    && votedReviewOfThisRun(sibling.data) && ownCvAffirmsReview(sibling.data)
    && rows.length > 0 && rows.every((r) => r.outletId === sibling.data.outletId && sameByline(r.criticName, sibling.data.criticName));
}

/**
 * True when the rebuild leaves `file` out because of its own content and
 * there is positive evidence that another file with the same URL, which the
 * rebuild includes, is the live row. Any doubt returns false: the hit stays.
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
  return siblings.some((s) => exclusionReason(s, show) === null
    && (isLiveRowOwner(s, file, rows) || excerptRowOwner(s, file, rows) || votedRowOwner(s, file, rows)));
}

module.exports = { standingFlags, shippedByAnotherFile };
