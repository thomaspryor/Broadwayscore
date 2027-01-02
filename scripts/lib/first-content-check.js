'use strict';
/**
 * first-content-check.js (BRO-10082): which live reviews were never checked against their own page, and how a first
 * check on one is stored.
 *
 * Why: collect-review-texts.js runs the content check on every text it saves, but texts filled by other routes (gap
 * recovery, the pending-byline replay, form submissions, bulk ingest) never got one. On 2026-12-27 that was 26,931 live
 * reviews, about 1 in 100 of them a review of another staging: A Christmas Carol at the Bridge (2022) counted reviews of
 * three other theatres' Carols. settle-live-wrong-production.js runs this check first, then votes on what it doubted.
 *
 * A doubt from a first check never takes a live review down by itself: it is stored at low confidence, which the
 * rebuild leaves advisory and the three-model vote then rules on. In a sample of 1,000 the check called two live reviews
 * "wrong article" at high confidence and one of the two was a real review inside a column.
 *
 * Pure (CLAUDE.md §15): the script reads files and calls the model.
 */
const { handSettledProduction } = require('./live-wrong-production-settlement');

const MIN_TEXT = 200; // verifyContent answers "too short" below this without asking a model

/** Has a model already judged this record, or has a person or another rule? */
function needsFirstCheck(d) {
  if (!d || typeof d !== 'object') return false;
  if (typeof d.fullText !== 'string' || d.fullText.length < MIN_TEXT) return false;
  if (d.contentVerification || String(d.verifiedBy || '').startsWith('llm:')) return false;
  if (d.wrongProduction || d.wrongShow || d.wrongAttribution || d.isNonReview || d.duplicateOf || d._locked === true) return false;
  return !handSettledProduction(d);
}

/** Will the vote step's first content check take this record: never judged, live, and no lane of its own? */
function awaitsFirstCheck(d, show, filePath) {
  if (!needsFirstCheck(d)) return false;
  try {
    return require('./review-guards').explainExclusion(d, show, filePath) === null
      && !require('./opening-night-lane/trust-model').laneBypasses(d, 'wrongProduction', show);
  } catch { return false; }
}

/** Newest text first, so a review that landed today is checked today whatever the backlog. */
function arrivedAt(d) {
  const t = Date.parse((d && (d.textFetchedAt || d.firstSeenAt)) || '');
  return Number.isFinite(t) ? t : 0;
}

const isDoubt = (r) => !!(r.wrongProduction || r.wrongArticle || r.isFilmTv || r.isValid === false || (r.articleType && r.articleType !== 'review'));

/**
 * The contentVerification to store, or null when no model answered (the heuristic fallback proves nothing, so the
 * review stays unchecked and is tried again).
 */
function firstCheckRecord(result, now = Date.now(), fullText = null) {
  if (!result || !String(result.verifiedBy || '').startsWith('llm:')) return null;
  const at = new Date(now).toISOString();
  // The verifier hashes the text after trimming consent banners; every reader hashes the stored text. Without this the
  // record would read as stale the moment it is written (6 of 30,998 files, BRO-10082 review).
  if (typeof fullText === 'string') result = { ...result, contentHash: require('./content-verifier').contentHash(fullText) };
  if (!isDoubt(result)) return { ...result, verifiedAt: at, firstCheck: true };
  return {
    ...result,
    confidence: 'low',
    articleTypeConfidence: 'low',
    // The rebuild also acts on a LOW verdict whose issues or reasoning say "different show" (hasStrongDifferentShowSignal),
    // so the words are kept aside, where only a reader of this record sees them.
    issues: [],
    reasoning: '',
    verifiedAt: at,
    firstCheck: {
      modelConfidence: result.confidence || null, modelArticleTypeConfidence: result.articleTypeConfidence || null,
      issues: result.issues || [], reasoning: result.reasoning || '',
    },
  };
}

/** Labels the content check uses for a page that is not a critic's review (a live one still gets a vote, never a flag). */
const NOT_REVIEW_TYPES = new Set(['preview', 'feature', 'interview', 'news', 'listing', 'announcement']);

/**
 * The content check doubted this is a review of the show at all (another article, a film, a feature): the vote rules.
 * Any doubt from a first check, and a high-confidence one from any check (BRO-10370): once the scorer has scored the text
 * the rebuild treats that verdict as advisory, and nothing else ever asked, so 500 doubted pages stayed live unvoted.
 */
function isArticleDoubt(d) {
  const cv = d && d.contentVerification;
  // A person already read this one and said it is a review: no vote may overrule that.
  if (!cv || require('./review-guards').cvWrongArticleManuallyCleared(d)) return false;
  if (cv.firstCheck && typeof cv.firstCheck === 'object') return !!(cv.wrongArticle || cv.isFilmTv || (cv.articleType && cv.articleType !== 'review'));
  return cv.confidence === 'high' && (cv.wrongArticle === true || NOT_REVIEW_TYPES.has(cv.articleType));
}

/**
 * Is a review on the site? explainExclusion's null, except that it also names cvWrongArticleHighConfidence, which the
 * rebuild does not apply to a scored review (isCvWrongArticleHighConfidence's note). That rule answers before later ones
 * (rejectionReason, contentTierInvalid), so the rest are asked again without it.
 */
function isLiveForVote(d, show, filePath, explain) {
  const why = explain(d, show, filePath);
  if (why !== 'cvWrongArticleHighConfidence' || !Number.isFinite(d.assignedScore)) return why === null;
  return explain({ ...d, contentVerification: { ...d.contentVerification, wrongArticle: false } }, show, filePath) === null;
}

module.exports = { MIN_TEXT, isArticleDoubt, isLiveForVote, needsFirstCheck, awaitsFirstCheck, arrivedAt, isDoubt, firstCheckRecord };
