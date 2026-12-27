/**
 * The app's Awards screen feed (BRO-9116 Round 2): public/data/awards/index.json.
 *
 * The /tony-awards hub as sections of collection rows: this season's contenders
 * per top category (nominees once they are announced), then recent winners per
 * category, plus links to the award pages the app keeps on the web (press
 * picks, the people leaderboard, Olivier Awards, award score). The builder
 * takes its data and row maker as inputs: the test reads no live data.
 */
import type { CollectionRow, RowShow } from './mobile-collections';

export const AWARDS_MOBILE_VERSION = 1;

export interface AwardsSection {
  id: string;
  title: string;
  sub: string | null;
  rows: CollectionRow[];
}

export interface AwardsLink { title: string; sub: string; path: string }

export interface AwardsMobile {
  v: number;
  generatedAt: string;
  path: '/tony-awards';
  season: { label: string; ceremonyYear: number; nominationsAnnounced: boolean };
  sections: AwardsSection[];
  links: AwardsLink[];
}

export type AwardsRowOf = (show: RowShow, note: string | null, index: number) => CollectionRow;

interface CategoryLike { key: string; title: string; shows: Array<{ slug: string }> }
interface WinnerLike { slug: string; season: string; category: string }

/** How many contenders and past winners each section shows. */
export const CONTENDERS_PER_CATEGORY = 8;
export const WINNERS_PER_CATEGORY = 10;

/** "2024-25" or "2025" → the ceremony year label the web uses ("2025"). */
export function ceremonyLabel(season: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(season);
  return m ? String(Number(m[1]) + 1) : season;
}

/** The web hub's category order. */
export const WINNER_ORDER = ['Best Musical', 'Best Play', 'Best Revival of a Musical', 'Best Revival of a Play'];

export const AWARDS_LINKS: AwardsLink[] = [
  { title: 'Full Tony predictions', sub: 'Every eligible show, ranked', path: '/tony-awards/predictions' },
  { title: 'Press picks', sub: 'Who the critics think will win', path: '/tony-awards/press-picks' },
  { title: 'Tony leaderboard', sub: 'The most-awarded people of all time', path: '/tony-awards/people' },
  { title: 'Olivier Awards', sub: "London's top theater prize", path: '/olivier-awards' },
  { title: 'Award Score', sub: 'Which shows the awards loved most', path: '/award-score' },
];

export function buildAwardsMobile(a: {
  generatedAt: string;
  season: AwardsMobile['season'];
  categories: CategoryLike[];
  winners: WinnerLike[];
  showOf: (slug: string) => RowShow | null;
  rowOf: AwardsRowOf;
}): AwardsMobile {
  let index = 0;
  const rows = <T extends { slug: string }>(list: T[], note: (x: T) => string | null): CollectionRow[] => {
    const out: CollectionRow[] = [];
    for (const x of list) {
      const show = a.showOf(x.slug);
      if (show) out.push(a.rowOf(show, note(x), index++));
    }
    return out;
  };
  const sections: AwardsSection[] = [];
  for (const c of a.categories) {
    sections.push({
      id: `contenders-${c.key}`,
      title: `${c.title}, ${a.season.ceremonyYear}`,
      sub: a.season.nominationsAnnounced ? 'The nominees, in our predicted order' : 'Contenders so far, in our predicted order',
      rows: rows(c.shows.slice(0, CONTENDERS_PER_CATEGORY), () => (a.season.nominationsAnnounced ? 'Nominee' : null)),
    });
  }
  const byCategory = new Map<string, WinnerLike[]>();
  for (const w of a.winners) {
    if (!byCategory.has(w.category)) byCategory.set(w.category, []);
    byCategory.get(w.category)!.push(w);
  }
  const order = (c: string) => { const i = WINNER_ORDER.indexOf(c); return i < 0 ? WINNER_ORDER.length : i; };
  for (const [category, list] of [...byCategory].sort((x, y) => order(x[0]) - order(y[0]))) {
    const recent = [...list].sort((x, y) => y.season.localeCompare(x.season)).slice(0, WINNERS_PER_CATEGORY);
    sections.push({
      id: `winners-${category.toLowerCase().replace(/[^a-z]+/g, '-')}`,
      title: `Recent ${category} winners`,
      sub: null,
      rows: rows(recent, (w) => `Won ${ceremonyLabel(w.season)}`),
    });
  }
  return {
    v: AWARDS_MOBILE_VERSION,
    generatedAt: a.generatedAt,
    path: '/tony-awards',
    season: a.season,
    sections: sections.filter((s) => s.rows.length > 0),
    links: AWARDS_LINKS,
  };
}
