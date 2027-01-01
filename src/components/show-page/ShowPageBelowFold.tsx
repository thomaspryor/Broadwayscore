'use client';

import { useEffect, useState } from 'react';
import { LazyChunkBoundary } from '@/components/ui/LazyChunk';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { featureFlags } from '@/config/feature-flags';
import { dependsOnDate, hasLocalDateArrived } from '@/lib/show-rateability';
import { getMarketLabel, isUkTour, isUsRegionalShow } from '@/lib/market-utils';
import { getBroadwayDuration, getRunLength } from '@/lib/date-utils';
import { formatShowDate as formatDate, formatOpeningNight } from '@/lib/show-date-line';
import { hasEnoughReviews } from '@/config/score-buckets';
import { showStatusLabel } from '@/lib/show-status-label';
import { hasEnoughAudienceReviews } from '@/lib/audience-grade-utils';
import VideoReviewsShelf from '@/components/VideoReviewsShelf';
import AudienceBuzzCard from '@/components/AudienceBuzzCard';
import AwardsCard from '@/components/AwardsCard';
import BoxOfficeStats from '@/components/BoxOfficeStats';
import type { BoxOfficeV2Card, BoxOfficeFactsCard } from '@/lib/box-office-v2-display';
import BizBuzzCard from '@/components/BizBuzzCard';
import WhereItRanks from '@/components/show-page/WhereItRanks';
import ShowtimesCard from '@/components/ShowtimesCard';
import ShowFAQSection, { type ShowFAQ } from '@/components/show-page/ShowFAQSection';
import TheaterScorecardCard from '@/components/TheaterScorecardCard';
import SeatingGuidanceCard from '@/components/SeatingGuidanceCard';
import LotteryRushCard from '@/components/LotteryRushCard';
import CastUpdatesCard from '@/components/CastUpdatesCard';
import CastSection from '@/components/CastSection';
import MiniShowCard from '@/components/show-cards/MiniShowCard';
import type { ShowCardShow } from '@/components/show-cards/types';
import type { AwardsSummary } from '@/lib/data-awards';
import RelatedShows from '@/components/RelatedShows';
import type { AudienceMarket } from '@/config/audience-sources';
import type {
  ComputedShowWithReviews,
  ShowAwards,
  ShowGrosses,
  ShowSchedule,
  ShowCastFile,
  Theater,
  ShowLotteryRush,
  ShowCastChanges,
  ShowCommercial,
  RecoupmentTrend,
  AudienceBuzzData,
  ClosingOutlook,
} from '@/lib/data-types';
import type { VideoReview } from '@/lib/data-video-reviews';
import type { TicketLinkData } from '@/lib/ticket-utils';
import type { ShowRanks } from '@/lib/data-show-ranks';
import type { BoxOfficeHistoryStats } from '@/lib/data-grosses-history';
import type { ShowTonyInfo } from '@/lib/data-tony-noms';
import type { TodayTixShowtimeData } from '@/lib/data-showtimes';
import ScrollRow from '@/components/ScrollRow';
import { getOperaHouseSuffix } from '@/lib/show-market';
import ShowTimeline from './ShowTimeline';
import type { TimelineRow } from '@/lib/show-timeline';
import { getClosingExtensionCount, ordinal } from '@/lib/closing-label';
import { isPreOpeningStatus } from '@/lib/pre-opening';
import type { TakeView } from '@/lib/show-takes-view';

// BRO-5007: unreleased. A separate chunk, fetched only when the card renders,
// so the held feature's code and copy stay out of every show page's bundle.
// Flag-off builds drop the import entirely (HELD_BOX_OFFICE_BUILD, next.config.js).
const BoxOfficeScorecard = process.env.HELD_BOX_OFFICE_BUILD === 'true'
  ? dynamic(() => import('@/components/BoxOfficeScorecard'))
  : () => null;

