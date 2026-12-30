'use client';

import { useState, useEffect } from 'react';
import { supabaseRestSelect } from '@/lib/supabase-rest';
import { ratingsByShow } from '@/lib/unrated';

/**
 * Shared show_id → latest-rating map for the signed-in user.
 *
 * Browse pages render ~30 poster cards, each showing "my relationship with this
 * show" in the corner (ShowPageBookmark). A per-card fetch would be 30 identical
 * GETs, so all instances share ONE in-flight fetch via a module-level cache.
 * (A per-chunk duplicate of this cache costs at most one extra fetch — caching
 * is safe module state, unlike coordination state; see
 * feedback_css_contain_traps_fixed_modals.md.)
 *
 * Refresh: dispatch RATINGS_SYNC_EVENT after any rating save/delete
 * (ShowHeroRedesign does this) — every mounted hook refetches.
 */

export const RATINGS_SYNC_EVENT = 'bsc-ratings-sync';

let cache: { userId: string; promise: Promise<Map<string, number>> } | null = null;

async function fetchRatingsMap(userId: string, onMarksMissing: () => void): Promise<Map<string, number>> {
  // Explicit user_id filter: RLS already scopes to own rows today, but a future
  // public-reviews policy must not turn other people's ratings into "Your rating"
  // chips. Cap well above any real user's show count.
  const [rated, marked] = await Promise.all([
    supabaseRestSelect<{ show_id: string; rating: number }>(
      'reviews',
      `user_id=eq.${userId}&select=show_id,rating,created_at&order=created_at.desc&limit=2000`,
    ),
    // Shows marked as seen with no stars and no date. Failing to read them costs
    // a "Seen" chip, never the ratings, and is not cached.
    supabaseRestSelect<{ show_id: string }>('seen_unrated', `user_id=eq.${userId}&select=show_id&limit=2000`)
      .catch(() => ({ data: null, error: { message: 'failed' } })),
  ]);
  if (rated.error) throw new Error(rated.error.message);
  if (marked.error) onMarksMissing();
  return ratingsByShow(rated.data ?? [], (marked.data ?? []).map(m => m.show_id));
}

function getRatingsMap(userId: string): Promise<Map<string, number>> {
  if (!cache || cache.userId !== userId) {
    const promise = fetchRatingsMap(userId, () => { if (cache?.promise === promise) cache = null; }).catch(e => {
      // Never cache a failure — one transient blip must not blank the chips
      // for the whole session. Next mount retries.
      if (cache?.promise === promise) cache = null;
      throw e;
    });
    cache = { userId, promise };
  }
  return cache.promise;
}

export function invalidateRatingsCache(): void {
  cache = null;
  if (typeof document !== 'undefined') {
    document.dispatchEvent(new CustomEvent(RATINGS_SYNC_EVENT));
  }
}

/** The signed-in user's latest rating for a show, or null. */
export function useMyRating(userId: string | null, showId: string): number | null {
  const [rating, setRating] = useState<number | null>(null);

  useEffect(() => {
    if (!userId) { setRating(null); return; }
    let alive = true;
    const load = () => {
      getRatingsMap(userId).then(map => {
        if (alive) setRating(map.get(showId) ?? null);
      }).catch(() => { /* chip is decorative — stay null on failure */ });
    };
    load();
    const onSync = () => { load(); };
    document.addEventListener(RATINGS_SYNC_EVENT, onSync);
    return () => { alive = false; document.removeEventListener(RATINGS_SYNC_EVENT, onSync); };
  }, [userId, showId]);

  return rating;
}

/**
 * The whole show_id → rating map for the signed-in user (shares the one fetch
 * above), or null while loading / signed out. Every key is a show the user has
 * marked seen, rated or not (BRO-7628). 'failed' when the fetch failed. Used by "How many have you seen?" on
 * the critics' list tally (owner 2026-12-22).
 */
export function useMyRatingsMap(userId: string | null): Map<string, number> | null | 'failed' {
  const [state, setState] = useState<{ userId: string | null; map: Map<string, number> | null | 'failed' }>({ userId: null, map: null });

  useEffect(() => {
    // A new user starts blank: never show the previous account's map (ship-check).
    setState({ userId, map: null });
    if (!userId) return;
    let alive = true;
    let generation = 0;
    const load = () => {
      const mine = ++generation;
      getRatingsMap(userId)
        .then(m => { if (alive && mine === generation) setState({ userId, map: m }); })
        .catch(() => { if (alive && mine === generation) setState({ userId, map: 'failed' }); });
    };
    load();
    document.addEventListener(RATINGS_SYNC_EVENT, load);
    return () => { alive = false; document.removeEventListener(RATINGS_SYNC_EVENT, load); };
  }, [userId]);

  return state.userId === userId ? state.map : null;
}
