'use client';

import { formatClosingLabelCompact, isRepeatedlyExtended } from '@/lib/closing-label';
import { useMemo, useCallback, useState, useRef, useEffect, startTransition, Suspense } from 'react';
import { audienceSortScore } from '@/lib/audience-grade-utils';
import { replaceLocationSearch } from '@/lib/hooks/useLocationSearch';
import Link from 'next/link';
import type Fuse from 'fuse.js';
import { SCORE_TIERS, getScoreTierRange, ToggleBar, ScoreToggle, WindowedShowCardList, MiniShowCard } from '@/components/show-cards';
import MarketFilterBar from '@/components/MarketFilterBar';
import type { ScoreModeParam } from '@/components/show-cards';
import type { AwardWinnerSets } from '@/lib/data-awards';
import { FilterButton } from '@/components/filters/FilterButton';
import { FilterPanel } from '@/components/filters/FilterPanel';
import { ActiveFilterChips } from '@/components/filters/ActiveFilterChips';
import { TYPE_GROUP, buildStatusGroup, STATUS_OPTIONS_WITH_PREVIEWS, PANEL_PARAM_KEYS } from '@/components/filters/filter-ui-config';
import { usePanelFilters } from '@/lib/hooks/usePanelFilters';
import { hasEnoughReviews } from '@/config/score-buckets';
import { scoreGateArg } from '@/config/scoring';
import { getNextSort, getSortArrow, normalizeSort } from '@/lib/sort-toggle';
import ScrollRow from '@/components/ScrollRow';
import { SHELF_MAX_ITEMS } from '@/lib/market-list-window';
import { getShowListEmptyState } from '@/lib/show-list-empty-state';
import { creativeTeamSearchText } from '@/lib/creative-team-search';
import { useHydrationSafeNow } from '@/hooks/useHydrationSafeNow';
import { diversifyShelves } from '../../scripts/lib/shelf-diversity';
import { PANEL_SORT_CHIP_KEY, comparePanelSort, isPanelSort, withPanelSortChip } from '@/lib/panel-sorts';
import { isNonTheatricalGenre } from '@/lib/genre';
import PeopleSearchStrip from '@/components/PeopleSearchStrip';

// Serialized show data passed from server component
export interface WestEndShow {
  id: string;
  slug: string;
  title: string;
  venue: string;
  openingDate: string;
  closingDate?: string;
  closingExtensionCount?: number;
  previewsStartDate?: string;
  status: string;
  type: string;
  isRevival?: boolean;
  season?: string;
  reviewYearNote?: string;
  images?: { thumbnail?: string; poster?: string; hero?: string };
  criticScore?: { score?: number; reviewCount?: number; tier1Count?: number; tier2Count?: number };
  isOffWestEnd?: boolean;
  tags?: string[];
  ageRecommendation?: string;
  audienceCombinedScore: number | null;
  audienceSmallSample?: boolean;
  /** Active audience reviews across platforms, for the panel's "Most audience reviews" sort (BRO-8901). */
  audienceReviewCount?: number;
  audienceGrade: { grade: string; label: string; color: string; textColor: string; tooltip: string } | null;
  /** Comma-joined creative team names (search only); the full team is not shipped to market list pages (BRO-5991). */
  creativeTeamNames?: string;
  category?: string;
  genre?: string;
  subtitle?: string;
  subtitleColor?: string;
}

interface WestEndPageClientProps {
  /** Server Date.now() at render; date-derived rows use it until mount (BRO-5419). */
  renderedAt: number;
  shows: WestEndShow[];
  totalShows: number;
  totalReviews: number;
  scoredShows: number;
  lotteryShows?: WestEndShow[];
  rushShows?: WestEndShow[];
  /** Scored productions at flagship UK houses outside London (BRO-5103). */
  beyondLondonShows?: WestEndShow[];
  /** ENO + Royal Opera House productions: own section, never in the West End list (owner, 2026-11-08). */
  operaShows?: WestEndShow[];
  /** London comedy, dance, magic, cabaret and circus: own section (owner, 2026-12-21). */
  eventShows?: WestEndShow[];
  /** Open-show counts for the market pills */
  marketOpenCounts: { westEnd: number; offWestEnd: number };
  awardWinnerSets?: AwardWinnerSets;
  /** Cache-busting hash for west-end-archive.json (lazy-loaded closed shows). */
  archiveHash?: string;
  /** When true, the hero + Top Musicals shelf are rendered server-side by the
   *  page (page.tsx) so the LCP image lands in static HTML. This client then
   *  skips them to avoid a duplicate. See #317. */
  skipAboveFold?: boolean;
}

// URL parameter values
type StatusParam = 'now_playing' | 'previews' | 'closed' | 'all';
type SortParam = 'recent' | 'recent_asc' | 'score_desc' | 'score_asc' | 'alpha' | 'alpha_desc' | 'audience_buzz' | 'audience_asc' | 'reviews' | 'top_reviews' | 'audience_reviews';
const SORT_PARAMS: SortParam[] = ['recent', 'recent_asc', 'score_desc', 'score_asc', 'alpha', 'alpha_desc', 'audience_buzz', 'audience_asc', 'reviews', 'top_reviews', 'audience_reviews'];
type TypeParam = 'all' | 'musical' | 'play' | 'opera';
// Internal filter values
type StatusFilter = 'all' | 'open' | 'previews' | 'closed';

// Defaults
const DEFAULT_STATUS: StatusParam = 'now_playing';
const DEFAULT_SORT: SortParam = 'recent';
const DEFAULT_TYPE: TypeParam = 'all';
const DEFAULT_SCORE_MODE: ScoreModeParam = 'critics';

