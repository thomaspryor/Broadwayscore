// The iOS app's native Critic and Outlet profile screens (BRO-9116), built
// from the same profiles the website's /critics/[slug] and
// /critics/outlets/[slug] pages render (src/lib/data-reviews.ts), so the app
// shows the same critics, outlets, slugs and per-review scores as the web.
//
// Files (written by scripts/generate-critics-mobile.js):
//   critics/c-<hhh>.json  {"v":1,"critics":{"<slug>":MobileCritic}}, <hhh> = mobileBucket(slug)
//   outlets/<slug>.json   MobileOutlet (newest OUTLET_ROW_CAP rows; "c" is the true total)
// The outlet id the app uses IS the web outlet page slug (/critics/outlets/<slug>).
//
// Pure builders take the profiles as arguments (tests feed fixtures); the
// mobileCriticFeeds() entry point loads the real profiles.

import type { CriticProfile, OutletProfile, ProfileReview } from './data-types';
import { mobileBucket } from './mobile-bucket';
import { computeStats } from './profile-stats';

export const CRITICS_SCHEMA_VERSION = 1;
export const OUTLETS_SCHEMA_VERSION = 1;
export const OUTLET_ROW_CAP = 400;
export const CRITIC_OUTLETS_MAX = 5;
export const OUTLET_ID_RE = /^[a-z0-9-]+$/;

/**
 * Whether an outlet page slug can be an app outlet id (and file name). The one
 * accept rule: buildMobileCriticFeeds writes a file only for these, and
 * scripts/generate-mobile-show-details.js emits an `oi` only for these, so a
 * row never links an outlet whose file was skipped.
 */
export function isAppOutletId(slug: unknown): slug is string {
  return typeof slug === 'string' && OUTLET_ID_RE.test(slug);
}

/**
 * [showId|null, showTitle, score|null, "YYYY-MM-DD"|null, outletId|null].
 * showId is null only when the show cannot be told apart (two shows.json rows
 * share the review's slug and the review carries no id): no link beats a link
 * to the wrong production.
 */
export type MobileCriticRow = [string | null, string, number | null, string | null, string | null];
/** [showId|null, showTitle, score|null, "YYYY-MM-DD"|null, criticSlug|null, criticName|null] */
export type MobileOutletRow = [string | null, string, number | null, string | null, string | null, string | null];

/**
 * Review → shows.json id. A map from show slug works for fixtures; a map value
 * of null marks a slug two shows share (see showIdsBySlug). The real feed
 * passes a function that reads the review's own show id.
 */
export type ShowIdOf = ReadonlyMap<string, string | null> | ((r: ProfileReview) => string | null);

export interface MobileCritic {
  n: string;
  o: [string, string][];
  c: number;
  a: number | null;
  r: MobileCriticRow[];
}

export interface MobileOutlet {
  v: number;
  id: string;
  n: string;
  t: 1 | 2 | 3 | 4 | null;
  c: number;
  a: number | null;
  r: MobileOutletRow[];
}

/** The per-review score the web critic/outlet pages show (Math.round(reviewScore)), or null. */
export function rowScore(r: Pick<ProfileReview, 'reviewScore'>): number | null {
  return typeof r.reviewScore === 'number' && Number.isFinite(r.reviewScore) ? Math.round(r.reviewScore) : null;
}

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/**
 * Review date as YYYY-MM-DD, or null when the web page shows no date (no
 * finite parsedDate). Read from the publishDate text, not from parsedDate:
 * parsedDate is a local-time instant ("YYYY-MM" even parses as UTC), so its
 * calendar day depends on the build machine's time zone. "YYYY-MM" → day 01.
 * Anything else falls back to parsedDate's UTC day (same on every machine).
 */
