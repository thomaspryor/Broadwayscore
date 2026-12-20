'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { APP_STORE_URL } from '@/config/app-store';
import { trackPromoClick } from '@/lib/promo-tracking';
import { shouldShowAppStrip, APP_STRIP_DISMISS_KEY } from '@/lib/app-strip-rules';

/** Slim, dismissible "on iPhone" strip (BRO-9578, option B). Rendered in flow
 *  (scrolls away with the page), phones only, and only where Apple's own smart banner does not
 *  already run: an iPhone in a non-Safari browser or an in-app browser. Mounts
 *  after hydration so server HTML is identical for everyone. */
export default function AppPromoStrip() {
  const pathname = usePathname();
  const [show, setShow] = useState(false);

  useEffect(() => {
    let dismissedAt: number | null = null;
    try {
      const raw = window.localStorage.getItem(APP_STRIP_DISMISS_KEY);
      dismissedAt = raw ? Number(raw) : null;
    } catch { /* private mode: treat as not dismissed this view */ }
    const standalone = (window.navigator as Navigator & { standalone?: boolean }).standalone === true
      || window.matchMedia?.('(display-mode: standalone)').matches;
    setShow(shouldShowAppStrip({
      userAgent: navigator.userAgent,
      standalone,
      dismissedAt,
      now: Date.now(),
      pathname,
    }));
  }, [pathname]);

  if (!show) return null;

  function dismiss() {
    try { window.localStorage.setItem(APP_STRIP_DISMISS_KEY, String(Date.now())); } catch { /* ignore */ }
    setShow(false);
  }

  return (
    <div role="region" aria-label="Get the iPhone app" className="flex items-center gap-2 bg-surface-overlay border-b border-white/10 pl-0 pr-3 py-1.5 md:hidden">
      <button type="button" onClick={dismiss} aria-label="Dismiss the iPhone app banner" className="flex h-11 w-11 shrink-0 items-center justify-center text-gray-400 hover:text-white">
        <span aria-hidden="true" className="text-lg leading-none">&times;</span>
      </button>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/images/app/app-icon-96.png" alt="" width={40} height={40} className="h-10 w-10 shrink-0 rounded-[10px]" />
      <div className="min-w-0 flex-1 leading-tight">
        <p className="truncate text-sm font-semibold text-white">Broadway Scorecard</p>
        <p className="truncate text-xs text-gray-400">Free iPhone app</p>
      </div>
      <a
        href={APP_STORE_URL}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => trackPromoClick('phone_strip', { destination: 'app_store' })}
        className="flex min-h-11 shrink-0 items-center"
      >
        <span className="rounded-full bg-gradient-cta px-4 py-1.5 text-sm font-bold text-white text-shadow-cta">Get the app</span>
      </a>
    </div>
  );
}
