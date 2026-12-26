'use client';

import { useId, useState, type ReactNode } from 'react';

import type { ShowLotteryRush } from '@/lib/data-types';
import { ensureHttps } from '@/lib/url-utils';
import AffiliateAnchor from '@/components/AffiliateAnchor';
import { trackTicketClick } from '@/lib/affiliate-utils';
import { getCurrencySymbol } from '@/lib/market-utils';

interface LotteryRushCardProps {
  data: ShowLotteryRush;
  showId: string;
  showName: string;
  showStatus: string;
  showCategory?: string;
  showVenue?: string;
}

function TicketIcon() {
  return (
    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 5v2m0 4v2m0 4v2M5 5a2 2 0 00-2 2v3a2 2 0 110 4v3a2 2 0 002 2h14a2 2 0 002-2v-3a2 2 0 110-4V7a2 2 0 00-2-2H5z" />
    </svg>
  );
}

function DiceIcon() {
  return (
    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" />
    </svg>
  );
}

function ClockIcon() {
  return (
    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
    </svg>
  );
}

function LocationIcon() {
  return (
    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" />
    </svg>
  );
}

function ExternalLinkIcon() {
  return (
    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
    </svg>
  );
}



// Each option is folded on every screen size (owner, 2026-12-07: the lottery,
// rush and standing room blocks were too tall on phones): name, price, when,
// and the action link stay visible; rules and location sit behind "Details".
const TONES = {
  purple: { box: 'bg-purple-500/15 border-purple-500/20', title: 'text-purple-300', link: 'text-purple-400 hover:text-purple-300' },
  amber: { box: 'bg-amber-500/15 border-amber-500/20', title: 'text-amber-300', link: 'text-amber-400 hover:text-amber-300' },
  emerald: { box: 'bg-emerald-500/15 border-emerald-500/20', title: 'text-emerald-300', link: 'text-emerald-400 hover:text-emerald-300' },
  blue: { box: 'bg-blue-500/15 border-blue-500/20', title: 'text-blue-300', link: 'text-blue-400 hover:text-blue-300' },
  pink: { box: 'bg-pink-500/15 border-pink-500/20', title: 'text-pink-300', link: 'text-pink-400 hover:text-pink-300' },
  gray: { box: 'bg-gray-500/15 border-white/10', title: 'text-gray-300', link: 'text-gray-300 hover:text-white' },
} as const;

interface OptionLink { url: string; platform: string; pageType: 'lottery' | 'rush'; label: string; onClick: (isAffiliate: boolean) => void }

function DiscountOption({ tone, icon, title, price, time, location, instructions, link }: {
  tone: keyof typeof TONES; icon: ReactNode; title: string; price: string;
  time?: string | null; location?: string | null; instructions?: string | null; link?: OptionLink | null;
}) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const t = TONES[tone];
  const hasDetails = !!(location || instructions);
  const toggle = hasDetails ? (
    <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls={detailsId}
      aria-label={`${open ? 'Hide' : 'Show'} ${title} details`}
      className="relative inline-flex items-center justify-end gap-1 text-xs font-semibold text-gray-300 hover:text-white before:content-[''] before:absolute before:-inset-x-3 before:-inset-y-3.5"
      data-testid="discount-option-toggle">
      {open ? 'Less' : 'Details'}
      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" className={open ? 'rotate-180' : ''}>
        <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  ) : null;
  // With no action link, the toggle rides on the time line instead of taking
  // a line of its own.
  const toggleOnTimeLine = !link && !!time && !!toggle;
  return (
    <div className={`${t.box} border rounded-lg px-3.5 py-3`} data-testid="discount-option">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          {icon}
          <h3 className={`font-semibold ${t.title} truncate`}>{title}</h3>
        </div>
        <span className="text-lg font-bold text-white shrink-0">{price}</span>
      </div>
      {time && (
        <div className="flex items-start gap-2 text-gray-400 text-sm mt-1.5">
          <span className="shrink-0 mt-0.5"><ClockIcon /></span>
          <span className={`flex-1 min-w-0 ${open || !hasDetails ? '' : 'line-clamp-2 break-words'}`}>{time}</span>
          {toggleOnTimeLine && <span className="shrink-0 self-end -my-3">{toggle}</span>}
        </div>
      )}
      {hasDetails && (
        <div id={detailsId} hidden={!open} className="space-y-1.5 text-sm text-gray-400 mt-1.5" data-testid="discount-option-details">
          {location && (
            <div className="flex items-start gap-2">
              <span className="shrink-0 mt-0.5"><LocationIcon /></span>
              <span>{location}</span>
            </div>
          )}
          {instructions && <p>{instructions}</p>}
        </div>
      )}
      {(link || (toggle && !toggleOnTimeLine)) && (
        <div className="flex items-center justify-between gap-3 text-sm -mb-2">
          {link ? (
            <AffiliateAnchor url={link.url} platform={link.platform} pageType={link.pageType} onTicketClick={(_e, { isAffiliate }) => link.onClick(isAffiliate)}
              className={`inline-flex items-center gap-1.5 font-medium transition-colors ${t.link}`}>
              {link.label}
              <ExternalLinkIcon />
            </AffiliateAnchor>
          ) : <span />}
          {toggle}
        </div>
      )}
    </div>
  );
}

