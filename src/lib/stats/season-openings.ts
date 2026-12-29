/**
 * seasonOpenings: every Broadway show that has opened this season, and which
 * of them the diary has seen (BRO-10232).
 *
 * The season's first day comes in as an argument: the one season rule lives in
 * scripts/lib/broadway-season-start.js, and this directory stays dependency
 * free so the iOS app can vendor it.
 */
import type { DiaryRow } from './types';

export interface OpeningShow {
  id: string;
  title: string;
  category?: string | null;
  /** "YYYY-MM-DD" */
  openingDate?: string | null;
  posterUrl?: string | null;
  /** Rows from outside our catalog: their category is only a default. */
  diaryOnly?: boolean;
}

export interface SeasonOpening {
  id: string;
  title: string;
  openingDate: string;
  posterUrl: string | null;
  seen: boolean;
}

export interface SeasonOpenings {
  /** "2026-27" */
  label: string;
  total: number;
  seen: number;
  /** seen / total, 0-1. */
  completion: number;
  /** Seen first, then unseen; newest opening first in each. */
  entries: SeasonOpening[];
  unseen: SeasonOpening[];
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A show counts once its opening night has arrived. An entry dated before the
 * opening (a preview) still counts as seen; one dated after today is a plan.
 */
export function seasonOpenings(
  rows: DiaryRow[],
  shows: Iterable<OpeningShow>,
  opts: { seasonStart: string; today: string },
): SeasonOpenings {
  const { seasonStart, today } = opts;
  const seenIds = new Set<string>();
  for (const r of rows) if (!r.date_seen || r.date_seen.slice(0, 10) <= today) seenIds.add(r.show_id);
  const entries: SeasonOpening[] = [];
  for (const s of Array.from(shows)) {
    const d = s.openingDate;
    if (s.diaryOnly || s.category !== 'broadway' || !d || !ISO_DAY.test(d) || d < seasonStart || d > today) continue;
    entries.push({ id: s.id, title: s.title, openingDate: d, posterUrl: s.posterUrl ?? null, seen: seenIds.has(s.id) });
  }
  entries.sort((a, b) => Number(b.seen) - Number(a.seen) || b.openingDate.localeCompare(a.openingDate) || a.title.localeCompare(b.title));
  const seen = entries.filter((e) => e.seen).length;
  const startYear = parseInt(seasonStart.slice(0, 4), 10);
  return {
    label: `${startYear}-${String(startYear + 1).slice(-2)}`,
    total: entries.length,
    seen,
    completion: entries.length ? seen / entries.length : 0,
    entries,
    unseen: entries.filter((e) => !e.seen),
  };
}
