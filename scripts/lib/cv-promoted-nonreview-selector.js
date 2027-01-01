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

const OTHER_EXCLUSIONS = ['wrongShow', 'wrongProduction', 'duplicateOf', 'rejectedAt', 'isRoundupArticle', 'wrongAttribution', 'isSyndicatedDuplicate'];
function hasOtherExclusion(d) {
  return OTHER_EXCLUSIONS.some((k) => Boolean(d[k]));
}

// No usable model answer (providers down, or JSON that would not parse): verifyContent
// falls back to a keyword heuristic. Stored as a re-check, it retires the row for good.
function isUnansweredVerdict(result) {
  return !result || !(result.verifiedBy === 'skip-short' || String(result.verifiedBy || '').startsWith('llm:'));
}

/** @returns {number} 1 when three or more rows were tried and no model answered any (one odd reply is not an outage). */
function reverifyExitCode({ tried, unanswered = 0, errors = 0 }) {
  return tried >= 3 && unanswered + errors >= tried ? 1 : 0;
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

// The older classifier (classify-non-reviews.js) and some early scripts set the label
// with no reason at all: one model's opinion, or nobody's. Its own re-check mode was never
// scheduled, so a wrong label hid the review for good. A written reason, a publisher tag
// or a manual method is someone's judgement and stays out.
// So does an owner-approved fix (some old stamps carry no value, so approvalHolds misses
// them) and a nonReviewFlag row, which stays hidden after a clear of isNonReview alone.
function isUnexplainedNonReview(d) {
  if (d.isNonReviewReason || d.nonReviewReason || d.rejectionDetail || d.nonReviewFlag === true) return false;
  if (/manual/i.test([d.nonReviewClassifiedBy, d.nonReviewMethod, d.rejectedBy].join(' '))) return false;
  if ([].concat(d.approvedFixes || []).some((f) => f && f.field === 'isNonReview')) return false;
  return !require('./guardian-publication').isPublisherTaggedNonReview(d);
}

/**
 * An automatic settler's "not a review" vote that was cast on a text the record no longer holds (BRO-10370). The settlers
 * look only at files that are not hidden yet, and a written reason kept the row out of this sweep, so nothing looked again:
 * two Omaha reviews were voted down on a newspaper's login box and stayed hidden after the full review was collected.
 * A person's verdict, and a vote that still fits the text, stay out.
 */
function isOutdatedSettlerNonReview(d) {
  if (!d || d.isNonReview !== true) return false;
  const last = [].concat(d.approvedFixes || []).filter((f) => f && f.field === 'isNonReview').pop();
  if (!last || last.newValue !== true || !last.boundTo || !/-settler$/.test(String(last.by || ''))) return false;
  return !require('./approved-fix-flag').approvedFixStillBound(last, d);
}

function isCvPromotedNonReviewCandidate(d) {
  if (!d || d.isNonReview !== true) return false;
  const reason = d.isNonReviewReason;
  const cvPromoted = typeof reason === 'string' && reason.startsWith(CV_PROMOTED_NON_REVIEW_PREFIX);
  if (!cvPromoted && !isUnexplainedNonReview(d) && !isOutdatedSettlerNonReview(d)) return false;
  if (typeof d.fullText !== 'string' || d.fullText.length < MIN_TEXT_LENGTH) return false;
  return !isHumanProtected(d);
}

/**
 * @param {string} reviewTextsDir
 * @param {Array<{id:string, openingDate?:string}>} shows
 * @param {{openedSince?:string, includeOlderPure?:boolean}} opts  openedSince: ISO date; shows
 *   opened before it are skipped, unless includeOlderPure (BRO-10200): then their rows whose ONLY
 *   exclusion is the "not a review" label are taken too. An older row that also carries
 *   wrongShow/wrongProduction stays out (clearing it stamps a permanent override), and
 *   so does a rejected, duplicate or round-up row (still hidden after a clear, so a wasted call).
 * @returns {Array<{showId:string, file:string}>}
 */
function selectCvPromotedNonReview(reviewTextsDir, shows, { openedSince, includeOlderPure = false } = {}) {
  const out = [];
  const outdated = []; // a handful, and their shows can be years old: taken first, or a capped run never reaches them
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
      if (older && hasOtherExclusion(d)) continue;
      if (alreadyReverified(d)) continue;
      (isOutdatedSettlerNonReview(d) ? outdated : out).push({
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
  return [...outdated, ...out];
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
// verifyContent hashes the cleaned text (judgedText), so compare against that
// too, or every file with a stripped prefix or footer is re-paid weekly.
function alreadyReverified(d) {
  const cv = d?.contentVerification;
  if (cv?.reverifiedFrom !== 'stored-fullText') return false;
  if (typeof d.fullText !== 'string') return false;
  if (cv.verifiedBy === 'heuristic') return false; // stored by an earlier outage (BRO-10200)
  // BRO-6745: a clean, confident verdict on a row that kept its label means a
  // clear guard refused it (title-mismatch false positives held real Guardian /
  // The Stage reviews). Re-select it so a fixed guard gets another look; the
  // re-check pays a fresh verdict, never reuses this one.
  if (storedVerdictCleanButHeld(d)) return false;
  if (!secondModelLooked(cv)) return false;
  // lazy: content-verifier pulls in the LLM client
  const { contentHash, judgedText } = require('./content-verifier');
  const judged = judgedText(d.fullText);
  // verifyContent's skip-short verdict carries no hash; it stays done while the
  // judged text is still too short to verify.
  if (cv.verifiedBy === 'skip-short') return judged.length < MIN_TEXT_LENGTH;
  if (!cv.contentHash) return false;
  return contentHash(judged) === cv.contentHash || contentHash(d.fullText) === cv.contentHash;
}

// A label is settled only when two vendors' models have judged the row: asking the one that
// wrongly called it "not a review" again got the same answer on 95 real reviews (BRO-10200).
// The clear vote asks several models, so its refusal counts as that second look.
function secondModelLooked(cv) {
  if (!cv.verifiedBy || /^(skip-short|manual|human)/.test(cv.verifiedBy)) return true;
  if ((cv.clearRefusal?.codes || []).includes('second-opinion')) return true;
  const { familyOf } = require('./content-verifier'); // lazy, as above
  const now = familyOf(cv.verifiedBy);
  const before = familyOf(cv.previousVerification?.verifiedBy);
  // An opinion on an earlier fetch (a cookie banner) is not a second look at this text. Old records carry no hash.
  const priorHash = cv.previousVerification?.contentHash;
  return Boolean(now && before && now !== before && (!priorHash || !cv.contentHash || priorHash === cv.contentHash));
}

// The verdict a recheck must not simply repeat. A keyword verdict stands in for a model that
// never answered, so the model verdict before it is the one that counts.
function lastModelVerdict(cv) {
  const { familyOf } = require('./content-verifier');
  const prev = cv?.previousVerification;
  return cv && !familyOf(cv.verifiedBy) && familyOf(prev?.verifiedBy) ? prev : cv || null;
}

function previousVerificationOf(cv) {
  const last = lastModelVerdict(cv);
  return last && { issues: last.issues, reasoning: last.reasoning, verifiedBy: last.verifiedBy, verifiedAt: last.verifiedAt, contentHash: last.contentHash || null };
}

/** Quarantined bodies (audit-stale-cv-hash.js nulledFindings) still owed a second vendor's look. */
function splitNulledFindings(findings) {
  const withText = findings.filter((f) => f.hasWrongFullText);
  const owed = (f) => !f.humanProtected && !(f.nulledTextReverifiedAt && f.secondModelLooked);
  return { recoverable: withText.filter(owed), alreadyDone: withText.length - withText.filter(owed).length };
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
  secondModelLooked,
  lastModelVerdict,
  previousVerificationOf,
  splitNulledFindings,
  isHumanProtected,
  isUnexplainedNonReview,
  isOutdatedSettlerNonReview,
  isUnansweredVerdict,
  reverifyExitCode,
  isAutomatedNonReviewOverride,
  planClear,
  alreadyReverified,
  storedVerdictCleanButHeld,
  CV_PROMOTED_NON_REVIEW_PREFIX,
  isCvPromotedNonReviewCandidate,
  selectCvPromotedNonReview,
};
