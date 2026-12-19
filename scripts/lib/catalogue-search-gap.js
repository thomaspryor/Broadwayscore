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

const SITE = 'https://broadwayscorecard.com';

/** Productions in shows.json whose id is not in the mobile feed and not already a diary row. */
function catalogueGapShows(shows, feedIds, diaryIds) {
  const feed = feedIds instanceof Set ? feedIds : new Set(feedIds);
  const diary = diaryIds instanceof Set ? diaryIds : new Set(diaryIds || []);
  return shows.filter(s => s && s.id && !feed.has(s.id) && !diary.has(s.id));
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
  if (show.venue) entry.venue = show.venue;
  if (show.openingDate) entry.od = show.openingDate;
  if (show.category && show.category !== 'broadway') entry.category = show.category;
  return entry;
}

function toLookupEntry(show) {
  const entry = { id: show.id, t: show.title, s: show.slug || show.id, v: show.venue || '', dy: 1 };
  if (show.category) entry.c = show.category;
  if (show.openingDate) entry.od = show.openingDate;
  const p = posterOf(show);
  if (p) entry.p = p;
  Object.assign(entry, statsFieldsFor(show));
  return entry;
}

module.exports = { catalogueGapShows, toSearchEntry, toLookupEntry };
