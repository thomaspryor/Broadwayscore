'use client';

import { memo } from 'react';
import type { ReactNode } from 'react';
import type { MouseEvent, KeyboardEvent } from 'react';
import Link from 'next/link';
import { getOptimizedImageUrl } from '@/lib/images';
import ShowImage from '@/components/ShowImage';
import { getScoreTier, getScoreColorClass, ScoreBadge, MustSeeCrown, StatusBadge, FormatPill, GenrePill, ProductionPill, AudienceChip, CategoryBadge, OffOffBroadwayPill } from '@/components/show-cards';
import type { ScoreTier } from '@/components/show-cards';
import { isNonTheatricalGenre } from '@/lib/genre';
import { hasEnoughReviews } from '@/config/score-buckets';
import { scoreDisplayArg } from '@/config/scoring';
import { getRunAgeLabel, getRunLength, formatOpeningDate, getDurationSuffix, formatShowDate } from '@/lib/date-utils';
import { formatClosingLabel } from '@/lib/closing-label';
import { shortCity } from '@/lib/tour-schedule';
import { getMarketLabel, isLondonMarket, getTierMarket, isUkTour } from '@/lib/market-utils';
import { isOperaShow, getOperaHouseSuffix, getOperaMarketLabel } from '@/lib/show-market';
import { showsMarketBadge } from '../../../scripts/lib/market-badge';
import ShowPageBookmark from '@/components/user/ShowPageBookmark';
import AfterHydration from '@/components/user/AfterHydration';
import HoverRateStars from '@/components/user/HoverRateStars';
import { sortTicketLinks } from '@/lib/ticket-utils';
import { buildAffiliateUrl, trackTicketClick } from '@/lib/affiliate-utils';
import type { ShowCardShow, ScoreModeParam } from './types';
import PosterPlaceholder from './PosterPlaceholder';

export interface ShowListCardProps {
  show: ShowCardShow;
  index: number;
  /** First card's image gets fetchPriority=high. Set it where the list is the page's first content (no featured row or hero above it). */
  priorityFirstImage?: boolean;
  scoreMode: ScoreModeParam;
  hideStatus?: boolean;
  /** 'default' for homepage/market pages, 'compact' for browse lists */
  variant?: 'default' | 'compact';
  /** When provided, shows a rank badge outside the card link */
  rank?: number;
  /** Show performance count instead of duration (browse pages) */
  showPerformances?: boolean;
  /** Show "N reviews" under the critic score (browse pages): a 91 from 4
   *  reviews and a 91 from 40 should not read the same. */
  showReviewCount?: boolean;
  /** Show category badge (e.g. "Off-Bway") — use on pages that mix categories */
  showCategoryBadge?: boolean;
  /** Show format pill (Musical/Play) — defaults to true */
  showFormatPill?: boolean;
  /** Show closed-show info when mixing open/closed statuses (browse) */
  isMixedStatus?: boolean;
  /** Show ticket CTA below the card */
  showTicketLink?: boolean;
  /** Override the default /show/[slug] href (used by opera pages for clean URLs) */
  overrideHref?: string;
  /** Show the venue under the title. Lists set it only for rows that share a title with another row (BRO-4309). */
  showVenue?: boolean;
  /** Replaces the right-hand score column (both variants). Pages whose number is not a Critic Score (admin forecasts) pass their own labelled box; upcoming lists pass a DateTile (BRO-9611). */
  scoreSlot?: ReactNode;
  /** Replaces the date line under the title (an inline span in the compact variant). */
  metaSlot?: ReactNode;
  /** Compact variant, upcoming lists: the heading above this row, or the date
   *  tile in its score column, already names the day, so the date line shows
   *  the theater instead (BRO-9579, BRO-9611). */
  openingDayInHeading?: boolean;
  /** Default variant: a strip under the show, inside the same card, for what a page adds (why it was picked, extra buttons). It sits outside the link, so it can hold buttons (BRO-10298). */
  footer?: ReactNode;
  /** Leaves the bookmark off the picture, for a card whose footer has its own To See button. */
  hideBookmark?: boolean;
}

