import Link from 'next/link';
import { Metadata } from 'next';
import { getBroadwayShows } from '@/lib/data-core';
import { getLotteryRush, getLotteryRushLastUpdated } from '@/lib/data-lottery';
import { ticketTableShow } from '@/lib/ticket-table-show';
import type { ShowLotteryRush } from '@/lib/data-types';
import { generateBreadcrumbSchema, marketAlternates, BASE_URL } from '@/lib/seo';
import { getOptimizedImageUrl } from '@/lib/images';
import { getMarketLabel } from '@/lib/venue-classification';
import { ComputedShow } from '@/lib/engine';
import { LotteryTable } from '@/components/SortableLotteryRushTables';
import { ScoreBadge, DataStalenessBanner } from '@/components/show-cards';
import { DiscountTicketsNav } from '@/components/DiscountTicketsNav';
import { formatTicketPrice, firstSentence } from '@/lib/formatting';
import PosterPlaceholder from '@/components/show-cards/PosterPlaceholder';
import { jsonLdHtml } from '@/lib/json-ld';

export const metadata: Metadata = {
  title: 'Broadway Lottery Tickets - Win Cheap Broadway Tickets',
  description: 'Enter digital lotteries to win discounted Broadway tickets for $10-60. Hamilton, Wicked, Lion King, and more. Daily lottery entries for cheap Broadway seats.',
  alternates: marketAlternates('broadway', '/lotteries'),
  openGraph: {
    title: 'Broadway Lottery Tickets - Win Cheap Seats',
    description: 'Enter digital lotteries for discounted Broadway tickets. Popular shows like Hamilton, Wicked, and The Lion King all offer digital lottery programs.',
    url: `${BASE_URL}/lotteries`,
    type: 'article',
    images: [{ url: `${BASE_URL}/og/home.png`, width: 1200, height: 630 }],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Broadway Lottery Tickets - Win Cheap Seats',
    description: 'Enter digital lotteries for discounted Broadway tickets. Popular shows like Hamilton, Wicked, and The Lion King all offer digital lottery programs.',
    images: [`${BASE_URL}/og/home.png`],
  },
};

// FAQ Schema for AI optimization
const faqSchema = {
  '@context': 'https://schema.org',
  '@type': 'FAQPage',
  mainEntity: [
    {
      '@type': 'Question',
      name: 'How do Broadway lotteries work?',
      acceptedAnswer: {
        '@type': 'Answer',
        text: 'Broadway lotteries are digital drawings for discounted tickets. You enter online (usually through apps like TodayTix, Broadway Direct, or the show\'s website) the day before or day of the performance. Winners are randomly selected and have a limited time to purchase their discounted tickets.',
      },
    },
    {
      '@type': 'Question',
      name: 'What is the cheapest way to get Broadway tickets?',
      acceptedAnswer: {
        '@type': 'Answer',
        text: 'The cheapest Broadway tickets are through lotteries and rush tickets. Lottery tickets are typically $10-40 per ticket, while rush tickets are usually $30-50. Rush tickets are first-come, first-served at the box office on the day of the show.',
      },
    },
    {
      '@type': 'Question',
      name: 'Which Broadway shows have lotteries?',
      acceptedAnswer: {
        '@type': 'Answer',
        text: 'Most popular Broadway shows offer digital lotteries. Popular shows like Hamilton, Wicked, and The Lion King all offer digital lotteries. Lottery tickets are typically for orchestra seats at a fraction of full price.',
      },
    },
  ],
};

function TicketIcon({ className }: { className?: string }) {
  return (
    <svg className={className || "w-4 h-4"} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 5v2m0 4v2m0 4v2M5 5a2 2 0 00-2 2v3a2 2 0 110 4v3a2 2 0 002 2h14a2 2 0 002-2v-3a2 2 0 110-4V7a2 2 0 00-2-2H5z" />
    </svg>
  );
}

interface LotteryShowCardProps {
  show: ComputedShow;
  lotteryData: ShowLotteryRush;
  index: number;
}

