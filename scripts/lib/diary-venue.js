'use strict';
/**
 * BRO-9688: diary-shows.json (private, scraped) carries junk 1-2 char venues ("L", "Tv", "P", and
 * "02" for the O2 arena). They leaked into public/data/diary-search.json and diary-lookup.json.
 * "O2" itself is a real London venue, so length alone is not the rule.
 */
const { sanitizeVenueForWrite } = require('./venue-classification');

const REAL_SHORT_VENUES = new Set(['O2']);

/** -> the venue to publish (trimmed): '' for junk or blank, 'O2' for the zero-typo. */
function cleanDiaryVenue(venue) {
  if (typeof venue !== 'string') return '';
  const t = venue.trim();
  if (!t) return '';
  if (t === '02') return 'O2';
  if (REAL_SHORT_VENUES.has(t)) return t; // the sanitizer reads a 2-char name as a placeholder
  if (t.length <= 2) return '';
  // the repo's one venue sanitizer (placeholders like TBA, blobs, comma-inverted names)
  return sanitizeVenueForWrite(t) || '';
}

module.exports = { cleanDiaryVenue, REAL_SHORT_VENUES };
