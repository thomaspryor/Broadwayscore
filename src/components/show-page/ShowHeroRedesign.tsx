'use client';

/**
 * ShowHeroRedesign — Broadway Radar–inspired show-page hero block (mobile-first).
 *
 * Replaces the prior `featureFlags.showPageRedesign` block in src/app/show/[slug]/page.tsx.
 * Renders: poster + title header, dual score boxes (critic + audience), distribution bar,
 * Critics' Take, your-rating card (rated state), Want-to-See / Rate-it buttons,
 * inline rate panel (web), primary tickets CTA + secondary tickets row, on-list caption.
 *
 * Decisions (see memory/feedback_show_page_redesign_v2_decisions.md):
 *  • Score-card tap targets — both anchor to existing #critic-reviews / #audience.
 *  • Primary button: "Rate it" (first time) / "Log another viewing" (any rated
 *    count) → always opens a FRESH panel and APPENDS a new viewing. Correcting an
 *    existing rating is the Edit pencil, so multi-viewing is always reachable and
 *    the button never overwrites a prior viewing.
 *  • Date format: `Apr 10, 2026` always (matches existing /show convention).
 *  • Multi-viewing card shows latest highlighted + "All N ratings →" footer link.
 *  • No inline trash on the rating card — delete moves into the edit panel.
 *  • Closed shows: rating card renders if rated; tickets CTA + secondary row hidden;
 *    "Want to See" still functions ("wished I'd seen" semantics).
 *  • Rating a show REMOVES it from the watchlist (watchlist = unseen wants;
 *    owner rule 2026-07-12). The poster bookmark and Want to See both toggle
 *    the same watchlist.
 *  • <3 reviews → "Awaiting reviews" replaces score row + bar + Critics' Take.
 *
 * Deferred-auth flow: pending action (rating draft) saved before showSignIn();
 * resumed when the user lands back on this page authenticated.
 */

import ReviewArrivalLine, { useArrivalActive } from './ReviewArrivalStatus';
import type { ArrivalView } from '@/lib/review-arrival';
import { CallTheScoreHeroLink, PreOpeningReviewStatus } from './CallTheScore';
import { foldVenueName } from '@/lib/venue-fold';
import { isPreOpeningStatus } from '@/lib/pre-opening';
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { trackUgc } from '@/lib/ugc-analytics';
import { FULL_CONFIDENCE_AUDIENCE_REVIEWS } from '@/lib/audience-grade-utils';
import { isLiveTour } from '@/lib/tour-listing';
import {
  ScoreBadge,
  ScoreBreakdownBar,
  FormatPill,
  ProductionPill,
  StatusBadge,
  ReviewsSyncingBadge,
  CategoryBadge,
  getScoreTier,
} from '@/components/show-cards';
import MiniStars from '@/components/user/Stars';
import StarRating from '@/components/user/StarRating';
import { getMobileStarRowState } from '@/lib/mobile-star-row';
import WatchlistPlanCard, { PlanRow, DateTile } from '@/components/user/WatchlistPlanCard';
import { buildPlannedShowEvent } from '@/lib/calendar-event';
import type { RatingEditorSaveData } from '@/components/user/RatingEditor';
import { diaryDetailText } from '@/lib/review-showtime';
import ShowImage from '@/components/ShowImage';
import ShowPageBookmark from '@/components/user/ShowPageBookmark';
import HoverRateStars from '@/components/user/HoverRateStars';
import { useCouldHaveSeenShow } from '@/hooks/useCouldHaveSeenShow';
import ShowPageTicketCTA from '@/components/ShowPageTicketCTA';
import { useAuth } from '@/contexts/AuthContext';
import { useUserReviews } from '@/hooks/useUserReviews';
import { useWatchlist } from '@/hooks/useWatchlist';
import { useUserLists } from '@/hooks/useUserLists';
import { useToastSafe } from '@/components/ui/Toast';
import { createLazyChunk, LazyChunkBoundary, LAZY_PANEL_ERROR_MESSAGE } from '@/components/ui/LazyChunk';
import { RatingEditorSkeleton } from '@/components/user/LazyPanelSkeleton';
import { savePendingAction, clearPendingAction } from '@/lib/deferred-auth';
import { useLocalWatchlist } from '@/hooks/useLocalWatchlist';
import { removeLocalShow } from '@/lib/local-watchlist';
import { getWatchlistCtaLabel } from '@/lib/watchlist-cta-label';
import { usePendingRatingDraft } from '@/hooks/usePendingRatingDraft';
import { invalidateRatingsCache } from '@/hooks/useMyRating';
import { saveLocalRating } from '@/lib/local-ratings';
import { useLocalRatings } from '@/hooks/useLocalRatings';
import { LOCAL_RATINGS_MIGRATED_EVENT } from '@/components/user/LocalRatingsMigrator';
import { supabaseRestInsert, supabaseRestUpdate } from '@/lib/supabase-rest';
import { newPhotoId } from '@/lib/review-photo-model';
import { featureFlags } from '@/config/feature-flags';
import { getOptimizedImageUrl } from '@/lib/images';
import { getCurrencySymbol, getRegionalLabel, getTierMarket } from '@/lib/market-utils';
import { isOperaShow, getOperaMarketLabel } from '@/lib/show-market';
import { getBroadwayDuration } from '@/lib/date-utils';
import { getShowDateLineSegments, getHeroDurationSuffix, formatShowDate as formatDate } from '@/lib/show-date-line';
import type { ComputedShowWithReviews, ComputedReview } from '@/lib/engine';

// The same slugify @/lib/data-core re-exports, imported from its pure home so
// this client bundle never pulls data-core's server-only JSON imports (and
// can never drift from the theater page's own slug — S7-T3 added the
// diacritic fold in one place for both).
import { slugify } from '../../../scripts/lib/url-slug';
import type { AudienceGrade } from '@/components/show-cards';
import type { TicketLinkData } from '@/lib/ticket-utils';
import type { UserReview, PendingAction } from '@/types/user';
import type { ShowRanks } from '@/lib/data-show-ranks';
import HeroRankLine from '@/components/show-page/HeroRankLine';
import LimitedRunBadge from '@/components/show-page/LimitedRunBadge';
import { ShowPageAddToListButton } from '@/components/user/ShowPageUserButtons';
import { scoreGateArg } from '@/config/scoring';
import { shouldShowReviewsSyncing } from '../../../scripts/lib/show-page-provisional-state';
import { isRated, NOT_RATED_LABEL } from '@/lib/unrated';
import { useLiveHeroProps, LiveHideWhenOverlay } from '@/components/show-page/LiveScoreOverlay';

// Opens on tap only, so its chunk (editor + photo fields) stays out of the
// show page's first-load JS (BRO-7486: /show/[slug] sat 9kB over the 330kB cap).
// Lazy + preloadable + retryable (BRO-7486 split it out; BRO-7494 added the
// guard): preloaded on pointerdown/hover/focus of every control that opens it,
// a skeleton the editor's height while it loads, and a local boundary so a failed
// chunk closes the panel with a toast instead of taking down the show page.
const ratingEditorChunk = createLazyChunk(() => import('@/components/user/RatingEditor'));
const preloadRatingEditor = ratingEditorChunk.preload;
const preloadHandlers = { onPointerDown: preloadRatingEditor, onMouseEnter: preloadRatingEditor, onFocus: preloadRatingEditor };

// ─── Props ───────────────────────────────────────────────────────────────

