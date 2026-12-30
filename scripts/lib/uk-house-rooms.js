'use strict';
// venue-write-guard-ok: names come from the checked-in data/uk-regional-venues.json table; shows.json writes go through sanitizeVenueForWrite in uk-regional-add-plan.js and promote-ob-venue-candidates.js.
/**
 * uk-house-rooms.js (BRO-7976): the separate theatres a UK regional house runs, from `rooms` in
 * data/uk-regional-venues.json. "Swan theatre, Stratford" is listed as an alias so the house is recognised, but every
 * writer then stored the house's main theatre: 42 shows named the wrong one, and Middlemarch's description was cleared
 * because it (rightly) says Swan Theatre. A room keeps its own name; it still counts as its house everywhere.
 */
const UK_VENUES = require('../../data/uk-regional-venues.json');
const { foldDiacritics } = require('./title-match');

const norm = (s) => ` ${foldDiacritics(String(s || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

const HOUSES = UK_VENUES.filter((h) => h.rooms).map((h) => ({
  house: h,
  rooms: Object.entries(h.rooms).map(([key, name]) => ({ key: norm(key), name, venue: `${name}, ${h.city}` })),
}));

/** The room of `house` (a uk-regional-venues.json row) that `text` names, as { name, venue }, or null. */
function roomNamedIn(house, text) {
  const row = HOUSES.find((h) => h.house === house || h.house.idKey === (house && house.idKey));
  const t = norm(text);
  const hits = row ? row.rooms.filter((r) => t.includes(r.key)) : [];
  // Two rooms named: cannot tell which one this show plays.
  return hits.length === 1 ? { name: hits[0].name, venue: hits[0].venue } : null;
}

/** The house whose room `venue` is ("Swan Theatre, Stratford-upon-Avon"), or undefined. The town is required: there are other Swans. */
function houseOfRoom(venue) {
  const v = norm(venue).replace(/^ the /, ' ');
  const row = HOUSES.find((h) => v.includes(` ${norm(h.house.city).trim().split(' ')[0]} `) && h.rooms.some((r) => [r.key, norm(r.name)].some((k) => v.startsWith(k.replace(/^ the /, ' ')))));
  return row && row.house;
}

module.exports = { roomNamedIn, houseOfRoom, UK_HOUSES: UK_VENUES };
