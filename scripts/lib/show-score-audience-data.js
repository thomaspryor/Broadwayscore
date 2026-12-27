'use strict';
/**
 * show-score-audience-data.js: audience score + review count from a Show Score page.
 * Extracted from scrape-show-score-audience.js for BRO-8990 (CLAUDE.md §15). Pure: no I/O.
 *
 * BRO-8990: the review-count fallback ran over raw HTML, so when Google's ad iframe loaded it
 * read the escaped page title in the iframe URL ("...%20NYC%20Reviews%20and%20Tickets") as
 * "20 reviews". An unrated page then looked rated, its "no ratings yet" marker was deleted,
 * and the "Quality: Show Score gap" alarm came back depending on whether an ad rendered.
 */
const { ratingFromJsonLd, isPlausibleShowScorePercent } = require('./show-score-rating-scale');

// A count must stand alone: not the tail of a %20 escape, a word, or a longer number.
const COUNT_RE = /(?<![\w%.,-])(\d{1,3}(?:,\d{3})+|\d+)\s*(?:member\s*)?reviews?\b/i;
// "show-v3-more__score" is the sidebar's rating of a DIFFERENT show.
const SCORE_CLASS_RE = /class="(?![^"]*\bmore__)[^"]*score[^"]*"[^>]*>(\d+)%?</i;

/** @returns {{score: number|null, reviewCount: number|null}} */
function extractAudienceData(html, showId) {
  const h = String(html || '');
  const result = { score: null, reviewCount: null };

  // Method 1: Extract from JSON-LD (most reliable). BRO-8960: Show Score serves
  // bestRating 100 (86) or bestRating 5 (4.3) for the same page, so the value is
  // normalized by bestRating, never copied raw.
  const ld = ratingFromJsonLd(h);
  if (ld.score != null) {
    result.score = ld.score;
    result.reviewCount = ld.reviewCount;
  } else if (ld.reason) {
    console.log(`    JSON-LD rating rejected for ${showId}: ${ld.reason}`);
  }

  // Method 2: Fallback - look for score in page content. Skipped when JSON-LD carried a
  // rating we rejected (BRO-8960): a loose regex must not overrule that.
  if (!result.score && !ld.reason) {
    const scoreMatch = h.match(SCORE_CLASS_RE) || h.match(/>(\d{2,3})%?\s*<[^>]*class="(?![^"]*\bmore__)[^"]*score/i);
    if (scoreMatch) result.score = parseInt(scoreMatch[1], 10);
  }

  // Method 3: Look for review count
  if (!result.reviewCount) {
    const countMatch = h.match(COUNT_RE) || h.match(/reviewCount['"]\s*:\s*(\d+)/i);
    if (countMatch) result.reviewCount = parseInt(countMatch[1].replace(/,/g, ''), 10);
  }

  // BRO-8960: nothing that is not a 0-100 percent leaves this function.
  if (result.score != null && !isPlausibleShowScorePercent(result.score)) {
    console.log(`    Rejected Show Score ${result.score} for ${showId}: not a 0-100 percent`);
    result.score = null;
  }

  return result;
}

module.exports = { extractAudienceData };
