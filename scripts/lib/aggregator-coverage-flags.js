'use strict';
/**
 * Flag for an aggregator archive that lists zero critics while we hold 6+
 * reviews. Usually a stale snapshot or a wrong page (BRO-7381: The Ripple
 * was stale). Not when the page lists critics that all belong to other runs
 * (build-aggregator-truth previousProductionExcluded, BRO-8839: The Dead,
 * 1904's Show Score page lists 21 reviews, all of earlier productions):
 * that page is current and correct, so say what it is instead. A partial
 * exclusion (more critics than tiles in the archive) keeps the old flag.
 *
 * @param {string} key aggregator key (e.g. showScore)
 * @param {{reviewCount:number|null, previousProductionExcluded?:number}} data
 * @param {number} localTotal reviews we hold for the show
 * @returns {string|null}
 */
function zeroListedFlag(key, data, localTotal) {
  if (!data || data.reviewCount !== 0 || !(localTotal > 5)) return null;
  if (data.previousProductionExcluded > 0 && !data.previousProductionPartial) return `${key}-lists-only-previous-productions`;
  return `${key}-zero-critics-listed-stale-or-wrong-page`;
}

module.exports = { zeroListedFlag };
