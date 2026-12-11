/**
 * /best-of-2026: Broadway Scorecard's Best of 2026 (BRO-9170).
 * Three Top 5s for Broadway shows that opened in calendar 2026: Critics,
 * Audiences (Reddit removed for every show) and Overall (half and half).
 * Selection lives in scripts/lib/year-top-ten.js.
 */
import Link from 'next/link';
import type { Metadata } from 'next';
import { getBroadwayShows } from '@/lib/data-core';
import { getAudienceBuzz, getAudienceGrade, FULL_CONFIDENCE_AUDIENCE_REVIEWS } from '@/lib/data-audience';
import { displaysCriticScore } from '@/lib/critic-score-display';
import { getOptimizedImageUrl } from '@/lib/images';
import { getMarketMinReviews } from '@/lib/market-utils';
import { ScoreBadge, getScoreTier } from '@/components/show-cards/ScoreBadge';
import { FormatPill, ProductionPill } from '@/components/show-cards/ShowPills';
import { RankBadge, formatGoldListDate } from '@/components/gold-list/GoldListCards';
import Breadcrumb from '@/components/Breadcrumb';
import { generateBreadcrumbSchema, generateItemListSchema } from '@/lib/seo';
import { selectYearBestLists, audienceWithoutReddit } from '../../../scripts/lib/year-top-ten';

const BASE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://broadwayscorecard.com';
const YEAR = 2026;
const PATH = `/best-of-${YEAR}`;
const AS_OF = 'December 11, 2026';
const TITLE = `Broadway Scorecard's Best of ${YEAR}`;
const DESCRIPTION = `The top Broadway shows that opened in ${YEAR}, three ways: what critics loved, what audiences loved, and the overall Top 5 that weighs both equally.`;

type Row = {
  id: string; slug: string; title: string; category: string; type?: string; isRevival?: boolean;
  venue?: string; openingDate?: string; closingDate?: string | null; status?: string; thumbnail: string | null;
  criticScore: number | undefined; reviewCount: number; audienceScore: number | null; audienceCount: number;
  show: Parameters<typeof displaysCriticScore>[0];
};
type Ranked = Row & { rank: number; overallScore?: number };

function getLists() {
  const rows: Row[] = getBroadwayShows().map(s => {
    const buzz = getAudienceBuzz(s.id);
    const aud = buzz
      ? audienceWithoutReddit(buzz.sources, { category: s.category, status: s.status, closingDate: s.closingDate, previewsStartDate: s.previewsStartDate, openingDate: s.openingDate })
      : { score: null, count: 0 };
    return {
      id: s.id, slug: s.slug, title: s.title, category: s.category ?? 'broadway', type: s.type, isRevival: s.isRevival,
      venue: s.venue, openingDate: s.openingDate, closingDate: s.closingDate, status: s.status,
      thumbnail: s.images?.thumbnail ?? null,
      criticScore: s.criticScore?.score, reviewCount: s.criticScore?.reviewCount ?? 0,
      audienceScore: aud.score, audienceCount: aud.count, show: s,
    };
  });
  return selectYearBestLists(rows, YEAR, {
    criticOk: (r: Row) => displaysCriticScore(r.show),
    audienceMinReviews: FULL_CONFIDENCE_AUDIENCE_REVIEWS,
  }) as { critics: Ranked[]; audiences: Ranked[]; overall: Ranked[] };
}

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: `${BASE_URL}${PATH}` },
  openGraph: { title: TITLE, description: DESCRIPTION, url: `${BASE_URL}${PATH}`, images: [{ url: `${BASE_URL}/og/home.png`, width: 1200, height: 630 }] },
  twitter: { card: 'summary', title: TITLE, description: DESCRIPTION },
};

const labelClass = 'text-[9px] font-semibold uppercase tracking-wide text-gray-400';

function AudienceTile({ score, small }: { score: number | null; small?: boolean }) {
  const g = getAudienceGrade(score);
  const isAplus = g.grade === 'A+';
  return (
    <div
      className={`${small ? 'w-10 h-10 text-base' : 'w-11 h-11 text-lg'} rounded-lg flex items-center justify-center font-bold shadow-sm ${isAplus ? 'audience-top-grade' : ''}`}
      style={isAplus ? undefined : { backgroundColor: g.color, color: g.textColor }}
      title={g.tooltip}
    >
      {g.grade}
    </div>
  );
}

