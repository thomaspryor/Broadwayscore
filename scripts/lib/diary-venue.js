'use strict';
/**
 * BRO-9688: diary-shows.json (private, scraped) carries junk 1-2 char venues ("L", "Tv", "P", and
 * "02" for the O2 arena). They leaked into public/data/diary-search.json and diary-lookup.json.
 * "O2" itself is a real London venue, so length alone is not the rule.
 */
const REAL_SHORT_VENUES = new Set(['O2']);

/** -> the venue to publish: '' for junk, 'O2' for the zero-typo, else the input unchanged. */
function cleanDiaryVenue(venue) {
  if (typeof venue !== 'string') return '';
  const t = venue.trim();
  if (t === '02') return 'O2';
  if (t.length > 0 && t.length <= 2 && !REAL_SHORT_VENUES.has(t)) return '';
  return venue;
}

module.exports = { cleanDiaryVenue, REAL_SHORT_VENUES };
