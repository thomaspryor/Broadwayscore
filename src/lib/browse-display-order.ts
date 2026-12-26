/**
 * The order a /browse/<slug> or /best/<category> list is drawn in on first
 * load (BRO-9116), for the app's collection feeds (src/lib/mobile-collections.ts).
 *
 * getBrowseList()/getBestOfList() return the server order, but the page hands
 * those rows to BrowseListClient, which re-sorts them in the browser by its
 * initial sort state (and, on the tours hub, shows only the first status
 * bucket). This module is that first render: the page's defaultSort prop, the
 * component's initial sort state, its comparator and its status filter.
 *
 * BrowseListClient.tsx keeps its own copy of the comparator for now (moving it
 * here is a design-gated UI edit). tests/unit/mobile-browse-collections-live.test.js
 * renders the REAL page element and BrowseListClient (react-dom/server) and
 * asserts the app rows come out in the same order, so the two cannot drift
 * silently.
 */
import { compareScore } from './browse-sort';
import { hasEnoughReviews } from '@/config/score-buckets';
import { scoreGateArg } from '@/config/scoring';

/** BrowseListClient's SortOption values reachable as an initial state. */
export type BrowseSortState = 'score' | 'newest' | 'oldest' | 'closing' | 'performances' | 'custom';

export type BrowseStatusBucket = 'road' | 'soon' | 'closed' | 'all';

export interface BrowseOrderShow {
  id: string;
  title: string;
  status: string;
  type?: string | null;
  category?: string | null;
  openingDate?: string | null;
  closingDate?: string | null;
  criticScore?: { score?: number | null; reviewCount?: number | null; tier1Count?: number | null; tier2Count?: number | null } | null;
}

interface BrowsePageSortConfig {
  source?: string;
  customSort?: unknown;
  sort?: string;
}

/** The defaultSort prop /browse/[slug] passes BrowseListClient (page.tsx). */
export function browsePageDefaultSort(config: BrowsePageSortConfig): string {
  if (config.source === 'tour') return 'opening-date';
  if (config.customSort) return 'custom';
  return config.sort || 'score';
}

/** BrowseListClient's useState initialiser for `sort`. */
export function browseInitialSortState(defaultSort: string): BrowseSortState {
  if (defaultSort === 'custom') return 'custom';
  if (defaultSort === 'performances') return 'performances';
  if (defaultSort === 'closing-date') return 'closing';
  if (defaultSort === 'opening-date-asc') return 'oldest';
  if (defaultSort === 'opening-date') return 'newest';
  return 'score';
}

/** BrowseListClient's status bucket (tours hub Status filter). */
export function browseStatusBucket(status: string): Exclude<BrowseStatusBucket, 'all'> {
  return status === 'closed' ? 'closed' : status === 'upcoming' ? 'soon' : 'road';
}

/** The status pill BrowseListClient selects first: the first present of road, soon, closed. */
export function browseInitialStatusBucket(shows: readonly Pick<BrowseOrderShow, 'status'>[]): BrowseStatusBucket {
  const present = new Set(shows.map((s) => browseStatusBucket(s.status)));
  return (['road', 'soon', 'closed'] as const).find((b) => present.has(b)) ?? 'all';
}

/** The score a Critics sort ranks by: null (TBD, last) until the show has enough reviews. */
export function browseEffectiveScore(show: BrowseOrderShow): number | null {
  const cs = show.criticScore;
  const reviewCount = cs?.reviewCount ?? 0;
  const t1t2 = (cs?.tier1Count ?? 0) + (cs?.tier2Count ?? 0);
  if (!hasEnoughReviews(reviewCount, show.category ?? undefined, t1t2, scoreGateArg(show))) return null;
  return cs?.score ?? null;
}

function time(d: string | null | undefined): number {
  return new Date(d as string).getTime();
}

/** BrowseListClient's comparator for one sort state (critics score mode). */
export function compareBrowseShows<S extends BrowseOrderShow>(
  a: S,
  b: S,
  sort: BrowseSortState,
  performancesOf: (s: S) => number | null | undefined = () => undefined,
): number {
  switch (sort) {
    case 'score':
      return compareScore(browseEffectiveScore(a), browseEffectiveScore(b), false);
    case 'newest':
      if (!a.openingDate && !b.openingDate) return 0;
      if (!a.openingDate) return 1;
      if (!b.openingDate) return -1;
      return time(b.openingDate) - time(a.openingDate);
    case 'oldest':
      if (!a.openingDate && !b.openingDate) return 0;
      if (!a.openingDate) return 1;
      if (!b.openingDate) return -1;
      return time(a.openingDate) - time(b.openingDate);
    case 'closing':
      if (a.closingDate && b.closingDate) return time(a.closingDate) - time(b.closingDate);
      if (a.closingDate) return -1;
      if (b.closingDate) return 1;
      return compareScore(browseEffectiveScore(a), browseEffectiveScore(b), false);
    case 'performances':
      return (performancesOf(b) ?? 0) - (performancesOf(a) ?? 0);
    default:
      return 0;
  }
}

export interface BrowseDisplayOptions<S> {
  /** The defaultSort prop the page passes (browsePageDefaultSort, or 'score' on /best). */
  defaultSort: string;
  /** The tours hub's Status filter (page: statusFilter={isTourHub}). */
  statusFilter?: boolean;
  /** Only read for the performances sort (page: allTime.performances when config.sort === 'performances'). */
  performancesOf?: (s: S) => number | null | undefined;
}

/** The rows BrowseListClient draws on first load, in order (Type and City filters start at All). */
export function browseDisplayOrder<S extends BrowseOrderShow>(shows: readonly S[], opts: BrowseDisplayOptions<S>): S[] {
  let rows = [...shows];
  if (opts.statusFilter) {
    const bucket = browseInitialStatusBucket(rows);
    if (bucket !== 'all') rows = rows.filter((s) => browseStatusBucket(s.status) === bucket);
  }
  const sort = browseInitialSortState(opts.defaultSort);
  return rows.sort((a, b) => compareBrowseShows(a, b, sort, opts.performancesOf));
}
