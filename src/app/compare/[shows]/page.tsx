import { notFound } from 'next/navigation';
import { foldVenueName } from '@/lib/venue-fold';
import { openLotteryPrice } from '@/lib/rush-sellers';
import Link from 'next/link';
import { Metadata } from 'next';
import { getShowBySlug, getTheaterBySlug, slugify } from '@/lib/data-core';
import { getCreativeLink } from '@/lib/data-creative';
import { formatShowDate } from '@/lib/date-utils';
import { formatOpeningNight } from '@/lib/show-date-line';
import { getLotteryRush } from '@/lib/data-lottery';
import { getCriticConsensus } from '@/lib/data-guides';
import { getAudienceBuzz } from '@/lib/data-audience';
import { getAudienceGrade, getAudienceGradeClasses, hasEnoughAudienceReviews } from '@/lib/audience-grade-utils';
import { getShowAwards } from '@/lib/data-awards';
import { getShowGrosses } from '@/lib/data-grosses';
import { getAllComparisonSlugs, parseComparisonSlug } from '@/config/comparisons';
import { generateBreadcrumbSchema, BASE_URL } from '@/lib/seo';
import { getTierMarket, isLondonMarket, getCurrencySymbol, getMarketLabel } from '@/lib/market-utils';
import { rushOffer, lotterySentence, comparisonCopy } from '../../../../scripts/lib/comparison-ticket-facts';
import { getOptimizedImageUrl } from '@/lib/images';
import { ScoreBadge, StatusBadge, FormatPill, getScoreTier } from '@/components/show-cards';
import ShowImage from '@/components/ShowImage';
import TicketLink from '@/components/TicketLink';
import { sortTicketLinks, getVisibleTicketLinks } from '@/lib/ticket-utils';
import Breadcrumb from '@/components/Breadcrumb';
import { showFormatTitle } from '@/lib/show-format';
import { getBrowseSlug } from '@/lib/browse-slugs';
import { getCriticsTakeDisplayMode } from '../../../../scripts/lib/critics-take-display';
import { scoreGateArg } from '@/config/scoring';
import PosterPlaceholder from '@/components/show-cards/PosterPlaceholder';
import { jsonLdHtml } from '@/lib/json-ld';

export function generateStaticParams() {
  return getAllComparisonSlugs().map((shows) => ({ shows }));
}

export async function generateMetadata(props: { params: Promise<{ shows: string }> }): Promise<Metadata> {
  const params = await props.params;
  const parsed = parseComparisonSlug(params.shows);
  if (!parsed) return { title: 'Comparison Not Found' };

  const showA = getShowBySlug(parsed.showA);
  const showB = getShowBySlug(parsed.showB);
  if (!showA || !showB) return { title: 'Comparison Not Found' };

  const { title, description } = comparisonCopy(showA.title, showB.title,
    getMarketLabel(showA.category, showA.venue), getMarketLabel(showB.category, showB.venue));

  return {
    title,
    description,
    alternates: { canonical: `${BASE_URL}/compare/${params.shows}` },
    openGraph: {
      title,
      description,
      url: `${BASE_URL}/compare/${params.shows}`,
      type: 'article',
      images: [{ url: `${BASE_URL}/og/home.png`, width: 1200, height: 630, alt: title }],
    },
  };
}

// Section label component
function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="text-[11px] font-semibold uppercase tracking-wider text-fg-muted pt-4 pb-2 border-t border-white/[0.06] first:border-t-white/10">
      {children}
    </div>
  );
}

// Comparison row with consistent 3-column grid
function Row({
  label,
  valueA,
  valueB,
  winnerA,
  winnerB,
}: {
  label: string;
  valueA: React.ReactNode;
  valueB: React.ReactNode;
  winnerA?: boolean;
  winnerB?: boolean;
}) {
  return (
    <div className="grid grid-cols-[80px_1fr_1fr] sm:grid-cols-[100px_1fr_1fr] gap-2 py-2.5 border-b border-white/[0.04] last:border-0 items-center">
      <div className="text-[13px] text-gray-400 font-medium">{label}</div>
      <div className={`text-left sm:text-center text-sm ${winnerA ? 'text-emerald-400 font-semibold' : 'text-gray-300'}`}>
        {valueA}
      </div>
      <div className={`text-left sm:text-center text-sm ${winnerB ? 'text-emerald-400 font-semibold' : 'text-gray-300'}`}>
        {valueB}
      </div>
    </div>
  );
}

// Helper: format large numbers
function formatMoney(n: number, currency: string): string {
  if (n >= 1_000_000_000) return `${currency}${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${currency}${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${currency}${(n / 1_000).toFixed(0)}K`;
  return `${currency}${n}`;
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return n.toLocaleString();
}

// Helper: how long has it been running
function getRunningDuration(openingDate: string): string {
  const open = new Date(openingDate);
  const now = new Date();
  const years = Math.floor((now.getTime() - open.getTime()) / (365.25 * 24 * 60 * 60 * 1000));
  if (years < 1) {
    const months = Math.floor((now.getTime() - open.getTime()) / (30.44 * 24 * 60 * 60 * 1000));
    return months <= 1 ? '< 1 month' : `${months} months`;
  }
  return years === 1 ? '1 year' : `${years} years`;
}

// Helper: format opening date
function formatDate(dateStr: string): string {
  return formatShowDate(dateStr);
}

// Helper: get the cheapest ticket price
function getMinPrice(show: ReturnType<typeof getShowBySlug>): number | null {
  if (!show?.ticketLinks?.length) return null;
  // Only price from platforms the user can actually see a button for
  const prices = getVisibleTicketLinks(show.ticketLinks).filter(l => l.priceFrom).map(l => l.priceFrom!);
  return prices.length ? Math.min(...prices) : null;
}

