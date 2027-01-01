import { notFound } from 'next/navigation';
import { getTierMarket } from '@/lib/market-utils';
import { anyRush, openLotteryPrice } from '@/lib/rush-sellers';
import Link from 'next/link';
import { Metadata } from 'next';
import {
  getGuideList,
  buildTemplateVars,
  getGuideEditorial,
  getCriticConsensus,
} from '@/lib/data-guides';
import { getCriticsTakeDisplayMode } from '../../../../scripts/lib/critics-take-display';
import {
  getAllGuideSlugs,
  getGuideConfig,
  parseGuideSlug,
  interpolateTemplate,
  GUIDE_PAGES,
} from '@/config/guide-pages';
import {
  generateBreadcrumbSchema,
  generateItemListSchema,
  generateBrowseFAQSchema,
  eventStatusField,
  BASE_URL,
  toAbsoluteUrl,
} from '@/lib/seo';
import { omitGenericListFAQ } from '@/config/list-faq';
import { getOptimizedImageUrl } from '@/lib/images';
import { getMarketLabel, isLondonMarket } from '@/lib/venue-classification';
import { getBrowsePageConfig } from '@/config/browse-pages';
import { getLotteryRush } from '@/lib/data-lottery';
import { scoreDisplayArg } from '@/config/scoring';
import { ScoreBadge, StatusBadge, FormatPill, AudienceChip } from '@/components/show-cards';
import { getAudienceBuzz, getAudienceGrade, hasEnoughAudienceReviews } from '@/lib/data-audience';
import ShowImage from '@/components/ShowImage';
import TicketLink from '@/components/TicketLink';
import { sortTicketLinks } from '@/lib/ticket-utils';
import { toPlainProse } from '@/lib/formatting';
import { formatShowDate } from '@/lib/date-utils';
import { formatClosingLabel } from '@/lib/closing-label';
import Breadcrumb from '@/components/Breadcrumb';
import { displaysCriticScore } from '@/lib/critic-score-display';
import TicketGlyph from '@/components/TicketGlyph';
import PosterPlaceholder from '@/components/show-cards/PosterPlaceholder';
import { jsonLdHtml } from '@/lib/json-ld';

export function generateStaticParams() {
  return getAllGuideSlugs().map((slug) => ({ slug }));
}

