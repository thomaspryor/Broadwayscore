'use client';

import { APP_STORE_URL } from '@/config/app-store';
import { trackPromoClick } from '@/lib/promo-tracking';

/** Apple's official "Download on the App Store" badge. `placement` names the
 *  surface for the promo_click event so taps can be compared (BRO-9578). */
export default function AppStoreBadge({ placement, height = 40, showId }: { placement: string; height?: number; showId?: string }) {
  return (
    <a
      href={APP_STORE_URL}
      target="_blank"
      rel="noopener noreferrer"
      onClick={() => trackPromoClick(placement, { destination: 'app_store', ...(showId ? { show_id: showId } : {}) })}
      className="inline-flex shrink-0"
      aria-label="Download Broadway Scorecard on the App Store"
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/images/app/app-store-badge.svg" alt="Download on the App Store" height={height} width={Math.round(height * 2.9914)} style={{ height, width: 'auto' }} />
    </a>
  );
}