// Helper: % change string
function pctChange(current: number | null, previous: number | null): string | null {
  if (current == null || previous == null || previous === 0) return null;
  const pct = ((current - previous) / previous) * 100;
  const sign = pct >= 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

// Ticket icon SVG
function TicketIcon() {
  return (
    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 5v2m0 4v2m0 4v2M5 5a2 2 0 00-2 2v3a2 2 0 110 4v3a2 2 0 002 2h14a2 2 0 002-2v-3a2 2 0 110-4V7a2 2 0 00-2-2H5z" />
    </svg>
  );
}

// Genre tags that map to browse pages
const TAG_BROWSE_MAP: Record<string, string> = {
  'comedy': '/browse/best-broadway-comedies',
  'drama': '/browse/best-broadway-dramas',
  'family': '/guides/best-broadway-shows-for-kids',
  'revival': '/browse/best-broadway-revivals',
  'jukebox': '/browse/jukebox-musicals-on-broadway',
};

export default async function ComparisonPage(props: { params: Promise<{ shows: string }> }) {
  const params = await props.params;
  const parsed = parseComparisonSlug(params.shows);
  if (!parsed) notFound();

  const showA = getShowBySlug(parsed.showA);
  const showB = getShowBySlug(parsed.showB);
  if (!showA || !showB) notFound();

  // Data fetching
  const lotteryRushA = getLotteryRush(showA.id);
  const lotteryRushB = getLotteryRush(showB.id);
  const consensusA = getCriticConsensus(showA.id);
  const consensusB = getCriticConsensus(showB.id);
  // BRO-927: same synopsis-mislabeled-as-verdict bug as the show page —
  // `consensusA || showA.synopsis || '...'` put the plot synopsis in the
  // Critics Say slot for any show with reviews but no generated take.
  const criticsTakeModeA = getCriticsTakeDisplayMode(!!consensusA, !!showA.criticScore, showA.criticScore?.reviewCount || 0, !!showA.synopsis);
  const criticsTakeModeB = getCriticsTakeDisplayMode(!!consensusB, !!showB.criticScore, showB.criticScore?.reviewCount || 0, !!showB.synopsis);
  const buzzA = getAudienceBuzz(showA.id);
  const buzzB = getAudienceBuzz(showB.id);
  const awardsA = getShowAwards(showA.id);
  const awardsB = getShowAwards(showB.id);
  const grossesA = getShowGrosses(showA.slug);
  const grossesB = getShowGrosses(showB.slug);
  const isLondonA = isLondonMarket(showA.category);
  const isLondonB = isLondonMarket(showB.category);
  const currencyA = getCurrencySymbol(showA.category, showA.venue);
  const currencyB = getCurrencySymbol(showB.category, showB.venue);
  const copy = comparisonCopy(showA.title, showB.title,
    getMarketLabel(showA.category, showA.venue), getMarketLabel(showB.category, showB.venue));
  const lotteryLine = lotterySentence(
    { title: showA.title, symbol: currencyA, price: openLotteryPrice(lotteryRushA) },
    { title: showB.title, symbol: currencyB, price: openLotteryPrice(lotteryRushB) });
  // null for opera/special (no dedicated browse page fits) — same fix as BRO-183's
  // show-page breadcrumb; this Type row previously hardcoded best-broadway-musicals/
  // best-broadway-dramas regardless of category or opera/special type.
  const typeSlugA = getBrowseSlug(showA.category, showA.type);
  const typeSlugB = getBrowseSlug(showB.category, showB.type);

  // Theater data (Broadway only — WE theaters don't have pages)
  const theaterA = !isLondonA && showA.venue ? getTheaterBySlug(slugify(foldVenueName(showA.venue))) : undefined;
  const theaterB = !isLondonB && showB.venue ? getTheaterBySlug(slugify(foldVenueName(showB.venue))) : undefined;

  const scoreA = showA.criticScore?.score ?? null;
  const scoreB = showB.criticScore?.score ?? null;
  const scoreWinnerA = scoreA !== null && scoreB !== null && scoreA > scoreB;
  const scoreWinnerB = scoreA !== null && scoreB !== null && scoreB > scoreA;

  // Audience grades
  // Same 10-review bar as the show page before a grade is shown (BRO-7805).
  const gradedA = buzzA && hasEnoughAudienceReviews(buzzA) ? buzzA : null;
  const gradedB = buzzB && hasEnoughAudienceReviews(buzzB) ? buzzB : null;
  const gradeA = gradedA ? getAudienceGrade(gradedA.combinedScore) : null;
  const gradeB = gradedB ? getAudienceGrade(gradedB.combinedScore) : null;
  const gradeClassesA = gradedA ? getAudienceGradeClasses(gradedA.combinedScore) : null;
  const gradeClassesB = gradedB ? getAudienceGradeClasses(gradedB.combinedScore) : null;

  // Ticket prices
  const minPriceA = getMinPrice(showA);
  const minPriceB = getMinPrice(showB);
  const sortedLinksA = showA.ticketLinks?.length ? sortTicketLinks(showA.ticketLinks) : [];
  const sortedLinksB = showB.ticketLinks?.length ? sortTicketLinks(showB.ticketLinks) : [];

  // Creative team helpers
  const getCreative = (show: typeof showA, roles: string[]) =>
    show.creativeTeam?.find(m => roles.includes(m.role));
  const directorA = getCreative(showA, ['Director']);
  const directorB = getCreative(showB, ['Director']);
  const bookA = getCreative(showA, ['Book', 'Playwright', 'Written By', 'Writer']);
  const bookB = getCreative(showB, ['Book', 'Playwright', 'Written By', 'Writer']);
  const musicA = getCreative(showA, ['Music', 'Composer', 'Music & Lyrics', 'Music and Lyrics']);
  const musicB = getCreative(showB, ['Music', 'Composer', 'Music & Lyrics', 'Music and Lyrics']);

  // Genre tags (filter out structural tags)
  // 'upcoming' is a status snapshot, never a genre (BRO-3208)
  const STRUCTURAL_TAGS = new Set(['musical', 'play', 'new', 'revival', 'limited-run', 'limited run', 'upcoming']);
  const genreTagsA = showA.tags?.filter(t => !STRUCTURAL_TAGS.has(t.toLowerCase())) ?? [];
  const genreTagsB = showB.tags?.filter(t => !STRUCTURAL_TAGS.has(t.toLowerCase())) ?? [];

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: 'Compare', url: `${BASE_URL}/compare` },
    { name: `${showA.title} vs ${showB.title}`, url: `${BASE_URL}/compare/${params.shows}` },
  ]);

  const comparisonSchema = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: copy.headline,
    description: `Compare ${showA.title} and ${showB.title} side by side. CriticScore ratings, runtime, ticket prices, and recommendations.`,
    image: `${BASE_URL}/og/home.png`,
    datePublished: new Date().toISOString().split('T')[0],
    dateModified: new Date().toISOString().split('T')[0],
    author: { '@type': 'Organization', name: 'Broadway Scorecard', url: BASE_URL },
    about: [{ '@type': 'Thing', name: showA.title }, { '@type': 'Thing', name: showB.title }],
  };

  // Render helpers for audience badge
  function AudienceBadge({ grade, classes, showSlug }: {
    grade: NonNullable<typeof gradeA>;
    classes: NonNullable<typeof gradeClassesA>;
    showSlug: string;
  }) {
    return (
      <Link href={`/show/${showSlug}#audience`} className="flex flex-col items-center gap-1 group">
        <div
          className={`w-12 h-12 rounded-lg flex items-center justify-center font-bold text-xl shadow-sm ${grade.grade === 'A+' ? 'audience-top-grade' : ''}`}
          style={grade.grade === 'A+' ? {} : { backgroundColor: grade.color, color: grade.textColor }}
          title={grade.tooltip}
        >
          {grade.grade}
        </div>
        <span className="text-[11px] text-gray-400 group-hover:text-white transition-colors">{grade.label}</span>
      </Link>
    );
  }

  // Lottery pill matching existing site style
  function LotteryPill({ data, showSlug, currency }: { data: NonNullable<typeof lotteryRushA>; showSlug: string; currency: string }) {
    const price = openLotteryPrice(data);
    const label = price ? `${currency}${price} Lottery` : data.specialLottery ? `${currency}${data.specialLottery.price} ${data.specialLottery.name}` : null;
    if (!label) return <span className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-white/[0.04] text-fg-muted text-xs">&#10007; None</span>;
    return (
      <Link
        href={`/show/${showSlug}#discount-tickets`}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-purple-500/15 border border-purple-500/30 text-purple-300 font-semibold text-xs hover:bg-purple-500/25 transition-colors"
      >
        <TicketIcon />
        {label}
      </Link>
    );
  }

  function RushPill({ data, showSlug, currency }: { data: NonNullable<typeof lotteryRushA>; showSlug: string; currency: string }) {
    const rush = rushOffer(data);
    if (!rush) return <span className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-white/[0.04] text-fg-muted text-xs">&#10007; None</span>;
    return (
      <Link
        href={`/show/${showSlug}#discount-tickets`}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-500/15 border border-sky-500/30 text-sky-300 font-semibold text-xs hover:bg-sky-500/25 transition-colors"
      >
        <TicketIcon />
        {currency}{rush.price} {rush.label}
      </Link>
    );
  }

  // Creative team link
  // Only Broadway credits have a /creative page; anyone else stays plain text, not a 404 link (BRO-9498).
  function CreativeLink({ member }: { member: { name: string; role: string } | undefined }) {
    if (!member) return <span className="text-fg-muted">–</span>;
    const href = getCreativeLink(member.name, member.role);
    if (!href) return <span className="text-gray-300">{member.name}</span>;
    return (
      <Link href={href} className="text-gray-300 hover:text-brand transition-colors border-b border-dashed border-white/20 hover:border-brand">
        {member.name}
      </Link>
    );
  }

  // Tag rendering
  function GenreTags({ tags }: { tags: string[] }) {
    if (!tags.length) return <span className="text-fg-muted">–</span>;
    return (
      <div className="flex flex-wrap justify-center gap-1">
        {tags.slice(0, 4).map(tag => {
          const browseUrl = TAG_BROWSE_MAP[tag.toLowerCase()];
          const pill = (
            <span key={tag} className="text-[11px] px-2 py-0.5 rounded-full bg-white/[0.06] text-gray-400">
              {tag}
            </span>
          );
          return browseUrl ? <Link key={tag} href={browseUrl}>{pill}</Link> : pill;
        })}
      </div>
    );
  }

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdHtml([breadcrumbSchema, comparisonSchema]) }}
      />

      <div className="max-w-4xl mx-auto px-4 sm:px-6 py-8">
        <Breadcrumb className="mb-4" items={[
          { label: 'Home', href: '/' },
          { label: 'Compare', href: '/compare' },
          { label: `${showA.title} vs ${showB.title}` },
        ]} />

        <div className="text-center mb-8">
          <h1 className="text-2xl sm:text-3xl font-bold text-white mb-3">
            {showA.title} vs {showB.title}
          </h1>
          <p className="text-gray-400 text-base sm:text-lg">
            {copy.intro}
          </p>
        </div>

        {/* Main comparison card */}
        <div className="card p-4 sm:p-6 mb-6">
          {/* Show headers — same 3-column grid as rows */}
          <div className="grid grid-cols-[80px_1fr_1fr] sm:grid-cols-[100px_1fr_1fr] gap-2 mb-6">
            <div />
            {[showA, showB].map((show, i) => {
              const score = i === 0 ? scoreA : scoreB;
              const sorted = show.ticketLinks?.length ? sortTicketLinks(show.ticketLinks) : [];
              const minPrice = i === 0 ? minPriceA : minPriceB;
              return (
                <div key={show.id} className="text-center">
                  <Link href={`/show/${show.slug}`} className="block">
                    <div className="w-20 sm:w-24 aspect-[2/3] mx-auto rounded-lg overflow-hidden bg-surface-overlay mb-2">
                      <ShowImage
                        sizes="(min-width: 640px) 96px, 80px"
                        sources={[
                          show.images?.poster ? getOptimizedImageUrl(show.images.poster, 'poster') : null,
                          show.images?.thumbnail ? getOptimizedImageUrl(show.images.thumbnail, 'thumbnail') : null,
                        ]}
                        alt={show.title}
                        className="w-full h-full object-cover"
                        fallback={<PosterPlaceholder className="bg-surface-overlay" />}
                      />
                    </div>
                    <h2 className="font-bold text-white text-sm sm:text-base hover:text-brand transition-colors mb-1.5">
                      {show.title}
                    </h2>
                  </Link>
                  <div className="flex flex-col items-center mb-3">
                    <ScoreBadge score={score} size="lg" showCrown reviewCount={show.criticScore?.reviewCount} status={show.status} category={getTierMarket(show)} tier1And2Count={(show.criticScore?.tier1Count ?? 0) + (show.criticScore?.tier2Count ?? 0)} isCuratedHistorical={scoreGateArg(show)} />
                    {(() => {
                      const tier = score != null ? getScoreTier(Math.round(score), getTierMarket(show)) : null;
                      return tier ? (
                        <span className="text-[10px] sm:text-xs font-semibold mt-1" style={{ color: tier.color }}>{tier.label}</span>
                      ) : null;
                    })()}
                    {show.criticScore?.reviewCount ? (
                      <span className="text-[10px] text-fg-muted">{show.criticScore.reviewCount} {show.criticScore.reviewCount === 1 ? 'review' : 'reviews'}</span>
                    ) : null}
                  </div>
                  {show.status !== 'closed' && sorted.length > 0 && (
                    <TicketLink
                      showName={show.title}
                      showId={show.id}
                      showSlug={show.slug}
                      showStatus={show.status}
                      platform={sorted[0].platform}
                      url={sorted[0].url}
                      pageType="comparison"
                      linkPosition={0}
                      totalLinks={sorted.length}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-overlay hover:bg-white/10 text-gray-300 hover:text-white text-xs font-medium transition-colors border border-white/10"
                    >
                      <TicketIcon />
                      Get Tickets{minPrice ? <> from <span className="font-semibold">{i === 0 ? currencyA : currencyB}{minPrice}</span></> : null}
                    </TicketLink>
                  )}
                </div>
              );
            })}
          </div>

          {/* ── SCORES ── */}
          <SectionLabel>Scores</SectionLabel>
          <Row
            label="Audience"
            valueA={gradeA && gradeClassesA ? <AudienceBadge grade={gradeA} classes={gradeClassesA} showSlug={showA.slug} /> : '–'}
            valueB={gradeB && gradeClassesB ? <AudienceBadge grade={gradeB} classes={gradeClassesB} showSlug={showB.slug} /> : '–'}
          />

          {/* ── SHOW DETAILS ── */}
          <SectionLabel>Show Details</SectionLabel>
          <Row
            label="Type"
            valueA={typeSlugA ? <Link href={`/browse/${typeSlugA}`} className="text-gray-300 hover:text-brand transition-colors">{showFormatTitle(showA.type)}</Link> : <span className="text-gray-300">{showFormatTitle(showA.type)}</span>}
            valueB={typeSlugB ? <Link href={`/browse/${typeSlugB}`} className="text-gray-300 hover:text-brand transition-colors">{showFormatTitle(showB.type)}</Link> : <span className="text-gray-300">{showFormatTitle(showB.type)}</span>}
          />
          <Row
            label="Production"
            valueA={showA.isRevival
              ? <Link href="/browse/best-broadway-revivals"><span className="text-[11px] px-2 py-0.5 rounded-full bg-purple-500/15 text-purple-400 font-semibold">Revival</span></Link>
              : <span className="text-[11px] px-2 py-0.5 rounded-full bg-blue-500/15 text-blue-400 font-semibold">Original</span>
            }
            valueB={showB.isRevival
              ? <Link href="/browse/best-broadway-revivals"><span className="text-[11px] px-2 py-0.5 rounded-full bg-purple-500/15 text-purple-400 font-semibold">Revival</span></Link>
              : <span className="text-[11px] px-2 py-0.5 rounded-full bg-blue-500/15 text-blue-400 font-semibold">Original</span>
            }
          />
          <Row
            label="Genre"
            valueA={<GenreTags tags={genreTagsA} />}
            valueB={<GenreTags tags={genreTagsB} />}
          />
          <Row
            label="Ages"
            valueA={showA.ageRecommendation ? <Link href="/browse/broadway-age-guide" className="text-gray-300 hover:text-brand transition-colors">{showA.ageRecommendation}</Link> : '–'}
            valueB={showB.ageRecommendation ? <Link href="/browse/broadway-age-guide" className="text-gray-300 hover:text-brand transition-colors">{showB.ageRecommendation}</Link> : '–'}
          />
          <Row
            label="Opened"
            valueA={formatOpeningNight(showA) || 'TBD'}
            valueB={formatOpeningNight(showB) || 'TBD'}
          />
          <Row
            label="Running"
            valueA={showA.openingDate && showA.status !== 'closed' ? <Link href="/browse/longest-running-broadway-shows" className="text-gray-300 hover:text-brand transition-colors">{getRunningDuration(showA.openingDate)}</Link> : showA.status === 'closed' ? 'Closed' : 'TBD'}
            valueB={showB.openingDate && showB.status !== 'closed' ? <Link href="/browse/longest-running-broadway-shows" className="text-gray-300 hover:text-brand transition-colors">{getRunningDuration(showB.openingDate)}</Link> : showB.status === 'closed' ? 'Closed' : 'TBD'}
          />
          {(showA.closingDate || showB.closingDate) && (
            <Row
              label="Closed"
              valueA={showA.closingDate ? formatDate(showA.closingDate) : '–'}
              valueB={showB.closingDate ? formatDate(showB.closingDate) : '–'}
            />
          )}

          {/* ── AWARDS ── */}
          {(awardsA?.tony || awardsB?.tony) && (
            <>
              <SectionLabel>Awards</SectionLabel>
              <Row
                label="Tonys"
                valueA={awardsA?.tony ? (
                  <Link href={`/show/${showA.slug}#awards`} className="group">
                    <span className="text-amber-400 font-bold group-hover:text-amber-300">🏆 {awardsA.tony.wins?.length ?? 0} wins</span>
                    <span className="block text-[11px] text-fg-muted">{awardsA.tony.nominations ?? 0} nominations</span>
                  </Link>
                ) : <span className="text-fg-muted">–</span>}
                valueB={awardsB?.tony ? (
                  <Link href={`/show/${showB.slug}#awards`} className="group">
                    <span className="text-amber-400 font-bold group-hover:text-amber-300">🏆 {awardsB.tony.wins?.length ?? 0} wins</span>
                    <span className="block text-[11px] text-fg-muted">{awardsB.tony.nominations ?? 0} nominations</span>
                  </Link>
                ) : <span className="text-fg-muted">–</span>}
                winnerA={!!awardsA?.tony?.wins?.length && (awardsA.tony.wins.length > (awardsB?.tony?.wins?.length ?? 0))}
                winnerB={!!awardsB?.tony?.wins?.length && (awardsB.tony.wins.length > (awardsA?.tony?.wins?.length ?? 0))}
              />
            </>
          )}

          {/* ── LOGISTICS ── */}
          <SectionLabel>Venue & Schedule</SectionLabel>
          <Row
            label="Runtime"
            valueA={<Link href="/browse/broadway-show-runtimes" className="text-gray-300 hover:text-brand transition-colors">{showA.runtime || 'TBD'}</Link>}
            valueB={<Link href="/browse/broadway-show-runtimes" className="text-gray-300 hover:text-brand transition-colors">{showB.runtime || 'TBD'}</Link>}
          />
          <Row
            label="Intermissions"
            valueA={showA.intermissions !== undefined ? showA.intermissions : 'TBD'}
            valueB={showB.intermissions !== undefined ? showB.intermissions : 'TBD'}
          />
          <Row
            label="Theater"
            valueA={showA.venue ? (theaterA ? <Link href={`/theater/${theaterA.slug}`} className="text-gray-300 hover:text-brand transition-colors border-b border-dashed border-white/20 hover:border-brand">{showA.venue}</Link> : showA.venue) : 'TBD'}
            valueB={showB.venue ? (theaterB ? <Link href={`/theater/${theaterB.slug}`} className="text-gray-300 hover:text-brand transition-colors border-b border-dashed border-white/20 hover:border-brand">{showB.venue}</Link> : showB.venue) : 'TBD'}
          />
          {(theaterA?.venueScores?.overall || theaterB?.venueScores?.overall) && (
            <Row
              label="Venue Score"
              valueA={theaterA?.venueScores?.overall ? <Link href={`/theater/${theaterA.slug}`} className="text-gray-300 hover:text-brand transition-colors">{theaterA.venueScores.overall} / 10</Link> : '–'}
              valueB={theaterB?.venueScores?.overall ? <Link href={`/theater/${theaterB.slug}`} className="text-gray-300 hover:text-brand transition-colors">{theaterB.venueScores.overall} / 10</Link> : '–'}
              winnerA={!!theaterA?.venueScores?.overall && !!theaterB?.venueScores?.overall && theaterA.venueScores.overall > theaterB.venueScores.overall}
              winnerB={!!theaterB?.venueScores?.overall && !!theaterA?.venueScores?.overall && theaterB.venueScores.overall > theaterA.venueScores.overall}
            />
          )}
          {(theaterA?.capacity || theaterB?.capacity) && (
            <Row
              label="Capacity"
              valueA={theaterA?.capacity ? <Link href={`/theater/${theaterA.slug}`} className="text-gray-300 hover:text-brand transition-colors">{theaterA.capacity.toLocaleString()} seats</Link> : '–'}
              valueB={theaterB?.capacity ? <Link href={`/theater/${theaterB.slug}`} className="text-gray-300 hover:text-brand transition-colors">{theaterB.capacity.toLocaleString()} seats</Link> : '–'}
            />
          )}

          {/* ── PRICING & DEALS ── */}
          <SectionLabel>Pricing & Deals</SectionLabel>
          <Row
            label="Tickets"
            valueA={sortedLinksA.length > 0 ? (
              <TicketLink showName={showA.title} showId={showA.id} showSlug={showA.slug} showStatus={showA.status} platform={sortedLinksA[0].platform} url={sortedLinksA[0].url} pageType="comparison" linkPosition={0} totalLinks={sortedLinksA.length} className="text-white font-semibold hover:text-brand transition-colors">
                <span className="text-gray-300 font-normal text-sm">{sortedLinksA[0].platform} from </span>{currencyA}{sortedLinksA[0].priceFrom ?? '–'}
              </TicketLink>
            ) : '–'}
            valueB={sortedLinksB.length > 0 ? (
              <TicketLink showName={showB.title} showId={showB.id} showSlug={showB.slug} showStatus={showB.status} platform={sortedLinksB[0].platform} url={sortedLinksB[0].url} pageType="comparison" linkPosition={0} totalLinks={sortedLinksB.length} className="text-white font-semibold hover:text-brand transition-colors">
                <span className="text-gray-300 font-normal text-sm">{sortedLinksB[0].platform} from </span>{currencyB}{sortedLinksB[0].priceFrom ?? '–'}
              </TicketLink>
            ) : '–'}
          />
          {(sortedLinksA.length > 1 || sortedLinksB.length > 1) && (
            <Row
              label="Buy From"
              valueA={
                <div className="flex flex-wrap justify-center gap-1">
                  {sortedLinksA.map((link, i) => (
                    <TicketLink key={i} showName={showA.title} showId={showA.id} showSlug={showA.slug} showStatus={showA.status} platform={link.platform} url={link.url} pageType="comparison" linkPosition={i} totalLinks={sortedLinksA.length} className="inline-flex items-center justify-center text-[11px] px-2 py-0.5 rounded-md bg-white/[0.06] border border-white/[0.08] text-gray-300 hover:text-white hover:bg-white/10 transition-colors">
                      {link.platform}
                    </TicketLink>
                  ))}
                </div>
              }
              valueB={
                <div className="flex flex-wrap justify-center gap-1">
                  {sortedLinksB.map((link, i) => (
                    <TicketLink key={i} showName={showB.title} showId={showB.id} showSlug={showB.slug} showStatus={showB.status} platform={link.platform} url={link.url} pageType="comparison" linkPosition={i} totalLinks={sortedLinksB.length} className="inline-flex items-center justify-center text-[11px] px-2 py-0.5 rounded-md bg-white/[0.06] border border-white/[0.08] text-gray-300 hover:text-white hover:bg-white/10 transition-colors">
                      {link.platform}
                    </TicketLink>
                  ))}
                </div>
              }
            />
          )}
          <Row
            label="Lottery"
            valueA={lotteryRushA ? <LotteryPill data={lotteryRushA} showSlug={showA.slug} currency={currencyA} /> : <span className="text-fg-muted text-xs">–</span>}
            valueB={lotteryRushB ? <LotteryPill data={lotteryRushB} showSlug={showB.slug} currency={currencyB} /> : <span className="text-fg-muted text-xs">–</span>}
          />
          <Row
            label="Rush"
            valueA={lotteryRushA ? <RushPill data={lotteryRushA} showSlug={showA.slug} currency={currencyA} /> : <span className="text-fg-muted text-xs">–</span>}
            valueB={lotteryRushB ? <RushPill data={lotteryRushB} showSlug={showB.slug} currency={currencyB} /> : <span className="text-fg-muted text-xs">–</span>}
          />

          {/* ── BOX OFFICE — THIS WEEK ── */}
          {(grossesA?.thisWeek || grossesB?.thisWeek) && (
            <>
              <SectionLabel>Box Office: This Week</SectionLabel>
              <Row
                label="Gross"
                valueA={grossesA?.thisWeek?.gross != null ? (
                  <Link href={`/show/${showA.slug}#box-office`} className="group">
                    <span className="text-white font-semibold group-hover:text-brand">{formatMoney(grossesA.thisWeek.gross, currencyA)}</span>
                    {grossesA.thisWeek.grossPrevWeek != null && (
                      <span className="block text-[11px] text-fg-muted">{pctChange(grossesA.thisWeek.gross, grossesA.thisWeek.grossPrevWeek)} vs last week</span>
                    )}
                  </Link>
                ) : '–'}
                valueB={grossesB?.thisWeek?.gross != null ? (
                  <Link href={`/show/${showB.slug}#box-office`} className="group">
                    <span className="text-white font-semibold group-hover:text-brand">{formatMoney(grossesB.thisWeek.gross, currencyB)}</span>
                    {grossesB.thisWeek.grossPrevWeek != null && (
                      <span className="block text-[11px] text-fg-muted">{pctChange(grossesB.thisWeek.gross, grossesB.thisWeek.grossPrevWeek)} vs last week</span>
                    )}
                  </Link>
                ) : '–'}
              />
              <Row
                label="Capacity"
                valueA={grossesA?.thisWeek?.capacity != null ? <Link href={`/show/${showA.slug}#box-office`} className="text-gray-300 hover:text-brand transition-colors">{grossesA.thisWeek.capacity.toFixed(1)}%</Link> : '–'}
                valueB={grossesB?.thisWeek?.capacity != null ? <Link href={`/show/${showB.slug}#box-office`} className="text-gray-300 hover:text-brand transition-colors">{grossesB.thisWeek.capacity.toFixed(1)}%</Link> : '–'}
                winnerA={grossesA?.thisWeek?.capacity != null && grossesB?.thisWeek?.capacity != null && grossesA.thisWeek.capacity > grossesB.thisWeek.capacity}
                winnerB={grossesB?.thisWeek?.capacity != null && grossesA?.thisWeek?.capacity != null && grossesB.thisWeek.capacity > grossesA.thisWeek.capacity}
              />
              <Row
                label="Avg Ticket"
                valueA={grossesA?.thisWeek?.atp != null ? <Link href={`/show/${showA.slug}#box-office`} className="text-gray-300 hover:text-brand transition-colors">{currencyA}{Math.round(grossesA.thisWeek.atp)}</Link> : '–'}
                valueB={grossesB?.thisWeek?.atp != null ? <Link href={`/show/${showB.slug}#box-office`} className="text-gray-300 hover:text-brand transition-colors">{currencyB}{Math.round(grossesB.thisWeek.atp)}</Link> : '–'}
              />
            </>
          )}

          {/* ── BOX OFFICE — ALL-TIME ── */}
          {(grossesA?.allTime || grossesB?.allTime) && (
            <>
              <SectionLabel>Box Office: All-Time</SectionLabel>
              <Row
                label="Total Gross"
                valueA={grossesA?.allTime?.gross != null ? (
                  <Link href={`/show/${showA.slug}#box-office`} className="text-white font-semibold hover:text-brand transition-colors">{formatMoney(grossesA.allTime.gross, currencyA)}</Link>
                ) : '–'}
                valueB={grossesB?.allTime?.gross != null ? (
                  <Link href={`/show/${showB.slug}#box-office`} className="text-white font-semibold hover:text-brand transition-colors">{formatMoney(grossesB.allTime.gross, currencyB)}</Link>
                ) : '–'}
              />
              <Row
                label="Performances"
                valueA={grossesA?.allTime?.performances != null ? <Link href={`/show/${showA.slug}#box-office`} className="text-gray-300 hover:text-brand transition-colors">{grossesA.allTime.performances.toLocaleString()}</Link> : '–'}
                valueB={grossesB?.allTime?.performances != null ? <Link href={`/show/${showB.slug}#box-office`} className="text-gray-300 hover:text-brand transition-colors">{grossesB.allTime.performances.toLocaleString()}</Link> : '–'}
              />
              {(grossesA?.allTime?.attendance != null || grossesB?.allTime?.attendance != null) && (
                <Row
                  label="Tickets Sold"
                  valueA={grossesA?.allTime?.attendance != null ? <Link href={`/show/${showA.slug}#box-office`} className="text-gray-300 hover:text-brand transition-colors">{formatNumber(grossesA.allTime.attendance)}</Link> : '–'}
                  valueB={grossesB?.allTime?.attendance != null ? <Link href={`/show/${showB.slug}#box-office`} className="text-gray-300 hover:text-brand transition-colors">{formatNumber(grossesB.allTime.attendance)}</Link> : '–'}
                />
              )}
            </>
          )}

          {/* ── CREATIVE TEAM ── */}
          {(directorA || directorB || bookA || bookB || musicA || musicB) && (
            <>
              <SectionLabel>Creative Team</SectionLabel>
              {(bookA || bookB) && (
                <Row
                  label={bookA?.role === 'Playwright' || bookB?.role === 'Playwright' ? 'Playwright' : 'Book'}
                  valueA={<CreativeLink member={bookA} />}
                  valueB={<CreativeLink member={bookB} />}
                />
              )}
              {(showA.type === 'musical' || showB.type === 'musical') && (musicA || musicB) && (
                <Row
                  label="Music"
                  valueA={<CreativeLink member={musicA} />}
                  valueB={<CreativeLink member={musicB} />}
                />
              )}
              {(directorA || directorB) && (
                <Row
                  label="Director"
                  valueA={<CreativeLink member={directorA} />}
                  valueB={<CreativeLink member={directorB} />}
                />
              )}
            </>
          )}

          {/* Get Tickets CTA at bottom */}
          {(sortedLinksA.length > 0 || sortedLinksB.length > 0) && (
            <>
              <SectionLabel>Get Tickets</SectionLabel>
              <div className="grid grid-cols-[80px_1fr_1fr] sm:grid-cols-[100px_1fr_1fr] gap-2 py-3">
                <div />
                <div className="text-center">
                  {sortedLinksA.length > 0 && showA.status !== 'closed' && (
                    <TicketLink
                      showName={showA.title} showId={showA.id} showSlug={showA.slug} showStatus={showA.status}
                      platform={sortedLinksA[0].platform} url={sortedLinksA[0].url}
                      pageType="comparison" linkPosition={0} totalLinks={sortedLinksA.length}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-cta hover:bg-cta-hover text-white text-shadow-cta text-sm font-semibold transition-colors"
                    >
                      <TicketIcon />
                      {showA.title}{minPriceA ? <> from {currencyA}{minPriceA}</> : null}
                    </TicketLink>
                  )}
                </div>
                <div className="text-center">
                  {sortedLinksB.length > 0 && showB.status !== 'closed' && (
                    <TicketLink
                      showName={showB.title} showId={showB.id} showSlug={showB.slug} showStatus={showB.status}
                      platform={sortedLinksB[0].platform} url={sortedLinksB[0].url}
                      pageType="comparison" linkPosition={0} totalLinks={sortedLinksB.length}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-cta hover:bg-cta-hover text-white text-shadow-cta text-sm font-semibold transition-colors"
                    >
                      <TicketIcon />
                      {showB.title}{minPriceB ? <> from {currencyB}{minPriceB}</> : null}
                    </TicketLink>
                  )}
                </div>
              </div>
            </>
          )}
        </div>

        {/* Recommendation — above critics for decision-making prominence */}
        <div className="card p-4 sm:p-6 bg-surface-raised mb-6">
          <h2 className="font-bold text-white text-lg mb-3">Which Show Should You See?</h2>
          <div className="text-gray-300 text-sm space-y-3">
            {scoreA !== null && scoreB !== null && Math.abs(scoreA - scoreB) > 5 && (
              <p>
                <strong className="text-white">Based on CriticScore:</strong>{' '}
                {scoreA > scoreB ? showA.title : showB.title} has a higher critic rating
                ({Math.round(scoreA > scoreB ? scoreA : scoreB)} vs {Math.round(scoreA > scoreB ? scoreB : scoreA)}).
              </p>
            )}
            {gradeA && gradeB && gradeA.grade !== gradeB.grade && (
              <p>
                <strong className="text-white">Audiences say:</strong>{' '}
                {showA.title} earns {gradeA.grade === 'A+' || gradeA.grade === 'A' || gradeA.grade === 'A-' ? 'an' : 'a'} {gradeA.grade} ({gradeA.label}), while {showB.title} gets {gradeB.grade === 'A+' || gradeB.grade === 'A' || gradeB.grade === 'A-' ? 'an' : 'a'} {gradeB.grade} ({gradeB.label}).
              </p>
            )}
            {showA.type !== showB.type && (
              <p>
                <strong className="text-white">Different formats:</strong>{' '}
                {showA.title} is a {showA.type}, while {showB.title} is a {showB.type}.
              </p>
            )}
            {showA.runtime && showB.runtime && showA.runtime !== showB.runtime && (
              <p>
                <strong className="text-white">Short on time?</strong>{' '}
                {showA.title} runs {showA.runtime} while {showB.title} runs {showB.runtime}.
              </p>
            )}
            {showA.ageRecommendation && showB.ageRecommendation && showA.ageRecommendation !== showB.ageRecommendation && (
              <p>
                <strong className="text-white">Bringing kids?</strong>{' '}
                {showA.title} is recommended for {showA.ageRecommendation}, while {showB.title} is {showB.ageRecommendation}.
              </p>
            )}
            {lotteryLine && (
              <p>
                <strong className="text-white">Budget-friendly option:</strong>{' '}
                {lotteryLine}
              </p>
            )}
            <p className="pt-2 border-t border-white/10">
              <Link href={`/show/${scoreWinnerB ? showB.slug : showA.slug}`} className="text-brand hover:text-brand-hover font-medium">
                Learn more about {scoreWinnerB ? showB.title : showA.title} →
              </Link>
            </p>
          </div>
        </div>

        {/* Critics consensus */}
        <div className="card p-4 sm:p-6 mb-6">
          <div className="grid grid-cols-[80px_1fr_1fr] sm:grid-cols-[100px_1fr_1fr] gap-2">
            <div className="text-[13px] text-gray-400 font-medium pt-0.5">Critics Say</div>
            <div>
              <Link href={`/show/${showA.slug}`} className="font-bold text-white text-sm hover:text-brand transition-colors">{showA.title}</Link>
              <p className={`text-[13px] leading-relaxed mt-1 ${criticsTakeModeA === 'coming-soon' ? 'text-fg-muted italic' : 'text-gray-400'}`}>
                {criticsTakeModeA === 'consensus' ? consensusA
                  : criticsTakeModeA === 'coming-soon' ? "Critics' Take coming soon."
                  : criticsTakeModeA === 'synopsis' ? showA.synopsis
                  : 'No critic consensus available.'}
              </p>
            </div>
            <div>
              <Link href={`/show/${showB.slug}`} className="font-bold text-white text-sm hover:text-brand transition-colors">{showB.title}</Link>
              <p className={`text-[13px] leading-relaxed mt-1 ${criticsTakeModeB === 'coming-soon' ? 'text-fg-muted italic' : 'text-gray-400'}`}>
                {criticsTakeModeB === 'consensus' ? consensusB
                  : criticsTakeModeB === 'coming-soon' ? "Critics' Take coming soon."
                  : criticsTakeModeB === 'synopsis' ? showB.synopsis
                  : 'No critic consensus available.'}
              </p>
            </div>
          </div>
        </div>

        {/* Related Comparisons */}
        <div className="mt-8 pt-6 border-t border-white/10">
          <h3 className="font-bold text-white text-base mb-3">More Comparisons</h3>
          <div className="flex flex-wrap gap-2">
            <Link href="/browse/best-recent-shows" className="inline-flex items-center px-4 py-2 rounded-full bg-surface-overlay hover:bg-surface-raised text-sm text-gray-300 hover:text-white transition-colors">
              Best Broadway Shows
            </Link>
            <Link href="/guides/best-broadway-musicals" className="inline-flex items-center px-4 py-2 rounded-full bg-surface-overlay hover:bg-surface-raised text-sm text-gray-300 hover:text-white transition-colors">
              Best Musicals
            </Link>
            <Link href="/lotteries" className="inline-flex items-center px-4 py-2 rounded-full bg-surface-overlay hover:bg-surface-raised text-sm text-gray-300 hover:text-white transition-colors">
              Lottery Tickets
            </Link>
          </div>
        </div>
      </div>
    </>
  );
}
