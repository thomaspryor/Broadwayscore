/**
 * Shows a person marked as seen without rating or dating them (the
 * seen_unrated table; Seen lists them under To Be Rated).
 *
 * They answer "have you been?" (checklists, theaters) and nothing else: with no
 * stars and no date they must stay out of ratings, averages, hours and years.
 */
import type { DiaryRow } from './types';

/**
 * The marked shows no diary entry already covers, once each. An entry dated
 * after today is a plan, so it does not cover a show marked as seen.
 */
export function unloggedSeenIds(rows: DiaryRow[], seenUnratedIds: Iterable<string>, today: string): string[] {
  const logged = new Set<string>();
  for (const r of rows) if (!r.date_seen || r.date_seen.slice(0, 10) <= today) logged.add(r.show_id);
  return Array.from(new Set(Array.from(seenUnratedIds))).filter((id) => !!id && !logged.has(id));
}

/** Diary rows plus one undated, unrated row per marked show. */
export function withSeenUnrated(rows: DiaryRow[], seenUnratedIds: Iterable<string>, today: string): DiaryRow[] {
  const extra = unloggedSeenIds(rows, seenUnratedIds, today);
  return extra.length ? [...rows, ...extra.map((show_id) => ({ show_id, rating: null, date_seen: null }))] : rows;
}
