// Cast and creative sections of the iOS app's per-show detail files, plus the
// app's person pages (BRO-9111), computed by the same code the website's show
// page and /cast + /creative pages run, so names link to the same people and
// lists match the web.
//
// Kept apart from mobile-show-extras.ts because these modules read the build's
// data/cast-manifest.json (scripts/build-cast-manifest.js): a run without it
// must still produce the FAQ and Cast Updates.

import { getShowById } from './data-core';
import { getShowCastFile } from './data-cast-obc';
import { getActorSlugMap, getAllActorProfiles } from './data-actors';
import { getCreativeLink, getAllUnifiedCreativeProfiles } from './data-creative';
import { getShowCastTonyMap } from './data-tony-noms';
import { principalsFirst } from './cast-order';
import { abbreviateTonyCategory } from './cast-tony-label';
import { getCreditSentences, getCreativePrincipals } from './show-credits';
import { isPreOpeningStatus } from './pre-opening';
import type { CastMemberOBC } from './data-types';

/**
 * The app derives a person's slug from the name with personSlugGuess (ASCII
 * only, no diacritic folding, so the app needs no String.normalize). `p` is
 * written only when that guess is wrong: the site's real slug (accents, the
 * "-2" suffix for duplicate names, BRO-5165), or 0 when the person has no page.
 * Keeps the feed small: most rows carry no `p` at all.
 */
export function personSlugGuess(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

export function personSlugField(name: string, slug: string | null | undefined): string | 0 | undefined {
  if (!slug) return 0;
  return slug === personSlugGuess(name) ? undefined : slug;
}

/** One cast row. `p` is the /cast/<slug> page slug, set only when that page exists. */
export interface MobileCastRow {
  n: string;
  r: string;
  p?: string | 0;    // only when personSlugGuess(n) is wrong: real /cast slug, or 0 = no page
  f?: string[];      // flags ("Broadway debut", "Standby", ...)
  tw?: 1;            // Tony winner for this show (else nominee when tc is set)
  tc?: string;       // Tony chip category ("Actor (Musical)")
}

/** Replacement rows sent per show: what the web shows before "Show all" (CastSection SECONDARY_COUNT). */
export const REPLACEMENTS_IN_FEED = 4;

export interface MobileCastSections {
  ca?: MobileCastRow[];   // opening night cast
  cc?: (MobileCastRow | number)[]; // current cast; a number = that index of `ca`
  ccu?: string;           // current cast updated at (ISO)
  rp?: MobileCastRow[];   // notable replacements, first REPLACEMENTS_IN_FEED rows
  rpn?: number;           // total replacements when more than were sent
}

/**
 * `ca` / `cc` / `rp`: the Cast card's three lists (CastSection), principals
 * first like the web list, with each actor's page slug and Tony chip.
 */
export function mobileCastSections(showId: string): MobileCastSections {
  const file = getShowCastFile(showId);
  if (!file) return {};
  const obc = file.openingNightCast ?? [];
  const current = file.currentCast ?? [];
  const replacements = file.replacements ?? [];
  const ids = [...obc, ...current, ...replacements].map(m => m.ibdbPersonId).filter((id): id is string => !!id);
  const slugs = getActorSlugMap(ids);
  const tony = getShowCastTonyMap(showId);
  const row = (m: CastMemberOBC): MobileCastRow => {
    const out: MobileCastRow = { n: m.name, r: m.role };
    const slug = m.ibdbPersonId ? slugs.get(m.ibdbPersonId) : undefined;
    const p = personSlugField(m.name, slug);
    if (p !== undefined) out.p = p;
    if (m.flags && m.flags.length > 0) out.f = m.flags;
    const t = m.ibdbPersonId ? tony[m.ibdbPersonId] : undefined;
    if (t) {
      out.tc = abbreviateTonyCategory(t.categories);
      if (t.won) out.tw = 1;
    }
    return out;
  };
  const list = (cast: CastMemberOBC[]) => principalsFirst(cast).map(row);
  const out: MobileCastSections = {};
  const ca = obc.length > 0 ? list(obc) : [];
  if (ca.length > 0) out.ca = ca;
  if (current.length > 0) {
    // A current-cast row identical to an opening-night row is sent as that
    // row's index in `ca` (most of a recent show's current cast is its OBC).
    const index = new Map(ca.map((r, i) => [JSON.stringify(r), i]));
    out.cc = list(current).map(r => index.get(JSON.stringify(r)) ?? r);
    if (file.currentCastUpdatedAt) out.ccu = file.currentCastUpdatedAt;
  }
  if (replacements.length > 0) {
    // Only the rows the web shows before "Show all" (SECONDARY_COUNT = 4) plus
    // the total: a long-running show has 100+ replacements (7 KB for
    // Hamilton), and the app's "Show all" opens the web cast list instead.
    const rp = list(replacements);
    out.rp = rp.slice(0, REPLACEMENTS_IN_FEED);
    if (rp.length > REPLACEMENTS_IN_FEED) out.rpn = rp.length;
  }
  return out;
}

/** `ctp`: the Creative Team card (principals only), `p` = /creative/<slug> when that page exists. */
export function mobileCreativePrincipals(showId: string): { n: string; r: string; p?: string | 0 }[] {
  const show = getShowById(showId);
  if (!show) return [];
  return getCreativePrincipals(show.creativeTeam).map(m => {
    const link = getCreativeLink(m.name, m.role);
    const slug = link?.startsWith('/creative/') ? link.slice('/creative/'.length) : null;
    const p = personSlugField(m.name, slug);
    return p === undefined ? { n: m.name, r: m.role } : { n: m.name, r: m.role, p };
  });
}

/** `abc`: the About paragraph's credit line ("Book and lyrics by ... Directed by ..."), as page.tsx builds it. */
export function mobileAboutCredits(showId: string, now: number = Date.now()): string[] {
  const show = getShowById(showId);
  if (!show) return [];
  const castFile = getShowCastFile(show.id);
  const openedDaysAgo = show.openingDate ? (now - Date.parse(show.openingDate)) / 86_400_000 : null;
  return getCreditSentences({
    title: show.title,
    type: show.type,
    creativeTeam: show.creativeTeam,
    openingCast: castFile?.openingNightCast ?? [],
    castBilling: show.castBilling ?? null,
    openingCastIsCurrent: isPreOpeningStatus(show.status) || (openedDaysAgo != null && openedDaysAgo < 365 && show.status !== 'closed'),
  });
}


/**
 * The app's person pages (`public/data/people/{cast|creative}-<hhh>.json`):
 * every /cast and /creative profile the website builds, bucketed by
 * peopleBucket(slug) so the app downloads one small file per person tap.
 * Row keys: i showId, t title, s slug, r role, k cast type (o/r/c),
 * o opening, x closing, st status, sc score, th thumbnail, f flags.
 */
export interface MobilePersonCredit {
  i: string; t: string; s: string; r: string; k?: 'o' | 'r' | 'c';
  o?: string; x?: string; st: string; sc?: number; th?: string; f?: string[];
}
export interface MobilePerson { n: string; c: MobilePersonCredit[] }

export const PEOPLE_BUCKETS = 1024;

/** FNV-1a 32-bit of the slug, mod PEOPLE_BUCKETS, as three hex digits. The app mirrors this. */
export function peopleBucket(slug: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < slug.length; i++) {
    h ^= slug.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h % PEOPLE_BUCKETS).toString(16).padStart(3, '0');
}

