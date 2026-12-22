'use client';

import AppStoreBadge from '@/components/AppStoreBadge';
import Link from 'next/link';
import { trackPromoClick } from '@/lib/promo-tracking';

/** Shared app card: below the homepage lists or the show page's reviews.
 * Desktop readers can scan the QR code; phone readers can tap the badge. */
export default function AppPromoCard({ show }: { show?: { id: string; title: string } }) {
  const headingId = show ? 'show-app-promo-heading' : 'app-promo-heading';
  return (
    <section aria-labelledby={headingId} className={`card ${show ? 'mb-5 sm:mb-8' : 'mt-8'} p-5 sm:p-6`}>
      <div className="flex flex-col gap-4 md:flex-row md:items-center md:gap-6">
        <div className="min-w-0 flex-1">
          <h2 id={headingId} className="text-base font-bold text-white">
            Broadway Scorecard for iPhone
          </h2>
          <p className="mt-1 text-sm text-gray-400">
            {show
              ? <>Log {show.title}, rate it, and keep your theatre memories in the free iPhone app.</>
              : <>Log every show you see, rate it, and check the critic score before you buy tickets. Free.</>}
          </p>
          <div className="mt-3 flex items-center gap-4">
            {show
              ? <AppStoreBadge placement="show_midpage_badge" showId={show.id} height={44} />
              : <AppStoreBadge placement="homepage_card_badge" height={44} />}
            <Link href="/app" onClick={() => trackPromoClick(show ? 'show_midpage_link' : 'homepage_card_link', {
              destination: 'app_page',
              ...(show ? { show_id: show.id } : {}),
            })} className="inline-flex min-h-[44px] items-center text-sm text-gray-400 hover:text-white underline underline-offset-2 transition-colors">
              See the app
            </Link>
          </div>
        </div>
        <div className="hidden md:flex shrink-0 items-center gap-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/images/app/app-store-qr.svg" alt="QR code that opens Broadway Scorecard in the App Store" width={96} height={96} loading="lazy" className="rounded-lg bg-white" />
          <p className="max-w-[8rem] text-xs text-fg-muted">On a computer? Scan with your iPhone camera.</p>
        </div>
      </div>
    </section>
  );
}
