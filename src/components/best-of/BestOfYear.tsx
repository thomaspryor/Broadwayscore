/**
 * Broadway Scorecard's Best of the year (BRO-9170): three Top 5s (Critics,
 * Audiences with Reddit removed for every show, Overall half and half) for one
 * market. Used by /best-of-2026 (Broadway) and /best-of-2026/off-broadway.
 * Selection and per-market rules live in scripts/lib/year-top-ten.js.
 */
import Link from 'next/link';
import type { Metadata } from 'next';
import { getBroadwayShows, getOffBroadwayShows } from '@/lib/data-core';
import { getAudienceBuzz } from '@/lib/data-audience';
import { displaysCriticScore } from '@/lib/critic-score-display';
import { getOptimizedImageUrl } from '@/lib/images';
import { getMarketMinReviews } from '@/lib/market-utils';
import { ScoreBadge, getScoreTier } from '@/components/show-cards/ScoreBadge';
import { FormatPill, ProductionPill } from '@/components/show-cards/ShowPills';
import { AudienceGradeTile } from '@/components/show-cards/AudienceGradeTile';
import { RankBadge, formatGoldListDate } from '@/components/gold-list/GoldListCards';
import Breadcrumb from '@/components/Breadcrumb';
import { generateBreadcrumbSchema, generateItemListSchema } from '@/lib/seo';
import { selectYearBestLists, audienceWithoutReddit, bestOfCutoffIso, BEST_OF_RULES } from '../../../scripts/lib/year-top-ten';

