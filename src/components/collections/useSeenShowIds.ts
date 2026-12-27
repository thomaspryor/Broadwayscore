'use client';

import { useEffect, useMemo, useState } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { useMyRatingsMap } from '@/hooks/useMyRating';
import { useLocalRatings } from '@/hooks/useLocalRatings';

/**
 * Shows this visitor has marked seen: their account's ratings when signed in,
 * else the ratings saved on this device while signed out (BRO-6917).
 * ready=false until auth and the fetch settle, so nothing flashes "0 seen".
 */
export function useSeenShowIds(): { ready: boolean; failed: boolean; signedIn: boolean; seen: Set<string> } {
  const { user, isAuthenticated, loading } = useAuth();
  // Device ratings load in an effect; wait one mount so a visitor with saved ratings
  // never sees the sign-in prompt flash first.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  const remote = useMyRatingsMap(isAuthenticated && user ? user.id : null);
  const { localRatings } = useLocalRatings();
  return useMemo(() => {
    const none = new Set<string>();
    if (loading || !mounted) return { ready: false, failed: false, signedIn: false, seen: none };
    if (isAuthenticated) {
      if (remote === 'failed') return { ready: true, failed: true, signedIn: true, seen: none };
      return { ready: remote !== null, failed: false, signedIn: true, seen: new Set(remote ? remote.keys() : []) };
    }
    return { ready: true, failed: false, signedIn: false, seen: new Set(localRatings.map(r => r.showId)) };
  }, [loading, mounted, isAuthenticated, remote, localRatings]);
}
