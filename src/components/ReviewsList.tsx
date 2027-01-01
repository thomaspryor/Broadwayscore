'use client';

import { useState, useMemo, memo, Fragment, useEffect, useId, useLayoutEffect, useRef } from 'react';
import Link from 'next/link';
import type { OutletBadge } from '@/config/outlet-logos';
import { featureFlags } from '@/config/feature-flags';
import { getScoreColorClass } from '@/components/show-cards';
import { getReviewBadgePresentation } from '../../scripts/lib/review-breakdown';
import { getReviewKey } from '../../scripts/lib/review-list-key';
import { catchEarlyImgError } from '@/lib/img-early-error';
import { isLondonMarket } from '@/lib/market-utils';
import { formatReviewDate, phoneDate } from '@/lib/date-utils';
import { TIER_DISPLAY, TIER_LIST, tierPercent, type OutletTier } from '@/config/tier-display';
import { TIER_CHIP_BOX, TIER_CHIP_BOX_TIGHT, TierBars, tierChipTextClass } from '@/components/show-cards/OutletTierChip';
import { nestQuotes } from '@/lib/nest-quotes';
import { bylineStopLabel } from '@/lib/tour-schedule';
import { fetchMoreRows, moreButtonLabel, shouldStartMoreLoad, type MoreButtonState, type MoreRowsResult } from '@/lib/reviews-more';

export interface ReviewListItem {
  outletId: string;
  outlet: string;
  outletSlug?: string;
  // Resolved on the server with getOutletBadge(); see that function for why.
  // Required so a new caller can't silently drop every outlet logo.
  outletBadge: OutletBadge | null;
  criticName?: string;
  criticSlug?: string | null;
  url: string | null;
  publishDate: string;
  tier: OutletTier;
  // Set by the show page when the critic is on TOP_CRITICS, which promotes
  // them to Tier 1 weight wherever they write (BRO-4881 tier chip copy).
  isTopCritic?: boolean;
  reviewScore: number;
  verdict?: string | null;
  designation?: string;
  quote?: string;
  summary?: string;
  pullQuote?: string;
  // The critic's own published rating, display-ready ("4/5 stars", "B+"). Only
  // present when it drove or anchored the score (see displayed-original-rating.js).
  originalRating?: string;
  // Set when this review belongs to a returning production's declared
  // priorRuns window — e.g. "2022 Gielgud run" — so a since-departed cast
  // member's quote reads in context instead of as current casting (BRO-1397).
  priorRunLabel?: string | null;
  // National tours: the city the tour was playing when this review ran
  // (stopForReview, by publish date). Enables the "By City" sort (BRO-4601).
  stopLabel?: string | null;
}

interface ReviewsListProps {
  reviews: ReviewListItem[];
  initialCount?: number;
  category?: string;
  // Opera shows weight every outlet equally (engine.ts flattens tiers), so a
  // T1 chip on every row would say nothing. The show page passes false there.
  showTiers?: boolean;
  /**
   * Set when `reviews` holds only the first rows (BRO-6278): the rest are
   * fetched from `moreUrl` after hydration, since only `initialCount` cards
   * are in the server markup. The flags come from the full list so the tier
   * key and city sort render exactly as they would with everything inline.
   */
  more?: { url: string; rev?: string; totalCount: number; hasTierChips: boolean; hasStops: boolean };
}

const moreCache = new Map<string, Promise<MoreRowsResult<ReviewListItem>>>();
function loadMore(url: string, rev: string | undefined): Promise<MoreRowsResult<ReviewListItem>> {
  const key = JSON.stringify([url, rev]);
  let p = moreCache.get(key);
  if (!p) {
    p = fetchMoreRows<ReviewListItem>(url, rev).then(result => {
      if (result.state !== 'ok') moreCache.delete(key);
      if (result.state === 'error') console.error('Failed to load more reviews:', result.error);
      return result;
    });
    moreCache.set(key, p);
  }
  return p;
}

function ChevronDownIcon({ className }: { className?: string }) {
  return (
    <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
    </svg>
  );
}

function ChevronUpIcon({ className }: { className?: string }) {
  return (
    <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" />
    </svg>
  );
}

// BRO-7890: one shared formatter; month-only publishDates render as "Mar 2016", never an invented day.
const formatDate = formatReviewDate;


