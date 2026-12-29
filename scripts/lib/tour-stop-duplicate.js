'use strict';
/**
 * One UK tour, two pages (BRO-10254). A week of a tour at a London receiving
 * house (New Wimbledon, Richmond) was filed as its own Off-West End show, and
 * the tour later got its own page: The Choir of Man and Dear England 2026. The
 * duplicate rule (shows-duplicate-rule.js) never pairs them because it only
 * compares rows in the same market. Pure.
 *
 * A pair: same title, one row a UK tour, the other not a tour, its dates inside
 * the tour's, playing a London receiving house (those take tours in, they do not
 * produce). A West End, Sadler's Wells or Theatre Royal Stratford East season
 * inside a tour's dates is its own page and is left alone, and so is a pair either
 * row declares in `distinctFrom`.
 */
const { normalizeTitle } = require('./deduplication');
const { isLondonReceivingHouse } = require('./venue-classification');

const isUkTour = (s) => (Array.isArray(s.tags) && s.tags.includes('uk-tour')) || /-uk-tour-/.test(s.id || '');
const start = (s) => s.previewsStartDate || s.openingDate || null;
const declares = (a, b) => Array.isArray(a.distinctFrom) && a.distinctFrom.includes(b.id);

function isStopOf(stop, tour) {
  if (!isUkTour(tour) || isUkTour(stop) || !isLondonReceivingHouse(stop.venue)) return false;
  if (declares(stop, tour) || declares(tour, stop)) return false;
  const [from, to, at, end] = [start(tour), tour.closingDate, start(stop), stop.closingDate];
  if (!from || !to || !at || at < from || at > to || (end && end > to)) return false;
  return normalizeTitle(stop.title || '') === normalizeTitle(tour.title || '');
}

/** @returns {{stop: string, tour: string}[]} every pair among the rows. */
function findTourStopPages(rows) {
  const shows = (rows || []).filter((s) => s && s.id && s.title);
  const stops = shows.filter((s) => !isUkTour(s) && isLondonReceivingHouse(s.venue));
  return shows.filter(isUkTour).flatMap((tour) => stops.filter((stop) => isStopOf(stop, tour)).map((stop) => ({ stop: stop.id, tour: tour.id })));
}

/** Ids of the rows that make a pair with `show`, whichever side it is. */
function tourStopTwins(rows, show) {
  return (rows || []).filter((s) => s && s.id && s.title && s.id !== show.id && (isStopOf(s, show) || isStopOf(show, s))).map((s) => s.id);
}

module.exports = { findTourStopPages, tourStopTwins, isStopOf };
