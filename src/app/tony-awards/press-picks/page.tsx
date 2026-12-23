import type { Metadata } from 'next';
import Link from 'next/link';
import { BASE_URL, generateBreadcrumbSchema, TONY_OG_IMAGE } from '@/lib/seo';
import { getTonySeasonWindowFor } from '@/lib/data-tony-predictions';
import { getNomineesByCategory } from '@/lib/data-tony-nominees';
import { PressPicksBoard, type BoardCategory, type BoardSource } from './PressPicksBoard';
import criticPicksData from '../../../../data/tony-critic-picks.json';
import { jsonLdHtml } from '@/lib/json-ld';

// Pin the page to the ceremony the picks data was actually collected for, NOT the
// current season. tony-critic-picks.json is a hand-curated snapshot stamped with its
// own _meta.ceremonyYear; reading getTonySeasonWindow() here meant that the moment the
// 2026-27 season began, the page titled itself "2027 Tony Awards — Critic Press Picks"
// and listed 2026-27 eligible shows while serving 2026 pick data — critics credited
// with predictions they never made. See tony-nominees-premature, 2026-08-11.
const PICKS_CEREMONY_YEAR = (criticPicksData as { _meta?: { ceremonyYear?: number } })._meta?.ceremonyYear ?? 2026;
const season = getTonySeasonWindowFor(PICKS_CEREMONY_YEAR);

interface PickSource { id: string; outlet: string; critic: string; shortName: string }
const SOURCES = (criticPicksData as { sources: PickSource[] }).sources;
const PICK_CATEGORIES = new Set(Object.keys((criticPicksData as { picks: Record<string, unknown> }).picks));

export const metadata: Metadata = {
  title: `${season.ceremonyYear} Tony Awards: Critic Press Picks`,
  description: `Who ${SOURCES.length} critics predict will win at the ${season.ceremonyYear} Tony Awards, category by category, plus a "should win" view. See where the press agrees and where it splits.`,
  alternates: { canonical: `${BASE_URL}/tony-awards/press-picks` },
  openGraph: {
    images: [TONY_OG_IMAGE],
    title: `${season.ceremonyYear} Tony Awards: Critic Press Picks`,
    description: `Every ${season.ceremonyYear} Tony category with the predicted winner from ${SOURCES.length} outlets. Toggle to "should win" to see critics' personal favorites.`,
    url: `${BASE_URL}/tony-awards/press-picks`,
    type: 'website',
  },
};

export default function TonyPressPicksPage() {
  const cats = getNomineesByCategory(season).filter(
    c => PICK_CATEGORIES.has(c.title) && c.shows.length > 0,
  );

  // Build a serializable board prop: per nominee, the outlet IDs for will + should.
  const categories: BoardCategory[] = cats.map(cat => ({
    key: cat.key,
    title: cat.title,
    nominees: cat.shows.map(s => ({
      key: s.slug + (s.nomineePersonName ?? ''),
      name: s.nomineePersonName ?? s.title,
      sub: s.nomineePersonName ? s.title : null,
      will: s.criticPicks ?? [],
      should: s.shouldPicks ?? [],
    })),
  }));

  const sources: BoardSource[] = SOURCES.map(s => ({ id: s.id, outlet: s.outlet, critic: s.critic }));

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: 'Tony Awards', url: `${BASE_URL}/tony-awards` },
    { name: 'Press Picks', url: `${BASE_URL}/tony-awards/press-picks` },
  ]);

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml(breadcrumbSchema) }} />
      <main className="min-h-screen bg-surface">
        <div className="max-w-3xl mx-auto px-4 py-8 sm:py-10">
          <header>
            <Link href="/tony-awards/nominees" className="text-xs text-fg-muted hover:text-brand transition-colors">
              ← Tony Nominations Center
            </Link>
            <h1 className="mt-2 text-2xl sm:text-3xl font-bold text-white">
              {season.ceremonyYear} Tony Awards: Critic Press Picks
            </h1>
            <PressPicksBoard categories={categories} sources={sources} />
          </header>

          <footer className="mt-8 text-center text-[11px] text-fg-muted">
            Broadway Scorecard · broadwayscorecard.com/tony-awards/press-picks
          </footer>
        </div>
      </main>
    </>
  );
}
