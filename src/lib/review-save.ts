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
 *  2. Repeat of the same save: a stale second tab, or Cancel after a lost reply
 *     and the same rating saved again. Only an EXACT copy is skipped: same show,
 *     date seen, time slot, rating and note, made in the last 30 minutes. A
 *     different rating or note, or an older row, is a real second viewing and
 *     is added as before (the table allows repeat viewings).
 *
 * Not atomic: two saves sent at the same instant can both pass the check. The
 * client id still stops every retry of one save.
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

/** How recent a row must be to count as a repeat of this save. */
export const REPEAT_WINDOW_MS = 30 * 60 * 1000;

/** PostgREST filter for this user's recent rows that could be an exact copy of this save (the note is compared after the read). */
export function exactRepeatFilter(
  userId: string,
  showId: string,
  fields: Pick<NewReviewFields, 'date_seen' | 'time_slot' | 'rating'>,
  now: number = Date.now(),
): string {
  const date = fields.date_seen ? `date_seen=eq.${encodeURIComponent(fields.date_seen)}` : 'date_seen=is.null';
  const slot = fields.time_slot ? `time_slot=eq.${encodeURIComponent(fields.time_slot)}` : 'time_slot=is.null';
  const since = new Date(now - REPEAT_WINDOW_MS).toISOString();
  return `user_id=eq.${encodeURIComponent(userId)}&show_id=eq.${encodeURIComponent(showId)}&${date}&${slot}&rating=eq.${fields.rating}&created_at=gte.${encodeURIComponent(since)}&select=id,review_text&order=created_at.desc&limit=5`;
}

/**
 * The insert id for a save, reused only while the same show, date and time
 * slot are being saved. Saving a different show or viewing after a failed save
 * gets a fresh id, so it can never land on the earlier row.
 */
export function insertIdFor(
  slot: { current: { key: string; id: string } | null },
  showId: string,
  fields: Pick<NewReviewFields, 'date_seen' | 'time_slot'>,
): string {
  const key = `${showId}|${fields.date_seen || ''}|${fields.time_slot || ''}`;
  if (slot.current?.key !== key) slot.current = { key, id: newReviewId() };
  return slot.current.id;
}

export function isDuplicateKey(error: { code?: string } | null | undefined): boolean {
  return !!error && error.code === '23505';
}

/**
 * Saves a new viewing. Get `insertId` from insertIdFor() so every retry of one
 * save sends the same id.
 */
export async function saveNewReview(
  args: { userId: string; showId: string; insertId: string; fields: NewReviewFields },
  deps: SaveNewReviewDeps = defaultDeps,
): Promise<SaveNewReviewResult> {
  const { userId, showId, insertId, fields } = args;
  const userQ = `user_id=eq.${encodeURIComponent(userId)}`;
  const { data: recent, error: readErr } = await deps.select<{ id: string; review_text: string | null }>('reviews', exactRepeatFilter(userId, showId, fields));
  // A failed read only loses this check; the client id still guards retries.
  const copy = !readErr && Array.isArray(recent)
    ? recent.find(r => (r.review_text || null) === (fields.review_text || null))
    : undefined;
  if (copy?.id) return { id: copy.id, outcome: copy.id === insertId ? 'retried' : 'merged', error: null };

  const { data, error } = await deps.insert<{ id?: string }>('reviews', { id: insertId, user_id: userId, show_id: showId, ...fields });
  if (!error) return { id: data?.id ?? insertId, outcome: 'inserted', error: null };
  if (isDuplicateKey(error)) {
    // An earlier attempt of this save landed (its reply was lost). Confirm it is
    // the same show before writing this attempt's values onto it.
    const { data: prior } = await deps.select<{ id: string; show_id: string }>('reviews', `id=eq.${encodeURIComponent(insertId)}&${userQ}&select=id,show_id`);
    if (Array.isArray(prior) && prior[0]?.show_id === showId) {
      const { data: updated, error: updErr } = await deps.update<{ id: string }>('reviews', `id=eq.${encodeURIComponent(insertId)}&${userQ}`, { ...fields, updated_at: new Date().toISOString() });
      if (!updErr && updated) return { id: insertId, outcome: 'retried', error: null };
      return { id: null, outcome: 'failed', error: updErr ?? { message: 'This rating no longer exists. It may have been deleted elsewhere.' } };
    }
    // Not ours to update: save as a new row.
    const freshId = newReviewId();
    const again = await deps.insert<{ id?: string }>('reviews', { id: freshId, user_id: userId, show_id: showId, ...fields });
    if (!again.error) return { id: again.data?.id ?? freshId, outcome: 'inserted', error: null };
    return { id: null, outcome: 'failed', error: again.error };
  }
  return { id: null, outcome: 'failed', error };
}
