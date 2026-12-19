/**
 * Whether a show page should say outright that no critic reviews are coming.
 *
 * Owner decision 2026-10-14: one-off events (a single-night cabaret, a
 * festival of short pieces) kept showing "Awaiting reviews · 5 more for a
 * CriticScore" and "Archived critic reviews ... are being collected" forever.
 * Those promise a score that will never arrive, which a first-time visitor
 * reads as misleading.
 *
 * Deliberately narrow, so a show that can still be reviewed keeps the old
 * wording:
 *  - type 'special' (events, dance, concerts) or 'opera' (one-night galas);
 *    plays and musicals always get reviewed eventually or are
 *    archived-collection cases;
 *  - not Broadway: a Broadway special (e.g. La Bohème 2002) was reviewed and
 *    its archive may still be collected;
 *  - closed at least NO_REVIEWS_AFTER_DAYS ago: late reviews still land in
 *    the first weeks after a run ends;
 *  - zero reviews on file.
 * Also any closed Off-Off-Broadway production (BRO-9209, owner 2026-12-11): small
 * downtown runs are often never reviewed, and their pages are reachable from search.
 * Call it once on the server (page.tsx) and pass the result down: the page is
 * ISR-cached for a day, so a client-side `new Date()` could disagree with the
 * server HTML around the cutoff and flip the copy on hydration.
 */
import { SCORE_DISPLAY_YEAR_CUTOFF } from '@/config/scoring';

export const NO_REVIEWS_AFTER_DAYS = 30;

export interface ReviewExpectationShow {
  type?: string | null;
  status?: string | null;
  category?: string | null;
  closingDate?: string | null;
  offOffBroadway?: boolean;
  openingDate?: string | null;
}

export function noCriticReviewsExpected(
  show: ReviewExpectationShow,
  reviewCount: number,
  now: Date = new Date(),
): boolean {
  if (reviewCount > 0) return false;
  if (show.type !== 'special' && show.type !== 'opera' && !show.offOffBroadway) return false;
  // A pre-2005 run's reviews are hidden, not missing (shouldHideReviews): never claim none were found.
  if (show.openingDate && Number(String(show.openingDate).slice(0, 4)) < SCORE_DISPLAY_YEAR_CUTOFF) return false;
  if (show.status !== 'closed') return false;
  if (!show.category || show.category === 'broadway') return false;
  if (!show.closingDate) return false;
  // Date part only, so a value carrying a time still parses.
  const closed = Date.parse(`${String(show.closingDate).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(closed)) return false;
  return now.getTime() - closed >= NO_REVIEWS_AFTER_DAYS * 24 * 60 * 60 * 1000;
}
