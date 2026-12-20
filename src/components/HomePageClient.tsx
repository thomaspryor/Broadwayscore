'use client';

import { isRepeatedlyExtended } from '@/lib/closing-label';
import { useMemo, useCallback, useState, useRef, useEffect, startTransition, Suspense, lazy } from 'react';
import { audienceSortScore } from '@/lib/audience-grade-utils';
import { replaceLocationSearch } from '@/lib/hooks/useLocationSearch';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import type Fuse from 'fuse.js';
import { SCORE_TIERS, getScoreTierRange, ToggleBar, ScoreToggle, ShowListCard, MiniShowCard } from '@/components/show-cards';
import FeaturedSpot from '@/components/FeaturedSpot';
import MarketFilterBar from '@/components/MarketFilterBar';

import type { ScoreModeParam } from '@/components/show-cards';
import type { AwardWinnerSets } from '@/lib/data-awards';
import { FilterButton } from '@/components/filters/FilterButton';
import { FilterPanel } from '@/components/filters/FilterPanel';
import { ActiveFilterChips } from '@/components/filters/ActiveFilterChips';
import { TYPE_GROUP, buildStatusGroup, STATUS_OPTIONS_BROADWAY, PANEL_PARAM_KEYS } from '@/components/filters/filter-ui-config';
import { usePanelFilters } from '@/lib/hooks/usePanelFilters';
import { getShowListEmptyState } from '@/lib/show-list-empty-state';
import ScrollRow from '@/components/ScrollRow';
import AppPromoCard from '@/components/AppPromoCard';
import { useHydrationSafeNow } from '@/hooks/useHydrationSafeNow';
import { displaysCriticScore } from '@/lib/critic-score-display';
import type { HomepageExtra } from '@/lib/homepage-extra';
import { LazyChunkBoundary } from '@/components/ui/LazyChunk';
import { PANEL_SORT_CHIP_KEY, comparePanelSort, isPanelSort, withPanelSortChip } from '@/lib/panel-sorts';
import PeopleSearchStrip from '@/components/PeopleSearchStrip';

// Lazy-load below-fold email capture to reduce initial hydration cost
const FooterEmailCapture = lazy(() => import('@/components/FooterEmailCapture'));
const HomepageExplainerShelf = lazy(() => import('@/components/HomepageExplainerShelf'));

export interface FeaturedRowData {
  title: string;
  shows: HomepageShow[];
  viewAllHref: string;
  minCount?: number;
}

// Serialized show data passed from server component
export interface HomepageShow {
  id: string;
  slug: string;
  title: string;
  venue: string;
  openingDate: string;
  closingDate?: string;
  status: string;
  type: string;
  isRevival?: boolean;
  season?: string;
  tags?: string[];
  ageRecommendation?: string;
  creativeTeam?: Array<{ name: string; role: string }>;
  reviewYearNote?: string;
  images?: { thumbnail?: string; poster?: string; hero?: string };
  criticScore?: { score?: number; reviewCount?: number; tier1Count?: number; tier2Count?: number };
  // Pre-computed server-side (avoids importing data-audience.ts on client)
  audienceCombinedScore: number | null;
  audienceSmallSample?: boolean;
  /** Active audience reviews across platforms, for the panel's "Most audience reviews" sort (BRO-8901). */
  audienceReviewCount?: number;
  audienceGrade: { grade: string; label: string; color: string; textColor: string; tooltip: string } | null;
  category?: string;
  subtitle?: string;
  subtitleColor?: string;
}

interface HomePageClientProps {
  /** Server Date.now() at render; date-derived rows use it until mount (BRO-5419). */
  renderedAt: number;
  shows: HomepageShow[];
  archiveHash?: string;
  upcomingShows: HomepageShow[];
  totalShows: number;
  totalReviews: number;
  totalCritics?: number;
  totalOutlets?: number;
  skipHero?: boolean;
  skipFirstMusicals?: boolean;
  /** Open-show counts for the market pills (stable across filter state) */
  marketOpenCounts: { broadway: number; broadwayPlus: number; offBroadway: number };
  /** Pre-computed award winner ID arrays (avoids client-side awards.json import) */
  awardWinnerSets?: AwardWinnerSets;
  /** Tony predictions track-record headline (server-computed for the FeaturedSpot promo) */
  tonyTrackRecord?: { pct: number; hits: number; cells: number; seasons: number };
  /** Whether the homepage Tony promo should render (auto-hides post-ceremony) */
  tonyPromoActive?: boolean;
  /** Season the Tony promo links to (same one tonyPromoActive gates on) */
  tonyPromoSeason?: { ceremonyYear: number; label: string; ceremonyShort?: string };
  btcPromoActive?: boolean;
}

// URL parameter values
type StatusParam = 'now_playing' | 'closed' | 'upcoming' | 'closing_soon' | 'all';
type SortParam = 'recent' | 'recent_asc' | 'score_desc' | 'score_asc' | 'alpha' | 'alpha_desc' | 'audience_buzz' | 'audience_asc' | 'reviews' | 'top_reviews' | 'audience_reviews';
type TypeParam = 'all' | 'musical' | 'play' | 'opera';
// Internal filter values
type StatusFilter = 'all' | 'open' | 'closed' | 'previews' | 'closing_soon';

