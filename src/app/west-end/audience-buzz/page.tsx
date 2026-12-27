import Link from 'next/link';
import { Metadata } from 'next';
import { getWestEndShows } from '@/lib/data-core';
import { getAudienceBuzz, getAudienceBuzzLastUpdated, getTotalAudienceReviews, getAudienceGrade } from '@/lib/data-audience';
import { audienceBuzzRows, westEndBuzzShows, MIN_WE_AUDIENCE_REVIEWS } from '@/lib/audience-buzz-rows';
import { generateBreadcrumbSchema, marketAlternates, BASE_URL, WEST_END_OG_IMAGE } from '@/lib/seo';
import { AudienceScorecardList } from '@/components/AudienceScorecardList';
import { AudienceGradeTile } from '@/components/show-cards';
import { serializeShowForClient } from '@/lib/serialize-show';
import { featureFlags } from '@/config/feature-flags';
import { getSourcesForMarket, getSourceNames, SOURCE_DESCRIPTIONS } from '@/config/audience-sources';
import { jsonLdHtml } from '@/lib/json-ld';

const weSourceNames = getSourceNames('west-end');

export const metadata: Metadata = {
  title: {
    absolute: 'West End Audience Scorecard - What Real Theatregoers Think | West End Scorecard',
  },
  description: `AudienceGrade ratings for West End shows from ${weSourceNames}. See which shows audiences love based on verified reviews.`,
  alternates: marketAlternates('westEnd', '/audience-buzz'),
  openGraph: {
    images: [WEST_END_OG_IMAGE],
    title: 'West End Audience Scorecard - Real Audience Ratings',
    description: 'What do audiences really think? Combined AudienceGrade ratings from verified review platforms for every West End show.',
    url: `${BASE_URL}/west-end/audience-buzz`,
    type: 'article',
  },
};


// Display order of the grade groups; colors come from the shared AudienceGradeTile.
const gradeScale = ['A+', 'A', 'A-', 'B+', 'B', 'B-', 'C+', 'C', 'C-', 'D', 'F'];

