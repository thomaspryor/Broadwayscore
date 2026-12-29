/**
 * computeYearRecap: the facts on the "My 2026 in theater" share picture
 * (BRO-10204). The website and the iPhone app both print exactly this, so the
 * two pictures can never disagree about someone's year.
 *
 * Pure: rows + show metadata + the parsed stats-reviews artifact in, plain
 * object out. Everything is about ONE calendar year, including the critic,
 * who is ranked on that year's shows only (Aisle Mates is all-time and needs
 * 15 shared shows, which few people reach in a year).
 */

import type { DiaryRow, ShowMetaIndex, StatsReviews } from './types';
import { parseRating, yearOf } from './parse';
import { computeDiaryStats, type MonthBucket } from './diary-stats';
import type { HouseIndex } from './venue-match';
import { alignCritics, RISING_MIN_SHARED } from './align-critics';

/** Distinct shows in the year before a recap is worth sharing. */
export const RECAP_MIN_SHOWS = 3;
/** Below half, "agreed with most" would be naming someone you disagree with. */
export const RECAP_CRITIC_MIN_ALIGNMENT = 0.5;

export interface RecapCritic {
  name: string;
  /** Where they reviewed most of the shared shows; null when unknown. */
  outlet: string | null;
  aligned: number;
  shared: number;
}

export interface YearRecap {
  year: number;
  /** True before December of the year itself: "My 2027 in theater, so far". */
  soFar: boolean;
  /** Distinct shows. */
  shows: number;
  /** Diary entries, counting repeat visits. */
  visits: number;
  theaters: number;
  /** Best star rating given in the year, null when nothing is rated. */
  topRating: number | null;
  /** Every show tied at topRating, most recently seen first. */
  topShowIds: string[];
  critic: RecapCritic | null;
  /** Stands in for the critic when no one qualifies. Null when no one month stands out. */
  busiestMonth: MonthBucket | null;
  /** All distinct shows, best rated first, then most recent. */
  showIds: string[];
}

export interface YearRecapInput {
  rows: DiaryRow[];
  showMeta: ShowMetaIndex;
  /** Null while loading or if it failed: the recap then has no critic. */
  reviews: StatsReviews | null;
  year: number;
  /** "YYYY-MM-DD", the reader's local date. Later rows are plans, not visits. */
  today: string;
  /** The Stats screen's house index, so theaters are counted the same way there. */
  houseIndex?: HouseIndex;
}

/**
 * The year the share button offers, or null to hide it. Looking at one year
 * offers that year. Any other scope offers the year just lived, only while
 * people are looking back: December (this year) and January (last year).
 */
export function recapYearFor(scope: { kind: string; year?: number }, today: string): number | null {
  if (scope.kind === 'year') return scope.year ?? null;
  if (scope.kind !== 'all') return null;
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  if (month === 12) return year;
  if (month === 1) return year - 1;
  return null;
}

/** The outlet a critic covered most of these shows for, one vote per show (ties by name). */
function mainOutlet(criticIndex: number, showIds: string[], reviews: StatsReviews): string | null {
  const counts = new Map<string, number>();
  for (const id of showIds) {
    const names = new Set<string>();
    for (const [critic, outlet] of reviews.shows[id] ?? []) {
      const name = critic === criticIndex ? reviews.outlets[outlet]?.[0] : undefined;
      if (name) names.add(name);
    }
    names.forEach((name) => counts.set(name, (counts.get(name) ?? 0) + 1));
  }
  const [best] = Array.from(counts.entries()).sort(([a, n], [b, m]) => m - n || a.localeCompare(b));
  return best?.[0] ?? null;
}

/**
 * Agreement weighted by how much there is to go on, so agreeing on 19 of 20
 * shows beats 5 of 5. (Laplace: one imagined agreement, one imagined miss.)
 */
function agreementStrength(c: { aligned: number; shared: number }): number {
  return (c.aligned + 1) / (c.shared + 2);
}