const BASE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://broadwayscorecard.com';
const YEAR = 2026;
// The cutoff follows the build date in New York (the site rebuilds at least every 3h) and stops
// at Dec 31, so shows that open later in the year are considered without a manual edit.
const AS_OF_ISO = bestOfCutoffIso(new Date(), YEAR);
export const AS_OF = new Date(`${AS_OF_ISO}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

export type BestOfMarket = 'broadway' | 'off-broadway';
export const MARKETS: Record<BestOfMarket, { label: string; path: string; getShows: () => ReturnType<typeof getBroadwayShows> }> = {
  broadway: { label: 'Broadway', path: `/best-of-${YEAR}`, getShows: getBroadwayShows },
  'off-broadway': { label: 'Off-Broadway', path: `/best-of-${YEAR}/off-broadway`, getShows: getOffBroadwayShows },
};
export const titleFor = (m: BestOfMarket) => m === 'broadway' ? `Broadway Scorecard's Best of ${YEAR}` : `Broadway Scorecard's Best of ${YEAR}: Off-Broadway`;
const descriptionFor = (m: BestOfMarket) => `The top ${MARKETS[m].label} shows that opened in ${YEAR}, three ways: what critics loved, what audiences loved, and the overall Top 5 that weighs both equally.`;

type Row = {
  id: string; slug: string; title: string; category: string; type?: string; isRevival?: boolean;
  venue?: string; openingDate?: string; closingDate?: string | null; status?: string; thumbnail: string | null;
  criticScore: number | undefined; reviewCount: number; audienceScore: number | null; audienceCount: number;
  show: Parameters<typeof displaysCriticScore>[0];
};
type Ranked = Row & { rank: number; overallScore?: number };

export function getBestOfLists(market: BestOfMarket) {
  const rows: Row[] = MARKETS[market].getShows().map(s => {
    const buzz = getAudienceBuzz(s.id);
    const aud = buzz
      ? audienceWithoutReddit(buzz.sources, { category: s.category, status: s.status, closingDate: s.closingDate, previewsStartDate: s.previewsStartDate, openingDate: s.openingDate })
      : { score: null, count: 0 };
    return {
      id: s.id, slug: s.slug, title: s.title, category: s.category ?? market, type: s.type, isRevival: s.isRevival,
      venue: s.venue, openingDate: s.openingDate, closingDate: s.closingDate, status: s.status,
      thumbnail: s.images?.thumbnail ?? null,
      criticScore: s.criticScore?.score, reviewCount: s.criticScore?.reviewCount ?? 0,
      audienceScore: aud.score, audienceCount: aud.count, show: s,
    };
  });
  const rules = BEST_OF_RULES[market];
  const lists = selectYearBestLists(rows, YEAR, {
    ...rules,
    today: AS_OF_ISO,
    criticOk: (r: Row) => displaysCriticScore(r.show),
  }) as { critics: Ranked[]; audiences: Ranked[]; overall: Ranked[] };
  // Plays and musicals in this market still to open before Dec 31.
  const stillToOpen = rows.filter(r => r.openingDate && r.openingDate > AS_OF_ISO && r.openingDate <= `${YEAR}-12-31`
    && (!rules.types || rules.types.includes(r.type as string))).length;
  return { ...lists, rules, stillToOpen };
}

export const bestOfCanonical = (market: BestOfMarket) => `${BASE_URL}${MARKETS[market].path}`;

/** Title, description and share tags. Each page adds its own alternates.canonical (seo-canonical-self.test.mjs reads the page file). */
export function bestOfMetadata(market: BestOfMarket): Metadata {
  const title = titleFor(market);
  const description = descriptionFor(market);
  const url = bestOfCanonical(market);
  return {
    title,
    description,
    // Share image comes from the route's opengraph-image.tsx (renderBestOfOgImage).
    openGraph: { title, description, url, type: 'article' },
    twitter: { card: 'summary_large_image', title, description },
  };
}

const labelClass = 'text-[9px] font-semibold uppercase tracking-wide text-gray-400';

function ScoreColumn({ entry, mode, market }: { entry: Ranked; mode: 'critics' | 'audiences' | 'overall'; market: BestOfMarket }) {
  const overallTier = mode === 'overall' && entry.overallScore != null ? getScoreTier(Math.round(entry.overallScore), market) : null;
  return (
    <div className="flex flex-col items-center gap-1 flex-shrink-0">
      {mode === 'overall' && entry.overallScore != null && (
        <>
          <span className="text-[9px] font-semibold uppercase tracking-wide text-white">Overall</span>
          <span className="text-3xl font-bold leading-tight" style={overallTier ? { color: overallTier.color } : undefined}>
            {Math.round(entry.overallScore)}
          </span>
        </>
      )}
      <div className={`items-start gap-1.5 ${mode === 'overall' ? 'hidden sm:flex' : 'flex'}`}>
        {mode !== 'audiences' && (
          <div className="flex flex-col items-center gap-1">
            <span className={labelClass}>Critics</span>
            <ScoreBadge score={entry.criticScore as number} size={mode === 'critics' ? 'md' : 'xs'} status={entry.status || undefined} category={market} />
          </div>
        )}
        {mode !== 'critics' && (
          <div className="flex flex-col items-center gap-1">
            <span className={labelClass}>Audience</span>
            <AudienceGradeTile score={entry.audienceScore} small={mode === 'overall'} />
          </div>
        )}
      </div>
    </div>
  );
}

function rankedBy(entry: Ranked, mode: 'critics' | 'audiences' | 'overall') {
  if (mode === 'critics') return `Critic Score ${Math.round(entry.criticScore as number)}`;
  if (mode === 'audiences') return `Audience score ${Math.round(entry.audienceScore as number)}`;
  return `Critics ${Math.round(entry.criticScore as number)}, audiences ${Math.round(entry.audienceScore as number)}`;
}

function ListSection({ id, heading, blurb, entries, mode, market }: { id: string; heading: string; blurb: string; entries: Ranked[]; mode: 'critics' | 'audiences' | 'overall'; market: BestOfMarket }) {
  return (
    <section id={id} className="mb-10 scroll-mt-20">
      <h2 className="text-2xl font-bold text-white mb-1">{heading}</h2>
      <p className="text-sm text-gray-400 mb-4">{blurb}</p>
      <div className="space-y-3">
        {entries.map(entry => (
          <Link key={entry.id} href={`/show/${entry.slug}`} className="card p-3 sm:p-4 flex items-center gap-3 sm:gap-4 hover:bg-surface-raised/80 transition-colors group">
            <RankBadge rank={entry.rank} />
            <div className="w-16 h-16 sm:w-20 sm:h-20 rounded-lg overflow-hidden bg-surface-overlay flex-shrink-0">
              {entry.thumbnail ? (
                <img src={getOptimizedImageUrl(entry.thumbnail, 'thumbnail')} alt={`${entry.title} ${entry.type || 'show'}`} className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" width={80} height={80} loading="eager" />
              ) : (
                <div className="w-full h-full flex items-center justify-center"><span className="text-2xl font-bold text-fg-muted" aria-hidden="true">{entry.title.charAt(0)}</span></div>
              )}
            </div>
            <div className="flex-1 min-w-0">
              <h3 className="font-bold text-white text-base sm:text-lg group-hover:text-brand transition-colors truncate">{entry.title}</h3>
              <div className="flex flex-wrap items-center gap-1 mt-1">
                {entry.type && <FormatPill type={entry.type} />}
                {entry.isRevival !== undefined && <ProductionPill isRevival={entry.isRevival} />}
              </div>
              <p className="text-xs text-gray-400 mt-1.5 truncate">
                {rankedBy(entry, mode)}
                {entry.openingDate && <span className="text-fg-muted"> · Opened {formatGoldListDate(entry.openingDate)}</span>}
              </p>
            </div>
            <ScoreColumn entry={entry} mode={mode} market={market} />
          </Link>
        ))}
      </div>
    </section>
  );
}

export function BestOfYear({ market }: { market: BestOfMarket }) {
  const { critics, audiences, overall, rules, stillToOpen } = getBestOfLists(market);
  const { label, path } = MARKETS[market];
  const title = titleFor(market);
  const criticMin = Math.max(rules.criticMinReviews, getMarketMinReviews(market));
  const onAll = overall.filter(o => critics.some(c => c.id === o.id) && audiences.some(a => a.id === o.id));
  const other: BestOfMarket = market === 'broadway' ? 'off-broadway' : 'broadway';

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: title, url: `${BASE_URL}${path}` },
  ]);
  const itemListSchema = generateItemListSchema(
    overall.map(e => ({
      name: e.title,
      url: `${BASE_URL}/show/${e.slug}`,
      image: e.thumbnail ? (e.thumbnail.startsWith('http') ? e.thumbnail : `${BASE_URL}${e.thumbnail}`) : undefined,
      venue: e.venue,
      startDate: e.openingDate || undefined,
      endDate: e.closingDate || undefined,
      status: e.status || undefined,
    })),
    `${title}: Overall Top 5`,
  );
  const pill = 'shrink-0 whitespace-nowrap px-2.5 sm:px-3 py-1 text-[13px] sm:text-sm rounded-full bg-surface-raised text-gray-200 hover:text-brand';

  return (
    <div className="min-h-screen bg-surface">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify([breadcrumbSchema, itemListSchema]) }} />
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
        <Breadcrumb className="mb-4" items={market === 'broadway'
          ? [{ label: 'Home', href: '/' }, { label: `Best of ${YEAR}` }]
          : [{ label: 'Home', href: '/' }, { label: `Best of ${YEAR}`, href: MARKETS.broadway.path }, { label: label }]} />

        <div className="mb-8">
          <p className="text-xs sm:text-sm font-semibold uppercase tracking-wide text-brand mb-1">Broadway Scorecard &middot; {label}</p>
          <h1 className="text-3xl sm:text-4xl leading-tight font-bold text-white mb-3 whitespace-nowrap" aria-label={title}>Best of {YEAR}</h1>
          <p className="text-gray-300 leading-relaxed">
            The {label} plays and musicals that opened in {YEAR}, ranked three ways: what critics loved, what audiences loved,
            and an overall Top 5 that counts both equally.
            {onAll.length > 0 && <> {new Intl.ListFormat('en', { type: 'conjunction' }).format(onAll.map(o => o.title))} {onAll.length === 1 ? 'is the only show on' : 'made'} all three lists.</>}
          </p>
          <p className="text-xs text-fg-muted mt-2">
            Includes shows that opened through {AS_OF}. Scores update as new reviews and ratings come in.{' '}
            {stillToOpen === 0
              ? <>No other {label} shows open before the end of the year.</>
              : <>{stillToOpen} more {label} {stillToOpen === 1 ? 'show opens' : 'shows open'} before the end of the year and will be considered once they open.</>}
            {' '}See also <Link href={`/collections/best-of-${YEAR}`} className="text-brand underline underline-offset-2">critics&apos; own year-end lists, tallied</Link>.
          </p>
          <nav className="flex flex-nowrap gap-1.5 sm:gap-2 mt-4 text-sm overflow-x-auto">
            <a href="#critics" className={pill}>Critics</a>
            <a href="#audiences" className={pill}>Audiences</a>
            <a href="#overall" className={pill}>Overall</a>
            <Link href={MARKETS[other].path} className={`${pill} text-brand`}>{MARKETS[other].label} &rarr;</Link>
          </nav>
        </div>

        <ListSection id="critics" heading="Critics' Top 5" blurb="Ranked by Critic Score, our weighted average of every major review." entries={critics} mode="critics" market={market} />
        <ListSection id="audiences" heading="Audiences' Top 5" blurb="Ranked by audience score from Show Score, Mezzanine, Theatr and Broadway.com ratings." entries={audiences} mode="audiences" market={market} />
        <ListSection id="overall" heading="Overall Top 5" blurb="Half Critic Score, half audience score. The shows critics and theatergoers agreed on." entries={overall} mode="overall" market={market} />

        <footer className="text-sm text-fg-muted border-t border-white/5 pt-6 space-y-2">
          <p>
            <strong className="text-gray-400">Who is eligible:</strong> {label} plays and musicals that opened between
            January 1 and {AS_OF} (calendar {YEAR}, not the Tony season). Revivals and new works both count.
            The critics list needs at least {criticMin} scored reviews; the audience list needs at least {rules.audienceMinReviews} audience ratings; the overall list needs both.
          </p>
          <p>
            <strong className="text-gray-400">How it&apos;s ranked:</strong> by the exact score, so close calls are decided by the decimals behind the rounded number on each badge.
            Reddit is left out of every audience score on this page so all shows are measured the same way.
            Scores for recent openings can still move as late reviews and ratings arrive.{' '}
            <Link href="/methodology" className="text-brand hover:text-brand-hover">How scores work</Link>
          </p>
        </footer>
      </div>
    </div>
  );
}
