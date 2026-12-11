
import TicketOutline from '@/components/TicketOutline';
import Link from 'next/link';
import { getTierMarket } from '@/lib/market-utils';
import type { ShowCardShow } from '@/components/show-cards/types';
import { getOptimizedImageUrl } from '@/lib/images';
import { isLondonMarket, getMarketLabel } from '@/lib/venue-classification';
import { isOperaShow, getOperaMarketLabel } from '@/lib/show-market';
import ShowImage from '@/components/ShowImage';
import { ScoreBadge } from '@/components/show-cards';
import ShowPageBookmark from '@/components/user/ShowPageBookmark';
import ScrollRow from '@/components/ScrollRow';
import { scoreGateArg } from '@/config/scoring';

export default function RelatedShows({ shows, title = 'You Might Also Like' }: { shows: ShowCardShow[]; title?: string }) {
  if (shows.length === 0) return null;

  return (
    <section className="mt-8 pt-6 border-t border-white/5">
      <h2 className="text-base font-bold text-white mb-3">{title}</h2>
      <ScrollRow>
        {shows.map((show) => (
          <Link
            key={show.id}
            href={`/show/${show.slug}`}
            className="flex-shrink-0 w-28 sm:w-32 group"
          >
            <div className="relative rounded-lg overflow-hidden bg-surface-overlay aspect-[2/3] mb-1.5">
              <ShowPageBookmark showId={show.id} size="sm" />
              <ShowImage
                sources={[
                  show.images?.poster ? getOptimizedImageUrl(show.images.poster, 'card') : null,
                  show.images?.thumbnail ? getOptimizedImageUrl(show.images.thumbnail, 'card') : null,
                  show.images?.hero ? getOptimizedImageUrl(show.images.hero, 'card') : null,
                ]}
                alt={`${show.title} ${isOperaShow(show) ? getOperaMarketLabel(show) : getMarketLabel(show.category, show.venue)} ${show.type}`}
                loading="lazy"
                sizes="(min-width: 640px) 128px, 112px"
                className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                fallback={
                  <div className="w-full h-full flex items-center justify-center text-fg-muted" aria-hidden="true">
                    <div className="text-2xl"><TicketOutline /></div>
                  </div>
                }
              />
              <div className="absolute bottom-1.5 right-1.5">
                <ScoreBadge
                  score={show.criticScore?.score}
                  size="sm"
                  showCrown
                  reviewCount={show.criticScore?.reviewCount}
                  category={getTierMarket(show)}
                  tier1And2Count={show.criticScore ? (show.criticScore.tier1Count ?? 0) + (show.criticScore.tier2Count ?? 0) : undefined}
                  isCuratedHistorical={scoreGateArg(show)}
                />
              </div>
            </div>
            <h3 className="font-semibold text-white text-sm group-hover:text-brand transition-colors line-clamp-2 leading-tight break-words">
              {show.title}
            </h3>
          </Link>
        ))}
      </ScrollRow>
    </section>
  );
}