export interface ShowPageBelowFoldProps {
  // Narrowed to drop criticScore.reviews — this chunk (and WhereItRanks, which it
  // renders) only reads criticScore.{score,reviewCount,tier1Count,tier2Count}.
  // ReviewsList is the only consumer of the show's own review objects; passing
  // them here too tripled that array's serialized size in the RSC payload
  // (measured 117 review objects inlined on /show/hamilton for 39 real reviews).
  // Card #962, sibling of the #419 Theater Pick<> fix.
  show: ComputedShowWithReviews<never>;
  videoReviews: VideoReview[];
  audienceBuzz: AudienceBuzzData | undefined;
  audienceShowScoreUrl: string | undefined;
  audiencePlatformUrls: Record<string, string>;
  awards: ShowAwards | null;
  /** Server-resolved awards numbers (getAwardsSummary); null when awards is. */
  awardsSummary: AwardsSummary | null;
  tonyNamesByCategory: Record<string, string[]> | null;
  grosses: ShowGrosses | null;
  weekEnding: string | null;
  boxOfficeHistory: BoxOfficeHistoryStats | null;
  commercial: ShowCommercial | undefined;
  /** Box Office Scorecard v3 (BRO-5007, unreleased): null unless commercial && boxOfficeV2. */
  boxOfficeFacts: BoxOfficeFactsCard | null;
  /** The Profitability Scorecard's v3 break-even section (unreleased): null unless commercial && boxOfficeV2. */
  breakEvenCard: BoxOfficeV2Card | null;
  /** BRO-7246: Closing Watch / Close to break-even line for the Profitability Scorecard. */
  closingOutlook?: ClosingOutlook | null;
  recoupmentTrend: RecoupmentTrend;
  ranks: ShowRanks | null;
  ranksByFormat: ShowRanks | null;
  /** BRO-9266: audience loved/gripes lists; null for shows that aren't open or have too little text. */
  audienceTake?: TakeView | null;
  /** The Timeline card's rows (getShowTimeline); [] keeps the dates in Quick Facts. */
  timeline: TimelineRow[];
  timelineToday: string;
  showSchedule: ShowSchedule | null;
  currentMonday: string;
  showtimeIds: TodayTixShowtimeData | undefined;
  sortedTicketLinks: TicketLinkData[];
  // Narrowed to the fields the two theater cards actually render. The full
  // Theater carries `allShows: ComputedShow[]` — every production ever staged at
  // the venue, each with its own criticScore.reviews — which this client boundary
  // would inline into the RSC payload (~135KB on /show/hamilton for the Richard
  // Rodgers' back catalogue, none of it rendered). Card #419.
  theater: Pick<Theater, 'name' | 'slug' | 'venueScores' | 'accessibility' | 'externalLinks' | 'structuredTips'> | undefined;
  lotteryRush: ShowLotteryRush | undefined;
  castChangesData: ShowCastChanges | undefined;
  castFile: ShowCastFile | null;
  castActorSlugs: Record<string, string>;
  castTonyMap: Record<string, ShowTonyInfo>;
  creativePrincipals: Array<{ name: string; role: string; link: string | null }>;
  // Card-shaped, not full ComputedShow: these cross the 'use client' boundary and
  // get serialized into the inlined RSC payload, so page.tsx runs them through
  // serializeShowForClient(). Widening these back to ComputedShow re-inlines every
  // related show's entire criticScore.reviews array (645KB on /show/hamilton, #419).
  otherProductions: ShowCardShow[];
  relatedShowsOpen: ShowCardShow[];
  relatedShowsClosed: ShowCardShow[];
  comparisons: { slug: string; otherSlug: string }[];
  venueSlug: string | null;
  /** Off-Broadway venue page slug; null when the venue didn't resolve to a page. */
  offBroadwayVenueSlug?: string | null;
  isWestEnd: boolean;
  isOffBroadway: boolean;
  isOffWestEnd: boolean;
  isOpera: boolean;
  isRegional: boolean;
  isTour?: boolean;
  isCuratedHistoricalShow: boolean | number;
  lastUpdated: string | null;
  score: number | undefined;
  /** Computed server-side by getShowFAQs() in page.tsx and passed down so the
      Q&A block can sit below Showtimes while staying 1:1 with faqSchema. */
  faqs: ShowFAQ[];
  /** "Starring X. Book by Y. Directed by Z." (BRO-7426), shown with the synopsis. */
  creditSentences?: string[];
}

