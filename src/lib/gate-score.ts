import type { ComputedShow } from '@/lib/engine';
import { scoreGateArg } from '@/config/scoring';
import { reviewsRemainingForScore } from '@/config/score-buckets';

/**
 * The show as a list may print it: below the site-wide minimum of reviews its score is blank,
 * so a table, its sort order and the card under it cannot disagree. (My Neighbour Totoro,
 * 4 of 5 reviews, read "TBD" in the rush table, ranked third, and "87" in its card: BRO-10235.)
 */
export function gateScore<S extends Pick<ComputedShow, 'id' | 'category' | 'criticScore'>>(show: S): S {
  const c = show.criticScore;
  if (!c || c.score == null) return show;
  const left = reviewsRemainingForScore(c.reviewCount ?? 0, show.category, (c.tier1Count ?? 0) + (c.tier2Count ?? 0), scoreGateArg(show));
  return left > 0 ? { ...show, criticScore: { ...c, score: null } } : show;
}