// Header-line size (20px) since the score-rail card (2026-12-07): the logo
// sits beside the outlet name instead of taking its own 32px column.
function OutletLogo({ outlet, badge }: { outlet: string; badge?: OutletBadge | null }) {
  const [imageError, setImageError] = useState(false);

  const logoUrl = badge?.logoUrl ?? null;

  if (logoUrl && !imageError) {
    return (
      <span className="inline-flex w-5 h-5 rounded-full bg-white items-center justify-center flex-shrink-0 overflow-hidden" data-testid="outlet-logo">
        <img
          src={logoUrl}
          alt=""
          className="w-4 h-4 object-contain"
          ref={catchEarlyImgError(() => setImageError(true))} onError={() => setImageError(true)}
        />
      </span>
    );
  }

  // Fallback to colored circle with abbreviation
  if (badge?.known) {
    const abbrev = badge.known.abbrev || outlet.charAt(0).toUpperCase();
    const bgColor = badge.known.color || '#374151';
    const textSize = abbrev.length > 2 ? 'text-[7px]' : abbrev.length > 1 ? 'text-[8px]' : 'text-[10px]';

    return (
      <span
        className="inline-flex w-5 h-5 rounded-full items-center justify-center flex-shrink-0"
        style={{ backgroundColor: bgColor }}
        aria-hidden="true"
        data-testid="outlet-logo"
      >
        <span className={`text-white font-bold ${textSize} leading-none`}>{abbrev.slice(0, 3)}</span>
      </span>
    );
  }

  // Ultimate fallback - first letter
  const firstLetter = outlet.charAt(0).toUpperCase();
  return (
    <span className="inline-flex w-5 h-5 rounded-full bg-surface-overlay items-center justify-center flex-shrink-0 border border-white/10" aria-hidden="true" data-testid="outlet-logo">
      <span className="text-gray-300 font-bold text-[10px] leading-none">{firstLetter}</span>
    </span>
  );
}

function CriticsPickBadge() {
  return (
    <span className="inline-flex flex-shrink-0 items-center gap-1 px-1.5 sm:px-2 py-0.5 rounded bg-amber-500/20 text-amber-400 text-xs font-bold whitespace-nowrap" title="Critics' Pick designation">
      <svg className="w-3 h-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 2L15.09 8.26L22 9.27L17 14.14L18.18 21.02L12 17.77L5.82 21.02L7 14.14L2 9.27L8.91 8.26L12 2Z" />
      </svg>
      {/* Phones show the short word so the outlet name keeps its room; a
          bare star read as decoration (UX review 2026-12-07). */}
      <span className="sm:hidden" aria-hidden="true">Pick</span>
      <span className="sr-only sm:not-sr-only">Critics Pick</span>
    </span>
  );
}

