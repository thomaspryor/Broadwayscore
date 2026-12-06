// Pure helpers for national-tour city pages (BRO-4601 phase 5): no data
// imports, so tests can call them directly.

import type { TourStop } from './tour-schedule';

export interface CityStop extends TourStop {
  showId: string;
}

/** "San Francisco, CA" → "san-francisco-ca"; "St. Louis, MO" → "st-louis-mo". */
export function citySlug(city: string): string {
  return city
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** A suburb stop's hub: the hub's page slug and display name ("los-angeles-ca", "Los Angeles, CA"). */
export interface HubTarget { slug: string; city: string }

/**
 * Suburb city slug -> its hub, from the registry's per-hub `tic.venueCities`
 * ("Costa Mesa", "CA" -> los-angeles-ca). A tour at Segerstrom plays the Los
 * Angeles market, so the LA hub lists it (BRO-8456). A hub's own city is not
 * in the map: it already slugs to the hub slug.
 */
export function hubSuburbMap(
  hubs: Record<string, { name: string; launched?: boolean; tic?: { venueCities?: string[][] } }>,
): Map<string, HubTarget> {
  const out = new Map<string, HubTarget>();
  for (const [slug, h] of Object.entries(hubs)) {
    if (h.launched !== true) continue;
    for (const [city, st] of h.tic?.venueCities ?? []) {
      const key = citySlug(`${city}, ${st}`);
      if (key && key !== slug && !out.has(key)) out.set(key, { slug, city: h.name });
    }
  }
  return out;
}

/**
 * Every tour's stops grouped by city slug, each city's stops in date order.
 * `suburbs` folds a hub's suburb stops into the hub's group (hubSuburbMap).
 */
export function cityStops(
  tours: Array<{ id: string; stops: TourStop[] }>,
  suburbs?: Map<string, HubTarget>,
): Map<string, { city: string; stops: CityStop[] }> {
  const out = new Map<string, { city: string; stops: CityStop[] }>();
  for (const t of tours) {
    for (const s of t.stops) {
      const own = citySlug(s.city);
      const hub = suburbs?.get(own);
      const slug = hub ? hub.slug : own;
      if (!slug) continue;
      if (!out.has(slug)) out.set(slug, { city: hub ? hub.city : s.city, stops: [] });
      out.get(slug)!.stops.push({ ...s, showId: t.id });
    }
  }
  out.forEach(c => c.stops.sort((a, b) => a.start.localeCompare(b.start) || a.showId.localeCompare(b.showId)));
  return out;
}

/** The /tours/<slug> page a stop's city lives on: a hub suburb folds into its hub (BRO-8456). */
export function pageSlugFor(city: string, suburbs?: Map<string, HubTarget>): string {
  const own = citySlug(city);
  return suburbs?.get(own)?.slug ?? own;
}

/** A city page exists with this many listed tours in the trailing year or ahead. */
export const MIN_TOURS = 3;
/** ...and is indexed with this many listed tours still to come. */
export const INDEX_MIN_TOURS = 5;
export const CITY_RECENT_DAYS = 365;

export interface TourCityPage {
  slug: string;
  city: string;
  /** Every stop in the city by a non-closed tour ending in the trailing year or later, in date order. */
  stops: CityStop[];
  /** Listed tours with a stop still to come. */
  upcomingListed: number;
  indexed: boolean;
}

/**
 * Which cities get a /tours/<slug> page on `on` (YYYY-MM-DD), from the
 * non-closed tours' stops and whether each tour is listed (isTourListed). Pure,
 * so scripts/lib/tour-page-audit.js expectedCities (an independent restatement)
 * can be checked against it (tests/unit/tour-audit-oracle-parity.test.ts,
 * BRO-7118).
 */
export function tourCityPages(
  tours: Array<{ id: string; listed: boolean; stops: TourStop[] }>,
  on: string,
  suburbs?: Map<string, HubTarget>,
): Map<string, TourCityPage> {
  const listedIds = new Set(tours.filter(t => t.listed).map(t => t.id));
  const since = new Date(Date.parse(`${on}T00:00:00Z`) - CITY_RECENT_DAYS * 86400000).toISOString().slice(0, 10);
  const out = new Map<string, TourCityPage>();
  cityStops(tours, suburbs).forEach(({ city, stops }, slug) => {
    const listed = stops.filter(s => listedIds.has(s.showId));
    const recentOrAhead = new Set(listed.filter(s => s.end >= since).map(s => s.showId));
    if (recentOrAhead.size < MIN_TOURS) return;
    const upcomingListed = new Set(listed.filter(s => s.end >= on).map(s => s.showId)).size;
    out.set(slug, { slug, city, stops: stops.filter(s => s.end >= since), upcomingListed, indexed: upcomingListed >= INDEX_MIN_TOURS });
  });
  return out;
}

/** "2026–27"-style label for the span the stops cover ("2026–27", or "2027" for one year). */
export function seasonLabel(stops: TourStop[]): string {
  if (!stops.length) return '';
  const first = Number(stops[0].start.slice(0, 4));
  const last = Number(stops.reduce((m, s) => (s.end > m ? s.end : m), stops[0].end).slice(0, 4));
  return first === last ? String(first) : `${first}–${String(last % 100).padStart(2, '0')}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const md = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;

/** "Nov 6", "Nov 6–21", "Jan 19–Feb 7". Dates are YYYY-MM-DD. */
export function stopDateRange(start: string, end: string): string {
  if (start === end) return md(start);
  if (start.slice(0, 7) === end.slice(0, 7)) return `${md(start)}–${Number(end.slice(8, 10))}`;
  return `${md(start)}–${md(end)}`;
}

/** A tour's engagement in one city, as the tours hub's city picker needs it. */
export interface CityAgendaStop {
  showId: string;
  venue: string;
  start: string;
  end: string;
  ticketUrl?: string;
}

export interface CityAgenda {
  /** Playing on `today`, soonest-closing first. */
  now: CityAgendaStop[];
  /** Starting after `today`, grouped by the month they open in ("November 2026"), soonest first. */
  coming: Array<{ month: string; stops: CityAgendaStop[] }>;
  /** How many stops `coming` holds. */
  comingCount: number;
}

const LONG_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * What a city has on `today` (YYYY-MM-DD) and what is coming, for the tours
 * hub's "Touring near you" view (BRO-6544). Ended stops are dropped; at most
 * `limit` upcoming stops are kept (the city page has the rest).
 */
export function cityAgenda(stops: CityAgendaStop[], today: string, limit = Infinity): CityAgenda {
  const now = stops.filter(s => s.start <= today && today <= s.end).sort((a, b) => a.end.localeCompare(b.end));
  const ahead = stops.filter(s => s.start > today).sort((a, b) => a.start.localeCompare(b.start) || a.showId.localeCompare(b.showId));
  const coming: CityAgenda['coming'] = [];
  for (const s of ahead.slice(0, limit)) {
    const month = `${LONG_MONTHS[Number(s.start.slice(5, 7)) - 1]} ${s.start.slice(0, 4)}`;
    const last = coming[coming.length - 1];
    if (last && last.month === month) last.stops.push(s);
    else coming.push({ month, stops: [s] });
  }
  return { now, coming, comingCount: ahead.length };
}
