/**
 * Star-vs-Score Mismatch Detector
 *
 * Flags reviews whose EXPLICIT published rating (star / letter grade / fraction)
 * contradicts the site's independent reads — the LLM ensemble score and/or the
 * final assignedScore — by more than a threshold.
 *
 * WHY THIS EXISTS (Birthright, 2026-07-24 user feedback, card #396):
 * Theater Life's David Sheward publishes COMBINED multi-show roundup columns.
 * The wp-api-title extractor grabbed the WordPress post's single rating metadata
 * (2/5 — belonging to a DIFFERENT show in the same column) and attached it to
 * Birthright, whose own footer star was "Birthright *****" (5/5) and whose LLM
 * read was 93 (Rave). Score-routing's `originalScore-priority0` then made the
 * wrong 2/5 star OVERRIDE the correct LLM 93 → the site showed 40 on a 5-star rave.
 *
 * THE DETECTION SIGNAL: compare the normalized explicit rating against the LLM's
 * INDEPENDENT read (llmScore.score), NOT just assignedScore. When star-priority
 * wins, assignedScore EQUALS the (bad) star, so an assignedScore-vs-rating check
 * sees zero gap and misses the bug entirely. The star-vs-LLM gap is the true tell.
 * (The existing rebuild-helpers `originalScore-llm-conflict` flagger is gated on
 * `llmConf !== 'low'`; Birthright's llmScore.confidence was 'low', so that guard
 * never fired. This detector is confidence-agnostic on purpose.)
 *
 * Two cases are NOT contradictions, because the site never serves the stale
 * score (BRO-305): a non-provisional humanReviewScore inside the rating's band
 * (rebuild-helpers P0 serves it, so a stale llm/assigned read is moot), and a
 * generic-pattern / post-title star the rebuild itself drops as uncorroborated
 * (isUncorroboratedGenericStar: a reader-submitted page's "1/5" gallery counter
 * on a rave). Both kept firing daily on reviews the site already shows right.
 *
 * This is a DETECTION guard (audit + daily health-check alert), not a scoring-logic
 * change — it never mutates scores, so it carries no scoring-delta obligation.
 */

const fs = require('fs');
const path = require('path');
const { parseRating } = require('./score-conversion-rules');
const { listShowDirs } = require('./list-show-dirs');
const { isIntentionalClear } = require('./review-write-guard');
const { detectBandFromReviewFile, isUncorroboratedGenericStar } = require('./star-reliability');
const { getSyndicationPrimaries, getSyndicationPrimariesInDir } = require('./syndication-pairs');
const { isGalleryCounterRating } = require('./gallery-counter');
const { isHumanVerifiedRating } = require('./verified-original-score');
const { SOURCE: PAGE_VOTE_SOURCE } = require('./page-rating-policy');
const { containsTitlePhrase } = require('./title-phrase');
const { starDoubtSettled, openReason, dueAgain } = require('./star-doubt-settlement');

// A gap this large between an explicit critic rating and the site's independent
// read almost always means the rating was mis-extracted (wrong show in a combined
// column, wrong DOM element) or the review is misattributed. 30 points ≈ 1.5 stars.
const DEFAULT_THRESHOLD = 30;

// A review whose originalScore was intentionally wiped (card #396 breadcrumb,
// or a url-change-invariant clear) must never have originalScore silently
// re-populated by a later recovery pass. Without this check,
// recover-explicit-ratings.js's "missing originalScore" candidacy filter
// (`if (data.originalScore) continue`) treats a cleared originalScore (falsy)
// as "missing" and re-extracts the SAME wrong wp-api-title value, regressing
// the fix the next time it runs — confirmed on 195 corpus files, including 2
// of the original 10 card #396 fixes (take-me-out-2022, for-colored-girls...-
// 2022), which is how this class of bug produced BRO-434.
//
// Delegates to review-write-guard.js's isIntentionalClear() — the canonical
// registry (CLEAR_BREADCRUMBS.originalScore) — rather than re-testing
// originalScoreCleared directly, so this predicate can never drift from the
// writer's own definition of "intentionally cleared" as that registry grows.
function isIntentionallyClearedRating(review) {
  return !!review && isIntentionalClear('originalScore', review);
}

// The actual candidacy predicate scripts/recover-explicit-ratings.js's
// findMissingRatings() calls — extracted so the BRO-434 regression (the
// script re-extracting an intentionally-cleared rating) can be unit-tested
// against the REAL guard instead of a re-implementation of it (see
// scripts/audit-star-score-mismatch.test.mjs).
function isMissingOriginalScore(review) {
  return !(review && review.originalScore) && !isIntentionallyClearedRating(review);
}

