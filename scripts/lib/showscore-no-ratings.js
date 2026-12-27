'use strict';
// BRO-8990: a live Show Score page with zero ratings. The scraper stamps showScoreNoRatingsAt
// for these so the gap detector stays quiet while it keeps confirming the state. The marker
// used to key on one phrase ("Be the first to review"); the page now says "Seen it? Score it."
// instead, the marker never fired, and the Quality: Show Score gap row came back (Jest to Impress,
// BRO-7474 then BRO-8989). Accept every known zero-ratings phrasing, and never when a rating exists.
const NO_RATINGS_PHRASES = [
  /Be the first to review/i,
  /Seen it\?\s*Score it\./i,
];

function isNoRatingsYetPage(html, data) {
  if (data && (data.score || data.reviewCount)) return false;
  const h = String(html || '');
  if (/aggregateRating/i.test(h)) return false;
  return NO_RATINGS_PHRASES.some((re) => re.test(h));
}

module.exports = { isNoRatingsYetPage, NO_RATINGS_PHRASES };
