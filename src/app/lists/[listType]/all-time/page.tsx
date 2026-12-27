/**
 * /lists/[listType]/all-time — Gold List all-time page
 * Shows top qualifying shows across all seasons
 *
 * Matches homepage card layout: pills + dates + larger thumbnails + real ScoreBadge
 */

import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { GOLD_LIST_CONFIGS, GOLD_LIST_MAP, isValidGoldListType, marketFromListType, marketLabelFromListType } from '@/config/gold-lists';
import type { GoldListType } from '@/config/gold-lists';
import {
  getComputedGoldList,
  getSeasonsForList,
} from '@/lib/data-gold-list-badges';
import { getOptimizedImageUrl } from '@/lib/images';
import { ScoreBadge, getScoreTier } from '@/components/show-cards/ScoreBadge';
import { FormatPill, StatusBadge, ProductionPill } from '@/components/show-cards/ShowPills';
import { generateBreadcrumbSchema, generateItemListSchema, generateGoldListFAQSchema } from '@/lib/seo';
import { SeasonSelect } from '@/components/SeasonSelect';
import { formatGoldListDate, RankBadge, ValueBadge, AudienceGradeBadge } from '@/components/gold-list/GoldListCards';
import { GoldListBadge } from '@/components/gold-list/GoldListBadge';
import { GoldListNav } from '@/components/gold-list/GoldListNav';
import Breadcrumb from '@/components/Breadcrumb';
import TicketGlyph from '@/components/TicketGlyph';
import PosterPlaceholder from '@/components/show-cards/PosterPlaceholder';
import { jsonLdHtml } from '@/lib/json-ld';

const BASE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://broadwayscorecard.com';

export function generateStaticParams() {
  return GOLD_LIST_CONFIGS.map(c => ({ listType: c.type }));
}

export async function generateMetadata(props: { params: Promise<{ listType: string }> }): Promise<Metadata> {
  const params = await props.params;
  const config = GOLD_LIST_MAP[params.listType as GoldListType];
  if (!config) return {};

  const title = `${config.title}: All-Time`;
  const market = marketLabelFromListType(params.listType as GoldListType);
  const description = `${config.description}. The top ${config.maxAllTime} ${market} shows of all time.`;

  return {
    title,
    description,
    alternates: {
      canonical: `${BASE_URL}/lists/${params.listType}/all-time`,
    },
    openGraph: {
      title: `${config.title}: All-Time`,
      description,
      url: `${BASE_URL}/lists/${params.listType}/all-time`,
      images: [{ url: `${BASE_URL}/og/home.png`, width: 1200, height: 630 }],
    },
    twitter: {
      card: 'summary',
      title: `${config.title}: All-Time`,
      description,
    },
  };
}