// Exclusion flags: reviews already suppressed from scoring/coverage shouldn't
// alert. Mirrors the repo's editorial-exclusion set (t1-silent-gap.js,
// merge-review-fields.js, validate-data.js) so junk / misattributed files —
// exactly where a low-confidence llmScore diverges wildly from an extracted
// star — don't generate recurring false-positive daily warns.
function isExcludedReview(r) {
  return !!(
    r.wrongProduction ||
    r.wrongShow ||
    r.isNonReview ||
    r.isNotReview ||
    r.fabricatedEntry ||
    r.wrongUrl ||
    r.isCombinedReview ||
    r.wrongAttribution ||
    r.suspectedMisattribution ||
    r.showNotMentioned ||
    r.duplicateOf ||
    r.duplicateTextOf ||
    r.isRoundupArticle ||
    r.rejectionReason === 'not_a_review' ||
    // Same class as wrongAttribution/suspectedMisattribution above, just a
    // different flag name — getBestTextForScoring() (text-quality.js) already
    // discards fullText for these, so an originalScore extracted from that
    // same untrustworthy content shouldn't alert against the (correctly
    // computed) llm/assigned score either. Missing here let the-imaginary-invalid's
    // Theater Life file (misattributedFullText:true) fire a "NEW" mismatch
    // (card #806, 2026-08-02) despite already being a known-bad record.
    r.misattributedFullText ||
    // "Content verified NOT to be about this show" — same untrustworthy-source
    // reasoning: whatever star rating was scraped off that mismatched page
    // can't be trusted either (Telegraph/Midsummer Night's Dream, card #806).
    r.incompleteReason === 'url_content_mismatch' ||
    r.incompleteReason === 'wrong_content'
  );
}

// A human score the rebuild serves (P0, rebuild-helpers.js: not provisional)
// that already sits inside the critic's rating band: the contradiction was
// resolved by hand and only the bookkeeping llm/assigned fields are stale.
function humanScoreResolvesBand(review) {
  const h = review.humanReviewScore;
  if (!Number.isInteger(h) || h < 1 || h > 100 || review.humanReviewScoreProvisional === true) return false;
  const det = detectBandFromReviewFile(review);
  return !!(det && det.band && h >= det.band.floor && h <= det.band.ceiling);
}

// BRO-6779: a syndicated secondary copy (WhatsOnStage reprint of a TheaterMania
// review, Tribune-group reprint, ...) is dropped at rebuild whenever its primary
// ships, so its star can contradict nothing on the site. Same rule scoring-delta.js
// and t1-silent-gap.js mirror: hasIncludableSyndicationPrimary with requireScore
// (an includable AND scored primary; outlet normalised with normalizeOutlet).
// A secondary whose primary is missing, excluded or unscored still alerts.
function isShieldedSyndicatedCopy(review, filePath, show) {
  const { normalizeOutlet } = require('./review-normalization');
  const outletId = normalizeOutlet((review && (review.outletId || review.outlet)) || '');
  const critic = review && require('./review-guards').publishedCriticName(review, outletId); // BRO-10476
  const primaries = getSyndicationPrimariesInDir(critic,
    outletId,
    () => { try { return require('fs').readdirSync(require('path').dirname(filePath)); } catch { return []; } }, normalizeOutlet, { show });
  if (!primaries.length) return false;
  try {
    return require('./review-guards').hasIncludableSyndicationPrimary(review, show || null, filePath, { primaries, requireScore: true });
  } catch { return false; }
}

// BRO-10066 (2026-12-30): two models read this star off the outlet's own page (settle-page-ratings.js), and the rebuild
// serves it at once; the stored llm/assigned scores lag until the queued rescore, so 4 of that day's 5 rows were noise.
// The 5th was real: the Daily Mail's I'm Not Running file held Letts's review of The Height of the Storm. So the star
// is trusted only while the stored text is about this show; text naming another show keeps alerting.
function isPageVotedRatingOnOwnText(review) {
  if (review.originalScoreSource !== PAGE_VOTE_SOURCE || !review.fullText) return false;
  // The full title, not validateShowMentioned: "running" alone passes that for I'm Not Running.
  // Titles under 4 letters (Elf, Six) must also match in the title's own case.
  const title = String(review.showTitle || '').trim();
  return containsTitlePhrase(review.fullText, title, { minLength: 2 })
    && (title.length >= 4 || review.fullText.split(/[^\p{L}\p{N}]+/u).includes(title));
}

