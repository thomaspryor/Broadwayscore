/**
 * Which catalog production does an imported row mean? The website's import
 * matcher, kept out of ImportShows.tsx so it can be tested without a browser.
 * The iPhone app's twin is lib/show-match.ts; which RUN of a title wins is
 * decided by run-choice.ts, the same file in both.
 */
import { localToday } from '@/lib/date-utils';
import { chooseRun, endedLongBefore, inMarket, openedBy, hasPage, withoutSubtitle, withSubtitled, type RunCandidate, type RunHints } from '@/lib/run-choice';
import type { RawImportEntry } from '@/lib/show-import';

export interface CatalogShow {
  title: string;
  status?: string;
  venue?: string;
  category?: string;
  /** Opening/closing dates (YYYY-MM-DD). */
  od?: string;
  cd?: string;
  /** Diary-only (unscored) row, see mergeDiaryShows. */
  dy?: boolean;
  /** Audience ratings count (diary catalog). */
  rc?: number;
}

/** The part of a Fuse index this needs. */
export interface FuzzyIndex<T> {
  search(query: string, options: { limit: number }): { item: T; score?: number }[];
}

export interface CatalogMatch<T> {
  match: T | null;
  score: number;
  dateSuspect: boolean;
}

const toRun = (s: CatalogShow): RunCandidate => ({
  category: s.category, openingDate: s.od, closingDate: s.cd, closed: s.status === 'closed', diaryOnly: s.dy, ratingsCount: s.rc,
});

/** A "want to see" row's place in the list says nothing about when it was seen. */
export const hintsOf = (raw: Pick<RawImportEntry, 'date' | 'notAfter' | 'market' | 'productionYear' | 'kind'>): RunHints => {
  const planned = raw.kind === 'watchlist';
  return { dateSeen: raw.date, notAfter: planned ? null : raw.notAfter, market: raw.market, year: raw.productionYear, planned };
};

/** Downgrade a match whose production can't have been running when the user saw
 *  it: it falls below the 0.7 bar instead of silently writing the wrong show
 *  (History Boys logged in 2025 must not attach to the 2006 run, 2026-07-14).
 *  90-day grace covers previews and lingering post-closing dates; an open run is
 *  never demoted. One with no recorded end is, a year on, unless it is `sure`: the
 *  row names its theatre, or no other run has the title (Sleep No More ran for 13 years). */
const dateSanity = (candidate: CatalogShow, dateSeen: string | null | undefined, sure: boolean): number => {
  if (!dateSeen) return 1;
  const seen = Date.parse(dateSeen);
  if (Number.isNaN(seen)) return 1;
  const GRACE = 90 * 24 * 3600 * 1000;
  if (candidate.od && seen < Date.parse(candidate.od) - GRACE) return 0.4;
  if (candidate.cd && seen > Date.parse(candidate.cd) + GRACE) return 0.4;
  if (!sure && endedLongBefore(toRun(candidate), dateSeen)) return 0.4;
  return 1;
};

/** Normalize a title for comparison: fancy quotes/dashes → plain, & → and,
 *  accents folded, strip punctuation, collapse whitespace. Show Score renders
 *  titles with curly quotes and ampersands ('CATS: “The Jellicle Ball”',
 *  'Guys & Dolls'). Accents must fold BEFORE the [^a-z0-9]+ strip, or 'La
 *  Bohème' becomes 'la boh me'. Mirrors normalizeQuery in
 *  supabase/functions/mezzanine-search/classify.mjs, kept in sync manually. */
