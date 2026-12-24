// venue-write-guard-ok: every venue written here comes through cleanDiaryVenue(), which wraps sanitizeVenueForWrite (BRO-9688).
/**
 * BRO-9624: catalogue productions the app's add-a-show picker cannot find.
 *
 * The picker searches public/data/mobile-shows.json (scored feed) plus
 * public/data/diary-search.json. generate-mobile-data.js drops closed unscored
 * Broadway/West End runs and flag-hidden tours from the feed, so those shows
 * were in neither file and could not be logged. This helper picks the shows.json
 * productions missing from the feed and shapes them as diary-search /
 * diary-lookup rows (dy marks them as the app's diary-only path).
 */
const { statsFieldsFor } = require('./diary-lookup-entry');
const { cleanDiaryVenue } = require('./diary-venue');
const { foldDiacritics } = require('./title-match');

// venue-write-guard-ok: copies a venue already sanitized in shows.json into a read-only search row
const SITE = 'https://broadwayscorecard.com';

/** Same title at the same venue: the key the web merge uses to treat two rows as one production. */
function titleVenueKey(show) {
  const n = v => foldDiacritics(String(v || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return n(show.title) + '|' + n(show.venue);
}

/**
 * Productions in shows.json whose id is not in the mobile feed and that no diary
 * row already covers (by id, or by title + venue: Mezzanine rows carry their own
 * ids, so id alone listed e.g. Waitress at the Barrymore twice).
 * `diaryShows` is the diary row objects (id, title, venue).
 */
function catalogueGapShows(shows, feedIds, diaryShows) {
  const feed = feedIds instanceof Set ? feedIds : new Set(feedIds);
  const diary = diaryShows || [];
  const diaryIds = new Set(diary.map(d => d.id));
  const diaryKeys = new Set(diary.map(titleVenueKey).filter(k => k !== '|'));
  return shows.filter(s => s && s.id && !feed.has(s.id) && !diaryIds.has(s.id) && !diaryKeys.has(titleVenueKey(s)));
}

function posterOf(show) {
  const p = show.images && (show.images.poster || show.images.thumbnail);
  if (!p) return null;
  return /^https?:/.test(p) ? p : SITE + p;
}

function toSearchEntry(show) {
  const entry = {
    id: show.id,
    title: show.title,
    slug: show.slug || show.id,
    status: show.status || 'closed',
    dy: true,
  };
  const venue = cleanDiaryVenue(show.venue);
  if (venue) entry.venue = venue;
  if (show.openingDate) entry.od = show.openingDate;
  // Import matching needs the end of the run too (BRO-9879).
  if (show.closingDate) entry.cd = show.closingDate;
  if (show.category && show.category !== 'broadway') entry.category = show.category;
  return entry;
}

function toLookupEntry(show) {
  const entry = { id: show.id, t: show.title, s: show.slug || show.id, v: cleanDiaryVenue(show.venue), dy: 1 };
  if (show.category) entry.c = show.category;
  if (show.openingDate) entry.od = show.openingDate;
  const p = posterOf(show);
  if (p) entry.p = p;
  Object.assign(entry, statsFieldsFor({ ...show, venue: cleanDiaryVenue(show.venue) }));
  return entry;
}

module.exports = { titleVenueKey, catalogueGapShows, toSearchEntry, toLookupEntry };
