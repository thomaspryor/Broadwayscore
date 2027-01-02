'use strict';

/**
 * published-star-capture.js — record a critic's own star rating when it is
 * printed in the review text but was never stored in originalScore.
 *
 * Why (BRO-4486, 2026-10-01): review-file-writer.js never ran the outlet
 * extractors, so reviews that arrived through it (submit-review-form,
 * url-ingest, roundup ingest) were scored unanchored even when their text
 * ended "★★★☆☆". 30 llm-v6 files carried a trusted star run nobody read
 * (How Shakespeare Saved My Life NYSR 3/5, Electra Persona 3/5 scored 77,
 * The Cherry Orchard Culture Sauce 5/5 scored 79). Once originalScore is set,
 * the scorer anchors to the star's band on first scoring, and the existing
 * late-star path (late-star-anchor.js) re-anchors files already scored.
 *
 * Only star glyphs and spelled-out stars count, the same set rebuild-helpers.js
 * trusts for its inline text recovery (P0.75 TRUSTED_RECOVERY_SOURCES). A bare
 * "4/5" or a percentage in text can be a date, a quote or another show's
 * rating. It never writes humanReviewScore, so the LLM still reads the prose
 * within the star's band.
 */

const { extractScore, extractLeadEmojiStars, KNOWN_STAR_OUTLETS, OUTLET_EXTRACTORS } = require('./score-extractors');
const { ASTERISK_LINE_OUTLETS } = require('./asterisk-star-lines');
const { AGGREGATOR_SCORE_SOURCES } = require('./review-normalization');

const MIN_TEXT_LENGTH = 100;

// Lazy: review-guards pulls in a large dependency tree that the writer
// already loads; requiring it at call time keeps this module cheap to test.
function isIncludable(data, show, filePath) {
  const { isIncludableForRebuild } = require('./review-guards');
  return isIncludableForRebuild(data, show, filePath);
}
const TEXT_STAR_SOURCES = new Set(['unicode-stars', 'unicode-stars-fallthrough', 'word-stars', 'headline-asterisk-stars']);

function hasRealExtractor(outletId) {
  const extractor = OUTLET_EXTRACTORS[outletId];
  if (!extractor) return false;
  const probe = extractor('', '');
  return !(probe && probe.__skipGeneric);
}

/**
 * May a star read off this review's own text or page be stored on it? Shared by both readers below.
 * @returns {{show: object|undefined, outletId: string}|null}
 */
function starCaptureTarget(data, ctx = {}) {
  if (!data || typeof data !== 'object') return null;
  if (data.originalScore != null && String(data.originalScore).trim() !== '') return null;
  // A cleared rating was a deliberate verdict (FP extraction, wrong element);
  // re-reading the same text would undo it.
  if (data.originalScoreCleared === true) return null;
  if (data.humanReviewScore != null) return null;
  // An aggregator-sourced file keeps its rating in aggregatorStars; the write
  // guard strips originalScore from it anyway.
  if (data.scoreSource && AGGREGATOR_SCORE_SOURCES.has(data.scoreSource)) return null;
  // Wrong-show / wrong-production / duplicate / roundup / non-review text can
  // carry another show's stars (ship-check: a Guardian roundup gave Eureka Day
  // John Gabriel Borkman's ★★★). Only text the rebuild would use counts.
  const show = ctx.show || (data.showTitle ? { title: data.showTitle } : undefined);
  if (!isIncludable(data, show, ctx.filePath)) return null;
  if (!data.outletId) return null;
  return { show, outletId: data.outletId };
}

/**
 * @param {object} data - review-text record
 * @param {object} [ctx]
 * @param {object} [ctx.show] - { title } from shows.json; data.showTitle is often empty
 * @param {string} [ctx.filePath] - forwarded to the inclusion gate's path checks
 * @returns {{ originalScore: string, originalScoreSource: string, originalScoreNormalized: number } | null}
 */
function findPublishedStarInText(data, ctx = {}) {
  const target = starCaptureTarget(data, ctx);
  if (!target) return null;
  const { show, outletId } = target;
  const text = typeof data.fullText === 'string' ? data.fullText : '';
  if (text.length < MIN_TEXT_LENGTH) return null;
  // A star-emoji verdict under the headline ("⭐⭐⭐⭐") is deliberate at any outlet, so it is read
  // even where the outlet has no extractor and is not a known star outlet (Staged Theatre,
  // Pink Prince Theatre, Reviews Gate: ~100 files were scored with no star anchor).
  const emoji = extractLeadEmojiStars(text, outletId);
  if (emoji) {
    return {
      originalScore: emoji.originalScore,
      originalScoreSource: emoji.source,
      originalScoreNormalized: emoji.normalizedScore,
    };
  }
  if (!KNOWN_STAR_OUTLETS.has(outletId) && !ASTERISK_LINE_OUTLETS.has(outletId) && !hasRealExtractor(outletId)) return null;
  let found;
  try {
    // The show record's title, not data.showTitle: older files have none, and
    // a roundup's per-show star list needs it to pick this show's group.
    found = extractScore('', text, outletId, (show && show.title) || data.showTitle);
  } catch {
    return null;
  }
  if (!found || !TEXT_STAR_SOURCES.has(found.source)) return null;
  const n = found.normalizedScore;
  if (!Number.isFinite(n) || n < 1 || n > 100) return null;
  return {
    originalScore: found.originalScore,
    originalScoreSource: found.source,
    originalScoreNormalized: n,
  };
}

