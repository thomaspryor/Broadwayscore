/**
 * Population selector for `reverify-stale-cv-promoted.js --cv-promoted-nonreview`
 * (BRO-4552, follow-up to BRO-4189).
 *
 * Selects review-text files excluded by a CV-promoted isNonReview stamp
 * (isNonReviewReason starts "CV-promoted (not a review):") on shows opened on
 * or after `openedSince`. These stay excluded until a FRESH contentVerification
 * exists, and nothing else re-runs CV on them (audit-stale-cv-hash only finds
 * stale-contentHash files). Human-adjudicated / locked files are never selected.
 */

const fs = require('fs');
const path = require('path');

const CV_PROMOTED_NON_REVIEW_PREFIX = 'CV-promoted (not a review):';
const MIN_TEXT_LENGTH = 200;

// A "this is a review" note these scripts wrote themselves. A refetch can put the
// label back after such a clear; read as a human hold it hid the review for good
// (Guardian's 45 Years, cleared Nov 1 2026 and re-flagged Nov 9).
const AUTOMATED_OVERRIDE_RE = /^(?:reverify-(?:stale|nulled)-cv-promoted\.js|collect-review-texts|Auto-recovered)\b/;

function isAutomatedNonReviewOverride(value) {
  return AUTOMATED_OVERRIDE_RE.test(String(value || ''));
}

// Same human-adjudication gates as reverify-stale-cv-promoted.js isProtected().
function isHumanProtected(d) {
  return Boolean(
    d.wrongProductionManualClear === true ||
    d.wrongProductionOverride === true ||
    d.wrongShowOverride === true ||
    d.humanReviewedWrongProduction === false ||
    d._locked === true ||
    d.manualContentTier === 'complete' ||
    (d.nonReviewOverride && !isAutomatedNonReviewOverride(d.nonReviewOverride))
  );
}

function isCvPromotedNonReviewCandidate(d) {
  if (!d || d.isNonReview !== true) return false;
  if (typeof d.isNonReviewReason !== 'string') return false;
  if (!d.isNonReviewReason.startsWith(CV_PROMOTED_NON_REVIEW_PREFIX)) return false;
  if (typeof d.fullText !== 'string' || d.fullText.length < MIN_TEXT_LENGTH) return false;
  return !isHumanProtected(d);
}

/**
 * @param {string} reviewTextsDir
 * @param {Array<{id:string, openingDate?:string}>} shows
 * @param {{openedSince?:string, includeOlderPure?:boolean}} opts  openedSince: ISO date; shows
 *   opened before it are skipped, unless includeOlderPure (BRO-10200): then their rows whose ONLY
 *   exclusion is the "not a review" label are taken too. An older row that also carries
 *   wrongShow/wrongProduction stays out: clearing it stamps a permanent override.
 * @returns {Array<{showId:string, file:string}>}
 */
function selectCvPromotedNonReview(reviewTextsDir, shows, { openedSince, includeOlderPure = false } = {}) {
  const out = [];
  // Newest first, so a capped weekly run reaches new labels before an old backlog.
  const ordered = [...shows].sort((a, b) => String(b.openingDate || '').localeCompare(String(a.openingDate || '')));
  for (const show of ordered) {
    const older = Boolean(openedSince) && !(show.openingDate && show.openingDate >= openedSince);
    if (older && !includeOlderPure) continue;
    const dir = path.join(reviewTextsDir, show.id);
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const file of files.sort()) {
      if (!file.endsWith('.json')) continue;
      let d;
      try { d = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); } catch { continue; }
      if (!isCvPromotedNonReviewCandidate(d)) continue;
      if (older && (d.wrongShow || d.wrongProduction)) continue;
      if (alreadyReverified(d)) continue;
      out.push({
        showId: show.id,
        file,
        outletId: d.outletId || null,
        criticName: d.criticName || null,
        wrongShow: Boolean(d.wrongShow),
        wrongProduction: Boolean(d.wrongProduction),
        isNonReview: true,
        cvArticleType: d.contentVerification?.articleType || null,
        cvWrongArticle: d.contentVerification?.wrongArticle === true,
      });
    }
  }
  return out;
}

