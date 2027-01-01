'use client';

import { useState, useMemo, useEffect, startTransition, type ReactNode } from 'react';
import { audienceSortScore } from '@/lib/audience-grade-utils';
import { SCORE_TIERS, ToggleBar, ScoreToggle, ShowListCard, DateTile } from '@/components/show-cards';
import { hasEnoughReviews } from '@/config/score-buckets';
import { scoreGateArg } from '@/config/scoring';
import { createSortToggle } from '@/lib/sort-toggle';
import { compareScore } from '@/lib/browse-sort';
import { sectionLabelsContiguous } from '@/lib/browse-sections';
import { headingKeysContiguous, dayHeadingShown, calendarDay } from '@/lib/upcoming-day-headings';
import { sameTitleShowIds } from '@/lib/same-title-shows';
import { showsDateTile, upcomingListHeading, compareUpcoming } from '@/lib/upcoming-date-tile';
import TourCityPicker, { type TourCityOption } from '@/components/TourCityPicker';
import TicketGlyph from '@/components/TicketGlyph';

// Serialized show data passed from server component
export interface BrowseShow {
  id: string;
  slug: string;
  title: string;
  venue: string;
  openingDate: string;
  previewsStartDate?: string;
  closingDate?: string;
  status: string;
  type: string;
  isRevival?: boolean;
  runtime?: string;
  images?: { thumbnail?: string; poster?: string; hero?: string };
  criticScore?: { score?: number; reviewCount?: number; tier1Count?: number; tier2Count?: number };
  scorePublic?: boolean;
  audienceCombinedScore: number | null;
  audienceSmallSample?: boolean;
  audienceGrade: { grade: string; label: string; color: string; textColor: string; tooltip: string } | null;
  performances?: number;
  reviewYearNote?: string;
  category?: string;
  /** UK city hub key when the page offers a city filter (BRO-6516). */
  hub?: string;
  ticketLinks?: { platform: string; url: string; priceFrom?: number | null }[];
}

type ScoreMode = 'critics' | 'audience';
type SortOption = 'score' | 'alpha' | 'newest' | 'oldest' | 'closing' | 'performances' | 'custom';
// Internal-only states for a second click on a toggleable sort button (task
// #75): reversing Critics/A-Z direction instead of no-op-ing on an
// already-active click. Never appears in `availableSorts` (server-supplied
// button list) — only as a value of the `sort` state itself.
type SortState = SortOption | 'score_asc' | 'alpha_desc';

// Clicking CRITICS or A-Z while already active used to do nothing — same
// no-op-click rage-click bug fixed on /west-end, /off-broadway, /opera,
// /off-west-end via src/lib/sort-toggle.js (task #592), but this shared
// BrowseListClient (every /browse/[slug] page, including best-recent-shows)
// wasn't covered. Own pairs (not the shared TOGGLE_PAIRS) because this
// component's SortOption values don't match that module's naming.
const sortToggle = createSortToggle({ score: 'score_asc', alpha: 'alpha_desc' });

// Direction wording per toggleable base value, for the ToggleBar tooltip —
// mirrors WestEndPageClient's "highest first"/"lowest first" pattern so a
// user relying on the tooltip (not just the arrow) can tell what's active.
const SORT_DIRECTION_LABEL: Partial<Record<SortOption, { base: string; toggled: string }>> = {
  score: { base: 'highest first', toggled: 'lowest first' },
  alpha: { base: 'A to Z', toggled: 'Z to A' },
};

