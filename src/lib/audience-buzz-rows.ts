/**
 * Ranked rows of the /audience-buzz and /west-end/audience-buzz tables. One
 * copy of the ranking: both web pages and the app feed builder
 * (src/lib/mobile-audience-buzz.ts, BRO-9116) call it, so the app list can
 * never drift from the page.
 */
import type { AudienceBuzzData } from './data-types';
import { getTotalAudienceReviews, FULL_CONFIDENCE_AUDIENCE_REVIEWS } from './audience-grade-utils';

/** Broadway ranks shows at the full-confidence bar. */
export const MIN_BW_AUDIENCE_REVIEWS = FULL_CONFIDENCE_AUDIENCE_REVIEWS;

// West End audience-buzz needs a higher threshold than Broadway to avoid Garry-Starr-ranks-#1
// embarrassment. Marquee WE shows have thousands of reviews; small fringe shows with 15-20
// reviews shouldn't outrank Hamilton.
export const MIN_WE_AUDIENCE_REVIEWS = 50;

type ShowInfo = Parameters<typeof getTotalAudienceReviews>[1];
interface RowShow { id: string; status: string }

/** Open shows with a positive combined score and at least `minReviews` reviews, best first. */
export function audienceBuzzRows<S extends RowShow>(
  shows: S[],
  buzzFor: (showId: string) => AudienceBuzzData | null | undefined,
  minReviews: number,
): Array<{ show: S; buzz: AudienceBuzzData }> {
  return shows
    .filter((show) => show.status === 'open')
    .map((show) => ({ show, buzz: buzzFor(show.id) }))
    .filter((item): item is { show: S; buzz: AudienceBuzzData } => {
      if (!item.buzz || item.buzz.combinedScore <= 0) return false;
      return getTotalAudienceReviews(item.buzz, item.show as unknown as ShowInfo) >= minReviews;
    })
    .sort((a, b) => (b.buzz?.combinedScore || 0) - (a.buzz?.combinedScore || 0));
}

/**
 * The /west-end/audience-buzz show list: getWestEndShows() minus Off-West End
 * (category 'off-west-end' is left out on purpose: it has its own audience rows).
 * getWestEndShows() keeps opera (ENO at the Coliseum) out, as
 * getBroadwayShows() does for the Broadway page.
 */
export function westEndBuzzShows<S extends { category?: string }>(westEndShows: S[]): S[] {
  return westEndShows.filter((s) => s.category === 'west-end');
}
