'use client';

import { useEffect, useState } from 'react';
import FooterEmailCapture from '@/components/FooterEmailCapture';
import FooterAccountBox from '@/components/FooterAccountBox';
import { EMAIL_LIST_COPY } from '@/config/email-list-copy';
import { featureFlags } from '@/config/feature-flags';
import { useAuth } from '@/contexts/AuthContext';
import { useCurrentMarket } from '@/hooks/useCurrentMarket';
import { isFormspreeSubscribed } from '@/hooks/useFormspreeSubscribed';
import { footerSignupLayout } from '@/lib/footer-signup-layout';

/**
 * The footer's email + account band (BRO-9181). Centered like every other
 * footer band, and it only offers what the visitor doesn't already have:
 * no email form once they're on the list, no account pitch once they're
 * signed in (the avatar and the "My Shows" footer link already cover that).
 * With nothing left to offer it shrinks to the one-line email confirmation.
 */
export default function FooterSignupBand() {
  const { loading, isAuthenticated } = useAuth();
  const marketId = useCurrentMarket();
  const market = marketId === 'west-end' || marketId === 'off-west-end' ? 'west-end' : 'broadway';
  // null until storage is read; scoped to the market it was read for, so a
  // client-side move between markets is unknown until re-read (BRO-9347).
  const [read, setRead] = useState<{ market: string; subscribed: boolean } | null>(null);
  const subscribed = read && read.market === market ? read.subscribed : null;

  useEffect(() => {
    const recheck = () => setRead({ market, subscribed: isFormspreeSubscribed(market) });
    recheck();
    window.addEventListener('bsc_subscribed', recheck);
    return () => window.removeEventListener('bsc_subscribed', recheck);
  }, [market]);

  const layout = footerSignupLayout({
    subscribed,
    accountsEnabled: featureFlags.userAccounts,
    // While auth loads, keep the account slot (it renders no button yet) so a
    // signed-out visitor's band doesn't jump from one column to two.
    signedIn: !loading && isAuthenticated,
  });

  return (
    <div className="mb-8 pb-8 border-b border-white/5 text-center">
      {layout.confirmation && (
        <p className={`text-sm text-status-open ${layout.boxes.length ? 'mb-4' : ''}`}>
          <svg className="inline-block w-4 h-4 mr-1.5 -mt-0.5 align-middle" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
          </svg>
          {EMAIL_LIST_COPY.joined(market)}
        </p>
      )}
      {layout.boxes.length > 0 && (
        <div
          className={
            layout.boxes.length === 2
              ? 'max-w-3xl mx-auto grid grid-cols-1 gap-2 md:grid-cols-2 md:gap-10'
              : 'max-w-md mx-auto'
          }
        >
          {layout.boxes.includes('email') && (
            // One stable wrapper, so the form is not remounted when pending ends.
            <div className={layout.pending ? 'invisible' : undefined} aria-hidden={layout.pending || undefined}>
              <FooterEmailCapture />
            </div>
          )}
          {layout.boxes.includes('account') && <FooterAccountBox />}
        </div>
      )}
    </div>
  );
}
