/**
 * Loader for data/tony-category-rulings.json (BRO-9735). Pure logic lives in
 * tony-season-groups.ts (applyCategoryRuling); this file only reads the data.
 */
import rulingsData from '../../data/tony-category-rulings.json';
import type { TonyCategoryRuling } from './tony-season-groups';

const SEASONS = (rulingsData as { seasons: Record<string, Record<string, TonyCategoryRuling>> }).seasons;

/**
 * The committee's category ruling for a show, if any. A production competes in
 * exactly one Tony season, so the show id alone is enough to find it.
 */
export function getTonyCategoryRuling(showId: string): TonyCategoryRuling | null {
  for (const season of Object.values(SEASONS)) {
    if (season[showId]) return season[showId];
  }
  return null;
}

/** All rulings for one season (awards.json short label, e.g. "2026-27"), with the earliest and latest ruling dates. */
export function getSeasonCategoryRulings(awardsSeason: string): { rulings: Record<string, TonyCategoryRuling>; ruledOnDates: string[] } {
  const rulings = SEASONS[awardsSeason] ?? {};
  const ruledOnDates = Array.from(new Set(Object.values(rulings).map(r => r.ruledOn).filter((d): d is string => !!d))).sort();
  return { rulings, ruledOnDates };
}