export async function generateMetadata(props: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const params = await props.params;
  const guideList = getGuideList(params.slug);
  if (!guideList) return { title: 'Page Not Found' };

  const { config, shows, metadata } = guideList;
  const vars = buildTemplateVars(metadata);
  const { year } = parseGuideSlug(params.slug);

  // Year pages are about that year, not "right now" (BRO-5970).
  const dropNow = (s: string) => (year ? s.replace(/ \| Top-Rated Right Now/, '').replace(/ right now in /i, ' in ').replace(/ Right Now/, '') : s);
  const metaTitle = dropNow(interpolateTemplate(config.metaTitleTemplate, vars));
  const metaDescription = shows.length > 0
    ? dropNow(interpolateTemplate(config.metaDescriptionTemplate, vars))
    : `${config.title}, a guide by Broadway Scorecard. Check back soon for updated listings.`;
  const canonicalUrl = `${BASE_URL}/guides/${params.slug}`;

  // Top show poster for OG image
  const topPoster = shows[0]?.images?.hero || shows[0]?.images?.poster;
  const ogImageUrl = topPoster ? toAbsoluteUrl(topPoster) : `${BASE_URL}/og/home.png`;

  // Noindex year pages older than 3 years, or empty guide pages
  const currentYear = new Date().getFullYear();
  const isOldYearPage = year !== undefined && year < currentYear - 2;
  const isEmpty = shows.length === 0;

  return {
    title: metaTitle,
    description: metaDescription,
    alternates: { canonical: canonicalUrl },
    ...((isOldYearPage || isEmpty) && {
      robots: { index: false, follow: true },
    }),
    openGraph: {
      title: metaTitle,
      description: metaDescription,
      url: canonicalUrl,
      type: 'article',
      images: [{ url: ogImageUrl, width: 1200, height: 630, alt: config.title }],
    },
    twitter: {
      card: 'summary_large_image',
      title: metaTitle,
      description: metaDescription,
      images: [{ url: ogImageUrl, width: 1200, height: 630, alt: config.title }],
    },
  };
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

export default async function GuidePage(props: { params: Promise<{ slug: string }> }) {
  const params = await props.params;
  const guideList = getGuideList(params.slug);
  if (!guideList) notFound();

  const { config, shows, metadata } = guideList;
  const vars = buildTemplateVars(metadata);
  const { year } = parseGuideSlug(params.slug);

  // Editorial intro (LLM or fallback) — skip editorial if show count drifted significantly
  const editorial = getGuideEditorial(params.slug, shows.length);
  const rawIntro = editorial?.intro || interpolateTemplate(config.introFallback, vars);
  // Strip markdown heading (e.g., "# Best Broadway Musicals: March 2026\n\n") from LLM-generated editorials
  const intro = rawIntro.replace(/^#[^\n]*\n+/, '');

  // H1
  // Year pages are not "right now" (BRO-5970).
  const h1 = (year ? interpolateTemplate(config.h1Template, vars).replace(/ Right Now/, '') : interpolateTemplate(config.h1Template, vars));

  // Breadcrumb title (include year for year pages)
  const breadcrumbTitle = year ? `${config.title} ${year}` : config.title;

  // Related content
  const relatedGuides = config.relatedGuides
    .map(slug => GUIDE_PAGES[slug])
    .filter(Boolean);

  const relatedBrowse = config.relatedBrowse
    .map(slug => getBrowsePageConfig(slug))
    .filter((p): p is NonNullable<typeof p> => p !== undefined);

  // JSON-LD schemas
  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: 'Guides', url: `${BASE_URL}/guides` },
    { name: breadcrumbTitle, url: `${BASE_URL}/guides/${params.slug}` },
  ]);

  const itemListSchema = shows.length > 0
    ? generateItemListSchema(
        shows.map(show => ({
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
        })),
        h1
      )
    : null;

  const faqSchema = shows.length > 0 && !omitGenericListFAQ(`/guides/${params.slug}`)
    ? generateBrowseFAQSchema(
        config.title,
        shows.map(show => ({
          title: show.title,
          slug: show.slug,
          venue: show.venue,
          id: show.id,
          criticScore: show.criticScore ? { score: show.criticScore.score, reviewCount: show.criticScore.reviewCount, tier1Count: show.criticScore.tier1Count, tier2Count: show.criticScore.tier2Count } : null,
          status: show.status,
          closingDate: show.closingDate,
          type: show.type,
          category: show.category,
        })),
      )
    : null;

  // Event schema for upcoming shows — helps Google surface opening dates
  const eventSchemas = params.slug === 'upcoming-broadway-shows' && shows.length > 0
    ? shows.filter(s => s.openingDate).map(show => {
        // Use sortTicketLinks so the JSON-LD Offer respects HIDDEN_PLATFORMS
        // and priority order — same primary link the rendered card shows.
        // Raw ticketLinks[0] would publish a hidden platform (Ticketmaster /
        // StubHub) to Google even though we suppress its button.
        const primaryTicket = sortTicketLinks(show.ticketLinks?.filter(Boolean) || [])[0];
        return {
          '@context': 'https://schema.org',
          '@type': 'TheaterEvent',
          name: show.title,
          startDate: show.openingDate,
          endDate: show.closingDate || undefined,
          url: `${BASE_URL}/show/${show.slug}`,
          location: show.venue ? {
            '@type': 'PerformingArtsTheater',
            name: show.venue,
            address: show.theaterAddress || undefined,
          } : undefined,
          description: show.synopsis || undefined,
          image: show.images?.hero || undefined,
          ...eventStatusField(show.status, show.closingDate),
          eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
          offers: primaryTicket?.priceFrom ? {
            '@type': 'Offer',
            url: primaryTicket.url,
            priceCurrency: 'USD',
            price: primaryTicket.priceFrom,
            availability: 'https://schema.org/InStock',
          } : undefined,
        };
      })
    : [];

  const schemas = [breadcrumbSchema, itemListSchema, faqSchema, ...eventSchemas].filter(Boolean);

  // Year page links
  const yearPages = config.yearPages || [];
  const currentYear = new Date().getFullYear();

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdHtml(schemas) }}
      />

      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-8">
        {/* Breadcrumb */}
        <Breadcrumb className="mb-4" items={[
          { label: 'Home', href: '/' },
          { label: 'Guides', href: '/guides' },
          { label: breadcrumbTitle },
        ]} />

        {/* Back Link */}
        <Link href="/guides" className="inline-flex items-center gap-1.5 text-brand hover:text-brand-hover text-sm font-medium mb-6 transition-colors">
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
          </svg>
          All Guides
        </Link>

        {/* Header */}
        <div className="mb-8">
          <h1 className="text-3xl sm:text-4xl font-bold text-white mb-4">{h1}</h1>

          {/* Editorial Intro — hidden on empty pages to avoid stale show references */}
          {shows.length > 0 && (
            <div className="text-gray-300 leading-relaxed text-base sm:text-lg space-y-3">
              {intro.split('\n\n').filter(Boolean).map((para, i) => (
                <p key={i}>{toPlainProse(para)}</p>
              ))}
            </div>
          )}

          {/* Meta line */}
          {shows.length > 0 && (
            <p className="text-fg-muted text-sm mt-3">
              {shows.length} {shows.length === 1 ? 'show' : 'shows'} | Last updated: {metadata.monthYear}
            </p>
          )}

          {/* Methodology blurb — E-E-A-T trust signal */}
          {shows.length > 0 && (
            <details className="mt-4 text-sm border border-white/10 rounded-lg px-4 py-3 group">
              <summary className="text-gray-300 hover:text-white cursor-pointer font-medium transition-colors flex items-center gap-2 list-none [&::-webkit-details-marker]:hidden">
                <svg className="w-4 h-4 text-fg-muted transition-transform group-open:rotate-90" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
                How We Rank
              </summary>
              <p className="mt-3 text-gray-400 leading-relaxed">
                Rankings are based on CriticScore, an aggregate of professional reviews from 400+ outlets
                including The New York Times, Vulture, and Variety. Top-tier outlets carry the most weight
                in the composite score. Each show needs a minimum number of reviews to qualify. Scores are
                recalculated weekly.{' '}
                <Link href="/methodology" className="text-brand hover:text-brand-hover transition-colors">
                  Learn more about our methodology
                </Link>.
              </p>
            </details>
          )}
        </div>

        {/* Year Page Navigation */}
        {yearPages.length > 0 && (
          <div className="mb-8 flex flex-wrap items-center gap-2">
            <span className="text-fg-muted text-sm py-1.5">By year:</span>
            <Link
              href={`/guides/${config.slug}`}
              className={`inline-flex items-center justify-center px-3 py-1.5 rounded-full text-sm transition-colors ${
                !year ? 'bg-cta text-white text-shadow-cta' : 'bg-surface-overlay hover:bg-surface-raised text-gray-400 hover:text-white'
              }`}
            >
              All
            </Link>
            {yearPages.filter(y => y <= currentYear).reverse().map(y => (
              <Link
                key={y}
                href={`/guides/${config.slug}-${y}`}
                className={`inline-flex items-center justify-center px-3 py-1.5 rounded-full text-sm transition-colors ${
                  year === y ? 'bg-cta text-white text-shadow-cta' : 'bg-surface-overlay hover:bg-surface-raised text-gray-400 hover:text-white'
                }`}
              >
                {y}
              </Link>
            ))}
          </div>
        )}

        {/* Show List */}
        {shows.length > 0 ? (
          <div className="space-y-4">
            {shows.map((show, index) => {
              const consensus = getCriticConsensus(show.id);
              const ticketLinks = sortTicketLinks(show.ticketLinks?.filter(Boolean) || []);
              const lotteryRush = getLotteryRush(show.id);
              // BRO-927: same synopsis-mislabeled-as-verdict bug as the show
              // page and compare page — `consensus || show.synopsis` put the
              // plot synopsis where a critics' verdict is expected for any
              // ranked show with reviews but no generated take.
              const criticsTakeMode = getCriticsTakeDisplayMode(!!consensus, !!show.criticScore, show.criticScore?.reviewCount || 0, !!show.synopsis);
              const displayText = criticsTakeMode === 'consensus' ? consensus
                : criticsTakeMode === 'coming-soon' ? "Critics' Take coming soon."
                : criticsTakeMode === 'synopsis' ? show.synopsis
                : null;
              const buzz = getAudienceBuzz(show.id);
              const audienceGrade = buzz && hasEnoughAudienceReviews(buzz) ? getAudienceGrade(buzz.combinedScore) : null;

              return (
                <div key={show.id} className="card p-4 sm:p-5">
                  <div className="flex items-start gap-3 sm:gap-4">
                    <RankBadge rank={index + 1} />

                    {/* Thumbnail — clickable, with ShowImage fallback */}
                    <Link href={`/show/${show.slug}`} className="w-20 h-20 sm:w-24 sm:h-24 rounded-lg overflow-hidden bg-surface-overlay flex-shrink-0 block">
                      <ShowImage
                        sizes="(min-width: 640px) 96px, 80px"
                        sources={[
                          show.images?.thumbnail ? getOptimizedImageUrl(show.images.thumbnail, 'thumbnail') : null,
                          show.images?.poster ? getOptimizedImageUrl(show.images.poster, 'thumbnail') : null,
                          show.images?.hero,
                        ]}
                        alt={`${show.title} ${getMarketLabel(show.category, show.venue)} ${show.type}`}
                        className="w-full h-full object-cover"
                        loading="lazy"
                        fallback={
                          <PosterPlaceholder className="bg-surface-overlay" />
                        }
                      />
                    </Link>

                    {/* Info */}
                    <div className="flex-1 min-w-0">
                      <h2 className="text-base sm:text-lg font-bold">
                        <Link
                          href={`/show/${show.slug}`}
                          className="text-white hover:text-brand transition-colors"
                        >
                          {show.title}
                        </Link>
                      </h2>
                      {/* Pills */}
                      <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                        <StatusBadge status={show.status} />
                        <FormatPill type={show.type} />
                      </div>
                      <p className="text-gray-400 text-xs sm:text-sm truncate mt-1">
                        {show.venue} {show.runtime && `\u00B7 ${show.runtime}`}
                      </p>
                      {(show.status === 'previews' || show.status === 'upcoming') && show.openingDate && (
                        <p className="text-purple-400 text-xs mt-0.5">
                          {/* Year included to match browse cards — upcoming guides list shows opening next calendar year */}
                          Opens {formatShowDate(show.openingDate)}
                        </p>
                      )}
                      {show.closingDate && show.status === 'open' && (
                        <p className="text-rose-400 text-xs mt-0.5">
                          {formatClosingLabel(show, formatShowDate(show.closingDate))}
                        </p>
                      )}
                    </div>

                    {/* Score — shared component, large size */}
                    <div className="flex-shrink-0 flex flex-col items-center gap-1.5">
                      <ScoreBadge
                        score={show.criticScore?.score}
                        size="lg"
                        reviewCount={show.criticScore?.reviewCount}
                        status={show.status}
                        showCrown
                        category={getTierMarket(show)}
                        tier1And2Count={(show.criticScore?.tier1Count ?? 0) + (show.criticScore?.tier2Count ?? 0)}
                        isCuratedHistorical={scoreDisplayArg(show)}
                        labelTbd
                      />
                      {audienceGrade && audienceGrade.grade !== '–' && (
                        <AudienceChip grade={audienceGrade} />
                      )}
                    </div>
                  </div>

                  {/* Critic Consensus or Synopsis fallback — clamped so long
                      press copy doesn't balloon one card vs its neighbors */}
                  {displayText && (
                    <p className={`text-sm leading-relaxed mt-3 line-clamp-3 break-words ${criticsTakeMode === 'coming-soon' ? 'text-fg-muted italic' : 'text-gray-400'}`}>
                      {displayText}
                    </p>
                  )}

                  {/* Ticket links — single row at bottom. "Get Tickets" first, others visible on desktop only.
                      Previews/upcoming shows sell tickets too — the upcoming guide's whole pitch is "book early".
                      Announced shows appear in this guide too (guide-pages.ts/browse-pages.ts admit them) but
                      may not be on sale yet — only let the officialUrl fallback through for them, never a bare
                      "Get Tickets" off a priceless ticketLinks entry (BRO-166 follow-up, same overpromise this
                      page's sibling in TicketButtonsAB already guards against for card #228). */}
                  {(show.status === 'open' || show.status === 'previews' || show.status === 'upcoming' ||
                    (show.status === 'announced' && ticketLinks.length === 0)) &&
                    (ticketLinks.length > 0 || Boolean(show.officialUrl)) && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      {/* Primary CTA — always visible. Falls back to Official Site
                          when there's no affiliate-able ticketLinks entry at all
                          (BRO-166) instead of rendering nothing. */}
                      {ticketLinks.length > 0 ? (
                        <TicketLink
                          showName={show.title}
                          showId={show.id}
                          showSlug={show.slug}
                          showStatus={show.status}
                          showCategory={show.category}
                          showScore={show.criticScore?.score ?? null}
                          platform={ticketLinks[0].platform}
                          url={ticketLinks[0].url}
                          pageType="guide"
                          linkPosition={0}
                          totalLinks={ticketLinks.length}
                          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-surface-overlay hover:bg-white/10 text-gray-300 hover:text-white text-sm font-medium transition-colors border border-white/10 min-h-[44px] sm:min-h-0"
                        >
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 5v2m0 4v2m0 4v2M5 5a2 2 0 00-2 2v3a2 2 0 110 4v3a2 2 0 002 2h14a2 2 0 002-2v-3a2 2 0 110-4V7a2 2 0 00-2-2H5z" />
                          </svg>
                          Get Tickets{ticketLinks[0].priceFrom ? ` from ${isLondonMarket(show.category) ? '£' : '$'}${ticketLinks[0].priceFrom}` : ''}
                        </TicketLink>
                      ) : show.officialUrl ? (
                        <TicketLink
                          showName={show.title}
                          showId={show.id}
                          showSlug={show.slug}
                          showStatus={show.status}
                          showCategory={show.category}
                          showScore={show.criticScore?.score ?? null}
                          platform="Official Site"
                          url={show.officialUrl}
                          pageType="guide"
                          linkPosition={0}
                          totalLinks={1}
                          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-surface-overlay hover:bg-white/10 text-gray-300 hover:text-white text-sm font-medium transition-colors border border-white/10 min-h-[44px] sm:min-h-0"
                        >
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
                          </svg>
                          Visit Official Site
                        </TicketLink>
                      ) : null}
                      {/* Other platforms — desktop only */}
                      {ticketLinks.slice(1, 4).map((link, i) => (
                        <TicketLink
                          key={link.platform}
                          showName={show.title}
                          showId={show.id}
                          showSlug={show.slug}
                          showStatus={show.status}
                          showCategory={show.category}
                          showScore={show.criticScore?.score ?? null}
                          platform={link.platform}
                          url={link.url}
                          pageType="guide"
                          linkPosition={i + 1}
                          totalLinks={ticketLinks.length}
                          className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-overlay hover:bg-white/10 text-gray-300 hover:text-white text-xs font-medium transition-colors border border-white/10"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 5v2m0 4v2m0 4v2M5 5a2 2 0 00-2 2v3a2 2 0 110 4v3a2 2 0 002 2h14a2 2 0 002-2v-3a2 2 0 110-4V7a2 2 0 00-2-2H5z" />
                          </svg>
                          {link.platform}
                        </TicketLink>
                      ))}
                      {ticketLinks.length > 0 && show.officialUrl && (
                        <TicketLink
                          showName={show.title}
                          showId={show.id}
                          showSlug={show.slug}
                          showStatus={show.status}
                          showCategory={show.category}
                          showScore={show.criticScore?.score ?? null}
                          platform="Official Site"
                          url={show.officialUrl}
                          pageType="guide"
                          totalLinks={(ticketLinks?.length ?? 0) + 1}
                          className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-overlay hover:bg-white/10 text-gray-300 hover:text-white text-xs font-medium transition-colors border border-white/10"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
                          </svg>
                          Official Site
                        </TicketLink>
                      )}
                      {/* Lottery/Rush — subdued, end of row */}
                      {lotteryRush && (
                        <Link
                          href={`/show/${show.slug}#discount-tickets`}
                          className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-overlay hover:bg-white/10 text-fg-muted hover:text-gray-300 text-xs font-medium transition-colors border border-white/5"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 5v2m0 4v2m0 4v2M5 5a2 2 0 00-2 2v3a2 2 0 110 4v3a2 2 0 002 2h14a2 2 0 002-2v-3a2 2 0 110-4V7a2 2 0 00-2-2H5z" />
                          </svg>
                          {openLotteryPrice(lotteryRush) ? `$${openLotteryPrice(lotteryRush)} Lottery` : anyRush(lotteryRush) ? `$${anyRush(lotteryRush)!.price} Rush` : 'Discount Tickets'}
                        </Link>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          /* Empty State */
          <div className="card p-6 sm:p-8 text-center">
            <div className="text-3xl sm:text-4xl mb-4"><TicketGlyph /></div>
            <h2 className="text-lg sm:text-xl font-bold text-white mb-2">No Shows Right Now</h2>
            <p className="text-gray-400 text-sm sm:text-base mb-6">
              There are no shows matching this guide at the moment. This page updates automatically. Check back soon!
            </p>
            {relatedGuides.length > 0 && (
              <div className="flex flex-wrap justify-center gap-2">
                {relatedGuides.slice(0, 3).map(guide => (
                  <Link
                    key={guide.slug}
                    href={`/guides/${guide.slug}`}
                    className="px-4 py-2.5 sm:py-2 rounded-full bg-surface-overlay hover:bg-surface-raised text-sm text-gray-300 hover:text-white transition-colors min-h-[44px] sm:min-h-0 flex items-center"
                  >
                    {guide.title}
                  </Link>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Related Content */}
        <div className="mt-10 sm:mt-12 pt-6 sm:pt-8 border-t border-white/10 space-y-6">
          {/* Related Guides */}
          {relatedGuides.length > 0 && (
            <div>
              <h2 className="text-base sm:text-lg font-bold text-white mb-3">Related Guides</h2>
              <div className="flex flex-wrap gap-2">
                {relatedGuides.map(guide => (
                  <Link
                    key={guide.slug}
                    href={`/guides/${guide.slug}`}
                    className="px-4 py-2.5 sm:py-2 rounded-full bg-surface-overlay hover:bg-surface-raised text-sm text-gray-300 hover:text-white transition-colors min-h-[44px] sm:min-h-0 flex items-center"
                  >
                    {guide.title}
                  </Link>
                ))}
              </div>
            </div>
          )}

          {/* Related Browse Pages */}
          {relatedBrowse.length > 0 && (
            <div>
              <h2 className="text-base sm:text-lg font-bold text-white mb-3">Browse by Category</h2>
              <div className="flex flex-wrap gap-2">
                {relatedBrowse.map(page => (
                  <Link
                    key={page.slug}
                    href={`/browse/${page.slug}`}
                    className="px-4 py-2.5 sm:py-2 rounded-full bg-surface-overlay hover:bg-surface-raised text-sm text-gray-300 hover:text-white transition-colors min-h-[44px] sm:min-h-0 flex items-center"
                  >
                    {page.title}
                  </Link>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Methodology Link */}
        <div className="mt-8 text-sm text-fg-muted border-t border-white/5 pt-6">
          <Link href="/methodology" className="text-brand hover:text-brand-hover transition-colors">
            How are scores calculated? →
          </Link>
        </div>
      </div>
    </>
  );
}