/**
 * All-or-none clear plan for one re-verified file (BRO-4552 review blocker):
 * clearing wrongShow/wrongProduction while isNonReview stays set would stamp a
 * permanent override (wrongProductionOverride/wrongShowOverride) that removes the
 * file from every future selection, stranding it excluded. So when a file carries
 * several flag families, clear them only if EVERY one is clearable.
 */
function planClear(data, result, clean) {
  const none = { clearWrong: false, wrongShowOnly: false, clearNonReview: false, heldBack: false };
  const hasWrong = Boolean(data.wrongShow || data.wrongProduction);
  if (!clean || (!hasWrong && !data.isNonReview)) return none;
  const articleConfidence = result.articleTypeConfidence || result.confidence;
  const wrongOk = !hasWrong || result.confidence === 'high';
  const nonReviewOk = !data.isNonReview || articleConfidence === 'high';
  if (!(wrongOk && nonReviewOk)) return { ...none, heldBack: true };
  return {
    clearWrong: hasWrong,
    wrongShowOnly: !data.wrongProduction,
    clearNonReview: Boolean(data.isNonReview),
    heldBack: false,
  };
}

// Files already re-verified from stored text keep isNonReview when refused; skip
// them so a --limit batch moves on instead of re-paying for the same first N files.
// BRO-6745: the skip holds only while that verdict is about the body the file
// holds now. A refetch replaces fullText, so a verdict hashed on the old body
// (or with no hash at all) says nothing about the new one: re-select it, or a
// "not a review" label formed on a cookie banner outlives the real review.
// verifyContent strips a leading consent layer before it hashes (content-verifier
// verifyContent: stripConsentLayerPrefix then contentHash), so compare against
// that text too, or every WhatsOnStage consent-prefixed file is re-paid weekly.
function alreadyReverified(d) {
  const cv = d?.contentVerification;
  if (cv?.reverifiedFrom !== 'stored-fullText') return false;
  if (typeof d.fullText !== 'string') return false;
  // BRO-6745: a clean, confident verdict on a row that kept its label means a
  // clear guard refused it (title-mismatch false positives held real Guardian /
  // The Stage reviews). Re-select it so a fixed guard gets another look; the
  // re-check pays a fresh verdict, never reuses this one.
  if (storedVerdictCleanButHeld(d)) return false;
  const { stripConsentLayerPrefix } = require('./text-cleaning');
  const judged = stripConsentLayerPrefix(d.fullText);
  // verifyContent's skip-short verdict carries no hash; it stays done while the
  // judged text is still too short to verify.
  if (cv.verifiedBy === 'skip-short') return judged.length < MIN_TEXT_LENGTH;
  if (!cv.contentHash) return false;
  // lazy: content-verifier pulls in the LLM client
  const { contentHash } = require('./content-verifier');
  return contentHash(judged) === cv.contentHash || contentHash(d.fullText) === cv.contentHash;
}

function storedVerdictCleanButHeld(d) {
  const cv = d?.contentVerification;
  if (!cv || d.isNonReview !== true) return false;
  const articleConfidence = cv.articleTypeConfidence || cv.confidence;
  const clean = cv.isValid === true && !cv.wrongArticle && !cv.wrongProduction && !cv.isFilmTv
    && cv.confidence === 'high' && articleConfidence === 'high'
    && (!cv.articleType || cv.articleType === 'review');
  if (!clean) return false;
  // Refused under the current guards: done until a guard changes. Without this
  // the same held rows are re-paid weekly and, sorted first, fill the --limit
  // batch so later rows never get a turn (ship-check review, BRO-6745).
  const { CLEAR_GUARD_VERSION } = require('./reverify-clear-guards');
  return !(cv.clearRefusal && cv.clearRefusal.guardVersion === CLEAR_GUARD_VERSION);
}

module.exports = {
  isAutomatedNonReviewOverride,
  planClear,
  alreadyReverified,
  storedVerdictCleanButHeld,
  CV_PROMOTED_NON_REVIEW_PREFIX,
  isCvPromotedNonReviewCandidate,
  selectCvPromotedNonReview,
};
