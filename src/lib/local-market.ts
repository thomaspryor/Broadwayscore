/**
 * Local (non-transfer) shows, e.g. Chicago productions from theatreinchicago.com
 * (BRO-6518). Stored as category/market 'regional' so score and review code is
 * shared, but withheld from every cross-market surface: homepage, the
 * Pre-Broadway shelf and browse page, Broadway/West End browse, search, related
 * shows of other markets and the iOS app feeds. They appear only on their own
 * show pages and the city hub (/tours/<city>).
 *
 * Derived from the city-hub registry (data/city-hubs.json, BRO-6833).
 * Mirror: scripts/lib/local-market.js (tests/unit/local-market.test.ts pins parity).
 */

import { ALL_HUB_CITIES } from './city-hub';

/** discoverySource values that mark a show as local-only even without the field. */
export const LOCAL_DISCOVERY_SOURCES: string[] = Object.values(ALL_HUB_CITIES).map(h => h.discoverySource);

export function isLocalOnlyShow(
  show: object | null | undefined,
): boolean {
  if (!show) return false;
  const { localOnly, discoverySource } = show as { localOnly?: boolean; discoverySource?: string };
  // BRO-10282: an explicit false wins. A Broadway-bound tryout found by a city feed (The Interestings) is not local.
  if (localOnly === false) return false;
  return localOnly === true || (!!discoverySource && LOCAL_DISCOVERY_SOURCES.includes(discoverySource));
}
