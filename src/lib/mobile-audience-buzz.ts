/**
 * App feed for the native Audience Buzz screen (BRO-9116):
 * public/data/audience-buzz-mobile.json, written by
 * scripts/generate-mobile-collections.js.
 *
 * Both markets use the SAME ranking the /audience-buzz and
 * /west-end/audience-buzz pages call (audienceBuzzRows in
 * ./audience-buzz-rows, with each page's review bar and show list), so the
 * app list cannot drift from the pages.
 */
import { audienceBuzzRows, westEndBuzzShows, MIN_BW_AUDIENCE_REVIEWS, MIN_WE_AUDIENCE_REVIEWS } from './audience-buzz-rows';
import { getAudienceGrade, getTotalAudienceReviews } from './audience-grade-utils';
import type { AudienceBuzzData } from './data-types';
import { feedShowImage, type FeedShow } from './mobile-box-office';

/** Bump when a row's shape changes; the app rejects versions it does not know. */
export const AUDIENCE_BUZZ_MOBILE_VERSION = 1;

/** [slug, title, img, score (0-100, rounded), grade, total reviews] */
export type AudienceBuzzRow = [string, string, string | null, number, string, number];

export interface AudienceBuzzMarket {
  /** Sum of the listed shows' reviews (the page header's "N+ audience reviews"). */
  reviews: number;
  rows: AudienceBuzzRow[];
}

export interface AudienceBuzzMobile {
  v: number;
  generatedAt: string;
  lastUpdated: string;
  nyc: AudienceBuzzMarket;
  westEnd: AudienceBuzzMarket;
}

export interface AudienceBuzzShow extends FeedShow { id: string; category?: string }

type ShowInfo = Parameters<typeof getTotalAudienceReviews>[1];

export interface AudienceBuzzInput<S extends AudienceBuzzShow> {
  /** getBroadwayShows(), as /audience-buzz reads it. */
  broadwayShows: S[];
  /** getWestEndShows(), as /west-end/audience-buzz reads it (narrowed to category west-end here, as the page does). */
  westEndShows: S[];
  buzzFor: (showId: string) => AudienceBuzzData | null | undefined;
  lastUpdated: string;
  generatedAt: string;
  imagePath?: (p: string) => string;
}

function marketRows<S extends AudienceBuzzShow>(shows: S[], input: AudienceBuzzInput<S>, minReviews: number): AudienceBuzzMarket {
  let reviews = 0;
  const rows = audienceBuzzRows(shows, input.buzzFor, minReviews).map(({ show, buzz }): AudienceBuzzRow => {
    const total = getTotalAudienceReviews(buzz, show as unknown as ShowInfo);
    reviews += total;
    return [show.slug, show.title, feedShowImage(show, input.imagePath), Math.round(buzz.combinedScore), getAudienceGrade(buzz.combinedScore).grade, total];
  });
  return { reviews, rows };
}

export function buildAudienceBuzzMobile<S extends AudienceBuzzShow>(input: AudienceBuzzInput<S>): AudienceBuzzMobile {
  return {
    v: AUDIENCE_BUZZ_MOBILE_VERSION,
    generatedAt: input.generatedAt,
    lastUpdated: input.lastUpdated,
    nyc: marketRows(input.broadwayShows, input, MIN_BW_AUDIENCE_REVIEWS),
    westEnd: marketRows(westEndBuzzShows(input.westEndShows), input, MIN_WE_AUDIENCE_REVIEWS),
  };
}