export function rowDate(r: Pick<ProfileReview, 'publishDate' | 'parsedDate'>): string | null {
  if (typeof r.parsedDate !== 'number' || !Number.isFinite(r.parsedDate)) return null;
  const s = (r.publishDate || '').trim();
  const p = (n: number) => String(n).padStart(2, '0');
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{4})-(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-01`;
  m = /^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(s);
  const mo = m ? MONTHS[m[1].slice(0, 3).toLowerCase()] : undefined;
  if (m && mo) return `${m[3]}-${p(mo)}-${p(Number(m[2]))}`;
  const d = new Date(r.parsedDate);
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

/**
 * Newest first (the web pages' "recent" order); undated reviews last, input
 * order kept on ties. Keyed on rowDate (the calendar day), not parsedDate:
 * parsedDate mixes local and UTC instants ("YYYY-MM" parses as UTC), so its
 * order between same-month reviews would change with the build time zone.
 */
export function newestFirst<T extends Pick<ProfileReview, 'parsedDate' | 'publishDate'>>(reviews: readonly T[]): T[] {
  return reviews
    .map((r, i) => ({ r, i, d: rowDate(r) ?? '' }))
    .sort((a, b) => (a.d === b.d ? a.i - b.i : a.d < b.d ? 1 : -1))
    .map(x => x.r);
}

/**
 * The average the web critic/outlet page shows (computeStats in
 * ./profile-stats, over every review, the same set "c" counts), or null when
 * there are no reviews or it is not a finite number.
 */
export function meanScore(reviews: readonly Pick<ProfileReview, 'reviewScore'>[]): number | null {
  if (!reviews.length) return null;
  const { avg } = computeStats(reviews);
  return Number.isFinite(avg) ? avg : null;
}

/** shows.json rows → slug → id, with null for a slug more than one show uses. */
export function showIdsBySlug(shows: readonly { id: string; slug?: string | null }[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const s of shows) {
    if (!s.slug) continue;
    out.set(s.slug, out.has(s.slug) && out.get(s.slug) !== s.id ? null : s.id);
  }
  return out;
}

function showIdOf(r: ProfileReview, showId: ShowIdOf): string | null {
  if (typeof showId === 'function') return showId(r);
  // Unknown slug: the slug itself (show ids default to it); shared slug: null.
  return showId.has(r.showSlug) ? showId.get(r.showSlug)! : r.showSlug;
}

function appOutletId(r: Pick<ProfileReview, 'outletSlug'>): string | null {
  return isAppOutletId(r.outletSlug) ? r.outletSlug : null;
}

/** One critic's app entry. outletNames maps outlet slug → the outlet page's display name. */
export function buildMobileCritic(
  critic: Pick<CriticProfile, 'name' | 'reviews' | 'reviewCount'>,
  showIdBySlug: ShowIdOf,
  outletNames: ReadonlyMap<string, string>,
): MobileCritic {
  const rows = newestFirst(critic.reviews);
  // Outlets: most reviews first; ties go to the most recent (rows are newest first).
  const counts = new Map<string, { n: number; first: number; name: string }>();
  rows.forEach((r, i) => {
    const id = appOutletId(r);
    if (!id) return;
    const e = counts.get(id);
    if (e) e.n++;
    else counts.set(id, { n: 1, first: i, name: outletNames.get(id) ?? r.outlet });
  });
  const o = Array.from(counts.entries())
    .sort((a, b) => (b[1].n - a[1].n) || (a[1].first - b[1].first))
    .slice(0, CRITIC_OUTLETS_MAX)
    .map(([id, e]) => [id, e.name] as [string, string]);
  return {
    n: critic.name,
    o,
    c: critic.reviewCount,
    a: meanScore(critic.reviews),
    r: rows.map(r => [showIdOf(r, showIdBySlug), r.showTitle, rowScore(r), rowDate(r), appOutletId(r)]),
  };
}

/** One outlet's app file: newest `cap` rows, true total in `c`. */
export function buildMobileOutlet(
  outlet: Pick<OutletProfile, 'slug' | 'name' | 'tier' | 'reviews' | 'reviewCount'>,
  showIdBySlug: ShowIdOf,
  criticNames: ReadonlyMap<string, string>,
  cap: number = OUTLET_ROW_CAP,
): MobileOutlet {
  const rows = newestFirst(outlet.reviews).slice(0, cap);
  return {
    v: OUTLETS_SCHEMA_VERSION,
    id: outlet.slug,
    n: outlet.name,
    t: outlet.tier ?? null,
    c: outlet.reviewCount,
    a: meanScore(outlet.reviews),
    r: rows.map(r => {
      const cs = r.criticSlug || null;
      return [showIdOf(r, showIdBySlug), r.showTitle, rowScore(r), rowDate(r), cs, cs ? (criticNames.get(cs) ?? r.criticName) : (r.criticName || null)];
    }),
  };
}

/** Outlet index row: [id, name, tier, review count, mean score]. */
export type MobileOutletIndexRow = [string, string, 1 | 2 | 3 | 4 | null, number, number | null];

/**
 * The app's outlets index (BRO-9116 Round 1), written as outlets/index.json next
 * to the per-outlet files: every outlet that has an app file, most reviews first
 * (the web /critics/outlets default sort), name breaking ties. The app applies
 * the web's 5-review floor itself, so a reader can still find a small outlet.
 */
export interface MobileOutletIndex {
  v: number;
  /** Total reviews across every outlet (the web page's header figure). */
  total: number;
  o: MobileOutletIndexRow[];
}

export const OUTLET_INDEX_SCHEMA_VERSION = 1;
/** Reserved outlet file name for the index; isAppOutletId still allows "index", so the builder skips such a slug. */
export const OUTLET_INDEX_ID = 'index';

export function buildMobileOutletIndex(outlets: Readonly<Record<string, MobileOutlet>>): MobileOutletIndex {
  const rows = Object.values(outlets)
    .filter(o => o.id !== OUTLET_INDEX_ID)
    .map(o => [o.id, o.n, o.t, o.c, o.a] as MobileOutletIndexRow)
    .sort((a, b) => (b[3] - a[3]) || a[1].localeCompare(b[1]));
  return { v: OUTLET_INDEX_SCHEMA_VERSION, total: rows.reduce((s, r) => s + r[3], 0), o: rows };
}

/** Critics index row (BRO-9116 Round 2): [slug, name, primary outlet, reviews, average]. */
export type MobileCriticIndexRow = [string, string, string | null, number, number | null];
export interface MobileCriticIndex { v: number; total: number; c: MobileCriticIndexRow[] }
export const CRITIC_INDEX_SCHEMA_VERSION = 1;
/** Critics with fewer reviews stay off the index (their reviews still link their page). */
export const CRITIC_INDEX_MIN_REVIEWS = 3;

/** The app's critics index: the /critics page's list, most reviews first, name breaks ties. */
export function buildMobileCriticIndex(critics: ReadonlyArray<{ slug: string; name: string; primaryOutlet?: string | null; reviewCount: number; avgScore?: number | null }>): MobileCriticIndex {
  const rows = critics
    .filter(c => c.reviewCount >= CRITIC_INDEX_MIN_REVIEWS)
    .map(c => [c.slug, c.name, c.primaryOutlet || null, c.reviewCount, c.avgScore == null ? null : Math.round(c.avgScore)] as MobileCriticIndexRow)
    .sort((a, b) => (b[3] - a[3]) || a[1].localeCompare(b[1]));
  return { v: CRITIC_INDEX_SCHEMA_VERSION, total: rows.length, c: rows };
}

export interface MobileCriticFeeds {
  /** bucket → { "v":1, "critics": { slug: MobileCritic } } */
  criticShards: Record<string, { v: number; critics: Record<string, MobileCritic> }>;
  /** outlet slug → file */
  outlets: Record<string, MobileOutlet>;
  /** outlet slugs that fail isAppOutletId: no file, and no row links them */
  skippedOutlets: string[];
}

/** Pure: every critic and outlet file from the given profiles. */
export function buildMobileCriticFeeds(
  critics: readonly CriticProfile[],
  outlets: readonly OutletProfile[],
  showIdBySlug: ShowIdOf,
): MobileCriticFeeds {
  const outletNames = new Map(outlets.map(o => [o.slug, o.name] as [string, string]));
  const criticNames = new Map(critics.map(c => [c.slug, c.name] as [string, string]));
  const criticShards: MobileCriticFeeds['criticShards'] = {};
  for (const c of critics) {
    const b = mobileBucket(c.slug);
    (criticShards[b] ??= { v: CRITICS_SCHEMA_VERSION, critics: {} }).critics[c.slug] = buildMobileCritic(c, showIdBySlug, outletNames);
  }
  const out: Record<string, MobileOutlet> = {};
  const skippedOutlets: string[] = [];
  for (const o of outlets) {
    // One odd slug must not cost every other file: skip it (its rows carry no
    // outlet link either, see appOutletId / isAppOutletId).
    if (!isAppOutletId(o.slug) || o.slug === OUTLET_INDEX_ID) {
      skippedOutlets.push(o.slug);
      console.warn(`[critics-mobile] outlet slug "${o.slug}" does not match ${OUTLET_ID_RE}; no app file for it`);
      continue;
    }
    out[o.slug] = buildMobileOutlet(o, showIdBySlug, criticNames);
  }
  return { criticShards, outlets: out, skippedOutlets };
}

/** The real feeds, from the website's critic/outlet profiles and shows.json slugs. */
export function mobileCriticFeeds(): MobileCriticFeeds {
  // Loaded lazily: data-reviews builds every profile from reviews.json at import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getAllCritics, getAllOutlets, profileReviewShowId } = require('./data-reviews') as typeof import('./data-reviews');
  // The same shows.json rows data-reviews.ts builds its profiles from.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { partitionShowRows } = require('../../scripts/lib/show-row-guard');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const showsData = require('../../data/shows.json') as { shows: unknown[] };
  const bySlug = showIdsBySlug(partitionShowRows(showsData.shows).valid as Array<{ id: string; slug: string }>);
  // The review's own show id; the slug map (null for a shared slug) only as a fallback.
  const showIdOfReview = (r: ProfileReview): string | null => profileReviewShowId(r) ?? showIdOf(r, bySlug);
  return buildMobileCriticFeeds(getAllCritics(), getAllOutlets(), showIdOfReview);
}
