import { notFound } from 'next/navigation';
import Link from 'next/link';
import { Metadata } from 'next';
import { getBrowseList, getAllBrowseSlugs, getShowById } from '@/lib/data-core';
import { getShowGrosses } from '@/lib/data-grosses';
import { serializeShowForClient } from '@/lib/serialize-show';
import { generateBreadcrumbSchema, generateItemListSchema, generateBrowseFAQSchema, BASE_URL, toAbsoluteUrl } from '@/lib/seo';
import { omitGenericListFAQ } from '@/config/list-faq';
import { getBrowsePageConfig } from '@/config/browse-pages';
import { GUIDE_PAGES } from '@/config/guide-pages';
import { isCategoryEnabled } from '@/lib/markets';
import Breadcrumb from '@/components/Breadcrumb';
import BrowseListClient from '@/components/BrowseListClient';
import HowThisWorks from '@/components/HowThisWorks';
import ToursByCity from '@/components/ToursByCity';
import { getTourCities } from '@/lib/data-tour-cities';
import type { BrowseShow } from '@/components/BrowseListClient';
import { displaysCriticScore } from '@/lib/critic-score-display';
import FeaturedRowServer from '@/components/FeaturedRowServer';
import type { TourCityOption } from '@/components/TourCityPicker';
import { getTourNowNextForShow, getTourStopTickets } from '@/lib/data-tour-schedule';
import { isLiveTour, isTourScored, isTourScoreHidden } from '@/lib/tour-listing';
import { shortCity, stopKey } from '@/lib/tour-schedule';
import { stopDateRange } from '@/lib/tour-cities';
import { ukHubForCity, ukHubFilterOptions } from '@/lib/uk-hubs';
import { calendarDay } from '@/lib/upcoming-day-headings';
import { isUpcomingListSlug, compareUpcoming } from '@/lib/upcoming-date-tile';
import { jsonLdHtml } from '@/lib/json-ld';

// "How This Works" default per market. The Broadway outlets (NYT, Vulture,
// Variety) also review Off-Broadway; London and regional runs are reviewed by
// other papers (BRO-4601). A page's own config.howItWorks wins.
const HOW_IT_WORKS_BY_SOURCE: Partial<Record<string, string>> = {
  broadway: 'Shows are ranked by CriticScore, a weighted average of reviews from dozens of outlets. Top-tier publications (NYT, Vulture, Variety) carry more weight than smaller outlets. Toggle to Audience mode to see letter grades based on audience sentiment from multiple sources.',
  'west-end': 'Shows are ranked by CriticScore, a weighted average of reviews from UK critics at outlets like The Guardian, The Telegraph, Time Out, WhatsOnStage and The Stage. Major publications carry more weight than smaller outlets. Toggle to Audience mode to see letter grades based on audience sentiment from multiple sources.',
  regional: 'Shows are ranked by CriticScore, a weighted average of reviews from local and national critics, from papers like The Washington Post and the Los Angeles Times to regional outlets. Major publications carry more weight than smaller outlets. Toggle to Audience mode to see letter grades where audiences have rated the production itself.',
};
HOW_IT_WORKS_BY_SOURCE['off-broadway'] = HOW_IT_WORKS_BY_SOURCE.broadway;
HOW_IT_WORKS_BY_SOURCE['off-west-end'] = HOW_IT_WORKS_BY_SOURCE['west-end'];
HOW_IT_WORKS_BY_SOURCE['london-events'] = HOW_IT_WORKS_BY_SOURCE['west-end'];

export function generateStaticParams() {
  return getAllBrowseSlugs().map((slug) => ({ slug }));
}

export async function generateMetadata(props: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const params = await props.params;
  const config = getBrowsePageConfig(params.slug);
  if (!config) return { title: 'Page Not Found' };
  if (config.source && !isCategoryEnabled(config.source)) return { title: 'Page Not Found' };

  const canonicalUrl = `${BASE_URL}/browse/${params.slug}`;

  // Get top show poster for OG image, or use default
  const browseList = getBrowseList(params.slug);
  const topPoster = browseList?.shows[0]?.images?.hero || browseList?.shows[0]?.images?.poster;
  // Tours borrow their Broadway parent's art, so the top tour's poster would
  // show one Broadway show as the face of all tours: use the site image.
  const ogImageUrl = topPoster && config.source !== 'tour' ? toAbsoluteUrl(topPoster) : `${BASE_URL}/og/home.png`;

  return {
    title: config.metaTitle,
    description: config.metaDescription,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: {
      title: config.metaTitle,
      description: config.metaDescription,
      url: canonicalUrl,
      type: 'article',
      images: [{
        url: ogImageUrl,
        width: 1200,
        height: 630,
        alt: config.h1,
      }],
    },
    twitter: {
      card: 'summary_large_image',
      title: config.metaTitle,
      description: config.metaDescription,
      images: [{
        url: ogImageUrl,
        width: 1200,
        height: 630,
        alt: config.h1,
      }],
    },
  };
}

