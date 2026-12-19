/**
 * Extra sorts offered in the advanced filter panel (BRO-8901), not in the
 * inline SORT bar: a reader asked for "sort by number of reviews" as a proxy
 * for which shows drew the most interest, and the owner wanted these kept off
 * the main controls. Shared by every list page with the panel so the order,
 * labels and chip stay identical.
 */

/** URL values (`?sort=reviews` etc.). */
export const PANEL_SORTS = ['reviews', 'top_reviews', 'audience_reviews'] as const;
export type PanelSort = (typeof PANEL_SORTS)[number];

/** Key of the chip shown under the search bar while a panel sort is active. */
export const PANEL_SORT_CHIP_KEY = 'sort:panel';

export interface PanelSortable {
  title: string;
  criticScore?: { reviewCount?: number | null; tier1Count?: number | null } | null;
  /** Active audience reviews across platforms (serialize-show). */
  audienceReviewCount?: number | null;
}

interface PanelSortDef {
  value: PanelSort;
  /** Pill label in the panel. */
  label: string;
  count: (show: PanelSortable) => number;
}

/** "Top critics" is the reader-facing name for Tier 1 outlets (NYT, Vulture, Variety, ...). */
export const PANEL_SORT_DEFS: readonly PanelSortDef[] = [
  { value: 'reviews', label: 'Most reviews', count: (s) => s.criticScore?.reviewCount ?? 0 },
  { value: 'top_reviews', label: 'Most top-critic reviews', count: (s) => s.criticScore?.tier1Count ?? 0 },
  { value: 'audience_reviews', label: 'Most audience reviews', count: (s) => s.audienceReviewCount ?? 0 },
];

export function isPanelSort(sort: string | null | undefined): sort is PanelSort {
  return (PANEL_SORTS as readonly string[]).includes(sort ?? '');
}

function defOf(sort: PanelSort): PanelSortDef {
  return PANEL_SORT_DEFS.find((d) => d.value === sort)!;
}

/**
 * Highest count first; ties alphabetical. Ties deliberately do not use the
 * critic score: some pages hide scores below a review threshold, and a hidden
 * score must not decide visible order.
 */
export function comparePanelSort(sort: PanelSort, a: PanelSortable, b: PanelSortable): number {
  const { count } = defOf(sort);
  const diff = count(b) - count(a);
  if (diff !== 0) return diff;
  return a.title.toLowerCase().localeCompare(b.title.toLowerCase());
}

/** Chip text under the search bar, built like the other panel chips
 *  ("Group: Option", option keeps its own casing), so it cannot drift from the pill. */
export function panelSortChipLabel(sort: PanelSort): string {
  return `Sorted: ${defOf(sort).label}`;
}

/** Prepend the sort chip to the panel's filter chips while a panel sort is on. */
export function withPanelSortChip<C extends { key: string; label: string }>(
  chips: C[],
  sort: string,
): Array<C | { key: string; label: string }> {
  return isPanelSort(sort) ? [{ key: PANEL_SORT_CHIP_KEY, label: panelSortChipLabel(sort) }, ...chips] : chips;
}