/**
 * Evaluate a single review for a star-vs-score contradiction.
 *
 * @param {object} review        - review-text record or reviews.json entry
 * @param {object} [opts]
 * @param {number} [opts.threshold=30]
 * @returns {null|object} null when not applicable/consistent, else a finding:
 *   { originalRating, expected, ratingType, llm, assigned, gapLLM, gapAssigned, worstGap, scoreSource }
 */
function evaluateReview(review, opts = {}) {
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : DEFAULT_THRESHOLD;
  if (!review || typeof review !== 'object') return null;
  if (isExcludedReview(review)) return null;

  const originalRating = review.originalScore != null ? review.originalScore
    : (review.originalRating != null ? review.originalRating : null);
  if (originalRating === null || originalRating === undefined || originalRating === '') return null;

  const parsed = parseRating(originalRating);
  if (parsed.expected === null || parsed.unparseable || parsed.isDesignation) return null;
  // Bare integers ("5") are ambiguous — could be 5/100 or 5 stars. parseRating
  // reads them as x/100, which produces false contradictions. Only act on
  // UNAMBIGUOUS explicit ratings (stars/letters/fractions/sentiment/thumb).
  if (parsed.type === 'numeric') return null;

  const expected = parsed.expected;
  if (humanScoreResolvesBand(review)) return null;
  // BRO-10066: a star read by hand on the outlet's own page is not a misread. The rebuild serves it, and the
  // stored llm/assigned scores only lag until the queued re-score (4 of the 10 rows on 2026-12-27).
  if (isHumanVerifiedRating(review)) return null;
  if (isPageVotedRatingOnOwnText(review)) return null;
  // The models already judged this very star against this very text (settle-star-doubts.js).
  if (starDoubtSettled(review)) return null;
  // Rebuild P0a can serve an adjudicatedScore next to a dropped star. Skip
  // unless that adjudication sided with the junk star (then the served score
  // is the star's, and the LLM contradiction is still worth a look).
  const adj = typeof review.adjudicatedScore === 'number' ? review.adjudicatedScore : null;
  const adjSidesWithStar = adj !== null && Math.abs(adj - expected) <= threshold;
  if (!adjSidesWithStar && isUncorroboratedGenericStar(review, expected)) return null;
  const llmFinal = review.llmScore && typeof review.llmScore.score === 'number' ? review.llmScore.score : null;
  // BRO-6130: an anchored llmScore (llmScore.band set) is pulled into the stored
  // star's band, so it agrees with a misread star by construction (The Recs
  // Kilgallen: stored 5/5, llmScore 91 in band 91-100, both models' raw reads 55).
  // The raw per-model reads in ensembleData are the independent check then.
  const rawModels = review.ensembleData
    ? ['claudeScore', 'openaiScore', 'geminiScore', 'kimiScore'].map((k) => review.ensembleData[k]).filter((v) => typeof v === 'number')
    : [];
  const anchored = !!(review.llmScore && review.llmScore.band);
  const llm = anchored && rawModels.length
    ? Math.round(rawModels.reduce((a, b) => a + b, 0) / rawModels.length)
    : llmFinal;
  const assigned = typeof review.assignedScore === 'number' ? review.assignedScore : null;
  if (llm === null && assigned === null) return null;

  const gapLLM = llm !== null ? Math.abs(expected - llm) : null;
  const gapAssigned = assigned !== null ? Math.abs(expected - assigned) : null;
  const worstGap = Math.max(gapLLM == null ? 0 : gapLLM, gapAssigned == null ? 0 : gapAssigned);

  // BRO-305: a stored "1/N" that is the page's gallery slide counter alerts
  // whatever the gap. An anchored rescore pulls the LLM read into the junk
  // star's band (Lehman Trilogy: 1/10 → LLM 20 on a warm review), so the gap
  // that normally exposes a misread is zero exactly when the star won.
  const galleryCounter = isGalleryCounterRating(String(originalRating), review.fullText);
  if (worstGap <= threshold && !galleryCounter) return null;

  return {
    originalRating,
    expected,
    ratingType: parsed.type,
    llm,
    assigned,
    gapLLM,
    gapAssigned,
    worstGap,
    scoreSource: review.scoreSource || review.originalScoreSource || '',
    // A gap that shows up against the LLM but NOT against assignedScore means the
    // (likely wrong) star WON routing and is hiding in the final score — the
    // Birthright shape. Surface it so triage prioritizes these.
    starWonHidingContradiction: gapLLM != null && gapLLM > threshold && (gapAssigned == null || gapAssigned <= 10),
    galleryCounter,
  };
}

