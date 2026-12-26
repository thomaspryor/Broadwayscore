/**
 * App feed for the native Box Office screen (BRO-9116):
 * public/data/box-office-mobile.json, written by
 * scripts/generate-mobile-collections.js.
 *
 * The rows come from the SAME ranking functions the /box-office page calls
 * (thisWeekRows, allTimeLeaderRows in ./box-office-this-week), so the app list
 * cannot drift from the page. Rows are compact arrays that carry everything
 * the screen draws, so first content never waits on mobile-shows.json.
 */
import { thisWeekRows, allTimeLeaderRows } from './box-office-this-week';
import type { ShowGrosses } from './data-types';

/** Bump when a row's shape changes; the app rejects versions it does not know. */
export const BOX_OFFICE_MOBILE_VERSION = 1;

/** [slug, title, img, gross, grossPrevWeek, capacity, capacityPrevWeek, atp, attendance] */
export type BoxOfficeWeekRow = [string, string, string | null, number, number | null, number | null, number | null, number | null, number | null];
/** [slug, title, img, gross, performances] */
export type BoxOfficeAllTimeRow = [string, string, string | null, number, number | null];

export interface BoxOfficeMobile {
  v: number;
  generatedAt: string;
  /** Broadway League reporting week, as the page prints it ("Week ending ..."). */
  weekEnding: string;
  lastUpdated: string;
  week: BoxOfficeWeekRow[];
  allTime: BoxOfficeAllTimeRow[];
}

export interface FeedShow {
  slug: string;
  title: string;
  status: string;
  images?: { thumbnail?: string | null; poster?: string | null; hero?: string | null } | null;
}

export interface BoxOfficeInput<S extends FeedShow> {
  shows: S[];
  grossesFor: (slug: string) => ShowGrosses | null | undefined;
  weekEnding: string;
  lastUpdated: string;
  generatedAt: string;
  /** Maps an image path to the URL the app loads (the generator adds ?v=). */
  imagePath?: (p: string) => string;
}

const num = (n: number | null | undefined): number | null => (typeof n === 'number' && Number.isFinite(n) ? n : null);
const round1 = (n: number | null | undefined): number | null => { const v = num(n); return v === null ? null : Math.round(v * 10) / 10; };
const whole = (n: number | null | undefined): number | null => { const v = num(n); return v === null ? null : Math.round(v); };

/** The thumbnail the app's list rows draw (poster as a fallback). */
export function feedShowImage(show: FeedShow, imagePath: (p: string) => string = (p) => p): string | null {
  const p = show.images?.thumbnail || show.images?.poster || null;
  return p ? imagePath(p) : null;
}

export function buildBoxOfficeMobile<S extends FeedShow>(input: BoxOfficeInput<S>): BoxOfficeMobile {
  const img = (s: S) => feedShowImage(s, input.imagePath);
  const week = thisWeekRows(input.shows, input.grossesFor).map(({ show, grosses }): BoxOfficeWeekRow => {
    const w = grosses?.thisWeek;
    return [
      show.slug, show.title, img(show),
      whole(w?.gross) ?? 0, whole(w?.grossPrevWeek),
      round1(w?.capacity), round1(w?.capacityPrevWeek),
      whole(w?.atp), whole(w?.attendance),
    ];
  });
  const allTime = allTimeLeaderRows(input.shows, input.grossesFor).map(({ show, grosses }): BoxOfficeAllTimeRow => [
    show.slug, show.title, img(show), whole(grosses?.allTime?.gross) ?? 0, whole(grosses?.allTime?.performances),
  ]);
  return {
    v: BOX_OFFICE_MOBILE_VERSION,
    generatedAt: input.generatedAt,
    weekEnding: input.weekEnding,
    lastUpdated: input.lastUpdated,
    week,
    allTime,
  };
}
