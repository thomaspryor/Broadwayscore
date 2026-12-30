'use client';

import { useState, useCallback, useRef, useEffect } from 'react';
import { getSupabaseClient } from '@/lib/supabase';
import { supabaseRestDelete } from '@/lib/supabase-rest';
import type { UserReview } from '@/types/user';

export function useUserReviews(userId: string | null) {
  const [reviews, setReviews] = useState<UserReview[]>([]);
  const reviewsRef = useRef(reviews);
  useEffect(() => { reviewsRef.current = reviews; }, [reviews]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const getReviewsForShow = useCallback(async (showId: string): Promise<UserReview[]> => {
    const client = await getSupabaseClient();
    if (!client || !userId) return [];

    setLoading(true);
    setError(null);
    try {
      const { data, error: err } = await client
        .from('reviews')
        .select('*')
        .eq('user_id', userId)
        .eq('show_id', showId)
        .order('created_at', { ascending: false });

      if (err) throw err;
      const result = (data || []) as UserReview[];
      setReviews(result);
      return result;
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to load reviews';
      setError(msg);
      return [];
    } finally {
      setLoading(false);
    }
  }, [userId]);

  const getAllReviews = useCallback(async (): Promise<UserReview[]> => {
    const client = await getSupabaseClient();
    if (!client || !userId) return [];

    setLoading(true);
    setError(null);
    try {
      const { data, error: err } = await client
        .from('reviews')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false });

      if (err) throw err;
      const result = (data || []) as UserReview[];
      setReviews(result);
      return result;
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to load reviews';
      setError(msg);
      return [];
    } finally {
      setLoading(false);
    }
  }, [userId]);

  // NOTE: the actual rating write lives in ShowHeroRedesign.handleSaveReview
  // (direct supabase-rest with explicit auth headers). This hook only reads and
  // deletes; a former saveReview() here was dead code — its rating_submitted
  // analytics never fired. The live save path now emits that event.

  const deleteReview = useCallback(async (reviewId: string): Promise<void> => {
    if (!userId) return;

    setError(null);
    const showId = reviewsRef.current.find(r => r.id === reviewId)?.show_id;
    try {
      const { error: err } = await supabaseRestDelete('reviews', `id=eq.${reviewId}&user_id=eq.${userId}`);
      if (err) throw new Error(err.message);

      // The delete cascades the entry's user_review_photos rows but not their
      // storage objects: sweep the entry's photo folder. Best effort, never
      // blocks the delete (BRO-6170; the app does the same).
      import('@/lib/review-photos')
        .then(m => m.removeReviewPhotoFolder(reviewId))
        .catch(() => {});

      // A "seen it" mark for this show would put it straight back in Seen as
      // "Date not set": deleting the rating is how it comes off, wherever the
      // rating is deleted from (the app does the same). Best effort.
      if (showId) {
        await supabaseRestDelete('seen_unrated', `user_id=eq.${encodeURIComponent(userId)}&show_id=eq.${encodeURIComponent(showId)}`)
          .catch(() => {});
      }

      // Remove from local state so UI updates immediately
      setReviews(prev => prev.filter(r => r.id !== reviewId));
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to delete review';
      setError(msg);
      throw e instanceof Error ? e : new Error(msg);
    }
  }, [userId]);

  return {
    reviews,
    loading,
    error,
    getReviewsForShow,
    getAllReviews,
    deleteReview,
  };
}
