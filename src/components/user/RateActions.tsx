'use client';

/**
 * The rating controls shared by the show page hero and the diary-show page
 * (BRO-8843). Both pages used to carry their own copy, which let the diary page
 * drift into a one-off "Rate this show" button. Markup is moved verbatim from
 * ShowHeroRedesign so the show page renders exactly as before.
 */

import type { HTMLAttributes, Ref } from 'react';
import StarRating from '@/components/user/StarRating';
import MiniStars from '@/components/user/Stars';
import { isRated, NOT_RATED_LABEL } from '@/lib/unrated';
import type { StarRowState } from '@/lib/star-row';
import type { LocalRating } from '@/lib/local-ratings';

export function StarTile() {
  return (
    <span className="flex-shrink-0 w-12 h-12 rounded-lg bg-amber-400/15 text-amber-300 flex items-center justify-center" aria-hidden="true">
      <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
        <path d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.196-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" />
      </svg>
    </span>
  );
}

/**
 * First-rating star row, every width. A pick seeds a fresh rating panel with that many stars.
 * Phones: "Tap to rate" stacked over the stars. From sm up: one 56px bar, the label beside the
 * stars, in place of the old "Rate it" button (BRO-10432).
 */
export function TapToRateRow({
  state,
  onPick,
  editorOpen = false,
  rowRef,
  rowProps,
}: {
  state: StarRowState;
  onPick: (stars: number) => void;
  /** The inline (sm+) editor is open: hide the row there, so two star rows never show at once. */
  editorOpen?: boolean;
  rowRef?: Ref<HTMLDivElement>;
  /** Extra handlers for the wrapper, e.g. the show page's editor preload. */
  rowProps?: HTMLAttributes<HTMLDivElement>;
}) {
  if (state === 'hidden') return null;
  return (
    <div
      // 'pending' keeps the row's height but hides and disables it, so there is no
      // flash or layout jump while we learn whether this viewer already rated.
      ref={rowRef}
      data-testid="star-row"
      className={`rounded-lg border border-white/10 bg-white/5 px-3 pt-2.5 pb-1.5 text-center sm:h-14 sm:items-center sm:justify-center sm:gap-4 sm:py-0 ${editorOpen ? 'sm:hidden' : 'sm:flex'} ${state === 'pending' ? 'invisible' : ''}`}
      inert={state === 'pending'}
      {...rowProps}
      aria-hidden={state === 'pending' ? true : undefined}
    >
      {/* Same label style as the buttons below (14px / semibold / white / sentence case,
          centered). Owner decision 2026-11-10: it was 11px muted ALL CAPS, left aligned. */}
      <p className="text-sm font-semibold text-white mb-1 sm:hidden">Tap to rate</p>
      <p className="hidden text-base font-semibold text-white sm:block">Seen it? Rate it</p>
      {/* Stars grouped in the middle (owner pick "3b", 2026-11-10); each button is still a
          full fifth of this narrower row, so the tap targets stay 44px+ wide. */}
      <div className="mx-auto w-full max-w-[240px] sm:mx-0 sm:flex sm:w-auto sm:max-w-none">
        <StarRating rating={null} onRatingChange={onPick} size="lg" hideLabel fill arrowKeys={false} />
      </div>
    </div>
  );
}

/** "Seen it? Add without rating" (BRO-7628). Compact on phones, plain link from sm up. */
export function SeenItLink({ variant, onClick }: { variant: 'phone' | 'desktop'; onClick: () => void }) {
  if (variant === 'phone') {
    // The ::after pad grows the tap area into the gaps without adding height.
    return (
      <button type="button" onClick={onClick} data-testid="add-without-rating" className="sm:hidden relative self-start -my-0.5 min-h-0 py-1 text-xs text-fg-muted underline decoration-dotted underline-offset-2 hover:text-white after:absolute after:-top-1 after:-bottom-2 after:-inset-x-2 after:content-['']">
        Seen it? Add without rating
      </button>
    );
  }
  return (
    <button type="button" onClick={onClick} data-testid="add-without-rating-desktop" className="hidden sm:inline self-start text-xs text-fg-muted underline decoration-dotted underline-offset-2 hover:text-white">
      Add without rating
    </button>
  );
}

