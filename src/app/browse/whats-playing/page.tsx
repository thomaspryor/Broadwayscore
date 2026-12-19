import Link from 'next/link';
import type { Metadata } from 'next';
import { getBroadwayShows, getOffBroadwayShows } from '@/lib/data-core';
import { getShowSchedule, getShowShowtimeIds } from '@/lib/data-showtimes';
import { serializeShowForClient } from '@/lib/serialize-show';
import { displaysCriticScore } from '@/lib/critic-score-display';
import { generateBreadcrumbSchema, BASE_URL } from '@/lib/seo';
import { buildIndex, addDays } from '@/lib/whats-playing';
import Breadcrumb from '@/components/Breadcrumb';
import HowThisWorks from '@/components/HowThisWorks';
import WhatsPlayingClient from '@/components/WhatsPlayingClient';
import type { BrowseShow } from '@/components/BrowseListClient';

// Pick-a-date page (BRO-9584). Static route, so it is not a BROWSE_PAGES entry:
// the list depends on a date the visitor picks in the browser (New York time),
// and the build only supplies the compact per-day index (src/lib/whats-playing.js).

const TITLE = "What's Playing on Broadway and Off-Broadway by Date";
const DESCRIPTION = 'Pick a date and see every Broadway and Off-Broadway show with a performance that day, with curtain times, best reviewed first.';
const URL = `${BASE_URL}/browse/whats-playing`;

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: URL },
  openGraph: { title: TITLE, description: DESCRIPTION, url: URL, type: 'website', images: [{ url: `${BASE_URL}/og/home.png`, width: 1200, height: 630, alt: TITLE }] },
  twitter: { card: 'summary_large_image', title: TITLE, description: DESCRIPTION },
};

export default function WhatsPlayingPage() {
  const running = [...getBroadwayShows(), ...getOffBroadwayShows()]
    // An Off-Off-Broadway show is listed only once it has a critic score, like the browse pages (BRO-9209).
    // Upcoming shows count once their first preview date is known: a picked date after it lists them.
    .filter(s => (s.status === 'open' || s.status === 'previews' || (s.status === 'upcoming' && !!(s.previewsStartDate || s.openingDate))) && (!s.offOffBroadway || displaysCriticScore(s)))
    .sort((a, b) => (b.criticScore?.score ?? -1) - (a.criticScore?.score ?? -1));

  const shows: BrowseShow[] = running.map(show => {
    const { creativeTeam: _ct, tags: _tags, ageRecommendation: _age, subtitle: _sub, subtitleColor: _subc, ...slim } = serializeShowForClient(show);
    return slim;
  });

  // Starts a day before the UTC build date so a New York evening build still covers today.
  const buildDay = new Date().toISOString().slice(0, 10);
  // One index per market: a day is "posted" for Broadway whatever Off-Broadway has posted (and the reverse).
  const indexFor = (market: 'broadway' | 'off-broadway') => buildIndex(
    running
      .filter(s => (s.category ?? 'broadway') === market)
      .map(s => ({ id: s.id, status: s.status, previewsStartDate: s.previewsStartDate, openingDate: s.openingDate, closingDate: s.closingDate })),
    getShowSchedule,
    addDays(buildDay, -1),
    id => getShowShowtimeIds(id)?.showtimes,
  );
  const indexes = { broadway: indexFor('broadway'), 'off-broadway': indexFor('off-broadway') };
  const runningNow = shows.filter(s => s.status === 'open' || s.status === 'previews');

  const schema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: 'Lists', url: `${BASE_URL}/lists` },
    { name: "What's Playing", url: URL },
  ]);

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(schema) }} />
      <div className="max-w-2xl mx-auto px-4 sm:px-6 py-8">
        <Breadcrumb items={[{ label: 'Home', href: '/' }, { label: "What's Playing" }]} />
        <div className="mb-6">
          <h1 className="text-3xl sm:text-4xl leading-tight sm:leading-tight font-bold text-white mb-3">What&rsquo;s playing on Broadway</h1>
          <p className="text-gray-300 leading-relaxed">Pick a day. Every Broadway and Off-Broadway show with a performance that day, best reviewed first.</p>
        </div>

        <WhatsPlayingClient shows={shows} indexes={indexes} />

        {/* Crawlable list that does not depend on the picked date. */}
        <details className="mt-6 card p-4">
          <summary className="cursor-pointer text-sm font-medium text-gray-300">Plain list of all {runningNow.length} running shows</summary>
          <ul className="mt-3 columns-1 sm:columns-2 gap-6 text-sm text-gray-400">
            {runningNow.map(show => (
              <li key={show.id} className="truncate">
                <Link href={`/show/${show.slug}`} className="hover:text-white transition-colors">{show.title}</Link>
              </li>
            ))}
          </ul>
        </details>

        <HowThisWorks className="mt-8">
          <p>Which shows play on a day comes from the performances listed for sale, checked daily. Curtain times come from each show&rsquo;s posted weekly schedule, and a show without one reads Matinee or Evening instead. Dates further out may not be listed yet, and some Off-Broadway shows are not listed at all. Shows in previews count as playing. Shows are ordered by CriticScore, a weighted average of reviews from dozens of outlets.</p>
        </HowThisWorks>
      </div>
    </>
  );
}
