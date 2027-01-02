/**
 * Broadway Scorecard's Best of the year (BRO-9170): three Top 5s (Critics,
 * Audiences with Reddit removed for every show, Overall half and half) for one
 * market. Used by /best-of-2026 (Broadway), /best-of-2026/off-broadway and /best-of-2026/west-end.
 * Selection and per-market rules live in scripts/lib/year-top-ten.js.
 */
import Link from 'next/link';
import type { Metadata } from 'next';
import { getBroadwayShows, getOffBroadwayShows, getWestEndShows } from '@/lib/data-core';
import { getAudienceBuzz } from '@/lib/data-audience';
import { displaysCriticScore } from '@/lib/critic-score-display';
import { getOptimizedImageUrl } from '@/lib/images';
import { getMarketMinReviews } from '@/lib/market-utils';
import { MARKET_BRAND } from '@/config/branding';
import { ScoreBadge, getScoreTier } from '@/components/show-cards/ScoreBadge';
import { FormatPill, ProductionPill } from '@/components/show-cards/ShowPills';
import { AudienceGradeTile } from '@/components/show-cards/AudienceGradeTile';
import { RankBadge, formatGoldListDate } from '@/components/gold-list/GoldListCards';
import Breadcrumb from '@/components/Breadcrumb';
import ShareButton from '@/components/biz/ShareButton';
import { generateBreadcrumbSchema, generateItemListSchema } from '@/lib/seo';
import { selectYearBestLists, audienceWithoutReddit, bestOfCutoffIso, BEST_OF_RULES } from '../../../scripts/lib/year-top-ten';
import PosterPlaceholder from '@/components/show-cards/PosterPlaceholder';
import { jsonLdHtml } from '@/lib/json-ld';

