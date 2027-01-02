'use client';

import { usePathname } from 'next/navigation';
import { createContext, createElement, useContext, type ReactNode } from 'react';
import type { EffectiveMarket } from '@/lib/show-market';
import { isOperaShowPath } from '@/lib/opera-show-ids';
import { comparisonMarket } from '../../scripts/lib/reader-wording';

export type MarketId = 'nyc' | 'west-end' | 'off-west-end' | 'off-broadway' | 'regional' | 'uk-regional' | 'au-regional' | 'tour';
// 'au-regional' is navigation-only (BRO-8411): the Australia menu row. Everywhere else an AU show is plain 'regional'.
export type ShowMarketOverrides = Readonly<Record<string, EffectiveMarket | 'au-regional'>>;
const ShowMarketContext = createContext<ShowMarketOverrides>({});

/** Server-provided venue exceptions, available on first render and navigation. */
export function ShowMarketProvider({ showMarkets, children }: { showMarkets: ShowMarketOverrides; children: ReactNode }) {
  return createElement(ShowMarketContext.Provider, { value: showMarkets }, children);
}

/**
 * Detects the current market from the URL pathname.
 * Handles both browse pages (/west-end, /off-west-end) and
 * show detail pages (/show/hamilton-west-end-2021).
 */
export function useCurrentMarket(distinguishUkRegional = false): MarketId {
  const pathname = usePathname();
  const showMarkets = useContext(ShowMarketContext);
  const market = getMarketFromPath(pathname, showMarkets);
  // Search, subscriptions and footer branding belong to the West End family;
  // the navigation pill can request the more specific UK Regional label.
  // The pill likewise distinguishes Australia; everything else sees an AU show as plain regional.
  if (!distinguishUkRegional && market === 'uk-regional') return 'west-end';
  if (!distinguishUkRegional && market === 'au-regional') return 'regional';
  return market;
}

export function getMarketFromPath(pathname: string, showMarkets: ShowMarketOverrides = {}): MarketId {
  // Direct market pages
  if (pathname.startsWith('/off-west-end')) return 'off-west-end';
  if (pathname.startsWith('/west-end')) return 'west-end';
  if (pathname.startsWith('/off-broadway')) return 'off-broadway';
  // WE-specific pages outside the /west-end/ prefix
  if (pathname.startsWith('/olivier-awards')) return 'west-end';
  // Best of the year by market (/best-of-2026/west-end) and the London critics' lists page (BRO-10525).
  const bestOf = pathname.match(/^\/best-of-\d{4}\/(west-end|off-broadway)(\/|$)/);
  if (bestOf) return bestOf[1] as MarketId;
  if (/^\/collections\/[^/]+-london\/?$/.test(pathname)) return 'west-end';

  // Pre-Broadway browse hub — the market dropdown's regional destination
  if (pathname.startsWith('/browse/pre-broadway-out-of-town-shows')) return 'regional';
  // Australian pilot hub (BRO-8389/BRO-8411): its own navigation market, so the menu marks
  // the Australia row (not Pre-Broadway). useCurrentMarket() maps it back to 'regional'.
  if (pathname.startsWith('/browse/australian-theatre')) return 'au-regional';
  if (pathname === '/browse/beyond-london' || pathname === '/browse/beyond-london/') return 'uk-regional';
  // Market lists under /browse ("best-off-west-end-plays", "upcoming-west-end-shows",
  // "london-comedy-dance-events") wear their own market's header, not Broadway's (BRO-9731).
  // Longer match first.
  if (pathname.startsWith('/browse/')) {
    if (pathname.includes('off-west-end')) return 'off-west-end';
    if (pathname.includes('west-end') || pathname.startsWith('/browse/london-')) return 'west-end';
    if (pathname.includes('off-broadway')) return 'off-broadway';
  }
  // National tours hub (BRO-4211)
  if (pathname.startsWith('/browse/broadway-national-tours')) return 'tour';

  // A comparison wears its two shows' market (BRO-10399): two London shows got the Broadway header.
  if (pathname.startsWith('/compare/')) {
    // Same greedy split as parseComparisonSlug: a slug may itself contain "-vs-".
    const pair = /^(.+)-vs-(.+?)\/?$/.exec(pathname.slice(9));
    // Opera keeps the default: MarketNav's opera rule only knows show pages (owner: opera is not West End).
    if (pair && !isOperaShowPath(`/show/${pair[1]}`) && !isOperaShowPath(`/show/${pair[2]}`)) {
      return comparisonMarket(getMarketFromPath(`/show/${pair[1]}`, showMarkets), getMarketFromPath(`/show/${pair[2]}`, showMarkets)) as MarketId;
    }
  }

  // Show detail pages: /show/{slug} where slug contains market suffix
  // Slugs may end with market (hamilton-west-end) or have year (hamilton-west-end-2021)
  if (pathname.startsWith('/show/')) {
    const slug = pathname.slice(6).replace(/\/$/, ''); // remove '/show/'
    // Venue-aware overrides come from the server's real show data. The slug
    // alone cannot distinguish UK productions from US regional tryouts.
    const market = showMarkets[slug];
    if (market) return market === 'broadway' ? 'nyc' : market === 'opera' ? 'off-broadway' : market;
    // Check off-west-end before west-end (longer match first)
    if (slug.includes('-off-west-end')) return 'off-west-end';
    if (slug.includes('-west-end')) return 'west-end';
    if (slug.includes('-off-broadway')) return 'off-broadway';
    if (slug.includes('-regional')) return 'regional';
    // Tour ids are "<title>-tour-<year>" (BRO-4211). Anchored so a title that
    // merely contains "tour" (the-apology-tour-off-broadway-2026) is unaffected.
    if (/-tour-\d{4}$/.test(slug)) return 'tour';
  }

  return 'nyc';
}

/** Returns true for west-end or off-west-end */
export function isLondonPath(pathname: string): boolean {
  const m = getMarketFromPath(pathname);
  return m === 'west-end' || m === 'off-west-end' || m === 'uk-regional';
}