function ScoreColumn({ entry, mode }: { entry: Ranked; mode: 'critics' | 'audiences' | 'overall' }) {
  const overallTier = mode === 'overall' && entry.overallScore != null ? getScoreTier(entry.overallScore, 'broadway') : null;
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
            <ScoreBadge score={entry.criticScore as number} size={mode === 'critics' ? 'md' : 'xs'} status={entry.status || undefined} category="broadway" />
          </div>
        )}
        {mode !== 'critics' && (
          <div className="flex flex-col items-center gap-1">
            <span className={labelClass}>Audience</span>
            <AudienceTile score={entry.audienceScore} small={mode === 'overall'} />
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

function ListSection({ id, heading, blurb, entries, mode }: { id: string; heading: string; blurb: string; entries: Ranked[]; mode: 'critics' | 'audiences' | 'overall' }) {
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
                <div className="w-full h-full flex items-center justify-center"><span className="text-2xl">🎭</span></div>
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
            <ScoreColumn entry={entry} mode={mode} />
          </Link>
        ))}
      </div>
    </section>
  );
}

export default function BestOfYearPage() {
  const { critics, audiences, overall } = getLists();
  const minReviews = getMarketMinReviews('broadway');
  const onAll = overall.filter(o => critics.some(c => c.id === o.id) && audiences.some(a => a.id === o.id));

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: TITLE, url: `${BASE_URL}${PATH}` },
  ]);
  const itemListSchema = generateItemListSchema(
    overall.map(e => ({
      name: e.title,
      url: `${BASE_URL}/show/${e.slug}`,
      image: e.thumbnail ? `${BASE_URL}${e.thumbnail}` : undefined,
      venue: e.venue,
      startDate: e.openingDate || undefined,
      endDate: e.closingDate || undefined,
      status: e.status || undefined,
    })),
    `${TITLE}: Overall Top 5`,
  );

  return (
    <div className="min-h-screen bg-surface">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify([breadcrumbSchema, itemListSchema]) }} />
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
        <Breadcrumb className="mb-4" items={[{ label: 'Home', href: '/' }, { label: `Best of ${YEAR}` }]} />

        <div className="mb-8">
          <h1 className="text-3xl sm:text-4xl leading-tight font-bold text-white mb-3">{TITLE}</h1>
          <p className="text-gray-300 leading-relaxed">
            The Broadway shows that opened in {YEAR}, ranked three ways: what critics loved, what audiences loved,
            and an overall Top 5 that counts both equally.
            {onAll.length > 0 && <> {onAll.map(o => o.title).join(' and ')} made all three lists.</>}
          </p>
          <p className="text-xs text-fg-muted mt-2">Scores as of {AS_OF}. No other Broadway shows open before the end of the year.</p>
          <nav className="flex flex-wrap gap-2 mt-4 text-sm">
            <a href="#overall" className="px-3 py-1 rounded-full bg-surface-raised text-gray-200 hover:text-brand">Overall</a>
            <a href="#critics" className="px-3 py-1 rounded-full bg-surface-raised text-gray-200 hover:text-brand">Critics</a>
            <a href="#audiences" className="px-3 py-1 rounded-full bg-surface-raised text-gray-200 hover:text-brand">Audiences</a>
          </nav>
        </div>

        <ListSection id="overall" heading="Overall Top 5" blurb="Half Critic Score, half audience score. The shows critics and theatergoers agreed on." entries={overall} mode="overall" />
        <ListSection id="critics" heading="Critics' Top 5" blurb="Ranked by Critic Score, our weighted average of every major review." entries={critics} mode="critics" />
        <ListSection id="audiences" heading="Audiences' Top 5" blurb="Ranked by audience score from Show Score, Mezzanine, Theatr and Broadway.com ratings." entries={audiences} mode="audiences" />

        <footer className="text-sm text-fg-muted border-t border-white/5 pt-6 space-y-2">
          <p>
            <strong className="text-gray-400">Who is eligible:</strong> Broadway productions that opened between
            January 1 and December 31, {YEAR} (the calendar year, not the Tony season). Revivals and new works both count.
            The critics list needs at least {minReviews} scored reviews; the audience list needs at least {FULL_CONFIDENCE_AUDIENCE_REVIEWS} audience ratings; the overall list needs both.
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
