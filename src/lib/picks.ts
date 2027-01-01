/**
 * Picked for you (BRO-10298): well-reviewed shows running in a city that the
 * person has not seen, best reviewed first, saying which share something with a show they loved.
 * Pure: no clock, no storage, no network, so the page, the home row and
 * tests/unit/picks.test.ts share it and the iPhone app mirrors it. It runs on
 * the reader's own device; their ratings are never sent anywhere for this.
 *
 * Order is critics and audiences together. A backtest on readers' ratings
 * (Dec 2026) found no personal ordering that beat it, so there is no "match"
 * number: a loved show explains a pick, it does not score it. Listing every
 * explained show first hid favorites (Jan 2027: 42% of hidden ones in the first
 * six, against 56% in review order), so an explanation lifts a show a little.
 */
import { addDays } from './add-days';

export type PickCity = 'new-york' | 'london';

export const PICK_CITIES: readonly { value: PickCity; label: string }[] = [
  { value: 'new-york', label: 'New York' },
  { value: 'london', label: 'London' },
];

/** Four stars or more counts as loved. */
export const LOVED_FROM = 4;
/** One loved show explains at most this many picks, so the list stays varied. */
export const MAX_PER_LOVED = 2;
/** Places a pick moves up for sharing something with a loved show; the half settles ties its way. */
const LINK_LIFT = 2.5;
/** A show that closes sooner than this many days from today is too late to suggest. */
export const MIN_DAYS_LEFT = 3;
/** The home page row needs this many shows, at least one of them matched, to be worth its space. */
export const MIN_HOME_PICKS = 3;
/** And shows at most this many. */
const HOME_ROW = 8;

/** One running show in a city file, which lists them best first. */
export interface PickShow {
  id: string;
  /** Other productions of the same title: having seen one of them counts. */
  same?: string[];
  slug: string;
  title: string;
  venue: string;
  poster?: string;
  /** The square picture the site's show lists use. */
  thumbnail?: string;
  revival?: true;
  /** Off-Broadway in a theater under 100 seats. */
  offOff?: true;
  genre?: string;
  category: string;
  type: string;
  status: string;
  openingDate?: string;
  closingDate?: string;
  /** Times the run was extended; the closing label changes with it. */
  closingExtensionCount?: number;
  /** Exact Critic Score and its review counts, so ScoreBadge and cards decide as everywhere else. */
  score: number;
  reviewCount: number;
  t12: number;
  /** Audience score behind the Audience Grade, when enough people reviewed it. */
  audience?: number;
  /** [index into past, strength 2 or 3, what both share] */
  m: [number, number, string][];
}

/** A well-known title a person may have loved, best known first. */
export interface PastShow {
  title: string;
  /** Every production's id. */
  ids: string[];
  /** The ones that played this city. */
  here: string[];
  poster?: string;
  /** Offered on the first-visit screen. */
  starter?: true;
}

export interface PicksCityFile {
  v: 1;
  generatedAt: string;
  city: PickCity;
  shows: PickShow[];
  past: PastShow[];
}

export interface Taste {
  /** show id -> stars; 0 means seen without a rating. */
  ratings: ReadonlyMap<string, number>;
  /** Shows tapped as loved on the first-visit screen. */
  loved: readonly string[];
  /** "Not for me". */
  dismissed: readonly string[];
  /** Already on To See. */
  saved: ReadonlySet<string>;
}

export interface Pick {
  show: PickShow;
  because: { title: string; share: string } | null;
}

const TAPPED_STARS = 4.5;

/** Their best star rating for any production of a title; 0 when they gave none. It outranks an earlier tap. */
export function ratedStars(p: PastShow, ratings: Taste['ratings']): number {
  return Math.max(0, ...p.ids.map((id) => ratings.get(id) ?? 0));
}

/** Best rating per past title, for the titles the person loved. */
function lovedPast(past: readonly PastShow[], taste: Taste): Map<number, number> {
  const tapped = new Set(taste.loved);
  const out = new Map<number, number>();
  past.forEach((p, i) => {
    const given = ratedStars(p, taste.ratings);
    const stars = given || (p.ids.some((id) => tapped.has(id)) ? TAPPED_STARS : 0);
    if (stars >= LOVED_FROM) out.set(i, stars);
  });
  return out;
}

/** How many shows we know they loved, which decides between the starter and the list. */
export function lovedCount(taste: { ratings: Taste['ratings']; loved: Taste['loved'] }): number {
  const ids = new Set(taste.loved.filter((id) => !taste.ratings.get(id)));
  taste.ratings.forEach((stars, id) => { if (stars >= LOVED_FROM) ids.add(id); });
  return ids.size;
}

export function pickFor(file: PicksCityFile, taste: Taste, today: string): Pick[] {
  const loved = lovedPast(file.past, taste);
  const gone = new Set([...taste.ratings.keys(), ...taste.loved, ...taste.dismissed, ...taste.saved]);
  const lastDay = addDays(today, MIN_DAYS_LEFT);
  const used = new Map<number, number>();
  const picks: Pick[] = [];
  for (const show of file.shows) {
    if (gone.has(show.id) || show.same?.some((id) => gone.has(id))) continue;
    if (show.closingDate && show.closingDate < lastDay) continue;
    const best = show.m
      .filter(([i]) => loved.has(i) && (used.get(i) ?? 0) < MAX_PER_LOVED)
      .sort((a, b) => b[1] - a[1] || loved.get(b[0])! - loved.get(a[0])!)[0];
    if (best) used.set(best[0], (used.get(best[0]) ?? 0) + 1);
    picks.push({ show, because: best ? { title: file.past[best[0]].title, share: best[2] } : null });
  }
  return picks.map((pick, i) => ({ pick, at: i - (pick.because ? LINK_LIFT : 0) })).sort((a, b) => a.at - b.at).map((x) => x.pick);
}

/**
 * The home row: the top of the list, and nothing when no pick has a link. The row promises a link to
 * something they loved, so one further down the list takes the last place.
 */
export function homeRow(picks: Pick[]): Pick[] {
  const linked = picks.findIndex((p) => p.because);
  if (linked < 0) return [];
  return linked < HOME_ROW ? picks.slice(0, HOME_ROW) : [...picks.slice(0, HOME_ROW - 1), picks[linked]];
}

/** The city to open in: the one where they have seen more shows, New York when it is even. */
export function defaultPickCity(files: Partial<Record<PickCity, PicksCityFile>>, seen: Iterable<string>): PickCity {
  const ids = new Set(seen);
  const count = (city: PickCity) => (files[city]?.past ?? []).filter((p) => p.here.some((id) => ids.has(id))).length;
  return count('london') > count('new-york') ? 'london' : 'new-york';
}

/** "Both: high-stakes courtroom drama"; a name, a nationality or an initialism keeps its capital. */
export const inSentence = (s: string): string => (/^([A-Z][a-z]+-[A-Z]|[A-Z]{2,}|(American|Black|British|Broadway|Christmas|Dickensian|Disney|Fosse|Greek|Irish|Jewish|Latin[ao]?|Miller|Puerto|Scottish|Shakespearean?|Victorian)\b)/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1));
