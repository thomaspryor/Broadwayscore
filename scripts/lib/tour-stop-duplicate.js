'use strict';
/**
 * One UK tour, two pages (BRO-10254). A week of a tour at a London receiving
 * house (New Wimbledon, Richmond) was filed as its own Off-West End show, and
 * the tour later got its own page: The Choir of Man and Dear England 2026. The
 * duplicate rule (shows-duplicate-rule.js) never pairs them because it only
 * compares rows in the same market. Pure.
 *
 * A pair: same title, one row a UK tour, the other not a tour, its dates inside
 * the tour's, and it plays a London receiving house or the tour's own first
 * theatre. A West End or Sadler's Wells season inside a tour's dates is its own
 * production page and is left alone.
 */
const { normalizeTitle } = require('./deduplication');
const { isLondonReceivingHouse } = require('./venue-classification');

const isUkTour = (s) => (Array.isArray(s.tags) && s.tags.includes('uk-tour')) || /-uk-tour-/.test(s.id || '');
const theatre = (v) => String(v || '').toLowerCase().replace(/\([^)]*\)/g, ' ').split(',')[0].replace(/[^a-z0-9]+/g, ' ').trim();
const start = (s) => s.previewsStartDate || s.openingDate || null;

function isStopOf(stop, tour) {
  if (!isUkTour(tour) || isUkTour(stop) || stop.id === tour.id) return false;
  if (normalizeTitle(stop.title || '') !== normalizeTitle(tour.title || '')) return false;
  const [from, to, at, end] = [start(tour), tour.closingDate, start(stop), stop.closingDate];
  if (!from || !to || !at || at < from || at > to || (end && end > to)) return false;
  return isLondonReceivingHouse(stop.venue) || (theatre(stop.venue) !== '' && theatre(stop.venue) === theatre(tour.venue));
}

/** @returns {{stop: string, tour: string}[]} every pair among the rows. */
function findTourStopPages(rows) {
  const shows = (rows || []).filter((s) => s && s.id && s.title);
  const pairs = [];
  for (const tour of shows.filter(isUkTour)) {
    for (const stop of shows) if (isStopOf(stop, tour)) pairs.push({ stop: stop.id, tour: tour.id });
  }
  return pairs;
}

module.exports = { findTourStopPages, isStopOf };
