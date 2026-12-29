// Client-safe types + helpers for diary-only shows — no Node fs/path imports
// here so DiaryShowClient.tsx (a client component) can import from this file.
// The actual file read lives in diary-show.ts (server-only).

import { getMarketLabel } from './market-utils';
import { isUkTourDiaryRow } from './diary-tour';

export { isUkTourDiaryRow, withoutTourTown } from './diary-tour';

export interface DiaryShowDetail {
  id: string;
  title: string;
  slug: string;
  venue: string;
  city: string | null;
  country: string | null;
  category: string | null;
  openingDate: string | null;
  posterUrl: string | null;
  /** Slug of the show page for this same production, when we have one (BRO-10189). The client sends the
   *  reader there, unless their own entry is still here. */
  pageSlug?: string | null;
}

const MARKET_LABELS: Record<string, string> = {
  'us-regional': 'Regional (US)',
  'uk-regional': 'Regional (UK)',
  international: 'International',
  other: 'Other',
};

/** Categories the main site names itself; the rest above exist only in diaries. */
const OUR_MARKETS = new Set(['broadway', 'off-broadway', 'west-end', 'off-west-end', 'regional', 'tour']);

/** `venue` tells a UK tour from a US tryout: both are stored as `regional`. */
export function marketLabel(category: string | null, venue?: string | null): string {
  if (category === 'own') return '';
  if (!category) return 'Regional';
  if (isUkTourDiaryRow(category, venue)) return 'UK Tour';
  if (MARKET_LABELS[category]) return MARKET_LABELS[category];
  return OUR_MARKETS.has(category) ? getMarketLabel(category, venue ?? undefined) : 'Regional';
}