/**
 * Stable key for a finding — used to baseline/acknowledge known mismatches so
 * the daily health check alerts only on genuinely NEW ones (not the historical
 * backlog every day). Same posture as scrapingbee-ack / SEO post-fix grace.
 *
 * Keyed on the ORIGINAL RATING too, not just showId/file: if a baselined file
 * later re-extracts a DIFFERENT bad rating (or is fixed and regresses to a new
 * value), the key changes and it re-alerts instead of being silently swallowed
 * under the old ack.
 */
function keyOf(finding) {
  return `${finding.showId}/${finding.file}#${finding.originalRating}`;
}

/**
 * Best-effort "when did this review enter the corpus" for the --since window.
 */
function reviewTimestamp(r) {
  const cands = [r.scoreRecoveredAt, r.firstSeenAt, r.publishDate, r.collectedAt, r.scoredAt];
  for (const c of cands) {
    if (!c) continue;
    const t = Date.parse(c);
    if (!Number.isNaN(t)) return t;
  }
  return null;
}

/** When the star, the text or the score last changed: the newest date on the record, or null when it has none. */
function lastChangedAt(r) {
  const at = [r.scoreRecoveredAt, r.firstSeenAt, r.collectedAt, r.textFetchedAt, r.scoredAt, r.llmMetadata && r.llmMetadata.scoredAt, r.pageRatingCheck && r.pageRatingCheck.at]
    .map((v) => Date.parse(v || '')).filter((t) => !Number.isNaN(t));
  return at.length ? Math.max(...at) : null;
}

/** Older than two vote runs (enrich-reviews.yml, every 6 h) and still unsettled: the vote could not settle it, or is not running. */
const VOTE_GRACE_MS = 13 * 3600 * 1000;
const isOverdue = (finding, now = Date.now()) => finding.changedAt == null || now - finding.changedAt > VOTE_GRACE_MS;

/**
 * Scan a review-texts root directory for star-vs-score mismatches.
 * Shared by the CLI (scripts/audit-star-score-mismatch.js) and the daily
 * health check so both apply identical logic.
 *
 * @param {string} rootDir - path to data/review-texts
 * @param {object} [opts]
 * @param {number} [opts.threshold=30]
 * @param {number|null} [opts.sinceDays=null] - null/0 = whole corpus; else only
 *        reviews whose timestamp is within the window (undated reviews excluded)
 * @param {number} [opts.now=Date.now()] - reference time for the window
 * @param {string[]} [opts.shows] - restrict to these show dirs (default: all)
 * @param {Set<string>|string[]} [opts.baselineKeys] - keys (showId/file) to exclude
 *        as already-known/triaged. New (non-baselined) findings are what alerts.
 * @returns {{ scanned:number, findings:object[], baselinedCount:number }}
 */
function scanReviewTexts(rootDir, opts = {}) {
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : DEFAULT_THRESHOLD;
  const sinceDays = opts.sinceDays == null ? null : opts.sinceDays;
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const cutoff = sinceDays ? now - sinceDays * 24 * 3600 * 1000 : null;
  const baseline = opts.baselineKeys
    ? (opts.baselineKeys instanceof Set ? opts.baselineKeys : new Set(opts.baselineKeys))
    : null;

  const shows = opts.shows || listShowDirs(rootDir);
  // Optional Map<showId, show> for the syndication-shield exclusion check.
  const showsById = opts.showsById || null;
  const findings = [];
  let scanned = 0;
  let baselinedCount = 0;

  for (const showId of shows) {
    const dir = path.join(rootDir, showId);
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      let r;
      try { r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
      scanned++;
      const finding = evaluateReview(r, { threshold });
      if (!finding) continue;
      if (isShieldedSyndicatedCopy(r, path.join(dir, f), showsById && showsById.get(showId))) continue;
      if (cutoff !== null) {
        const ts = reviewTimestamp(r);
        if (ts === null || ts < cutoff) continue;
      }
      const full = { showId, file: f, outlet: r.outlet || '', url: r.url || '', changedAt: lastChangedAt(r), openReason: r._locked === true ? 'the file is locked by hand, so the vote leaves it alone' : openReason(r), dueAgain: dueAgain(r, now), ...finding };
      if (baseline && baseline.has(keyOf(full))) { baselinedCount++; continue; }
      findings.push(full);
    }
  }
  findings.sort((a, b) => b.worstGap - a.worstGap);
  return { scanned, findings, baselinedCount };
}

module.exports = {
  DEFAULT_THRESHOLD,
  isExcludedReview,
  isIntentionallyClearedRating,
  isMissingOriginalScore,
  evaluateReview,
  humanScoreResolvesBand,
  reviewTimestamp,
  keyOf,
  scanReviewTexts,
  isShieldedSyndicatedCopy,
  lastChangedAt,
  isOverdue,
};
