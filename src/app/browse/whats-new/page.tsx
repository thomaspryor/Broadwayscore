// MOCK-UP ONLY (BRO-9645). Not linked from anywhere, never landed.
// "New this week": one page a returning reader checks for what changed
// since last week. New York (Broadway + Off-Broadway) only.
import type { ReactNode } from 'react';
import { Metadata } from 'next';
import { getAllShows, isBroadwayShow, isOffBroadwayShow } from '@/lib/data-core';
import type { ComputedShow } from '@/lib/data-core';
import { serializeShowForClient } from '@/lib/serialize-show';
import { displaysCriticScore } from '@/lib/critic-score-display';
import { calendarDay } from '@/lib/upcoming-day-headings';
import Breadcrumb from '@/components/Breadcrumb';
import { ShowListCard, DateTile } from '@/components/show-cards';
import reviewsData from '../../../../data/reviews.json';

export const metadata: Metadata = {
  title: 'New This Week in New York Theater',
  robots: { index: false, follow: false },
};

const CAP = 5;
const ISO = /^\d{4}-\d{2}-\d{2}/;

function shift(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

function longDay(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
}

export default function WhatsNewPage() {
  const today = calendarDay(new Date(), 'America/New_York') as string;
  const weekAgo = shift(today, -7);
  const twoWeeksOut = shift(today, 14);

  const ny = getAllShows().filter(s => isBroadwayShow(s) || isOffBroadwayShow(s));
  // Same rule the Off-Broadway lists use: tiny rooms only once they have a score.
  const listed = ny.filter(s => !(s as { offOffBroadway?: boolean }).offOffBroadway || displaysCriticScore(s));

  const reviewDays = new Map<string, string[]>();
  for (const r of reviewsData.reviews as { showId: string; publishDate?: string | null }[]) {
    if (!r.publishDate || !ISO.test(r.publishDate)) continue;
    const list = reviewDays.get(r.showId) ?? [];
    list.push(r.publishDate.slice(0, 10));
    reviewDays.set(r.showId, list);
  }
  const reviewCount = (s: ComputedShow) => s.criticScore?.reviewCount ?? 0;
  const byWeight = (a: ComputedShow, b: ComputedShow) =>
    Number(displaysCriticScore(b)) - Number(displaysCriticScore(a)) || reviewCount(b) - reviewCount(a);

  // 1. Score first shown this week: a displayed score whose reviews mostly
  //    (median review date) landed in the last 7 days.
  const newlyScored = listed
    .filter(s => {
      if (!displaysCriticScore(s)) return false;
      const days = [...(reviewDays.get(s.id) ?? [])].sort();
      return days.length > 0 && days[Math.floor((days.length - 1) / 2)] >= weekAgo;
    })
    .sort((a, b) => reviewCount(b) - reviewCount(a))
    .slice(0, CAP);
  const scoredIds = new Set(newlyScored.map(s => s.id));

  // 2. Opening night in the last 7 days (not repeated from section 1).
  const opened = listed
    .filter(s => s.status === 'open' && !scoredIds.has(s.id) && s.openingDate >= weekAgo && s.openingDate <= today)
    .sort(byWeight)
    .slice(0, CAP)
    .sort((a, b) => b.openingDate.localeCompare(a.openingDate));

  // 3. Added to the site in the last 7 days.
  const added = ny
    .filter(s => {
      const at = (s as { discoveredAt?: string }).discoveredAt;
      return !!at && at.slice(0, 10) >= weekAgo && s.status !== 'closed';
    })
    .sort((a, b) => (a.openingDate || '9').localeCompare(b.openingDate || '9'))
    .slice(0, CAP);

  // 4. Closing in the next 14 days: the five most-reviewed, soonest first.
  const closing = listed
    .filter(s => (s.status === 'open' || s.status === 'previews') && !!s.closingDate && s.closingDate >= today && s.closingDate <= twoWeeksOut)
    .sort(byWeight)
    .slice(0, CAP)
    .sort((a, b) => (a.closingDate as string).localeCompare(b.closingDate as string));

  const sections: { label: string; shows: ComputedShow[]; dateTile?: boolean }[] = [
    { label: 'New reviews in', shows: newlyScored },
    { label: 'Opened', shows: opened },
    { label: 'New on the site', shows: added, dateTile: true },
    { label: 'Closing soon', shows: closing },
  ].filter(s => s.shows.length > 0);

  let cardIndex = 0;
  const card = (show: ComputedShow, dateTile?: boolean): ReactNode => {
    const { creativeTeam: _ct, tags: _tags, ageRecommendation: _age, subtitle: _sub, subtitleColor: _subc, ...slim } = serializeShowForClient(show);
    const index = cardIndex++;
    return (
      <ShowListCard
        key={show.id}
        show={slim}
        index={index}
        priorityFirstImage
        variant="compact"
        scoreMode="critics"
        isMixedStatus
        showReviewCount
        showTicketLink
        openingDayInHeading={dateTile}
        scoreSlot={dateTile ? <DateTile show={slim} today={today} /> : undefined}
      />
    );
  };

  return (
    <div className="max-w-2xl mx-auto px-4 sm:px-6 pt-4 pb-8 sm:py-8">
      <Breadcrumb className="mb-3 sm:mb-6" items={[{ label: 'Home', href: '/' }, { label: 'New This Week' }]} />
      <h1 className="text-3xl sm:text-4xl leading-tight sm:leading-tight font-bold text-white mb-3">New This Week</h1>

      {sections.map((section, i) => (
        <section key={section.label}>
          <h2 className={`text-xs font-semibold uppercase tracking-wider text-fg-muted mb-2 ${i > 0 ? 'mt-6' : ''}`}>
            {section.label}
          </h2>
          <div className="space-y-3">{section.shows.map(show => card(show, section.dateTile))}</div>
        </section>
      ))}

      <p className="mt-8 text-gray-300 leading-relaxed">
        What changed in New York theater over the past seven days: shows that got their first critic score, opening
        nights and the Broadway and Off-Broadway runs about to end.
      </p>
      <p className="text-fg-muted text-sm mt-3">
        {longDay(weekAgo)} to {longDay(today)} | {sections.reduce((n, s) => n + s.shows.length, 0)} shows | Closing dates through {longDay(twoWeeksOut)}
      </p>
    </div>
  );
}
