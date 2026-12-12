/**
 * The app's people index screens (BRO-9116 Round 2): public/data/people-index/.
 *
 * index.json lists the five indexes; <kind>.json holds one index's rows
 * [slug, name, shows, avg critic score, now playing], most shows first. Slugs
 * are the ones the app's person files use (cast: actor slug, creative: the
 * unified creative slug), so a row opens the person screen the app already has.
 * Actors keep the web /cast page's default set (enough scored shows); the
 * app's own cast search finds everyone else. The builder takes its profiles as
 * input: the test reads no live data (live-data-lane).
 */

export const PEOPLE_INDEX_VERSION = 1;

export type PeopleIndexKind = 'cast' | 'director' | 'composer' | 'lyricist' | 'playwright';

/** [slug, name, showCount, avgScore (rounded) or null, openShowCount] */
export type PeopleIndexRow = [string, string, number, number | null, number];

export interface PeopleIndexFile {
  v: number;
  kind: PeopleIndexKind;
  title: string;
  /** Person screen the rows open: /cast/<slug> or /creative/<slug>. */
  person: 'cast' | 'creative';
  /** Web page with every name (the app's actors list is the default set only). */
  path: string;
  rows: PeopleIndexRow[];
}

export interface PeopleIndex {
  v: number;
  generatedAt: string;
  lists: Array<{ kind: PeopleIndexKind; title: string; count: number }>;
}

export interface PeopleProfileLike {
  name: string;
  slug: string;
  showCount: number;
  avgScore: number | null;
  openShowCount: number;
}

const META: Record<PeopleIndexKind, { title: string; path: string; person: 'cast' | 'creative' }> = {
  cast: { title: 'Actors', path: '/cast', person: 'cast' },
  director: { title: 'Directors', path: '/directors', person: 'creative' },
  composer: { title: 'Composers', path: '/composers', person: 'creative' },
  lyricist: { title: 'Lyricists', path: '/lyricists', person: 'creative' },
  playwright: { title: 'Playwrights', path: '/playwrights', person: 'creative' },
};

export const PEOPLE_INDEX_ORDER: PeopleIndexKind[] = ['cast', 'director', 'composer', 'lyricist', 'playwright'];

export function peopleIndexRows(profiles: PeopleProfileLike[], slugOf: (p: PeopleProfileLike) => string = (p) => p.slug): PeopleIndexRow[] {
  const seen = new Set<string>();
  const rows: PeopleIndexRow[] = [];
  for (const p of [...profiles].sort((a, b) => b.showCount - a.showCount || a.name.localeCompare(b.name))) {
    const slug = slugOf(p);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    rows.push([slug, p.name, p.showCount, p.avgScore == null ? null : Math.round(p.avgScore), p.openShowCount]);
  }
  return rows;
}

export function buildPeopleIndexMobile({ generatedAt, groups }: {
  generatedAt: string;
  groups: Array<{ kind: PeopleIndexKind; profiles: PeopleProfileLike[]; slugOf?: (p: PeopleProfileLike) => string }>;
}): { index: PeopleIndex; files: Map<string, PeopleIndexFile> } {
  const files = new Map<string, PeopleIndexFile>();
  for (const kind of PEOPLE_INDEX_ORDER) {
    const g = groups.find((x) => x.kind === kind);
    if (!g) continue;
    const rows = peopleIndexRows(g.profiles, g.slugOf);
    if (!rows.length) continue;
    files.set(kind, { v: PEOPLE_INDEX_VERSION, kind, ...META[kind], rows });
  }
  const lists = [...files.values()].map((f) => ({ kind: f.kind, title: f.title, count: f.rows.length }));
  return { index: { v: PEOPLE_INDEX_VERSION, generatedAt, lists }, files };
}
