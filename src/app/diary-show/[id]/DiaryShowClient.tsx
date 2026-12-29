'use client';

import { Suspense, useState, useEffect, useCallback, useRef } from 'react';
import { diaryDetailText } from '@/lib/review-showtime';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import dynamic from 'next/dynamic';
import { useAuth } from '@/contexts/AuthContext';
import { useUserReviews } from '@/hooks/useUserReviews';
import { supabaseRestUpdate } from '@/lib/supabase-rest';
import { insertIdFor, saveNewReview } from '@/lib/review-save';
import { usePendingRatingDraft } from '@/hooks/usePendingRatingDraft';
import { useToastSafe } from '@/components/ui/Toast';
import { trackUgc } from '@/lib/ugc-analytics';
import { invalidateRatingsCache } from '@/hooks/useMyRating';
import type { RatingEditorSaveData } from '@/components/user/RatingEditor';
import StarRating from '@/components/user/StarRating';
import ShowImage from '@/components/ShowImage';
import type { UserReview } from '@/types/user';
import { marketLabel, type DiaryShowDetail } from '@/lib/diary-show-types';
import { formatShowDate } from '@/lib/date-utils';
import { createLazyChunk, LazyChunkBoundary, LAZY_PANEL_ERROR_MESSAGE } from '@/components/ui/LazyChunk';
import { isRated, NOT_RATED_LABEL } from '@/lib/unrated';
import { getMobileStarRowState } from '@/lib/mobile-star-row';
import { saveLocalRating } from '@/lib/local-ratings';
import { removeLocalShow } from '@/lib/local-watchlist';
import { useLocalRatings } from '@/hooks/useLocalRatings';
import { getLocalRatings } from '@/lib/local-ratings';
import { LOCAL_RATINGS_MIGRATED_EVENT } from '@/components/user/LocalRatingsMigrator';
import { TapToRateRow, SeenItLink, LocalRatingNote, RateItButton } from '@/components/user/RateActions';
import PosterPlaceholder from '@/components/show-cards/PosterPlaceholder';

const ShowPageWatchlistButton = dynamic(() => import('@/components/user/ShowPageWatchlistButton'), { ssr: false });
const ratingEditorChunk = createLazyChunk(() => import('@/components/user/RatingEditor'));

// useSearchParams requires a Suspense boundary (mirrors ShowHeroRedesign).
// `onEditDetails` marks a show the reader added by hand (BRO-10232): private to
// them, so it says so and lets them correct it.
export default function DiaryShowClient({ show, onEditDetails }: { show: DiaryShowDetail; onEditDetails?: () => void }) {
  return (
    <Suspense fallback={null}>
      <Inner show={show} onEditDetails={onEditDetails} />
    </Suspense>
  );
}

