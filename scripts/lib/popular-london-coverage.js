'use strict';
// BRO-9879: a London run that many diary readers logged must have a show page.
// The Bridge's Guys and Dolls (2023) had none because the West End listings skip
// some houses, and nothing compared the diary catalogue with shows.json.
const { normalizeTitle } = require('./title-match');
const { findCanonical } = require('./venue-aliases');
const { canonicalVenue, sameVenueOrRoom } = require('./show-duplicate-detection');
// venue-write-guard-ok: compares venues, never writes one
const DAY = 864e5;
const time = d => (d ? Date.parse(d) : NaN);
const firstTime = (...dates) => dates.map(time).find(t => !Number.isNaN(t)) ?? NaN;

const key = t => normalizeTitle(String(t || '')).replace(/\b(the|a|musical)\b/g, '').replace(/[^a-z0-9]/g, '');
const head = t => key(String(t || '').split(/[:!(—]| - /)[0]);
const sameTitle = (a, b) => key(a) !== '' && key(a) === key(b);

// Diary titles carry extra words ("Stephen Sondheim's Old Friends", "Get Up, Stand Up! The Bob
// Marley Musical"). A partial match is weak evidence ("The Story" is inside "The Classic Story
// on Stage"), so it only counts together with the same venue.
function similarTitle(a, b) {
  const [short, long] = [key(a), key(b)].sort((x, y) => x.length - y.length);
  return (short.length >= 5 && long.includes(short)) || (head(a).length >= 3 && head(a) === head(b));
}

const GENERIC_VENUE_WORDS = new Set(['the', 'theatre', 'theater', 'royal', 'london', 'centre', 'center', 'hall', 'stage', 'studio', 'house', 'and', 'at', 'of', 'new', 'playhouse', 's',
  // shared by different houses: Old/Young Vic, Victoria Palace/Other Palace, Apollo Victoria/Eventim Apollo
  'vic', 'palace', 'victoria', 'apollo', 'park', 'studios', 'garden']);
const venueWords = v => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f'’]/g, '')
  .split(/[^a-z0-9]+/).filter(w => w && !GENERIC_VENUE_WORDS.has(w));
function sameVenue(a, b) {
  const [x, y] = [findCanonical(a), findCanonical(b)];
  if (!x || !y) return false;
  if (sameVenueOrRoom(canonicalVenue({ venue: x }), canonicalVenue({ venue: y }))) return true;
  const ys = new Set(venueWords(y));
  return venueWords(x).some(w => ys.has(w));
}

// The diary date can be first preview or opening night, and either source can be off by
// some weeks, so allow a margin.
function runCovers(show, openedAt) {
  const start = firstTime(show.previewsStartDate, show.openingDate, show.closingDate);
  const o = time(openedAt);
  if (Number.isNaN(start) || Number.isNaN(o)) return false;
  let end = time(show.closingDate);
  // A closed run with no closing date must not cover every later revival.
  if (Number.isNaN(end)) end = show.status === 'closed' ? start + 365 * DAY : Infinity;
  return o >= start - 60 * DAY && o <= end + 30 * DAY;
}

// The venue must match even for the same title: Macbeth at Dock X opened the day Macbeth at the
// Donmar closed. A run that moved house or stopped here on tour is listed in COVERED_ELSEWHERE.
function covers(show, run) {
  if (!sameTitle(show.title, run.title) && !similarTitle(show.title, run.title)) return false;
  const undated = Number.isNaN(time(run.openingDate))
    || Number.isNaN(firstTime(show.previewsStartDate, show.openingDate, show.closingDate));
  return sameVenue(show.venue, run.venue) && (undated || runCovers(show, run.openingDate));
}

// Fan events and solo concerts are logged in diaries but are not shows with a run.
const EVENT_TITLE = /\b(in concert|west end live|musical con\b|live (at|in (london|concert))\b|live 20\d\d)/i;

// A page also covers the earlier runs it declares (The Producers: Menier, then Garrick).
// An undated one covers nothing, or it would hide every later revival in that house.
const pageRuns = s => [s, ...(s.priorRuns || []).filter(p => !Number.isNaN(firstTime(p.previewsStartDate, p.openingDate, p.closingDate))).map(p => ({ ...p, title: s.title, status: 'closed' }))];

function popularLondonRunsWithoutPage(diaryShows, shows, { minRatings = 100, since = '2017-06', allow = {}, coveredElsewhere = {} } = {}) {
  const pages = new Set(shows.map(s => s.id));
  const london = shows.filter(s => /west-end/.test(s.category || '')).flatMap(pageRuns);
  return diaryShows
    .filter(d => d.city === 'London' && (d.audienceRatingsCount || 0) >= minRatings)
    .filter(d => !d.openingDate || d.openingDate >= since)
    .filter(d => !Object.hasOwn(allow, d.id) && !EVENT_TITLE.test(d.title || ''))
    .filter(d => !(Object.hasOwn(coveredElsewhere, d.id) && pages.has(coveredElsewhere[d.id])))
    .filter(d => !london.some(s => covers(s, d)));
}

module.exports = { popularLondonRunsWithoutPage, sameTitle, similarTitle, sameVenue, runCovers, covers };