// Determine which sort options make sense for this page
function getAvailableSorts(config: { sort?: string; customSort?: unknown; slug: string; source?: string }): Array<'score' | 'alpha' | 'newest' | 'oldest' | 'closing' | 'performances' | 'custom'> {
  const sorts: Array<'score' | 'alpha' | 'newest' | 'oldest' | 'closing' | 'performances' | 'custom'> = [];

  // Tours hub (BRO-6544): newest tour first by default, like the homepage.
  if (config.source === 'tour') return ['newest', 'score', 'alpha'];

  // Pages with customSort preserve server ordering as default
  if (config.customSort) {
    sorts.push('custom');
  }

  // Score sort, except on upcoming pages: nothing there has a score yet (BRO-9611).
  if (!isUpcomingListSlug(config.slug)) sorts.push('score');

  // Add context-appropriate sorts
  if (config.sort === 'performances') {
    sorts.push('performances');
  }
  if (config.slug === 'broadway-shows-closing-soon') {
    sorts.push('closing');
  }
  // opening-date-asc pages get oldest sort (default) + newest toggle
  if (config.sort === 'opening-date-asc') {
    sorts.push('oldest');
    sorts.push('newest');
  } else if (config.sort === 'opening-date') {
    // Default order is newest-first. Offer both directions so the active
    // default is a visible, selectable toggle — otherwise these pages showed
    // only Critics/A-Z chips, hiding the real order and surfacing a useless
    // score sort on all-unrated pages (e.g. recently-opened-off-broadway).
    sorts.push('newest');
    sorts.push('oldest');
  } else if (config.slug.includes('new-') || config.slug.includes('-season')) {
    sorts.push('newest');
  }

  // Always offer A-Z
  sorts.push('alpha');

  return sorts;
}

