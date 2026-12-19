import AppStoreBadge from '@/components/AppStoreBadge';
import Link from 'next/link';

/** Homepage card for the iPhone app (BRO-9578, option C). Sits below the show
 *  lists so it never moves the hero or score badges. The QR code shows from md
 *  up, where a reader at a computer can scan it with their phone; on a phone
 *  the badge is the way in. */
export default function AppPromoCard() {
  return (
    <section aria-labelledby="app-promo-heading" className="card mt-8 p-5 sm:p-6">
      <div className="flex flex-col gap-4 md:flex-row md:items-center md:gap-6">
        <div className="min-w-0 flex-1">
          <h2 id="app-promo-heading" className="text-base font-bold text-white">
            Broadway Scorecard for iPhone
          </h2>
          <p className="mt-1 text-sm text-gray-400">
            Log every show you see, rate it, and check the critic score before you buy tickets. Free.
          </p>
          <div className="mt-3 flex items-center gap-4">
            <AppStoreBadge placement="homepage_card_badge" height={44} />
            <Link href="/app" className="inline-flex min-h-[44px] items-center text-sm text-gray-400 hover:text-white underline underline-offset-2 transition-colors">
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
