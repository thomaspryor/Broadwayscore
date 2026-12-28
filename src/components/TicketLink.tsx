'use client';

import type { MouseEvent, ReactNode } from 'react';

import { affiliateLink, affiliateRel, trackTicketClick } from '@/lib/affiliate-utils';

declare global {
  interface Window {
    gtag?: (...args: unknown[]) => void;
    posthog?: { capture: (event: string, properties?: Record<string, unknown>) => void; flush?: () => void; get_distinct_id?: () => string; getFeatureFlag?: (key: string) => string | boolean | undefined };
  }
}

// Re-export affiliate helpers so existing consumers don't break
export { isAffiliateEnabled, isAffiliatePartner } from '@/lib/affiliate-utils';

// Re-export sorting utilities from shared module (not 'use client' — safe for SSR)
export { sortTicketLinks, type TicketLinkData } from '@/lib/ticket-utils';

// ─── Component ───────────────────────────────────────────

interface TicketLinkProps {
  showName: string;
  showId: string;
  showSlug?: string;
  showStatus?: string;
  showCategory?: string;
  showScore?: number | null;
  platform: string;
  url: string;
  pageType: 'show' | 'guide' | 'browse' | 'comparison' | 'showtimes';
  linkPosition?: number;
  totalLinks?: number;
  /** A/B test variant — tracked in analytics events */
  abVariant?: string;
  /** Which button on the page this is (analytics only), e.g. 'sticky_header' */
  placement?: string;
  className?: string;
  children: ReactNode;
}

export default function TicketLink({
  showName, showId, showSlug, showStatus, showCategory, showScore,
  platform, url, pageType,
  linkPosition = 0, totalLinks = 1,
  abVariant, placement,
  className, children,
}: TicketLinkProps) {
  const { isAffiliate, marker } = affiliateLink(url, platform, pageType);

  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (typeof window === 'undefined') return;

    // PostHog — send via sendBeacon for guaranteed delivery.
    // PostHog SDK batches capture() on a 30s timer. With target="_blank", the page
    // doesn't unload and the batch never flushes. sendBeacon fires immediately and
    // survives tab focus changes.
    trackTicketClick({
      showId, showName, platform, pageType, showStatus, isAffiliate,
      linkPosition, totalLinks, abVariant, placement,
    });

    if (typeof window.gtag !== 'function') return;
    const affiliateUrl = e.currentTarget.href; // armed by affiliate-arm.ts before this runs

    // Primary click event — enriched with full attribution context
    window.gtag('event', 'ticket_link_click', {
      show_name: showName,
      show_id: showId,
      show_slug: showSlug ?? '',
      show_status: showStatus ?? '',
      show_category: showCategory ?? '',
      show_score: showScore ?? null,
      platform,
      ticket_url: url,
      affiliate_url: affiliateUrl,
      is_affiliate: isAffiliate,
      page_type: pageType,
      link_position: linkPosition,
      total_links: totalLinks,
      placement: placement ?? null,
    });

    // Separate affiliate-specific event for easy GA4 filtering / conversion setup
    if (isAffiliate) {
      window.gtag('event', 'affiliate_click', {
        show_name: showName,
        show_id: showId,
        platform,
        affiliate_url: affiliateUrl,
        page_type: pageType,
        placement: placement ?? null,
      });
    }
  };

  // Primary CTA (position 0, affiliate) gets a filled gold button matching the iOS app.
  // Secondary affiliates get a subtle warm tint. Non-affiliates stay gray.
  const isPrimaryCta = isAffiliate && linkPosition === 0;
  const resolvedClassName = isPrimaryCta
    ? (className ?? '')
        .replace(/bg-surface-overlay/g, 'bg-accent-gold')
        .replace(/hover:bg-white\/10/g, 'hover:bg-accent-gold/80')
        .replace(/border-white\/10/g, 'border-accent-gold')
        .replace(/text-gray-300/g, 'text-gray-900')
        .replace(/hover:text-white/g, 'hover:text-gray-900')
        .replace(/py-1\.5/g, 'py-2.5')
        .replace(/px-3/g, 'px-5')
        .replace(/text-xs/g, 'text-sm')
        + ' font-bold shadow-sm shadow-accent-gold/20'
    : isAffiliate
    ? (className ?? '')
        .replace(/bg-surface-overlay/g, 'bg-accent-gold/10')
        .replace(/hover:bg-white\/10/g, 'hover:bg-accent-gold/20')
        .replace(/border-white\/10/g, 'border-accent-gold/20')
        .replace(/text-gray-300/g, 'text-accent-gold/70')
        .replace(/hover:text-white/g, 'hover:text-accent-gold')
    : className ?? '';

  if (showStatus === 'closed') return null;

  return (
    <a
      href={url}
      target="_blank"
      rel={affiliateRel(isAffiliate)}
      data-affiliate-platform={marker}
      data-affiliate-page={marker && pageType}
      data-affiliate-variant={marker && abVariant}
      className={resolvedClassName}
      onClick={handleClick}
    >
      {children}
    </a>
  );
}
