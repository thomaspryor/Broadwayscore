/**
 * Collections (BRO-9163): outside lists tallied into one page, e.g. the
 * critics' year-end best-of lists. Data: data/collections.json. A new
 * collection is a new entry there; /collections/[slug] renders any of them.
 */
import collectionsData from '../../data/collections.json';
import { tallyCollection } from '../../scripts/lib/collection-tally';
import { WEST_END_RETURNS_2026 } from '../../scripts/lib/year-top-ten';
import { getAllShows, getShowById } from './data-core';
import { reviewsRemainingForScore } from '@/config/score-buckets';
import { scoreGateArg } from '@/config/scoring';

export interface CollectionEntry {
  title: string;
  showId: string | null;
  /** Poster art saved by the discovery job when there is no show page (BRO-9357). */
  image?: string;
  imageSource?: string;
}

export interface CollectionList {
  id: string;
  outlet: string;
  outletShort: string;
  critic: string;
  url: string;
  publishedDate: string | null;
  ranked: boolean;
  /** What the ranked flag rests on, e.g. "Numbered 1 to 10." */
  rankingNote?: string;
  source?: string;
  addedAt?: string;
  /** Found and added by the daily discover-collection-lists job. */
  autoAdded?: boolean;
  /** One outlet's team list, each pick from a different staff member; counts half (owner 2026-12-22). */
  staff?: boolean;
  /** Shown under the byline, e.g. when only the top of a long list counts. */
  pageNote?: string;
  /** Shows the list names below the part we count, so the page never calls them "on no list". */
  alsoNamed?: string[];
  entries: CollectionEntry[];
}

export interface Collection {
  slug: string;
  title: string;
  kicker?: string;
  kind: 'critic-lists';
  /** City the lists cover (scripts/lib/collection-market.js); New York when absent. */
  market?: 'new-york' | 'london';
  year?: number;
  description: string;
  published?: string;
  autoDiscover?: { activeFrom?: string; activeUntil?: string };
  lists: CollectionList[];
}

export interface CollectionTallyRow {
  key: string;
  title: string;
  showId: string | null;
  /** Saved art for a row with no show page (public/images/collections/, BRO-9357). */
  image: string | null;
  count: number;
  criticCount: number;
  staffCount: number;
  /** List points: ranked No. 1 = 10 down to 1, unranked pick = 5.5 (scripts/lib/collection-tally.js). */
  points: number;
  listIds: string[];
  /** listId -> rank on that list, or null for an unranked pick. */
  ranks: Record<string, number | null>;
  outlets: string[];
  bestRank: number | null;
}

export interface CollectionTally {
  rows: CollectionTallyRow[];
  /** Rows sharing the top count (1 = a clear No. 1). */
  tiedAtTop: number;
  listCount: number;
  criticListCount: number;
  staffListCount: number;
  outletCount: number;
  showCount: number;
}

type RawCollection = Omit<Collection, 'slug'>;
const RAW = (collectionsData as unknown as { collections: Record<string, RawCollection> }).collections;

export function getAllCollections(): Collection[] {
  return Object.entries(RAW).map(([slug, c]) => ({ slug, ...c }));
}

export function getCollection(slug: string): Collection | undefined {
  const c = RAW[slug];
  return c ? { slug, ...c } : undefined;
}

export function getCollectionTally(collection: Collection): CollectionTally {
  return tallyCollection(collection.lists) as CollectionTally;
}

/** True while the daily job is still looking for new lists for this collection. */
export function isCollectionStillUpdating(collection: Collection, now = new Date()): boolean {
  const a = collection.autoDiscover;
  const today = now.toISOString().slice(0, 10);
  // Same window as the daily job's isActive (scripts/discover-collection-lists.js).
  return !!a?.activeUntil && today <= a.activeUntil && (!a.activeFrom || today >= a.activeFrom);
}

export interface YearRank {
  rank: number;
  /** Shows in the pool: same category, opened in that calendar year, with a displayable critic score. */
  pool: number;
  year: number;
  category: string;
}

/** Back in the West End after an earlier run there, so not a new show of its year (same rule as our own Top 5s). */
export function isReturningRun(showId: string): boolean {
  return Object.hasOwn(WEST_END_RETURNS_2026, showId);
}

const yearPools = new Map<string, { id: string; score: number }[]>();

/**
 * Where a show stands among shows of its own category that opened in the same
 * calendar year, by our critic score (owner 2026-12-11: "the second highest
 * scoring show of this calendar year"). Only shows whose score the site
 * displays count (the ScoreBadge minimum-review gate). Tied rounded scores
 * share a rank. Undefined when the show is not in a pool of 5 or more.
 */
export function getCalendarYearRank(showId: string, year: number, today = new Date().toISOString().slice(0, 10)): YearRank | undefined {
  const show = getShowById(showId);
  if (!show?.category || !show.openingDate?.startsWith(String(year))) return undefined;
  const key = `${show.category}|${year}|${today}`;
  let pool = yearPools.get(key);
  if (!pool) {
    pool = getAllShows()
      .filter(s => s.category === show.category && s.openingDate?.startsWith(String(year)) && s.openingDate <= today && !isReturningRun(s.id))
      .filter(s => s.criticScore?.score != null
        && reviewsRemainingForScore(s.criticScore.reviewCount ?? 0, s.category, (s.criticScore.tier1Count ?? 0) + (s.criticScore.tier2Count ?? 0), scoreGateArg(s)) === 0)
      .map(s => ({ id: s.id, score: Math.round(s.criticScore!.score as number) }));
    yearPools.set(key, pool);
  }
  const me = pool.find(p => p.id === showId);
  if (!me || pool.length < 5) return undefined;
  return { rank: pool.filter(p => p.score > me.score).length + 1, pool: pool.length, year, category: show.category };
}
