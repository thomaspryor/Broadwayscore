'use client';
/**
 * The reader's hand-added shows (BRO-10232), as showMap entries. Kept apart
 * from the public catalog and tagged with the account they belong to, so the
 * next person to sign in on this browser never sees them.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchOwnShows } from '@/lib/own-shows-store';
import { isOwnShowId, ownShowToLookup, type OwnShow } from '@/lib/own-shows';
import type { ShowLookup } from '@/types/user';

/** Stands in for the name while it loads, or when it can't be reached. */
export const OWN_SHOW_PENDING_TITLE = 'A show you added';

const EMPTY: readonly OwnShow[] = [];

/** @param showIds every show id on the page; the names are fetched only when one of them was added by hand. */
export function useOwnShows(userId: string | null, showIds: readonly string[]) {
  const [state, setState] = useState<{ userId: string | null; shows: readonly OwnShow[] }>({ userId: null, shows: EMPTY });
  const shows = state.userId === userId ? state.shows : EMPTY;
  const ownIds = useMemo(() => Array.from(new Set(showIds.filter(isOwnShowId))).sort(), [showIds]);
  const missingKey = ownIds.filter((id) => !shows.some((s) => s.id === id)).join(',');

  // One request per set of unknown ids: an id added on another device asks again.
  const triedRef = useRef('');
  useEffect(() => {
    if (!userId || !missingKey) return; // ownIds is new each time the rows are read again, which retries a failed read.
    const key = `${userId}|${missingKey}`;
    if (triedRef.current === key) return;
    triedRef.current = key;
    fetchOwnShows(userId)
      .then((rows) => {
        if (triedRef.current !== key) return;
        // Keep one saved while this request was out.
        setState((prev) => {
          const kept = prev.userId === userId ? prev.shows.filter((p) => !rows.some((r) => r.id === p.id)) : [];
          return { userId, shows: [...rows, ...kept] };
        });
      })
      // The next read of the diary or To See tries again; the page shows the stand-in name meanwhile.
      .catch(() => { if (triedRef.current === key) triedRef.current = ''; });
  }, [userId, missingKey, ownIds]);

  const add = useCallback((show: OwnShow) => {
    setState((prev) => ({
      userId,
      shows: [...(prev.userId === userId ? prev.shows.filter((s) => s.id !== show.id) : []), show],
    }));
  }, [userId]);

  const map = useMemo(() => {
    const m: Record<string, ShowLookup> = {};
    for (const id of ownIds) m[id] = ownShowToLookup({ id, title: OWN_SHOW_PENDING_TITLE, venue: null, city: null });
    for (const s of shows) m[s.id] = ownShowToLookup(s);
    return m;
  }, [ownIds, shows]);

  return { map, add, shows };
}
