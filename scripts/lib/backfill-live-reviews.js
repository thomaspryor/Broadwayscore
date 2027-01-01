'use strict';

const fs = require('fs');
const { canonicalReviewUrl } = require('./review-url-clusters');
const { flaggedOut } = require('./backfill-opened-year');
const { normCritic, isFileExcluded } = require('./cloned-excerpt-guard');

/**
 * BRO-9887: live means present and undated in reviews.json, not an open show.
 * Match the production, outlet and byline as well as the article: a shared URL
 * alone admits excluded siblings and other critics on a roundup page.
 * Normalizers are injected by the CLI so fixture tests need no live registries.
 */
function createLiveUndatedFilter(reviews, {
  normalizeOutlet = value => String(value || '').trim().toLowerCase(),
  normalizeCritic = normCritic,
} = {}) {
  if (!Array.isArray(reviews)) throw new Error('--live-only requires a reviews array');
  const key = (showId, data) => JSON.stringify([
    showId, normalizeOutlet(data.outletId || data.outlet), normalizeCritic(data.criticName),
  ]);
  const articleKey = (showId, data) => JSON.stringify([
    showId, normalizeOutlet(data.outletId || data.outlet), canonicalReviewUrl(data.url),
  ]);
  const index = new Map();
  const byArticle = new Map();
  for (const review of reviews) {
    if (!review || !review.showId) continue;
    if (review.url) {
      const article = articleKey(review.showId, review);
      if (!byArticle.has(article)) byArticle.set(article, []);
      byArticle.get(article).push(review);
    }
    if (review.publishDate) continue;
    const k = key(review.showId, review);
    if (!index.has(k)) index.set(k, []);
    index.get(k).push(review);
  }
  return (showId, data) => {
    if (!data || data.publishDate) return false;
    // A flag a person overruled does not exclude the review from the site (BRO-9312, flaggedOut).
    // Nor does a parked copy left beside the article that was put back: the site shows that article (130 live undated reviews).
    const parked = String(data.fullText || '').trim() ? null : data.wrongFullText;
    if (flaggedOut(data) || isFileExcluded({ ...data, wrongProduction: false, wrongShow: false, wrongFullText: parked })) return false;
    const rows = index.get(key(showId, data)) || [];
    const url = canonicalReviewUrl(data.url);
    // Rebuild can recover an Unknown source byline. As with applyLiveScores,
    // a unique article can identify it, but a multi-critic roundup cannot.
    if (url && !normCritic(data.criticName)) {
      const articles = byArticle.get(articleKey(showId, data)) || [];
      return articles.length === 1 && !articles[0].publishDate;
    }
    return rows.some(row => {
      if (row.url) return !!url && canonicalReviewUrl(row.url) === url;
      // Pulled links can be null in the feed. Only a named, unambiguous
      // outlet/byline match can identify such a row; never match null URLs alone.
      return rows.length === 1 && !!normCritic(row.criticName);
    });
  };
}

function loadLiveUndatedFilter(reviewsPath, options) {
  try {
    const data = JSON.parse(fs.readFileSync(reviewsPath, 'utf8'));
    return createLiveUndatedFilter(Array.isArray(data) ? data : data?.reviews, options);
  } catch (error) {
    throw new Error(`--live-only needs valid reviews.json: ${error.message}`);
  }
}

module.exports = { createLiveUndatedFilter, loadLiveUndatedFilter };
