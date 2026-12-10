'use strict';
/**
 * Off-Off-Broadway display label (BRO-9115). Owner decision 2026-12-10: there are only two
 * groupings (Broadway / not Broadway); Off-Broadway shows in a venue with fewer than 100 seats
 * additionally carry a small "Off-Off-Broadway" LABEL. Category, scoring, counts and browse
 * sections are untouched. Seat counts come only from data/venue-info.json, where a capacity is
 * published only after two web-search models agree or one model is backed by the venue's own
 * page (the `how.capacity` field says which); a venue with no capacity gets no label.
 * One place derives the flag: nothing sets it per show.
 */
const { stubTheaterName } = require('./page-name-sources');
const { slugify } = require('./url-slug');

const OFF_OFF_BROADWAY_SEAT_LIMIT = 100;

/**
 * @param {{category?: string, venue?: string|null}} show
 * @param {Record<string, {fields?: {capacity?: number}}>} venues data/venue-info.json `venues`
 * @returns {{seats: number}|null}
 */
function offOffBroadwayFor(show, venues) {
  if (!show || show.category !== 'off-broadway') return null;
  const name = stubTheaterName(show.venue);
  if (!name) return null;
  const cap = venues && venues[`off-broadway/${slugify(name)}`]?.fields?.capacity;
  if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) return null;
  return cap < OFF_OFF_BROADWAY_SEAT_LIMIT ? { seats: cap } : null;
}

module.exports = { OFF_OFF_BROADWAY_SEAT_LIMIT, offOffBroadwayFor };
