'use strict';

/**
 * BRO-10289: which URL an ingest should store when the live fetch landed on the article's new address (a ?p=N shortlink's
 * permalink, a BroadwayWorld city page, a sister paper).
 *
 * The new address is used only when no review file holds the requested one. The writer matches files by URL, and the two
 * addresses are different keys: handing it the new address for a review we already hold creates a second `--unknown` file,
 * or has the text dropped with the refused url swap (review-file-writer.js revertBodyFromRefusedUrl).
 *
 * @param {object} o
 * @param {string} o.requestedUrl
 * @param {string|null|undefined} o.finalUrl fetchPage's resolvedUrl; empty when the page did not move
 * @param {string} o.showId
 * @param {string} o.outletId
 * @param {string} o.reviewTextsDir
 * @returns {string} the URL to pass to the writer
 */
function chooseIngestUrl({ requestedUrl, finalUrl, showId, outletId, reviewTextsDir }) {
  if (!finalUrl || finalUrl === requestedUrl) return requestedUrl;
  const path = require('path');
  const { findExistingReviewFile } = require('./review-normalization');
  const { sameArticleUrl } = require('./review-url-collision');
  const { showDirHoldsUrl, findCrossShowOwners } = require('./url-ownership');

  const showDir = path.join(reviewTextsDir, showId);
  // No critic: only the URL match counts here, and a hit found any other way fails sameArticleUrl.
  const held = findExistingReviewFile(showDir, outletId, null, requestedUrl);
  if (held && held.data && held.data.url && sameArticleUrl(held.data.url, requestedUrl)) return held.data.url;
  // Held by a flagged file here, or by another show: keep the requested URL so the writer's own guards still see it.
  if (showDirHoldsUrl(showDir, requestedUrl) || findCrossShowOwners(requestedUrl, showId, reviewTextsDir).length) return requestedUrl;
  return finalUrl;
}

module.exports = { chooseIngestUrl };
