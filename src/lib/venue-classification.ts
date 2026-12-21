// Official West End theatres (SOLT members / Theatreland).
// Anything NOT on this list is classified as Off-West End.
// Single source of truth: data/west-end-venues.json
import venueList from '../../data/west-end-venues.json';
// Normalizer extracted to src/lib/stats/venue-match.ts so the diary→theater
// matcher and this market gate can never disagree on what a venue name is.
// Its behavior is frozen — see the comment on normalizeVenueKey.
import { normalizeVenueKey } from './stats/venue-match';

// Re-export market utilities for server-side consumers that already import from here
export { isLondonMarket, isOffMarket, getMarketMinReviews, getMarketCountry, getMarketCurrency, getMarketLabel, getUkRegionalVenueCity, getAuRegionalVenueCity } from './market-utils';

const WEST_END_VENUES = new Set(venueList as string[]);

// BRO-9671: a two-part "A, B" name ("Haymarket, Theatre Royal") also matches
// via its comma-stripped "A B" and flipped "B A" forms. Mirrors
// scripts/lib/venue-classification.js matchVenueInSet.
function isListedWestEndVenue(venue: string): boolean {
  if (WEST_END_VENUES.has(normalizeVenueKey(venue))) return true;
  const parts = venue.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length !== 2) return false;
  return [`${parts[0]} ${parts[1]}`, `${parts[1]} ${parts[0]}`].some((v) => WEST_END_VENUES.has(normalizeVenueKey(v)));
}

export function isOffWestEndVenue(venue?: string): boolean {
  if (!venue || venue === 'TBA') return false;
  return !isListedWestEndVenue(venue);
}
