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

// BRO-9671: comma-inverted names ("Haymarket, Theatre Royal") also match via
// their comma-stripped and flipped forms, only in the inversion shape (one part
// a bare "Theatre"/"Theatre Royal", no parentheses, optional trailing
// ", London"). Mirrors commaVariants in scripts/lib/venue-classification.js;
// parity: tests/unit/venue-classification-comma-parity.test.ts.
const THEATRE_HEAD_RE = /^(the\s+)?theat(re|er)(\s+royal)?$/i;
export function commaVariants(venue: string): string[] {
  if (/[()]/.test(venue)) return [];
  let parts = venue.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 3 && /^london$/i.test(parts[2])) parts = parts.slice(0, 2);
  if (parts.length !== 2) return [];
  if (!parts.some((p) => THEATRE_HEAD_RE.test(p))) return [];
  return [`${parts[0]} ${parts[1]}`, `${parts[1]} ${parts[0]}`];
}

function isListedWestEndVenue(venue: string): boolean {
  if (WEST_END_VENUES.has(normalizeVenueKey(venue))) return true;
  return commaVariants(venue).some((v) => WEST_END_VENUES.has(normalizeVenueKey(v)));
}

export function isOffWestEndVenue(venue?: string): boolean {
  if (!venue || venue === 'TBA') return false;
  return !isListedWestEndVenue(venue);
}
