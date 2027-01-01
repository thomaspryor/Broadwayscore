'use client';

import Link from 'next/link';
import { FooterAccountLink } from '@/components/FooterAccountBox';
import SocialIcons from '@/components/SocialIcons';
import AppStoreBadge from '@/components/AppStoreBadge';
import { useCurrentMarket } from '@/hooks/useCurrentMarket';

export default function FooterBranding({ totalReviews }: { totalReviews: number }) {
  const marketId = useCurrentMarket();
  const isLondon = marketId === 'west-end' || marketId === 'off-west-end';
  const logoPrefix = isLondon ? 'WestEnd' : 'Broadway';

  return (
    <>
      <div className="flex flex-col items-center gap-3 text-center">
        <div className="flex items-center">
          <span className="text-lg font-bold text-white">{logoPrefix}<span className={isLondon ? 'bg-gradient-to-r from-pink-400 to-pink-500 bg-clip-text text-transparent' : 'text-gradient'}>Scorecard</span></span>
          <span className="text-[8px] text-fg-muted font-normal align-super">™</span>
        </div>
        <SocialIcons />
        <div className="flex items-center gap-3">
          <AppStoreBadge placement="footer_badge" height={36} />
          <Link href="/app" className="inline-flex min-h-[44px] items-center text-sm text-gray-400 hover:text-white transition-colors">The iPhone app</Link>
        </div>
        {/* Wraps as inline rows on phones; one link per line made the
            footer a tall column (BRO-9181). */}
        <div className="flex flex-wrap justify-center items-center gap-x-4 sm:gap-x-2 text-sm text-gray-400 [&>a]:inline-flex [&>a]:items-center [&>button]:inline-flex [&>button]:items-center [&>button]:min-h-[44px] sm:[&>button]:min-h-0">
          <Link href="/about" className="hover:text-white transition-colors">About</Link>
          <span aria-hidden="true" className="text-white/25 hidden sm:inline">|</span>
          <Link href="/methodology" className="hover:text-white transition-colors">Methodology</Link>
          <span aria-hidden="true" className="text-white/25 hidden sm:inline">|</span>
          <a href="https://buymeacoffee.com/broadwayscorecard" target="_blank" rel="noopener noreferrer" className="hover:text-white transition-colors">Buy Me a Coffee</a>
          {/* Account, not another email button: the email box sits right above (BRO-4946). */}
          <FooterAccountLink />
          <span aria-hidden="true" className="text-white/25 hidden sm:inline">|</span>
          <Link href="/terms" className="hover:text-white transition-colors">Terms</Link>
          <span aria-hidden="true" className="text-white/25 hidden sm:inline">|</span>
          <span className="basis-full sm:basis-auto mt-1 sm:mt-0">Every show. Every review. One score.</span>
        </div>
        <p className="text-xs text-fg-muted mt-1">
          Aggregating <span className="text-gray-400 font-medium">{totalReviews.toLocaleString()}</span> critic reviews and counting...
        </p>
      </div>
      <div className="mt-4 pt-4 border-t border-white/5 text-center text-xs text-fg-muted space-y-1">
        <p>
          From the makers of Broadway Scorecard:{' '}
          <a href="https://www.thetechscorecard.com/" className="text-gray-400 hover:text-white transition-colors underline underline-offset-2">Tech Scorecard</a>
          , professional tech reviews in one score.
        </p>
        <p>All ratings and reviews belong to their respective sources.</p>
        <p>Some ticket links are affiliate links. We may earn a commission at no extra cost to you.</p>
        {/* A page built before New Year and opened after it would differ from the server's year. */}
        <p suppressHydrationWarning>&copy; {new Date().getFullYear()} Broadway Scorecard™ LLC. All rights reserved.</p>
        <p>By using this site, you agree to our <Link href="/terms" className="text-gray-400 hover:text-white transition-colors underline underline-offset-2">Terms of Service</Link>.</p>
      </div>
    </>
  );
}
