import Link from 'next/link';
import ShowImage from '@/components/ShowImage';
import TicketLink from '@/components/TicketLink';
import PosterPlaceholder from '@/components/show-cards/PosterPlaceholder';
import { ScoreBadge, getScoreTier } from '@/components/show-cards';
import { getOptimizedImageUrl } from '@/lib/images';
import { getCurrencySymbol, getTierMarket } from '@/lib/market-utils';
import { getVisibleTicketLinks, sortTicketLinks } from '@/lib/ticket-utils';
import { scoreDisplayArg } from '@/config/scoring';
import type { ComputedShow } from '@/lib/engine';

/**
 * The label + two shows grid every block of a Compare page sits on (BRO-10287).
 * minmax(0,1fr), never a bare 1fr: a bare 1fr column grows to its widest word or
 * button, which pushed the second show off a phone. 88px holds "Performances".
 */
export const COMPARE_GRID =
  'grid grid-cols-[88px_minmax(0,1fr)_minmax(0,1fr)] sm:grid-cols-[100px_minmax(0,1fr)_minmax(0,1fr)] gap-2';

/** Phone size for a title in a 95px column: one long word ("Schmigadoon!") steps down so it is not split. */
export const phoneTitleSize = (title: string) =>
  title.split(/\s+/).some((word) => word.length > 11) ? 'text-[13px]' : 'text-sm';

// Ticket icon SVG
export function TicketIcon({ className = 'w-3.5 h-3.5' }: { className?: string }) {
  return (
    <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 5v2m0 4v2m0 4v2M5 5a2 2 0 00-2 2v3a2 2 0 110 4v3a2 2 0 002 2h14a2 2 0 002-2v-3a2 2 0 110-4V7a2 2 0 00-2-2H5z" />
    </svg>
  );
}

/** The cheapest price among platforms the reader can actually see a button for. */
function getMinPrice(show: ComputedShow): number | null {
  const prices = getVisibleTicketLinks(show.ticketLinks ?? []).filter(l => l.priceFrom).map(l => l.priceFrom!);
  return prices.length ? Math.min(...prices) : null;
}

const BUTTON_CLASS = {
  // TicketLink turns px-3/text-xs into px-5/text-sm for a gold partner button; the phone sizes stay as written.
  header: 'px-2 sm:px-3 py-1.5 bg-surface-overlay hover:bg-white/10 text-gray-300 hover:text-white text-[12px] sm:text-xs font-medium border border-white/10',
  footer: 'px-2 sm:px-4 py-2 bg-cta hover:bg-cta-hover text-white text-shadow-cta text-[13px] sm:text-sm font-semibold',
};

/**
 * One show's ticket button, never wider than its column. On phones the label and
 * its price are two lines read top to bottom, and the price never splits.
 */
export function CompareTicketButton({ show, variant }: { show: ComputedShow; variant: 'header' | 'footer' }) {
  const links = show.ticketLinks?.length ? sortTicketLinks(show.ticketLinks) : [];
  if (show.status === 'closed' || links.length === 0) return null;
  const minPrice = getMinPrice(show);
  return (
    <TicketLink
      showName={show.title}
      showId={show.id}
      showSlug={show.slug}
      showStatus={show.status}
      platform={links[0].platform}
      url={links[0].url}
      pageType="comparison"
      linkPosition={0}
      totalLinks={links.length}
      className={`inline-flex max-w-full items-center justify-center gap-1.5 rounded-lg transition-colors ${BUTTON_CLASS[variant]}`}
    >
      <TicketIcon className="hidden sm:block w-3.5 h-3.5 shrink-0" />
      <span className="min-w-0 break-words">
        {variant === 'header' ? 'Get Tickets' : show.title}
        {minPrice ? <> <span className="block sm:inline whitespace-nowrap">from <span className="font-semibold">{getCurrencySymbol(show.category, show.venue)}{minPrice}</span></span></> : null}
      </span>
    </TicketLink>
  );
}

/** Poster, title, score and ticket button at the top of one Compare column. */
export default function CompareShowHeader({ show }: { show: ComputedShow }) {
  const score = show.criticScore?.score ?? null;
  const tier = score != null ? getScoreTier(Math.round(score), getTierMarket(show)) : null;
  return (
    <div className="text-center">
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
        <h2 className={`font-bold text-white ${phoneTitleSize(show.title)} sm:text-base hover:text-brand transition-colors mb-1.5 break-words`}>
          {show.title}
        </h2>
      </Link>
      <div className="flex flex-col items-center mb-3">
        <ScoreBadge score={score} size="lg" showCrown reviewCount={show.criticScore?.reviewCount} status={show.status} category={getTierMarket(show)} tier1And2Count={(show.criticScore?.tier1Count ?? 0) + (show.criticScore?.tier2Count ?? 0)} isCuratedHistorical={scoreDisplayArg(show)} />
        {tier ? (
          <span className="text-[10px] sm:text-xs font-semibold mt-1" style={{ color: tier.color }}>{tier.label}</span>
        ) : null}
        {show.criticScore?.reviewCount ? (
          <span className="text-[10px] text-fg-muted">{show.criticScore.reviewCount} {show.criticScore.reviewCount === 1 ? 'review' : 'reviews'}</span>
        ) : null}
      </div>
      <CompareTicketButton show={show} variant="header" />
    </div>
  );
}
