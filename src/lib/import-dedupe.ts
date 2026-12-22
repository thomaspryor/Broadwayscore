/**
 * Duplicate guard for the bulk import (src/app/my-shows/ImportShows.tsx).
 * Web twin of BroadwayScorecard-app lib/import-dedupe.ts (BRO-9790): keep the
 * two in step. Pure, so it runs under `node --test`.
 *
 * The `reviews` table has no unique constraint (several viewings of one show
 * are allowed), so the database never rejects a repeat. Before this, a resumed
 * import replayed rows that had landed before the app was killed, and a second
 * import of the same Mezzanine file doubled every diary entry.
 */

export interface ReviewKeyRow {
  show_id: string;
  date_seen: string | null;
  rating?: number | string | null;
  review_text?: string | null;
}

/**
 * An exact copy of one viewing: same show, date seen (or both undated), rating
 * and note. Web differs from the app's show + date key on purpose (BRO-9790
 * review): two undated visits, or a matinee and an evening, with different
 * ratings or notes are separate viewings and both import.
 */
export function reviewDedupeKey(
  showId: string,
  dateSeen: string | null | undefined,
  rating?: number | string | null,
  reviewText?: string | null,
): string {
  const r = rating === null || rating === undefined || rating === '' ? '' : String(Number(rating));
  return `${showId}|${dateSeen || ''}|${r}|${(reviewText || '').trim()}`;
}

export function buildReviewKeySet(rows: readonly ReviewKeyRow[]): Set<string> {
  const keys = new Set<string>();
  for (const r of rows) {
    if (r && typeof r.show_id === 'string') keys.add(reviewDedupeKey(r.show_id, r.date_seen, r.rating, r.review_text));
  }
  return keys;
}

/**
 * Checks one review plan against the keys already in the account and records
 * it, so two identical rows in the same file are caught too. Returns true
 * when the plan should be skipped.
 */
export function claimReviewKey(
  keys: Set<string>,
  showId: string,
  dateSeen: string | null | undefined,
  rating?: number | string | null,
  reviewText?: string | null,
): boolean {
  const key = reviewDedupeKey(showId, dateSeen, rating, reviewText);
  if (keys.has(key)) return true;
  keys.add(key);
  return false;
}

/** PostgREST caps a response at its max-rows (1000 on Supabase). */
export const REVIEW_KEY_PAGE_SIZE = 1000;
/** 50 pages = 50,000 diary rows; past that, stop rather than loop forever. */
export const REVIEW_KEY_MAX_PAGES = 50;

/**
 * Pages through `fetchPage` until a short page comes back. Returns null when
 * any page fails, so the caller can fall back instead of trusting half a list.
 */
export async function fetchAllPages<T>(
  fetchPage: (offset: number, limit: number) => Promise<T[] | null>,
  pageSize: number = REVIEW_KEY_PAGE_SIZE,
  maxPages: number = REVIEW_KEY_MAX_PAGES,
): Promise<T[] | null> {
  const out: T[] = [];
  for (let page = 0; page < maxPages; page++) {
    const rows = await fetchPage(page * pageSize, pageSize);
    if (!rows) return null;
    out.push(...rows);
    if (rows.length < pageSize) return out;
  }
  return out;
}
