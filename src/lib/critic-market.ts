/**
 * Market label for a critic's page copy ("Broadway Critic at X", "reviewed 3
 * West End shows"). The template used to hardcode "Broadway", so London-only
 * critics read as Broadway critics (BRO-5970).
 */
const CATEGORY_LABEL: Record<string, string> = {
  'broadway': 'Broadway',
  'off-broadway': 'Off-Broadway',
  'west-end': 'West End',
  'off-west-end': 'West End',
};

/** Dominant market of a critic's reviews; 'Theater' when no review has a known category. */
export function criticMarketLabel(reviews: ReadonlyArray<{ showCategory?: string | null }>): string {
  const counts = new Map<string, number>();
  for (const r of reviews) {
    const label = CATEGORY_LABEL[r.showCategory || ''];
    if (label) counts.set(label, (counts.get(label) || 0) + 1);
  }
  let best = 'Theater';
  let bestCount = 0;
  let total = 0;
  for (const [label, n] of Array.from(counts.entries())) {
    total += n;
    if (n > bestCount) { best = label; bestCount = n; }
  }
  // Mixed-market critics (under 80% one market) get the neutral label.
  return total > 0 && bestCount / total >= 0.8 ? best : 'Theater';
}

/** "1 West End show" / "3 Broadway shows". */
export function showCountPhrase(count: number, market: string): string {
  const noun = `show${count === 1 ? '' : 's'}`;
  return market === 'Theater' ? `${count} ${noun}` : `${count} ${market} ${noun}`;
}

export type CriticMarketFilter = 'all' | 'broadway' | 'west-end' | 'off-west-end' | 'off-broadway';

type MarketReview = { showCategory?: string | null };

/** A market gets its own button on a critic page at this many reviews. */
const MARKET_FILTER_MIN = 3;
const MARKET_ORDER: ReadonlyArray<Exclude<CriticMarketFilter, 'all'>> = ['broadway', 'west-end', 'off-west-end', 'off-broadway'];

const marketOf = (r: MarketReview): string => r.showCategory || 'broadway';

/**
 * Market buttons for a critic's page (none unless two markets qualify), and the
 * view the page opens on. It always opens on every review: opening on one market
 * made the rest look missing from the page (BRO-10582).
 */
export function criticMarketFilters(reviews: ReadonlyArray<MarketReview>): {
  counts: Record<string, number>;
  markets: Array<Exclude<CriticMarketFilter, 'all'>>;
  initial: CriticMarketFilter;
} {
  const counts: Record<string, number> = {};
  for (const r of reviews) counts[marketOf(r)] = (counts[marketOf(r)] || 0) + 1;
  const markets = MARKET_ORDER.filter(m => (counts[m] || 0) >= MARKET_FILTER_MIN);
  return { counts, markets: markets.length >= 2 ? markets : [], initial: 'all' };
}

export function filterReviewsByMarket<T extends MarketReview>(reviews: T[], filter: CriticMarketFilter): T[] {
  return filter === 'all' ? reviews : reviews.filter(r => marketOf(r) === filter);
}
