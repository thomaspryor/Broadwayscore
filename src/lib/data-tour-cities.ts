// National-tour city pages (BRO-4601 phase 5): which cities get a page, and
// what each lists. Built from data/tour-schedules.json via data-tour-schedule.
//
// A page counts only tours that are listed (isTourListed: enough reviews for
// a score) and not closed. It exists while the city had MIN_TOURS such tours
// playing there in the trailing year or booked ahead, so a city whose stops
// have passed keeps its URL ("recently played") instead of turning into a
// 404 between deploys. It is indexed, and in the sitemap, only with
// INDEX_MIN_TOURS listed tours still to come.

import { getAllShows, isTourListed } from './data-core';
import { getTourSchedule } from './data-tour-schedule';
import { tourCityPages, hubSuburbMap, pageSlugFor, type CityStop, MIN_TOURS, INDEX_MIN_TOURS } from './tour-cities';
import registry from '../../data/city-hubs.json';
import type { ComputedShow } from './engine';

export { citySlug } from './tour-cities';
export type { CityStop } from './tour-cities';

// The rules live in tour-cities.ts tourCityPages (pure, BRO-7118).
export { MIN_TOURS, INDEX_MIN_TOURS };

export interface TourCity {
  slug: string;
  /** "San Francisco, CA" */
  city: string;
  /** Every stop in the city by a non-closed tour, in date order. */
  stops: Array<CityStop & { show: ComputedShow }>;
  /** Listed tours with a stop still to come. */
  upcomingListed: number;
  indexed: boolean;
}

const today = () => new Date().toISOString().slice(0, 10);

const SUBURBS = hubSuburbMap(registry.hubs as Parameters<typeof hubSuburbMap>[0]);

const cache = new Map<string, Map<string, TourCity>>();

/** Every city with a page, keyed by slug, as of `on` (YYYY-MM-DD). */
export function getTourCities(on = today()): Map<string, TourCity> {
  const hit = cache.get(on);
  if (hit) return hit;
  const tours = getAllShows().filter(s => s.category === 'tour' && s.status !== 'closed');
  const byShow = new Map(tours.map(s => [s.id, s]));
  const pages = tourCityPages(tours.map(s => ({ id: s.id, listed: isTourListed(s), stops: getTourSchedule(s.id) })), on, SUBURBS);
  const out = new Map<string, TourCity>();
  pages.forEach((p, slug) => {
    out.set(slug, { ...p, stops: p.stops.map(s => ({ ...s, show: byShow.get(s.showId)! })) });
  });
  cache.set(on, out);
  return out;
}

export function getTourCity(slug: string, on = today()): TourCity | undefined {
  return getTourCities(on).get(slug);
}

/** The /tours/<slug> page a stop's city lives on: a hub suburb folds into its hub (BRO-8456). */
export function tourCityPageSlug(city: string): string {
  return pageSlugFor(city, SUBURBS);
}
