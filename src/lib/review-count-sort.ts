/**
 * "Most reviews first" sort (BRO-8901). Lives in the advanced filter panel,
 * not the inline SORT bar: a reader asked for it as a proxy for "which shows
 * drew the most critical interest", and it is niche enough to keep off the
 * main controls. Shared by every list page that has the panel so the order
 * and the chip wording stay identical.
 */

/** URL value: `?sort=reviews`. */
export const REVIEWS_SORT = 'reviews' as const;

/** Key of the chip shown under the search bar while this sort is active. */
export const REVIEWS_SORT_CHIP_KEY = 'sort:reviews';
export const REVIEWS_SORT_CHIP_LABEL = 'Sorted: most reviews';

interface ReviewCountSortable {
  title: string;
  criticScore?: { score?: number | null; reviewCount?: number | null } | null;
}

export function criticReviewCount(show: ReviewCountSortable): number {
  return show.criticScore?.reviewCount ?? 0;
}

/** Most critic reviews first; ties by critic score (higher first), then title. */
export function compareByReviewCount(a: ReviewCountSortable, b: ReviewCountSortable): number {
  const diff = criticReviewCount(b) - criticReviewCount(a);
  if (diff !== 0) return diff;
  const scoreDiff = (b.criticScore?.score ?? -1) - (a.criticScore?.score ?? -1);
  if (scoreDiff !== 0) return scoreDiff;
  return a.title.toLowerCase().localeCompare(b.title.toLowerCase());
}

/** Prepend the sort chip to the panel's filter chips when the sort is on. */
export function withReviewsSortChip<C extends { key: string; label: string }>(
  chips: C[],
  active: boolean,
): Array<C | { key: string; label: string }> {
  return active ? [{ key: REVIEWS_SORT_CHIP_KEY, label: REVIEWS_SORT_CHIP_LABEL }, ...chips] : chips;
}