export default function WestEndAudienceBuzzPage() {
  // West End only, Off-West End excluded (shared with the app feed, BRO-9116).
  const allShows = westEndBuzzShows(getWestEndShows());
  const lastUpdated = getAudienceBuzzLastUpdated();
  const marketSources = getSourcesForMarket('west-end');

  const showsWithBuzz = audienceBuzzRows(allShows, getAudienceBuzz, MIN_WE_AUDIENCE_REVIEWS);

  const byGrade = showsWithBuzz.reduce((acc, item) => {
    const grade = item.buzz ? getAudienceGrade(item.buzz.combinedScore).grade : 'Unknown';
    if (!acc[grade]) acc[grade] = [];
    acc[grade].push(item);
    return acc;
  }, {} as Record<string, typeof showsWithBuzz>);

  const totalReviews = showsWithBuzz.reduce((sum, item) => {
    if (!item.buzz) return sum;
    return sum + getTotalAudienceReviews(item.buzz, item.show);
  }, 0);

  // Card rows: the shared list card, slimmed to what it draws (BRO-9614).
  const scorecardRows = showsWithBuzz.map(({ show, buzz }) => {
    const { creativeTeamNames: _names, tags: _tags, ageRecommendation: _age, ticketLinks: _tickets, ...slim } = serializeShowForClient(show, { slim: true });
    return { show: slim, reviewCount: getTotalAudienceReviews(buzz, show) };
  });

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: 'West End', url: `${BASE_URL}/west-end` },
    { name: 'AudienceGrade', url: `${BASE_URL}/west-end/audience-buzz` },
  ]);

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdHtml([breadcrumbSchema]) }}
      />

      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-8 flex flex-col">
        <Link href="/west-end" className="order-first self-start inline-flex items-center gap-1.5 text-brand hover:text-brand-hover text-sm font-medium mb-4 transition-colors">
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
          </svg>
          West End Shows
        </Link>

        <h1 className="order-1 text-3xl sm:text-4xl font-bold text-white mb-4 sm:mb-0">West End Audience Scorecard</h1>
        {/* Intro copy stays in the HTML near the top; phones show it under the list (BRO-9603) */}
        <div className="order-3 sm:order-2 mt-8 sm:mt-0 mb-8">
          <p className="text-gray-400 sm:mt-2">
            What real theatregoers think. Combined AudienceGrade ratings from {marketSources.map(s => s.name).join(', ')}.
          </p>
          <p className="text-sm text-fg-muted mt-1">
            {showsWithBuzz.length} shows · {totalReviews.toLocaleString()}+ audience reviews · Updated {new Date(lastUpdated).toLocaleDateString('en-GB', { month: 'long', day: 'numeric', year: 'numeric' })}
          </p>
        </div>

        {/* How It Works */}
        <div className="order-4 card p-5 mb-8 bg-gradient-to-r from-red-500/5 to-emerald-500/5 border-white/10">
          <h2 className="font-bold text-white mb-2">How AudienceGrade Works</h2>
          <p className="text-sm text-gray-400 mb-3">
            We combine {marketSources.length} audience sources into a single AudienceGrade letter grade. Each source is weighted proportionally by its number of reviews: more reviews means more influence. No single source can exceed 80% of the total weight.
          </p>
          <div className="grid sm:grid-cols-2 lg:grid-cols-5 gap-4 text-sm text-gray-400">
            {marketSources.map(src => (
              <div key={src.key}>
                <h3 className="font-semibold text-white mb-1">{src.name}</h3>
                <p>{SOURCE_DESCRIPTIONS[src.key] || 'Audience reviews and ratings.'}</p>
              </div>
            ))}
          </div>
        </div>

        {/* Ranked list */}
        <section className="order-2 sm:order-3 mb-12">
          <h2 className="text-xl font-bold text-white mb-4">All Shows by AudienceGrade</h2>
          <AudienceScorecardList rows={scorecardRows} />
        </section>

        {/* By Grade Breakdown */}
        <section className="order-5 mb-12">
          <h2 className="text-xl font-bold text-white mb-4">Shows by Grade</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {gradeScale.map(grade => {
              const shows = byGrade[grade] || [];
              if (shows.length === 0) return null;
              return (
                <div key={grade} className="card p-4">
                  <div className="flex items-center gap-3 mb-3">
                    <AudienceGradeTile score={shows[0].buzz.combinedScore} size="xs" />
                    <span className="text-fg-muted text-sm">{shows.length} show{shows.length !== 1 ? 's' : ''}</span>
                  </div>
                  <ul className="space-y-1">
                    {shows.slice(0, 8).map(item => (
                      <li key={item.show.slug} className="text-sm">
                        <Link href={`/show/${item.show.slug}`} className="text-gray-300 hover:text-white transition-colors truncate">
                          {item.show.title}
                        </Link>
                      </li>
                    ))}
                    {shows.length > 8 && (
                      <li className="text-fg-muted text-xs">+{shows.length - 8} more</li>
                    )}
                  </ul>
                </div>
              );
            })}
          </div>
        </section>

        {/* Related Links */}
        <div className="order-6 mt-8 pt-6 border-t border-white/5">
          <h2 className="text-lg font-bold text-white mb-3">Related</h2>
          <div className="flex flex-wrap gap-3">
            <Link href="/west-end" className="text-brand hover:text-brand-hover transition-colors text-sm">
              All West End Shows →
            </Link>
            <Link href="/audience-buzz" className="text-brand hover:text-brand-hover transition-colors text-sm">
              Broadway Audience Scorecard →
            </Link>
            <Link href="/west-end/methodology" className="text-brand hover:text-brand-hover transition-colors text-sm">
              How Scoring Works →
            </Link>
          </div>
        </div>

        {/* Data Source Note */}
        <div className="order-7 text-sm text-fg-muted border-t border-white/5 pt-6 mt-6">
          <p>
            Audience data aggregated from {marketSources.map(s => s.name).join(', ')}.
            Sources weighted proportionally by review count (80% cap per source). Updated weekly.
          </p>
        </div>
      </div>
    </>
  );
}
