'use client';

import { useEffect, useCallback, useState } from 'react';
import Link from 'next/link';
import WatchlistButton from './WatchlistButton';
import WatchlistPlanCard from './WatchlistPlanCard';
import { buildPlannedShowEvent } from '@/lib/calendar-event';
import { useAuth } from '@/contexts/AuthContext';
import { useWatchlist } from '@/hooks/useWatchlist';
import { useToastSafe } from '@/components/ui/Toast';
import { useLocalWatchlist } from '@/hooks/useLocalWatchlist';
import { featureFlags } from '@/config/feature-flags';
import { WantToSeeButton } from '@/components/user/RateActions';
import { getWatchlistCtaLabel } from '@/lib/watchlist-cta-label';

interface ShowPageWatchlistButtonProps {
  showId: string;
  /** Fields for the "Add to Calendar" event — optional so callers that only
   *  have a bare id (none currently) still render the toggle + date picker. */
  title?: string;
  slug?: string;
  diaryOnly?: boolean;
  category?: string | null;
  venue?: string | null;
  theaterAddress?: string | null;
  runtime?: string | null;
  runtimeMin?: number | null;
  /** 'hero': the show page's full-width Want to See button, as a grid cell (BRO-8843). Default: the small links-row button. */
  variant?: 'hero';
  /** hero variant only: the viewer already rated this show, so the label reads "See it again". */
  hasRating?: boolean;
  /** Closed shows say "Wish I'd seen it" and are never asked for a date (BRO-9795). */
  isClosed?: boolean;
}

/**
 * Self-contained watchlist button for the show page links row.
 * Handles auth and the toggle; once watchlisted, WatchlistPlanCard below it
 * holds the date, showtime, calendar and remove (same card as ShowHeroRedesign).
 */
export default function ShowPageWatchlistButton({
  showId, title, slug, diaryOnly, category, venue, theaterAddress, runtime, runtimeMin, variant, hasRating = false, isClosed = false,
}: ShowPageWatchlistButtonProps) {
  const { user, isAuthenticated, loading: authLoading } = useAuth();
  const { isSavedLocally, toggleLocal } = useLocalWatchlist();
  const { isWatchlisted, addToWatchlist, removeFromWatchlist, getWatchlist, updatePlannedDate, updatePerformance, watchlist } = useWatchlist(user?.id || null);
  const { showToast } = useToastSafe();
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (isAuthenticated && user) {
      getWatchlist();
    }
  }, [isAuthenticated, user, getWatchlist]);

  const handleToggle = useCallback(async () => {
    if (authLoading) return;
    // Signed out: save on this device now, offer sign-in after (BRO-4616).
    if (!isAuthenticated) {
      toggleLocal(showId, 'show_watchlist');
      return;
    }
    setLoading(true);
    try {
      if (isWatchlisted(showId)) {
        await removeFromWatchlist(showId);
        showToast?.(<>Removed from <a href="/my-shows?tab=watchlist" className="underline">To See</a></>, 'info');
      } else {
        await addToWatchlist(showId);
        showToast?.(<>Added to <a href="/my-shows?tab=watchlist" className="underline">To See</a></>, 'success');
      }
    } catch {
      showToast?.('Couldn’t update To See. Please try again.', 'error');
    } finally {
      setLoading(false);
    }
  }, [showId, isAuthenticated, authLoading, toggleLocal, isWatchlisted, addToWatchlist, removeFromWatchlist, showToast]);

  if (!featureFlags.userAccounts) return null;

  const watched = isAuthenticated ? isWatchlisted(showId) : isSavedLocally(showId);
  const watchlistEntry = watchlist.find(w => w.show_id === showId);

  const event = watchlistEntry
    ? buildPlannedShowEvent(
        { id: showId, title: title || showId, slug: slug || showId, diaryOnly, category, venue, theaterAddress, runtime, runtimeMin },
        watchlistEntry,
      )
    : null;

  const label = getWatchlistCtaLabel({ onWatchlist: watched, hasRating, isClosed });
  const planCard = watched && watchlistEntry && (!isClosed || watchlistEntry.planned_date) ? (
    <WatchlistPlanCard
      showId={showId}
      showTitle={title || showId}
      entry={watchlistEntry}
      event={event}
      onDateChange={val => updatePlannedDate(showId, val).catch(() => showToast?.('Failed to save date.', 'error'))}
      onShowtimeChange={fields => updatePerformance(showId, fields).catch(() => showToast?.('Failed to save showtime.', 'error'))}
      onRemove={handleToggle}
    />
  ) : null;

  if (variant === 'hero') {
    return (
      <>
        {label && <WantToSeeButton
          label={label}
          onWatchlist={watched}
          onClick={handleToggle}
          loading={loading}
        />}
        {planCard && <div className="col-span-full">{planCard}</div>}
      </>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 flex-shrink-0">
        {label && <WatchlistButton
          isWatchlisted={watched}
          onToggle={handleToggle}
          loading={loading}
          label={label}
        />}
      </div>
      {planCard}
    </div>
  );
}