/**
 * Mutates `data` when a star is found. Returns true when it changed.
 */
function capturePublishedStar(data, ctx) {
  const found = findPublishedStarInText(data, ctx);
  if (!found) return false;
  Object.assign(data, found);
  data.originalScoreCapturedFrom = 'fullText';
  return true;
}

/**
 * BRO-10032: a star many outlets print only as page images or icons (WhatsOnStage, Time Out London,
 * The Stage) never reaches the extracted text, so a writer that saved the text alone left the review
 * scored from words only: Hamilton UK tour's 5/5 showed as 79. Every writer that still holds the
 * fetched page passes it here. The caller must know `html` is this review's own page.
 *
 * @param {object} data - review-text record
 * @param {string|null|undefined} html - the page the text came from
 * @param {{show?: {title: string}, filePath?: string, sectionOfPage?: boolean}} [ctx] sectionOfPage: the
 *   stored text is one show's section of this page (writers that isolate without stamping the record)
 * @returns {{originalScore: string, normalizedScore: number, source: string}|null}
 */
function findPublishedStarInPage(data, html, ctx = {}) {
  if (!html || typeof html !== 'string') return null;
  const target = starCaptureTarget(data, ctx);
  if (!target) return null;
  // One section of a multi-show page: the page's star may be another show's.
  if (ctx.sectionOfPage || require('./section-record-kind').sectionRecordKind(data)) return null;
  // The extractors read the whole page, so its headline or article must name this show, not just a sidebar.
  const title = target.show && target.show.title;
  const { pageMentionsShowTitle, pageIsAboutShow } = require('./submission-show-match');
  if (!title || !pageMentionsShowTitle(html, title) || !pageIsAboutShow(html, data.fullText, title)) return null;
  // BRO-10066: a searched-for url can be the sister paper's review by another critic; its star is that critic's.
  const { pageIsAnotherCriticsReview } = require('./page-critic-mismatch');
  if (pageIsAnotherCriticsReview(data, html)) return null;
  let found;
  try {
    found = require('./ingest-html-score').recoverScoreFromHtml(html, data.fullText || '', target.outletId, title);
  } catch {
    return null;
  }
  if (!found || AGGREGATOR_SCORE_SOURCES.has(found.source)) return null;
  const n = found.normalizedScore;
  if (!Number.isFinite(n) || n < 1 || n > 100) return null;
  return found;
}

/**
 * Mutates `data` when its text or its own page prints a star. Returns true when it changed.
 */
function captureStarFromTextOrPage(data, html, ctx) {
  let found;
  try {
    // A headline rating is on the page too: when page and stored text disagree, the extractor picks neither (BRO-10410).
    const inText = html && findPublishedStarInText(data, ctx);
    if (inText && inText.originalScoreSource === 'headline-asterisk-stars'
      && !extractScore(html, data.fullText, data.outletId, (ctx && ctx.show && ctx.show.title) || data.showTitle)) return false;
    if (capturePublishedStar(data, ctx)) return true;
    found = findPublishedStarInPage(data, html, ctx);
  } catch (e) {
    // The star is an extra: failing to read one must never cost the caller the review text it is saving.
    console.warn(`  ⚠ star not read for ${(ctx && ctx.filePath) || data.outletId}: ${e.message}`);
    return false;
  }
  if (!found) return false;
  const { field } = require('./score-routing').setExtractedScore(data, {
    value: found.originalScore, normalizedValue: found.normalizedScore, source: found.source,
  });
  if (field !== 'originalScore') return false;
  data.scoreExtractedFrom = 'scraped-html';
  data.scoreRecoveredAt = new Date().toISOString();
  return true;
}

/** Every field captureStarFromTextOrPage may set, for a writer that has to undo a write. */
const STAR_CAPTURE_FIELDS = Object.freeze(['originalScore', 'originalScoreNormalized', 'originalScoreSource',
  'originalScoreCapturedFrom', 'scoreExtractedFrom', 'scoreRecoveredAt']);

module.exports = { findPublishedStarInText, capturePublishedStar, findPublishedStarInPage, captureStarFromTextOrPage, STAR_CAPTURE_FIELDS };
