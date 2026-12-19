import Link from 'next/link';
import type { Metadata } from 'next';
import { generateBreadcrumbSchema, BASE_URL } from '@/lib/seo';
import Breadcrumb from '@/components/Breadcrumb';
import HowThisWorks from '@/components/HowThisWorks';
import WhatsPlayingClient from '@/components/WhatsPlayingClient';
import { getWhatsPlayingData } from '@/lib/whats-playing-data';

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
  const { shows, indexes, runningNow } = getWhatsPlayingData();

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