export default async function GoldListAllTimePage(props: { params: Promise<{ listType: string }> }) {
  const params = await props.params;
  const { listType } = params;

  if (!isValidGoldListType(listType)) {
    notFound();
  }

  const config = GOLD_LIST_MAP[listType as GoldListType];
  const entries = getComputedGoldList(listType, 'all-time');
  const allSeasons = getSeasonsForList(listType);
  const isAudienceList = listType.startsWith('audience-gold');
  const isCriticList = listType.startsWith('critical-gold');
  const listCategory = marketFromListType(listType as GoldListType);

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: 'Gold Lists', url: `${BASE_URL}/lists` },
    { name: config.shortTitle, url: `${BASE_URL}/lists/${listType}/all-time` },
    { name: 'All-Time', url: `${BASE_URL}/lists/${listType}/all-time` },
  ]);

  const itemListSchema = generateItemListSchema(
    entries.map(entry => ({
      name: entry.title,
      url: `${BASE_URL}/show/${entry.slug}`,
      image: entry.thumbnail ? `${BASE_URL}${entry.thumbnail}` : undefined,
      venue: entry.venue,
      startDate: entry.openingDate || undefined,
      endDate: entry.closingDate,
      status: entry.status || undefined,
    })),
    `${config.title}: All-Time`
  );

  return (
    <div className="min-h-screen bg-surface">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdHtml([breadcrumbSchema, itemListSchema, generateGoldListFAQSchema(config, { entryCount: entries.length, topShow: entries[0]?.title })]) }}
      />
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-6 sm:py-8 flex flex-col">
        {/* Breadcrumb */}
        <Breadcrumb className="order-first mb-4" items={[
          { label: 'Home', href: '/' },
          { label: 'Gold Lists', href: '/lists' },
          { label: `${config.shortTitle}: All-Time` },
        ]} />

        {/* Back Link */}
        <Link href="/lists" className="order-first hidden sm:inline-flex self-start items-center gap-1.5 text-brand hover:text-brand-hover text-sm font-medium mb-6 transition-colors">
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
          </svg>
          All Gold Lists
        </Link>

        {/* Header: description and count follow the list on phones (BRO-9603) */}
        <h1 className="order-1 text-3xl sm:text-4xl font-bold text-white mb-3 inline-flex items-center gap-2 self-start">
            <GoldListBadge type={listType as GoldListType} size="md" />
            <span>{config.title}</span>
          </h1>
        <div className="order-5 sm:order-2 mt-8 sm:mt-0 mb-6">
          <p className="text-gray-300 leading-relaxed">
            {config.description}
          </p>
          <p className="text-fg-muted text-sm mt-3">
            {entries.length} {entries.length === 1 ? 'show' : 'shows'} across all seasons | All-Time
          </p>
        </div>

        {/* Market → Venue Tier → List Type navigation */}
        <div className="order-2 sm:order-3"><GoldListNav currentListType={listType as GoldListType} seasonSlug="all-time" /></div>

        {/* Season Selector */}
        <div className="order-3 sm:order-4 flex items-center gap-2 mb-6">
          <span className="flex items-center px-3 py-1.5 rounded-lg text-sm font-medium bg-white/10 text-white border border-transparent">
            All-Time
          </span>
          <span aria-hidden="true" className="text-white/25">|</span>
          <SeasonSelect listType={listType} seasons={allSeasons} currentSeason="" />
        </div>

        {/* Show List */}
        {entries.length > 0 ? (
          <div className="order-4 sm:order-5 space-y-3 sm:space-y-4">
            {entries.map((entry, index) => (
              <Link
                key={`${entry.showId}-${entry.season}`}
                href={`/show/${entry.slug}`}
                className="card p-3 sm:p-4 flex items-center gap-3 sm:gap-4 hover:bg-surface-raised/80 transition-colors group"
              >
                <RankBadge rank={entry.rank} />

                {/* Thumbnail */}
                <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-lg overflow-hidden bg-surface-overlay flex-shrink-0">
                  {entry.thumbnail ? (
                    <img
                      src={getOptimizedImageUrl(entry.thumbnail, 'thumbnail')}
                      alt={`${entry.title} ${entry.type || 'show'}`}
                      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                      width={96}
                      height={96}
                      loading={index < 4 ? 'eager' : 'lazy'}
                    />
                  ) : (
                    <PosterPlaceholder />
                  )}
                </div>

                {/* Info */}
                <div className="flex-1 min-w-0">
                  <h2 className="font-bold text-white text-base sm:text-xl group-hover:text-brand transition-colors truncate">
                    {entry.title}
                  </h2>
                  <div className="flex flex-wrap items-center gap-1 mt-1">
                    {entry.type && <FormatPill type={entry.type} />}
                    {entry.isRevival !== undefined && <ProductionPill isRevival={entry.isRevival} />}
                    {entry.status && <StatusBadge status={entry.status} />}
                  </div>
                  <p className="text-xs text-gray-400 mt-1.5 truncate">
                    {entry.openingDate ? (
                      <>
                        {entry.status === 'closed' && entry.closingDate ? (
                          <>
                            <span className="text-fg-muted">Closed {formatGoldListDate(entry.closingDate)}</span>
                            <span className="text-fg-muted"> · Opened {formatGoldListDate(entry.openingDate)}</span>
                          </>
                        ) : (
                          <>Opened {formatGoldListDate(entry.openingDate)}</>
                        )}
                        <span className="text-fg-muted"> · {entry.season}</span>
                      </>
                    ) : (
                      <span className="text-fg-muted">{entry.venue} · {entry.season}</span>
                    )}
                  </p>
                </div>

                {/* Score/Value */}
                {isCriticList ? (
                  <div className="flex flex-col items-center gap-0.5 flex-shrink-0">
                    {(() => { const tier = getScoreTier(entry.value, listCategory); return tier ? (
                      <span className="text-[9px] font-semibold uppercase tracking-wide whitespace-nowrap"
                        style={{ color: tier.color }}>{tier.label}</span>
                    ) : null; })()}
                    <ScoreBadge score={entry.value} size="lg" showCrown status={entry.status || undefined} category={listCategory} />
                  </div>
                ) : isAudienceList ? (
                  <AudienceGradeBadge score={entry.value} />
                ) : (
                  <ValueBadge displayValue={entry.displayValue} label={config.metricLabel} />
                )}
              </Link>
            ))}
          </div>
        ) : (
          <div className="order-4 sm:order-5 card p-6 sm:p-8 text-center">
            <div className="text-3xl sm:text-4xl mb-4"><TicketGlyph /></div>
            <h2 className="text-lg sm:text-xl font-bold text-white mb-2">No Shows Qualify</h2>
            <p className="text-gray-400 text-sm sm:text-base">
              {listType === 'hot-ticket-gold'
                ? 'Capacity data is limited. More seasons will be added as data becomes available.'
                : 'No shows met the minimum threshold across all seasons.'}
            </p>
          </div>
        )}

        {/* Footer */}
        <footer className="order-6 text-sm text-fg-muted border-t border-white/5 pt-6 mt-8">
          <p>
            <strong className="text-gray-400">Methodology:</strong> {config.minDataRequirement}.
            {config.threshold > 0 && ` Minimum ${config.metricLabel.toLowerCase()}: ${config.threshold}${config.metricSuffix}.`}
            {' '}Top {config.maxAllTime} across all seasons since 2005.
          </p>
        </footer>
      </div>
    </div>
  );
}