interface ShowHeroRedesignProps {
  // Narrowed to only the field ScoreBreakdownBar reads (reviewScore, verdict) — the full
  // ComputedReview objects (criticName/outlet/url/quote/summary/...) tripled the
  // size of this show's own review array in the RSC payload once counted across
  // this boundary + ShowPageBelowFoldLoader + ReviewsList. Card #962.
  show: ComputedShowWithReviews<Pick<ComputedReview, 'reviewScore' | 'verdict'>>;
  consensusText: string | null;
  audienceGrade: AudienceGrade | null;
  audienceCount: number;
  hasAudience: boolean;
  hasEnoughCriticReviews: boolean;
  sortedTicketLinks: TicketLinkData[];
  lotteryRush: { lottery?: { price?: number | null } | null; rush?: { price?: number | null } | null } | null;
  isWestEnd: boolean;
  isOffBroadway: boolean;
  /** Slug of the off-Broadway venue page for this show's venue; null when the venue string
   *  didn't resolve to a page (render plain text rather than a dead link). */
  offBroadwayVenueSlug?: string | null;
  /** True for a London show with no /west-end/theater page (HIDDEN_LONDON_IDS); render the venue as text. */
  londonVenueHidden?: boolean;
  /** Reviews still needed for a CriticScore; 0 when the gate isn't review count. */
  reviewsRemaining?: number;
  /** Server-computed noCriticReviewsExpected() (src/lib/review-expectation.ts). */
  noReviewsExpected?: boolean;
  /** Which Critics' Take fallback to show when there's no consensus (see getCriticsTakeDisplayMode). */
  criticsTakeMode?: 'consensus' | 'coming-soon' | 'synopsis' | 'none';
  /** Precomputed cross-show ranks for the hero rank line. Null = feature-gated off
   *  OR no rankable data. */
  ranks: ShowRanks | null;
  /** "2024–2025" for a national tour whose own dates are unknown; the date line
   *  shows "reviewed <years>" instead. Computed server-side because this
   *  component's reviews are narrowed to reviewScore (no publishDate). */
  tourReviewYears?: string | null;
  /** "Most reviews from N years ago" caveat (getReviewAgeNote), null when it
   *  doesn't apply. Computed server-side for the same reason as tourReviewYears,
   *  and shared with the legacy hero so both show it for the same shows. */
  reviewAgeNote?: string | null;
  /** Opening-night "reviews still arriving" status (BRO-7376), computed server-side; null/absent = hidden */
  reviewArrival?: ArrivalView | null;
  /** Wording computed with metadata on the server, preserved for cached pages. */
  liveInHdText?: string | null;
  /** Server-rendered ShowTrustLines (tour parent, tryout transfer, tour stops),
   *  shared with the legacy header so the redesign keeps those links. */
  trustLines?: React.ReactNode;
  /** "Starring X. Book by Y. Directed by Z." from our own data (BRO-7426), shown under the synopsis. */
  creditSentences?: string[];
}

// The hero is server-rendered: it carries the page's <h1>, score and verdict.
// Don't add useSearchParams here: on a static export it bails the whole
// subtree out to client-side rendering, so the prerendered HTML (what search
// engines and link previews read) shipped with no title or score (BRO-4597).
// Deep-link params are read after mount instead (readDeepLink below).

export default function ShowHeroRedesign(props: ShowHeroRedesignProps) {
  // BRO-7803: the live-score overlay (when one applies) replaces the score region's inputs.
  return <Inner {...useLiveHeroProps(props)} />;
}

type DeepLink = { rate: boolean; stars: number | null; edit: boolean };

function readDeepLink(search: string): DeepLink {
  const params = new URLSearchParams(search);
  const raw = params.get('stars') ? parseFloat(params.get('stars')!) : null;
  // Untrusted input: ?stars=abc → NaN, ?stars=99 → out of range. Drop invalid values.
  const stars = raw !== null && Number.isFinite(raw) && raw >= 0.5 && raw <= 5 ? raw : null;
  return { rate: params.get('rate') === '1', stars, edit: params.get('edit') === '1' };
}

// ─── Inner ───────────────────────────────────────────────────────────────