// Subtle T1-T4 chip after the outlet name; hover, focus or tap opens a
// popover saying what the tier means and how much the review counts
// (BRO-4881). Replaced the blue "Top Critic" text, which said the same
// thing as T1 and was hidden on mobile.
// Check the cleaned text: nestQuotes may strip the trailing mark that would
// otherwise have counted as end punctuation.
function withEndPunctuation(text: string): string {
  return /[.!?'"’”]$/.test(text) ? text : `${text}.`;
}

// useLayoutEffect warns during the server render of this client component.
const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

// TIER_CHIP_BOX + TierBars are shared with the outlet pages' OutletTierChip
// (show-cards/OutletTierChip.tsx) so every tier chip stays identical.

function TierChip({ tier, isTopCritic, criticName, london }: { tier: OutletTier; isTopCritic?: boolean; criticName?: string; london: boolean }) {
  const [open, setOpen] = useState(false);
  const [shift, setShift] = useState(0);
  const [above, setAbove] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  // Hover or keyboard focus already opened the popover, so the click (or
  // Enter) that usually follows should keep it open rather than toggle it shut.
  const openedPassively = useRef(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const openPassively = () => {
    clearTimeout(closeTimer.current);
    if (!open) openedPassively.current = true;
    setOpen(true);
  };
  useEffect(() => () => clearTimeout(closeTimer.current), []);
  const popId = useId();
  const info = TIER_DISPLAY[tier];
  const promoted = tier === 1 && isTopCritic;
  const title = promoted ? 'Top critic' : info.title;
  const detail = promoted
    ? `${criticName || 'This critic'} is one of a small group of critics whose reviews count in full wherever they are published.`
    : (london ? info.examplesLondon : info.examplesNyc);

  // Keep the popover inside the viewport: shift it left when the chip sits
  // near the right edge on phones, and open it upward when the chip is too
  // close to the bottom (scrolling to reveal it would close it).
  useIsoLayoutEffect(() => {
    if (!open || !popRef.current || !wrapRef.current) return;
    const rect = popRef.current.getBoundingClientRect();
    const maxRight = document.documentElement.clientWidth - 16;
    const left = rect.left - shift;
    const overRight = left + rect.width - maxRight;
    setShift(overRight > 0 ? -overRight : 0);
    const chip = wrapRef.current.getBoundingClientRect();
    const spaceBelow = window.innerHeight - chip.bottom;
    setAbove(spaceBelow < rect.height + 8 && chip.top > spaceBelow);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (e.type === 'pointerdown' && wrapRef.current?.contains(e.target as Node)) return;
      // Tabbing to the popover link can scroll it into view; keep it open.
      if (e.type === 'scroll' && wrapRef.current?.querySelector(':focus-visible')) return;
      // Escape from the popover link would otherwise drop focus to <body>.
      if (e.type === 'keydown' && wrapRef.current?.contains(document.activeElement)) btnRef.current?.focus();
      setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    window.addEventListener('scroll', close, { passive: true });
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
      window.removeEventListener('scroll', close);
    };
  }, [open]);

  return (
    <span
      ref={wrapRef}
      className="relative flex-shrink-0 inline-flex"
      onPointerEnter={(e) => { if (e.pointerType === 'mouse') openPassively(); }}
      onPointerLeave={(e) => {
        // Short grace period so a slightly diagonal path to the link still lands.
        if (e.pointerType === 'mouse') closeTimer.current = setTimeout(() => setOpen(false), 150);
      }}
      onBlur={(e) => { if (!wrapRef.current?.contains(e.relatedTarget as Node)) setOpen(false); }}
    >
      <button
        ref={btnRef}
        type="button"
        className={`tier-chip relative ${TIER_CHIP_BOX} cursor-help transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 ${
          open
            ? 'text-white border-brand/60 bg-brand/[0.08]'
            : `${tierChipTextClass(tier)} border-white/[0.12] hover:text-white hover:border-brand/60 hover:bg-brand/[0.08]`
        }`}
        aria-label={`Tier ${tier}: ${title}. ${info.relative}`}
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        onClick={() => {
          if (open && openedPassively.current) { openedPassively.current = false; return; }
          openedPassively.current = false;
          setOpen(o => !o);
        }}
        onFocus={(e) => { if (e.currentTarget.matches(':focus-visible')) openPassively(); }}
        data-testid="tier-chip"
      >
        T{tier}
        {/* Below 360px the bars cost the outlet name its last letters; the key still shows them. */}
        <TierBars tier={tier} className="max-[359px]:hidden" />
      </button>
      {open && (
        // The outer span's padding bridges the gap to the chip, so the mouse
        // never leaves the hover area on its way to the link.
        <span
          ref={popRef}
          id={popId}
          data-popover
          className={`absolute ${above ? 'bottom-full pb-2' : 'top-full pt-2'} -left-3 z-30 w-72 max-w-[calc(100vw-32px)]`}
          style={{ transform: shift ? `translateX(${shift}px)` : undefined }}
        >
        <span className="relative grid gap-2.5 p-3.5 pb-3 rounded-xl bg-surface-elevated border border-white/10 shadow-[0_16px_40px_-8px_rgba(0,0,0,0.7),0_2px_6px_rgba(0,0,0,0.4)] text-left whitespace-normal font-normal motion-safe:animate-fade-in">
          <span
            aria-hidden="true"
            className={`absolute ${above ? '-bottom-[6px] border-r border-b' : '-top-[6px] border-l border-t'} w-2.5 h-2.5 rotate-45 bg-surface-elevated border-white/10`}
            style={{ left: `${12 + 4 - shift}px` }}
          />
          <span className="flex items-baseline gap-2">
            <span className="text-[11px] font-semibold tracking-[0.04em] text-brand">TIER {tier}</span>
            <span className="text-sm font-bold text-white">{title}</span>
          </span>
          <span className="grid grid-cols-[1fr_auto] items-center gap-2">
            <span className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
              <span className="block h-full rounded-full bg-brand" style={{ width: `${info.weight * 100}%` }} />
            </span>
            <span className="text-xs font-semibold text-white tabular-nums">{info.weight.toFixed(2)}×</span>
          </span>
          <span className="text-[13px] leading-snug text-gray-400">
            <span className="font-semibold text-gray-300">{info.relative}</span> {detail}
          </span>
          <Link href="/methodology#critic-score" className="text-xs font-semibold text-brand hover:underline">
            How we weight critics →
          </Link>
        </span>
        </span>
      )}
    </span>
  );
}

function ExternalLinkIcon({ className }: { className?: string }) {
  return (
    <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
    </svg>
  );
}

// Compact "score rail" card (owner pick B, 2026-12-07, Metacritic-inspired but
// shorter): score box on the left, one header line beside it (outlet, tier
// chip, date, link to the article), then the quote clamped to three lines (owner pick 2026-12-07) with
// the byline run in at its end. A clamped quote shows a "more" button and
// expands on tap; tapping it again collapses it.
function ClampedQuote({ children, className, footer }: { children: React.ReactNode; className: string; footer?: React.ReactNode }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  // Measure after every render (cheap: two layout reads) so a content change
  // that does not resize the box, such as a tour stop appearing in the byline,
  // still shows or hides "more".
  useIsoLayoutEffect(() => {
    const el = ref.current;
    if (el && !expanded) setOverflowing(el.scrollHeight > el.clientHeight + 1);
  });
  useIsoLayoutEffect(() => {
    const el = ref.current;
    if (!el || expanded || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setOverflowing(el.scrollHeight > el.clientHeight + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, [expanded]);
  const clamped = overflowing && !expanded;
  const toggle = overflowing || expanded;
  return (
    <div>
      <div className="relative">
        <p
          ref={ref}
          className={`${className} ${expanded ? '' : 'line-clamp-3 break-words'} ${clamped ? 'quote-fade' : ''} ${toggle ? 'cursor-pointer' : ''}`}
          onClick={(e) => {
            if ((e.target as HTMLElement).closest('a, button')) return;
            // Selecting text to copy it must not collapse the quote.
            if (typeof window !== 'undefined' && window.getSelection()?.toString()) return;
            if (toggle) setExpanded((v) => !v);
          }}
          // A keyboard user tabbing onto a link hidden in the clipped lines
          // (the critic's name) opens the quote so the focus is visible.
          onFocusCapture={() => { if (clamped) setExpanded(true); }}
          data-testid="review-quote"
        >
          {children}
        </p>
        {/* One persistent toggle so keyboard focus stays on it when the state
            flips. Collapsed it sits over the faded end of the last line;
            expanded it drops under the quote. It lives outside the <p> so the
            fade mask cannot hide it. */}
        {toggle && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className={`${expanded ? 'flex items-center justify-start -mt-2 -mb-2.5' : 'absolute right-0 bottom-0 inline-flex items-end justify-end pl-2'} leading-snug text-xs sm:text-sm font-semibold text-brand hover:text-brand-hover`}
            data-testid="review-quote-toggle"
          >
            {expanded ? 'less' : 'more'}<span className="sr-only"> of this quote</span>
          </button>
        )}
      </div>
      {footer && <div className="sm:hidden text-sm leading-snug">{footer}</div>}
    </div>
  );
}

const ReviewCard = memo(function ReviewCard({ review, isLast, category, hideStop, showTiers = true }: { review: ReviewListItem; isLast: boolean; category?: string; hideStop?: boolean; showTiers?: boolean }) {
  const { label: scoreLabel, colorScore } = getReviewBadgePresentation(review.reviewScore, category);

  const dateLabel = formatDate(review.publishDate);
  // Phones show this year's dates without the year so the header line keeps
  // room for the outlet name (BRO-4881 was the name squeezed to a letter).
  // The year cut depends on today's date, so the static HTML (build day) and the
  // browser can differ across New Year: the span below keeps the built text.
  const shortDate = phoneDate(dateLabel);
  // National tours: the stop rides in the byline (BRO-6544), and is dropped
  // when the outlet's name already says the city.
  const stop = hideStop ? null : bylineStopLabel(review.outlet, review.stopLabel);
  const pin = <svg aria-hidden="true" className="inline w-3 h-3 -mt-0.5 mr-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M12 22s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12z" /><circle cx="12" cy="10" r="2.5" /></svg>;
  const stopTag = stop ? (
    <span className="text-fg-muted whitespace-nowrap" title={`Reviewed during the tour's stop in ${stop}`}>
      <span aria-hidden="true" className="text-fg-muted"> · </span>{pin}<span className="sr-only">Reviewed in </span>{stop}
    </span>
  ) : null;
  // The published rating (owner pick 2026-11-08) rides with the date in the
  // header on sm+, and at the end of the byline on phones.
  const rating = review.originalRating || null;
  const mobileRating = rating ? (
    <span className="sm:hidden whitespace-nowrap" data-testid="review-original-rating-mobile">, <span role="img" aria-label={`Rated ${rating}`}>{rating}</span></span>
  ) : null;

  const hasCritic = !!review.criticName && review.criticName !== 'Unknown';
  // Phones: the critic's name leads the quote so the two-line clamp can never
  // hide it (owner report 2026-12-07: the Times Square Chronicles byline was cut).
  const leadIn = hasCritic ? (
    <span className="sm:hidden font-semibold text-brand" data-testid="review-lead-in">
      {featureFlags.criticPages && review.criticSlug ? (
        <Link href={`/critics/${review.criticSlug}`} className="hover:text-brand transition-colors">{review.criticName}</Link>
      ) : review.criticName}
      {stop && <span className="font-normal text-fg-muted"> ({stop})</span>}
      <span aria-hidden="true">: </span>
    </span>
  ) : null;
  // Phones: the critic's own rating, then the date, follow the quote (owner
  // 2026-12-08: rating "at the end of the pull quote"; date "at end of quote").
  const quoteRating = (rating || shortDate) ? (
    <span className="sm:hidden text-fg-muted">
      {rating && <span className="whitespace-nowrap" data-testid="review-rating-after-quote"><span role="img" aria-label={`Rated ${rating}`}>{rating}</span></span>}
      {shortDate && <span className="whitespace-nowrap" title={dateLabel} data-testid="review-date-mobile" suppressHydrationWarning>{rating ? ' · ' : ''}{shortDate}</span>}
    </span>
  ) : null;
  const attribution = (
    <span className={`text-xs sm:text-sm text-fg-muted ${hasCritic ? 'hidden sm:inline' : ''}`}>
      {' '}
      <span className="whitespace-nowrap">
        <span aria-hidden="true">&mdash; </span>
        {hasCritic ? (
          <>
            <span className="sr-only">By </span>
            {featureFlags.criticPages && review.criticSlug ? (
              <Link href={`/critics/${review.criticSlug}`} className="hover:text-brand transition-colors">{review.criticName}</Link>
            ) : review.criticName}
          </>
        ) : <>{review.outlet} Staff</>}
      </span>
      {stopTag}{mobileRating}
    </span>
  );
  const quoteClass = 'text-sm sm:text-base leading-snug';

  return (
    <article className={`${isLast ? '' : 'border-b border-white/5 pb-2.5'} group flex items-start gap-3`} data-testid="review-card" aria-label={`Review from ${review.outlet}`}>
      <div className="flex-shrink-0 flex flex-col items-center gap-1">
      <div
        className={`flex-shrink-0 w-11 h-11 sm:w-12 sm:h-12 rounded-lg flex items-center justify-center text-base sm:text-lg font-bold ${getScoreColorClass(colorScore ?? review.reviewScore, category)}`}
        role="meter"
        aria-valuenow={review.reviewScore}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`Score: ${review.reviewScore} - ${scoreLabel}`}
      >
        <span aria-hidden="true">{review.reviewScore}</span>
      </div>
      </div>
      <div className="flex-1 min-w-0">
        {/* CRITICAL: flex children here must be <span>s. A Next.js <Link>
           renders an <a> that stretches to the row height in flex and breaks
           vertical centering (broken 15+ times). Nest the Link inside a span. */}
        <div className="flex items-center gap-1.5 sm:gap-2 min-h-[20px]">
          {/* Logo is sm+ only: on a phone its 26px goes to the outlet name. */}
          <span className="hidden sm:inline-flex flex-shrink-0"><OutletLogo outlet={review.outlet} badge={review.outletBadge} /></span>
          <span className="min-w-0 leading-tight sm:leading-normal sm:truncate font-bold text-white text-sm sm:text-base" data-testid="review-outlet">
            {featureFlags.criticPages && review.outletSlug ? (
              <Link href={`/critics/outlets/${review.outletSlug}`} className="hover:text-brand transition-colors">{review.outlet}</Link>
            ) : review.outlet}
          </span>
          {showTiers && review.tier && (
            <TierChip tier={review.tier} isTopCritic={review.isTopCritic} criticName={review.criticName} london={isLondonMarket(category)} />
          )}
          {review.designation === 'Critics_Pick' && <CriticsPickBadge />}
          {review.designation && review.designation !== 'Critics_Pick' && (
            <span className="text-xs text-score-high font-medium whitespace-nowrap hidden sm:inline">
              {review.designation.replace('_', ' ')}
            </span>
          )}
          <span className="flex-1" aria-hidden="true" />
          {(rating || dateLabel) && (
            <span className="hidden sm:inline text-xs text-fg-muted flex-shrink-0 whitespace-nowrap">
              {rating && (
                <span title="The published rating for this review. It anchors our score." data-testid="review-original-rating">
                  <span className="sr-only">Rated </span>{rating}
                </span>
              )}
              {rating && dateLabel && <span aria-hidden="true"> &middot; </span>}
              {dateLabel}
            </span>
          )}
          {review.url && (
            <a
              href={review.url}
              target="_blank"
              rel="noopener noreferrer"
              title="Read the full review"
              className="inline-flex flex-shrink-0 items-center justify-center p-2 -m-2 text-brand hover:text-brand-hover transition-colors"
              aria-label={`Read full review from ${review.outlet}${hasCritic ? ` by ${review.criticName}` : ''} (opens in new tab)`}
              data-testid="review-article-link"
            >
              <ExternalLinkIcon className="w-4 h-4" />
            </a>
          )}
        </div>

        {review.priorRunLabel && (
          <span
            className="inline-block mt-0.5 px-2 py-0.5 rounded-pill bg-surface-overlay text-[10px] font-bold uppercase tracking-[0.08em] text-gray-400"
            title="This review is from an earlier run of this production"
          >
            {review.priorRunLabel}
          </span>
        )}
        <div className="mt-0.5" data-testid="review-body">
          {review.quote ? (
            <ClampedQuote className={`${quoteClass} text-gray-300`} footer={quoteRating}>
              {leadIn}&ldquo;{nestQuotes(review.quote)}&rdquo;{attribution}
            </ClampedQuote>
          ) : review.summary ? (
            <ClampedQuote className={`${quoteClass} text-gray-400`} footer={quoteRating}>
              {leadIn}{review.summary}{/[.!?'‘’"“”’]$/.test(review.summary.trim()) ? '' : '.'}{attribution}
            </ClampedQuote>
          ) : review.pullQuote ? (
            <ClampedQuote className={`${quoteClass} text-gray-300`} footer={quoteRating}>
              {leadIn}&ldquo;{withEndPunctuation(nestQuotes(review.pullQuote))}&rdquo;{attribution}
            </ClampedQuote>
          ) : (
            <p className="leading-snug">{hasCritic && <span className="sm:hidden text-xs text-fg-muted" data-testid="review-byline-mobile"><span aria-hidden="true">&mdash; </span>{featureFlags.criticPages && review.criticSlug ? <Link href={`/critics/${review.criticSlug}`} className="hover:text-brand transition-colors">{review.criticName}</Link> : review.criticName}{stop && <> ({stop})</>}{rating && <> · <span role="img" aria-label={`Rated ${rating}`}>{rating}</span></>}{shortDate && <span title={dateLabel} data-testid="review-date-mobile" suppressHydrationWarning> · {shortDate}</span>}</span>}{attribution}</p>
          )}
        </div>
      </div>
    </article>
  );
});


type SortMode = 'score' | 'date' | 'city';

export default function ReviewsList({ reviews: inlineReviews, initialCount = 5, category, showTiers = true, more }: ReviewsListProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const listId = useId();
  const [moreState, setMoreState] = useState<MoreButtonState>('idle');
  const [sortMode, setSortMode] = useState<SortMode>('score');
  const [loaded, setLoaded] = useState<{ key: string; rows: ReviewListItem[] } | null>(null);
  const moreUrl = more?.url;
  const moreRev = more?.rev;
  const moreKey = moreUrl ? JSON.stringify([moreUrl, moreRev]) : null;
  const rest = loaded?.key === moreKey ? loaded.rows : null;
  // The key of the current props, so a late answer for older props is dropped.
  const moreKeyRef = useRef(moreKey);
  moreKeyRef.current = moreKey;
  // The key of the rows already loaded: a click whose own fetch fails after the idle prefetch landed still has the list.
  const loadedKeyRef = useRef(loaded?.key ?? null);
  loadedKeyRef.current = loaded?.key ?? null;
  // New data (props changed or a live overlay swapped the list): drop a stale loading or error label.
  useEffect(() => { setMoreState('idle'); }, [moreKey]);
  // The idle prefetch can fill the list after a failed click: drop the stale error label.
  useEffect(() => { if (rest) setMoreState('idle'); }, [rest]);
  // BRO-8176 (owner 2026-11-26, option B): a revision mismatch shows no note.
  // The idle prefetch drops mismatched rows (only the inline rows show); a
  // click retries the fetch and, if it is still mismatched, uses the newest
  // rows rather than leave a button that never loads. Show more expands only
  // once the rows are in, so it never flips to Show less over nothing.
  // Prefetch when the browser is idle so Show more and the sorts are instant;
  // an interaction before that fetches too.
  useEffect(() => {
    if (!moreUrl) return;
    let cancelled = false;
    const key = JSON.stringify([moreUrl, moreRev]);
    const go = () => { loadMore(moreUrl, moreRev).then(d => { if (!cancelled && d.state === 'ok') setLoaded({ key, rows: d.rows }); }); };
    const hasIdle = 'requestIdleCallback' in window;
    const id = hasIdle ? window.requestIdleCallback(go) : window.setTimeout(go, 1500);
    return () => {
      cancelled = true;
      if (hasIdle) window.cancelIdleCallback(id); else window.clearTimeout(id);
    };
  }, [moreUrl, moreRev]);
  // Resolves true once the full list is in place (or there is nothing to load).
  const ensureMore = (): Promise<boolean> => {
    if (!moreUrl || !moreKey || rest) return Promise.resolve(true);
    const key = moreKey;
    return loadMore(moreUrl, moreRev).then(d => {
      const rows = d.state === 'ok' ? d.rows : d.state === 'mismatch' ? d.latestRows : null;
      if (moreKeyRef.current !== key) return false;
      if (!rows) return loadedKeyRef.current === key;
      setLoaded({ key, rows });
      return true;
    });
  };
  const inlineKeys = useMemo(() => new Set(inlineReviews.map(getReviewKey)), [inlineReviews]);
  const reviews = useMemo(() => (rest ? [...inlineReviews, ...rest.filter(r => !inlineKeys.has(getReviewKey(r)))] : inlineReviews), [inlineReviews, inlineKeys, rest]);
  const totalCount = more ? Math.max(more.totalCount, reviews.length) : reviews.length;

  const sortedReviews = useMemo(() => {
    if (sortMode === 'date') {
      return [...reviews].sort((a, b) => {
        const da = a.publishDate ? new Date(a.publishDate).getTime() : 0;
        const db = b.publishDate ? new Date(b.publishDate).getTime() : 0;
        return db - da;
      });
    }
    if (sortMode === 'city') {
      // Most recent city first; reviews within a city keep score order.
      const latest = new Map<string, string>();
      for (const r of reviews) {
        const k = r.stopLabel || '';
        if ((r.publishDate || '') > (latest.get(k) || '')) latest.set(k, r.publishDate || '');
      }
      return [...reviews].sort((a, b) => (latest.get(b.stopLabel || '') || '').localeCompare(latest.get(a.stopLabel || '') || ''));
    }
    return reviews; // already sorted by score from engine
  }, [reviews, sortMode]);
  const hasStops = more ? more.hasStops : reviews.some(r => r.stopLabel);
  // Same rule as the per-row chips: no tiered review, no key.
  const hasTierChips = showTiers && (more ? more.hasTierChips : reviews.some(r => r.tier));

  const shouldCollapse = totalCount > initialCount;
  const displayedReviews = shouldCollapse && !isExpanded
    ? sortedReviews.slice(0, initialCount)
    : sortedReviews;
  const hiddenCount = totalCount - initialCount;

  return (
    <div id={listId} className="space-y-2" role="feed" aria-label="Critic reviews" data-testid="reviews-list">
      {/* Without JavaScript there is no "more" button, so show quotes whole. */}
      <noscript hidden dangerouslySetInnerHTML={{ __html: '<style>[data-testid="review-quote"]{display:block!important;-webkit-line-clamp:unset!important;overflow:visible!important;-webkit-mask-image:none!important;mask-image:none!important}</style>' }} />
      {totalCount > 3 && (
        <div className="flex items-center gap-3 text-xs text-fg-muted -mt-3 -mb-2 sm:mt-0 sm:mb-1">
          {/* Phones: the 44px tap targets keep their size; the negative margins stop
              their empty top and bottom showing as a gap (owner 2026-12-08). */}
          <span>Sort:</span>
          <button
            onClick={() => { void ensureMore(); setSortMode('score'); }}
            className={`font-medium transition-colors ${sortMode === 'score' ? 'text-white' : 'text-fg-muted hover:text-gray-300'}`}
          >
            By Score
          </button>
          <button
            onClick={() => { void ensureMore(); setSortMode('date'); }}
            className={`font-medium transition-colors ${sortMode === 'date' ? 'text-white' : 'text-fg-muted hover:text-gray-300'}`}
          >
            By Date
          </button>
          {hasStops && (
            <button
              onClick={() => { void ensureMore(); setSortMode('city'); }}
              className={`font-medium transition-colors ${sortMode === 'city' ? 'text-white' : 'text-fg-muted hover:text-gray-300'}`}
            >
              By City
            </button>
          )}
        </div>
      )}
      {displayedReviews.map((review, i) => (
        <Fragment key={getReviewKey(review)}>
          {sortMode === 'city' && review.stopLabel !== displayedReviews[i - 1]?.stopLabel && (
            <h3 className={`text-[11px] font-bold uppercase tracking-[0.12em] text-gray-400 ${i > 0 ? 'pt-3' : ''}`}>
              {review.stopLabel || 'Other'}
            </h3>
          )}
          <ReviewCard
            review={review}
            isLast={false}
            category={category}
            hideStop={sortMode === 'city'}
            showTiers={showTiers}
          />
        </Fragment>
      ))}

      {shouldCollapse && (
        <button
          onClick={() => {
            if (isExpanded) { setIsExpanded(false); return; }
            if (!shouldStartMoreLoad(moreState)) return;
            setMoreState('loading');
            ensureMore().then(ok => {
              // Props changed mid-flight: the reset effect owns the state now, so a late answer must not touch it.
              if (moreKeyRef.current !== moreKey) return;
              setMoreState(ok ? 'idle' : 'error');
              if (ok) setIsExpanded(true);
            });
          }}
          aria-busy={moreState === 'loading'}
          className="w-full py-3 px-4 mt-2 flex items-center justify-center gap-2 text-sm font-medium text-brand hover:text-brand-hover bg-surface-overlay/50 hover:bg-surface-overlay rounded-lg transition-all border border-white/5 hover:border-white/10"
          aria-expanded={isExpanded}
          aria-controls={listId}
        >
          {moreButtonLabel(moreState, isExpanded, hiddenCount)}
          {isExpanded ? <ChevronUpIcon className="w-4 h-4" /> : moreState === 'idle' ? <ChevronDownIcon className="w-4 h-4" /> : null}
        </button>
      )}
      {hasTierChips && (
        // The one tier key: the whole scale at once, so the bars are learned
        // from one line, and its label links to the methodology (BRO-4905).
        // Sits under the last review (owner 2026-12-08: "move the tier row
        // weights to the bottom of the card").
        <div className="flex items-start gap-1.5 sm:gap-3 text-[11px] text-fg-muted pt-1" data-testid="tier-scale">
          <Link href="/methodology#critic-score" className="tap-compact leading-[18px] whitespace-nowrap hover:text-brand transition-colors max-[399px]:sr-only max-[399px]:focus-visible:not-sr-only" aria-label="Weighted by outlet tier. How we weight critics">
            <span className="hidden sm:inline">Weighted by outlet tier · </span>Counts
          </Link>
          {/* One row on phones (4 chips wrapped to two rows at 390px): tighter gaps, no wrap. */}
          <ul className="flex flex-nowrap items-center gap-x-1.5 sm:gap-x-3 min-w-0 whitespace-nowrap" aria-label="How much each tier counts">
            {TIER_LIST.map(t => (
              <li key={t} className="inline-flex items-center gap-[3px] sm:gap-1.5 text-[10px] sm:text-[11px]">
                <span aria-hidden="true" className={`${TIER_CHIP_BOX_TIGHT} border-white/[0.12] ${tierChipTextClass(t)}`}>
                  T{t}<TierBars tier={t} />
                </span>
                <span className="tabular-nums text-gray-400"><span className="sr-only">Tier {t}: </span>{tierPercent(t)}%</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
