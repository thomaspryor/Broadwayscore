/**
 * BRO-3366: when rebuild folds a duplicateOf loser into its winner, the
 * loser is dropped. If the winner has no URL and a loser carries one, the
 * scored row ships with no outbound link. The winner inherits the loser's URL.
 *
 * Pure: callers pass a loader so this is unit-testable without the filesystem.
 */
'use strict';

/**
 * Why a loser's url must not be handed to the winner, or null when it may (BRO-10115).
 *
 * The junk-page settler removes a wrong link from a review (url -> junkUrl). Its folded duplicate still held the same
 * link, so every rebuild put it straight back on the site. A link that is itself an aggregator, listing or otherwise
 * blocked page, or one already marked as gone, is no better as an inherited link than as the review's own.
 */
function refuseInheritedUrl(url, winner, loser) {
  const { canonicalizeUrlForDedup } = require('./review-guards');
  const page = (u) => canonicalizeUrlForDedup(u.trim()).replace(/^https?:\/\/(?:www\.)?/i, '');
  if (typeof winner.junkUrl === 'string' && winner.junkUrl.trim() && page(winner.junkUrl) === page(url)) return 'removed-from-winner';
  const { urlDeadActive, isRetiredPageUrl } = require('./review-url-dead');
  if (urlDeadActive(loser) || isRetiredPageUrl(url)) return 'dead';
  if (require('./review-slot-guards').isAggregatorPageUrl(url)) return 'aggregator-page';
  return null;
}

/**
 * @param {string} winnerFile basename of the winning review-text file
 * @param {object} winnerData parsed winner
 * @param {string[]} siblingFiles basenames in the same show dir
 * @param {(name: string) => object|null} load parsed sibling loader
 * @returns {string|null} URL to inherit, or null (winner already has one / none to inherit)
 */
function inheritUrlFromDuplicateLosers(winnerFile, winnerData, siblingFiles, load) {
  if (!winnerData) return null;
  if (typeof winnerData.url === 'string' && winnerData.url.trim()
    && !require('./review-url-dead').isRetiredPageUrl(winnerData.url)) return null;
  const urls = [];
  for (const name of siblingFiles) {
    if (name === winnerFile) continue;
    const d = load(name);
    if (!d || d.duplicateOf !== winnerFile) continue;
    if (typeof d.url !== 'string' || !/^https?:\/\//i.test(d.url.trim())) continue;
    if (refuseInheritedUrl(d.url.trim(), winnerData, d)) continue;
    urls.push(d.url.trim());
  }
  if (urls.length === 0) return null;
  // Deterministic regardless of readdir order (BRO-3402 class).
  return urls.sort()[0];
}

module.exports = { refuseInheritedUrl, inheritUrlFromDuplicateLosers };
