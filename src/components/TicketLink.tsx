'use client';

import type { MouseEvent, ReactNode } from 'react';

import { affiliateLink, affiliateRel, trackTicketClick } from '@/lib/affiliate-utils';
import { ticketLinkClass } from '@/lib/ticket-link-class';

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

  const resolvedClassName = ticketLinkClass(className, isAffiliate, linkPosition);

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
