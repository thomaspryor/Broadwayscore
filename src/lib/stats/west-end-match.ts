/**
 * Diary venue -> West End theater, the London half of the theater tracker.
 *
 * Separate from venue-match.ts on purpose. That matcher drops everything after
 * a comma, which is right for "Marquis Theatre, New York" but would turn
 * "Theatre Royal, Drury Lane" and "Theatre Royal, Haymarket" into the same
 * theater. Names also repeat across the two cities (Palace, Lyric, Lyceum), so
 * a match always needs the show's London category.
 */

import houseTable from './west-end-houses.json';
import { matchVenueToHouse } from './venue-match';
import type { HouseIndex } from './venue-match';

export interface WestEndHouse {
  capacity: number;
  yearBuilt: number;
  /** Former names, and stages inside the same building. */
  names?: string[];
  /** Seats of the building's smaller stages, by a word in the venue name. */
  stages?: Record<string, number>;
}

export const WEST_END_HOUSES: Record<string, WestEndHouse> = Object.fromEntries(
  Object.entries(houseTable as Record<string, unknown>).filter(([name]) => !name.startsWith('_')),
) as Record<string, WestEndHouse>;

const LONDON_CATEGORIES = new Set(['west-end', 'off-west-end']);

function normalizeLondonVenue(venue: string): string {
  return venue
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['\u2018\u2019\u02bc\u02b9\u2032.@]/g, '')
    .replace(/[,\s]+/g, ' ')
    .trim()
    .replace(/^the /, '')
    .replace(/^(.+) (london|west end)$/, '$1')
    .replace(/ (theatre|theater)$/, '')
    .replace(/\btheater\b/g, 'theatre');
}

/**
 * Notes in brackets that don't change which building it is. Anything else
 * stays, because it is usually a place: "Palace Theatre (Manchester)".
 */
const HARMLESS_NOTE =
  /\s*\((london|west end|shaftesbury ave(nue)?|staged concert|in concert|formerly [^)]*|previously [^)]*|now [^)]*|main (house|stage|theatre)|main|studio|studio theatre|upstairs|downstairs)\)\s*$/i;

/** "Haymarket, Theatre Royal" and "Apollo Theatre, Shaftesbury Avenue" forms. */
function londonKeys(venue: string): string[] {
  const keys = [normalizeLondonVenue(venue)];
  const parts = venue.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    if (/^theat(re|er) royal$/i.test(parts[1])) keys.push(normalizeLondonVenue(`${parts[1]} ${parts[0]}`));
    if (/^shaftesbury ave(nue)?$/i.test(parts[1])) keys.push(normalizeLondonVenue(parts[0]));
  }
  return keys;
}

const INDEX: Map<string, string> = (() => {
  const index = new Map<string, string>();
  const names = Object.keys(WEST_END_HOUSES);
  // Current names first, so a former name can never take over a real theater.
  for (const name of names) index.set(normalizeLondonVenue(name), name);
  for (const name of names) {
    for (const other of WEST_END_HOUSES[name].names ?? []) {
      const key = normalizeLondonVenue(other);
      if (!index.has(key)) index.set(key, name);
    }
  }
  return index;
})();

function lookUp(venue: string): string | null {
  for (const key of londonKeys(venue.replace(HARMLESS_NOTE, ''))) {
    const house = INDEX.get(key);
    if (house) return house;
  }
  return null;
}

/**
 * "National Theatre - Olivier", "National Theatre (Dorfman)": a building and
 * its stage, accepted only when both halves are the same theater. "The Old Vic
 * - In Camera" was a stream, "National Theatre (Bridge)" is somewhere else.
 */
function lookUpStage(venue: string): string | null {
  const parts = venue.split(/\s+[-\u2013\u2014|]\s+|\s*[()]\s*/).filter(Boolean);
  if (parts.length !== 2) return null;
  const house = lookUp(parts[0]);
  return house && lookUp(parts[1]) === house ? house : null;
}

/** The West End theater a London show played, or null (Off-West End, other cities). */
export function matchVenueToWestEndHouse(venue: string | null | undefined, category?: string | null): string | null {
  if (!venue || !category || !LONDON_CATEGORIES.has(category)) return null;
  return lookUp(venue) ?? lookUpStage(venue);
}

/** Seats in the room a show played: the smaller stage where the venue names one. */
export function westEndCapacity(house: string, venue: string): number | null {
  const meta = WEST_END_HOUSES[house];
  if (!meta) return null;
  const name = venue.toLowerCase();
  const stage = Object.keys(meta.stages ?? {}).find((word) => name.includes(word));
  return stage ? meta.stages![stage] : meta.capacity;
}

/**
 * One key per venue in neither list. The town is part of the name ("Palace
 * Theatre, Watford" and "Palace Theatre, Manchester" are two); the stage, the
 * spelling of "theatre" and a leading "the" are not.
 */
export function otherVenueKey(venue: string | null | undefined): string {
  if (!venue) return '';
  return venue
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f'\u2018\u2019\u02bc\u02b9\u2032.]/g, '')
    .replace(HARMLESS_NOTE, '')
    .replace(/,\s*(new york( city)?|nyc|ny|london)\s*$/, '')
    .split(/\s*[,()]\s*/)
    .map((part) => part.replace(/^the\s+/, '').replace(/\s+(theatre|theater)$/, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(', ');
}

/**
 * One key per physical theater, for "how many theaters have you been to".
 * A renamed house or a second stage in the same building is the same theater;
 * London's Palace and Broadway's Palace are two. '' when the venue is unknown.
 */
export function theaterKey(
  venue: string | null | undefined,
  category: string | null | undefined,
  broadway?: HouseIndex | null,
): string {
  const bway = broadway ? matchVenueToHouse(venue, broadway, { category }) : null;
  if (bway) return `broadway:${bway}`;
  const london = matchVenueToWestEndHouse(venue, category);
  if (london) return `west-end:${london}`;
  return otherVenueKey(venue);
}

/** The name to list a theater under: its current name, city added where both cities have one. */
export function theaterName(
  venue: string | null | undefined,
  category: string | null | undefined,
  broadway: HouseIndex,
): string {
  const bway = matchVenueToHouse(venue, broadway, { category });
  if (bway) return bway;
  const london = matchVenueToWestEndHouse(venue, category);
  // "Sondheim Theatre" too: beside "Stephen Sondheim Theatre" both headings would read Sondheim.
  if (london) return broadway.houses.some((h) => ` ${h}`.endsWith(` ${london}`)) ? `${london}, London` : london;
  return venue ?? '';
}
