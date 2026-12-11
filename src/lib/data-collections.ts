/**
 * Collections (BRO-9163): outside lists tallied into one page, e.g. the
 * critics' year-end best-of lists. Data: data/collections.json. A new
 * collection is a new entry there; /collections/[slug] renders any of them.
 */
import collectionsData from '../../data/collections.json';
import { tallyCollection } from '../../scripts/lib/collection-tally';

export interface CollectionEntry {
  title: string;
  showId: string | null;
}

export interface CollectionList {
  id: string;
  outlet: string;
  outletShort: string;
  critic: string;
  url: string;
  publishedDate: string | null;
  ranked: boolean;
  source?: string;
  addedAt?: string;
  /** Found and added by the daily discover-collection-lists job. */
  autoAdded?: boolean;
  entries: CollectionEntry[];
}

export interface Collection {
  slug: string;
  title: string;
  kicker?: string;
  kind: 'critic-lists';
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
  count: number;
  listIds: string[];
  outlets: string[];
  bestRank: number | null;
}

export interface CollectionTally {
  rows: CollectionTallyRow[];
  /** Rows sharing the top count (1 = a clear No. 1). */
  tiedAtTop: number;
  listCount: number;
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
