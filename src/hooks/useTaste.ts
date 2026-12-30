'use client';

import { useEffect, useMemo, useState } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { useLocalRatings } from '@/hooks/useLocalRatings';
import { useLocalWatchlist } from '@/hooks/useLocalWatchlist';
import { useMyRatingsMap } from '@/hooks/useMyRating';
import { useWatchlist } from '@/hooks/useWatchlist';
import type { Taste } from '@/lib/picks';
import { NO_PICKS_DEVICE, onPicksDeviceChange, readPicksDevice } from '@/lib/picks-device';

/**
 * What "Picked for you" knows about this visitor (BRO-10298): account ratings
 * plus any still on this device, shows they tapped as loved, "Not for me", and
 * what is on their To See list. null until all of it is in, so a show they have
 * seen is never suggested for a moment first; 'failed' when it cannot be read.
 */
export function useTaste(): Taste | null | 'failed' {
  const { user, isAuthenticated, loading } = useAuth();
  const userId = isAuthenticated && user ? user.id : null;
  const account = useMyRatingsMap(userId);
  const { localRatings } = useLocalRatings();
  const { localList } = useLocalWatchlist();
  const { watchlist, getWatchlist } = useWatchlist(userId);
  // Everything kept on the device loads after mount.
  const [device, setDevice] = useState<typeof NO_PICKS_DEVICE | null>(null);
  const [listFor, setListFor] = useState<string | null>(null);

  useEffect(() => {
    const load = () => setDevice(readPicksDevice());
    load();
    return onPicksDeviceChange(load);
  }, []);
  useEffect(() => {
    if (!userId) return;
    let live = true;
    // A To See list that will not load only means a saved show can be suggested again.
    void getWatchlist().finally(() => { if (live) setListFor(userId); });
    return () => { live = false; };
  }, [userId, getWatchlist]);

  return useMemo(() => {
    if (loading || !device) return null;
    if (userId) {
      if (account === 'failed') return 'failed';
      if (!account || listFor !== userId) return null;
    }
    // Rated on this device before signing in and still moving over: the account's rating wins.
    const ratings = new Map(localRatings.map((r) => [r.showId, r.rating]));
    if (userId && account instanceof Map) account.forEach((stars, id) => ratings.set(id, stars));
    const saved = new Set([...localList.map((s) => s.showId), ...(userId ? watchlist.map((w) => w.show_id) : [])]);
    return { ratings, saved, loved: device.loved, dismissed: device.dismissed };
  }, [loading, device, userId, account, listFor, localRatings, localList, watchlist]);
}
