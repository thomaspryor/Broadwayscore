import type { ReactNode } from 'react';
import type { Metadata } from 'next';
import type { ComputedShow } from '@/lib/data-core';
import { buildNewThisWeek } from '@/lib/new-this-week-data';
import { serializeShowForClient } from '@/lib/serialize-show';
import { displaysCriticScore } from '@/lib/critic-score-display';
import { generateBreadcrumbSchema, generateItemListSchema, BASE_URL } from '@/lib/seo';
import Breadcrumb from '@/components/Breadcrumb';
import { ShowListCard, DateTile } from '@/components/show-cards';
import { jsonLdHtml } from '@/lib/json-ld';

// "New This Week" (BRO-9645). Static route like /browse/whats-playing, so it is
// not a BROWSE_PAGES entry. New York only (Broadway + Off-Broadway), the same
// market the What's Playing page covers. London is left out on purpose: the
// "New on the site" rule needs a first-listed date and 587 of 1,656 West End
// shows have none, so the same rules would not hold there. The week window and
// every section rule live in src/lib/new-this-week.js.

const TITLE = 'New This Week on Broadway and Off-Broadway';
const DESCRIPTION = 'New critic scores, opening nights, newly listed shows and runs about to end on Broadway and Off-Broadway over the past seven days.';
const URL = `${BASE_URL}/browse/new-this-week`;

function longDay(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
}

export function generateMetadata(): Metadata {
  const { total } = buildNewThisWeek();
  return {
    title: TITLE,
    description: DESCRIPTION,
    alternates: { canonical: URL },
    // A week with nothing to list would be a thin page.
    robots: total === 0 ? { index: false, follow: true } : undefined,
    openGraph: { title: TITLE, description: DESCRIPTION, url: URL, type: 'website', images: [{ url: `${BASE_URL}/og/home.png`, width: 1200, height: 630, alt: TITLE }] },
    twitter: { card: 'summary_large_image', title: TITLE, description: DESCRIPTION },
  };
}

export default function NewThisWeekPage() {
  const { today, sel, sections, total } = buildNewThisWeek();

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

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: 'Lists', url: `${BASE_URL}/lists` },
    { name: 'New This Week', url: URL },
  ]);
  const itemListSchema = generateItemListSchema(
    sections.flatMap(s => s.shows).map(show => ({
      name: show.title,
      url: `${BASE_URL}/show/${show.slug}`,
      image: show.images?.hero,
      score: show.criticScore?.score != null && displaysCriticScore(show) ? Math.round(show.criticScore.score) : undefined,
      reviewCount: show.criticScore?.reviewCount,
      venue: show.venue,
      theaterAddress: show.theaterAddress,
      startDate: show.openingDate,
      endDate: show.closingDate,
    })),
    TITLE,
  );

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(breadcrumbSchema) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(itemListSchema) }} />
      <div className="max-w-2xl mx-auto px-4 sm:px-6 pt-4 pb-8 sm:py-8">
        <Breadcrumb className="mb-3 sm:mb-6" items={[{ label: 'Home', href: '/' }, { label: 'New This Week' }]} />
        <h1 className="text-3xl sm:text-4xl leading-tight sm:leading-tight font-bold text-white mb-3">New This Week</h1>

        {sections.map((section, i) => (
          <section key={section.label}>
            <h2 data-testid="new-this-week-heading" className={`text-xs font-semibold uppercase tracking-wider text-fg-muted mb-2 ${i > 0 ? 'mt-6' : ''}`}>
              {section.label}
            </h2>
            <div className="space-y-3">{section.shows.map(show => card(show, section.dateTile))}</div>
          </section>
        ))}

        <p className="mt-8 text-gray-300 leading-relaxed">
          What changed in New York theater over the past seven days: shows that got their first critic score, opening
          nights, newly listed shows and the Broadway and Off-Broadway runs about to end.
        </p>
        <p className="text-fg-muted text-sm mt-3">
          {longDay(sel.weekStart)} to {longDay(today)} | {total} {total === 1 ? 'show' : 'shows'} | Closing dates through {longDay(sel.closingEnd)}
        </p>
      </div>
    </>
  );
}