export const normTitle = (t: string): string =>
  t.toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019\u201a\u2032']/g, '')
    .replace(/[\u201c\u201d\u201e\u2033"]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim() || t.trim().toLowerCase(); // a Persian or Hebrew title is not every other one

// Leading 'the' stripped: 'The Metropolitan Opera' must match 'Metropolitan Opera House'.
const venueNorm = (v: string) => v.toLowerCase().replace(/theat(re|er)s?/gi, '').replace(/^the\s+/, '').trim();

/** Short normalized names must match exactly: 'The Duke' must not claim "Duke of York's". */
const sameVenue = (candidate: string | undefined, wanted: string): boolean => {
  if (!candidate) return false;
  const cand = venueNorm(candidate);
  return wanted.length < 5 || cand.length < 5 ? cand === wanted : cand.includes(wanted);
};

interface TitleIndex<T> { norms: string[]; byTitle: Map<string, T[]>; byCore: Map<string, T[]> }
const indexes = new WeakMap<object, TitleIndex<CatalogShow>>();
/** Titles as written, and the shows listed with a subtitle by their short title. Built once per catalog. */
function titleIndex<T extends CatalogShow>(shows: T[]): TitleIndex<T> {
  let index = indexes.get(shows);
  if (!index || index.norms.length !== shows.length) {
    index = { norms: [], byTitle: new Map(), byCore: new Map() };
    const add = (m: Map<string, CatalogShow[]>, key: string, s: CatalogShow) => {
      const bucket = m.get(key);
      if (bucket) bucket.push(s);
      else m.set(key, [s]);
    };
    for (const s of shows) {
      const full = normTitle(s.title);
      const core = normTitle(withoutSubtitle(s.title));
      index.norms.push(full);
      add(index.byTitle, full, s);
      if (core && core !== full) add(index.byCore, core, s);
    }
    indexes.set(shows, index);
  }
  return index as TitleIndex<T>;
}

/**
 * Every production a source's title could mean, for the "Find it" list: with a subtitle we have and the source
 * doesn't, or the reverse. Shows with a page come first, nearest the date seen ("Cats" has some 100 tour stops).
 */
export function productionsOfTitle<T extends CatalogShow & { id: string }>(shows: T[], name: string, dateSeen?: string | null): T[] {
  const { byTitle, byCore } = titleIndex(shows);
  const full = normTitle(name);
  const core = normTitle(withoutSubtitle(name));
  const all = [byTitle.get(full), byCore.get(full), core === full ? null : byTitle.get(core)].flatMap(l => l ?? []);
  const once = [...new Map(all.map(s => [s.id, s])).values()];
  const seen = Date.parse(dateSeen ?? '');
  const gap = (s: T) => (Number.isNaN(seen) ? 0 : daysOutside(s, seen));
  const page = (s: T) => hasPage({ diaryOnly: s.dy, closingDate: s.cd });
  return [...once.filter(page).sort((a, b) => gap(a) - gap(b)), ...once.filter(s => !page(s))];
}

/** How far `at` falls outside the run; unknown dates go last. */
function daysOutside(s: CatalogShow, at: number): number {
  const od = Date.parse(s.od ?? '');
  if (Number.isNaN(od)) return Number.MAX_SAFE_INTEGER;
  const cd = s.cd ? Date.parse(s.cd) : s.status === 'closed' ? od : Infinity;
  return Math.max(0, od - at, at - cd);
}

export function matchCatalogShow<T extends CatalogShow>(
  shows: T[], fuzzy: FuzzyIndex<T> | null, name: string, venue?: string, hints: RunHints = {},
): CatalogMatch<T> {
  if (!fuzzy) return { match: null, score: 0, dateSuspect: false };
  const nameNorm = normTitle(name);
  const withSanity = (match: T, raw: number, sure = false): CatalogMatch<T> => {
    // No date, but its place in the history says it was seen before this run began: not a match.
    if (!hints.dateSeen && hints.notAfter && !openedBy(toRun(match), hints.notAfter)) return { match, score: raw * 0.4, dateSuspect: false };
    const sane = dateSanity(match, hints.dateSeen, sure);
    return { match, score: raw * sane, dateSuspect: sane < 1 && raw > 0.7 };
  };
  // Same title, several productions (revivals, transfers): run-choice.ts decides
  // from the date, the printed market and year, and the row's place in the history.
  const pickRun = (candidates: T[]): T =>
    chooseRun(candidates.map(s => ({ ...toRun(s), show: s })), hints, localToday()).show;

  // Tier 1: exact normalized title. Tier 2: one title is a prefix of the other
  // ('Sweeney Todd' vs 'Sweeney Todd: The Demon Barber of Fleet Street').
  const { norms, byTitle, byCore } = titleIndex(shows);
  const withSubtitle = byCore.get(nameNorm) ?? [];
  let exactAll = byTitle.get(nameNorm) ?? [];
  let tierScore = 1;
  // "Sweeney Todd: The Demon Barber of Fleet Street (Broadway)" must reach the Broadway
  // run listed as "Sweeney Todd", not a regional one that prints the full title.
  const wrongMarket = !!hints.market && !exactAll.some(s => inMarket(toRun(s), hints.market!));
  if ((exactAll.length === 0 || wrongMarket) && nameNorm.length >= 8) {
    const byPrefix = shows.filter((_, i) => {
      const c = norms[i];
      if (c.length < 8) return false;
      return c.startsWith(nameNorm + ' ') || nameNorm.startsWith(c + ' ');
    });
    if (exactAll.length === 0 || byPrefix.some(s => inMarket(toRun(s), hints.market!))) {
      exactAll = byPrefix;
      tierScore = 0.85;
    }
  }
  const join = (asWritten: T[], subtitled: T[], atTheater = false): T[] => {
    const wrap = (list: T[]) => list.map(s => ({ ...toRun(s), show: s }));
    // The prefix tier may have them already.
    return withSubtitled(wrap(asWritten), wrap(subtitled.filter(s => !asWritten.includes(s))), hints, atTheater).map(r => r.show);
  };
  // The source may print a subtitle we leave out, too; only the theater makes that safe
  // ("Dracula: A Feminist Revenge Fantasy" isn't every Dracula).
  const core = normTitle(withoutSubtitle(name));
  const plain = venue && core !== nameNorm ? (byTitle.get(core) ?? []).filter(s => sameVenue(s.venue, venueNorm(venue))) : [];
  if (exactAll.length > 0 || withSubtitle.length > 0 || plain.length > 0) {
    if (venue) {
      const wanted = venueNorm(venue);
      const atVenue = (s: T) => sameVenue(s.venue, wanted);
      const venueMatches = join(exactAll.filter(atVenue), [...withSubtitle.filter(atVenue), ...plain], true);
      if (venueMatches.length > 0) return withSanity(pickRun(venueMatches), tierScore, true);
    }
    // No venue agreement: the date is the next-best way to tell same-title runs apart.
    const pool = join(exactAll, withSubtitle);
    return withSanity(pickRun(pool), venue ? tierScore * 0.95 : tierScore, !venue && pool.length === 1);
  }

  const results = fuzzy.search(name, { limit: 5 });
  if (results.length === 0) return { match: null, score: 0, dateSuspect: false };
  // A misspelled title still names one show: choose among ALL its runs, not the first Fuse listed.
  const runsOf = (title: string) => {
    return byTitle.get(normTitle(title)) ?? [];
  };

  // If venue provided, prefer matches with the same venue.
  if (venue) {
    const wanted = venueNorm(venue);
    const atVenue = (s: T) => wanted !== '' && sameVenue(s.venue, wanted);
    const hit = results.find(r => atVenue(r.item));
    if (hit) return withSanity(pickRun(runsOf(hit.item.title).filter(atVenue)), 1 - (hit.score || 0), true);
  }

  const best = results[0];
  const score = 1 - (best.score || 0);
  // Penalize titles that don't contain one another: "High Spirits" is not "Blithe Spirit".
  const matchL = normTitle(best.item.title);
  const contained = nameNorm.includes(matchL) || matchL.includes(nameNorm);
  const runs = runsOf(best.item.title);
  return withSanity(pickRun(runs), contained ? score : score * 0.6, !venue && runs.length === 1);
}