function LotteryShowCard({ show, lotteryData, index }: LotteryShowCardProps) {
  const score = show.criticScore?.score;
  const lottery = lotteryData.lottery;
  const specialLottery = lotteryData.specialLottery;

  // Get the best lottery price to display
  const lotteryPrice = specialLottery?.price || lottery?.price;
  const lotteryPlatform = specialLottery?.platform || lottery?.platform;

  return (
    <Link
      href={`/show/${show.slug}`}
      className="group card-interactive flex flex-row gap-4 p-4 animate-in"
      style={{ animationDelay: `${index * 30}ms` }}
    >
      {/* Poster with score overlay */}
      <div className="relative flex-shrink-0 self-start w-24 sm:w-28 aspect-[2/3] sm:aspect-square sm:h-28 rounded-lg overflow-hidden bg-surface-overlay">
        {(show.images?.poster || show.images?.thumbnail || show.images?.hero) ? (
          <img
            src={getOptimizedImageUrl((show.images.poster || show.images.thumbnail || show.images.hero)!, 'thumbnail')}
            alt={`${show.title} ${getMarketLabel(show.category)} ${show.type}`}
            loading={index < 6 ? "eager" : "lazy"}
            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
          />
        ) : (
          <PosterPlaceholder />
        )}
        {/* Score overlay — mobile only */}
        <div className="absolute bottom-1.5 right-1.5 sm:hidden">
          <ScoreBadge score={score} size="sm" showCrown />
        </div>
      </div>

      {/* Info */}
      <div className="flex-1 min-w-0">
        <h3 className="font-bold text-white text-lg group-hover:text-brand transition-colors">
          {show.title}
        </h3>

        {/* Lottery Badge - Prominent */}
        <div className="flex flex-wrap items-center gap-2 mt-2">
          {lottery && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-purple-500/15 border border-purple-500/30 text-purple-300 font-semibold text-sm">
              <TicketIcon className="w-4 h-4" />
              {formatTicketPrice(lottery.price, 'broadway')} Lottery
            </span>
          )}
          {specialLottery && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-300 font-semibold text-sm">
              <TicketIcon className="w-4 h-4" />
              {formatTicketPrice(specialLottery.price, 'broadway')} {specialLottery.name}
            </span>
          )}
        </div>

        {/* Lottery Details */}
        <div className="mt-2 text-sm text-gray-400">
          <p>
            {lotteryPlatform?.trim() && <span className="text-gray-300">{lotteryPlatform}</span>}
            {lotteryPlatform?.trim() && lottery?.time?.trim() && <span className="text-fg-muted"> · </span>}
            {lottery?.time?.trim() && <span className="text-fg-muted">{firstSentence(lottery.time)}</span>}
          </p>
        </div>

        {/* Additional options */}
        {(lotteryData.rush || lotteryData.digitalRush || lotteryData.studentRush || lotteryData.standingRoom) && (
          <div className="flex flex-wrap gap-1.5 mt-2">
            {(lotteryData.rush || lotteryData.digitalRush) && (
              <span className="text-xs px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400">
                + Rush {formatTicketPrice(lotteryData.rush?.price ?? lotteryData.digitalRush?.price, 'broadway')}
              </span>
            )}
            {lotteryData.studentRush && (
              <span className="text-xs px-2 py-0.5 rounded bg-pink-500/10 text-pink-400">
                + Student Rush {formatTicketPrice(lotteryData.studentRush.price, 'broadway')}
              </span>
            )}
            {lotteryData.standingRoom && (
              <span className="text-xs px-2 py-0.5 rounded bg-gray-500/10 text-gray-400">
                + SRO {formatTicketPrice(lotteryData.standingRoom.price, 'broadway')}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Score Badge — desktop only */}
      <div className="flex-shrink-0 hidden sm:flex flex-col items-center justify-center gap-2 w-20">
        <ScoreBadge score={score} size="md" showCrown />
        <span className="text-xs text-fg-muted">
          {show.criticScore?.reviewCount || 0} {show.criticScore?.reviewCount === 1 ? 'review' : 'reviews'}
        </span>
      </div>
    </Link>
  );
}

export default function LotteriesPage() {
  const allShows = getBroadwayShows();
  const lastUpdated = getLotteryRushLastUpdated();

  // Get shows with lottery data, sorted by lottery price (cheapest first)
  const showsWithLottery = allShows
    .filter(show => show.status === 'open' || show.status === 'previews')
    .map(show => ({
      show,
      lotteryData: getLotteryRush(show.id),
    }))
    .filter(item => item.lotteryData?.lottery || item.lotteryData?.specialLottery)
    .sort((a, b) => {
      const priceA = a.lotteryData?.specialLottery?.price ?? a.lotteryData?.lottery?.price ?? 999;
      const priceB = b.lotteryData?.specialLottery?.price ?? b.lotteryData?.lottery?.price ?? 999;
      return priceA - priceB;
    });

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: 'Lotteries', url: `${BASE_URL}/lotteries` },
  ]);

  // Stats
  const cheapestLottery = showsWithLottery.length > 0 ? showsWithLottery[0] : null;
  const avgPrice = showsWithLottery.length > 0
    ? showsWithLottery.reduce((sum, item) => {
        return sum + (item.lotteryData?.lottery?.price ?? item.lotteryData?.specialLottery?.price ?? 0);
      }, 0) / showsWithLottery.length
    : null;

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdHtml([faqSchema, breadcrumbSchema]) }}
      />

      <div className="max-w-4xl mx-auto px-4 sm:px-6 py-8 flex flex-col">
        {/* Back Link */}
        <Link href="/" className="order-first self-start inline-flex items-center gap-1.5 text-brand hover:text-brand-hover text-sm font-medium mb-4 transition-colors">
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
          </svg>
          All Shows
        </Link>

        <h1 className="order-1 text-3xl sm:text-4xl font-bold text-white mb-4 sm:mb-0">Broadway Lotteries</h1>
        <div className="order-5 sm:order-2 mt-8 sm:mt-0 mb-6">
          <p className="text-gray-400 sm:mt-2">
            Enter digital lotteries to win discounted Broadway tickets. Most lotteries are free to enter and offer orchestra seats at a fraction of full price.
          </p>
          <p className="text-sm text-fg-muted mt-1">
            {showsWithLottery.length} shows with lotteries · Updated {new Date(lastUpdated).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}
          </p>
        </div>
        <div className="order-2 sm:order-3"><DataStalenessBanner lastUpdated={lastUpdated} market="broadway" /></div>

        <div className="order-3 sm:order-4"><DiscountTicketsNav active="lotteries" /></div>

        {/* Quick Stats */}
        <div className="order-6 sm:order-5 grid grid-cols-3 gap-4 mb-8">
          <div className="card p-4 text-center">
            <div className="text-2xl font-bold text-purple-400">
              {cheapestLottery
                ? formatTicketPrice(
                    cheapestLottery.lotteryData?.specialLottery?.price ??
                      cheapestLottery.lotteryData?.lottery?.price,
                    'broadway'
                  )
                : '–'}
            </div>
            <div className="text-xs text-fg-muted mt-1">Cheapest Lottery</div>
            <div className="text-xs text-gray-400 truncate">{cheapestLottery?.show.title ?? '–'}</div>
          </div>
          <div className="card p-4 text-center">
            <div className="text-2xl font-bold text-white">{showsWithLottery.length}</div>
            <div className="text-xs text-fg-muted mt-1">Shows with Lotteries</div>
          </div>
          <div className="card p-4 text-center">
            <div className="text-2xl font-bold text-gray-300">{avgPrice !== null ? formatTicketPrice(Math.round(avgPrice), 'broadway') : '–'}</div>
            <div className="text-xs text-fg-muted mt-1">Avg Lottery Price</div>
          </div>
        </div>

        {/* How It Works */}
        <div className="order-7 sm:order-6 card p-5 mb-8 bg-purple-500/5 border-purple-500/20">
          <h2 className="font-bold text-white mb-2">How Broadway Lotteries Work</h2>
          <ol className="text-sm text-gray-400 space-y-1 list-decimal list-inside">
            <li>Enter online through the show&apos;s lottery platform (usually free)</li>
            <li>Entries typically close the day before or morning of the show</li>
            <li>Winners are randomly selected and notified by email/app</li>
            <li>Winners have a limited time (30-60 min) to purchase tickets</li>
            <li>Pick up tickets at the box office with valid photo ID</li>
          </ol>
        </div>

        {/* Sortable Table */}
        <div className="order-4 sm:order-7 mb-8">
          <h2 className="text-lg font-bold text-white mb-3">All Lotteries</h2>
          {showsWithLottery.length > 0 ? (
            <LotteryTable data={showsWithLottery.map(item => ({ show: ticketTableShow(item.show, 'lottery'), lotteryData: item.lotteryData! }))} />
          ) : (
            <p className="text-sm text-fg-muted">No lotteries running right now. Check back during the week. New lotteries open and close frequently.</p>
          )}
        </div>

        {/* Detailed Show Cards */}
        {showsWithLottery.length > 0 && (
          <div className="order-8">
            <h2 className="text-lg font-bold text-white mb-3">Detailed View</h2>
            <div className="space-y-3">
              {showsWithLottery.map((item, index) => (
                <LotteryShowCard
                  key={item.show.slug}
                  show={item.show}
                  lotteryData={item.lotteryData!}
                  index={index}
                />
              ))}
            </div>
          </div>
        )}

        {/* Data Source Note */}
        <div className="order-9 text-sm text-fg-muted border-t border-white/5 pt-6 mt-6">
          <p>
            Lottery information sourced from Playbill and official show websites.
            Prices and availability subject to change. Always verify details on the official lottery platform.
          </p>
        </div>
      </div>
    </>
  );
}