export default async function BrowsePage(props: { params: Promise<{ slug: string }> }) {
  const params = await props.params;
  const browseList = getBrowseList(params.slug);

  if (!browseList) {
    notFound();
  }
  // Flag-off builds 404 flag-gated browse pages (regional, tour): their show
  // links are excluded from the site while the flag is off (ship-check P1
  // 2026-07-12). markets.json decides which categories are gated.
  const gatedSource = getBrowsePageConfig(params.slug)?.source;
  if (gatedSource && !isCategoryEnabled(gatedSource)) {
    notFound();
  }

  const { config } = browseList;

  // Upcoming pages get day/month headings (BRO-9579); the day rolls over in the
  // market's own time zone.
  const upcomingZone = !isUpcomingListSlug(config.slug) ? undefined
    : /west-end/.test(config.slug) ? 'Europe/London' : 'America/New_York';
  const upcomingToday = upcomingZone ? calendarDay(new Date(), upcomingZone) : null;
  // Upcoming lists are ordered by the date on each card's tile, running shows
  // first (BRO-9611). Sorted here too, with the same rule the list uses on
  // screen, so the server HTML and the ItemList schema give the same order.
  const shows = upcomingToday
    ? [...browseList.shows].sort((a, b) => compareUpcoming(a, b, upcomingToday, 'asc'))
    : browseList.shows;

  // Cross-link to guide page if one exists for this browse slug
  const matchingGuide = GUIDE_PAGES[params.slug];

  // Rendered twice (once for phones, once from sm up) so each sits in reading order.
  const guideLink = matchingGuide ? (
    <Link
      href={`/guides/${matchingGuide.slug}`}
      className="flex items-center justify-between text-sm text-gray-300 hover:text-white transition-colors"
    >
      <span>Read our in-depth guide: <span className="text-brand font-medium">{matchingGuide.title}</span></span>
      <svg className="w-4 h-4 flex-shrink-0 ml-2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
      </svg>
    </Link>
  ) : null;

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    // /browse has no index page (it redirects to /lists), so the crumb points at /lists.
    { name: 'Lists', url: `${BASE_URL}/lists` },
    { name: config.title, url: `${BASE_URL}/browse/${params.slug}` },
  ]);

  // Long lists render only their first cards in the server HTML (BRO-5968): a 700+
  // show page was 7MB, and Googlebot reads only the first 2MB. The rest are plain
  // links below, and the full list renders after hydration.
  const INITIAL_RENDER_LIMIT = 100;
  const isLongList = shows.length > INITIAL_RENDER_LIMIT + 50;
  const itemListSchema = generateItemListSchema(
    (isLongList ? shows.slice(0, INITIAL_RENDER_LIMIT) : shows).map(show => ({
      name: show.title,
      url: `${BASE_URL}/show/${show.slug}`,
      image: show.images?.hero,
      score: show.criticScore?.score && displaysCriticScore(show) ? Math.round(show.criticScore.score) : undefined,
      reviewCount: show.criticScore?.reviewCount,
      venue: show.venue,
      theaterAddress: show.theaterAddress,
      startDate: show.openingDate,
      endDate: show.closingDate,
      description: show.synopsis,
      status: show.status,
      ticketLinks: show.ticketLinks,
      category: show.category,
    })),
    config.title
  );

  const faqSchema = omitGenericListFAQ(`/browse/${params.slug}`) ? null : generateBrowseFAQSchema(
    config.title,
    shows.map(show => ({
      id: show.id,
      title: show.title,
      slug: show.slug,
      venue: show.venue,
      criticScore: show.criticScore ? { score: show.criticScore.score, reviewCount: show.criticScore.reviewCount, tier1Count: show.criticScore.tier1Count, tier2Count: show.criticScore.tier2Count } : null,
      status: show.status,
      closingDate: show.closingDate,
      type: show.type,
      category: show.category,
    })),
  );

  // Get related pages info
  const relatedPages = config.relatedPages
    .map(slug => getBrowsePageConfig(slug))
    // A flag-gated page (regional, tour) is a 404 while its flag is off.
    .filter((p): p is NonNullable<typeof p> => p !== undefined && (!p.source || isCategoryEnabled(p.source)));

  const schemas = [breadcrumbSchema, itemListSchema, faqSchema].filter(Boolean);

  // Compute display flags
  const isMixedType = new Set(shows.map(s => s.type)).size > 1;
  const statuses = new Set(shows.map(s => s.status === 'open' || s.status === 'previews' || s.status === 'upcoming' ? 'open' : 'closed'));
  const isMixedStatus = statuses.size > 1;
  const hasPerformanceData = config.sort === 'performances';

  // Serialize shows with audience data for client
  const serializedShows: BrowseShow[] = shows.map(show => {
    const grosses = hasPerformanceData ? getShowGrosses(show.slug) : null;
    // Browse cards never render these; dropping them keeps long lists under
    // Googlebot's 2MB fetch limit (BRO-5968).
    const { creativeTeam: _ct, tags: _tags, ageRecommendation: _age, subtitle: _sub, subtitleColor: _subc, ...slim } = serializeShowForClient(show, {
      performances: grosses?.allTime?.performances ?? undefined,
    });
    return config.cityFilter ? { ...slim, hub: ukHubForCity(show.city) } : slim;
  });
  // One pill per hub with shows; a single hub is no choice to offer.
  const hubOptions = config.cityFilter ? ukHubFilterOptions(serializedShows.map(s => s.hub!)) : [];
  const cityFilterOptions = hubOptions.length > 1 ? hubOptions : undefined;

  // Tours hub (BRO-6544): Status filter + Newest default replace the section
  // headings; the server order (customSort) still feeds the ItemList schema.
  const isTourHub = config.source === 'tour';
  const today = new Date().toISOString().slice(0, 10);

  // Top Touring Shows: the best-scored tours on the road now, each with where it is.
  // Beyond London: the list is already gated on enough reviews (customSort), so the shelf is the
  // best-scored productions on stage now or opened within the last 180 days (BRO-6713).
  const isUkHub = config.regionalScope === 'uk';
  const ukShelfSince = new Date(Date.parse(`${today}T00:00:00Z`) - 180 * 86400000).toISOString().slice(0, 10);
  const shelfIds = new Set(isTourHub
    ? shows
        // Same gate as the show page's badge, so the shelf never shows a number the page hides.
        .filter(s => isLiveTour(s) && isTourScored(s) && !isTourScoreHidden(s) && s.criticScore?.score != null)
        .sort((a, b) => (b.criticScore!.score - a.criticScore!.score) || a.title.localeCompare(b.title))
        .slice(0, 12)
        .map(s => s.id)
    : isUkHub
      ? shows
          .filter(s => s.criticScore?.score != null
            && (s.status === 'open' || s.status === 'previews' || (s.openingDate ?? '') >= ukShelfSince))
          .sort((a, b) => (b.criticScore!.score - a.criticScore!.score) || a.title.localeCompare(b.title))
          .slice(0, 12)
          .map(s => s.id)
      : []);
  const shelfShows = serializedShows
    .filter(s => shelfIds.has(s.id))
    .sort((a, b) => (b.criticScore!.score! - a.criticScore!.score!) || a.title.localeCompare(b.title));
  const shelfCaptions: Record<string, string> = {};
  if (isUkHub) {
    const byId = new Map(shows.map(x => [x.id, x]));
    for (const s of shelfShows) {
      const full = byId.get(s.id);
      const place = (full?.venue ?? '').split(',')[0].trim();
      if (place) shelfCaptions[s.id] = place;
    }
  }
  for (const s of shelfShows) {
    if (!isTourHub) break;
    const nn = getTourNowNextForShow(s, today);
    if (nn?.now) shelfCaptions[s.id] = `Now in ${shortCity(nn.now.city)}`;
    else if (nn?.next) shelfCaptions[s.id] = `Next: ${shortCity(nn.next.city)}, ${stopDateRange(nn.next.start, nn.next.start)}`;
  }

  // "Touring near you": every city with a page and something still to come; the
  // five busiest as chips. Stops are kept through yesterday (UTC build date):
  // the picker re-filters in the visitor's own time zone, so a run's last
  // night in the Americas survives an evening build.
  const listedIds = new Set(serializedShows.map(s => s.id));
  const keepFrom = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const tourCityList = isTourHub
    ? Array.from(getTourCities().values()).filter(c => c.stops.some(st => st.end >= today && listedIds.has(st.showId)))
    : [];
  const chipSlugs = new Set(
    [...tourCityList].sort((a, b) => b.upcomingListed - a.upcomingListed || a.city.localeCompare(b.city)).slice(0, 5).map(c => c.slug),
  );
  const tourCities: TourCityOption[] = tourCityList
    .map(c => ({
      slug: c.slug,
      city: c.city,
      chip: chipSlugs.has(c.slug),
      stops: c.stops
        .filter(st => st.end >= keepFrom && listedIds.has(st.showId))
        .map(st => ({
          showId: st.showId, venue: st.venue, start: st.start, end: st.end,
          ticketUrl: getTourStopTickets(st.show)[stopKey(st)],
        })),
    }))
    .sort((a, b) => a.city.localeCompare(b.city));

  // Compute section group labels (server-side, since sectionGroup uses ComputedShow)
  const sectionLabels = !isTourHub && config.sectionGroup
    ? shows.map(show => config.sectionGroup!(show, getShowById, { getShowGrosses }))
    : undefined;

  // Determine available sorts and filters for this page
  const availableSorts = getAvailableSorts(config);
  // Comedy, dance and events: "Musicals / Plays" is no choice there, and the list mixes
  // West End and Off-West End rooms, so each card says which.
  const isEventsList = config.source === 'london-events';
  const showTypeFilter = isMixedType && !isEventsList;
  // Show score toggle on pages that aren't specifically about critic rankings
  // Season pages, general browse, closing soon etc. all make sense for audience toggle.
  // Not on upcoming pages: those shows have neither a critic score nor an audience
  // grade yet, so the switch changed nothing (owner, BRO-9611).
  const showScoreToggle = !isUpcomingListSlug(config.slug);

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdHtml(schemas) }}
      />

      <div className="max-w-2xl mx-auto px-4 sm:px-6 pt-4 pb-8 sm:py-8">
        <Breadcrumb className="mb-3 sm:mb-6" items={[
          { label: 'Home', href: '/' },
          { label: config.title },
        ]} />

        {/* Back Link. Phones: the breadcrumb's Home already goes there, and the
            row pushed the list down (BRO-9598). */}
        <Link href="/" className="hidden sm:inline-flex items-center gap-1.5 text-brand hover:text-brand-hover text-sm font-medium mb-6 transition-colors">
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
          </svg>
          All Shows
        </Link>

        {/* Header + list. On phones the list comes straight after the title, and
            the intro, the count line and the guide link follow the list: they used
            to fill the whole first screen (BRO-9598; owner: the copy can stay for
            search engines, but not above the shows). From sm up the order is the
            usual title, intro, count, guide, list. The HTML keeps the intro near the top. */}
        <div className="flex flex-col">
          <h1 className="order-1 text-3xl sm:text-4xl leading-tight sm:leading-tight font-bold text-white mb-3">{config.h1}</h1>
          <p className="order-3 sm:order-2 mt-6 sm:mt-0 text-gray-300 leading-relaxed">{config.intro}</p>
          <p className="order-4 sm:order-3 text-fg-muted text-sm mt-3 sm:mb-8">
            {shows.length} {shows.length === 1 ? 'show' : 'shows'} | Last updated: {new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
          </p>

          {/* Guide cross-link, shown from sm up. Phones get the copy placed after the
              list below, so keyboard focus order matches what is on screen at both sizes. */}
          {matchingGuide && (
            <div className="hidden sm:block order-4 mb-6 p-3 rounded-lg bg-surface-overlay border border-white/5">
              {guideLink}
            </div>
          )}

          {/* Interactive Show List */}
          <div className="order-2 sm:order-5">
          <BrowseListClient
            shows={serializedShows}
            showRanks={!config.hideRanks && config.limit !== 1 && config.sort !== 'opening-date-asc' && config.sort !== 'opening-date' && config.sort !== 'closing-date'}
            isMixedType={isMixedType || isEventsList}
            showMarketBadges={isEventsList}
            isMixedStatus={isMixedStatus}
            defaultSort={isTourHub ? 'opening-date' : config.customSort ? 'custom' : (config.sort || 'score')}
            hasPerformanceData={hasPerformanceData}
            availableSorts={availableSorts}
            showTypeFilter={showTypeFilter}
            cityFilterOptions={cityFilterOptions}
            showScoreToggle={showScoreToggle}
            sectionLabels={sectionLabels}
            upcomingContext={isUpcomingListSlug(config.slug)}
            dayHeadings={upcomingZone && upcomingToday ? { today: upcomingToday, timeZone: upcomingZone } : undefined}
            initialRenderLimit={isLongList ? INITIAL_RENDER_LIMIT : undefined}
            statusFilter={isTourHub}
            tourCities={isTourHub ? tourCities : undefined}
            beforeControls={shelfShows.length > 0 ? (
              <FeaturedRowServer shows={shelfShows} title={isUkHub ? 'Top Rated Right Now' : 'Top Touring Shows'} captions={shelfCaptions} />
            ) : undefined}
          />
          </div>

          {/* The same guide link for phones: after the list in the HTML too. */}
          {matchingGuide && (
            <div className="sm:hidden order-5 mt-4 p-3 rounded-lg bg-surface-overlay border border-white/5">
              {guideLink}
            </div>
          )}
        </div>

        {(isLongList || isTourHub) && (
          <details className="mt-6 card p-4">
            <summary className="cursor-pointer text-sm font-medium text-gray-300">
              Plain list of all {shows.length} {isTourHub ? 'tours' : 'shows'}
            </summary>
            <ul className="mt-3 columns-1 sm:columns-2 gap-6 text-sm text-gray-400">
              {shows.map(show => (
                <li key={show.id} className="truncate">
                  <Link href={`/show/${show.slug}`} className="hover:text-white transition-colors">{show.title}</Link>
                </li>
              ))}
            </ul>
          </details>
        )}

        {/* National tours: links into the /tours/<city> pages (BRO-4723) */}
        {config.source === 'tour' && <ToursByCity cities={Array.from(getTourCities().values())} />}

        {/* Related Categories */}
        {relatedPages.length > 0 && (
          <div className="mt-10 sm:mt-12 pt-6 sm:pt-8 border-t border-white/10">
            <h3 className="text-base sm:text-lg font-bold text-white mb-3 sm:mb-4">See Also</h3>
            <div className="flex flex-wrap gap-2">
              {relatedPages.map(page => (
                <Link
                  key={page.slug}
                  href={`/browse/${page.slug}`}
                  className="px-4 py-2.5 sm:py-2 rounded-full bg-surface-overlay hover:bg-surface-raised text-sm text-gray-300 hover:text-white transition-colors min-h-[44px] sm:min-h-0 flex items-center"
                >
                  {page.title.replace('Best ', '').replace('Broadway ', '')}
                </Link>
              ))}
            </div>
          </div>
        )}

        {/* How This Works */}
        <HowThisWorks className="mt-8">
          <p>{config.howItWorks ?? HOW_IT_WORKS_BY_SOURCE[config.source ?? 'broadway'] ?? HOW_IT_WORKS_BY_SOURCE.broadway}</p>
        </HowThisWorks>
      </div>
    </>
  );
}