function getGoogleMapsUrl(address: string): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
}

function MapPinIcon() {
  return (
    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" />
    </svg>
  );
}

export default function ShowPageBelowFold({
  show,
  videoReviews,
  audienceBuzz,
  audienceShowScoreUrl,
  audiencePlatformUrls,
  awards,
  awardsSummary,
  tonyNamesByCategory,
  grosses,
  weekEnding,
  boxOfficeHistory,
  commercial,
  boxOfficeFacts,
  breakEvenCard,
  closingOutlook = null,
  recoupmentTrend,
  ranks,
  ranksByFormat,
  audienceTake,
  timeline,
  timelineToday,
  showSchedule,
  currentMonday,
  showtimeIds,
  sortedTicketLinks,
  theater,
  lotteryRush,
  castChangesData,
  castFile,
  castActorSlugs,
  castTonyMap,
  creativePrincipals,
  otherProductions,
  relatedShowsOpen,
  relatedShowsClosed,
  comparisons,
  venueSlug,
  offBroadwayVenueSlug,
  isWestEnd,
  isOffBroadway,
  isOffWestEnd,
  isOpera,
  isRegional,
  isTour = false,
  isCuratedHistoricalShow,
  lastUpdated,
  score,
  faqs,
  creditSentences = [],
}: ShowPageBelowFoldProps) {
  // Lottery/rush card is hidden before the first preview. For upcoming and
  // announced shows that depends on today's date, so it is decided after
  // mount: deciding during render made the cached server HTML (UTC clock,
  // 24h ISR) and the client disagree on preview day, a hydration mismatch
  // (same class as BRO-77's HoverRateStars fix). Other statuses render it
  // during SSR as before. A show with no status is treated as date-dependent
  // too, so it keeps the old hide-before-previews behaviour.
  const previewsDateDependent = !!show.previewsStartDate && (!show.status || dependsOnDate(show.status));
  const [startedAfterMount, setStartedAfterMount] = useState(false);
  useEffect(() => {
    if (previewsDateDependent) setStartedAfterMount(hasLocalDateArrived(show.previewsStartDate));
  }, [previewsDateDependent, show.previewsStartDate]);
  const previewsStarted = previewsDateDependent ? startedAfterMount : true;
  // Not opened yet (BRO-7426): there is nothing to score, so the page leads with
  // what a reader can learn about the show (cast, creative team, earlier
  // productions) and drops the "data will appear later" placeholder cards for
  // audience, box office and profitability. Guard: tests/unit/pre-opening-show-page.test.ts.
  const preOpening = isPreOpeningStatus(show.status) && !isTour && !(show.criticScore?.reviewCount);
  const castAndCreative = (
    <>
      {/* Cast — OBC and current cast from IBDB. Also renders an empty-state
          placeholder for open shows with no cast data (mostly OB/WE, which
          IBDB doesn't index) so the absence is explicit rather than silent.
          castFile is null when the manifest has no entries for the show. */}
      <div id="cast" className="scroll-mt-20" />
      {featureFlags.castPages && (() => {
        const isOpen = show.status === 'open' || show.status === 'previews' || show.status === 'upcoming';
        const hasAnyCast = !!castFile && (
          castFile.openingNightCast.length > 0 ||
          (castFile.currentCast && castFile.currentCast.length > 0) ||
          (castFile.replacements && castFile.replacements.length > 0)
        );
        if (!hasAnyCast && !isOpen) return null;
        return (
          <CastSection
            openingNightCast={castFile?.openingNightCast || []}
            currentCast={castFile?.currentCast}
            currentCastUpdatedAt={castFile?.currentCastUpdatedAt || null}
            replacements={castFile?.replacements}
            showStatus={show.status}
            openingDate={show.openingDate}
            category={show.category}
            actorSlugs={castActorSlugs}
            tonyMap={castTonyMap}
          />
        );
      })()}

      {/* Creative Team — principal roles only */}
      <div id="creative-team" className="scroll-mt-20" />
      {featureFlags.creativePages && creativePrincipals.length > 0 && (
        <div className="mb-8">
          <div className="card p-5 sm:p-6">
            <h2 className="text-[11px] font-bold uppercase tracking-[0.12em] text-gray-400 leading-none m-0 mb-4">Creative Team</h2>
            <ul className="space-y-2.5 sm:space-y-2">
              {creativePrincipals.map((member, i) => (
                <li key={i} className="flex flex-col sm:flex-row sm:items-baseline text-sm gap-0.5 sm:gap-0">
                  {member.link ? (
                    <Link href={member.link} className="text-white font-medium hover:text-brand transition-colors">{member.name}</Link>
                  ) : (
                    <span className="text-white font-medium">{member.name}</span>
                  )}
                  <span className="text-fg-muted text-xs sm:text-sm sm:before:content-['·'] sm:before:mx-2 sm:before:text-fg-muted">{member.role}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

    </>
  );
  const otherProductionsEl = (
    <>
      {/* Other Productions of the same show */}
      {otherProductions.length > 0 && (
        <section className={`scroll-mt-20 ${preOpening ? 'card p-5 sm:p-6 mb-8' : 'mt-8 pt-6 border-t border-white/5'}`} id="other-productions" data-testid="other-productions">
          <h2 className={preOpening ? 'text-[11px] font-bold uppercase tracking-[0.12em] text-gray-400 leading-none m-0 mb-4' : 'text-base font-bold text-white mb-3'}>Other Productions of {show.title}</h2>
          <ScrollRow>
            {otherProductions.map(prod => {
              const openYear = prod.openingDate ? new Date(prod.openingDate + 'T12:00:00').getFullYear() : null;
              const closeYear = prod.closingDate ? new Date(prod.closingDate + 'T12:00:00').getFullYear() : null;
              const yearRange = openYear
                ? closeYear && closeYear !== openYear
                  ? `${openYear}–${String(closeYear).slice(-2)}`
                  : String(openYear)
                : null;
              const market = getMarketLabel(prod.category ?? 'broadway', prod.venue);
              const subtitle = [market, yearRange].filter(Boolean).join(' · ');
              const subtitleColor = prod.status === 'open' || prod.status === 'previews' ? 'text-emerald-400' : 'text-gray-400';
              return (
                <MiniShowCard
                  key={prod.id}
                  show={{ ...prod, subtitle, subtitleColor }}
                />
              );
            })}
          </ScrollRow>
        </section>
      )}

    </>
  );
  return (
    <>
      {preOpening && castAndCreative}
      {preOpening && otherProductionsEl}
      {/* Video Reviews */}
      <div id="video-reviews" className="scroll-mt-20" />
      {featureFlags.videoReviews && videoReviews.length > 0 && (
        <VideoReviewsShelf reviews={videoReviews} />
      )}

      {/* Audience Scorecard */}
      <div id="audience" className="scroll-mt-20" />
      {/* Match the main show page's audience gate exactly (same helper) — a card
          built on too few reviews (e.g. "100/Loving" from a single review) is
          misleading, so hide it rather than display a low-confidence grade. */}
      {audienceBuzz && audienceBuzz.combinedScore != null && hasEnoughAudienceReviews(audienceBuzz) ? (() => {
        const sourceCount = Object.values(audienceBuzz.sources || {}).filter(Boolean).length;
        const showYear = show.openingDate ? parseInt(show.openingDate.substring(0, 4)) : null;
        const isHistorical = show.status === 'closed' && showYear !== null && showYear < 2015;
        return (
          <AudienceBuzzCard
            buzz={audienceBuzz}
            showScoreUrl={audienceShowScoreUrl}
            limitedSources={isHistorical && sourceCount <= 1}
            market={(show.category as AudienceMarket) || 'broadway'}
            platformUrls={audiencePlatformUrls}
            ranks={ranks}
            take={audienceTake}
            showId={show.id}
          />
        );
      })() : !preOpening && (show.status === 'previews' || show.status === 'upcoming') ? (
        <section className="card p-5 sm:p-6 mb-6">
          <h2 className="text-lg font-bold text-white mb-3">Audience Grade</h2>
          <p className="text-gray-400 text-sm">Audience data will be added once the show opens and reviews come in.</p>
        </section>
      ) : show.status === 'closed' && (() => {
        const showYear = show.openingDate ? parseInt(show.openingDate.substring(0, 4)) : null;
        const isPreDigital = showYear !== null && showYear < 2015;
        return isPreDigital ? (
          <section className="card p-5 sm:p-6 mb-6">
            <h2 className="text-sm font-semibold text-gray-400 uppercase tracking-wide mb-3">Audience Grade</h2>
            <p className="text-sm text-fg-muted">This show predates most audience rating platforms. Critic reviews only.</p>
          </section>
        ) : null;
      })()}

      {/* Showtimes — directly below the Audience Grade card (owner, 2026-12-09).
          All markets (Broadway via bwayrush, WE/OB via TodayTix). */}
      <div id="showtimes" className="scroll-mt-20" />
      {showSchedule &&
        (show.status === 'open' || show.status === 'previews' || show.status === 'upcoming') && (
        <ShowtimesCard
          schedule={showSchedule}
          currentMonday={currentMonday}
          showStatus={show.status}
          ticketLinks={sortedTicketLinks}
          todaytixShowtimes={showtimeIds}
          showName={show.title}
          showId={show.id}
          showSlug={show.slug}
          market={show.category}
          venue={show.venue}
        />
      )}

      {/* Awards Scorecard */}
      <div id="awards" className="scroll-mt-20" />
      {awards && awardsSummary && <AwardsCard showId={show.id} awards={awards} summary={awardsSummary} openingDate={show.openingDate} category={show.category} tonyNamesByCategory={tonyNamesByCategory ?? undefined} />}

      {/* Profitability Scorecard — Broadway only. Above Box Office (owner, 2026-12-09). */}
      <div id="commercial" className="scroll-mt-20" />
      {featureFlags.commercial && !isWestEnd && !isOffBroadway && (
        commercial ? (
          <BizBuzzCard
            commercial={commercial}
            showTitle={show.title}
            trend={recoupmentTrend}
            weeklyGross={grosses?.thisWeek?.gross}
            showStatus={show.status as 'open' | 'closed' | 'previews' | 'upcoming'}
            closingDate={show.closingDate}
            closingExtensions={show.closingExtensions}
            closingExtensionCount={show.closingExtensionCount}
            allTimeGross={grosses?.allTime?.gross}
            breakEvenCard={featureFlags.commercial && featureFlags.boxOfficeV2 ? breakEvenCard : null}
            closingOutlook={closingOutlook}
          />
        ) : !preOpening && (show.status === 'previews' || show.status === 'upcoming') ? (
          <section className="card p-5 sm:p-6 mb-6">
            <h2 className="text-lg font-bold text-white mb-3">Profitability Scorecard</h2>
            <p className="text-gray-400 text-sm">Financial data not available yet.</p>
          </section>
        ) : null
      )}

      {/* Box Office Scorecard — Broadway only (no public OB/WE gross data).
          NOTE: the approved mockup showed BO + Commercial side by side on
          desktop; tried and reverted — the show page's max-w-3xl (768px)
          column crushes both cards' stat tiles at 3/5 + 2/5 widths. Cards
          stay stacked. Since 2026-12-09 Profitability sits above Box Office (owner). */}
      <div id="box-office" className="scroll-mt-20" />
      {featureFlags.boxOffice && !isWestEnd && !isOffBroadway && (
        featureFlags.commercial && featureFlags.boxOfficeV2 && boxOfficeFacts ? (
          <LazyChunkBoundary><BoxOfficeScorecard card={boxOfficeFacts} grosses={grosses} history={boxOfficeHistory} /></LazyChunkBoundary>
        ) : grosses && ((show.status !== 'previews' && show.status !== 'upcoming') || grosses.thisWeek) ? (
          <BoxOfficeStats grosses={grosses} weekEnding={weekEnding ?? ''} history={boxOfficeHistory} />
        ) : !preOpening && (show.status === 'previews' || show.status === 'upcoming') ? (
          <section className="card p-5 sm:p-6 mb-6">
            <h2 className="text-lg font-bold text-white mb-3">Box Office</h2>
            <p className="text-gray-400 text-sm">Box office data starts one week after previews begin.</p>
          </section>
        ) : null
      )}

      {/* Where it ranks */}
      <div id="where-it-ranks" className="scroll-mt-20" />
      {featureFlags.showRanks && (ranks || ranksByFormat) && (
        <WhereItRanks ranks={ranks} ranksByFormat={ranksByFormat} show={show} />
      )}

      {/* Theater Scorecard */}
      <div id="theater-scorecard" className="scroll-mt-20" />
      {theater?.venueScores && (
        <TheaterScorecardCard
          venueScores={theater.venueScores}
          accessibility={theater.accessibility}
          externalLinks={theater.externalLinks}
          theaterName={theater.name}
          theaterSlug={theater.slug}
        />
      )}

      {/* Seating Scorecard — directly under Theater Scorecard */}
      <div id="seating-scorecard" className="scroll-mt-20" />
      {theater && (
        <SeatingGuidanceCard
          sections={theater.structuredTips?.seating?.sections}
          bestSeats={theater.structuredTips?.seating?.bestSeats}
          seatNotes={theater.structuredTips?.seating?.seatNotes}
          variant="show"
        />
      )}

      {/* PAA-style Q&A block — below the Theater and Seating cards (owner,
          2026-12-09). Earlier homes: under the Critic Scorecard (pushed the
          scorecards down), then below Showtimes (2026-08-02). Component lives in its own module so
          the loader's ErrorBoundary can render it standalone when this chunk
          fails — see ShowFAQSection.tsx for why that matters. */}
      <ShowFAQSection faqs={faqs} />

      {/* Discount Tickets (Lottery / Rush / Standing Room) */}
      <div id="discount-tickets" className="scroll-mt-20" />
      {featureFlags.discountTickets && lotteryRush && previewsStarted && (
        <LotteryRushCard data={lotteryRush} showId={show.id} showName={show.title} showStatus={show.status} showCategory={show.category} showVenue={show.venue} />
      )}

      {/* Cast Updates */}
      <div id="cast-updates" className="scroll-mt-20" />
      {featureFlags.castChanges && castChangesData && (
        <CastUpdatesCard castChanges={castChangesData} showStatus={show.status} />
      )}

      {!preOpening && castAndCreative}

      {timeline.length > 0 && <ShowTimeline rows={timeline} today={timelineToday} running={show.status !== 'closed'} />}

      {/* Quick Facts - Structured data for users and AI systems */}
      <section className="card p-5 sm:p-6 mb-8" aria-labelledby="quick-facts-heading">
        <header className="mb-4">
          <h2 id="quick-facts-heading" className="text-[11px] font-bold uppercase tracking-[0.12em] text-gray-400 leading-none m-0">Quick Facts</h2>
        </header>
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4 text-sm">
          {score && show.criticScore && hasEnoughReviews(show.criticScore.reviewCount, show.category, (show.criticScore.tier1Count || 0) + (show.criticScore.tier2Count || 0), isCuratedHistoricalShow) && (
            <div>
              <dt className="text-fg-muted">CriticScore</dt>
              <dd className="text-white mt-0.5 font-semibold">{Math.round(score)}/100 <span className="font-normal text-gray-400">({show.criticScore.reviewCount} {show.criticScore.reviewCount === 1 ? 'review' : 'reviews'})</span></dd>
            </div>
          )}
          {showStatusLabel(show.status) && (
            <div>
              <dt className="text-fg-muted">Status</dt>
              <dd className="text-white mt-0.5">
                {showStatusLabel(show.status)}
              </dd>
            </div>
          )}
          {timeline.length === 0 && formatDate(show.openingDate) && (
            <div>
              <dt className="text-fg-muted">{show.status === 'previews' || show.status === 'upcoming' || show.status === 'announced' ? 'Opens' : 'Opened'}</dt>
              <dd className="text-white mt-0.5">{formatOpeningNight(show)}</dd>
            </div>
          )}
          {timeline.length === 0 && show.previewsStartDate && (show.status === 'previews' || show.status === 'upcoming') && (
            <div>
              <dt className="text-fg-muted">Previews Start</dt>
              <dd className="text-white mt-0.5">{formatDate(show.previewsStartDate)}</dd>
            </div>
          )}
          {timeline.length === 0 && show.closingDate && (
            <div>
              <dt className="text-fg-muted">{show.status === 'closed' ? 'Closed' : getClosingExtensionCount(show) >= 1 ? 'Extended through' : 'Closes'}</dt>
              <dd className="text-white mt-0.5">{formatDate(show.closingDate)}{show.status !== 'closed' && getClosingExtensionCount(show) >= 1 ? ` (${ordinal(getClosingExtensionCount(show))} extension)` : ''}</dd>
            </div>
          )}
          {show.status === 'closed' && (() => {
            const runLen = getRunLength(show.openingDate, show.closingDate, 'precise');
            return runLen ? (
              <div>
                <dt className="text-fg-muted">Run Length</dt>
                <dd className="text-white mt-0.5">{runLen}</dd>
              </div>
            ) : null;
          })()}
          {show.status === 'open' && (() => {
            const durationSuffix = isOpera ? getOperaHouseSuffix(show) : isOffWestEnd ? 'Off-West End' : isWestEnd ? 'in the West End' : isOffBroadway ? 'Off-Broadway' : isRegional && !isUkTour(show) ? 'in its regional run' : isTour || isUkTour(show) ? 'on tour' : 'on Broadway';
            const dur = getBroadwayDuration(show.openingDate, durationSuffix);
            return dur ? (
              <div>
                <dt className="text-fg-muted">Running</dt>
                {/* Reads today's date: the cached page (24h ISR) can be a month boundary
                    behind the viewer, so keep the server text rather than fail hydration. */}
                <dd className="text-white mt-0.5" suppressHydrationWarning>{dur}</dd>
              </div>
            ) : null;
          })()}
          {show.runtime && (
            <div>
              <dt className="text-fg-muted">Runtime</dt>
              <dd className="text-white mt-0.5">{show.runtime}</dd>
            </div>
          )}
          {show.intermissions !== undefined && show.intermissions !== null && (
            <div>
              <dt className="text-fg-muted">Intermissions</dt>
              <dd className="text-white mt-0.5">{show.intermissions}</dd>
            </div>
          )}
          {show.ageRecommendation && (
            <div>
              <dt className="text-fg-muted">Age</dt>
              <dd className="text-white mt-0.5">{show.ageRecommendation}</dd>
            </div>
          )}
          <div className="sm:col-span-2">
            <dt className="text-fg-muted">{isTour ? 'Where' : isWestEnd ? 'Theatre' : isUkTour(show) ? (isPreOpeningStatus(show.status) ? 'Opens at' : 'Opened at') : 'Theater'}</dt>
            <dd className="text-white mt-0.5">
              {/* A tour has no house: its venue is the current stop (or a placeholder), never a /theater page.
                  An announced show may have no theater yet (BRO-5814): no /theater/null link. */}
              {!show.venue ? (
                <span className="text-gray-400">To be announced</span>
              ) : isTour || isRegional ? (
                <span>{show.venue}</span>
              ) : isWestEnd && !venueSlug ? (
                <span>{show.venue}</span>
              ) : isWestEnd ? (
                <Link href={`/west-end/theater/${venueSlug}`} className="hover:text-brand transition-colors">{show.venue}</Link>
              ) : isOffBroadway ? (
                offBroadwayVenueSlug ? (
                  <Link href={`/off-broadway/theater/${offBroadwayVenueSlug}`} className="hover:text-brand transition-colors">{show.venue}</Link>
                ) : (
                  <span>{show.venue}</span>
                )
              ) : (
                <Link href={`/theater/${venueSlug}`} className="hover:text-brand transition-colors">{show.venue}</Link>
              )}
              {show.theaterAddress && (
                <>
                  {/* A regional venue already carries "Theatre, City, ST": a comma before the address reads as a stray one. */}
                  {isRegional && isUsRegionalShow(show) ? ' · ' : ', '}
                  <a
                    href={getGoogleMapsUrl(show.theaterAddress)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="tap-compact inline-flex items-center gap-1 text-gray-400 hover:text-brand transition-colors"
                  >
                    <MapPinIcon />
                    {show.theaterAddress}
                  </a>
                </>
              )}
            </dd>
          </div>
          {(show.synopsis || creditSentences.length > 0) && (
            <div className="sm:col-span-2 pt-2 mt-2 border-t border-white/5">
              <dt className="text-fg-muted">About</dt>
              {show.synopsis && <dd className="text-gray-300 mt-1 leading-relaxed">{show.synopsis}</dd>}
              {creditSentences.length > 0 && (
                <dd className="text-gray-400 mt-1 leading-relaxed" data-testid="about-credits">{creditSentences.join(' ')}</dd>
              )}
            </div>
          )}
          {lastUpdated && (
            <div className="sm:col-span-2 pt-2 mt-2 border-t border-white/5">
              <dt className="text-fg-muted">Data Last Updated</dt>
              <dd className="text-gray-400 mt-0.5 text-xs">
                {/* UTC on both sides: the viewer's zone moved a date-only value back a day
                    and made server and client text differ (hydration). */}
                {new Date(lastUpdated).toLocaleDateString('en-US', {
                  month: 'long',
                  day: 'numeric',
                  year: 'numeric',
                  timeZone: 'UTC',
                })}
              </dd>
            </div>
          )}
        </dl>
      </section>

      {!preOpening && otherProductionsEl}

      {/* Related Shows */}
      <RelatedShows shows={relatedShowsOpen} title="Open Shows You Might Like" />
      {!isWestEnd && (
        <RelatedShows shows={relatedShowsClosed} title="Closed Shows You Might Like" />
      )}

      {/* Compare This Show */}
      {comparisons.length > 0 && (
        <div className="mt-4 text-sm text-gray-400">
          <span className="text-fg-muted">Compare: </span>
          {comparisons.slice(0, 6).map((comp, i) => (
            <span key={comp.slug}>
              {i > 0 && <span aria-hidden="true" className="text-white/25"> · </span>}
              <Link href={`/compare/${comp.slug}`} className="text-gray-400 hover:text-white transition-colors">
                vs {comp.otherSlug.replace(/-\d{4}$/, '').replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase())}
              </Link>
            </span>
          ))}
        </div>
      )}

      {/* Page-bottom methodology link */}
      <p className="mt-8 text-center text-xs text-fg-muted">
        <Link href="/methodology" className="hover:text-brand-hover transition-colors">
          Learn how our scores work →
        </Link>
      </p>
    </>
  );
}
