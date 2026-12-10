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

export const CRITICS_SCHEMA_VERSION = 1;
export const OUTLETS_SCHEMA_VERSION = 1;
export const OUTLET_ROW_CAP = 400;
export const CRITIC_OUTLETS_MAX = 5;
export const OUTLET_ID_RE = /^[a-z0-9-]+$/;

/** [showId, showTitle, score|null, "YYYY-MM-DD"|null, outletId|null] */
export type MobileCriticRow = [string, string, number | null, string | null, string | null];
/** [showId, showTitle, score|null, "YYYY-MM-DD"|null, criticSlug|null, criticName|null] */
export type MobileOutletRow = [string, string, number | null, string | null, string | null, string | null];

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

/** Review date as YYYY-MM-DD: the ISO prefix when published that way, else the parsed (local) date. */
export function rowDate(r: Pick<ProfileReview, 'publishDate' | 'parsedDate'>): string | null {
  if (r.publishDate && /^\d{4}-\d{2}-\d{2}/.test(r.publishDate) && r.parsedDate != null) return r.publishDate.slice(0, 10);
  if (r.parsedDate == null || !Number.isFinite(r.parsedDate)) return null;
  const d = new Date(r.parsedDate);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Newest first (the web pages' "recent" order); undated reviews last, input order kept on ties. */
export function newestFirst<T extends Pick<ProfileReview, 'parsedDate'>>(reviews: readonly T[]): T[] {
  return reviews
    .map((r, i) => ({ r, i }))
    .sort((a, b) => ((b.r.parsedDate ?? -Infinity) - (a.r.parsedDate ?? -Infinity)) || a.i - b.i)
    .map(x => x.r);
}

/** Rounded mean of the scored reviews, or null when none is scored. */
export function meanScore(reviews: readonly Pick<ProfileReview, 'reviewScore'>[]): number | null {
  let sum = 0, n = 0;
  for (const r of reviews) {
    if (typeof r.reviewScore === 'number' && Number.isFinite(r.reviewScore)) { sum += r.reviewScore; n++; }
  }
  return n ? Math.round(sum / n) : null;
}

function showIdOf(r: ProfileReview, showIdBySlug: ReadonlyMap<string, string>): string {
  return showIdBySlug.get(r.showSlug) ?? r.showSlug;
}

/** One critic's app entry. outletNames maps outlet slug → the outlet page's display name. */
export function buildMobileCritic(
  critic: Pick<CriticProfile, 'name' | 'reviews' | 'reviewCount'>,
  showIdBySlug: ReadonlyMap<string, string>,
  outletNames: ReadonlyMap<string, string>,
): MobileCritic {
  const rows = newestFirst(critic.reviews);
  // Outlets: most reviews first; ties go to the most recent (rows are newest first).
  const counts = new Map<string, { n: number; first: number; name: string }>();
  rows.forEach((r, i) => {
    const id = r.outletSlug;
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
    r: rows.map(r => [showIdOf(r, showIdBySlug), r.showTitle, rowScore(r), rowDate(r), r.outletSlug || null]),
  };
}

/** One outlet's app file: newest `cap` rows, true total in `c`. */
export function buildMobileOutlet(
  outlet: Pick<OutletProfile, 'slug' | 'name' | 'tier' | 'reviews' | 'reviewCount'>,
  showIdBySlug: ReadonlyMap<string, string>,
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

export interface MobileCriticFeeds {
  /** bucket → { "v":1, "critics": { slug: MobileCritic } } */
  criticShards: Record<string, { v: number; critics: Record<string, MobileCritic> }>;
  /** outlet slug → file */
  outlets: Record<string, MobileOutlet>;
}

/** Pure: every critic and outlet file from the given profiles. */
export function buildMobileCriticFeeds(
  critics: readonly CriticProfile[],
  outlets: readonly OutletProfile[],
  showIdBySlug: ReadonlyMap<string, string>,
): MobileCriticFeeds {
  const outletNames = new Map(outlets.map(o => [o.slug, o.name] as [string, string]));
  const criticNames = new Map(critics.map(c => [c.slug, c.name] as [string, string]));
  const criticShards: MobileCriticFeeds['criticShards'] = {};
  for (const c of critics) {
    const b = mobileBucket(c.slug);
    (criticShards[b] ??= { v: CRITICS_SCHEMA_VERSION, critics: {} }).critics[c.slug] = buildMobileCritic(c, showIdBySlug, outletNames);
  }
  const out: Record<string, MobileOutlet> = {};
  for (const o of outlets) {
    if (!OUTLET_ID_RE.test(o.slug)) throw new Error(`outlet slug "${o.slug}" does not match ${OUTLET_ID_RE}`);
    out[o.slug] = buildMobileOutlet(o, showIdBySlug, criticNames);
  }
  return { criticShards, outlets: out };
}

/** The real feeds, from the website's critic/outlet profiles and shows.json slugs. */
export function mobileCriticFeeds(): MobileCriticFeeds {
  // Loaded lazily: data-reviews builds every profile from reviews.json at import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getAllCritics, getAllOutlets } = require('./data-reviews') as typeof import('./data-reviews');
  // The same shows.json rows data-reviews.ts builds its profiles from.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { partitionShowRows } = require('../../scripts/lib/show-row-guard');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const showsData = require('../../data/shows.json') as { shows: unknown[] };
  const showIdBySlug = new Map<string, string>();
  for (const s of partitionShowRows(showsData.shows).valid as Array<{ id: string; slug: string }>) {
    if (s.slug && !showIdBySlug.has(s.slug)) showIdBySlug.set(s.slug, s.id);
  }
  return buildMobileCriticFeeds(getAllCritics(), getAllOutlets(), showIdBySlug);
}
