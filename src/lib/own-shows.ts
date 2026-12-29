/**
 * Shows a reader adds by hand because no catalog has them (BRO-10232).
 *
 * They live in user_own_shows, which only their owner can read
 * (supabase/migrations/20261229c_user_own_shows.sql). reviews and watchlist
 * hold the 'own-<uuid>' id. Pure helpers, safe on the server; the requests are
 * in own-shows-store.ts.
 */
import type { DiaryShowDetail } from './diary-show-types';
import type { ShowLookup } from '@/types/user';

const OWN_ID_RE = /^own-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Not a market: keeps these out of every market count, label and theater list. */
export const OWN_CATEGORY = 'own';

export const OWN_TITLE_MAX = 200;
export const OWN_VENUE_MAX = 200;
export const OWN_CITY_MAX = 120;

export interface OwnShowFields {
  title: string;
  venue: string | null;
  city: string | null;
}

export interface OwnShow extends OwnShowFields {
  id: string;
}

export function isOwnShowId(id: string): boolean {
  return OWN_ID_RE.test(id);
}

const squash = (s: string | null | undefined, max: number) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, max).trim();

/** What gets stored, or null when there is no name. */
export function cleanOwnShow(raw: { title?: string | null; venue?: string | null; city?: string | null }): OwnShowFields | null {
  const title = squash(raw.title, OWN_TITLE_MAX);
  if (!title) return null;
  return { title, venue: squash(raw.venue, OWN_VENUE_MAX) || null, city: squash(raw.city, OWN_CITY_MAX) || null };
}

const sameKey = (f: OwnShowFields) => [f.title, f.venue ?? '', f.city ?? ''].map((s) => s.toLowerCase()).join('\n');

/** The one already added with the same name, theater and city: a second visit reuses it. */
export function findSameOwnShow(existing: readonly OwnShow[], fields: OwnShowFields): OwnShow | null {
  return existing.find((e) => sameKey(e) === sameKey(fields)) ?? null;
}

/** Hand-added shows whose name contains what was typed, for the add-a-show search. */
export function searchOwnShows(shows: readonly OwnShow[], query: string): OwnShow[] {
  const q = query.trim().toLowerCase();
  return q.length < 2 ? [] : shows.filter((s) => s.title.toLowerCase().includes(q));
}

export function ownShowToDetail(s: OwnShow): DiaryShowDetail {
  return {
    id: s.id,
    title: s.title,
    slug: s.id,
    venue: s.venue ?? '',
    city: s.city,
    country: null,
    category: OWN_CATEGORY,
    openingDate: null,
    posterUrl: null,
  };
}

export function ownShowToLookup(s: OwnShow): ShowLookup {
  return {
    id: s.id,
    title: s.title,
    slug: s.id,
    venue: s.venue ?? '',
    type: 'play',
    // No run dates are known, so no "Open" or "Closed" badge.
    status: 'unknown',
    category: OWN_CATEGORY,
    previewDate: null,
    openingDate: null,
    closingDate: null,
    compositeScore: null,
    posterUrl: null,
    diaryOnly: true,
  };
}
