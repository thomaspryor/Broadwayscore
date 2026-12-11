
import TicketOutline from '@/components/TicketOutline';
import { getClosingExtensionCount } from '@/lib/closing-label';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { Metadata } from 'next';
import {
  getOffBroadwayTheaterBySlug,
  getAllOffBroadwayTheaterSlugs,
  getOffBroadwayComplexBySlug,
  getAllOffBroadwayComplexSlugs,
  getOffBroadwayComplexForVenue,
  type TheaterComplex,
} from '@/lib/data-core';
import type { Theater } from '@/lib/data-types';
import { getAudienceBuzz, getAudienceGrade, hasEnoughAudienceReviews } from '@/lib/data-audience';
import { generateBreadcrumbSchema, generateTheaterSchema, BASE_URL, SITE_OG_IMAGE, fitMetaDescription } from '@/lib/seo';
import { ScoreBadge, StatGrid, FormatPill, ProductionPill, StatusBadge, getScoreTier } from '@/components/show-cards';
import { getOptimizedImageUrl } from '@/lib/images';
import { getTheaterAvgScore } from '@/lib/theater-avg-score';
import { getBroadwayDuration } from '@/lib/date-utils';
import TheaterDetailClient from '../../../theater/[slug]/TheaterDetailClient';
import Breadcrumb from '@/components/Breadcrumb';
import VenueInfoCard from '@/components/VenueInfoCard';

export function generateStaticParams() {
  const slugs = new Set([...getAllOffBroadwayTheaterSlugs(), ...getAllOffBroadwayComplexSlugs()]);
  return Array.from(slugs).map((slug) => ({ slug }));
}

function isComplex(t: Theater | TheaterComplex): t is TheaterComplex {
  return 'subVenues' in t;
}

/** Complex pages (e.g. Atlantic Theater Company) take priority over a same-slug venue —
 * a complex is a superset (its own shows + every sub-venue's shows). */
function resolveOffBroadwayVenue(slug: string): {
  theater: Theater | TheaterComplex | undefined;
  parentComplex: { name: string; slug: string } | undefined;
} {
  const complex = getOffBroadwayComplexBySlug(slug);
  if (complex) return { theater: complex, parentComplex: undefined };
  const theater = getOffBroadwayTheaterBySlug(slug);
  if (!theater) return { theater: undefined, parentComplex: undefined };
  return { theater, parentComplex: getOffBroadwayComplexForVenue(slug) };
}

function getGoogleMapsUrl(address: string): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
}

export async function generateMetadata(props: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const params = await props.params;
  const { theater } = resolveOffBroadwayVenue(params.slug);
  if (!theater) return { title: 'Theater Not Found' };

  const canonicalUrl = `${BASE_URL}/off-broadway/theater/${params.slug}`;
  const currentShowText = theater.currentShow
    ? `Currently showing: ${theater.currentShow.title}.`
    : 'View show history and information.';
  // Address and seat count lead (BRO-8173): what people search a venue for.
  const where = theater.address ? `, an Off-Broadway theater at ${theater.address}` : ' in New York City';
  const capacityText = theater.capacity ? ` ${theater.capacity.toLocaleString()} seats.` : '';
  const description = fitMetaDescription(`${theater.name}${where}.${capacityText} ${currentShowText} See all ${theater.showCount} shows, scores, and theater details.`);

  return {
    title: { absolute: `${theater.name}: Off-Broadway Theater` },
    description,
    alternates: { canonical: canonicalUrl },
    openGraph: {
      images: [SITE_OG_IMAGE],
      title: `${theater.name}: Off-Broadway Theater`,
      description,
      url: canonicalUrl,
      type: 'website',
      siteName: 'Broadway Scorecard',
    },
    twitter: {
      card: 'summary_large_image',
      title: `${theater.name}: Off-Broadway Theater`,
      description,
    },
  };
}