const BASE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://broadwayscorecard.com';
const YEAR = 2026;
// The cutoff follows the build date in New York (the site rebuilds at least every 3h) and stops
// at Dec 31, so shows that open later in the year are considered without a manual edit.
const AS_OF_ISO = bestOfCutoffIso(new Date(), YEAR);
export const AS_OF = new Date(`${AS_OF_ISO}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

export type BestOfMarket = 'broadway' | 'off-broadway' | 'west-end';
export const MARKETS: Record<BestOfMarket, { label: string; /** Covers the West End and Off-West End, under the London brand. */ london?: true; path: string; collection: string; getShows: () => ReturnType<typeof getBroadwayShows> }> = {
  broadway: { label: 'Broadway', path: `/best-of-${YEAR}`, collection: `/collections/best-of-${YEAR}`, getShows: getBroadwayShows },
  'off-broadway': { label: 'Off-Broadway', path: `/best-of-${YEAR}/off-broadway`, collection: `/collections/best-of-${YEAR}`, getShows: getOffBroadwayShows },
  'west-end': { label: 'West End', london: true, path: `/best-of-${YEAR}/west-end`, collection: `/collections/best-of-${YEAR}-london`, getShows: getWestEndShows },
};
export type BestOfMode = 'critics' | 'audiences' | 'overall';
export const MODES: Record<BestOfMode, { heading: string; blurb: string; tagline: string }> = {
  critics: { heading: "Critics' Top 5", blurb: 'Ranked by Critic Score.', tagline: 'What critics loved' },
  audiences: { heading: "Audiences' Top 5", blurb: 'Ranked by audience score.', tagline: 'What audiences loved' },
  overall: { heading: 'Overall Top 5', blurb: 'Critic Score and audience score, weighted equally.', tagline: 'Critics and audiences, weighted equally' },
};
export const BEST_OF_MODES = Object.keys(MODES) as BestOfMode[];
/** "Audiences' Top 5 of 2026": the year is in every list heading so a screenshot says which year it is. */
export const listHeading = (mode: BestOfMode) => `${MODES[mode].heading} of ${YEAR}`;
/** Each list has its own URL (and its own share card), so one list can be shared without the others. */
export const listPath = (market: BestOfMarket, mode: BestOfMode) => `${MARKETS[market].path}/${mode}`;
export const listShareTitle = (market: BestOfMarket, mode: BestOfMode) => `${MARKETS[market].label} ${listHeading(mode)}`;
/** London pages carry the West End Scorecard name (src/config/branding.ts); the New York pages are Broadway Scorecard. */
export const siteNameFor = (m: BestOfMarket) => MARKETS[m].london ? MARKET_BRAND['west-end'].siteName : MARKET_BRAND.broadway.siteName;
export const titleFor = (m: BestOfMarket) => `${siteNameFor(m)}'s Best of ${YEAR}${m === 'off-broadway' ? ': Off-Broadway' : ''}`;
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

export const bestOfCanonical = (market: BestOfMarket, mode?: BestOfMode) => `${BASE_URL}${mode ? listPath(market, mode) : MARKETS[market].path}`;

/** Title, description and share tags. Each page adds its own alternates.canonical (seo-canonical-self.test.mjs reads the page file). */
export function bestOfMetadata(market: BestOfMarket, mode?: BestOfMode): Metadata {
  const title = mode ? `${listShareTitle(market, mode)} | ${siteNameFor(market)}` : titleFor(market);
  const description = mode
    ? `${MODES[mode].tagline}: the top 5 shows that opened in ${YEAR} ${MARKETS[market].london ? 'in the West End' : `on ${MARKETS[market].label}`}. ${MODES[mode].blurb}`
    : descriptionFor(market);
  const url = bestOfCanonical(market, mode);
  return {
    // absolute: the site template would add "| Broadway Scorecard" to a title that already names the site.
    title: { absolute: title },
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
            <AudienceGradeTile score={entry.audienceScore} size={mode === 'audiences' ? 'md' : 'xs'} />
            {mode === 'audiences' && entry.audienceScore != null && (
              // The exact score on a tab over the tile's bottom edge: every top 5 is often A+,
              // so the number is what explains the order (Tom, Dec 15, BRO-9406).
              <span className="-mt-3 relative z-10 px-2 rounded-full bg-surface-raised border border-white/20 text-xs font-bold text-white tabular-nums leading-5">
                {entry.audienceScore.toFixed(1)}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function rankedBy(entry: Ranked, mode: 'critics' | 'audiences' | 'overall') {
  // Critics cards show no text: the badge already shows the number. Audience cards carry their
  // number on a tab under the grade tile (ScoreColumn). Overall badges are hidden on phones.
  if (mode !== 'overall') return null;
  return `Critics\u00a0${Math.round(entry.criticScore as number)} · Audience\u00a0${Math.round(entry.audienceScore as number)}`;
}

function ListSection({ id, heading, blurb, entries, mode, market }: { id: string; heading: string; blurb: string; entries: Ranked[]; mode: BestOfMode; market: BestOfMarket }) {
  return (
    <section id={id} className="mb-10 scroll-mt-20">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 mb-1">
        <h2 className="text-2xl font-bold text-white">{heading}</h2>
        <ShareButton path={listPath(market, mode)} title={listShareTitle(market, mode)} label={`Share ${listShareTitle(market, mode)}`} />
      </div>
      <p className="text-sm text-gray-400 mb-4">{blurb}</p>
      <div className="space-y-3">
        {entries.map(entry => (
          <Link key={entry.id} href={`/show/${entry.slug}`} className="card p-3 sm:p-4 flex items-center gap-3 sm:gap-4 hover:bg-surface-raised/80 transition-colors group">
            <RankBadge rank={entry.rank} plain />
            <div className="w-16 h-16 sm:w-20 sm:h-20 rounded-lg overflow-hidden bg-surface-overlay flex-shrink-0">
              {entry.thumbnail ? (
                <img src={getOptimizedImageUrl(entry.thumbnail, 'thumbnail')} alt={`${entry.title} ${entry.type || 'show'}`} className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" width={80} height={80} loading="eager" />
              ) : (
                <PosterPlaceholder />
              )}
            </div>
            <div className="flex-1 min-w-0">
              <h3 className="font-bold text-white text-base sm:text-lg group-hover:text-brand transition-colors truncate">{entry.title}</h3>
              <div className="flex flex-wrap items-center gap-1 mt-1">
                {entry.type && <FormatPill type={entry.type} />}
                {entry.isRevival !== undefined && <ProductionPill isRevival={entry.isRevival} />}
              </div>
              {(entry.openingDate || mode === 'overall') && (
                <p className={`text-xs text-gray-400 mt-1.5 ${mode === 'overall' ? '' : 'truncate'}`}>
                  {mode === 'overall' && <span className="sm:hidden">{rankedBy(entry, mode)}</span>}
                  {entry.openingDate && <span className={`text-fg-muted ${mode === 'overall' ? 'hidden sm:inline' : ''}`}>Opened {formatGoldListDate(entry.openingDate)}</span>}
                </p>
              )}
            </div>
            <ScoreColumn entry={entry} mode={mode} market={market} />
          </Link>
        ))}
      </div>
    </section>
  );
}

export function BestOfYear({ market, only }: { market: BestOfMarket; only?: BestOfMode }) {
  const { critics, audiences, overall, rules, stillToOpen } = getBestOfLists(market);
  const lists: Record<BestOfMode, Ranked[]> = { critics, audiences, overall };
  const { label, path } = MARKETS[market];
  const title = titleFor(market);
  const criticMin = Math.max(rules.criticMinReviews, getMarketMinReviews(market));

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: title, url: `${BASE_URL}${path}` },
    ...(only ? [{ name: listHeading(only), url: bestOfCanonical(market, only) }] : []),
  ]);
  const itemListSchema = generateItemListSchema(
    lists[only ?? 'overall'].map(e => ({
      name: e.title,
      url: `${BASE_URL}/show/${e.slug}`,
      image: e.thumbnail ? (e.thumbnail.startsWith('http') ? e.thumbnail : `${BASE_URL}${e.thumbnail}`) : undefined,
      venue: e.venue,
      startDate: e.openingDate || undefined,
      endDate: e.closingDate || undefined,
      status: e.status || undefined,
      category: market,
    })),
    `${title}: ${MODES[only ?? 'overall'].heading}`,
  );
  const pill = 'shrink-0 inline-flex items-center justify-center h-8 whitespace-nowrap px-2 min-[380px]:px-3 text-[13px] sm:text-sm leading-none rounded-full bg-surface-raised text-gray-200 hover:text-brand';

  return (
    <div className="min-h-screen bg-surface">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml([breadcrumbSchema, itemListSchema]) }} />
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
        <Breadcrumb className="mb-4" items={[
          { label: 'Home', href: '/' },
          ...(market === 'broadway'
            ? [only ? { label: `Best of ${YEAR}`, href: path } : { label: `Best of ${YEAR}` }]
            : [{ label: `Best of ${YEAR}`, href: MARKETS.broadway.path }, only ? { label, href: path } : { label }]),
          ...(only ? [{ label: MODES[only].heading }] : []),
        ]} />

        <div className="mb-6">
          <p className="text-xs font-semibold uppercase tracking-wide text-brand mb-1">{MARKETS[market].london ? siteNameFor(market) : <>{siteNameFor(market)} &middot; {label}</>}</p>
          <h1 className="text-2xl sm:text-3xl leading-tight font-bold text-white mb-1 whitespace-nowrap" aria-label={title}>Best of {YEAR}</h1>
          <p className="text-sm text-gray-400">The top {label} shows that opened in {YEAR}.</p>
          <nav className="flex flex-nowrap items-center gap-1 min-[380px]:gap-1.5 sm:gap-2 mt-3 overflow-x-auto">
            {only ? (
              <>
                <Link href={path} className={pill}>All lists</Link>
                {BEST_OF_MODES.filter(m => m !== only).map(m => (
                  <Link key={m} href={listPath(market, m)} className={pill}>{m === 'critics' ? 'Critics' : m === 'audiences' ? 'Audiences' : 'Overall'}</Link>
                ))}
              </>
            ) : (
              <>
                <a href="#critics" className={pill}>Critics</a>
                <a href="#audiences" className={pill}>Audiences</a>
                <a href="#overall" className={pill}>Overall</a>
              </>
            )}
          </nav>
          <nav aria-label="Best of by market" className="flex flex-nowrap items-center gap-4 mt-3 text-sm whitespace-nowrap">
            {(Object.keys(MARKETS) as BestOfMarket[]).map(m => m === market
              ? <span key={m} aria-current="page" className="inline-flex items-center py-1 font-semibold text-white">{MARKETS[m].label}</span>
              : <Link key={m} href={only ? listPath(m, only) : MARKETS[m].path} className="inline-flex items-center min-h-[44px] -my-2 text-brand hover:underline underline-offset-2">{MARKETS[m].label}</Link>)}
          </nav>
        </div>

        {BEST_OF_MODES.filter(m => !only || m === only).map(m => (
          <ListSection key={m} id={m} heading={listHeading(m)} blurb={MODES[m].blurb} entries={lists[m]} mode={m} market={market} />
        ))}

        <footer className="text-xs text-fg-muted border-t border-white/5 pt-5 space-y-2 leading-relaxed">
          <p>
            {label} shows that opened January 1 to {AS_OF}
            {stillToOpen > 0 && <> ({stillToOpen} more {stillToOpen === 1 ? 'opens' : 'open'} before year end)</>}.
            Critics list: {criticMin}+ reviews. Audience list: {rules.audienceMinReviews}+ ratings, Reddit excluded. Overall: both.{rules.note ? ` ${rules.note}` : ''}{' '}
            Ties are broken by the exact score before rounding; shows with exactly equal scores share a rank. Scores update as reviews come in.
          </p>
          <p>
            <Link href="/methodology" className="text-brand underline underline-offset-2">How scores work</Link>
            {' '}&middot;{' '}
            <Link href={MARKETS[market].collection} className="text-brand underline underline-offset-2">Critics&apos; year-end lists, tallied</Link>
          </p>
        </footer>
      </div>
    </div>
  );
}