export function computeYearRecap({ rows, showMeta, reviews, year, today, houseIndex }: YearRecapInput): YearRecap | null {
  const inYear = rows.filter((r) => yearOf(r.date_seen) === year && (r.date_seen as string) <= today);

  // One entry per show: its best rating and its latest visit.
  const byShow = new Map<string, { rating: number | null; last: string }>();
  for (const row of inYear) {
    const rating = parseRating(row.rating);
    const seen = row.date_seen as string;
    const prev = byShow.get(row.show_id);
    if (!prev) {
      byShow.set(row.show_id, { rating, last: seen });
      continue;
    }
    if (rating !== null && (prev.rating === null || rating > prev.rating)) prev.rating = rating;
    if (seen > prev.last) prev.last = seen;
  }
  if (byShow.size < RECAP_MIN_SHOWS) return null;

  const ranked = Array.from(byShow.entries()).sort(
    ([idA, a], [idB, b]) =>
      (b.rating ?? 0) - (a.rating ?? 0) || b.last.localeCompare(a.last) || idA.localeCompare(idB),
  );
  const topRating = ranked[0][1].rating;
  const diary = computeDiaryStats(inYear, showMeta, { today, houseIndex });

  const [mate] = reviews
    ? alignCritics(inYear, reviews)
        .critics.filter((c) => c.shared >= RISING_MIN_SHARED && c.alignment >= RECAP_CRITIC_MIN_ALIGNMENT)
        .sort((a, b) => agreementStrength(b) - agreementStrength(a) || b.shared - a.shared || a.name.localeCompare(b.name))
    : [];
  // The outlet comes from the shows the agreement was counted on: rated ones.
  const ratedIds = ranked.filter(([, s]) => s.rating !== null).map(([id]) => id);
  const critic: RecapCritic | null =
    mate && reviews
      ? { name: mate.name, outlet: mainOutlet(mate.index, ratedIds, reviews), aligned: mate.aligned, shared: mate.shared }
      : null;

  // A month is only "busiest" when it beat every other one, with two visits or more.
  const peak = diary.busiestMonth;
  const busiestMonth =
    peak && peak.count > 1 && diary.byMonth.filter((m) => m.count === peak.count).length === 1 ? peak : null;

  return {
    year,
    soFar: today.slice(0, 7) < `${year}-12`,
    shows: byShow.size,
    visits: inYear.length,
    theaters: diary.distinctTheaters,
    topRating,
    topShowIds: topRating === null ? [] : ranked.filter(([, s]) => s.rating === topRating).map(([id]) => id),
    critic,
    busiestMonth,
    showIds: ranked.map(([id]) => id),
  };
}

/** The picture's title: "My 2026 in theater". */
export function recapTitle(recap: Pick<YearRecap, 'year'>): string {
  return `My ${recap.year} in theater`;
}

/**
 * Poster height for the wall: as tall as its columns, its row cap and the
 * space left under everything else allow, so the cards never reach the footer.
 */
export function recapPosterHeight(o: { columnWidth: number; rows: number; gap: number; oneRowMax: number; twoRowMax: number; available: number }): number {
  if (o.rows < 1) return 0;
  const cap = o.rows > 1 ? o.twoRowMax : o.oneRowMax;
  return Math.max(0, Math.min(cap, o.columnWidth * 1.5, (o.available - (o.rows - 1) * o.gap) / o.rows));
}

/** How many posters fill whole rows, and in how many columns. */
export function recapPosterGrid(available: number): { count: number; columns: number } {
  if (available >= 10) return { count: 10, columns: 5 };
  if (available >= 8) return { count: 8, columns: 4 };
  if (available >= 6) return { count: 6, columns: 3 };
  return { count: Math.max(available, 0), columns: Math.max(available, 0) };
}

/** The line under a critic's name: "Agreed on 9 of 12 we both rated". */
export function recapCriticLine(critic: Pick<RecapCritic, 'aligned' | 'shared'>): string {
  return `Agreed on ${critic.aligned} of ${critic.shared} we both rated`;
}
