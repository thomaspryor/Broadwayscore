/**
 * /top-10-of-2026 — Broadway Scorecard's own Top 10 of calendar year 2026 (BRO-9170).
 * Same data and card layout as the Critical Gold season pages; ranked by the
 * canonical Critic Score. Selection lives in scripts/lib/year-top-ten.js.
 */
import Link from 'next/link';
import type { Metadata } from 'next';
import { getBroadwayShows } from '@/lib/data-core';
import { displaysCriticScore } from '@/lib/critic-score-display';
import { getOptimizedImageUrl } from '@/lib/images';
import { getMarketMinReviews } from '@/lib/market-utils';
import { ScoreBadge, getScoreTier } from '@/components/show-cards/ScoreBadge';
import { FormatPill, StatusBadge, ProductionPill } from '@/components/show-cards/ShowPills';
import { RankBadge, formatGoldListDate } from '@/components/gold-list/GoldListCards';
import Breadcrumb from '@/components/Breadcrumb';
import { generateBreadcrumbSchema, generateItemListSchema } from '@/lib/seo';
import { selectYearTopTen } from '../../../scripts/lib/year-top-ten';

const BASE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://broadwayscorecard.com';
const YEAR = 2026;
const TITLE = `Broadway Scorecard's Top 10 of ${YEAR}`;
const DESCRIPTION = `The ten best-reviewed Broadway shows that opened in calendar ${YEAR}, ranked by critic score across every major outlet.`;

function getEntries() {
  const rows = getBroadwayShows().map(s => ({
    id: s.id,
    slug: s.slug,
    title: s.title,
    category: s.category,
    type: s.type,
    isRevival: s.isRevival,
    status: s.status,
    venue: s.venue,
    openingDate: s.openingDate,
    closingDate: s.closingDate,
    thumbnail: s.images?.thumbnail ?? null,
    score: s.criticScore?.score,
    reviewCount: s.criticScore?.reviewCount ?? 0,
    show: s,
  }));
  return selectYearTopTen(rows, YEAR, (r: { show: Parameters<typeof displaysCriticScore>[0] }) => displaysCriticScore(r.show)) as Array<typeof rows[number] & { rank: number; tied: boolean }>;
}

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: `${BASE_URL}/top-10-of-${YEAR}` },
  openGraph: { title: TITLE, description: DESCRIPTION, url: `${BASE_URL}/top-10-of-${YEAR}`, images: [{ url: `${BASE_URL}/og/home.png`, width: 1200, height: 630 }] },
  twitter: { card: 'summary', title: TITLE, description: DESCRIPTION },
};

export default function Top10Page() {
  const entries = getEntries();
  const minReviews = getMarketMinReviews('broadway');

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: TITLE, url: `${BASE_URL}/top-10-of-${YEAR}` },
  ]);
  const itemListSchema = generateItemListSchema(
    entries.map(e => ({
      name: e.title,
      url: `${BASE_URL}/show/${e.slug}`,
      image: e.thumbnail ? `${BASE_URL}${e.thumbnail}` : undefined,
      venue: e.venue,
      startDate: e.openingDate || undefined,
      endDate: e.closingDate || undefined,
      status: e.status || undefined,
    })),
    TITLE,
  );

  return (
    <div className="min-h-screen bg-surface">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify([breadcrumbSchema, itemListSchema]) }} />
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
        <Breadcrumb className="mb-4" items={[{ label: 'Home', href: '/' }, { label: `Top 10 of ${YEAR}` }]} />

        <div className="mb-6">
          <h1 className="text-3xl sm:text-4xl leading-tight font-bold text-white mb-3">{TITLE}</h1>
          <p className="text-gray-300 leading-relaxed">
            The best-reviewed shows to open on Broadway this calendar year, ranked by Critic Score. Every score here
            comes from the same formula as the rest of the site, so each show also sits on our{' '}
            <Link href="/lists" className="text-brand hover:text-brand-hover">Critical Gold Lists</Link> when it clears the bar.
          </p>
        </div>

        <div className="space-y-3 sm:space-y-4">
          {entries.map((entry, index) => {
            const tier = getScoreTier(entry.score as number, 'broadway');
            return (
              <Link key={entry.id} href={`/show/${entry.slug}`} className="card p-3 sm:p-4 flex items-center gap-3 sm:gap-4 hover:bg-surface-raised/80 transition-colors group">
                <RankBadge rank={entry.rank} />
                <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-lg overflow-hidden bg-surface-overlay flex-shrink-0">
                  {entry.thumbnail ? (
                    <img src={getOptimizedImageUrl(entry.thumbnail, 'thumbnail')} alt={`${entry.title} ${entry.type || 'show'}`} className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" width={96} height={96} loading={index < 4 ? 'eager' : 'lazy'} />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center"><span className="text-2xl">🎭</span></div>
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <h2 className="font-bold text-white text-base sm:text-xl group-hover:text-brand transition-colors truncate">{entry.title}</h2>
                  <div className="flex flex-wrap items-center gap-1 mt-1">
                    {entry.type && <FormatPill type={entry.type} />}
                    {entry.isRevival !== undefined && <ProductionPill isRevival={entry.isRevival} />}
                    {entry.status && <StatusBadge status={entry.status} />}
                  </div>
                  <p className="text-xs text-gray-400 mt-1.5 truncate">
                    {entry.openingDate && <>Opened {formatGoldListDate(entry.openingDate)}</>}
                    {entry.venue && <span className="text-fg-muted"> · {entry.venue}</span>}
                  </p>
                </div>
                <div className="flex flex-col items-center gap-0.5 flex-shrink-0">
                  {tier && <span className="text-[9px] font-semibold uppercase tracking-wide whitespace-nowrap" style={{ color: tier.color }}>{tier.label}</span>}
                  <ScoreBadge score={entry.score as number} size="lg" showCrown status={entry.status || undefined} category="broadway" />
                </div>
              </Link>
            );
          })}
        </div>

        <footer className="text-sm text-fg-muted border-t border-white/5 pt-6 mt-8 space-y-2">
          <p>
            <strong className="text-gray-400">Who is eligible:</strong> Broadway productions that opened between
            January 1 and December 31, {YEAR} (the calendar year, not the Tony season), with at least {minReviews} scored
            critic reviews so the Critic Score is shown. Revivals and new works both count. Ranked by the rounded Critic Score shown on each badge; shows with the same score share a rank, and every show tied at No. 10 is included.
          </p>
          <p>
            Scores for recent openings can still move as late reviews arrive.{' '}
            <Link href="/methodology" className="text-brand hover:text-brand-hover">How scores work</Link>
          </p>
        </footer>
      </div>
    </div>
  );
}