export default function LotteryRushCard({ data, showId, showName, showStatus, showCategory, showVenue }: LotteryRushCardProps) {
  const currency = getCurrencySymbol(showCategory, showVenue);
  // Don't show for closed shows
  if (showStatus === 'closed') return null;

  const hasLottery = data.lottery || data.specialLottery;
  const hasRush = data.rush || data.digitalRush || data.studentRush;
  const hasSRO = data.standingRoom;

  // Don't render if no options available
  if (!hasLottery && !hasRush && !hasSRO) return null;

  const linkFor = (rawUrl: string | undefined | null, platform: string | undefined | null, pageType: 'lottery' | 'rush', label: string): OptionLink | null => {
    if (!rawUrl) return null;
    return {
      url: ensureHttps(rawUrl)!, platform: platform || '', pageType, label,
      onClick: (isAffiliate) => trackTicketClick({ showId, showName, platform: platform || '', pageType, showStatus, isAffiliate }),
    };
  };

  return (
    <section className="card p-5 sm:p-6 pb-4 sm:pb-5 mb-4 sm:mb-6" aria-labelledby="lottery-rush-heading">
      {/* Unified section-card chrome: icon + eyebrow title */}
      <header className="flex items-center justify-between gap-3 mb-4">
        <h2 id="lottery-rush-heading" className="text-[11px] font-bold uppercase tracking-[0.12em] text-gray-400 leading-none m-0 inline-flex items-center gap-2">
          <span className="text-brand inline-flex"><TicketIcon /></span>
          Discount Tickets
        </h2>
      </header>

      <div className="space-y-2.5">
        {data.lottery && (
          <DiscountOption tone="purple" icon={<DiceIcon />} title="Digital Lottery" price={`${currency}${data.lottery.price}`}
            time={data.lottery.time} instructions={data.lottery.instructions}
            link={linkFor(data.lottery.url, data.lottery.platform, 'lottery', data.lottery.platform ? `Enter on ${data.lottery.platform}` : 'Enter lottery')} />
        )}
        {data.specialLottery && (
          <DiscountOption tone="amber" icon={<DiceIcon />} title={data.specialLottery.name} price={`${currency}${data.specialLottery.price}`}
            instructions={data.specialLottery.instructions}
            link={linkFor(data.specialLottery.url, data.specialLottery.platform, 'lottery', data.specialLottery.platform ? `Enter on ${data.specialLottery.platform}` : 'Enter lottery')} />
        )}
        {data.rush && (
          <DiscountOption tone="emerald" icon={<TicketIcon />} title={data.rush.type === 'general' ? 'Box Office Rush' : 'Rush Tickets'} price={`${currency}${data.rush.price}`}
            time={data.rush.time} location={data.rush.location} instructions={data.rush.instructions}
            link={linkFor(data.rush.url, data.rush.platform, 'rush', data.rush.platform ? `Get on ${data.rush.platform}` : 'More info')} />
        )}
        {data.digitalRush && (
          <DiscountOption tone="blue" icon={<TicketIcon />} title="Digital Rush" price={`${currency}${data.digitalRush.price}`}
            time={data.digitalRush.time} instructions={data.digitalRush.instructions}
            link={linkFor(data.digitalRush.url, data.digitalRush.platform, 'rush', data.digitalRush.platform ? `Get on ${data.digitalRush.platform}` : 'Get rush tickets')} />
        )}
        {data.studentRush && (
          <DiscountOption tone="pink" icon={<TicketIcon />} title="Student Rush" price={`${currency}${data.studentRush.price}`}
            time={data.studentRush.time} location={data.studentRush.location} instructions={data.studentRush.instructions} />
        )}
        {data.standingRoom && (
          <DiscountOption tone="gray" icon={<TicketIcon />} title="Standing Room" price={`${currency}${data.standingRoom.price}`}
            time={data.standingRoom.time} instructions={data.standingRoom.instructions} />
        )}
      </div>
      <p className="text-[10px] text-fg-muted mt-3">Some links may earn us a commission at no extra cost to you.</p>
    </section>
  );
}
