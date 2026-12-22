'use client';

import { useMemo } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { useMyRatingsMap } from '@/hooks/useMyRating';
import { useLocalRatings } from '@/hooks/useLocalRatings';

/**
 * Shows this visitor has marked seen: their account's ratings when signed in,
 * else the ratings saved on this device while signed out (BRO-6917).
 * ready=false until auth and the fetch settle, so nothing flashes "0 seen".
 */
export function useSeenShowIds(): { ready: boolean; signedIn: boolean; seen: Set<string> } {
  const { user, isAuthenticated, loading } = useAuth();
  const remote = useMyRatingsMap(isAuthenticated && user ? user.id : null);
  const { localRatings } = useLocalRatings();
  return useMemo(() => {
    if (loading) return { ready: false, signedIn: false, seen: new Set<string>() };
    if (isAuthenticated) return { ready: remote !== null, signedIn: true, seen: new Set(remote ? remote.keys() : []) };
    return { ready: true, signedIn: false, seen: new Set(localRatings.map(r => r.showId)) };
  }, [loading, isAuthenticated, remote, localRatings]);
}
