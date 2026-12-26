import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { generateBreadcrumbSchema, BASE_URL } from '@/lib/seo';
import Breadcrumb from '@/components/Breadcrumb';
import HowThisWorks from '@/components/HowThisWorks';
import WhatsPlayingClient from '@/components/WhatsPlayingClient';
import { getWhatsPlayingData, showsPlayingOnDays } from '@/lib/whats-playing-data';
import { WEEKDAYS, nextWeekday, addDays, playingOn, curtainLabel } from '@/lib/whats-playing';
import { jsonLdHtml } from '@/lib/json-ld';

// Day landing pages (BRO-9597): /browse/whats-playing/monday ... sunday and /tonight, for searches like
// "Broadway shows on Monday" and "Broadway shows tonight". Each renders the pick-a-date page preset to the
// next such day (read in the visitor's New York time after mount), plus a crawlable list built from the
// schedule: the shows that play that weekday over the next four weeks, with their curtain times.

export const dynamicParams = false;

const SLUGS = [...WEEKDAYS, 'tonight'] as const;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function generateStaticParams() {
  return SLUGS.map(day => ({ day }));
}

function copy(day: string) {
  if (day === 'tonight') {
    return {
      title: 'Broadway Shows Tonight: What\u2019s Playing and Curtain Times',
      description: 'Every Broadway and Off-Broadway show with a performance tonight, with curtain times, best reviewed first. Updates daily in New York time.',
      h1: 'Broadway shows tonight',
      intro: 'Every Broadway and Off-Broadway show with a performance tonight, best reviewed first.',
    };
  }
  const name = cap(day);
  const sunday = day === 'sunday', monday = day === 'monday';
  return {
    title: `Broadway Shows on ${name}: What\u2019s Playing and Curtain Times`,
    description: `Which Broadway and Off-Broadway shows play on ${name}, with curtain times${monday ? ' (many theaters are dark)' : sunday ? ' (most Sunday shows are matinees)' : ''}, best reviewed first.`,
    h1: `Broadway shows on ${name}`,
    intro: `Every Broadway and Off-Broadway show with a performance on the next ${name}, best reviewed first.${monday ? ' Monday is the usual dark day, so the list is shorter than other nights.' : sunday ? ' Most Sunday performances are matinees.' : ''}`,
  };
}

export async function generateMetadata(props: { params: Promise<{ day: string }> }): Promise<Metadata> {
  const { day } = await props.params;
  if (!(SLUGS as readonly string[]).includes(day)) return { title: 'Page Not Found' };
  const { title, description } = copy(day);
  const url = `${BASE_URL}/browse/whats-playing/${day}`;
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: { title, description, url, type: 'website', images: [{ url: `${BASE_URL}/og/home.png`, width: 1200, height: 630, alt: title }] },
    twitter: { card: 'summary_large_image', title, description },
  };
}

export default async function WhatsPlayingDayPage(props: { params: Promise<{ day: string }> }) {
  const { day } = await props.params;
  if (!(SLUGS as readonly string[]).includes(day)) notFound();

  const data = getWhatsPlayingData();
  const { shows, indexes } = data;
  const { h1, intro } = copy(day);
  const url = `${BASE_URL}/browse/whats-playing/${day}`;

  // The crawlable list: the next four of this weekday ("tonight": the evening performances in the next week).
  const isTonight = day === 'tonight';
  const first = isTonight ? data.buildDay : nextWeekday(data.buildDay, WEEKDAYS.indexOf(day as typeof WEEKDAYS[number]));
  const days = isTonight ? Array.from({ length: 7 }, (_, i) => addDays(first, i)) : Array.from({ length: 4 }, (_, i) => addDays(first, i * 7));
  const listed = showsPlayingOnDays(data, days, 'broadway', isTonight ? 'e' : 'any');
  // Curtain times from the first of those days that posts the show.
  const times = new Map<string, string>();
  for (const d of days) {
    for (const row of playingOn(indexes.broadway, d, isTonight ? 'e' : 'any').playing) {
      if (!times.has(row.id)) times.set(row.id, curtainLabel(row.m, row.e, isTonight ? 'e' : 'any'));
    }
  }

  const schema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: "What's Playing", url: `${BASE_URL}/browse/whats-playing` },
    { name: isTonight ? 'Tonight' : cap(day), url },
  ]);

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(schema) }} />
      <div className="max-w-2xl mx-auto px-4 sm:px-6 py-8 flex flex-col">
        <Breadcrumb className="mb-3 sm:mb-6" items={[{ label: 'Home', href: '/' }, { label: "What's Playing", href: '/browse/whats-playing' }, { label: isTonight ? 'Tonight' : cap(day) }]} />
        {/* Phones: title, then the picker and list, then this paragraph. From sm up: title, paragraph, picker, list. */}
        <h1 className="order-1 text-3xl sm:text-4xl leading-tight sm:leading-tight font-bold text-white mb-3 sm:mb-3">{h1}</h1>
        <p className="order-3 sm:order-2 mt-6 sm:mt-0 mb-0 sm:mb-6 text-gray-300 leading-relaxed">{intro}</p>
        <div className="order-2 sm:order-3">
          <WhatsPlayingClient shows={shows} indexes={indexes} preset={day} />
        </div>

        {listed.length > 0 && (
          <section className="order-4 mt-8">
            <h2 className="text-lg font-semibold text-white mb-3">{isTonight ? 'Broadway evening performances this week' : `Broadway shows that play on ${cap(day)}`}</h2>
            <ul className="space-y-1 text-sm text-gray-300">
              {listed.map(show => (
                <li key={show.id}>
                  <Link href={`/show/${show.slug}`} className="hover:text-white transition-colors">{show.title}</Link>
                  {times.get(show.id) && <span className="text-fg-muted">, {times.get(show.id)}</span>}
                </li>
              ))}
            </ul>
            <p className="mt-3 text-sm text-gray-400">
              <Link href="/browse/whats-playing" className="hover:text-white transition-colors">All days</Link>
            </p>
          </section>
        )}

        <HowThisWorks className="order-5 mt-8">
          <p>Which shows play on a day comes from the performances listed for sale, checked daily. Curtain times come from each show&rsquo;s posted weekly schedule, and a show without one reads Matinee or Evening instead. Dates further out may not be listed yet, and some Off-Broadway shows are not listed at all. Shows in previews count as playing. Shows are ordered by CriticScore, a weighted average of reviews from dozens of outlets.</p>
        </HowThisWorks>
      </div>
    </>
  );
}
