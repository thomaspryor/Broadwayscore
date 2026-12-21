/**
 * Show genre/format policy — single source of truth for which non-play/musical
 * performance types are "non-theatrical" and therefore should NOT appear on the
 * West End / Broadway plays-and-musicals listings (they'd otherwise show up with
 * a critic score next to plays and musicals — category-error screenshot bait).
 *
 * Owner decision (2026-12-21, BRO-9727): dance, magic, comedy, cabaret, concert
 * and circus shows keep their critic scores and get their own section, "Comedy,
 * Dance & Events" (a /west-end shelf and /browse/london-comedy-dance-events).
 * Genre never changes the market: one in a West End theatre is labelled West End,
 * and one in an Off-West End venue also stays on the Off-West End hub. Opera is
 * deliberately excluded here: it has its own /opera route and isOperaShow() handling.
 *
 * The discovery-side classifier (scripts/lib/genre-classification.js) mirrors
 * NON_THEATRICAL_GENRES; tests/unit/genre-policy-parity.test.mjs fails if the two
 * lists drift. score-buckets-style boundary: this file is browser-safe (no node
 * deps) so client components can import it.
 */

/**
 * Genres that are performances rather than plays/musicals. A show carrying one of
 * these is listed under Comedy, Dance & Events and excluded from the West End
 * plays/musicals listing.
 */
export const NON_THEATRICAL_GENRES = [
  'dance',
  'magic',
  'comedy',
  'cabaret',
  'concert',
  'circus',
] as const;

const NON_THEATRICAL_SET = new Set<string>(NON_THEATRICAL_GENRES);

/** True when a show's genre marks it as a non-play/musical performance. */
export function isNonTheatricalGenre(genre?: string | null): boolean {
  return !!genre && NON_THEATRICAL_SET.has(genre);
}

/**
 * A show that belongs under Comedy, Dance & Events: a non-theatrical genre, or type 'special' (the EVENT pill:
 * concert stagings, holiday shows, immersive experiences). Script twin: isEventShow in
 * scripts/lib/genre-classification.js.
 */
export function isEventShow(show: { genre?: string | null; type?: string }): boolean {
  return show.type !== 'opera' && (isNonTheatricalGenre(show.genre) || show.type === 'special');
}

/** Minimal shape the London-hub routing predicates need. */
type LondonRoutable = { category?: string; genre?: string | null; type?: string };

/** True for any London-market category (west-end or off-west-end). */
function isLondonCategory(category?: string): boolean {
  return category === 'west-end' || category === 'off-west-end';
}

/**
 * Pure per-show routing decisions for the London pages. data-core's
 * getWestEndShows() / getOffWestEndShows() map these over the catalog (plus a
 * HIDDEN_LONDON_IDS exclusion). Extracted here so the routing invariant is
 * unit-testable without loading the full data pipeline (see
 * tests/unit/london-hub-routing.test.ts).
 *
 * Invariants the two predicates jointly guarantee (tested):
 *  - A non-theatrical-genre show is NEVER on the West End listing.
 *  - A non-theatrical-genre London show is ALWAYS in the events section.
 *  - The Off-West End hub never lists a West End category show.
 *  - Every London-category show is in at least one of the three (none orphaned).
 *  - An Off-West End *theatrical* show is intentionally on BOTH (the /west-end
 *    page shows WE + OWE via a venue toggle); only the West End *listing* is
 *    genre-filtered.
 */
export function belongsOnWestEndListing(show: LondonRoutable): boolean {
  // Opera (Royal Opera House) has its own /opera hub, like Met opera is kept off /off-broadway.
  if (show.type === 'opera') return false;
  return isLondonCategory(show.category) && !isEventShow(show);
}

export function belongsOnOffWestEndHub(show: LondonRoutable): boolean {
  if (show.type === 'opera') return false;
  return show.category === 'off-west-end';
}

/** The London "Comedy, Dance & Events" section: West End and Off-West End alike. */
export function belongsInLondonEvents(show: LondonRoutable): boolean {
  return isLondonCategory(show.category) && isEventShow(show);
}
