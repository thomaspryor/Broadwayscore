import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getActorBySlug, getAllActorSlugs, getAllActorProfiles } from '@/lib/data-actors';
import { getPersonTonyStats, getShowTonyMap } from '@/lib/data-tony-noms';
import { generateBreadcrumbSchema, generateActorPersonSchema, generateActorFAQSchema, BASE_URL } from '@/lib/seo';
import { isThinActor } from '@/lib/actor-indexability';
import ActorDetailClient from './ActorDetailClient';
import { jsonLdHtml } from '@/lib/json-ld';

export const revalidate = 43200;

export function generateStaticParams() {
  return []; // On-demand via ISR — saves ~21,000 pages of build time
}

export async function generateMetadata(props: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const params = await props.params;
  const profile = getActorBySlug(params.slug);
  if (!profile) return {};

  const title = `${profile.name}: Broadway Actor`;
  const description = `${profile.name} has appeared in ${profile.showCount} Broadway show${profile.showCount !== 1 ? 's' : ''}${profile.avgScore !== null ? ` with an avg critic score of ${profile.avgScore}` : ''}. See all Broadway credits and scores.`;

  return {
    title,
    description,
    alternates: { canonical: `${BASE_URL}/cast/${profile.slug}` },
    // Single-credit, unscored pages read as soft 404s / near-duplicates (BRO-5399)
    ...(isThinActor(profile) ? { robots: { index: false, follow: true } } : {}),
    openGraph: {
      title,
      description,
      url: `${BASE_URL}/cast/${profile.slug}`,
      images: [{ url: `${BASE_URL}/og/home.png`, width: 1200, height: 630 }],
    },
    twitter: { card: 'summary' },
  };
}

export default async function ActorDetailPage(props: { params: Promise<{ slug: string }> }) {
  const params = await props.params;
  const profile = getActorBySlug(params.slug);
  if (!profile) notFound();

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: 'Cast', url: `${BASE_URL}/cast` },
    { name: profile.name, url: `${BASE_URL}/cast/${profile.slug}` },
  ]);

  const personSchema = generateActorPersonSchema(profile);
  const faqSchema = generateActorFAQSchema(profile);

  const allProfiles = getAllActorProfiles();
  const rank = allProfiles.findIndex(p => p.slug === profile.slug) + 1;

  // Highest-rated rank: position among actors with avgScore and 3+ credits, sorted desc
  // Filtering to 3+ credits prevents single-show actors from skewing the ranking
  const scoredProfiles = allProfiles.filter(p => p.avgScore !== null && p.scoredShowCount >= 3);
  scoredProfiles.sort((a, b) => (b.avgScore ?? 0) - (a.avgScore ?? 0));
  const highestRatedRank = (profile.avgScore !== null && profile.scoredShowCount >= 3)
    ? scoredProfiles.findIndex(p => p.slug === profile.slug) + 1
    : 0;

  return (
    <div className="min-h-screen bg-surface">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdHtml([breadcrumbSchema, personSchema, faqSchema]) }}
      />
      <ActorDetailClient
        profile={profile}
        rank={rank}
        highestRatedRank={highestRatedRank}
        tonyStats={getPersonTonyStats(profile.ibdbPersonId)}
        tonyByShow={getShowTonyMap(profile.ibdbPersonId)}
      />
    </div>
  );
}