/** Signed-out rating kept on this device until sign-in (BRO-6917). Same row as the signed-in "Your rating" card. */
export function LocalRatingNote({ rating, onSignIn }: { rating: Pick<LocalRating, 'rating'>; onSignIn: () => void }) {
  return (
    <div className="card flex flex-col gap-3 p-3" data-testid="local-rating-note">
      <div className="flex items-center gap-3">
        <StarTile />
        <div className="min-w-0 flex-1">
          <p className="text-sm sm:text-base font-semibold text-white">
            {isRated(rating.rating) ? 'Your rating' : 'You saw it'}
            <span className="mt-1 block w-fit sm:mt-0 sm:ml-2 sm:inline-block whitespace-nowrap align-middle rounded-full bg-amber-400/15 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide text-amber-300">On this device</span>
          </p>
          <span className="flex items-center gap-2 mt-1">
            {isRated(rating.rating) ? (
              <>
                <MiniStars rating={rating.rating} />
                <span className="text-sm font-bold text-amber-400 tabular-nums">{rating.rating.toFixed(1)}<span className="sr-only"> out of 5</span></span>
              </>
            ) : (
              <span className="text-sm text-fg-muted" data-testid="not-rated">{NOT_RATED_LABEL}</span>
            )}
          </span>
        </div>
        <button type="button" onClick={onSignIn} className="btn-primary text-sm whitespace-nowrap sm:hidden">
          Keep it
        </button>
      </div>
      <p className="hidden sm:block text-sm text-gray-400">
        Saved on this device. Sign in to keep it, see it on your phone and laptop, and build your diary.
      </p>
      <button type="button" onClick={onSignIn} className="btn-primary hidden sm:block w-full text-sm">
        Sign in to keep it
      </button>
    </div>
  );
}

/** "Want to See" / "On your list" / "See it again" toggle: same height, border and label style as RateItButton. */
export function WantToSeeButton({
  label,
  onWatchlist,
  onClick,
  loading = false,
  extraClass = '',
}: {
  label: string;
  onWatchlist: boolean;
  onClick: () => void;
  loading?: boolean;
  extraClass?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={loading}
      className={`flex items-center justify-center gap-1.5 h-10 sm:h-12 px-2 rounded-lg border transition-all whitespace-nowrap ${
        onWatchlist
          ? 'bg-brand/10 border-brand text-brand'
          : 'bg-white/10 border-white/15 text-white hover:bg-white/15 hover:border-white/25'
      } ${loading ? 'opacity-50' : ''} ${extraClass}`}
    >
      <svg className="w-4 h-4 shrink-0" fill={onWatchlist ? 'currentColor' : 'none'} viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
      </svg>
      <span className="text-sm font-semibold">{label}</span>
    </button>
  );
}

/** "Rate it" / "Log another viewing" button. Pages render it only when the star row is not showing. */
export function RateItButton({
  label,
  onClick,
  extraClass = '',
  buttonRef,
  handlers,
}: {
  label: string;
  onClick: () => void;
  extraClass?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  handlers?: HTMLAttributes<HTMLButtonElement>;
}) {
  return (
    <button
      type="button"
      ref={buttonRef}
      onClick={onClick}
      {...handlers}
      className={`flex ${extraClass} items-center justify-center gap-1.5 h-10 sm:h-12 px-2 rounded-lg border bg-white/10 border-white/15 text-white hover:bg-white/15 hover:border-white/25 transition-all whitespace-nowrap`}
    >
      <svg className="w-4 h-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.196-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" />
      </svg>
      <span className="text-sm font-semibold">{label}</span>
    </button>
  );
}