function Inner({ show, onEditDetails }: { show: DiaryShowDetail; onEditDetails?: () => void }) {
  const { user, isAuthenticated, loading: authLoading, showSignIn } = useAuth();
  const { reviews, error: reviewsError, getReviewsForShow, deleteReview } = useUserReviews(user?.id || null);
  const { showToast } = useToastSafe();
  const { localRatings, getLocalRating } = useLocalRatings();
  const localRating = !isAuthenticated ? getLocalRating(show.id) : null;
  const RatingEditor = ratingEditorChunk.get();
  const searchParams = useSearchParams();
  const [ratePanelOpen, setRatePanelOpen] = useState(false);
  const [editingReview, setEditingReview] = useState<UserReview | null>(null);
  // Validated ?stars=N from watchlist rate strips — seeds a NEW rating only.
  const [deepLinkStars, setDeepLinkStars] = useState<number | null>(null);
  // Distinct from useUserReviews' `loading` (which only flips true once the
  // fetch has actually started) — this tracks "has the initial sync settled
  // at least once" so ?edit=1 doesn't race into "new rating" mode against an
  // empty `reviews` array on the very first render.
  const [reviewsSyncedFor, setReviewsSyncedFor] = useState<string | null>(null);
  const hasHandledQueryParam = useRef(false);

  useEffect(() => {
    if (!isAuthenticated || !user) return;
    const uid = user.id;
    getReviewsForShow(show.id).finally(() => setReviewsSyncedFor(uid));
  }, [isAuthenticated, user, show.id, getReviewsForShow]);
  const reviewsSynced = !!user && reviewsSyncedFor === user.id;

  const latestReview = reviews[0] || null;

  // This production has a real page (BRO-10189): go there. Not while the reader's own rating is still
  // here (or could not be looked up), or when a link asked to rate or edit it, since the show page would not have it.
  const router = useRouter();
  const deepLinked = searchParams.get('rate') === '1' || searchParams.get('edit') === '1';
  const ownEntryHere = deepLinked || localRatings.some(r => r.showId === show.id) || !!latestReview || !!reviewsError || ratePanelOpen;
  const leaving = !!show.pageSlug && !ownEntryHere;
  const settled = !authLoading && (!isAuthenticated || reviewsSynced);
  useEffect(() => {
    // Read storage itself: the hook's list is still empty on the first pass.
    if (getLocalRatings().some(r => r.showId === show.id)) return;
    if (leaving && settled) router.replace(`/show/${show.pageSlug}`);
  }, [leaving, settled, router, show.pageSlug, show.id]);

  // Signed-out ratings just moved into the account: show them without a reload.
  useEffect(() => {
    if (!isAuthenticated || !user) return;
    const onMigrated = () => { getReviewsForShow(show.id); };
    document.addEventListener(LOCAL_RATINGS_MIGRATED_EVENT, onMigrated);
    return () => document.removeEventListener(LOCAL_RATINGS_MIGRATED_EVENT, onMigrated);
  }, [isAuthenticated, user, show.id, getReviewsForShow]);

  // Same phone star-row rule as the show page (mobile-star-row.ts). A diary show
  // can always be rated, so the only unknown is whether this viewer already has.
  const mobileStarState = getMobileStarRowState({
    showRateButton: true,
    hasRating: !!latestReview,
    hasLocalRating: !!localRating,
    ratingStateKnown: isAuthenticated ? reviewsSynced : !authLoading,
  });

  // Draft carried across sign-in (rating + typed note + date + target review
  // id) — without this, a signed-out user's typed rating/notes vanish the
  // moment they complete sign-in (ship-check finding, 2026-07-14).
  const { pendingDraft, setPendingDraft, hasExecutedPending, saveDraft } = usePendingRatingDraft(show.id, {
    isAuthenticated,
    user,
    onResumeRatingDraft: () => {
      setEditingReview(null);
      setRatePanelOpen(true);
    },
  });

  // ?rate=1 / ?edit=1 — deep-link targets from My Shows card CTAs. ?edit=1
  // waits for the user's reviews to finish loading so it doesn't race into
  // "new rating" mode before latestReview is populated.
  useEffect(() => {
    if (hasHandledQueryParam.current || authLoading || hasExecutedPending.current) return;
    const wantsRate = searchParams.get('rate') === '1';
    const wantsEdit = searchParams.get('edit') === '1';
    if (!wantsRate && !wantsEdit) return;
    if (!isAuthenticated) {
      hasHandledQueryParam.current = true;
      saveDraft({});
      showSignIn('rating', 'diary');
      return;
    }
    if (wantsEdit && !reviewsSynced) return; // wait for latestReview to resolve
    hasHandledQueryParam.current = true;
    // ?stars=N from the watchlist rate strips — same validation as the show
    // hero (untrusted input: NaN / out-of-range dropped). Without this the
    // tapped star was silently ignored for diary-only shows (review, 2026-07-19).
    const starsRaw = searchParams.get('stars') ? parseFloat(searchParams.get('stars')!) : null;
    setDeepLinkStars(
      starsRaw !== null && Number.isFinite(starsRaw) && starsRaw >= 0.5 && starsRaw <= 5 ? starsRaw : null,
    );
    setEditingReview(wantsEdit ? latestReview : null);
    setPendingDraft(null);
    setRatePanelOpen(true);
  }, [searchParams, authLoading, isAuthenticated, reviewsSynced, show.id, latestReview, showSignIn, saveDraft, hasExecutedPending, setPendingDraft]);

  const pendingInsertIdRef = useRef<{ key: string; id: string } | null>(null);
  const handleSaveReview = useCallback(async (data: RatingEditorSaveData): Promise<void | 'auth-gated' | 'saved-local'> => {
    if (!user) {
      if (authLoading) {
        throw new Error('Still restoring your session. Tap Retry in a moment.');
      }
      // Save first, ask later (BRO-6917), same as the show page: keep the rating
      // on this device so a dismissed sign-in loses nothing, then offer sign-in.
      // LocalRatingsMigrator moves it into the account at sign-in.
      const next = saveLocalRating({
        showId: show.id,
        rating: data.rating,
        ...(data.reviewText ? { reviewText: data.reviewText } : {}),
        ...(data.dateSeen ? { dateSeen: data.dateSeen } : {}),
        ...(data.timeSlot ? { timeSlot: data.timeSlot } : {}),
        ...(data.curtainTime ? { curtainTime: data.curtainTime } : {}),
        ...(data.seat ? { seat: data.seat } : {}),
      });
      removeLocalShow(show.id); // rated = seen, off the want-to-see list
      trackUgc('rating_saved_local', {
        show_id: show.id,
        source: 'diary_page',
        rating: isRated(data.rating) ? data.rating : null,
        unrated: !isRated(data.rating),
        has_review_text: !!data.reviewText,
        local_count: next.length,
      });
      showSignIn('rating', 'diary_rating_save');
      return 'saved-local';
    }
    if (data.reviewId) {
      const filters = `id=eq.${data.reviewId}&user_id=eq.${user.id}`;
      const { data: updated, error } = await supabaseRestUpdate<{ id: string }>('reviews', filters, {
        rating: data.rating,
        review_text: data.reviewText || null,
        date_seen: data.dateSeen || null,
        ...data.showtimeSeat,
        updated_at: new Date().toISOString(),
      });
      if (error) throw new Error(error.message);
      if (!updated) throw new Error('This rating no longer exists. It may have been deleted elsewhere.');
      showToast?.('Rating updated.', 'success');
    } else {
      // One id per save, kept across Retry (BRO-9790): see lib/review-save.ts.
      const fields = { rating: data.rating, review_text: data.reviewText || null, date_seen: data.dateSeen || null, ...data.showtimeSeat };
      const saved = await saveNewReview({
        userId: user.id,
        showId: show.id,
        insertId: insertIdFor(pendingInsertIdRef, show.id, fields),
        fields,
      });
      if (saved.error) throw new Error(saved.error.message);
      pendingInsertIdRef.current = null;
      showToast?.(<>Added to <a href="/my-shows" className="underline">My Ratings &amp; Reviews</a></>, 'success');
    }
    await getReviewsForShow(show.id);
  }, [user, authLoading, show.id, getReviewsForShow, showSignIn, showToast]);

  // My Shows posters no longer carry a delete button (BRO-4558), so the rating
  // editor here is the delete path for diary-only shows, same as the show page.
  const handleDeleteRating = useCallback(async () => {
    if (!editingReview) return;
    try {
      await deleteReview(editingReview.id);
      trackUgc('rating_deleted', { show_id: show.id, source: 'diary_page' });
      showToast?.('Rating deleted.', 'info');
      await getReviewsForShow(show.id);
      invalidateRatingsCache();
    } catch (e) {
      const detail = e instanceof Error ? e.message : 'Unknown error';
      showToast?.(`Delete failed: ${detail}`, 'error');
    } finally {
      setRatePanelOpen(false);
      setEditingReview(null);
      setPendingDraft(null);
    }
  }, [editingReview, deleteReview, getReviewsForShow, show.id, showToast, setPendingDraft]);

  const handleRateClick = () => {
    setDeepLinkStars(null);
    setEditingReview(null);
    setPendingDraft(null);
    setRatePanelOpen(true);
  };
  // Phone star row: same fresh-panel semantics as the show page's poster stars.
  const handleStarsPick = (stars: number) => {
    setEditingReview(null);
    setPendingDraft({ type: 'rating', showId: show.id, rating: stars, returnUrl: '', timestamp: 0 });
    setRatePanelOpen(true);
  };
  const handleEditClick = () => {
    setEditingReview(latestReview);
    setPendingDraft(null);
    setRatePanelOpen(true);
  };
  const handleRateSaved = () => {
    setRatePanelOpen(false);
    setEditingReview(null);
    setPendingDraft(null);
  };
  const handleCancelRate = () => {
    setDeepLinkStars(null);
    setRatePanelOpen(false);
    setEditingReview(null);
    setPendingDraft(null);
  };

  const unrated = !latestReview && !localRating;
  const marketDetail = [show.city, marketLabel(show.category, show.venue)].filter(Boolean).join(' · ');

  if (leaving) return null;

  return (
    <div className={`${onEditDetails ? 'ph-no-capture' : 'ph-mask'} max-w-2xl mx-auto px-4 sm:px-6 pt-6 sm:pt-8 pb-16`}>
      <Link href="/my-shows" className="text-sm text-fg-muted hover:text-white transition-colors inline-flex items-center gap-1 mb-4">
        ← My Shows
      </Link>

      <div className="flex gap-4 sm:gap-5 mb-6">
        <div className="flex-shrink-0 w-24 sm:w-32 aspect-[2/3] rounded-lg overflow-hidden bg-surface-overlay">
          <ShowImage
            sources={[show.posterUrl]}
            alt={show.title}
            sizes="(min-width: 640px) 128px, 96px"
            fallback={<PosterPlaceholder title={onEditDetails ? show.title : undefined} noImageComing={!!onEditDetails} />}
            className="w-full h-full object-cover"
          />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="text-xl sm:text-2xl font-extrabold text-white">{show.title}</h1>
          {show.venue && <p className="text-sm text-gray-400 mt-1">{show.venue}</p>}
          {marketDetail && <p className="text-sm text-fg-muted mt-0.5">{marketDetail}</p>}
          {onEditDetails ? (
            <button type="button" onClick={onEditDetails} className="mt-2 min-h-[44px] sm:min-h-0 text-sm text-gray-300 hover:text-white underline underline-offset-2" data-testid="edit-own-show">
              Edit show details
            </button>
          ) : (
            <p className="text-xs text-fg-muted mt-1">
              {show.openingDate
                ? `Opened ${formatShowDate(show.openingDate)}`
                : 'Opening date unknown'}
            </p>
          )}
        </div>
      </div>

      {/* Honest empty state — no critic coverage, never a broken-looking page */}
      <div className="card px-4 py-3 mb-6 text-sm text-gray-400">
        {onEditDetails
          ? 'You added this show. Only you can see it.'
          : <>We don&apos;t have critic reviews for this production. It&apos;s outside Broadway Scorecard&apos;s coverage area.</>}
      </div>

      {latestReview ? (
        <div className="card px-4 py-4 mb-4">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                {isRated(latestReview.rating) ? (
                  <>
                    <StarRating rating={latestReview.rating} onRatingChange={() => {}} size="md" readOnly hideLabel />
                    <span className="text-white font-bold">{latestReview.rating.toFixed(1)}</span>
                  </>
                ) : (
                  <span className="text-fg-muted" data-testid="not-rated">{NOT_RATED_LABEL}</span>
                )}
              </div>
              {latestReview.date_seen && (
                <p className="text-xs text-amber-400 mt-1">
                  Saw {new Date(latestReview.date_seen + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                </p>
              )}
              {diaryDetailText(latestReview) && <p className="ph-mask text-xs text-gray-400 mt-1 truncate">{diaryDetailText(latestReview)}</p>}
              {latestReview.review_text && <p className="text-xs text-fg-muted mt-1 italic truncate">{latestReview.review_text}</p>}
            </div>
            <button type="button" onClick={handleEditClick} className="text-xs text-gray-400 hover:text-white flex-shrink-0">Edit</button>
          </div>
        </div>
      ) : localRating ? (
        <div className="mb-4">
          <LocalRatingNote rating={localRating} onSignIn={() => showSignIn('rating', 'diary_rating_note')} />
        </div>
      ) : null}

      {/* Same action cluster as the show page: star row, "Seen it?" link, then Want to See and
          Rate it in one grid (phones: Want to See full width under the stars). */}
      <div className="flex flex-col gap-2 mb-4" data-testid="diary-rate-actions">
        {unrated && <TapToRateRow state={mobileStarState} onPick={handleStarsPick} />}
        {unrated && mobileStarState === 'visible' && !ratePanelOpen && <SeenItLink variant="phone" onClick={handleRateClick} />}
        <div className={`grid gap-2 grid-cols-1 ${unrated ? 'sm:grid-cols-2' : ''}`}>
          <LazyChunkBoundary>
            <ShowPageWatchlistButton
              variant="hero"
              hasRating={!!latestReview}
              showId={show.id}
              title={show.title}
              slug={show.slug}
              diaryOnly
              category={show.category}
              venue={show.venue}
            />
          </LazyChunkBoundary>
          {unrated && <RateItButton label="Rate it" onClick={handleRateClick} hideOnPhone={mobileStarState !== 'hidden'} />}
        </div>
        {unrated && mobileStarState === 'visible' && !ratePanelOpen && <SeenItLink variant="desktop" onClick={handleRateClick} />}
      </div>

      {ratePanelOpen && (
        <LazyChunkBoundary onError={() => { ratingEditorChunk.reset(); setRatePanelOpen(false); showToast?.(LAZY_PANEL_ERROR_MESSAGE, 'error'); }}>
        <Suspense fallback={null}>
        <RatingEditor
          key={editingReview?.id ?? pendingDraft?.reviewId ?? 'new-viewing'}
          showTitle={show.title}
          reviewId={editingReview?.id ?? pendingDraft?.reviewId}
          initialRating={editingReview?.rating ?? pendingDraft?.rating ?? deepLinkStars ?? 0}
          initialReviewText={editingReview?.review_text ?? pendingDraft?.reviewText ?? null}
          initialDateSeen={editingReview?.date_seen ?? pendingDraft?.dateSeen ?? null}
          showId={show.id}
          initialTimeSlot={editingReview ? editingReview.time_slot ?? null : pendingDraft?.timeSlot ?? null}
          initialCurtainTime={editingReview ? editingReview.curtain_time ?? null : pendingDraft?.curtainTime ?? null}
          initialSeat={editingReview ? editingReview.seat ?? null : pendingDraft?.seat ?? null}
          presentation="modal"
          onSave={handleSaveReview}
          onSaved={handleRateSaved}
          onCancel={handleCancelRate}
          onDelete={editingReview ? handleDeleteRating : undefined}
          analytics={{ source: 'diary_page', showId: show.id }}
        />
        </Suspense>
        </LazyChunkBoundary>
      )}
    </div>
  );
}