function RankBadge({ rank }: { rank: number }) {
  const isTop3 = rank <= 3;
  return (
    <div className={`w-8 h-8 rounded-full flex items-center justify-center font-bold text-sm flex-shrink-0 ${
      isTop3 ? 'bg-accent-gold text-gray-900' : 'bg-surface-overlay text-gray-400 border border-white/10'
    }`}>
      {rank}
    </div>
  );
}

// getMarketLabel imported from @/lib/venue-classification

const ShowListCard = memo(function ShowListCard({
  show,
  index,
  priorityFirstImage = false,
  scoreMode,
  hideStatus = false,
  variant = 'default',
  rank,
  showPerformances = false,
  showReviewCount = false,
  showCategoryBadge = false,
  showFormatPill = true,
  isMixedStatus = false,
  showTicketLink = false,
  overrideHref,
  showVenue = false,
  scoreSlot,
  metaSlot,
  openingDayInHeading = false,
  footer,
  hideBookmark = false,
}: ShowListCardProps) {
  const isRevival = show.isRevival === true;
  const category = show.category ?? 'broadway';
  // Tier market (Gold cutoff): AU regional reads 'regional-au'. Review-count gates keep `category`.
  const tierMarket = getTierMarket(show) ?? 'broadway';
  const isCompact = variant === 'compact';

  // Ticket link for CTA (sorted, first link = highest priority affiliate)
  const sortedLinks = show.ticketLinks ? sortTicketLinks(show.ticketLinks) : [];
  const primaryTicket = sortedLinks[0];
  const canShowTicket = showTicketLink && primaryTicket && (show.status === 'open' || show.status === 'previews');
  const isOpera = isOperaShow(show);
  const marketLabel = isOpera ? getOperaMarketLabel(show) : getMarketLabel(category, show.venue);
  const durationSuffix = isOpera ? getOperaHouseSuffix(show) : getDurationSuffix(category, show.venue, show.hubProduction);
  const cardHref = overrideHref ?? `/show/${show.slug}`;

  // Score computation
  let score: number | null | undefined;
  let tier: ScoreTier | null = null;
  let audienceGrade = show.audienceGrade;

  const criticScore = show.criticScore?.score;
  const criticTier = getScoreTier(criticScore, tierMarket);
  const reviewCount = show.criticScore?.reviewCount ?? 0;
  const t1t2 = (show.criticScore?.tier1Count ?? 0) + (show.criticScore?.tier2Count ?? 0);
  // A score below the market's review gate is "Not Yet Rated" in critics mode, so the audience
  // view's small Critics chip must not show it either (BRO-9209).
  const criticRated = criticScore != null && hasEnoughReviews(reviewCount, category, t1t2, scoreDisplayArg(show));

  if (scoreMode === 'audience') {
    if (show.audienceCombinedScore != null && show.status !== 'previews') {
      score = show.audienceCombinedScore;
      audienceGrade = show.audienceGrade;
      if (audienceGrade) {
        tier = { label: audienceGrade.grade, color: audienceGrade.color, tooltip: audienceGrade.tooltip, glow: false };
      }
    }
  } else {
    score = criticScore;
    tier = hasEnoughReviews(reviewCount, category, t1t2, scoreDisplayArg(show)) ? getScoreTier(score, tierMarket) : null;
    audienceGrade = show.audienceGrade;
  }

  const isOpen = show.status === 'open' || show.status === 'previews' || show.status === 'upcoming';
  const badgeSize = isCompact ? 'md' as const : 'lg' as const;

  // --- Ticket CTA: inline text on sm+, a small .btn-primary button on phones (BRO-3604) ---
  // Rendered inside the card's <Link> — uses span+onClick+stopPropagation
  // since nested <a> tags are invalid HTML.
  //
  // Click handling goes through the same buildAffiliateUrl()/trackTicketClick()
  // helpers every other ticket surface uses (TicketLink.tsx, LotteryRushCard,
  // etc). It used to hand-roll its own sendBeacon call with distinct_id
  // hardcoded to the literal string 'browse-click' and is_affiliate hardcoded
  // to true while opening the raw (non-affiliate-wrapped) URL — every browse
  // card ticket click was both mis-attributed in PostHog AND never reached
  // Impact/Partnerize, so it earned no affiliate revenue despite claiming
  // is_affiliate: true.
  const openAndTrackPrimaryTicket = () => {
    if (!primaryTicket) return;
    // distinctId → Impact subId1 (see affiliate-utils.ts's AffiliateTracking
    // doc comment) — without it, analyze-ab-test.js can't join a browse-card
    // conversion back to this PostHog click, same gap TicketLink.tsx avoids
    // by threading distinctId through buildAffiliateUrl.
    const distinctId = window.posthog?.get_distinct_id?.();
    const { url: affiliateUrl, isAffiliate } = buildAffiliateUrl(primaryTicket.url, primaryTicket.platform, 'browse', { distinctId });
    trackTicketClick({
      showId: show.id, showName: show.title, platform: primaryTicket.platform,
      pageType: 'browse', showStatus: show.status, isAffiliate, linkPosition: 0,
    });
    window.open(affiliateUrl, '_blank', 'noopener');
  };
  const ticketHandlers = {
    role: 'link',
    tabIndex: 0,
    onClick: (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      openAndTrackPrimaryTicket();
    },
    onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); openAndTrackPrimaryTicket(); } },
  };
  const ticketLabel = canShowTicket && primaryTicket.priceFrom
    ? `From ${isLondonMarket(category) ? '£' : '$'}${primaryTicket.priceFrom} ↗`
    : 'Tickets ↗';
  const ticketCta = canShowTicket ? (
    <span
      {...ticketHandlers}
      className="hidden sm:inline-flex items-center gap-1 text-amber-400/80 hover:text-amber-300 cursor-pointer text-xs font-medium"
    >
      · {ticketLabel}
    </span>
  ) : null;
  // min-h-[32px] overrides the 48px mobile .btn floor in globals.css: the owner asked
  // for a small button, and a mis-tap lands on the card's own show-page link.
  const ticketCtaMobile = canShowTicket ? (
    <span
      {...ticketHandlers}
      data-testid="ticket-cta-mobile"
      className="sm:hidden btn-primary mt-2 min-h-[32px] px-3 py-1 text-xs cursor-pointer"
    >
      {ticketLabel}
    </span>
  ) : null;

  // --- National tour: where it plays now and next (BRO-4601) ---
  const tourNow = show.tourNowNext?.now;
  const tourNext = show.tourNowNext?.next;
  const shortDate = (d: string) => formatShowDate(d, { month: 'short', day: 'numeric' });
  const tourLine = show.status === 'open' && (tourNow || tourNext) ? (
    <p className="mt-1 text-xs text-gray-400 line-clamp-2 break-words" data-testid="tour-now-next">
      {tourNow && <>Now in <span className="text-white">{shortCity(tourNow.city)}</span><span className="hidden sm:inline"> through {shortDate(tourNow.end)}</span></>}
      {tourNow && tourNext && ' · '}
      {tourNext && <>Next: {shortCity(tourNext.city)}, {shortDate(tourNext.start)}</>}
    </p>
  ) : null;

  // --- Info section content differs between default and compact ---
  const infoContent = isCompact ? (
    // Compact variant (Browse): different date formatting, performances support
    <div className="flex-1 min-w-0">
      <h2 className="font-bold text-lg text-white group-hover:text-brand transition-colors line-clamp-2 break-words hyphens-auto">
        {show.title}
      </h2>
      {showVenue && show.venue && (
        <p className="mt-0.5 text-xs text-gray-400 truncate" data-testid="show-venue">{show.venue}</p>
      )}
      <div className="flex flex-wrap items-center gap-1.5 mt-1">
        {showFormatPill && (isNonTheatricalGenre(show.genre)
          ? <GenrePill genre={show.genre} />
          : <FormatPill type={show.type} />)}
        {showCategoryBadge && <CategoryBadge category={category} isOpera={isOpera} ukTour={isUkTour(show)} />}
        {isRevival && <ProductionPill isRevival={true} />}
        {show.offOffBroadway && <OffOffBroadwayPill />}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 mt-1 text-xs text-fg-muted empty:hidden">
        {metaSlot ? metaSlot : showPerformances && show.performances ? (
          <span className="text-emerald-400">{show.performances.toLocaleString()} performances</span>
        ) : (
          <>
            {show.status === 'open' && (() => {
              const duration = getRunAgeLabel(show.openingDate, category, undefined, durationSuffix);
              // Reads today's date: the static page can be a day behind the viewer
              // ("Just opened" -> "1 month"), so keep the server text rather than
              // fail hydration, which drops the page's first clicks (BRO-5419).
              return duration ? <span suppressHydrationWarning>{duration}</span> : null;
            })()}
            {show.status === 'open' && show.closingDate && (
              <span className="text-amber-400" suppressHydrationWarning>
                {getRunAgeLabel(show.openingDate, category, undefined, durationSuffix) && '·'} {formatClosingLabel(show, formatShowDate(show.closingDate))}
              </span>
            )}
            {(show.status === 'previews' || show.status === 'upcoming' || show.status === 'announced') && show.openingDate && (
              openingDayInHeading
                // The row already shows its date (heading or date tile); no theatre name either (owner, BRO-9611).
                ? null
                : (
                  <span className="text-purple-400">
                    Opens {formatShowDate(show.openingDate)}
                  </span>
                )
            )}
            {(show.status === 'announced' || show.status === 'upcoming' || show.status === 'previews') && !show.openingDate && (
              openingDayInHeading
                // The date is shown elsewhere on the row (the date tile).
                ? null
                : (
                  <span className="text-blue-400">
                    {show.previewsStartDate
                      ? `Previews ${formatShowDate(show.previewsStartDate)}`
                      : show.status === 'announced' ? 'Announced, dates TBA' : null}
                  </span>
                )
            )}
          </>
        )}
        {isMixedStatus && !isOpen && show.status !== 'announced' && (
          <span className="text-orange-400">
            {(() => {
              if (!show.closingDate) return 'Closed';
              const when = formatShowDate(show.closingDate, { month: 'short', year: 'numeric' });
              const runLen = getRunLength(show.openingDate, show.closingDate, 'short');
              return runLen ? `Closed ${when}, after ${runLen}` : `Closed ${when}`;
            })()}
          </span>
        )}
        {ticketCta}
      </div>
      {ticketCtaMobile}
      {tourLine}
    </div>
  ) : (
    // Default variant (Home, OB, WE): formatOpeningDate style
    <div className="flex-1 min-w-0">
      {showCategoryBadge && category === 'off-broadway' && !show.offOffBroadway && showsMarketBadge(category, isOpera) && (
        <span className="inline-block mb-1 px-1.5 py-0.5 text-xs font-semibold text-purple-300 bg-purple-500/15 border border-purple-500/20 rounded whitespace-nowrap">Off-Broadway</span>
      )}
      <h3 className="font-bold text-white text-[15px] leading-snug sm:text-lg sm:leading-normal group-hover:text-brand transition-colors line-clamp-2 break-words">
        {show.title}
      </h3>
      {showVenue && show.venue && (
        <p className="mt-0.5 text-xs text-gray-400 truncate" data-testid="show-venue">{show.venue}</p>
      )}
      <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
        {isNonTheatricalGenre(show.genre)
          ? <GenrePill genre={show.genre} />
          : <FormatPill type={show.type} />}
        {/* Phones: "Original" is the default and its pill pushed the row to two
            lines in a ~115px column, doubling the card height (owner, 2026-11-14).
            Revival still shows; Browse already works this way. */}
        {isRevival ? <ProductionPill isRevival={true} /> : <span className="hidden sm:inline-flex"><ProductionPill isRevival={false} /></span>}
        {show.offOffBroadway && <OffOffBroadwayPill />}
        {show.isOffWestEnd && <CategoryBadge category="off-west-end" isOpera={isOpera} />}
        {!hideStatus && <StatusBadge status={show.status} />}
      </div>
      {metaSlot ?? <p className="text-xs sm:text-sm text-gray-400 mt-1.5 sm:mt-2.5 sm:truncate">
        {show.status === 'previews' || show.status === 'upcoming' ? (
          // Show BOTH dates when we have both — a previews start is real,
          // useful information, not a lesser substitute for opening night.
          // Guarding on presence also stops the "Opens Jan 1970" that an
          // unguarded formatOpeningDate(null) printed for every dateless
          // upcoming show, here and on the homepage (owner, 2026-08-13).
          <>
            {show.previewsStartDate && <>Previews {formatOpeningDate(show.previewsStartDate)}</>}
            {show.previewsStartDate && show.openingDate && ' · '}
            {show.openingDate && <>Opens {formatOpeningDate(show.openingDate)}</>}
            {!show.previewsStartDate && !show.openingDate && 'TBA'}
          </>
        ) : show.status === 'announced' ? (
          // Plain "TBA" in the date slot, not a sentence. An announced show with
          // no dates still belongs in its category list; it just has nothing to
          // print where a date goes (owner, 2026-08-13).
          <span className="text-blue-400">
            {show.openingDate ? <>Opens {formatOpeningDate(show.openingDate)}</>
              : show.previewsStartDate ? <>Previews {formatOpeningDate(show.previewsStartDate)}</>
              : 'TBA'}
          </span>
        ) : show.status === 'closed' ? (
          <span className="text-orange-400">{(() => {
            if (!show.closingDate) return 'Closed';
            const when = formatOpeningDate(show.closingDate);
            const runLen = getRunLength(show.openingDate, show.closingDate, 'short');
            return runLen ? `Closed ${when}, after ${runLen}` : `Closed ${when}`;
          })()}</span>
        ) : (
          <>
            {(() => {
              const duration = getRunAgeLabel(show.openingDate, category, undefined, durationSuffix);
              // Today-relative text: keep the server copy on hydration (BRO-5419).
              return duration ? <span suppressHydrationWarning>{duration}</span> : null;
            })()}
            {show.closingDate && (
              // No whitespace-nowrap here: labels like "6 months on Broadway" or
              // "Extended through May 2027 (4th extension)" are wider than the
              // ~117px phone column and ran under the score (BRO-7469). The
              // nbsp keeps the dot on the first line.
              <span className="text-amber-400" suppressHydrationWarning>{getRunAgeLabel(show.openingDate, category, undefined, durationSuffix) ? '\u00a0· ' : ''}{formatClosingLabel(show, formatOpeningDate(show.closingDate))}</span>
            )}
          </>
        )}
      </p>}
    </div>
  );

  // --- Score section ---
  const scoreSection = scoreSlot ?? (
    <div className={`flex-shrink-0 flex flex-col items-center ${isCompact ? 'gap-1.5' : 'justify-center gap-1.5'} w-20 sm:w-24 ${isCompact ? '' : 'overflow-visible'}`}>
      {scoreMode === 'audience' ? (
        audienceGrade ? (
          <>
            <span
              className="text-xs font-semibold whitespace-nowrap"
              style={{ color: audienceGrade.color }}
              title={audienceGrade.tooltip}
            >
              {audienceGrade.label}
            </span>
            {isCompact ? (
              // Compact audience badge
              <div
                className={`w-12 h-12 sm:w-14 sm:h-14 rounded-xl flex items-center justify-center font-bold text-xl sm:text-2xl${audienceGrade.grade === 'A+' ? ' audience-top-grade' : ''}`}
                style={audienceGrade.grade === 'A+' ? undefined : { backgroundColor: audienceGrade.color, color: audienceGrade.textColor }}
                title={audienceGrade.tooltip}
              >
                {audienceGrade.grade}
              </div>
            ) : (
              // Default audience badge (larger, with glow + A+ special class)
              <>
                <div
                  className={`score-badge w-16 h-16 sm:w-20 sm:h-20 text-2xl sm:text-3xl rounded-xl font-bold${audienceGrade.grade === 'A+' ? ' audience-top-grade' : ''}`}
                  style={audienceGrade.grade === 'A+' ? {} : {
                    backgroundColor: audienceGrade.color,
                    color: audienceGrade.textColor,
                    boxShadow: `0 2px 8px ${audienceGrade.color}4d`,
                  }}
                  title={audienceGrade.tooltip}
                >
                  {audienceGrade.grade}
                </div>
                {criticRated && criticScore != null && (
                  <div
                    className="flex items-center gap-1 px-1.5 py-0.5 rounded-full text-xs font-semibold tracking-tight mt-1"
                    style={{ backgroundColor: `${criticTier?.color ?? '#6b7280'}20`, color: criticTier?.color ?? '#6b7280' }}
                    title={criticTier?.tooltip}
                  >
                    <span className="opacity-60">Critics</span>
                    <span>{Math.round(criticScore)}</span>
                  </div>
                )}
              </>
            )}
          </>
        ) : isCompact ? (
          // Compact no-data state
          <>
            <span className="text-xs font-semibold text-fg-muted whitespace-nowrap">
              No Data
            </span>
            <div className="w-12 h-12 sm:w-14 sm:h-14 rounded-xl flex items-center justify-center font-bold text-lg bg-surface-overlay text-fg-muted border border-white/10">
              --
            </div>
          </>
        ) : show.status === 'previews' || show.status === 'upcoming' ? (
          <div className="score-badge w-16 h-16 sm:w-20 sm:h-20 text-sm rounded-xl score-none font-bold text-gray-400">
            TBD
          </div>
        ) : null
      ) : (
        // Critics mode
        <>
          {show.status === 'previews' || show.status === 'upcoming' || !hasEnoughReviews(reviewCount, category, t1t2, scoreDisplayArg(show)) ? (
            <span className="text-xs font-semibold whitespace-nowrap text-fg-muted">
              Not Yet Rated
            </span>
          ) : tier ? (
            <span
              className="text-xs font-semibold whitespace-nowrap"
              style={{ color: tier.color }}
              title={tier.tooltip}
            >
              {tier.label}
            </span>
          ) : null}
          <ScoreBadge
            score={score}
            size={badgeSize}
            reviewCount={reviewCount}
            status={show.status}
            showCrown
            category={tierMarket}
            tier1And2Count={t1t2}
            isCuratedHistorical={scoreDisplayArg(show)}
          />
          {showReviewCount && reviewCount > 0 && (
            <span className="text-xs text-gray-400 whitespace-nowrap" data-testid="card-review-count">
              {reviewCount} review{reviewCount > 1 ? 's' : ''}
            </span>
          )}
          {audienceGrade && (
            <div className={isCompact ? 'mt-0.5' : 'mt-1'}>
              <AudienceChip grade={audienceGrade} />
            </div>
          )}
        </>
      )}
    </div>
  );

  // --- Thumbnail ---
  // One size for BOTH variants (owner, 2026-07-14): compact's smaller 80px thumb
  // read as a different card next to the homepage AND was narrower than the
  // hover-rate star strip. Upcoming shows keep poster-first source ordering only.
  const isUpcoming = show.status === 'previews' || show.status === 'upcoming';
  const preferPoster = isCompact && isUpcoming;
  // Default variant on phones: the thumb fills the card's height instead of
  // sitting as a small square in a taller card (owner, 2026-11-14).
  const thumbnailSize = isCompact ? 'w-24 h-24 sm:w-28 sm:h-28' : 'w-24 min-h-24 self-stretch sm:w-28 sm:h-28 sm:min-h-0 sm:self-auto';

  const thumbnail = (
    <div className={`relative flex-shrink-0 ${thumbnailSize} rounded-lg overflow-hidden bg-surface-overlay`}>
      <AfterHydration>
        {!hideBookmark && <ShowPageBookmark showId={show.id} size="sm" />}
        <HoverRateStars showId={show.id} show={show} showHref={cardHref} />
      </AfterHydration>
      <ShowImage
        sources={preferPoster ? [
          show.images?.poster ? getOptimizedImageUrl(show.images.poster, 'thumbnail') : null,
          show.images?.thumbnail ? getOptimizedImageUrl(show.images.thumbnail, 'thumbnail') : null,
          show.images?.hero ? getOptimizedImageUrl(show.images.hero, 'thumbnail') : null,
        ] : [
          show.images?.thumbnail ? getOptimizedImageUrl(show.images.thumbnail, 'thumbnail') : null,
          show.images?.poster ? getOptimizedImageUrl(show.images.poster, 'thumbnail') : null,
          show.images?.hero ? getOptimizedImageUrl(show.images.hero, 'thumbnail') : null,
        ]}
        alt={`${show.title} ${marketLabel} ${show.type}`}
        // High priority only where the caller says the list is the first
        // content: on home and the market pages a featured row above it holds
        // the LCP image, and a second high-priority image slowed that one.
        priority={priorityFirstImage && index === 0}
        loading={index < 2 ? 'eager' : 'lazy'}
        width={112}
        height={112}
        decoding="async"
        sizes="(min-width: 640px) 112px, 96px"
        // Absolute so the image never sets the row height: a portrait thumb
        // (96x144) in flow made phone cards ~178px when the text needed ~110
        // (BRO-7469 review). The wrapper's size or self-stretch decides it.
        className={`absolute inset-0 w-full h-full object-cover group-hover:scale-105 transition-transform duration-300${isCompact ? '' : ' will-change-transform'}`}
        fallback={
          <PosterPlaceholder className="absolute inset-0" />
        }
      />
    </div>
  );

  // --- Review year note (between info and score, desktop only) ---
  const reviewYearNote = show.reviewYearNote && scoreMode === 'critics' ? (
    <span className="hidden sm:flex flex-shrink-0 text-xs text-gray-400 leading-tight text-right max-w-[4.5rem] self-center">
      {show.reviewYearNote}
    </span>
  ) : null;



  // --- Assemble card ---
  if (isCompact && rank != null) {
    // Browse variant with rank badge: rank outside the link
    return (
      <div className="flex items-center gap-3">
        <div className="hidden sm:block">
          <RankBadge rank={rank} />
        </div>
        <Link
          href={cardHref}
          className="card p-3 sm:p-4 flex items-center gap-3 sm:gap-4 hover:bg-surface-raised/80 transition-colors group flex-1 min-w-0"
        >
          {thumbnail}
          {infoContent}
          {reviewYearNote}
          {scoreSection}
        </Link>
      </div>
    );
  }

  if (isCompact) {
    // Browse variant without rank
    return (
      <Link
        href={cardHref}
        className="card p-3 sm:p-4 flex items-center gap-3 sm:gap-4 hover:bg-surface-raised/80 transition-colors group min-w-0"
      >
        {thumbnail}
        {infoContent}
        {reviewYearNote}
        {scoreSection}
      </Link>
    );
  }

  if (footer) {
    return (
      <div role="listitem" data-testid="show-card" className="card-interactive animate-in" style={{ animationDelay: `${index * 30}ms` }}>
        <Link href={cardHref} prefetch={false} className="group flex items-center gap-3 px-3 sm:gap-4 sm:px-5 pt-3 pb-2 rounded-t-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand">
          {thumbnail}
          {infoContent}
          {reviewYearNote}
          {scoreSection}
        </Link>
        <div className="px-3 sm:px-5 pb-3">{footer}</div>
      </div>
    );
  }

  // Default variant (Home, OB, WE)
  return (
    <Link
      href={cardHref}
      prefetch={false}
      role="listitem"
      data-testid="show-card"
      className="group card-interactive flex items-center gap-3 px-3 sm:gap-4 sm:px-5 py-3 animate-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
      style={{ animationDelay: `${index * 30}ms` }}
    >
      {thumbnail}
      {infoContent}
      {reviewYearNote}
      {scoreSection}
    </Link>
  );
});

export default ShowListCard;