const shortDate = (d: string) => new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString('en-GB', { month: 'short', day: 'numeric' });

function weHasEnoughReviews(show: WestEndShow): boolean {
  const rc = show.criticScore?.reviewCount ?? 0;
  const t1t2 = (show.criticScore?.tier1Count ?? 0) + (show.criticScore?.tier2Count ?? 0);
  return hasEnoughReviews(rc, show.category || 'west-end', t1t2, scoreGateArg(show));
}

// Map URL params to internal values
const statusParamToFilter: Record<StatusParam, StatusFilter> = {
  now_playing: 'open',
  previews: 'previews',
  closed: 'closed',
  all: 'all',
};

function SearchIcon() {
  return (
    <svg className="w-5 h-5 text-fg-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
    </svg>
  );
}

// Featured row with horizontal scroll
function FeaturedRow({ title, subtitle, shows, minShows = 4, viewAllHref }: { title: string; subtitle?: string; shows: WestEndShow[]; minShows?: number; viewAllHref?: string }) {
  if (shows.length < minShows) return null;

  return (
    <section className="mb-6">
      <div className="flex items-center justify-between mb-1">
        <h2 className="text-base font-bold text-white">{title}</h2>
        {viewAllHref && <Link href={viewAllHref} className="text-xs text-brand hover:text-brand-hover shrink-0 ml-3">View all<span className="sr-only"> {title}</span></Link>}
      </div>
      {subtitle && (
        <p className="text-xs text-fg-muted mb-2">{subtitle}</p>
      )}
      <ScrollRow>
        {shows.slice(0, SHELF_MAX_ITEMS).map((show) => (
          <MiniShowCard key={show.id} show={show} />
        ))}
      </ScrollRow>
    </section>
  );
}


// Filters parsed from a URL query. Components start from the defaults
// (filtersFromParams(new URLSearchParams())) so the prerendered HTML ships the
// full grid, then apply the real query after mount. useSearchParams() would
// bail the whole page out to client-side rendering on a static export (BRO-4600).
function filtersFromParams(initialSearchParams: URLSearchParams) {
  return {
      status: (['now_playing', 'previews', 'closed', 'all'].includes(initialSearchParams.get('status') as string)
        ? initialSearchParams.get('status') as StatusParam : DEFAULT_STATUS),
      sort: (SORT_PARAMS.includes(initialSearchParams.get('sort') as SortParam)
        ? initialSearchParams.get('sort') as SortParam : DEFAULT_SORT),
      type: (['all', 'musical', 'play', 'opera'].includes(initialSearchParams.get('type') as string)
        ? initialSearchParams.get('type') as TypeParam : DEFAULT_TYPE),
      scoreMode: (['critics', 'audience'].includes(initialSearchParams.get('scoreMode') as string)
        ? initialSearchParams.get('scoreMode') as ScoreModeParam : DEFAULT_SCORE_MODE),
      q: initialSearchParams.get('q') || '',
      venue: (initialSearchParams.get('venue') === 'west-end-only' ? 'west-end-only' : 'all') as 'all' | 'west-end-only',
  };
}