interface BrowseListClientProps {
  shows: BrowseShow[];
  showRanks: boolean;
  isMixedType: boolean;
  isMixedStatus: boolean;
  defaultSort: string;
  hasPerformanceData: boolean;
  /** Which sort options to offer (context-dependent) */
  availableSorts: SortOption[];
  /** Whether to show the type filter (All/Musicals/Plays) */
  showTypeFilter: boolean;
  /** Label each card West End / Off-West End (lists that mix the two) */
  showMarketBadges?: boolean;
  /** City-hub pills (Beyond London); omitted when the page has no city filter */
  cityFilterOptions?: { value: string; label: string }[];
  /** Whether to show the score mode toggle */
  showScoreToggle: boolean;
  /** Optional subtitle shown on same line as toggle (e.g. "Last updated: Feb 2026") */
  subtitle?: string;
  /** Optional per-show section labels computed server-side. Shows with the same
   *  label are grouped under an H2 heading. Only displayed while every label is one
   *  contiguous run in the order on screen (see src/lib/browse-sections.js). */
  sectionLabels?: string[];
  /** Upcoming-shows pages: relabel the opening-date sorts to "Soonest"/"Latest"
   *  since every show is in the future — "Oldest"/"Newest" reads as past tense. */
  upcomingContext?: boolean;
  /** Upcoming pages: draw a heading per opening day for the next two weeks, then
   *  per month (src/lib/upcoming-day-headings.js). `today` is the build's day in
   *  `timeZone`, so server and first client render agree; the browser then
   *  switches to the reader's own day. */
  dayHeadings?: { today: string; timeZone: string };
  /** Server-render only this many cards; the full list renders right after hydration.
   *  Keeps 700-show pages under Googlebot's 2MB fetch limit (BRO-5968). The server
   *  page lists the remaining shows as plain links so they stay crawlable. */
  initialRenderLimit?: number;
  /** Tours hub (BRO-6544): a Status row (On the road / Coming soon / Closed)
   *  that defaults to On the road. Replaces section headings. */
  statusFilter?: boolean;
  /** Tours hub: cities for the "Touring near you" picker above the list. */
  tourCities?: TourCityOption[];
  /** Server-rendered content placed between the city picker and the controls
   *  (the tours hub's Top Touring Shows shelf). */
  beforeControls?: ReactNode;
  /** Pick-a-date page (BRO-9584): replaces a card's date line, keyed by show id. */
  metaSlots?: Record<string, ReactNode>;
  /** Replaces the "No Shows Match" card when the list is empty. */
  emptyState?: ReactNode;
}

type StatusBucket = 'road' | 'soon' | 'all' | 'closed';
const STATUS_LABELS: Record<StatusBucket, string> = { road: 'On the road', soon: 'Coming soon', all: 'All', closed: 'Closed' };
const statusBucket = (status: string): Exclude<StatusBucket, 'all'> =>
  status === 'closed' ? 'closed' : status === 'upcoming' ? 'soon' : 'road';


const SORT_LABELS: Record<SortOption, string> = {
  score: 'Critics',
  alpha: 'A-Z',
  newest: 'Newest',
  oldest: 'Oldest',
  closing: 'Closing',
  performances: 'Longest',
  custom: 'Default',
};

