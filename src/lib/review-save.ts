/**
 * Duplicate-safe "save a new rating" for the web (BRO-9790).
 *
 * The `reviews` table has no unique key (repeat viewings are allowed), so the
 * database never refuses a second copy. Two edge cases made one viewing into
 * two rows in production (44 duplicate groups across 8 accounts, Dec 22 2026):
 *
 *  1. Lost response: the insert commits, the connection drops before the reply,
 *     the editor shows Retry, and the retry inserts again. Fixed the way the iOS
 *     app does it (hooks/useUserReviews.ts): the row id is generated here and
 *     reused for every attempt, so a retry hits the primary key (23505) and is
 *     treated as already saved.
 *  2. Stale second tab: the show is rated in one tab, then saved again from a
 *     tab that still shows it unrated. Same show + same date seen + same time
 *     slot is the same viewing (the rule the app import uses), so the second
 *     save updates the row that is already there.
 */

import { supabaseRestInsert, supabaseRestSelect, supabaseRestUpdate } from './supabase-rest';

export interface NewReviewFields {
  rating: number;
  review_text: string | null;
  date_seen: string | null;
  time_slot?: string | null;
  curtain_time?: string | null;
  seat?: string | null;
}

export interface SaveNewReviewDeps {
  insert: typeof supabaseRestInsert;
  select: typeof supabaseRestSelect;
  update: typeof supabaseRestUpdate;
}

export type SaveNewReviewResult =
  | { id: string; outcome: 'inserted' | 'retried' | 'merged'; error: null }
  | { id: null; outcome: 'failed'; error: { message: string; code?: string } };

const defaultDeps: SaveNewReviewDeps = { insert: supabaseRestInsert, select: supabaseRestSelect, update: supabaseRestUpdate };

/** A fresh row id. Keep it for every retry of the same save. */
export function newReviewId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // RFC 4122 v4 from Math.random: only for very old browsers without randomUUID.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** PostgREST filter for "this user's row for the same viewing", or null when the save has no date (undated viewings are never merged). */
export function sameViewingFilter(userId: string, showId: string, fields: Pick<NewReviewFields, 'date_seen' | 'time_slot'>): string | null {
  if (!fields.date_seen) return null;
  const slot = fields.time_slot ? `time_slot=eq.${encodeURIComponent(fields.time_slot)}` : 'time_slot=is.null';
  return `user_id=eq.${encodeURIComponent(userId)}&show_id=eq.${encodeURIComponent(showId)}&date_seen=eq.${encodeURIComponent(fields.date_seen)}&${slot}&select=id&order=created_at.asc&limit=1`;
}

export function isDuplicateKey(error: { code?: string } | null | undefined): boolean {
  return !!error && error.code === '23505';
}

/**
 * Saves a new viewing. `insertId` must be the same value on every retry of one
 * save (keep it in a ref until the save succeeds).
 */
export async function saveNewReview(
  args: { userId: string; showId: string; insertId: string; fields: NewReviewFields },
  deps: SaveNewReviewDeps = defaultDeps,
): Promise<SaveNewReviewResult> {
  const { userId, showId, insertId, fields } = args;
  const filter = sameViewingFilter(userId, showId, fields);
  if (filter) {
    const { data: existing, error: readErr } = await deps.select<{ id: string }>('reviews', filter);
    const hit = !readErr && Array.isArray(existing) ? existing[0] : null;
    if (hit?.id) {
      const { data, error } = await deps.update<{ id: string }>('reviews', `id=eq.${encodeURIComponent(hit.id)}&user_id=eq.${encodeURIComponent(userId)}`, { ...fields, updated_at: new Date().toISOString() });
      if (!error && data) return { id: hit.id, outcome: hit.id === insertId ? 'retried' : 'merged', error: null };
      // Deleted between the read and the update: fall through and insert.
    }
  }
  const { data, error } = await deps.insert<{ id?: string }>('reviews', { id: insertId, user_id: userId, show_id: showId, ...fields });
  if (!error) return { id: data?.id ?? insertId, outcome: 'inserted', error: null };
  if (isDuplicateKey(error)) {
    // An earlier attempt of this save landed (its reply was lost). Write this attempt's values onto it.
    const { error: updErr } = await deps.update('reviews', `id=eq.${encodeURIComponent(insertId)}&user_id=eq.${encodeURIComponent(userId)}`, { ...fields, updated_at: new Date().toISOString() });
    if (!updErr) return { id: insertId, outcome: 'retried', error: null };
    return { id: null, outcome: 'failed', error: updErr };
  }
  return { id: null, outcome: 'failed', error };
}