// Defaults
const DEFAULT_STATUS: StatusParam = 'now_playing';
const DEFAULT_SORT: SortParam = 'recent';
const DEFAULT_TYPE: TypeParam = 'all';
const DEFAULT_SCORE_MODE: ScoreModeParam = 'critics';

// Map URL params to internal values
const statusParamToFilter: Record<StatusParam, StatusFilter> = {
  now_playing: 'open',
  closed: 'closed',
  upcoming: 'previews',
  closing_soon: 'closing_soon',
  all: 'all',
};

const INITIAL_SHOW_COUNT = 20;

function SearchIcon() {
  return (
    <svg className="w-5 h-5 text-fg-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
    </svg>
  );
}

function ChevronRightIcon() {
  return (
    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
    </svg>
  );
}

function ShowCardList({ shows, hideStatus, scoreMode }: { shows: HomepageShow[]; hideStatus: boolean; scoreMode: ScoreModeParam }) {
  const [visibleCount, setVisibleCount] = useState(INITIAL_SHOW_COUNT);
  const sentinelRef = useRef<HTMLDivElement>(null);

  // Reset visible count when shows change (filter/sort)
  useEffect(() => {
    setVisibleCount(INITIAL_SHOW_COUNT);
  }, [shows]);

  // IntersectionObserver to load more cards as user scrolls
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || visibleCount >= shows.length) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setVisibleCount(prev => Math.min(prev + 20, shows.length));
        }
      },
      { rootMargin: '400px' }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [visibleCount, shows.length]);

  const visibleShows = shows.length <= INITIAL_SHOW_COUNT ? shows : shows.slice(0, visibleCount);

  return (
    <div className="space-y-3" role="list" aria-label="Broadway shows">
      {visibleShows.map((show, index) => (
        <ShowListCard key={show.id} show={show} index={index} hideStatus={hideStatus} scoreMode={scoreMode} showCategoryBadge />
      ))}
      {visibleCount < shows.length && (
        <div ref={sentinelRef} className="h-px" aria-hidden="true" />
      )}
    </div>
  );
}

// Lazy-render section — only renders children when scrolled into view
function LazySection({ children, fallbackHeight = '200px' }: { children: React.ReactNode; fallbackHeight?: string }) {
  const [isVisible, setIsVisible] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setIsVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' }
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  if (isVisible) return <>{children}</>;

  return <div ref={ref} style={{ minHeight: fallbackHeight }} />;
}

// Shelves and Off-Broadway/West End search entries ship as a static file
// (src/app/homepage-extra.json) instead of inline flight data (BRO-6278).
const NO_SHOWS: HomepageShow[] = [];
let extraPromise: Promise<HomepageExtra | null> | null = null;
function loadHomepageExtra(): Promise<HomepageExtra | null> {
  if (!extraPromise) {
    extraPromise = fetch('/homepage-extra.json')
      .then(r => {
        if (!r.ok) throw new Error(`homepage-extra.json HTTP ${r.status}`);
        return r.json() as Promise<HomepageExtra>;
      })
      .catch((e) => {
        console.error('Failed to load homepage-extra.json:', e);
        extraPromise = null; // allow retry on the next trigger
        return null;
      });
  }
  return extraPromise;
}

// Rendered inside LazySection: fires once the section scrolls into view.
function OnVisible({ onVisible }: { onVisible: () => void }) {
  useEffect(() => { onVisible(); }, [onVisible]);
  return null;
}