// Inner component that uses searchParams
function WestEndPageInner({ shows, totalShows, totalReviews, scoredShows, lotteryShows = [], rushShows = [], beyondLondonShows = [], operaShows = [], eventShows = [], marketOpenCounts, awardWinnerSets, archiveHash, skipAboveFold = false, renderedAt }: WestEndPageClientProps) {
  const nowMs = useHydrationSafeNow(renderedAt);

  const [filters, setFilters] = useState(() => filtersFromParams(new URLSearchParams()));

  // Separate synchronous state for search input — startTransition drops keystrokes on controlled inputs
  const [searchInput, setSearchInput] = useState('');

  // Apply deep-link filters (?status=, ?sort=, ...) after mount; see filtersFromParams.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.toString()) return;
    setFilters(filtersFromParams(params));
    setSearchInput(params.get('q') || '');
  }, []);

  const status = filters.status;
  const sort = filters.sort;
  const type = filters.type;
  const scoreMode = filters.scoreMode;
  const searchQuery = filters.q;
  const venueFilter = filters.venue;
  const statusFilter = statusParamToFilter[status];

  const updateParams = useCallback((updates: Record<string, string | null>) => {
    startTransition(() => {
      // History writes belong to this event, not a replayable React updater.
      // Read the live URL so batched actions preserve earlier filter changes.
      const next = filtersFromParams(new URLSearchParams(window.location.search));
      for (const [key, value] of Object.entries(updates)) {
        if (value === null) {
          (next as Record<string, string>)[key] =
            key === 'status' ? DEFAULT_STATUS :
            key === 'sort' ? DEFAULT_SORT :
            key === 'type' ? DEFAULT_TYPE :
            key === 'scoreMode' ? DEFAULT_SCORE_MODE :
            key === 'venue' ? 'all' : '';
        } else {
          (next as Record<string, string>)[key] = value;
        }
      }

      // Preserve unknown params (panel filters) so they survive inline-filter changes
      const urlParams = new URLSearchParams(window.location.search);
      const setOrDelete = (key: string, value: string, isDefault: boolean) => {
        if (isDefault) urlParams.delete(key);
        else urlParams.set(key, value);
      };
      setOrDelete('status', next.status, next.status === DEFAULT_STATUS);
      setOrDelete('sort', next.sort, next.sort === DEFAULT_SORT);
      setOrDelete('type', next.type, next.type === DEFAULT_TYPE);
      setOrDelete('scoreMode', next.scoreMode, next.scoreMode === DEFAULT_SCORE_MODE);
      setOrDelete('q', next.q, !next.q);
      setOrDelete('venue', next.venue, next.venue !== 'west-end-only');

      const paramString = urlParams.toString();
      replaceLocationSearch(paramString ? `/west-end?${paramString}` : '/west-end');

      setFilters(next);
    });
  }, []);

  const clearAllFilters = useCallback(() => {
    setSearchInput('');
    setFilters({
      status: DEFAULT_STATUS,
      sort: DEFAULT_SORT,
      type: DEFAULT_TYPE,
      scoreMode: DEFAULT_SCORE_MODE,
      q: '',
      venue: 'all',
    });
    replaceLocationSearch('/west-end');
  }, []);

  // Archive shows (closed London shows) are not in the page props: they would
  // roughly double the document. Lazy-load them when the user filters to
  // all/closed or searches, same pattern as the Off-Broadway and Off-West End
  // pages (BRO-5991).
  const [archiveShows, setArchiveShows] = useState<WestEndShow[] | null>(null);
  const archiveFetchedRef = useRef(false);

  const fetchArchive = useCallback(async () => {
    if (archiveFetchedRef.current) return;
    archiveFetchedRef.current = true;
    try {
      const cacheBust = archiveHash ? `?v=${archiveHash}` : '';
      const res = await fetch(`/data/west-end-archive.json${cacheBust}`);
      if (!res.ok) throw new Error(`archive ${res.status}`);
      const data: WestEndShow[] = await res.json();
      // The archive carries both London categories; the venue filter keys off isOffWestEnd.
      setArchiveShows(data.map(s => ({ ...s, isOffWestEnd: s.category === 'off-west-end' })));
    } catch (e) {
      console.error('Failed to load West End archive shows:', e);
      archiveFetchedRef.current = false; // allow retry
    }
  }, [archiveHash]);

  const allShows = useMemo(() => {
    if (!archiveShows) return shows;
    const ids = new Set(shows.map(s => s.id));
    // The archive carries closed events too, for search; the list itself is plays and musicals.
    return [...shows, ...archiveShows.filter(s => !ids.has(s.id) && !isNonTheatricalGenre(s.genre))];
  }, [shows, archiveShows]);

  // Search finds comedy, dance and events as well: a reader typing "Nutcracker" here expects it.
  const searchPool = useMemo(() => {
    const ids = new Set(allShows.map(s => s.id));
    return [...allShows, ...[...eventShows, ...(archiveShows ?? []).filter(s => isNonTheatricalGenre(s.genre))]
      .filter(s => !ids.has(s.id) && ids.add(s.id))];
  }, [allShows, eventShows, archiveShows]);

  useEffect(() => {
    if (statusFilter === 'all' || statusFilter === 'closed' || searchQuery || scoreMode === 'audience') {
      fetchArchive();
    }
  }, [statusFilter, searchQuery, scoreMode, fetchArchive]);

  // Fuse.js — lazy-loaded on first search keystroke to reduce initial bundle
  const fuseRef = useRef<Fuse<WestEndShow> | null>(null);
  const fuseDataRef = useRef(searchPool);
  fuseDataRef.current = searchPool;

  // Rebuild the Fuse index once the archive lands so search includes closed shows
  useEffect(() => {
    if (archiveShows) fuseRef.current = null;
  }, [archiveShows]);

  const getFuse = useCallback(async () => {
    if (fuseRef.current) return fuseRef.current;
    const FuseModule = (await import('fuse.js/basic')).default;
    fuseRef.current = new FuseModule(fuseDataRef.current, {
      keys: [
        { name: 'title', weight: 0.6 },
        { name: 'venue', weight: 0.2 },
        { name: 'creativeTeamSearch', weight: 0.2 },
      ],
      threshold: 0.35,
      ignoreLocation: true,
      minMatchCharLength: 2,
      getFn: (obj, path) => {
        const key = Array.isArray(path) ? path[0] : path;
        if (key === 'creativeTeamSearch') {
          return creativeTeamSearchText(obj);
        }
        return FuseModule.config.getFn(obj, path);
      },
    });
    return fuseRef.current;
  }, []);

  // Async search results from lazy-loaded Fuse
  const [fuseResults, setFuseResults] = useState<WestEndShow[] | null>(null);
  useEffect(() => {
    if (!searchQuery) { setFuseResults(null); return; }
    let cancelled = false;
    getFuse().then(fuse => {
      if (!cancelled) {
        setFuseResults(fuse.search(searchQuery).map(r => r.item));
      }
    }).catch(() => { /* Fuse load failed — fallback to unfiltered results */ });
    return () => { cancelled = true; };
  }, [searchQuery, getFuse, archiveShows]);

  // Featured rows
  const topMusicals = useMemo(() => {
    return shows
      .filter(show => show.type === 'musical' && show.status === 'open' && show.criticScore?.score && weHasEnoughReviews(show))
      .sort((a, b) => (b.criticScore?.score || 0) - (a.criticScore?.score || 0));
  }, [shows]);

  const topPlays = useMemo(() => {
    return shows
      .filter(show => show.type === 'play' && show.status === 'open' && show.criticScore?.score && weHasEnoughReviews(show))
      .sort((a, b) => (b.criticScore?.score || 0) - (a.criticScore?.score || 0));
  }, [shows]);

  const closingSoonShows = useMemo(() => {
    return shows
      .filter(show => {
        if (show.status !== 'open' || !show.closingDate) return false;
        if (isRepeatedlyExtended(show)) return false; // BRO-7252: no announced closing
        const closing = new Date(show.closingDate);
        const diffDays = Math.ceil((closing.getTime() - nowMs) / (1000 * 60 * 60 * 24));
        return diffDays > 0 && diffDays <= 90 && weHasEnoughReviews(show);
      })
      .sort((a, b) => new Date(a.closingDate!).getTime() - new Date(b.closingDate!).getTime())
      .map(s => ({ ...s, subtitle: formatClosingLabelCompact(s, shortDate(s.closingDate!)), subtitleColor: 'text-amber-400' }));
  }, [shows, nowMs]);

  const bestOffWestEnd = useMemo(() => {
    return shows
      .filter(show => show.isOffWestEnd && show.status === 'open' && show.criticScore?.score && weHasEnoughReviews(show))
      .sort((a, b) => (b.criticScore?.score || 0) - (a.criticScore?.score || 0));
  }, [shows]);

  const olivierWinners = useMemo(() => {
    return shows
      .filter(show => show.status === 'open' && show.tags?.includes('olivier-winner') && show.criticScore?.score && weHasEnoughReviews(show))
      .sort((a, b) => (b.criticScore?.score || 0) - (a.criticScore?.score || 0));
  }, [shows]);

  const inPreviewsShows = useMemo(() => {
    return shows
      .filter(show => show.status === 'previews')
      .sort((a, b) => new Date(a.openingDate || '2099-01-01').getTime() - new Date(b.openingDate || '2099-01-01').getTime())
      .map(s => ({ ...s, subtitle: s.openingDate ? `Opens ${shortDate(s.openingDate)}` : undefined, subtitleColor: 'text-gray-400' }));
  }, [shows]);

  const { upcomingSoon, upcomingLater } = useMemo(() => {
    const cutoff = new Date(nowMs + 60 * 24 * 60 * 60 * 1000); // 60 days
    const upcoming = shows
      .filter(show => show.status === 'upcoming' && (show.previewsStartDate || show.openingDate))
      .sort((a, b) => new Date(a.previewsStartDate || a.openingDate).getTime() - new Date(b.previewsStartDate || b.openingDate).getTime())
      .map(s => {
        const startDate = s.previewsStartDate || s.openingDate;
        return { ...s, subtitle: startDate ? `Starts ${shortDate(startDate)}` : undefined, subtitleColor: 'text-gray-400' };
      });
    const soon = upcoming.filter(s => {
      const d = new Date(s.previewsStartDate || s.openingDate);
      return d <= cutoff;
    });
    const later = upcoming.filter(s => {
      const d = new Date(s.previewsStartDate || s.openingDate);
      return d > cutoff;
    });
    return { upcomingSoon: soon, upcomingLater: later };
  }, [shows, nowMs]);

  const kidsShows = useMemo(() => {
    return shows
      .filter(show => {
        if (show.status !== 'open') return false;
        const tags = show.tags?.map(t => t.toLowerCase()) || [];
        const ageRec = show.ageRecommendation?.toLowerCase() || '';
        // Exclude ages 10+ (not truly kid-friendly)
        if (ageRec.match(/ages\s*(1[0-9]|[2-9]\d)\+?/)) return false;
        return tags.includes('family') || ageRec.includes('ages 5') || ageRec.includes('ages 6') || ageRec.includes('ages 7') || ageRec.includes('ages 8') || ageRec.includes('all ages');
      })
      .sort((a, b) => (b.criticScore?.score || 0) - (a.criticScore?.score || 0));
  }, [shows]);

  const dateNightShows = useMemo(() => {
    return shows
      .filter(show => {
        if (show.status !== 'open') return false;
        const tags = show.tags?.map(t => t.toLowerCase()) || [];
        return tags.includes('romantic');
      })
      .sort((a, b) => (b.criticScore?.score || 0) - (a.criticScore?.score || 0));
  }, [shows]);

  const jukeboxMusicals = useMemo(() => {
    return shows
      .filter(show => (show.status === 'open' || show.status === 'upcoming' || show.status === 'previews') && show.tags?.includes('jukebox'))
      .sort((a, b) => (b.criticScore?.score || 0) - (a.criticScore?.score || 0));
  }, [shows]);

  // Themed shelves (Oliviers, lotteries, rush, kids, date night, jukebox) are
  // score-sorted, so without this they all led with the same top shows. Shows
  // already near the front of an earlier shelf move to the back (BRO-7462).
  // Ranked shelves keep their true order. Top Musicals, rendered above, only
  // seeds what counts as already seen.
  const featuredRows = useMemo(() => diversifyShelves<{
    title: string; subtitle: string; shows: WestEndShow[]; minCount?: number; viewAllHref?: string; diversify?: boolean;
  }>([
    { title: 'Top Musicals', subtitle: '', shows: topMusicals, minCount: 1 },
    { title: 'Top Plays', subtitle: 'Ranked by critical consensus', shows: topPlays },
    { title: 'Best Off-West End', subtitle: 'Top-rated shows outside the West End proper', shows: bestOffWestEnd },
    { title: 'Comedy, Dance & Events', subtitle: 'Stand-up, dance, magic and more on London stages', shows: eventShows, minCount: 1, viewAllHref: '/browse/london-comedy-dance-events' },
    // Opera has its own section, as on the Broadway homepage (below Best Off-Broadway).
    { title: 'Opera in London', subtitle: 'English National Opera and the Royal Opera House', shows: operaShows, minCount: 1, viewAllHref: '/opera' },
    { title: 'Beyond London', subtitle: 'Major UK productions outside the capital', shows: beyondLondonShows, minCount: 1, viewAllHref: '/browse/beyond-london' },
    { title: 'Olivier Award Winning Shows', subtitle: 'Current productions that have won Olivier Awards', shows: olivierWinners, diversify: true },
    { title: 'West End Lotteries', subtitle: 'Enter for a chance at discounted tickets', shows: lotteryShows, diversify: true },
    { title: 'Rush Tickets Available', subtitle: 'Same-day discount tickets, first come, first served', shows: rushShows, diversify: true },
    { title: 'In Previews', subtitle: 'Open now, reviews still coming in', shows: inPreviewsShows },
    { title: 'Opening Soon', subtitle: 'Starting in the next 60 days', shows: upcomingSoon },
    { title: 'Coming Up Later', subtitle: 'Announced productions further out', shows: upcomingLater },
    { title: 'Great for Kids', subtitle: 'Family-friendly shows for younger audiences', shows: kidsShows, diversify: true },
    { title: 'Perfect for Date Night', subtitle: 'Romantic shows to see with someone special', shows: dateNightShows, diversify: true },
    { title: 'Jukebox Musicals', subtitle: 'Shows built around classic pop and rock catalogues', shows: jukeboxMusicals, diversify: true },
    { title: 'Closing Soon', subtitle: 'Last chance: these shows end within 90 days', shows: closingSoonShows },
  ], { maxVisible: SHELF_MAX_ITEMS }).slice(1), [topMusicals, topPlays, bestOffWestEnd, eventShows, operaShows, beyondLondonShows, olivierWinners, lotteryShows, rushShows, inPreviewsShows, upcomingSoon, upcomingLater, kidsShows, dateNightShows, jukeboxMusicals, closingSoonShows]);

  const filteredAndSortedShows = useMemo(() => {
    // fuseResults is null while Fuse.js loads — fall through to normal filtering (avoids empty flash)
    if (searchQuery && fuseResults !== null) {
      let searchResults = fuseResults;
      if (venueFilter === 'west-end-only') {
        searchResults = searchResults.filter(show => !show.isOffWestEnd);
      }
      return searchResults;
    }

    let result = allShows.filter(show => {
      if (scoreMode === 'audience') {
        return show.audienceCombinedScore !== null && show.status !== 'previews';
      } else {
        // Only show shows with enough reviews for a score, plus previews/upcoming in "all" view
        if (show.status === 'previews' || show.status === 'upcoming') {
          // Previews/upcoming only visible when explicitly filtering for them or "all"
          return statusFilter === 'previews' || statusFilter === 'all';
        }
        // Open and closed shows: require minimum reviews for a score
        return show.criticScore && weHasEnoughReviews(show);
      }
    });

    // Status filter
    if (statusFilter !== 'all') {
      result = result.filter(show => show.status === statusFilter);
    }

    // Type filter — explicit per-type match (was a musical/non-musical binary
    // until opera joined the type set).
    if (type !== 'all') {
      result = result.filter(show => show.type === type);
    }

    // Venue filter (Off-West End)
    if (venueFilter === 'west-end-only') {
      result = result.filter(show => !show.isOffWestEnd);
    }

    // Sort
    result.sort((a, b) => {
      switch (sort) {
        case 'score_desc': {
          if (scoreMode === 'audience') {
            const aAud = (a.status === 'previews') ? -1 : (audienceSortScore(a) ?? -1);
            const bAud = (b.status === 'previews') ? -1 : (audienceSortScore(b) ?? -1);
            return bAud - aAud;
          }
          const aHasEnough = weHasEnoughReviews(a);
          const bHasEnough = weHasEnoughReviews(b);
          const aScore = (a.status === 'previews' || !aHasEnough) ? -1 : (a.criticScore?.score ?? -1);
          const bScore = (b.status === 'previews' || !bHasEnough) ? -1 : (b.criticScore?.score ?? -1);
          return bScore - aScore;
        }
        case 'score_asc': {
          if (scoreMode === 'audience') {
            const aAud = (a.status === 'previews') ? Infinity : (audienceSortScore(a) ?? Infinity);
            const bAud = (b.status === 'previews') ? Infinity : (audienceSortScore(b) ?? Infinity);
            return aAud - bAud;
          }
          const aHasEnough = weHasEnoughReviews(a);
          const bHasEnough = weHasEnoughReviews(b);
          const aScore = (a.status === 'previews' || !aHasEnough) ? Infinity : (a.criticScore?.score ?? Infinity);
          const bScore = (b.status === 'previews' || !bHasEnough) ? Infinity : (b.criticScore?.score ?? Infinity);
          return aScore - bScore;
        }
        case 'audience_buzz': {
          const aScore = (a.status === 'previews') ? -1 : (audienceSortScore(a) ?? -1);
          const bScore = (b.status === 'previews') ? -1 : (audienceSortScore(b) ?? -1);
          return bScore - aScore;
        }
        case 'audience_asc': {
          const aScore = (a.status === 'previews') ? Infinity : (audienceSortScore(a) ?? Infinity);
          const bScore = (b.status === 'previews') ? Infinity : (audienceSortScore(b) ?? Infinity);
          return aScore - bScore;
        }
        case 'alpha':
          return a.title.toLowerCase().localeCompare(b.title.toLowerCase());
        case 'reviews':
        case 'top_reviews':
        case 'audience_reviews':
          return comparePanelSort(sort, a, b);
        case 'alpha_desc':
          return b.title.toLowerCase().localeCompare(a.title.toLowerCase());
        case 'recent_asc':
          if (!a.openingDate && !b.openingDate) return 0;
          if (!a.openingDate) return 1;
          if (!b.openingDate) return -1;
          return new Date(a.openingDate).getTime() - new Date(b.openingDate).getTime();
        case 'recent':
        default:
          if (!a.openingDate && !b.openingDate) return 0;
          if (!a.openingDate) return 1;
          if (!b.openingDate) return -1;
          return new Date(b.openingDate).getTime() - new Date(a.openingDate).getTime();
      }
    });

    return result;
  }, [allShows, fuseResults, statusFilter, type, searchQuery, sort, scoreMode, venueFilter]);

  const panelSingleGroups = useMemo(
    () => [TYPE_GROUP, buildStatusGroup(STATUS_OPTIONS_WITH_PREVIEWS)],
    [],
  );
  const panelSingleValueOverrides = useMemo(
    () => ({ type, status }),
    [type, status],
  );
  const setPanelSingleValue = useCallback(
    (paramKey: string, value: string) => {
      const group = panelSingleGroups.find((g) => g.paramKey === paramKey);
      if (group && value === group.defaultValue) {
        updateParams({ [paramKey]: null });
      } else {
        updateParams({ [paramKey]: value });
      }
    },
    [panelSingleGroups, updateParams],
  );
  const panel = usePanelFilters({
    category: 'west-end',
    shows: filteredAndSortedShows,
    awardWinnerSets,
    scoreMode,
    singleGroups: panelSingleGroups,
    singleValueOverrides: panelSingleValueOverrides,
    onSetSingleValueOverride: setPanelSingleValue,
  });
  const [isPanelOpen, setIsPanelOpen] = useState(false);
  const showListEmptyState = getShowListEmptyState({
    filteredCount: panel.filteredShows.length,
    archiveLoaded: archiveShows !== null,
    statusFilter,
    hasSearchQuery: !!searchQuery || scoreMode === 'audience',
  });

  // Single-writer clearAll (avoids URL race between window.history.replaceState
  // in startTransition + router.replace). See HomePageClient note.
  const handlePanelClearAll = useCallback(() => {
    setFilters((prev) => ({
      ...prev,
      type: DEFAULT_TYPE,
      status: DEFAULT_STATUS,
      // The panel's own sort (BRO-8901) resets with the rest of the panel.
      sort: isPanelSort(prev.sort) ? DEFAULT_SORT : prev.sort,
    }));
    const live = new URLSearchParams(window.location.search);
    Array.from(PANEL_PARAM_KEYS).forEach((k) => live.delete(k));
    if (isPanelSort(live.get('sort'))) live.delete('sort');
    const qs = live.toString();
    replaceLocationSearch(qs ? `/west-end?${qs}` : '/west-end');
  }, []);

  const shouldHideStatus = statusFilter !== 'all';

  return (
    <div className={`max-w-3xl mx-auto px-4 sm:px-6 ${skipAboveFold ? 'pb-5 sm:pb-12' : 'py-5 sm:py-12'}`}>
      {/* Hero + Top Musicals shelf — rendered server-side (page.tsx) when
          skipAboveFold, so the LCP poster is in static HTML. See #317. */}
      {!skipAboveFold && (
        <>
          <div className="mb-4 sm:mb-8">
            <h1 className="hidden sm:block text-5xl lg:text-6xl font-extrabold text-white mb-3 tracking-tight">
              WestEnd<span className="bg-gradient-to-r from-pink-400 to-pink-500 bg-clip-text text-transparent">Scorecard</span><span className="ml-2 align-middle inline-block text-[10px] sm:text-xs font-bold uppercase tracking-wider text-pink-400 border border-pink-400/30 bg-pink-400/10 rounded px-1.5 py-0.5 relative -top-3 sm:-top-4">Beta</span>
            </h1>
            <p className="text-gray-400 text-lg sm:text-xl">
              Every show. Every review. One score.
            </p>
            <p className="text-fg-muted text-sm sm:text-base mt-1">
              {scoredShows} scored shows. {totalReviews.toLocaleString()} critic reviews. And counting.
            </p>
          </div>

          {topMusicals.length > 0 && (
            <section className="mb-4 sm:mb-6">
              <div className="flex items-center justify-between mb-1">
                <h2 className="text-base font-bold text-white">Top Musicals</h2>
              </div>
              <p className="text-xs text-fg-muted mb-2">Ranked by critical consensus</p>
              <ScrollRow>
                {topMusicals.map((show, index) => (
                  <MiniShowCard key={show.id} show={show} priority={index === 0} eager={index < 4} />
                ))}
              </ScrollRow>
            </section>
          )}
        </>
      )}

      {/* Search */}
      <div id="search" className="relative mb-2 scroll-mt-24" role="search">
        <label htmlFor="we-show-search" className="sr-only">Search West End shows</label>
        <div className="absolute inset-y-0 left-4 flex items-center pointer-events-none">
          <SearchIcon />
        </div>
        <input
          id="we-show-search"
          type="search"
          placeholder="Search shows, venues, directors..."
          value={searchInput}
          onChange={(e) => {
            const val = e.target.value;
            setSearchInput(val);
            updateParams({ q: val });
          }}
          className="search-input pl-12 pr-14 focus-visible:outline-none"
          autoComplete="off"
        />
        <div className="absolute inset-y-0 right-2 flex items-center">
          <FilterButton
            activeCount={panel.activeCount + (isPanelSort(sort) ? 1 : 0)}
            isOpen={isPanelOpen}
            onClick={() => setIsPanelOpen((v) => !v)}
            controlsId="advanced-filter-panel"
          />
        </div>
      </div>

      <div className="mb-2 sm:mb-4">
        <ActiveFilterChips
          chips={withPanelSortChip(panel.chips, sort)}
          onRemove={(key) => (key === PANEL_SORT_CHIP_KEY ? updateParams({ sort: null }) : panel.removeChip(key))}
          onClearAll={handlePanelClearAll}
        />
      </div>

      <FilterPanel
        isOpen={isPanelOpen}
        onClose={() => setIsPanelOpen(false)}
        selectedByGroup={panel.selectedByGroup}
        onToggle={panel.toggleOption}
        singleGroups={panelSingleGroups}
        singleValueByGroup={panel.singleValueByGroup}
        onSetSingleValue={panel.setSingleValue}
        dateRanges={panel.dateRanges}
        onDateRangesChange={panel.setDateRanges}
        onClearAll={handlePanelClearAll}
        resultCount={panel.filteredShows.length}
        panelSort={{ value: sort, onChange: (next) => updateParams({ sort: next }) }}
        groups={panel.filterGroups}
      />

      {/* Market + Type Filter Row */}
      <div className="flex items-center gap-2 sm:gap-4 mb-4">
        <MarketFilterBar
          pair="london"
          activeMarket="west-end"
          primaryCount={marketOpenCounts.westEnd}
          secondaryCount={marketOpenCounts.offWestEnd}
          typeValue={type}
          onTypeChange={(t) => updateParams({ type: t })}
        />

        <ScoreToggle
          value={scoreMode}
          onChange={(key) => {
            if (key === 'audience') {
              // Land on the sort value that matches what's actually displayed —
              // score_desc's audience-mode branch already sorts by audience score,
              // which left CRITICS visually active while AUDIENCE sat inert
              // (task #592/#30, same bug homepage already fixed this way).
              updateParams({ scoreMode: key, sort: 'audience_buzz' });
            } else {
              updateParams({ scoreMode: key });
            }
          }}
          className="flex-shrink-0"
        />
      </div>

      {/* Venue Filter */}
      {shows.some(s => s.isOffWestEnd) && (
        <div className="flex items-center gap-2 mb-3 text-sm">
          <ToggleBar
            label="VENUE:"
            options={[
              { value: 'all' as const, label: 'ALL LONDON' },
              { value: 'west-end-only' as const, label: 'WEST END ONLY' },
            ]}
            value={venueFilter}
            onChange={(v) => updateParams({ venue: v === 'all' ? null : v })}
            ariaLabel="Filter by venue type"
          />
        </div>
      )}

      {/* Status & Sort Filters */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 sm:gap-3 mb-4 sm:mb-6 text-sm">
        <ToggleBar
          label="STATUS:"
          options={[
            { value: 'now_playing' as StatusParam, label: 'PLAYING' },
            { value: 'previews' as StatusParam, label: 'PREVIEWS' },
            { value: 'all' as StatusParam, label: 'ALL' },
            { value: 'closed' as StatusParam, label: 'CLOSED' },
          ]}
          value={status}
          onChange={(s) => updateParams({ status: s })}
          ariaLabel="Filter by status"
        />

        <ToggleBar
          label="SORT:"
          options={[
            {
              value: 'recent' as SortParam,
              label: `NEWEST ${getSortArrow('recent', sort)}`.trim(),
              title: sort === 'recent' ? 'Sorted newest first, click to reverse' : sort === 'recent_asc' ? 'Sorted oldest first, click to reverse' : 'Click to sort by opening date',
            },
            {
              value: 'score_desc' as SortParam,
              label: `CRITICS ${getSortArrow('score_desc', sort)}`.trim(),
              title: (() => {
                const scoreLabel = scoreMode === 'audience' ? 'audience score' : 'critic score';
                if (sort === 'score_desc') return `Sorted by ${scoreLabel}, highest first, click to reverse`;
                if (sort === 'score_asc') return `Sorted by ${scoreLabel}, lowest first, click to reverse`;
                return `Click to sort by ${scoreLabel}`;
              })(),
            },
            {
              value: 'audience_buzz' as SortParam,
              label: `AUDIENCE ${getSortArrow('audience_buzz', sort)}`.trim(),
              title: sort === 'audience_buzz' ? 'Sorted by audience score, highest first, click to reverse' : sort === 'audience_asc' ? 'Sorted by audience score, lowest first, click to reverse' : 'Click to sort by audience score',
            },
            {
              value: 'alpha' as SortParam,
              label: `A-Z ${getSortArrow('alpha', sort)}`.trim(),
              title: sort === 'alpha' ? 'Sorted alphabetically, A to Z, click to reverse' : sort === 'alpha_desc' ? 'Sorted alphabetically, Z to A, click to reverse' : 'Click to sort alphabetically',
            },
          ]}
          value={normalizeSort(sort) as SortParam}
          onChange={(s) => updateParams({ sort: getNextSort(s, sort) })}
          ariaLabel="Sort shows"
        />
      </div>

      {/* Critics and publications the search names, as the first results (BRO-9577) */}
      <PeopleSearchStrip query={searchQuery} />
      {/* Show List */}
      <h2 className="sr-only">West End Shows</h2>
      <WindowedShowCardList shows={panel.filteredShows} hideStatus={shouldHideStatus} scoreMode={scoreMode} ariaLabel="West End shows" />

      {showListEmptyState === 'loading' && (
        <div className="space-y-3" role="status" aria-label="Loading shows">
          {[1, 2, 3, 4, 5].map(i => (
            <div key={i} className="animate-pulse h-24 bg-surface-overlay rounded-xl" />
          ))}
        </div>
      )}

      {showListEmptyState === 'empty' && (
        <div className="card text-center py-16 px-6" role="status" aria-live="polite">
          <div className="w-16 h-16 rounded-full bg-surface-overlay mx-auto mb-4 flex items-center justify-center">
            <svg className="w-8 h-8 text-fg-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
          </div>
          <h3 className="text-lg font-semibold text-white mb-2">No shows found</h3>
          <p className="text-gray-400 mb-6 max-w-sm mx-auto">
            {searchInput
              ? `No shows match "${searchInput}". Try adjusting your search or filters.`
              : 'No shows match your current filters.'}
          </p>
          <button
            onClick={clearAllFilters}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-pill bg-brand/10 text-brand hover:bg-brand/20 transition-colors text-sm font-semibold"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            Reset filters
          </button>
        </div>
      )}

      <div className="mt-8 flex items-baseline justify-between text-sm text-gray-400">
        <span>{panel.filteredShows.length} {panel.filteredShows.length === 1 ? 'show' : 'shows'}</span>
        <Link href="/methodology" prefetch={false} className="text-brand hover:text-brand-hover transition-colors">
          How scores work →
        </Link>
      </div>

      {/* Score Legend */}
      {scoreMode === 'audience' ? (
        <div className="flex flex-wrap items-center justify-center gap-4 mt-8 mb-4 text-xs text-gray-400">
          <div className="flex items-center gap-1.5 cursor-help" title="Audiences love it">
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: '#22c55e' }}></div>
            <span>A+/A Loving It</span>
          </div>
          <div className="flex items-center gap-1.5 cursor-help" title="Strong audience reception">
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: '#14b8a6' }}></div>
            <span>A-/B+ Liking It</span>
          </div>
          <div className="flex items-center gap-1.5 cursor-help" title="Mixed audience reception">
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: '#d97706' }}></div>
            <span>B/B- Shrugging</span>
          </div>
          <div className="flex items-center gap-1.5 cursor-help" title="Below-average reception">
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: '#ef4444' }}></div>
            <span>C+/C/C- Disliking It</span>
          </div>
          <div className="flex items-center gap-1.5 cursor-help" title="Very poor reception">
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: '#ef4444' }}></div>
            <span>D/F Loathing It</span>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-center gap-4 mt-8 mb-4 text-xs text-gray-400">
          <div className="flex items-center gap-1.5 cursor-help" title={SCORE_TIERS.mustSee.tooltip}>
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: SCORE_TIERS.mustSee.color, boxShadow: '0 0 6px rgba(255, 215, 0, 0.5)' }}></div>
            <span>{getScoreTierRange('mustSee', 'west-end')} {SCORE_TIERS.mustSee.label}</span>
          </div>
          <div className="flex items-center gap-1.5 cursor-help" title={SCORE_TIERS.recommended.tooltip}>
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: SCORE_TIERS.recommended.color }}></div>
            <span>{getScoreTierRange('recommended', 'west-end')} {SCORE_TIERS.recommended.label}</span>
          </div>
          <div className="flex items-center gap-1.5 cursor-help" title={SCORE_TIERS.worthSeeing.tooltip}>
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: SCORE_TIERS.worthSeeing.color }}></div>
            <span>{getScoreTierRange('worthSeeing', 'west-end')} {SCORE_TIERS.worthSeeing.label}</span>
          </div>
          <div className="flex items-center gap-1.5 cursor-help" title={SCORE_TIERS.skippable.tooltip}>
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: SCORE_TIERS.skippable.color }}></div>
            <span>{getScoreTierRange('skippable', 'west-end')} {SCORE_TIERS.skippable.label}</span>
          </div>
          <div className="flex items-center gap-1.5 cursor-help" title={SCORE_TIERS.stayAway.tooltip}>
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: SCORE_TIERS.stayAway.color }}></div>
            <span>{getScoreTierRange('stayAway', 'west-end')} {SCORE_TIERS.stayAway.label}</span>
          </div>
        </div>
      )}

      {/* Featured Rows */}
      <div className="mt-8 pt-8 border-t border-white/5">
        {featuredRows.map(({ diversify: _diversify, minCount, ...row }) => (
          <FeaturedRow key={row.title} {...row} minShows={minCount} />
        ))}
      </div>

      {/* Off-West End cross-promo link */}
      <div className="mt-8 pt-4 border-t border-white/5 text-center">
        <Link href="/off-west-end" className="text-sm text-violet-400 hover:text-violet-300 transition-colors">
          View all Off-West End shows →
        </Link>
      </div>
    </div>
  );
}

