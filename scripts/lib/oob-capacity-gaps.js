'use strict';
/**
 * BRO-9303: Off-Broadway venues that may be Off-Off-Broadway but carry no label because no seat
 * count was ever confirmed. The venue research publishes a capacity only when two models agree (or
 * one is backed by the venue's own page), so small rooms where one model said "60" and the other
 * said nothing silently lost the label (reader report #1228 named The Tank and others).
 * A gap = a venue with Off-Broadway shows, no label from offOffBroadwayFor, no published capacity,
 * no venue-rooms.json entry, and at least one research model suggesting fewer than 100 seats.
 * Fix one by adding the venue to data/venue-rooms.json from the venue's own page (use the LARGEST
 * room when a venue has several and every room is under 100), or leave it if it is 100+.
 */
const { offOffBroadwayFor, OFF_OFF_BROADWAY_SEAT_LIMIT } = require('./off-off-broadway');
const { stubTheaterName } = require('./page-name-sources');
const { slugify } = require('./url-slug');
// venue-write-guard-ok: builds an in-memory report row for validate-data, never written to shows.json

/**
 * @param {Array<{category?: string, venue?: string|null}>} shows
 * @param {Record<string, {fields?: {capacity?: number}}>} venues venue-info.json `venues`
 * @param {Record<string, {capacity?: number}>} rooms venue-rooms.json `rooms`
 * @param {Record<string, {disagreements?: Array<{field: string, gemini?: any, openai?: any}>}>} disputes venue-info-disagreements.json `disputes`
 * @returns {Array<{venue: string, key: string, suggested: number[], shows: number}>}
 */
function oobCapacityGaps(shows, venues, rooms, disputes) {
  const byKey = new Map();
  for (const s of shows || []) {
    if (!s || s.category !== 'off-broadway' || !s.venue) continue;
    if (offOffBroadwayFor(s, venues, rooms)) continue;
    const name = stubTheaterName(s.venue);
    if (!name) continue;
    const key = `off-broadway/${slugify(name)}`;
    if (typeof venues?.[key]?.fields?.capacity === 'number') continue;
    if (rooms && (rooms[slugify(String(s.venue))] || rooms[slugify(name)])) continue;
    const d = disputes?.[key]?.disagreements?.find((x) => x.field === 'capacity');
    const suggested = d ? [d.gemini, d.openai].filter((n) => Number.isFinite(n) && n > 0) : [];
    if (!suggested.some((n) => n < OFF_OFF_BROADWAY_SEAT_LIMIT)) continue;
    const row = byKey.get(key) || { venue: name, key, suggested, shows: 0 };
    row.shows += 1;
    byKey.set(key, row);
  }
  return [...byKey.values()].sort((a, b) => b.shows - a.shows || a.venue.localeCompare(b.venue));
}

module.exports = { oobCapacityGaps };