// Featured row with horizontal scroll
function FeaturedRow({ title, shows, viewAllHref, minCount = 4 }: { title: string; shows: HomepageShow[]; viewAllHref?: string; minCount?: number }) {
  if (shows.length < minCount) return null;

  return (
    <section className="mb-6">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-base font-bold text-white">
          {viewAllHref ? (
            <Link href={viewAllHref} prefetch={false} className="hover:text-brand transition-colors">
              {title}
            </Link>
          ) : (
            title
          )}
        </h2>
        {viewAllHref && (
          <Link
            href={viewAllHref}
            prefetch={false}
            className="flex items-center gap-1 text-xs text-gray-400 hover:text-brand transition-colors"
          >
            See all <ChevronRightIcon />
          </Link>
        )}
      </div>
      <ScrollRow>
        {shows.map((show, index) => (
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
      status: (['now_playing', 'closed', 'upcoming', 'closing_soon', 'all'].includes(initialSearchParams.get('status') as string)
        ? initialSearchParams.get('status') as StatusParam : DEFAULT_STATUS),
      sort: (['recent', 'recent_asc', 'score_desc', 'score_asc', 'alpha', 'alpha_desc', 'audience_buzz', 'audience_asc', 'reviews', 'top_reviews', 'audience_reviews'].includes(initialSearchParams.get('sort') as string)
        ? initialSearchParams.get('sort') as SortParam : DEFAULT_SORT),
      type: (['all', 'musical', 'play', 'opera'].includes(initialSearchParams.get('type') as string)
        ? initialSearchParams.get('type') as TypeParam : DEFAULT_TYPE),
      scoreMode: (['critics', 'audience'].includes(initialSearchParams.get('scoreMode') as string)
        ? initialSearchParams.get('scoreMode') as ScoreModeParam : DEFAULT_SCORE_MODE),
      q: initialSearchParams.get('q') || '',
      // Off-Broadway picks toggle — the grid mixes in a small curated set of
      // notable OB shows (src/lib/homepage-notability.ts); 'hidden' removes them.
      obPicks: (initialSearchParams.get('obPicks') === 'hidden' ? 'hidden' : 'shown') as 'shown' | 'hidden',
  };
}

// Inner component that uses searchParams
function HomePageInner({ shows, archiveHash, upcomingShows, totalShows, totalReviews, totalCritics = 0, totalOutlets = 0, skipHero, skipFirstMusicals, marketOpenCounts, awardWinnerSets, tonyTrackRecord, tonyPromoActive, tonyPromoSeason, btcPromoActive, renderedAt }: HomePageClientProps) {
  const nowMs = useHydrationSafeNow(renderedAt);

  // Local state for instant updates (no full-page reload)
  const [filters, setFilters] = useState(() => filtersFromParams(new URLSearchParams()));

  // Legacy redirect: `/?offBway=true` used to switch the list to Off-Broadway in place.
  // The new pattern routes to /off-broadway instead. Preserve any other query params
  // (sort, type, q, scoreMode) so shared links like /?offBway=true&sort=alpha still work.
  const router = useRouter();
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('offBway') === 'true') {
      params.delete('offBway');
      const qs = params.toString();
      router.replace(qs ? `/off-broadway?${qs}` : '/off-broadway');
    }
  }, [router]);

  // Archive shows — lazy-loaded on demand when user filters to all/closed or searches
  const [archiveShows, setArchiveShows] = useState<HomepageShow[] | null>(null);
  // Closed West End shows — search-only, never merged into the grid (which is
  // Broadway + notable OB). Kept off the inline payload because the West End
  // historical backfill grows it by a season at a time (BRO-4872).
  const [westEndArchiveShows, setWestEndArchiveShows] = useState<HomepageShow[] | null>(null);
  const archiveFetchedRef = useRef(false);
  const westEndArchiveFetchedRef = useRef(false);

  // Each archive loads and retries on its own: a failed West End fetch only
  // drops closed London shows from search and must not hold back the Broadway
  // archive (closed grid), and vice versa. A failure clears its ref so the
  // next trigger (keystroke / status change) retries just that file.
  const fetchArchive = useCallback(async () => {
    const needBroadway = !archiveFetchedRef.current;
    const needWestEnd = !westEndArchiveFetchedRef.current;
    if (!needBroadway && !needWestEnd) return;
    archiveFetchedRef.current = true;
    westEndArchiveFetchedRef.current = true;
    const cacheBust = archiveHash ? `?v=${archiveHash}` : '';
    const load = (file: string, ref: { current: boolean }) =>
      fetch(`/data/${file}${cacheBust}`)
        .then(r => {
          if (!r.ok) throw new Error(`${file} HTTP ${r.status}`);
          return r.json() as Promise<HomepageShow[]>;
        })
        .catch((e) => {
          console.error(`Failed to load ${file}:`, e);
          ref.current = false; // allow retry
          return null;
        });
    const [data, weData] = await Promise.all([
      needBroadway ? load('homepage-archive.json', archiveFetchedRef) : null,
      needWestEnd ? load('west-end-archive.json', westEndArchiveFetchedRef) : null,
    ]);
    // Set together (batched) so one Fuse index rebuild sees both.
    if (weData) setWestEndArchiveShows(weData);
    if (data) setArchiveShows(data);
  }, [archiveHash]);

  // Shelves + Off-Broadway/West End search entries (BRO-6278). Served as a
  // static file instead of inlined flight data; see src/lib/homepage-extra.ts.
  const [extraData, setExtraData] = useState<HomepageExtra | null>(null);
  // extraTries counts requests, so a failed fetch can be retried by the next
  // trigger (scroll into view or a search keystroke) instead of staying empty.
  const [extraTries, setExtraTries] = useState(0);
  const wantExtra = useCallback(() => setExtraTries(n => (n === 0 ? 1 : n)), []);
  const retryExtra = useCallback(() => setExtraTries(n => n + 1), []);
  useEffect(() => {
    if (!extraTries || extraData) return;
    let cancelled = false;
    loadHomepageExtra().then(data => { if (!cancelled && data) setExtraData(data); });
    return () => { cancelled = true; };
  }, [extraTries, extraData]);
  const offBroadwayShows = extraData?.offBroadwayShows ?? NO_SHOWS;
  const westEndShows = extraData?.westEndShows ?? NO_SHOWS;
  const featuredRows = extraData?.featuredRows ?? [];

  const allShows = useMemo(() => {
    if (archiveShows) {
      const ids = new Set(shows.map(s => s.id));
      return [...shows, ...archiveShows.filter(s => !ids.has(s.id))];
    }
    return shows;
  }, [shows, archiveShows]);

  // Separate synchronous state for search input to avoid startTransition dropping keystrokes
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
  const obPicks = filters.obPicks;
  // Split Broadway+/Bway-only pills only render when curated OB picks are
  // actually IN the grid — a split pill is a lie otherwise. Previews/upcoming
  // shows are excluded from the grid below, so exclude them here too.
  const hasObPicks = useMemo(
    () => shows.some(s => s.category === 'off-broadway' && s.status !== 'previews' && s.status !== 'upcoming'),
    [shows],
  );

  // Internal status filter value
  const statusFilter = statusParamToFilter[status];

  // Update state + URL without reload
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
            key === 'obPicks' ? 'shown' : '';
        } else {
          (next as Record<string, string>)[key] = value;
        }
      }

      // Sync to URL without triggering navigation. Preserve unknown params
      // (e.g. panel filters: production/awards/score_tier/genre/tickets/years)
      // so the panel state survives inline-filter changes.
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
      setOrDelete('obPicks', next.obPicks, next.obPicks !== 'hidden');

      const paramString = urlParams.toString();
      replaceLocationSearch(paramString ? `/?${paramString}` : '/');

      setFilters(next);
    });
  }, []);

  // Clear all filters
  const clearAllFilters = useCallback(() => {
    setSearchInput('');
    setFilters({
      status: DEFAULT_STATUS,
      sort: DEFAULT_SORT,
      type: DEFAULT_TYPE,
      scoreMode: DEFAULT_SCORE_MODE,
      q: '',
      obPicks: 'shown',
    });
    replaceLocationSearch('/');
  }, []);

  // Search should span ALL shows (Broadway + OB + West End + archive) regardless of toggle state
  const allShowsForSearch = useMemo(() => {
    const base = archiveShows ? [...shows, ...archiveShows] : shows;
    const ids = new Set(base.map(s => s.id));
    const seen = new Set<string>();
    const more = [...offBroadwayShows, ...westEndShows, ...(westEndArchiveShows ?? [])]
      .filter(s => !ids.has(s.id) && !seen.has(s.id) && seen.add(s.id));
    return more.length > 0 ? [...base, ...more] : base;
  }, [shows, offBroadwayShows, westEndShows, westEndArchiveShows, archiveShows]);

  // Trigger archive fetch when user needs closed shows or searches
  useEffect(() => {
    if (statusFilter === 'all' || statusFilter === 'closed' || searchQuery) {
      fetchArchive();
    }
    if (searchQuery) retryExtra();
  }, [statusFilter, searchQuery, fetchArchive, retryExtra]);

  // Fuse.js — lazy-loaded on first search keystroke to reduce initial bundle
  const fuseRef = useRef<Fuse<HomepageShow> | null>(null);
  const fuseDataRef = useRef(allShowsForSearch);
  fuseDataRef.current = allShowsForSearch;

  // Invalidate Fuse index when either archive loads so search includes all shows
  useEffect(() => {
    if (archiveShows || westEndArchiveShows || extraData) {
      fuseRef.current = null;
    }
  }, [archiveShows, westEndArchiveShows, extraData]);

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
          return (obj as HomepageShow).creativeTeam?.map(m => m.name).join(', ') || '';
        }
        return FuseModule.config.getFn(obj, path);
      },
    });
    return fuseRef.current;
  }, []);

  // Async search results from lazy-loaded Fuse
  const [fuseResults, setFuseResults] = useState<HomepageShow[] | null>(null);
  useEffect(() => {
    if (!searchQuery) {
      setFuseResults(null);
      return;
    }
    let cancelled = false;
    getFuse().then(fuse => {
      if (!cancelled) {
        setFuseResults(fuse.search(searchQuery).map(r => r.item));
      }
    });
    return () => { cancelled = true; };
    // archiveShows is a dependency (not just fuseDataRef) so a deep link that
    // lands with `q` already set re-searches once the archive lands — without
    // it, this effect's single initial run can search a Fuse index built
    // before the archive merged in, and nothing re-triggers it since fuseRef
    // invalidation alone doesn't change this effect's inputs.
  }, [searchQuery, getFuse, archiveShows, westEndArchiveShows, extraData]);

  // Featured rows are pre-computed server-side — no client-side filtering/sorting needed
  // bestRecentShows is still needed for the inline shelf when skipFirstMusicals is false
  const bestRecentShows = useMemo(() => {
    if (skipFirstMusicals) return []; // Server renders it via FeaturedRowServer
    const twelveMonthsAgo = new Date(nowMs);
    twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);
    const cutoff = twelveMonthsAgo.toISOString().slice(0, 10);
    return shows
      .filter(show => (show.type === 'musical' || show.type === 'play') && show.status === 'open' && show.openingDate >= cutoff && show.criticScore?.score
        && displaysCriticScore(show))
      .sort((a, b) => (b.criticScore?.score || 0) - (a.criticScore?.score || 0));
  }, [shows, skipFirstMusicals, nowMs]);

  // Treat shows that closed today as still "playing" — people should see them on closing day
  const todayStr = useMemo(() => new Date(nowMs).toISOString().slice(0, 10), [nowMs]);
  const isEffectivelyOpen = useCallback((show: HomepageShow) => {
    return show.status === 'open' || (show.status === 'closed' && show.closingDate === todayStr);
  }, [todayStr]);

  const filteredAndSortedShows = useMemo(() => {
    // When searching, include ALL shows (ignore status/type filters)
    // fuseResults is null while Fuse.js loads — show fuzzy results once ready,
    // fall through to normal filtering while loading (avoids empty flash)
    if (searchQuery && fuseResults !== null) {
      return fuseResults;
    }

    // Non-search filtering: apply score mode, status, and type filters.
    // Search is deliberately NOT gated on obPicks — typing a show's name is
    // explicit intent, same reason search ignores status/type.
    let result = allShows.filter(show => {
      if (obPicks === 'hidden' && show.category === 'off-broadway') return false;
      // Previews shows appear in the Upcoming carousel, not the main grid
      if (show.status === 'previews' || show.status === 'upcoming') return false;
      if (scoreMode === 'audience') {
        // Only show shows with audience buzz data
        return show.audienceCombinedScore !== null;
      } else {
        // Show all open shows + closed-today shows (TBD badge for <5 reviews) + scored closed shows
        if (isEffectivelyOpen(show)) return true;
        return displaysCriticScore(show);
      }
    });

    // Status filter (closed-today shows count as "open" for filtering purposes)
    if (statusFilter === 'closing_soon') {
      // Filter for shows closing within 90 days
      const now = new Date(nowMs);
      const ninetyDaysFromNow = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);
      result = result.filter(show => {
        if (!isEffectivelyOpen(show) || !show.closingDate || isRepeatedlyExtended(show)) return false;
        const closing = new Date(show.closingDate);
        return closing >= now && closing <= ninetyDaysFromNow;
      });
    } else if (statusFilter !== 'all') {
      result = result.filter(show => {
        if (statusFilter === 'open') return isEffectivelyOpen(show);
        return show.status === statusFilter;
      });
    }

    // Type filter — explicit per-type match (was a musical/non-musical binary
    // until opera joined the type set; the binary would have buckets opera with
    // plays which is wrong since opera and plays are distinct categories).
    if (type !== 'all') {
      result = result.filter(show => show.type === type);
    }

    // Sort - when filtering by closing_soon, default to sorting by closing date
    // An explicit panel sort like "Most reviews" (BRO-8901) wins over the closing-date order.
    if (statusFilter === 'closing_soon' && !isPanelSort(sort)) {
      // ISO date strings are lexicographically sortable — avoids new Date() overhead
      result.sort((a, b) => {
        const aClose = a.closingDate || '\uffff';
        const bClose = b.closingDate || '\uffff';
        return aClose < bClose ? -1 : aClose > bClose ? 1 : 0;
      });
    } else {
      result.sort((a, b) => {
        switch (sort) {
          case 'score_desc': {
            if (scoreMode === 'audience') {
              const aAud = (a.status === 'previews' || a.status === 'upcoming') ? -1 : (audienceSortScore(a) ?? -1);
              const bAud = (b.status === 'previews' || b.status === 'upcoming') ? -1 : (audienceSortScore(b) ?? -1);
              return bAud - aAud;
            }
            const aDesc = (a.status === 'previews' || a.status === 'upcoming') ? -1 : (a.criticScore?.score ?? -1);
            const bDesc = (b.status === 'previews' || b.status === 'upcoming') ? -1 : (b.criticScore?.score ?? -1);
            return bDesc - aDesc;
          }
          case 'score_asc': {
            if (scoreMode === 'audience') {
              const aAud = (a.status === 'previews' || a.status === 'upcoming') ? Infinity : (audienceSortScore(a) ?? Infinity);
              const bAud = (b.status === 'previews' || b.status === 'upcoming') ? Infinity : (audienceSortScore(b) ?? Infinity);
              return aAud - bAud;
            }
            const aAsc = (a.status === 'previews' || a.status === 'upcoming') ? Infinity : (a.criticScore?.score ?? Infinity);
            const bAsc = (b.status === 'previews' || b.status === 'upcoming') ? Infinity : (b.criticScore?.score ?? Infinity);
            return aAsc - bAsc;
          }
          case 'audience_buzz': {
            // Sort by audience buzz combined score (highest first)
            // NOTE: Numeric scores are used ONLY for sorting, never displayed to users
            const aScore = (a.status === 'previews' || a.status === 'upcoming') ? -1 : (audienceSortScore(a) ?? -1);
            const bScore = (b.status === 'previews' || b.status === 'upcoming') ? -1 : (audienceSortScore(b) ?? -1);
            return bScore - aScore;
          }
          case 'audience_asc': {
            const aScore = (a.status === 'previews' || a.status === 'upcoming') ? Infinity : (audienceSortScore(a) ?? Infinity);
            const bScore = (b.status === 'previews' || b.status === 'upcoming') ? Infinity : (audienceSortScore(b) ?? Infinity);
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
            // Oldest opening date first
            return a.openingDate < b.openingDate ? -1 : a.openingDate > b.openingDate ? 1 : 0;
          case 'recent':
          default:
            // Most recent opening date first (ISO date strings are lexicographically sortable)
            return b.openingDate < a.openingDate ? -1 : b.openingDate > a.openingDate ? 1 : 0;
        }
      });
    }

    return result;
  }, [allShows, fuseResults, statusFilter, type, searchQuery, sort, scoreMode, obPicks, isEffectivelyOpen, nowMs]);

  // Advanced filter panel — applies on top of inline-filtered shows.
  // Type + Status mirror the inline ToggleBars as full panel members.
  const panelSingleGroups = useMemo(
    () => [TYPE_GROUP, buildStatusGroup(STATUS_OPTIONS_BROADWAY)],
    [],
  );
  // Page is the source of truth for type/status (inline ToggleBars use local
  // filters state). Pass current values + a write callback so the panel pills,
  // chips, badge, and the actual list filtering all stay in sync.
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
    hasSearchQuery: !!searchQuery,
  });

  // Single-writer clearAll for the panel: resets inline filters state AND
  // strips all panel keys from the URL in one router.replace. Routing both
  // writes through the same channel avoids the race where the page's
  // window.history.replaceState (in startTransition) and the hook's
  // router.replace would clobber each other and leave stale params behind.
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
    replaceLocationSearch(qs ? `/?${qs}` : '/');
  }, []);

  // Hide status chip when it would be redundant
  const shouldHideStatus = statusFilter !== 'all';

  return (
    <div className={`max-w-3xl mx-auto px-4 sm:px-6 ${skipHero ? 'pb-5 sm:pb-12' : 'py-5 sm:py-12'}`}>
      {/* Hero - Large heading visible on desktop, sr-only on mobile (Google still reads it) */}
      {!skipHero && (
        <div className="mb-4 sm:mb-8">
          <h1 className="sr-only sm:not-sr-only sm:text-5xl lg:text-6xl font-extrabold text-white mb-3 tracking-tight">
            Broadway<span className="text-gradient">Scorecard</span><span className="text-xs text-gray-400 font-normal align-super ml-0.5">™</span>
          </h1>
          <p className="text-gray-400 text-lg sm:text-xl">
            Every show. Every review. One score.
          </p>
          <p className="text-fg-muted text-sm sm:text-base mt-1">
            {totalShows.toLocaleString()} scored shows. {totalReviews.toLocaleString()} critic reviews. <span className="whitespace-nowrap">And counting.</span>
          </p>
        </div>
      )}

      {/* Best Recent Shows - Featured Shelf */}
      {!skipFirstMusicals && bestRecentShows.length > 0 && (
        <section className="mb-4 sm:mb-6">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-base font-bold text-white">Best Recent Shows</h2>
            <Link
              href="/browse/best-recent-shows"
              prefetch={false}
              className="flex items-center gap-1 text-xs text-gray-400 hover:text-brand transition-colors"
            >
              See all <ChevronRightIcon />
            </Link>
          </div>
          <ScrollRow>
            {bestRecentShows.map((show, index) => (
              <MiniShowCard key={show.id} show={show} priority={index === 0} eager={index < 4} />
            ))}
          </ScrollRow>
        </section>
      )}

      {/* Search */}
      <div id="search" className="relative mb-2 scroll-mt-24" role="search">
        <label htmlFor="show-search" className="sr-only">Search Broadway shows</label>
        <div className="absolute inset-y-0 left-4 flex items-center pointer-events-none">
          <SearchIcon />
        </div>
        <input
          id="show-search"
          type="search"
          placeholder="Search shows, venues, directors..."
          value={searchInput}
          onChange={(e) => {
            const val = e.target.value;
            setSearchInput(val);         // sync update — keeps input responsive
            updateParams({ q: val });    // deferred via startTransition — filters catch up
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

      {/* Active panel-filter chips */}
      <div className="mb-2 sm:mb-4">
        <ActiveFilterChips
          chips={withPanelSortChip(panel.chips, sort)}
          onRemove={(key) => (key === PANEL_SORT_CHIP_KEY ? updateParams({ sort: null }) : panel.removeChip(key))}
          onClearAll={handlePanelClearAll}
        />
      </div>

      {/* Filter Panel (sheet on mobile, popover on desktop) */}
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
      />

      {/* Market + Type Filter Row — Broadway+ / Bway only split replaces the old
          OFF-BWAY PICKS: SHOWN/HIDDEN toggle row (it pushed all content down) */}
      <div className="flex items-center gap-2 sm:gap-4 mb-4">
        <MarketFilterBar
          pair="nyc"
          activeMarket="broadway"
          primaryCount={hasObPicks ? marketOpenCounts.broadwayPlus : marketOpenCounts.broadway}
          secondaryCount={marketOpenCounts.offBroadway}
          typeValue={type}
          onTypeChange={(t) => updateParams({ type: t })}
          broadwayMode={hasObPicks ? (obPicks === 'hidden' ? 'only' : 'plus') : undefined}
          onBroadwayModeChange={(m) => updateParams({ obPicks: m === 'only' ? 'hidden' : null })}
          broadwayOnlyCount={marketOpenCounts.broadway}
        />

        {/* Score Mode Picker (Right) */}
        <ScoreToggle
          value={scoreMode}
          onChange={(key) => {
            if (key === 'audience') {
              // Switching to audience mode with sort still pinned to 'score_desc' left
              // CRITICS visually active while the list was already audience-sorted (the
              // 'score_desc' case adapts to scoreMode below) — AUDIENCE looked clickable
              // but couldn't change anything already showing. Land on the sort value that
              // matches what's actually displayed.
              updateParams({ scoreMode: key, sort: 'audience_buzz' });
            } else {
              updateParams({ scoreMode: key });
            }
          }}
          className="flex-shrink-0"
        />
      </div>

      {/* Status & Sort Filters */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 sm:gap-3 mb-4 sm:mb-6 text-sm">
        <ToggleBar
          label="STATUS:"
          options={[
            { value: 'now_playing' as StatusParam, label: 'PLAYING' },
            { value: 'closing_soon' as StatusParam, label: 'CLOSING' },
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
              label: sort === 'recent' ? 'NEWEST ↓' : sort === 'recent_asc' ? 'NEWEST ↑' : 'NEWEST',
              title: sort === 'recent' ? 'Sorted newest first, click to reverse' : sort === 'recent_asc' ? 'Sorted oldest first, click to reverse' : 'Click to sort by opening date',
            },
            {
              // score_desc/score_asc sort by whichever score is currently displayed
              // (see the sort switch below) — the tooltip must track scoreMode too, or
              // it lies while viewing audience scores.
              value: 'score_desc' as SortParam,
              label: sort === 'score_desc' ? 'CRITICS ↓' : sort === 'score_asc' ? 'CRITICS ↑' : 'CRITICS',
              title: (() => {
                const scoreLabel = scoreMode === 'audience' ? 'audience score' : 'critic score';
                if (sort === 'score_desc') return `Sorted by ${scoreLabel}, highest first, click to reverse`;
                if (sort === 'score_asc') return `Sorted by ${scoreLabel}, lowest first, click to reverse`;
                return `Click to sort by ${scoreLabel}`;
              })(),
            },
            {
              value: 'audience_buzz' as SortParam,
              label: sort === 'audience_buzz' ? 'AUDIENCE ↓' : sort === 'audience_asc' ? 'AUDIENCE ↑' : 'AUDIENCE',
              title: sort === 'audience_buzz' ? 'Sorted by audience score, highest first, click to reverse' : sort === 'audience_asc' ? 'Sorted by audience score, lowest first, click to reverse' : 'Click to sort by audience score',
            },
            {
              value: 'alpha' as SortParam,
              label: sort === 'alpha' ? 'A-Z ↓' : sort === 'alpha_desc' ? 'A-Z ↑' : 'A-Z',
              title: sort === 'alpha' ? 'Sorted alphabetically, A to Z, click to reverse' : sort === 'alpha_desc' ? 'Sorted alphabetically, Z to A, click to reverse' : 'Click to sort alphabetically',
            },
          ]}
          value={
            sort === 'score_asc' ? 'score_desc'
            : sort === 'audience_asc' ? 'audience_buzz'
            : sort === 'recent_asc' ? 'recent'
            : sort === 'alpha_desc' ? 'alpha'
            : sort
          }
          onChange={(s) => {
            let next: SortParam = s;
            if (s === 'score_desc') {
              next = sort === 'score_desc' ? 'score_asc' : 'score_desc';
            } else if (s === 'audience_buzz') {
              next = sort === 'audience_buzz' ? 'audience_asc' : 'audience_buzz';
            } else if (s === 'recent') {
              next = sort === 'recent' ? 'recent_asc' : 'recent';
            } else if (s === 'alpha') {
              next = sort === 'alpha' ? 'alpha_desc' : 'alpha';
            }
            updateParams({ sort: next });
          }}
          ariaLabel="Sort shows"
        />
      </div>

      {/* Critics and publications the search names, as the first results (BRO-9577) */}
      <PeopleSearchStrip query={searchQuery} />
      {/* Show List */}
      <h2 className="sr-only">Broadway Shows</h2>
      <ShowCardList shows={panel.filteredShows} hideStatus={shouldHideStatus} scoreMode={scoreMode} />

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
      {scoreMode === 'audience' && !scoreMode.startsWith('both') ? (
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
            <span>{getScoreTierRange('mustSee', 'broadway')} {SCORE_TIERS.mustSee.label}</span>
          </div>
          <div className="flex items-center gap-1.5 cursor-help" title={SCORE_TIERS.recommended.tooltip}>
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: SCORE_TIERS.recommended.color }}></div>
            <span>{getScoreTierRange('recommended', 'broadway')} {SCORE_TIERS.recommended.label}</span>
          </div>
          <div className="flex items-center gap-1.5 cursor-help" title={SCORE_TIERS.worthSeeing.tooltip}>
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: SCORE_TIERS.worthSeeing.color }}></div>
            <span>{getScoreTierRange('worthSeeing', 'broadway')} {SCORE_TIERS.worthSeeing.label}</span>
          </div>
          <div className="flex items-center gap-1.5 cursor-help" title={SCORE_TIERS.skippable.tooltip}>
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: SCORE_TIERS.skippable.color }}></div>
            <span>{getScoreTierRange('skippable', 'broadway')} {SCORE_TIERS.skippable.label}</span>
          </div>
          <div className="flex items-center gap-1.5 cursor-help" title={SCORE_TIERS.stayAway.tooltip}>
            <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: SCORE_TIERS.stayAway.color }}></div>
            <span>{getScoreTierRange('stayAway', 'broadway')} {SCORE_TIERS.stayAway.label}</span>
          </div>
        </div>
      )}

      {/* iPhone app card (BRO-9578): below the full show list, above the
          horizontal shelves (owner placement 2026-12-19), so the hero and
          score badges never move. */}
      <AppPromoCard />

      {/* Featured Rows — data pre-computed server-side, lazy-rendered on scroll */}
      <LazySection fallbackHeight="800px">
        <OnVisible onVisible={wantExtra} />
        <div className="mt-8 pt-8 border-t border-white/5" style={extraData ? undefined : { minHeight: '800px' }}>
          {featuredRows.map((row) => (
            <div key={row.title}>
              <FeaturedRow
                title={row.title}
                shows={row.shows}
                viewAllHref={row.viewAllHref}
                minCount={row.minCount}
              />
              {row.title === 'Best Off-Broadway' && tonyTrackRecord && tonyPromoActive && tonyPromoSeason && (
                <FeaturedSpot
                  eyebrow={`Tony Awards ${tonyPromoSeason.ceremonyYear}`}
                  title="Who will win Best Musical?"
                  description={`Our model matches ${tonyTrackRecord.pct}% of past Tony winners since 2015. See its picks before the ceremony.`}
                  ctaLabel="See the predictions"
                  href={`/tony-awards/predictions/${tonyPromoSeason.label}`}
                  accent="gold"
                  stat={{ value: `${tonyTrackRecord.pct}%`, label: 'Track record', compactLabel: 'Record' }}
                  secondary={[
                    { value: `${tonyTrackRecord.seasons}`, label: 'seasons' },
                    { value: `${tonyTrackRecord.hits}/${tonyTrackRecord.cells}`, label: 'matched' },
                  ]}
                  trackingId="homepage_off_broadway_below_tony_predictions"
                />
              )}
              {row.title === 'Tony Winning Shows' && btcPromoActive && (
                <FeaturedSpot
                  eyebrow="Beat the Critics"
                  title="Think you know Broadway better than the critics?"
                  description="Pick the Tony winners against our model and the top critics. One entry wins a $200 TodayTix gift card."
                  ctaLabel="Make your picks"
                  href="/beat-the-critics"
                  accent="btc"
                  stat={{ value: '$200', label: 'TodayTix gift card', compactLabel: 'Prize' }}
                  secondary={[
                    { value: '26', label: 'categories' },
                    ...(tonyPromoSeason?.ceremonyShort ? [{ value: tonyPromoSeason.ceremonyShort, label: 'ceremony' }] : []),
                  ]}
                  trackingId="homepage_tony_winning_below_btc"
                />
              )}
            </div>
          ))}
        </div>
      </LazySection>

      {/* Explainer shelf — lazy-loaded below fold */}
      <LazyChunkBoundary>
      <Suspense fallback={null}>
        <HomepageExplainerShelf totalShows={totalShows} totalReviews={totalReviews} totalCritics={totalCritics} totalOutlets={totalOutlets} />
      </Suspense>
      </LazyChunkBoundary>

      {/* Email Capture — lazy-loaded since it's below the fold */}
      <div id="subscribe" className="mt-8 max-w-md mx-auto">
        <LazyChunkBoundary>
        <Suspense fallback={<div className="h-24" />}>
          <FooterEmailCapture inputId="inline-email" />
        </Suspense>
        </LazyChunkBoundary>
      </div>

    </div>
  );
}

// Main export with Suspense boundary for useSearchParams
export default function HomePageClient(props: HomePageClientProps) {
  return (
    <Suspense fallback={
      <div className={`max-w-3xl mx-auto px-4 sm:px-6 ${props.skipHero ? 'pb-8 sm:pb-12' : 'py-8 sm:py-12'}`}>
        {!props.skipHero && (
          <div className="mb-8 sm:mb-10">
            <div className="text-4xl sm:text-6xl font-extrabold text-white mb-3 tracking-tight" aria-hidden="true">
              Broadway<span className="text-gradient">Scorecard</span><span className="text-xs text-gray-400 font-normal align-super ml-0.5">™</span>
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
      <HomePageInner {...props} />
    </Suspense>
  );
}
