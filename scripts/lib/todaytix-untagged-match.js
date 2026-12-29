'use strict';
/**
 * Match TodayTix NYC/London listings that carry no market tag
 * (Broadway / Off-Broadway / West End / Off West End) to our rows.
 *
 * TodayTix tags many real listings only with "Must-See", "Stars on Stage",
 * a genre, or nothing at all (Neil Simon's Rumors, The Apple Boys, We're
 * Gonna Kill Billy, Dec 2026). enrich-todaytix-data.js skipped every one of
 * them, so on-sale shows showed no paid TodayTix button (BRO-8682).
 *
 * With no tag to vouch for the market, the bar is higher than the tagged
 * passes. All of these must hold:
 *   - title slugs are EXACTLY equal (no "contains" fallback);
 *   - venue: every distinctive word of one name appears in the other
 *     ("Royal Court" ⊂ "Royal Court Theatre Upstairs"). Unlike the tour
 *     matcher's venuesAgree, one shared word ("Lyric" vs "Lyric Hammersmith")
 *     is not enough, and a name with no distinctive word ("Playhouse") never
 *     matches;
 *   - market (NYC → broadway/off-broadway, London → WE/OWE), row not closed;
 *   - the listing's run overlaps ours when both have dates;
 *   - the row holds no other TodayTix id;
 *   - one row per listing AND one listing per row: any tie is dropped.
 */
const { venueWords } = require('./todaytix-tour-tickets');
const { foldDiacritics } = require('./title-match');

const MARKETS = {
  1: ['broadway', 'off-broadway'],
  2: ['west-end', 'off-west-end'],
};
const ISO = /^\d{4}-\d{2}-\d{2}/;

function slugify(text) {
  // Fold accents first, so "Les Misérables" slugs to les-miserables, not les-mis-rables.
  // Strip ™/®/© before folding: folding turns "Seussical™" into SeussicalTM.
  return foldDiacritics(String(text || '').replace(/[™®©]/g, ''))
    .toLowerCase()
    .replace(/['‘’]/g, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function venueOf(v) {
  const name = v && typeof v === 'object' ? v.name : v;
  // "Hope Mill Theatre, Manchester": the town after the comma isn't the venue.
  return String(name || '').split(',')[0].trim();
}

/** Every distinctive word of the smaller name is in the other. */
function venuesNest(a, b) {
  const x = venueWords(a);
  const y = venueWords(b);
  if (!x.size || !y.size) return false;
  const [small, big] = x.size <= y.size ? [x, y] : [y, x];
  return [...small].every(w => big.has(w));
}

/**
 * A same-title listing that is provably another theater's production: the venue
 * names share no distinctive word AND it starts on a different date than ours.
 * Peter Pan at the Polka took New Wimbledon's panto listing on title alone
 * (BRO-10240). Venue alone is not enough: TodayTix uses renamed houses and studio
 * names ("The Maria Theatre" for the Young Vic), and those agree on the start.
 */
const SAME_START_DAYS = 3;
// Words two unrelated theaters often share ("s" is what "King's" leaves behind).
const SHARED_VENUE_WORDS = new Set(['s', 'st', 'new', 'royal']);
function isOtherTheaterListing(listing, show) {
  const words = v => new Set([...venueWords(venueOf(v))].filter(w => !SHARED_VENUE_WORDS.has(w)));
  const theirs = words(listing && listing.venue);
  const ours = words(show && show.venue);
  if (!theirs.size || !ours.size || [...theirs].some(w => ours.has(w))) return false;
  const starts = [show.previewsStartDate, show.openingDate].filter(d => ISO.test(String(d)));
  if (!ISO.test(String(listing.startDate)) || !starts.length) return false; // nothing to compare
  const day = d => Date.parse(String(d).slice(0, 10)) / 86400000;
  return starts.every(d => Math.abs(day(d) - day(listing.startDate)) > SAME_START_DAYS);
}

function runsOverlap(listing, show) {
  const lStart = ISO.test(String(listing.startDate)) ? String(listing.startDate).slice(0, 10) : null;
  const lEnd = ISO.test(String(listing.endDate)) ? String(listing.endDate).slice(0, 10) : null;
  const sStart = [show.previewsStartDate, show.openingDate].find(d => ISO.test(String(d)));
  const sEnd = ISO.test(String(show.closingDate)) ? show.closingDate : null;
  if (lEnd && sStart && lEnd < String(sStart).slice(0, 10)) return false;
  if (lStart && sEnd && lStart > String(sEnd).slice(0, 10)) return false;
  return true;
}

/** Every row this listing could be, before the uniqueness checks. */
function candidateRows(listing, shows, location) {
  const markets = MARKETS[location];
  if (!markets) return [];
  const ttSlug = slugify(listing.displayName || listing.name);
  const ttVenue = venueOf(listing.venue);
  if (!ttSlug || !ttVenue) return [];
  return shows.filter(s =>
    s.status !== 'closed'
    && markets.includes(s.category || 'broadway')
    && slugify(s.title) === ttSlug
    && venuesNest(ttVenue, venueOf(s.venue))
    && runsOverlap(listing, s));
}

/** @returns the single agreeing row for one listing, or null. */
function matchUntaggedListing(listing, shows, location) {
  const hits = candidateRows(listing, shows, location);
  if (hits.length !== 1) return null;
  const s = hits[0];
  if (s.todaytixId != null && String(s.todaytixId) !== String(listing.id)) return null;
  return s;
}

/**
 * Pair a batch of untagged listings with rows, one-to-one.
 * @param listings [{ listing, location }]
 * @returns [{ listing, location, show }]
 */
function matchUntaggedBatch(listings, shows) {
  const pairs = [];
  const perRow = new Map();
  for (const { listing, location } of listings) {
    const show = matchUntaggedListing(listing, shows, location);
    if (!show) continue;
    pairs.push({ listing, location, show });
    perRow.set(show.id, (perRow.get(show.id) || 0) + 1);
  }
  return pairs.filter(p => perRow.get(p.show.id) === 1);
}

module.exports = { matchUntaggedListing, matchUntaggedBatch, venuesNest, isOtherTheaterListing, MARKETS };