export default async function OffBroadwayTheaterPage(props: { params: Promise<{ slug: string }> }) {
  const params = await props.params;
  const { theater, parentComplex } = resolveOffBroadwayVenue(params.slug);
  if (!theater) notFound();
  const subVenues = isComplex(theater) ? theater.subVenues : [];

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: 'Off-Broadway', url: `${BASE_URL}/off-broadway` },
    { name: 'Theaters', url: `${BASE_URL}/off-broadway/theater` },
    { name: theater.name, url: `${BASE_URL}/off-broadway/theater/${params.slug}` },
  ]);

  // Venue address and official site for search engines (BRO-8088); show events are left to show pages.
  const theaterSchema = generateTheaterSchema({
    name: theater.name,
    slug: params.slug,
    path: `/off-broadway/theater/${params.slug}`,
    country: 'US',
    address: theater.address,
    website: theater.website,
    geo: theater.geo,
    capacity: theater.capacity,
    pastShows: [],
  });

  // Compute stats
  const { avgScore, sampleLabel: avgScoreLabel } = getTheaterAvgScore(theater.allShows);

  // Serialize shows for client component (identical shape to Broadway detail page)
  const theaterShows = theater.allShows.map(show => {
    const buzz = getAudienceBuzz(show.id);
    return {
      id: show.id,
      slug: show.slug,
      title: show.title,
      openingDate: show.openingDate || show.previewsStartDate || '',
      closingDate: show.closingDate ?? undefined,
      closingExtensionCount: getClosingExtensionCount(show) || undefined,
      status: show.status,
      type: show.type,
      isRevival: show.isRevival ?? undefined,
      images: show.images,
      criticScore: show.criticScore
        ? {
            score: show.criticScore.score,
            reviewCount: show.criticScore.reviewCount,
            tier1Count: show.criticScore.tier1Count,
            tier2Count: show.criticScore.tier2Count,
          }
        : undefined,
      audienceCombinedScore: buzz && hasEnoughAudienceReviews(buzz) ? buzz.combinedScore : null,
      audienceGrade: buzz && hasEnoughAudienceReviews(buzz) ? getAudienceGrade(buzz.combinedScore) : null,
    };
  });

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify([breadcrumbSchema, theaterSchema]).replace(/</g, '\\u003c'),
        }}
      />
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-8">
        <Breadcrumb
          items={[
            { label: 'Home', href: '/' },
            { label: 'Off-Broadway', href: '/off-broadway' },
            { label: 'Theaters', href: '/off-broadway/theater' },
            { label: theater.name },
          ]}
        />

        {/* Header */}
        <div className="mb-6">
          {parentComplex && (
            <Link
              href={`/off-broadway/theater/${parentComplex.slug}`}
              className="inline-flex items-center gap-1 text-xs text-gray-400 hover:text-brand transition-colors mb-2"
            >
              Part of {parentComplex.name}
              <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
              </svg>
            </Link>
          )}
          <div className="flex items-center gap-3 mb-3">
            <div>
              <h1 className="text-2xl sm:text-3xl font-bold text-white">{theater.name}</h1>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1">
                {theater.address && (
                  <a
                    href={getGoogleMapsUrl(theater.address)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-gray-400 text-sm hover:text-brand transition-colors inline-flex items-center gap-1"
                  >
                    {theater.address}
                    <svg className="w-3 h-3 opacity-50" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                    </svg>
                  </a>
                )}
                <span className="text-fg-muted text-xs">New York City</span>
              </div>
            </div>
          </div>

          {/* Stats row (seats, when verified, are in the Venue info card) */}
          <StatGrid
            columns={2}
            className="mb-4"
            stats={[
              { label: 'Past Shows', value: theater.allShows.length },
              { label: 'Avg Score', value: avgScore ?? '–', node: <ScoreBadge score={avgScore ?? undefined} size="sm" />, subtitle: avgScoreLabel },
            ]}
          />

          {/* Now Playing */}
          {theater.currentShow && (
            <Link
              href={`/show/${theater.currentShow.slug}`}
              className="card p-4 sm:p-5 mb-4 border border-status-open/30 hover:border-status-open/50 transition-colors group block"
            >
              <p className="text-[10px] font-medium uppercase tracking-wider text-status-open mb-2">Now Playing</p>
              <div className="flex items-center gap-3 sm:gap-4">
                <div className="w-14 h-14 sm:w-16 sm:h-16 rounded-lg overflow-hidden bg-surface-overlay flex-shrink-0">
                  {theater.currentShow.images?.thumbnail ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={getOptimizedImageUrl(theater.currentShow.images.thumbnail, 'thumbnail')}
                      alt={theater.currentShow.title}
                      className="w-full h-full object-cover"
                      loading="eager"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center"><span className="text-xl"><TicketOutline /></span></div>
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="text-lg font-bold text-white group-hover:text-brand transition-colors truncate">{theater.currentShow.title}</h3>
                  <div className="flex flex-wrap items-center gap-1.5 mt-1 text-xs text-fg-muted">
                    <FormatPill type={theater.currentShow.type} />
                    {theater.currentShow.isRevival && <ProductionPill isRevival />}
                    <StatusBadge status={theater.currentShow.status} />
                    {(() => {
                      const duration = getBroadwayDuration(
                        theater.currentShow!.openingDate || theater.currentShow!.previewsStartDate || '',
                        'off-Broadway'
                      );
                      return duration ? <span className="text-fg-muted">{duration}</span> : null;
                    })()}
                  </div>
                </div>
                {(() => {
                  const score = theater.currentShow!.criticScore?.score;
                  const tier = getScoreTier(score ?? null);
                  return (
                    <div className="flex flex-col items-center gap-1 flex-shrink-0">
                      <ScoreBadge score={score} size="md" showCrown status={theater.currentShow!.status} />
                      {tier && (
                        <span
                          className="text-[9px] font-semibold uppercase tracking-wide whitespace-nowrap"
                          style={{ color: tier.color }}
                          title={tier.tooltip}
                        >
                          {tier.label}
                        </span>
                      )}
                    </div>
                  );
                })()}
              </div>
            </Link>
          )}

          {/* Verified venue facts (BRO-8088); renders nothing when none are verified */}
          <VenueInfoCard theater={theater} />

          {/* Sub-venues under this complex */}
          {subVenues.length > 0 && (
            <div className="card p-4 mb-4 border border-white/5">
              <p className="text-xs font-medium uppercase tracking-wider text-fg-muted mb-2">Also Home To</p>
              <div className="flex flex-wrap gap-2">
                {subVenues.map(sv => (
                  <Link
                    key={sv.slug}
                    href={`/off-broadway/theater/${sv.slug}`}
                    className="text-sm text-gray-300 hover:text-brand transition-colors px-3 py-1.5 rounded-full bg-surface-overlay border border-white/10"
                  >
                    {sv.name}
                  </Link>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Show list with sort/toggle (reuses Broadway component) */}
        <h2 className="text-lg font-bold text-white mb-1">All Shows</h2>
        <p className="text-xs text-fg-muted mb-3">Covers Off-Broadway productions in our database.</p>
        <TheaterDetailClient shows={theaterShows} />
      </div>
    </>
  );
}
