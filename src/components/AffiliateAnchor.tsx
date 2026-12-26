'use client';

import type { KeyboardEvent, MouseEvent, ReactNode, SyntheticEvent } from 'react';

import { buildAffiliateUrl, affiliateRel, type AffiliateTracking } from '@/lib/affiliate-utils';

interface AffiliateAnchorProps {
  /** Plain destination (the seller's own URL). This is what the page's HTML carries. */
  url: string;
  platform: string;
  pageType: string;
  /** A/B variant forwarded to Impact as subId2. */
  abVariant?: string;
  /** false when the URL is a fallback that must never be affiliate-wrapped. */
  wrap?: boolean;
  onTicketClick?: (e: MouseEvent<HTMLAnchorElement>, link: { href: string; isAffiliate: boolean }) => void;
  className?: string;
  children: ReactNode;
}

/**
 * The only way to render an affiliate ticket link as an <a>.
 *
 * The rendered href is the plain seller URL. The tracking URL is put on the
 * anchor at the moment a person interacts with it (press, touch, key, context
 * menu, drag, click), so left/middle click, "open in new tab", "copy link" and
 * keyboard activation all still carry our Impact tracking.
 *
 * Why (BRO-9845): crawlers running real browsers read hrefs off the page and
 * open them without ever clicking. rel="nofollow" does not stop them. With the
 * tracking URL in the href, most clicks Impact recorded were theirs, which
 * dilutes earnings per click and risks a compliance review.
 *
 * A click before React has hydrated goes to the seller untracked. That was
 * measured as rare enough to accept; the alternative is a second copy of the
 * URL builder in an inline script, which would drift from the first.
 * tests/unit/affiliate-anchor.test.mjs guards this.
 */
export default function AffiliateAnchor({
  url, platform, pageType, abVariant, wrap = true, onTicketClick, className, children,
}: AffiliateAnchorProps) {
  const isAffiliate = wrap && buildAffiliateUrl(url, platform, pageType).isAffiliate;

  // Read at interaction time, not mount: PostHog has loaded by then, and the
  // id always matches the one the ticket_click beacon sends.
  const trackedHref = () => {
    if (!isAffiliate) return url;
    const tracking: AffiliateTracking = { distinctId: window.posthog?.get_distinct_id?.(), abVariant };
    return buildAffiliateUrl(url, platform, pageType, tracking).url;
  };
  // No early return on isAffiliate: setting the same plain href is harmless.
  const arm = (e: SyntheticEvent<HTMLAnchorElement>) => { e.currentTarget.href = trackedHref(); };
  // Only the keys that open the link or its menu: tabbing past it is not a click.
  const armOnKey = (e: KeyboardEvent<HTMLAnchorElement>) => {
    if (e.key === 'Enter' || e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) arm(e);
  };

  return (
    <a
      href={url}
      target="_blank"
      rel={affiliateRel(isAffiliate)}
      data-affiliate-platform={isAffiliate ? platform : undefined}
      className={className}
      onPointerDown={arm}
      onMouseDown={arm}
      onTouchStart={arm}
      onKeyDown={armOnKey}
      onContextMenu={arm}
      onDragStart={arm}
      onClick={(e) => {
        // Assistive tech and scripts can fire click with no press before it.
        // The browser reads href after handlers run, so arming here still counts.
        arm(e);
        onTicketClick?.(e, { href: e.currentTarget.href, isAffiliate });
      }}
    >
      {children}
    </a>
  );
}
