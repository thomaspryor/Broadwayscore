'use strict';
/**
 * BRO-9430: which whatsonstage.com/news/ addresses are reviews. One rule for every reader of the site: the first pass
 * (outlet-listing-poller.js) and the hourly check behind it (outlet-ground-truth.js) each had their own /-review_\d+/,
 * and fixing only the first left the second blind to the same reviews (One Day and The Lives of Others took the slower
 * aggregator sweep 40 h and 12 h to find; reviews in the old form took the hourly check minutes).
 * Matches "<show>-review_NNN" and "<show>-review-<standfirst>_NNN"; never "review-round-up" or "reviews-...".
 */
const WHATSONSTAGE_REVIEW_URL_FILTER = /[/-]review(?:-(?!round-?ups?[-_/])[^/_?#]*)?_\d+(?:\/|[?#]|$)/;

module.exports = { WHATSONSTAGE_REVIEW_URL_FILTER };
