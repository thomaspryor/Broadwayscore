'use client';

import Script from 'next/script';
import { useEffect, useState } from 'react';
import { onFirstInteraction } from '@/lib/analytics/first-interaction';

/**
 * Google Analytics' gtag.js, loaded on the visitor's first tap, click, key or
 * scroll (BRO-9255, owner's choice 2026-12-12). Loading it right after page
 * load cost phones ~300-450 ms of blocked main thread. The inline gtag()
 * stub (gaInitScript in AnalyticsWrapper) still runs at load, so events fired
 * earlier queue and send once this arrives. Visits with no interaction are
 * not sent to GA; PostHog still records them.
 */
export default function GaLibraryOnInteraction({ measurementId }: { measurementId: string }) {
  const [wanted, setWanted] = useState(false);
  useEffect(() => onFirstInteraction(() => setWanted(true)), []);
  if (!wanted) return null;
  return <Script src={`https://www.googletagmanager.com/gtag/js?id=${measurementId}`} strategy="afterInteractive" />;
}
