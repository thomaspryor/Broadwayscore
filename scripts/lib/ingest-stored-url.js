'use strict';

/**
 * BRO-10289: which URL an ingest should store when the live fetch landed on the article's new address (a ?p=N shortlink's
 * permalink, a BroadwayWorld city page, a sister paper).
 *
 * The new address is used only when no record knows the requested one. The writer matches files by URL, and the two
 * addresses are different keys: handing it the new address for a review we already hold creates a second `--unknown` file,
 * or has the text dropped with the refused url swap (review-file-writer.js revertBodyFromRefusedUrl), and for one an
 * operator blocklisted or merged away it brings the deleted review back.
 *
 * `movedFrom` is set when the new address is used. The caller puts it in the new file's mergedDuplicateUrls, so the old
 * link, arriving again without a redirect, is refused by the writer instead of filed twice.
 *
 * @param {object} o
 * @param {string} o.requestedUrl
 * @param {string|null|undefined} o.finalUrl fetchPage's resolvedUrl; empty when the page did not move
 * @param {string} o.showId
 * @param {string} o.outletId
 * @param {string} o.reviewTextsDir
 * @returns {{ url: string, movedFrom: string|null }} url: what to pass to the writer
 */
function chooseIngestUrl({ requestedUrl, finalUrl, showId, outletId, reviewTextsDir }) {
  const keep = (url = requestedUrl) => ({ url, movedFrom: null });
  if (!finalUrl || finalUrl === requestedUrl) return keep();
  const path = require('path');
  const { findExistingReviewFile, normalizeOutlet } = require('./review-normalization');
  const { validateUrlDomain } = require('./url-discovery');
  const { sameArticleUrl } = require('./review-url-collision');
  const { showDirHoldsUrl, findCrossShowOwners } = require('./url-ownership');
  const { loadBlocklist, findBlockedEntry } = require('./poller-blocklist');
  const { findMergedDuplicateOwner } = require('./merged-duplicate-urls');

  // The city in a BroadwayWorld address is what tells the writer a tour stop from the show itself (isLikelyTourReview).
  const bwwCity = (u) => /broadwayworld\.com\/[a-z-]+\/article\//i.test(u);
  if (bwwCity(requestedUrl) && !bwwCity(finalUrl)) return keep();
  // The writer refuses a host the outlet does not own.
  if (!validateUrlDomain(finalUrl, outletId).valid) return keep();

  const showDir = path.join(reviewTextsDir, showId);
  // No critic: only the URL match counts here, and a hit found any other way fails sameArticleUrl.
  const held = findExistingReviewFile(showDir, outletId, null, requestedUrl);
  if (held && held.data && held.data.url && sameArticleUrl(held.data.url, requestedUrl)) return keep(held.data.url);
  // Held by a flagged file here or by another show, blocklisted, or merged into a file with yet another address: keep the
  // requested URL so the writer's own guards still see it.
  if (showDirHoldsUrl(showDir, requestedUrl) || findCrossShowOwners(requestedUrl, showId, reviewTextsDir).length) return keep();
  if (findBlockedEntry(loadBlocklist(showDir), requestedUrl)) return keep();
  const absorbed = findMergedDuplicateOwner({ showDir, url: requestedUrl, outletId, normalizeOutletId: normalizeOutlet });
  if (absorbed && !sameArticleUrl(absorbed.data.url, finalUrl)) return keep();
  return { url: finalUrl, movedFrom: requestedUrl };
}

/**
 * The writer fields that remember the old link: on a new file, or on a file that already holds the chosen address. A file
 * matched only by critic may hold a different article, so it gets nothing.
 */
function movedFromFields({ movedFrom, url, preExisting }) {
  if (!movedFrom) return {};
  const data = preExisting && preExisting.data;
  if (preExisting && !(data && data.url && require('./review-url-collision').sameArticleUrl(data.url, url))) return {};
  return { mergedDuplicateUrls: [...new Set([...((data && data.mergedDuplicateUrls) || []), movedFrom])] };
}

module.exports = { chooseIngestUrl, movedFromFields };
