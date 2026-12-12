'use strict';
// BRO-9173: an archive.org capture date is only a valid stand-in for a review's
// publish date when the capture is of the REVIEW page itself. Captures of a show
// listing, roundup or regional page say nothing about when the review ran
// (Moth Days TheaterMania review got the show page's capture date, six weeks early).

function stripArchive(u) {
  return String(u || '')
    .replace(/^https?:\/\/web\.archive\.org\/web\/\d+\w*\//, '')
    .replace(/^(https?):\/(?!\/)/, '$1://')
    .replace(/^https?:\/\/(www\.)?/, '')
    .replace(/:(80|443)(\/|$)/, '$2')
    .replace(/#.*$/, '')
    // keep identity-bearing query params (?id=5 vs ?id=9 are different pages); drop tracking only
    .replace(/\?(.*)$/, (m, q) => {
      const kept = q.split('&').filter(kv => kv && !/^(utm_[a-z]+|fbclid|gclid)=/.test(kv));
      return kept.length ? '?' + kept.join('&') : '';
    })
    .replace(/\/+$/, '')
    .replace(/^[^/?]+/, h => h.toLowerCase());
}

function archiveCapturesReviewPage(data) {
  if (!data || !data.url || !data.archiveOrgUrl) return false;
  return stripArchive(data.archiveOrgUrl) === stripArchive(data.url);
}

function archiveDateUsable(data) {
  return archiveCapturesReviewPage(data);
}

module.exports = { stripArchive, archiveCapturesReviewPage, archiveDateUsable };