function credit(e: { showId: string; title: string; slug: string; openingDate: string | null; closingDate: string | null; status: string; score: number | null; thumbnail: string | null }, role: string): MobilePersonCredit {
  const c: MobilePersonCredit = { i: e.showId, t: e.title, s: e.slug, r: role, st: e.status };
  if (e.openingDate) c.o = e.openingDate;
  if (e.closingDate) c.x = e.closingDate;
  if (e.score != null) c.sc = Math.round(e.score);
  if (e.thumbnail) c.th = e.thumbnail;
  return c;
}

/** All people of one kind, grouped by bucket: { "3f0": { "<slug>": MobilePerson } }. */
export function mobilePeopleShards(kind: 'cast' | 'creative'): Record<string, Record<string, MobilePerson>> {
  const out: Record<string, Record<string, MobilePerson>> = {};
  const put = (slug: string, p: MobilePerson) => {
    const b = peopleBucket(slug);
    (out[b] ??= {})[slug] = p;
  };
  if (kind === 'cast') {
    for (const a of getAllActorProfiles()) {
      put(a.slug, {
        n: a.name,
        c: a.shows.map(e => {
          const c = credit(e, e.role);
          c.k = e.castType === 'obc' ? 'o' : e.castType === 'replacement' ? 'r' : 'c';
          if (e.flags?.length) c.f = e.flags;
          return c;
        }),
      });
    }
  } else {
    for (const p of getAllUnifiedCreativeProfiles()) {
      put(p.slug, { n: p.name, c: p.shows.map(e => credit(e, e.roles.join(', '))) });
    }
  }
  return out;
}
