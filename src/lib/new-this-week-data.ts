// Data side of /browse/new-this-week (BRO-9645): the build-time lookup the page and
// the sitemap share, so the sitemap lists the page only when it has rows.
import { getAllShows, isBroadwayShow, isOffBroadwayShow } from '@/lib/data-core';
import type { ComputedShow } from '@/lib/data-core';
import { displaysCriticScore } from '@/lib/critic-score-display';
import { calendarDay } from '@/lib/upcoming-day-headings';
import { selectNewThisWeek, reviewDaysByShow } from '@/lib/new-this-week';
import reviewsData from '../../data/reviews.json';

export const NEW_THIS_WEEK_ZONE = 'America/New_York';

export type NewThisWeekSection = { label: string; shows: ComputedShow[]; dateTile?: boolean };

export function buildNewThisWeek(now: Date = new Date()) {
  const today = calendarDay(now, NEW_THIS_WEEK_ZONE) as string;
  const ny = getAllShows().filter(s => isBroadwayShow(s) || isOffBroadwayShow(s));
  // Same rule the Off-Broadway lists use: tiny rooms only once they have a score.
  const listed = ny.filter(s => !(s as { offOffBroadway?: boolean }).offOffBroadway || displaysCriticScore(s));
  const byId = new Map(listed.map(s => [s.id, s]));

  const facts = listed.map(s => ({
    id: s.id,
    status: s.status,
    openingDate: s.openingDate,
    closingDate: s.closingDate ?? null,
    discoveredAt: (s as { discoveredAt?: string }).discoveredAt ?? null,
    scored: displaysCriticScore(s),
    reviewCount: s.criticScore?.reviewCount ?? 0,
  }));
  const sel = selectNewThisWeek(facts, reviewDaysByShow(reviewsData.reviews as { showId: string; publishDate?: string | null }[]), today);
  const pick = (ids: string[]) => ids.map(id => byId.get(id)).filter((s): s is ComputedShow => !!s);

  const sections: NewThisWeekSection[] = [
    { label: 'New reviews in', shows: pick(sel.newReviews) },
    { label: 'Opened', shows: pick(sel.opened) },
    { label: 'New on the site', shows: pick(sel.added), dateTile: true },
    { label: 'Closing soon', shows: pick(sel.closing) },
  ].filter(s => s.shows.length > 0);
  return { today, sel, sections, total: sections.reduce((n, s) => n + s.shows.length, 0) };
}