// Main export with Suspense boundary for useSearchParams
export default function WestEndPageClient(props: WestEndPageClientProps) {
  return (
    <Suspense fallback={
      <div className={`max-w-3xl mx-auto px-4 sm:px-6 ${props.skipAboveFold ? 'pb-8 sm:pb-12' : 'py-8 sm:py-12'}`}>
        {!props.skipAboveFold && (
          <div className="mb-8 sm:mb-10">
            <div className="text-4xl sm:text-6xl font-extrabold text-white mb-3 tracking-tight" aria-hidden="true">
              WestEnd<span className="bg-gradient-to-r from-pink-400 to-pink-500 bg-clip-text text-transparent">Scorecard</span><span className="ml-2 align-middle inline-block text-[10px] sm:text-xs font-bold uppercase tracking-wider text-pink-400 border border-pink-400/30 bg-pink-400/10 rounded px-1.5 py-0.5 relative -top-3 sm:-top-4">Beta</span>
            </div>
            <p className="text-gray-400 text-lg sm:text-xl">
              Every show. Every review. One score.
            </p>
          </div>
        )}
        <div className="animate-pulse space-y-4">
          <div className="h-12 bg-surface-overlay rounded-xl"></div>
          <div className="h-8 bg-surface-overlay rounded w-3/4"></div>
          <div className="space-y-3">
            {[1, 2, 3].map(i => (
              <div key={i} className="h-24 bg-surface-overlay rounded-xl"></div>
            ))}
          </div>
        </div>
      </div>
    }>
      <WestEndPageInner {...props} />
    </Suspense>
  );
}