export default function BrowseListClient({
  shows: initialShows,
  showRanks,
  isMixedType,
  isMixedStatus,
  defaultSort,
  hasPerformanceData,
  availableSorts,
  showTypeFilter,
  showMarketBadges = false,
  cityFilterOptions,
  showScoreToggle,
  subtitle,
  sectionLabels,
  upcomingContext,
  dayHeadings,
  initialRenderLimit,
  statusFilter,
  tourCities,
  beforeControls,
  metaSlots,
  emptyState,
}: BrowseListClientProps) {
  const [fullListReady, setFullListReady] = useState(initialRenderLimit === undefined);
  useEffect(() => setFullListReady(true), []);
  // The static page can be a day older than the visit: start from the build's
  // day (matches the server HTML), then use the reader's day.
  const [today, setToday] = useState(dayHeadings?.today);
  const headingZone = dayHeadings?.timeZone;
  useEffect(() => {
    if (!headingZone) return;
    // Keep the build's day if this browser cannot name the day (calendarDay -> null).
    const refresh = () => setToday(prev => calendarDay(new Date(), headingZone) ?? prev);
    refresh();
    // A tab left open overnight: "Tomorrow" must not go stale when it is looked at again.
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [headingZone]);
  // On upcoming pages, opening-date sorts read as future-facing: "Soonest"
  // (opens first) / "Latest" (opens last), not "Oldest"/"Newest".
  const sortLabels: Record<SortOption, string> = upcomingContext
    ? { ...SORT_LABELS, oldest: 'Soonest', newest: 'Latest' }
    : SORT_LABELS;
  const [scoreMode, setScoreMode] = useState<ScoreMode>('critics');
  const [sortFeedback, setSortFeedback] = useState('');
  const [sort, setSort] = useState<SortState>(
    defaultSort === 'custom' ? 'custom' :
    defaultSort === 'performances' ? 'performances' :
    defaultSort === 'closing-date' ? 'closing' :
    defaultSort === 'opening-date-asc' ? 'oldest' :
    defaultSort === 'opening-date' ? 'newest' :
    'score'
  );
  const [typeFilter, setTypeFilter] = useState<'all' | 'musical' | 'play'>('all');
  // Status buckets present on this page, in display order; All only when it adds something.
  const statusOptions = useMemo(() => {
    if (!statusFilter) return [];
    const present = new Set(initialShows.map(s => statusBucket(s.status)));
    // No "All": a newest-first mix of past, live and announced tours reads as
    // noise, and it pushed the row onto two lines on phones.
    const opts = (['road', 'soon', 'closed'] as const).filter(b => present.has(b)) as StatusBucket[];
    return opts.length ? opts : ['all' as StatusBucket];
  }, [statusFilter, initialShows]);
  const [status, setStatus] = useState<StatusBucket>(statusOptions[0] ?? 'all');
  const [cityFilter, setCityFilter] = useState<string>('all');

  const hasAnyAudienceData = useMemo(
    () => initialShows.some(s => s.audienceCombinedScore !== null),
    [initialShows]
  );

  const filteredAndSorted = useMemo(() => {
    let result = [...initialShows];

    // Type filter
    if (typeFilter !== 'all') {
      result = result.filter(s => s.type === typeFilter);
    }
    if (statusFilter && status !== 'all') {
      result = result.filter(s => statusBucket(s.status) === status);
    }
    if (cityFilter !== 'all') {
      result = result.filter(s => s.hub === cityFilter);
    }

    // Helper: effective score for sorting (null = TBD, sorts to bottom
    // regardless of direction — see compareScore below)
    const getEffectiveScore = (s: BrowseShow): number | null => {
      const reviewCount = s.criticScore?.reviewCount ?? 0;
      const t1t2 = (s.criticScore?.tier1Count ?? 0) + (s.criticScore?.tier2Count ?? 0);
      if (!hasEnoughReviews(reviewCount, s.category, t1t2, scoreGateArg(s))) return null;
      return s.criticScore?.score ?? null;
    };

    // Sort
    result.sort((a, b) => {
      switch (sort) {
        case 'score':
          if (scoreMode === 'audience') {
            return compareScore(audienceSortScore(a), audienceSortScore(b), false);
          }
          return compareScore(getEffectiveScore(a), getEffectiveScore(b), false);
        case 'score_asc':
          if (scoreMode === 'audience') {
            return compareScore(audienceSortScore(a), audienceSortScore(b), true);
          }
          return compareScore(getEffectiveScore(a), getEffectiveScore(b), true);
        case 'alpha':
          return a.title.localeCompare(b.title);
        case 'alpha_desc':
          return b.title.localeCompare(a.title);
        case 'newest':
          // Upcoming lists go by the date on the card's tile (BRO-9611).
          if (upcomingContext) return compareUpcoming(a, b, today, 'desc');
          // Shows without openingDate sort to the end
          if (!a.openingDate && !b.openingDate) return 0;
          if (!a.openingDate) return 1;
          if (!b.openingDate) return -1;
          return new Date(b.openingDate).getTime() - new Date(a.openingDate).getTime();
        case 'oldest':
          if (upcomingContext) return compareUpcoming(a, b, today, 'asc');
          if (!a.openingDate && !b.openingDate) return 0;
          if (!a.openingDate) return 1;
          if (!b.openingDate) return -1;
          return new Date(a.openingDate).getTime() - new Date(b.openingDate).getTime();
        case 'closing':
          // Shows with closing dates first (sorted by soonest), then others
          if (a.closingDate && b.closingDate) {
            return new Date(a.closingDate).getTime() - new Date(b.closingDate).getTime();
          }
          if (a.closingDate) return -1;
          if (b.closingDate) return 1;
          return compareScore(getEffectiveScore(a), getEffectiveScore(b), false);
        case 'performances':
          return (b.performances ?? 0) - (a.performances ?? 0);
        default:
          return 0;
      }
    });

    return result;
  }, [initialShows, typeFilter, cityFilter, sort, scoreMode, statusFilter, status, upcomingContext, today]);
  // Rows that share a title with another visible row get a venue line (BRO-4309).
  const sameTitleIds = useMemo(() => sameTitleShowIds(filteredAndSorted), [filteredAndSorted]);

  // Headings only when every section label is one contiguous run in the order on
  // screen; otherwise a heading would repeat or sit over the wrong rows.
  const headingsOk = useMemo(() => {
    if (!sectionLabels) return false;
    const indexOf = new Map(initialShows.map((s, i) => [s, i] as const));
    return sectionLabelsContiguous(filteredAndSorted.map(s => sectionLabels[indexOf.get(s)!]));
  }, [sectionLabels, filteredAndSorted, initialShows]);

  // Day/month headings (upcoming pages): one per row, drawn only while the list is
  // in opening-date order, i.e. each heading is a single run on screen.
  const dayHeads = useMemo(() => {
    if (!today) return null;
    const heads = filteredAndSorted.map(s => upcomingListHeading(s, today));
    return headingKeysContiguous(heads.map(h => h.key)) ? heads : null;
  }, [today, filteredAndSorted]);

  const showControls = availableSorts.length > 1 || showTypeFilter || statusOptions.length > 1 || !!cityFilterOptions || (showScoreToggle && hasAnyAudienceData);
  // score_asc (reversed Critics) would otherwise label the lowest-scored show
  // "#1" — misleading on a page that advertises itself as ranked by critic score.
  const showRankNumbers = showRanks && sort !== 'score_asc';

  const scoreToggle = showScoreToggle && hasAnyAudienceData ? (
    <ScoreToggle
      value={scoreMode}
      onChange={(v) => startTransition(() => setScoreMode(v))}
      className="flex-shrink-0 ml-auto"
    />
  ) : null;

  return (
    <>
      {tourCities && tourCities.length > 0 && <TourCityPicker cities={tourCities} shows={initialShows} />}
      {beforeControls}

      {/* Controls */}
      {showControls && (
        <div className={availableSorts.length > 1 || showTypeFilter || cityFilterOptions ? 'mb-5 space-y-2.5' : 'sm:-mt-4 mb-4'}>
          {cityFilterOptions && (
            <ToggleBar
              variant="pill"
              size="compact"
              className="flex-wrap"
              options={[{ value: 'all', label: 'All cities' }, ...cityFilterOptions]}
              value={cityFilter}
              onChange={setCityFilter}
              ariaLabel="Filter by city"
            />
          )}

          {/* Type filter row (only if mixed types). The Critics/Audience switch
              sits on this row, as on the homepage: beside the sort options it
              pushed them onto a second line on phones (BRO-9598). If the row is
              too narrow for both, the switch moves down whole. */}
          {showTypeFilter && (
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2">
              <ToggleBar
                variant="pill"
                size="compact"
                tightOnPhones
                options={[{ value: 'all' as const, label: 'All' }, { value: 'musical' as const, label: 'Musicals' }, { value: 'play' as const, label: 'Plays' }]}
                value={typeFilter}
                onChange={setTypeFilter}
                ariaLabel="Filter by show type"
              />
              {scoreToggle}
            </div>
          )}

          {statusOptions.length > 1 && (
            <ToggleBar
              label="Status:"
              options={statusOptions.map(b => ({ value: b, label: STATUS_LABELS[b] }))}
              value={status}
              onChange={setStatus}
              ariaLabel="Filter by status"
            />
          )}

          {/* Sort row. With no type row above, the Critics/Audience switch shares
              it and drops below as one piece when the two do not fit. */}
          <div className="flex flex-wrap items-center justify-between gap-x-1 gap-y-2">
            {availableSorts.length > 1 ? (
              <ToggleBar
                label="Sort:"
                options={availableSorts.map(s => ({
                  value: s,
                  label: sortToggle.isToggleable(s)
                    ? `${sortLabels[s]} ${sortToggle.getSortArrow(s, sort)}`.trim()
                    : sortLabels[s],
                  title: sortToggle.isToggleable(s)
                    ? (sortToggle.normalizeSort(sort) !== s
                        ? `Click to sort by ${sortLabels[s]}`
                        : `Sorted ${sort === s ? SORT_DIRECTION_LABEL[s]!.base : SORT_DIRECTION_LABEL[s]!.toggled}, click to reverse`)
                    : sortToggle.getFixedSortTitle(s, sort, sortLabels[s]),
                }))}
                value={sortToggle.normalizeSort(sort) as SortOption}
                onChange={(s) => {
                  setSortFeedback(sortToggle.getFixedSortTitle(s, s, sortLabels[s]) ?? '');
                  setSort(sortToggle.getNextSort(s, sort) as SortState);
                }}
                ariaLabel="Sort shows"
              />
            ) : subtitle ? (
              <span className="text-fg-muted text-sm">{subtitle}</span>
            ) : <div />}

            {!showTypeFilter && scoreToggle}
          </div>
          <p role="status" className="text-xs text-fg-muted empty:hidden">{sortFeedback}</p>
        </div>
      )}

      {/* Show List */}
      {filteredAndSorted.length > 0 ? (
        <div className="space-y-3">
          {(fullListReady ? filteredAndSorted : filteredAndSorted.slice(0, initialRenderLimit)).map((show, index) => {
            // Section headings: only when labels exist and each one is a single
            // contiguous run in the order on screen (see browse-sections.js)
            const originalIndex = initialShows.indexOf(show);
            const label = headingsOk ? sectionLabels![originalIndex] : undefined;
            const prevShow = index > 0 ? filteredAndSorted[index - 1] : null;
            const prevOriginalIndex = prevShow ? initialShows.indexOf(prevShow) : -1;
            const prevLabel = prevShow && headingsOk ? sectionLabels![prevOriginalIndex] : undefined;
            const showSectionHeader = label && label !== prevLabel;
            const dayHead = dayHeads?.[index];
            // Upcoming lists: a show that cannot be scored yet shows its date where the score would be (BRO-9611).
            const dateTile = !!upcomingContext && showsDateTile(show);
            const showDayHeader = dayHeadingShown(dayHead, dayHeads?.[index - 1], !!showSectionHeader);

            return (
              <div key={show.id}>
                {showSectionHeader && (
                  <h2 className={`text-lg font-bold text-white ${index > 0 ? 'mt-6 mb-3' : 'mb-3'}`}>
                    {label}
                  </h2>
                )}
                {showDayHeader && dayHead && (
                  // h2 like the section headings and the card titles below it.
                  <h2
                    data-testid="day-heading"
                    className={`text-xs font-semibold uppercase tracking-wider ${dayHead.near ? 'text-brand' : 'text-fg-muted'} ${index > 0 && !showSectionHeader ? 'mt-6 mb-2' : 'mb-2'}`}
                  >
                    {dayHead.label}
                  </h2>
                )}
                <ShowListCard
                  // The date tile (or a day heading) already says the date, so the card's own line carries the venue.
                  openingDayInHeading={!!dayHead?.near || dateTile}
                  scoreSlot={dateTile ? <DateTile show={show} today={today} /> : undefined}
                  show={show}
                  index={index}
                  priorityFirstImage
                  variant="compact"
                  rank={showRankNumbers ? index + 1 : undefined}
                  showFormatPill={isMixedType && typeFilter === 'all'}
                  showCategoryBadge={showMarketBadges}
                  isMixedStatus={isMixedStatus}
                  scoreMode={scoreMode}
                  showPerformances={hasPerformanceData}
                  showReviewCount
                  showTicketLink
                  showVenue={sameTitleIds.has(show.id)}
                  metaSlot={metaSlots?.[show.id]}
                />
              </div>
            );
          })}
        </div>
      ) : emptyState ?? (
        <div className="card p-6 sm:p-8 text-center">
          <div className="text-3xl sm:text-4xl mb-4"><TicketGlyph /></div>
          <h2 className="text-lg sm:text-xl font-bold text-white mb-2">No Shows Match</h2>
          <p className="text-gray-400 text-sm sm:text-base">
            Try adjusting your filters to see more shows.
          </p>
        </div>
      )}
    </>
  );
}