function Inner({
  show,
  consensusText,
  audienceGrade,
  audienceCount,
  hasAudience,
  hasEnoughCriticReviews,
  sortedTicketLinks,
  lotteryRush,
  isWestEnd,
  isOffBroadway,
  offBroadwayVenueSlug,
  londonVenueHidden = false,
  reviewsRemaining = 0,
  noReviewsExpected = false,
  criticsTakeMode = 'none',
  ranks,
  tourReviewYears,
  reviewAgeNote,
  reviewArrival,
  liveInHdText,
  trustLines,
  creditSentences,
}: ShowHeroRedesignProps) {
  const { user, isAuthenticated, loading: authLoading, showSignIn } = useAuth();
  const { reviews, getReviewsForShow, deleteReview } = useUserReviews(user?.id || null);
  const { isWatchlisted, addToWatchlist, removeFromWatchlist, getWatchlist, updatePlannedDate, updatePerformance, watchlist } = useWatchlist(user?.id || null);
  const { lists, getLists } = useUserLists(user?.id || null);
  const { getLocalRating } = useLocalRatings();
  const localRating = !isAuthenticated ? getLocalRating(show.id) : null;
  const { showToast } = useToastSafe();

  const [ratePanelOpen, setRatePanelOpen] = useState(false);
  // Read per render: reset() swaps in a fresh lazy wrapper after a failed load.
  const RatingEditor = ratingEditorChunk.get();
  const [editingReview, setEditingReview] = useState<UserReview | null>(null);
  // Which signed-in user's ratings for this show have finished loading (null = none yet).
  const [reviewsLoadedFor, setReviewsLoadedFor] = useState<string | null>(null);
  const rateBtnRef = useRef<HTMLButtonElement>(null);
  // Return focus to the rate button when the editor closes — the inline
  // (desktop) editor is not a Modal, so nothing else restores focus and it
  // falls to <body>, stranding keyboard/screen-reader users (audit P2).
  // On phones the Rate it button is display:none while the star row shows (focus on
  // a hidden button is a no-op, so skip it): the editor is a Modal there, and the
  // Modal itself returns focus to the star that opened it (BRO-7074).
  const refocusRateBtn = () => requestAnimationFrame(() => {
    const btn = rateBtnRef.current;
    if (btn && btn.offsetParent !== null) btn.focus();
  });

  // ?rate=1 / ?stars=N / ?edit=1 deep-link helpers (kept compatible with /my-shows entry points).
  // Read once after mount so the prerendered HTML stays server-rendered.
  const [deepLink, setDeepLink] = useState<DeepLink>({ rate: false, stars: null, edit: false });
  useEffect(() => { setDeepLink(readDeepLink(window.location.search)); }, []);
  const autoRate = deepLink.rate;
  const autoRateStars = deepLink.stars;
  const autoEditLatest = deepLink.edit;
  // No rating for a show nobody could have seen yet (BRO-77): the Rate button
  // and the ?rate=1 deep link follow the same gate as the poster hover stars.
  const seeable = useCouldHaveSeenShow(show);

  // ─── Derived state ─────────────────────────────────────────────────────

  const showReviews = reviews.filter(r => r.show_id === show.id);
  const sortedReviews = [...showReviews].sort(
    (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
  );
  const latestReview = sortedReviews[0] ?? null;
  const ratingCount = showReviews.length;
  const hasRating = ratingCount > 0;
  // Keep "Log another viewing" for a show already rated; hide a first "Rate it" until it could have been seen.
  const showRateButton = seeable || hasRating;
  // Phone star row: only for a first rating on a show the viewer could have seen,
  // and only once we know they have not already rated it (see mobile-star-row.ts).
  const ratingStateKnown = isAuthenticated ? reviewsLoadedFor === user?.id : !authLoading;
  const mobileStarState = getMobileStarRowState({ showRateButton, hasRating, hasLocalRating: !!localRating, ratingStateKnown });
  const showMobileStars = mobileStarState !== 'hidden';
  const isMulti = ratingCount > 1;
  const { isSavedLocally, toggleLocal } = useLocalWatchlist();
  // Signed out, "Want to See" saves on this device (BRO-4616).
  const onWatchlist = isAuthenticated ? isWatchlisted(show.id) : isSavedLocally(show.id);
  const watchlistEntry = watchlist.find(w => w.show_id === show.id);
  const watchlistDate = watchlistEntry?.planned_date || null;
  // Stable object so a parent re-render never resets the editor's time pick.
  const planSlot = watchlistEntry?.time_slot ?? null;
  const planCurtain = watchlistEntry?.curtain_time ?? null;
  const planShowtime = useMemo(
    () => (planSlot ? { time_slot: planSlot, curtain_time: planCurtain } : null),
    [planSlot, planCurtain],
  );
  const plannedShowEvent = watchlistEntry ? buildPlannedShowEvent(show, watchlistEntry) : null;

  // Lists containing this show — caption only, no button on show page.
  const listsWithShow = lists.filter(l =>
    (l.all_show_ids ?? l.preview_show_ids ?? []).includes(show.id)
  );
  const firstListContainingShow = listsWithShow[0];

  const score = show.criticScore?.score ?? null;
  const reviewCount = show.criticScore?.reviewCount ?? 0;
  // Opening-night status (BRO-7376): one short line with the score, in place of the review count.
  const arrivalActive = useArrivalActive(reviewArrival);
  const arrivalLine = reviewArrival && arrivalActive ? <ReviewArrivalLine arrival={reviewArrival} /> : null;
  const arrivalLineCentered = reviewArrival && arrivalActive ? <ReviewArrivalLine arrival={reviewArrival} className="items-center" /> : null;
  const tier1And2Count = (show.criticScore?.tier1Count ?? 0) + (show.criticScore?.tier2Count ?? 0);
  const criticReviewsForBar = show.criticScore?.reviews ?? [];
  const tier = score !== null ? getScoreTier(score, getTierMarket(show)) : null;
  const isClosed = show.status === 'closed';
  const isPreviews = show.status === 'previews' || show.status === 'upcoming';
  // Not opened yet and no reviews (BRO-7426). The hero puts a one-line review
  // status in the title column instead of the centered "Awaiting reviews" box,
  // and from lg up the synopsis and buttons sit beside the poster instead of
  // leaving that column mostly empty. Guard: tests/unit/pre-opening-show-page.test.ts.
  const preOpening = !hasEnoughCriticReviews && reviewCount === 0 && !noReviewsExpected
    && isPreOpeningStatus(show.status) && !isLiveTour(show)
    && !arrivalLineCentered && !shouldShowReviewsSyncing(show);

  // Mobile score cards. Two side by side leave ~50px for the text next to the
  // badge on a phone, so "Recommended" ran past the card border (BRO-4525).
  // Below sm the pair stacks badge over text; one card or sm+ stays a row.
  const dualScoreCards = !!(hasAudience && audienceGrade);
  const scoreCardLayout = dualScoreCards
    ? 'flex-col items-center text-center gap-2 sm:flex-row sm:text-left sm:gap-3'
    : 'items-center gap-3';
  const scoreCardTextClass = dualScoreCards ? 'min-w-0 w-full sm:w-auto sm:flex-1' : 'min-w-0 flex-1';

  // ─── Effects ───────────────────────────────────────────────────────────

  // Load on auth
  useEffect(() => {
    if (isAuthenticated && user) {
      const uid = user.id;
      getReviewsForShow(show.id).finally(() => setReviewsLoadedFor(uid));
      getWatchlist();
      getLists();
    }
  }, [isAuthenticated, user, show.id, getReviewsForShow, getWatchlist, getLists]);

  // Signed-out ratings just moved into the account: show them without a reload.
  useEffect(() => {
    if (!isAuthenticated || !user) return;
    const onMigrated = () => { getReviewsForShow(show.id); };
    document.addEventListener(LOCAL_RATINGS_MIGRATED_EVENT, onMigrated);
    return () => document.removeEventListener(LOCAL_RATINGS_MIGRATED_EVENT, onMigrated);
  }, [isAuthenticated, user, show.id, getReviewsForShow]);

  // Draft carried across sign-in (rating + typed note + date + target review id).
  const { pendingDraft, setPendingDraft, hasExecutedPending, saveDraft } = usePendingRatingDraft(show.id, {
    isAuthenticated,
    user,
    // Resume the draft the user was mid-editing before we gated on sign-in.
    onResumeRatingDraft: () => {
      setEditingReview(null);
      setRatePanelOpen(true);
    },
    onOtherPendingAction: (pending) => {
      if (pending.type === 'watchlist') {
        addToWatchlist(show.id)
          .then(() => showToast?.(<>Added to <a href="/my-shows?tab=watchlist" className="underline hover:text-white/90">To See</a></>, 'success'))
          .catch(() => showToast?.('Couldn’t add to To See.', 'error'));
      }
    },
  });

  // ?rate=1 — auto-open rate panel (deferred-auth target for inline-stars CTAs)
  useEffect(() => {
    // Same rule as the Rate button: seeable, or already rated ("Log another viewing").
    if (!autoRate || ratePanelOpen || !showRateButton) return;
    // The pending-action effect above runs first (the deep link is read after
    // mount, so this runs a commit later) and sets this ref when it consumed a
    // draft for this show — without this guard, a stale ratePanelOpen=false read here would let us clobber
    // the just-restored draft (typed note included) with a bare stars hint.
    if (hasExecutedPending.current) return;
    if (!isAuthenticated && !authLoading) {
      saveDraft(autoRateStars != null ? { rating: autoRateStars } : {});
      showSignIn('rating', 'show_rate_link');
    } else {
      // Always a FRESH panel (append), seeded with the ?stars= hint — consistent
      // with the rate button. Editing an existing rating is ?edit=1 / the pencil.
      setEditingReview(null);
      setPendingDraft(
        autoRateStars == null
          ? null
          : { type: 'rating', showId: show.id, rating: autoRateStars, returnUrl: '', timestamp: 0 },
      );
      setRatePanelOpen(true);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRate, isAuthenticated, authLoading, showRateButton]);

  // ?edit=1 — auto-open edit on latest review (diary edit pencil entry point)
  useEffect(() => {
    if (autoEditLatest && latestReview && !ratePanelOpen) {
      setEditingReview(latestReview);
      setRatePanelOpen(true);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoEditLatest, latestReview]);

  // ─── Handlers ──────────────────────────────────────────────────────────

  const handleWantToSee = useCallback(async () => {
    if (authLoading) return;
    // Signed out: save on this device now, offer sign-in after (BRO-4616).
    if (!isAuthenticated) {
      toggleLocal(show.id, 'show_want_to_see');
      return;
    }
    try {
      if (onWatchlist) {
        await removeFromWatchlist(show.id);
        showToast?.(<>Removed from <a href="/my-shows?tab=watchlist" className="underline hover:text-white/90">To See</a></>, 'info');
      } else {
        await addToWatchlist(show.id);
        showToast?.(<>Added to <a href="/my-shows?tab=watchlist" className="underline hover:text-white/90">To See</a></>, 'success');
      }
    } catch {
      showToast?.('Couldn’t update To See.', 'error');
    }
  }, [isAuthenticated, authLoading, onWatchlist, show.id, addToWatchlist, removeFromWatchlist, toggleLocal, showToast]);

  const handleRateIt = useCallback(() => {
    // Open the editor for everyone. Unauthenticated users invest first; we gate
    // on sign-in at Save (handleSaveReview) and preserve their draft across auth.
    // The primary button ALWAYS logs a NEW viewing (fresh panel, appends) — for
    // any rating count. Correcting an existing rating is the pencil (Edit), not
    // this button, so a second viewing is always reachable and never overwrites.
    setEditingReview(null);
    setPendingDraft(null);
    setRatePanelOpen(true);
  }, [setPendingDraft]);

  // Poster hover-stars pick — same fresh-panel semantics as handleRateIt, but
  // seeded with the clicked star count (mirrors the ?rate=1&stars=N deep-link
  // branch; a same-page deep-link wouldn't re-fire since params are read once).
  const handlePosterStarsPick = useCallback((stars: number) => {
    setEditingReview(null);
    setPendingDraft({ type: 'rating', showId: show.id, rating: stars, returnUrl: '', timestamp: 0 });
    setRatePanelOpen(true);
    refocusRateBtn();
  }, [setPendingDraft, show.id]);


  // NOTE: RatingEditor owns the saving spinner and, critically, keeps the panel
  // open with the typed note intact when this rejects. So on the authed path we
  // THROW on failure (no swallow, no close-in-finally) and let a resolved promise
  // signal success — the editor then calls onSaved to close.
  const handleSaveReview = useCallback(async (data: RatingEditorSaveData): Promise<void | 'auth-gated' | 'saved-local'> => {
    if (!user) {
      if (authLoading) {
        // Session still restoring for an already-signed-in user — don't bounce
        // them to sign-in; surface a retryable error in the editor instead.
        throw new Error('Still restoring your session. Tap Retry in a moment.');
      }
      // Save first, ask later (BRO-6917): keep the rating on this device so a
      // dismissed sign-in loses nothing, then offer sign-in. LocalRatingsMigrator
      // moves it into the account at sign-in; the one-hour draft is not needed.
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
        source: 'show_page',
        rating: isRated(data.rating) ? data.rating : null,
        unrated: !isRated(data.rating),
        has_review_text: !!data.reviewText,
        local_count: next.length,
      });
      showSignIn('rating', 'show_rating_save');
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
      // PostgREST returns 200 + [] when the filter matched nothing (e.g. the
      // review was deleted in another tab) — that's a failed save, not success.
      if (!updated) throw new Error('This rating no longer exists. It may have been deleted elsewhere.');
      showToast?.(<>Updated in <a href="/my-shows" className="underline hover:text-white/90">My Ratings &amp; Reviews</a></>, 'success');
    } else {
      const { data: inserted, error } = await supabaseRestInsert<{ id?: string }>('reviews', {
        user_id: user.id,
        show_id: show.id,
        rating: data.rating,
        review_text: data.reviewText || null,
        date_seen: data.dateSeen || null,
        ...data.showtimeSeat,
      });
      if (error) throw new Error(error.message);
      showToast?.(<>Added to <a href="/my-shows" className="underline hover:text-white/90">My Ratings &amp; Reviews</a></>, 'success');
      // Photos staged on a brand-new rating (BRO-6963, app parity): the review
      // exists now, so upload them. The rating is already saved, so a failed
      // photo is a toast, never a failed save.
      if (data.photos?.length) {
        const newReviewId = inserted?.id;
        let failed = 0;
        // Loaded only when a photo was staged, so the upload pipeline stays out of first-load JS (BRO-7486).
        // The review row already exists, so a failed chunk load must not throw out of the save
        // (the editor would show "Could not save" and a second tap would insert a duplicate).
        let photos: typeof import('@/lib/review-photos') | null = null;
        try { photos = await import('@/lib/review-photos'); } catch { photos = null; }
        for (const file of data.photos) {
          if (!newReviewId || !photos) { failed++; continue; }
          try { await photos.uploadReviewPhoto({ userId: user.id, reviewId: newReviewId, photoId: newPhotoId(), file }); } catch { failed++; }
        }
        if (newReviewId && photos) photos.emitReviewPhotosChanged(newReviewId);
        if (failed) showToast?.(`${failed === 1 ? 'A photo' : `${failed} photos`} didn’t upload. Add ${failed === 1 ? 'it' : 'them'} from your entry in My Ratings & Reviews.`, 'error');
      }
      // Watchlist = shows you WANT to see. Rating a show means you've seen it,
      // so drop any watchlist entry (owner rule 2026-07-12 — replaces the old
      // "watchlist and rating are independent" decision). Non-fatal: the rating
      // itself already saved.
      // Unconditional: isWatchlisted reads this instance's async-loaded state and
      // can be stale on fast deep-link saves; deleting a non-existent row is a
      // harmless no-op ('rated' keeps it out of the watchlist_remove count).
      removeLocalShow(show.id);
      try { await removeFromWatchlist(show.id, 'rated'); } catch { /* rating saved; watchlist cleanup is best-effort */ }
    }
    await getReviewsForShow(show.id);
    invalidateRatingsCache();
  }, [user, authLoading, show.id, getReviewsForShow, showToast, showSignIn, removeFromWatchlist]);

  const handleRateSaved = useCallback(() => {
    setRatePanelOpen(false);
    setEditingReview(null);
    setPendingDraft(null);
    refocusRateBtn();
  }, [setPendingDraft]);

  const handleCancelRate = useCallback(() => {
    setRatePanelOpen(false);
    setEditingReview(null);
    setPendingDraft(null);
    refocusRateBtn();
  }, [setPendingDraft]);

  // The editor's chunk failed to load (or it threw while rendering): close the
  // panel, say so, and arm a fresh import so the next tap retries.
  // Keep pendingDraft: a note resumed across sign-in must survive the retry.
  const handleRateEditorError = useCallback(() => {
    ratingEditorChunk.reset();
    setRatePanelOpen(false);
    setEditingReview(null);
    refocusRateBtn();
    showToast?.(LAZY_PANEL_ERROR_MESSAGE, 'error');
  }, [showToast]);

  const handleDeleteRating = useCallback(async () => {
    if (!editingReview) return;
    try {
      await deleteReview(editingReview.id);
      trackUgc('rating_deleted', { show_id: show.id, source: 'show_page' });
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

  // ─── Render ────────────────────────────────────────────────────────────

  // An announced show may have no theater yet (BRO-5814): no link, no empty label.
  const venueLink = !show.venue || (isWestEnd && londonVenueHidden) ? null : isWestEnd
    ? `/west-end/theater/${slugify(foldVenueName(show.venue))}`
    // Off-Broadway links only when the venue resolved to a page (freeform venue strings).
    // Regional and tour venues have no /theater page ("North American Tour" is not a house).
    : isOffBroadway
      ? (offBroadwayVenueSlug ? `/off-broadway/theater/${offBroadwayVenueSlug}` : null)
      : show.category === 'regional' || show.category === 'tour'
        ? null
        : `/theater/${slugify(foldVenueName(show.venue))}`;

  // Market + format in the poster alt text (image search / a11y), as the legacy header had.
  const posterMarketLabel = isOperaShow(show) ? getOperaMarketLabel(show)
    : isWestEnd ? 'West End'
    : isOffBroadway ? 'Off-Broadway'
    : show.category === 'regional' ? getRegionalLabel(show)
    : show.category === 'tour' ? 'National Tour'
    : 'Broadway';

  // Lottery/Rush pill linking to the Discount Tickets card. `display` picks the
  // breakpoint behavior: hidden below lg next to the Get Tickets CTA, always
  // shown when it's the only ticket element.
  const lotteryPill = (display: string) => {
    if (!(featureFlags.discountTickets && lotteryRush)) return null;
    const symbol = getCurrencySymbol(show.category, show.venue);
    const label = lotteryRush.lottery
      ? lotteryRush.lottery.price ? `${symbol}${lotteryRush.lottery.price} Lottery` : 'Lottery'
      : lotteryRush.rush
        ? lotteryRush.rush.price ? `${symbol}${lotteryRush.rush.price} Rush` : 'Rush'
        : 'Discount';
    return (
      <a
        href="#discount-tickets"
        className={`${display} items-center gap-1.5 h-10 px-5 rounded-lg bg-surface-overlay hover:bg-white/10 text-fg-muted hover:text-gray-300 text-sm font-medium leading-none transition-colors border border-white/5 whitespace-nowrap flex-shrink-0`}
      >
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 5v2m0 4v2m0 4v2M5 5a2 2 0 00-2 2v3a2 2 0 110 4v3a2 2 0 002 2h14a2 2 0 002-2v-3a2 2 0 110-4V7a2 2 0 00-2-2H5z" />
        </svg>
        {label}
      </a>
    );
  };

  // Hide rating section + watchlist controls if the userAccounts flag is turned off.
  const userFeaturesEnabled = featureFlags.userAccounts;

  return (
    <div
      className={`card p-4 sm:p-5 space-y-4 lg:space-y-3 ${preOpening ? 'lg:relative lg:pl-[13.75rem] lg:min-h-[19rem] lg:space-y-4' : ''}`}
      data-testid="show-hero-redesign"
      data-pre-opening={preOpening ? 'true' : undefined}
    >
      {/* Header: poster left + title block right. Poster scales up at desktop.
          Pre-opening at lg the header dissolves (lg:contents) and the poster is
          pinned top-left, so the synopsis and buttons stack beside it instead of
          below it. (A grid with a row-spanning poster pushed the column down.) */}
      <div className={`flex gap-4 lg:gap-6 ${preOpening ? 'lg:contents' : ''}`}>
        <div className={`flex-shrink-0 w-28 sm:w-36 lg:w-44 ${preOpening ? 'lg:absolute lg:left-5 lg:top-5' : ''}`}>
          <div className="group relative aspect-[2/3] rounded-xl overflow-visible shadow-2xl border border-white/10 bg-surface-raised">
            {userFeaturesEnabled && <ShowPageBookmark showId={show.id} size="compact" />}
            <div className="absolute inset-0 rounded-xl overflow-hidden" {...(userFeaturesEnabled ? preloadHandlers : {})}>
              {userFeaturesEnabled && (
                <HoverRateStars showId={show.id} show={show} showHref={`/show/${show.slug}`} starSize="sm" onPick={handlePosterStarsPick} />
              )}
              <ShowImage
                sources={[
                  show.images?.poster ? getOptimizedImageUrl(show.images.poster, 'poster') : null,
                  show.images?.thumbnail ? getOptimizedImageUrl(show.images.thumbnail, 'poster') : null,
                  show.images?.hero ? getOptimizedImageUrl(show.images.hero, 'poster') : null,
                ]}
                alt={`${show.title} ${posterMarketLabel} ${show.type} poster`}
                width={176}
                height={264}
                decoding="async"
                priority
                sizes="144px"
                className="w-full h-full object-cover"
                fallback={
                  <div className="w-full h-full flex items-center justify-center bg-surface-overlay">
                    <span className="text-4xl text-fg-muted">🎭</span>
                  </div>
                }
              />
            </div>
          </div>
        </div>
        <div className={`flex-1 min-w-0 space-y-1.5`}>
          <div className="flex flex-wrap items-center gap-1.5">
            <FormatPill type={show.type} genre={show.genre} />
            {show.isRevival && <ProductionPill isRevival />}
            {show.limitedRun && <LimitedRunBadge />}
            <CategoryBadge category={show.category} isOpera={isOperaShow(show)} />
            <StatusBadge status={show.status} />
          </div>
          <h1 className="text-2xl lg:text-4xl font-extrabold tracking-tight leading-tight text-white">
            {show.title}
            {/* A tour shares its Broadway parent's title and poster; say which one
                this is, inside the H1 so the heading reads "<show> National Tour". */}
            {show.category === 'tour' && (
              <span className="block mt-1 text-sm lg:text-base font-semibold tracking-normal text-sky-300" data-testid="tour-subtitle">National Tour</span>
            )}
          </h1>
          <div className="text-sm text-gray-400 space-y-0.5 pt-0.5" data-testid="show-meta-line">
            <p>
              {venueLink ? (
                <Link href={venueLink} className="text-gray-300 underline underline-offset-2 decoration-white/10 hover:text-brand transition-colors">
                  {show.venue}
                </Link>
              ) : (
                <span className="text-gray-300">{show.venue || 'Theater to be announced'}</span>
              )}
              {/* nowrap keeps "2h 45m" from splitting across lines at 390px
                  (same pattern as the legacy show-meta-line). */}
              {show.runtime ? <span className="whitespace-nowrap"> · {show.runtime}</span> : null}
            </p>
            <DateLine show={show} tourReviewYears={tourReviewYears ?? null} />
            {isOperaShow(show) && liveInHdText ? (
              <p className="text-xs text-fg-muted" data-testid="live-in-hd">
                <a href={show.liveInHd!.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-gray-300 hover:text-brand transition-colors">{liveInHdText}</a>
                {' '}<span className="text-fg-muted">(Met Live in HD)</span>
              </p>
            ) : null}
          </div>
          {trustLines ? <div className="pt-1" data-testid="hero-trust-lines">{trustLines}</div> : null}
          {preOpening && (
            <PreOpeningReviewStatus
              show={{ id: show.id, category: show.category, type: show.type, status: show.status, openingDate: show.openingDate, previewsStartDate: show.previewsStartDate }}
              nightLabel={isWestEnd ? 'press night' : 'opening night'}
            />
          )}

          {/* Desktop-only inline score block — lives INSIDE the right column,
              alongside title/meta. Mobile renders dual cards in a separate
              full-width row below the header. */}
          {hasEnoughCriticReviews && (
            <div className="hidden lg:flex items-center flex-wrap gap-4 pt-3">
              <a href="#critic-reviews" className="flex items-center gap-4 hover:opacity-90 transition-opacity">
                <ScoreBadge score={score} reviewCount={reviewCount} category={getTierMarket(show)} tier1And2Count={tier1And2Count} isCuratedHistorical={scoreGateArg(show)} size="lg" showCrown />
                <div>
                  {tier && (
                    <p className="text-2xl font-extrabold leading-tight tracking-tight" style={{ color: tier.color }}>
                      {tier.label}
                    </p>
                  )}
                  <p className="text-sm text-fg-muted mt-1">
                    {arrivalLine ?? <>Based on {reviewCount} Critic {reviewCount === 1 ? 'Review' : 'Reviews'}</>}
                  </p>
                  <HeroRankLine ranks={ranks} market={show.category} />
                  {reviewAgeNote && (
                    <p className="text-xs text-fg-muted mt-1 leading-snug" data-testid="hero-review-age-note">
                      {reviewAgeNote}
                    </p>
                  )}
                </div>
              </a>
              {hasAudience && audienceGrade && (
                <a
                  href="#audience"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold hover:brightness-125 transition-all"
                  style={{ background: `${audienceGrade.color}1f`, color: audienceGrade.color }}
                >
                  <span className="opacity-60">Audience:</span>
                  <span>{audienceGrade.grade} · {audienceGrade.label}</span>
                </a>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Mobile/sm score row — dual cards. Hidden on desktop (score block lives
          inline in the title column on lg+). Awaiting card replaces both when
          there aren't enough critic reviews. */}
      {preOpening ? null : !hasEnoughCriticReviews ? (
        <AwaitingCard show={show} reviewCount={reviewCount} reviewsRemaining={reviewsRemaining} noReviewsExpected={noReviewsExpected} arrivalLine={arrivalLineCentered} />
      ) : (
        <div className={`lg:hidden grid gap-2.5 ${dualScoreCards ? 'grid-cols-2' : 'grid-cols-1'}`}>
          <a href="#critic-reviews" className={`card p-3 sm:p-4 flex ${scoreCardLayout} hover:bg-surface-overlay transition-colors`}>
            <ScoreBadge score={score} reviewCount={reviewCount} category={getTierMarket(show)} tier1And2Count={tier1And2Count} isCuratedHistorical={scoreGateArg(show)} size="lg" showCrown />
            <div className={scoreCardTextClass}>
              {tier && (
                <p className="text-xs sm:text-sm font-bold leading-tight break-normal" style={{ color: tier.color }}>
                  {tier.label}
                </p>
              )}
              <p className="text-xs text-fg-muted mt-0.5 leading-snug">
                {arrivalLine ?? <>{reviewCount} critic {reviewCount === 1 ? 'review' : 'reviews'}</>}
              </p>
            </div>
          </a>
          {dualScoreCards && (
            <a href="#audience" className={`card p-3 sm:p-4 flex ${scoreCardLayout} hover:bg-surface-overlay transition-colors`}>
              <div
                className="w-16 h-16 sm:w-20 sm:h-20 rounded-xl flex items-center justify-center flex-shrink-0 text-3xl font-extrabold"
                style={{ background: audienceGrade.color, color: audienceGrade.textColor }}
              >
                {audienceGrade.grade}
              </div>
              <div className={scoreCardTextClass}>
                <p className="text-xs sm:text-sm font-bold leading-tight break-normal" style={{ color: audienceGrade.color }}>
                  {audienceGrade.label}
                </p>
                {audienceCount > 0 && (
                  <p className="text-xs text-fg-muted mt-0.5 leading-snug">
                    {audienceCount.toLocaleString('en-US')} audience reviews
                  </p>
                )}
                {audienceCount > 0 && audienceCount < FULL_CONFIDENCE_AUDIENCE_REVIEWS && (
                  <p className="text-xs text-fg-muted mt-0.5 leading-snug italic" data-testid="hero-small-sample">
                    Small sample
                  </p>
                )}
              </div>
            </a>
          )}
        </div>
      )}

      {/* Mobile-only rank line — sits below the dual score cards and above the
          distribution bar. Desktop's rank line lives inline under "Based on N
          Critic Reviews" in the score block above. */}
      {hasEnoughCriticReviews && (
        <HeroRankLine ranks={ranks} market={show.category} className="lg:hidden -mt-1" />
      )}

      {/* Mobile-only review-age caveat for long-running shows (desktop renders
          it inline in the score block above). */}
      {hasEnoughCriticReviews && reviewAgeNote && (
        <p className="lg:hidden -mt-1 text-xs text-fg-muted leading-snug" data-testid="hero-review-age-note-mobile">
          {reviewAgeNote}
        </p>
      )}


      {/* Distribution bar — both modes; spans full width under the header. */}
      {hasEnoughCriticReviews && criticReviewsForBar.length > 0 && (
        <ScoreBreakdownBar reviews={criticReviewsForBar} category={getTierMarket(show)} />
      )}

      {/* Critics' Take — inline directly below the breakdown bar with NO
          card chrome. Per user feedback the rounded-card border made the
          area feel busy; the breakdown bar + take read better as one
          continuous block. */}
      {hasEnoughCriticReviews && consensusText && (
        <div className="mt-3">
          <p className="text-xs font-bold uppercase tracking-[0.12em] text-fg-muted mb-1.5">
            Critics&apos; Take
          </p>
          <p className="text-gray-300 text-sm leading-relaxed">{consensusText}</p>
        </div>
      )}
      {/* No consensus yet: say so once enough reviews exist, or show the synopsis
          for an unopened show (never unrelated copy in the verdict slot, BRO-927). */}
      {!(hasEnoughCriticReviews && consensusText) && criticsTakeMode === 'coming-soon' && (
        <p className="mt-3 text-fg-muted text-sm leading-relaxed italic">Critics&apos; Take coming soon.</p>
      )}
      {!(hasEnoughCriticReviews && consensusText) && criticsTakeMode === 'synopsis' && (
        <p className={`mt-3 text-gray-400 text-sm leading-relaxed ${preOpening ? 'lg:text-base lg:text-gray-300' : ''}`}>{show.synopsis}</p>
      )}
      {/* Who's in it and who made it, for a show with no reviews to read yet (BRO-7426). */}
      {!(hasEnoughCriticReviews && consensusText) && (criticsTakeMode === 'synopsis' || preOpening) && creditSentences && creditSentences.length > 0 && (
        <p className="mt-2 text-sm leading-relaxed text-fg-muted" data-testid="hero-credits">{creditSentences.join(' ')}</p>
      )}

      {/* Action cluster — user buttons + tickets share ONE space-y-2 group so
          every gap in the button stack is identical (the old split put 16px
          above Get Tickets but 8px below it — owner report, 2026-07-17). */}
      <div className="flex flex-col gap-2" data-testid="hero-action-cluster">
      {/* Action buttons row — same geometry as the ticket buttons below
          (h-10 / rounded-lg / horizontal icon+label); a taller rounder shape
          here read as mismatched (owner report, 2026-07-17). */}
      {/* Phones only: tap-to-rate star row, matching the iOS app. First rating only;
          a rated show keeps "Log another viewing" and the rating card. A tap seeds
          the same fresh rating panel as the poster stars (handlePosterStarsPick). */}
      {userFeaturesEnabled && showMobileStars && (
        <div
          // 'pending' keeps the row's height but hides and disables it, so there is no
          // flash or layout jump while we learn whether this viewer already rated.
          className={`sm:hidden rounded-lg border border-white/10 bg-white/5 px-3 pt-2.5 pb-1.5 text-center ${mobileStarState === 'pending' ? 'invisible' : ''}`}
          inert={mobileStarState === 'pending'}
          {...preloadHandlers}
          aria-hidden={mobileStarState === 'pending' ? true : undefined}
        >
          {/* Same label style as the buttons below (14px / semibold / white / sentence case,
              centered). Owner decision 2026-11-10: it was 11px muted ALL CAPS, left aligned. */}
          <p className="text-sm font-semibold text-white mb-1">Tap to rate</p>
          {/* Stars grouped in the middle (owner pick "3b", 2026-11-10); each button is still a
              full fifth of this narrower row, so the tap targets stay 44px+ wide. */}
          <div className="mx-auto w-full max-w-[240px]">
            <StarRating rating={null} onRatingChange={handlePosterStarsPick} size="lg" hideLabel fill arrowKeys={false} />
          </div>
        </div>
      )}
      {/* BRO-7628: log a viewing without stars. Compact on phones (owner pick);
          the ::after pad grows the tap area into the gaps without adding height. */}
      {userFeaturesEnabled && mobileStarState === 'visible' && !ratePanelOpen && (
        <button type="button" onClick={handleRateIt} data-testid="add-without-rating" className="sm:hidden relative self-start -my-0.5 min-h-0 py-1 text-xs text-fg-muted underline decoration-dotted underline-offset-2 hover:text-white after:absolute after:-top-1 after:-bottom-2 after:-inset-x-2 after:content-['']">
          Seen it? Add without rating
        </button>
      )}
      {userFeaturesEnabled && (
        // Phones never get an auto-width column: rows are two equal columns, and "Log another
        // viewing" (too long for half a phone row at 14px) takes its own full-width row, so every
        // label fits (reviewer caught the overflow, 2026-11-10).
        <div className={`grid gap-2 ${showRateButton
          ? (isAuthenticated
              ? 'grid-cols-2 sm:grid-cols-[1fr_1fr_auto]'
              : (showMobileStars ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-2'))
          : (isAuthenticated ? 'grid-cols-2 sm:grid-cols-[1fr_auto]' : 'grid-cols-1')}`}>
          <button
            type="button"
            onClick={handleWantToSee}
            className={`flex items-center justify-center gap-1.5 h-10 sm:h-12 px-2 rounded-lg border transition-all whitespace-nowrap ${
              onWatchlist
                ? 'bg-brand/10 border-brand text-brand'
                : 'bg-white/10 border-white/15 text-white hover:bg-white/15 hover:border-white/25'
            } ${!isAuthenticated && showRateButton && hasRating ? 'col-span-2 sm:col-span-1' : ''}`}
          >
            <svg className="w-4 h-4 shrink-0" fill={onWatchlist ? 'currentColor' : 'none'} viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
            </svg>
            <span className="text-sm font-semibold">{getWatchlistCtaLabel({ onWatchlist, hasRating, isClosed })}</span>
          </button>
          {showRateButton && (
          <button
            type="button"
            ref={rateBtnRef}
            onClick={handleRateIt}
            {...preloadHandlers}
            className={`${showMobileStars ? 'hidden sm:flex' : 'flex'} ${hasRating ? 'col-span-2 order-last sm:col-span-1 sm:order-none' : ''} items-center justify-center gap-1.5 h-10 sm:h-12 px-2 rounded-lg border bg-white/10 border-white/15 text-white hover:bg-white/15 hover:border-white/25 transition-all whitespace-nowrap`}
          >
            <svg className="w-4 h-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.196-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" />
            </svg>
            <span className="text-sm font-semibold">
              {!hasRating ? 'Rate it' : 'Log another viewing'}
            </span>
          </button>
          )}
          {/* Custom lists, signed-in only: for signed-out visitors it was a third
              control that led straight to a sign-in wall (owner, 2026-10-06).
              Reads "Add to list" on phones, "List" from sm up. */}
          {isAuthenticated && <LazyChunkBoundary><ShowPageAddToListButton showId={show.id} variant="hero" /></LazyChunkBoundary>}
        </div>
      )}
      {/* Same gate as the phone link: known to have no rating (account or device). */}
      {userFeaturesEnabled && mobileStarState === 'visible' && !ratePanelOpen && (
        <button type="button" onClick={handleRateIt} data-testid="add-without-rating-desktop" className="hidden sm:inline self-start text-xs text-fg-muted underline decoration-dotted underline-offset-2 hover:text-white">
          Seen it? Add without rating
        </button>
      )}

      {/* Your plans — date + showtime for a watchlisted show, edited in a
          sheet. Replaced the caption's date link and 10px Matinee / Evening /
          Custom chips (owner, 2026-10-03: "tiny and unprofessional"). */}
      {userFeaturesEnabled && onWatchlist && watchlistEntry && (
        <WatchlistPlanCard
          showId={show.id}
          showTitle={show.title}
          entry={watchlistEntry}
          event={plannedShowEvent}
          onDateChange={(val) => updatePlannedDate(show.id, val).catch(() => showToast?.('Failed to save date.', 'error'))}
          onShowtimeChange={(fields) => updatePerformance(show.id, fields).catch(() => showToast?.('Failed to save showtime.', 'error'))}
          onRemove={handleWantToSee}
        />
      )}

      {/* Membership caption — one line gathering ALL list membership: the
          Watchlist link first (the "On your list" button is a TOGGLE and must
          not navigate), then custom lists. Owner design pick, 2026-07-19. */}

      {userFeaturesEnabled && (onWatchlist || firstListContainingShow) && (
        <p className="text-xs text-fg-muted flex items-center gap-1.5">
          <svg className="w-3 h-3 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 10h16M4 14h16M4 18h10" />
          </svg>
          <span className="truncate">
            {onWatchlist && !isAuthenticated && 'Saved on this device'}
            {onWatchlist && isAuthenticated && (
              <>
                On your{' '}
                <Link
                  href="/my-shows?tab=watchlist"
                  className="text-brand/90 hover:text-brand transition-colors border-b border-dotted border-brand/30"
                >
                  To See list
                </Link>
              </>
            )}
            {onWatchlist && firstListContainingShow && ' · '}
            {firstListContainingShow && (
              <>
                Also on{' '}
                {listsWithShow.length === 1 ? (
                  <Link
                    href={`/my-shows?tab=lists&list=${firstListContainingShow.id}`}
                    className="text-gray-400 hover:text-brand transition-colors border-b border-dotted border-white/10"
                  >
                    {firstListContainingShow.name}
                  </Link>
                ) : (
                  <Link
                    href="/my-shows?tab=lists"
                    className="text-gray-400 hover:text-brand transition-colors border-b border-dotted border-white/10"
                  >
                    {listsWithShow.length} of your lists
                  </Link>
                )}
              </>
            )}
          </span>
        </p>
      )}

      {/* Your rating card — BELOW the action buttons, where the editor opens,
          so a fresh save doesn't "jump" above the button that created it
          (owner feedback 2026-07-13). Hidden while actively editing inline. */}
      {userFeaturesEnabled && hasRating && latestReview && !ratePanelOpen && (
        <YourRatingInline
          reviews={sortedReviews}
          onEditReview={(r) => { setEditingReview(r); setRatePanelOpen(true); }}
        />
      )}

      {/* Signed-out rating, kept on this device until sign-in. Same row as the
          signed-in "Your rating" card so it reads as the same design. */}
      {userFeaturesEnabled && localRating && !hasRating && !ratePanelOpen && (
        <div className="card flex flex-col gap-3 p-3" data-testid="local-rating-note">
          <div className="flex items-center gap-3">
            <StarTile />
            <div className="min-w-0 flex-1">
              <p className="text-sm sm:text-base font-semibold text-white">
                {isRated(localRating.rating) ? 'Your rating' : 'You saw it'}
                <span className="mt-1 block w-fit sm:mt-0 sm:ml-2 sm:inline-block whitespace-nowrap align-middle rounded-full bg-amber-400/15 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide text-amber-300">On this device</span>
              </p>
              <span className="flex items-center gap-2 mt-1">
                {isRated(localRating.rating) ? (
                  <>
                    <MiniStars rating={localRating.rating} />
                    <span className="text-sm font-bold text-amber-400 tabular-nums">{localRating.rating.toFixed(1)}<span className="sr-only"> out of 5</span></span>
                  </>
                ) : (
                  <span className="text-sm text-fg-muted" data-testid="not-rated">{NOT_RATED_LABEL}</span>
                )}
              </span>
            </div>
            <button
              type="button"
              onClick={() => showSignIn('rating', 'show_rating_note')}
              className="btn-primary text-sm whitespace-nowrap sm:hidden"
            >
              Keep it
            </button>
          </div>
          <p className="hidden sm:block text-sm text-gray-400">
            Saved on this device. Sign in to keep it, see it on your phone and laptop, and build your diary.
          </p>
          <button
            type="button"
            onClick={() => showSignIn('rating', 'show_rating_note')}
            className="btn-primary hidden sm:block w-full text-sm"
          >
            Sign in to keep it
          </button>
        </div>
      )}

      {/* Rating editor — bottom-sheet on mobile, inline card on desktop. Adjustable
          stars live inside; a failed save keeps the panel open with the note intact.
          suggestedDateSeen: watchlist planned-date prefills Date Seen for any
          non-edit save; a restored draft's own dateSeen (initialDateSeen) takes
          precedence inside the editor, so pendingDraft doesn't null it out. */}
      {userFeaturesEnabled && ratePanelOpen && (
        <LazyChunkBoundary onError={handleRateEditorError}>
        <Suspense fallback={<RatingEditorSkeleton onClose={handleCancelRate} />}>
        <RatingEditor
          key={editingReview?.id ?? pendingDraft?.reviewId ?? 'new-viewing'}
          showTitle={show.title}
          reviewId={editingReview?.id ?? pendingDraft?.reviewId}
          initialRating={editingReview?.rating ?? pendingDraft?.rating ?? 0}
          initialReviewText={editingReview?.review_text ?? pendingDraft?.reviewText ?? null}
          initialDateSeen={editingReview?.date_seen ?? pendingDraft?.dateSeen ?? null}
          suggestedDateSeen={editingReview ? null : watchlistDate}
          showId={show.id}
          initialTimeSlot={editingReview ? editingReview.time_slot ?? null : pendingDraft?.timeSlot ?? null}
          initialCurtainTime={editingReview ? editingReview.curtain_time ?? null : pendingDraft?.curtainTime ?? null}
          initialSeat={editingReview ? editingReview.seat ?? null : pendingDraft?.seat ?? null}
          suggestedShowtime={editingReview ? null : planShowtime}
          mode={editingReview || pendingDraft?.reviewId ? 'edit' : hasRating ? 'append' : 'new'}
          stagePhotos={!!user}
          onSave={handleSaveReview}
          onSaved={handleRateSaved}
          onCancel={handleCancelRate}
          onDelete={editingReview ? handleDeleteRating : undefined}
          analytics={{ source: 'show_page', showId: show.id }}
        />
        </Suspense>
        </LazyChunkBoundary>
      )}

      {/* Tickets — primary CTA + lottery/rush pill (desktop only).
          Mobile hides the Lottery/Rush pill via `hidden lg:inline-flex` —
          on mobile it pushed content too far down. Desktop keeps it next
          to the Get Tickets CTA where there's horizontal room. Full info
          for both viewports lives in the Discount Tickets card below. */}
      {/* The ticket CTA leads the cluster at every width, above the rate/list
          buttons (owner decisions 2026-11-09 and 2026-11-10: tickets are the
          revenue button). From sm up it is a 56px bar; the Lottery pill sits
          beside it at lg+. Guard: tests/unit/hero-tickets-first.test.mjs. */}
      <div className="order-first flex flex-col gap-2 empty:hidden" data-testid="hero-ticket-cta-slot">
      <ShowPageTicketCTA
        showName={show.title}
        showId={show.id}
        showSlug={show.slug}
        showStatus={show.status}
        showCategory={show.category}
        showVenue={show.venue}
        showScore={score}
        ticketLinks={sortedTicketLinks}
        rawTicketLinks={show.ticketLinks}
        noteClassName="text-xs text-fg-muted"
        officialUrl={show.officialUrl}
        pageType="show"
        splitVariant
        primaryButtonClassName="w-full lg:flex-1 lg:min-w-[16rem] inline-flex items-center justify-center gap-1.5 h-10 sm:h-14 px-5 rounded-lg bg-gradient-cta text-white text-shadow-cta font-bold sm:font-extrabold text-sm sm:text-[17px] leading-none hover:shadow-glow-sm hover:scale-[1.01] active:scale-[0.99] transition-all whitespace-nowrap"
        secondaryAfter={lotteryPill('hidden lg:inline-flex lg:h-14')}
      >
        {/* Keep the standalone lottery pill when no purchase link is available. */}
        {!isClosed && !(sortedTicketLinks.length > 0 || Boolean(show.officialUrl)) && lotteryPill('inline-flex self-start')}
      </ShowPageTicketCTA>
      </div>{/* /ticket cta slot */}
      </div>{/* /action cluster */}
    </div>
  );
}

// ─── Sub-components ──────────────────────────────────────────────────────

function DateLine({ show, tourReviewYears }: { show: ComputedShowWithReviews<Pick<ComputedReview, 'reviewScore' | 'verdict'>>; tourReviewYears: string | null }) {
  // One hierarchy step below the venue line (text-sm gray-300) so the two
  // stacked rows read as place → metadata instead of two identical gray lines.
  const dateClass = 'text-xs text-fg-muted';

  // Segments (start/closing/duration text) come from the shared
  // show-date-line module — the single source of truth also consumed by the
  // legacy hero (src/app/show/[slug]/page.tsx). Do not fork this logic back
  // into inline branches (task #951).
  const durationSuffix = getHeroDurationSuffix(show);
  const durationText = durationSuffix ? getBroadwayDuration(show.openingDate, durationSuffix) : null;
  const segments: Array<{ text: string; emphasize?: boolean }> = getShowDateLineSegments(show, durationText);
  // Matches the legacy header: a tour with no dates of its own says when it was reviewed.
  if (tourReviewYears) segments.push({ text: `reviewed ${tourReviewYears}` });
  if (segments.length === 0) return null;

  // The duration segment reads today's date ("Just opened" -> "1 month"), and the
  // cached page can be a day behind the viewer: keep the server text (BRO-5419).
  return (
    <p className={dateClass} suppressHydrationWarning>
      {segments.map((seg, i) => (
        <React.Fragment key={i}>
          {i > 0 ? ' · ' : ''}
          {seg.emphasize ? <span className="text-amber-400">{seg.text}</span> : seg.text}
        </React.Fragment>
      ))}
    </p>
  );
}

function AwaitingCard({ show, reviewCount, reviewsRemaining, noReviewsExpected = false, arrivalLine = null }: { arrivalLine?: React.ReactNode; show: ComputedShowWithReviews<Pick<ComputedReview, 'reviewScore' | 'verdict'>>; reviewCount: number; reviewsRemaining: number; noReviewsExpected?: boolean }) {
  if (shouldShowReviewsSyncing(show)) {
    return (
      <div className="card p-4 text-center bg-surface-overlay border-white/5" data-testid="reviews-syncing">
        <ReviewsSyncingBadge show={show} />
        <p className="text-xs text-gray-400 mt-1">Critic reviews are being collected.</p>
      </div>
    );
  }
  // A national tour is reviewed city by city as it plays, so its empty state
  // says reviews are coming in rather than that something is missing (BRO-4931).
  const isTour = show.category === 'tour';
  // A long-closed one-off event with no reviews will not get a CriticScore;
  // say so instead of counting down to one (owner decision 2026-10-14).
  const title = noReviewsExpected ? 'No critic reviews expected' : isLiveTour(show) ? 'Reviews coming in' : 'Awaiting reviews';
  const progress = (!noReviewsExpected && arrivalLine) || (noReviewsExpected ? 'We found no critic reviews for this event.' : (
    <>
      {show.status === 'announced' ? 'Reviews arrive after opening night' : show.status === 'previews' ? 'Show in previews' : show.status === 'upcoming' ? (isTour ? 'Tour starts soon' : 'Show opens soon') : isTour ? 'Critics in each city review the tour as it plays' : 'Not enough reviews yet'}
      {reviewCount > 0 ? ` · ${reviewCount} ${reviewCount === 1 ? 'review' : 'reviews'} collected` : null}
      {/* An announced show has not opened: no countdown to a CriticScore (BRO-5814). */}
      {reviewsRemaining > 0 && show.status !== 'announced' ? ` · ${reviewsRemaining} more for a CriticScore` : null}
    </>
  ));
  return (
    <div className="card p-4 text-center bg-surface-overlay border-white/5">
      <p className="text-sm font-semibold text-gray-300 mb-0.5" data-testid={noReviewsExpected ? 'no-reviews-expected' : 'awaiting-reviews'}>{title}</p>
      {reviewCount > 0 ? (
        <a href="#critic-reviews" className="text-xs text-fg-muted hover:text-brand transition-colors">{progress}</a>
      ) : (
        <div className="text-xs text-fg-muted">{progress}</div>
      )}
      {!noReviewsExpected && <LiveHideWhenOverlay><CallTheScoreHeroLink show={{ id: show.id, category: show.category, type: show.type, status: show.status, openingDate: show.openingDate, previewsStartDate: show.previewsStartDate, reviewCount }} /></LiveHideWhenOverlay>}
    </div>
  );
}

function YourRatingInline({
  reviews,
  onEditReview,
}: {
  reviews: UserReview[];
  onEditReview: (review: UserReview) => void;
}) {
  const isMulti = reviews.length > 1;
  // Same row as WatchlistPlanCard (date tile, title, chevron) so a watched
  // show and a planned show read as one design. The whole row opens the
  // editor, which also holds Delete (owner, 2026-10-03).
  return (
    <div className="space-y-2" data-testid="your-rating" onPointerDown={preloadRatingEditor} onMouseEnter={preloadRatingEditor} onFocus={preloadRatingEditor}>
      {reviews.map((review, i) => (
        <PlanRow
          key={review.id}
          onClick={() => onEditReview(review)}
          tile={review.date_seen ? <DateTile date={review.date_seen} /> : <StarTile />}
          title={
            <>
              {isMulti && <span className="text-gray-400 font-medium">{i === 0 ? 'Latest · ' : 'Earlier · '}</span>}
              {review.date_seen ? `You saw it ${formatDate(review.date_seen)}` : 'Your rating'}
            </>
          }
        >
          <span className="flex items-center gap-2 mt-1">
            {/* MiniStars draws plain SVGs: StarRating's read-only mode still renders
                buttons, and a button inside this row's button is invalid HTML. */}
            {isRated(review.rating) ? (
              <>
                <MiniStars rating={review.rating} />
                <span className="text-sm font-bold text-amber-400 tabular-nums">{review.rating.toFixed(1)}<span className="sr-only"> out of 5</span></span>
              </>
            ) : (
              <span className="text-sm text-fg-muted" data-testid="not-rated">{NOT_RATED_LABEL}</span>
            )}
          </span>
          {diaryDetailText(review) && (
            <span className="ph-mask block mt-1 text-xs text-gray-400 truncate" data-testid="your-rating-detail">{diaryDetailText(review)}</span>
          )}
          {review.review_text && (
            <span className="block mt-1">
              <span className="ph-mask text-sm text-gray-400 italic leading-snug line-clamp-2">
                {`\u201C${review.review_text}\u201D`}
              </span>
            </span>
          )}
          <span className="sr-only">Edit</span>
        </PlanRow>
      ))}
    </div>
  );
}

function StarTile() {
  return (
    <span className="flex-shrink-0 w-12 h-12 rounded-lg bg-amber-400/15 text-amber-300 flex items-center justify-center" aria-hidden="true">
      <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
        <path d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.196-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" />
      </svg>
    </span>
  );
}
