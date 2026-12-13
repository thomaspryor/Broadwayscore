'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import { usePostHogFlag } from '@/lib/hooks';
import { captureEvent } from '@/lib/posthog-events';
import { gaEvent } from '@/lib/analytics/ga-event';
import {
  ADSENSE_CLIENT,
  ADS_FLAG,
  ADS_FLAG_WAIT_MS,
  AD_LOAD_AHEAD_PX,
  isBelowScreen,
  AD_SLOTS,
  type AdRegion,
  type AdSlotName,
  decideAdRender,
  isAutomatedBrowser,
  loadAdSense,
  readAdRegion,
  wantsRestrictedProcessing,
} from '@/lib/ads';

declare global {
  interface Window {
    adsbygoogle?: unknown[];
  }
}

/**
 * One fixed-size, labeled AdSense unit (BRO-5893, sprint-plan-adsense.md
 * B-T5). Renders NOTHING (no box, no label) unless decideAdRender() says yes
 * AND the AdSense script actually loaded, so the no-ads group, members,
 * UK/EEA/CH visitors, automation and ad-blocker users never see an empty
 * "Advertisement" box. Placement is the caller's choice.
 */
export default function AdSlot({ slot }: { slot: AdSlotName }) {
  // Fresh gate state per page: client-side navigation to another show must
  // wait for its own scroll and below-screen check, not reuse the last one.
  const pathname = usePathname();
  return <AdSlotForPage key={pathname} slot={slot} pathname={pathname} />;
}

function AdSlotForPage({ slot, pathname }: { slot: AdSlotName; pathname: string }) {
  const config = AD_SLOTS[slot];
  const { loading: authLoading, isAuthenticated } = useAuth();

  // Browser-only signals; start as "no ads" so SSR and first paint match.
  const [env, setEnv] = useState<{ automated: boolean; region: AdRegion | undefined }>({
    automated: true,
    region: undefined,
  });
  useEffect(() => {
    setEnv({ automated: isAutomatedBrowser(), region: readAdRegion() });
  }, []);

  // Every gate except the flag. Only visitors who could see an ad read the
  // flag, so members, UK/EEA/CH and automation never join an experiment arm.
  const gates = {
    authLoading,
    isAuthenticated,
    automated: env.automated,
    region: env.region,
  };
  const exposable = decideAdRender({ ...gates, variant: 'ads' });
  const variant = usePostHogFlag(ADS_FLAG, exposable, ADS_FLAG_WAIT_MS);
  const eligible = decideAdRender({ ...gates, variant });

  const sentinelRef = useRef<HTMLDivElement>(null);
  const [scriptReady, setScriptReady] = useState(false);

  // Wait for the reader's first scroll before even watching the slot. On
  // shows without reviews the slot sits just below the fold, inside the
  // 400px margin, so without this the ad loaded with no interaction at all,
  // and data-center bots that open a page and leave (most of our non-human
  // traffic) would have loaded real ads, which AdSense treats as invalid.
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    if (!eligible || scrolled) return;
    if (window.scrollY > 0) {
      setScrolled(true);
      return;
    }
    const onScroll = () => setScrolled(true);
    window.addEventListener('scroll', onScroll, { passive: true, once: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [eligible, scrolled]);

  useEffect(() => {
    if (!eligible || !scrolled || scriptReady) return;
    const el = sentinelRef.current;
    if (!el) return;
    let cancelled = false;
    // Only ever insert the box while it is still below the screen, so the
    // reader never sees content jump. If the slot is already on screen (a
    // short page, or a fast scroll past it), skip the ad for this page view.
    const belowScreen = () => isBelowScreen(el.getBoundingClientRect().top, window.innerHeight);
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        io.disconnect();
        if (!belowScreen()) return;
        loadAdSense().then((ok) => {
          if (!cancelled && ok && belowScreen()) setScriptReady(true);
        });
      },
      // Start fetching the script well ahead (~1.5 phone screens) so it is
      // usually ready before the slot reaches the screen on slow connections.
      { rootMargin: `${AD_LOAD_AHEAD_PX}px` },
    );
    io.observe(el);
    return () => {
      cancelled = true;
      io.disconnect();
    };
  }, [eligible, scrolled, scriptReady]);

  if (!eligible) return null;
  if (!scriptReady) return <div ref={sentinelRef} aria-hidden="true" />;
  // Keyed on the path so client-side navigation gets a fresh unit.
  return <AdUnit key={pathname} slot={slot} client={ADSENSE_CLIENT} />;
}

const UNFILLED_TIMEOUT_MS = 8000;

function AdUnit({ slot, client }: { slot: AdSlotName; client: string }) {
  const { id, width, height } = AD_SLOTS[slot];
  const insRef = useRef<HTMLModElement>(null);
  const [unfilled, setUnfilled] = useState(false);
  // Read once on mount (AdUnit only renders client-side, after the script
  // loaded), so the attribute is on the <ins> before the push below.
  const [restricted] = useState(() =>
    wantsRestrictedProcessing((navigator as Navigator & { globalPrivacyControl?: unknown }).globalPrivacyControl),
  );

  useEffect(() => {
    const ins = insRef.current;
    if (!ins) return;
    // Push once per <ins>: StrictMode's dev re-run would otherwise throw
    // "already have ads" and hide a filled unit.
    if (!ins.dataset.bwscPushed) {
      ins.dataset.bwscPushed = '1';
      try {
        (window.adsbygoogle = window.adsbygoogle || []).push({});
      } catch {
        setUnfilled(true);
        return;
      }
    }
    // AdSense sets data-ad-status="filled" | "unfilled" on the <ins>.
    let reported = false;
    const check = () => {
      const status = ins.getAttribute('data-ad-status');
      if (status === 'unfilled') setUnfilled(true);
      if (status === 'filled' && !reported) {
        reported = true;
        captureEvent('ad_slot_rendered', { slot });
        gaEvent('ad_slot_rendered', { slot });
      }
    };
    const mo = new MutationObserver(check);
    mo.observe(ins, { attributes: true, attributeFilter: ['data-ad-status'] });
    check();
    // Ad blockers can swap in a stub script that loads fine but never sets a
    // status; collapse rather than leave an empty labeled box.
    const giveUp = window.setTimeout(() => {
      if (!ins.getAttribute('data-ad-status')) setUnfilled(true);
    }, UNFILLED_TIMEOUT_MS);
    return () => {
      mo.disconnect();
      window.clearTimeout(giveUp);
    };
  }, [slot]);

  if (unfilled) return null;

  return (
    <aside
      aria-label="Advertisement"
      className="card bg-surface-raised mx-auto mb-5 sm:mb-8 p-3 flex flex-col items-center"
      style={{ width: width + 24, maxWidth: '100%' }}
      data-testid="ad-slot"
    >
      <p className="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-2">Advertisement</p>
      <ins
        ref={insRef}
        className="adsbygoogle"
        style={{ display: 'inline-block', width, height, maxWidth: '100%' }}
        data-ad-client={client}
        data-ad-slot={id}
        {...(restricted ? { 'data-restrict-data-processing': '1' } : {})}
      />
    </aside>
  );
}
