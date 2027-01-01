import { getAllLondonShows, getBroadwayShows, getOffBroadwayShows } from '@/lib/data-core';
import { getShowSchedule, getShowShowtimeIds } from '@/lib/data-showtimes';
import { displaysCriticScore } from '@/lib/critic-score-display';
import { getMarketDate } from '@/lib/date-utils';
import { addDays, buildIndex } from '@/lib/whats-playing';
import { versionedImagePath } from '../../scripts/lib/versioned-image-path';
import { MAX_TRIP_DAYS, TRIP_HORIZON_DAYS, type TripCity, type TripCityFile, type TripShow } from '@/lib/trip-plan';

const isoDay = (v: string | null | undefined) => (/^\d{4}-\d{2}-\d{2}/.test(v || '') ? v!.slice(0, 10) : undefined);

/** The first preview; or the opening, or the first day on sale when that is earlier (previews nobody announced). */
function startOf(s: { id: string; previewsStartDate?: string | null; openingDate?: string | null }): Pick<TripShow, 'previewsStartDate' | 'openingDate'> {
  const previews = isoDay(s.previewsStartDate);
  if (previews) return { previewsStartDate: previews };
  const opening = isoDay(s.openingDate);
  const onSale = Object.keys(getShowShowtimeIds(s.id)?.showtimes ?? {}).sort()[0];
  return opening && onSale && onSale < opening ? { previewsStartDate: onSale } : { openingDate: opening };
}

/**
 * One city's file for the trip planner (BRO-10206), written to
 * public/data/trip/<city>.json by scripts/generate-mobile-collections.js and
 * read by /my-shows/trip and the iPhone app.
 *
 * Every running show, and every upcoming one with a real date (not "Spring 2027"), is in it, unscored ones included: the
 * planner lists what a person saved, so no quality filter applies.
 */
export function buildTripCityFile(city: TripCity, generatedAt = new Date().toISOString()): TripCityFile {
  const source = city === 'london' ? getAllLondonShows() : [...getBroadwayShows(), ...getOffBroadwayShows()];
  // Only a score that clears the ranking gate orders the list; a score public on few reviews prints, but the show keeps its
  // place among the unscored ones (BRO-10437).
  const ranks = new Map<string, number>();
  const shows: TripShow[] = source
    .filter((s) => s.status === 'open' || s.status === 'previews' || (s.status === 'upcoming' && !!(isoDay(s.previewsStartDate) || isoDay(s.openingDate))))
    .map((s) => {
      const poster = s.images?.poster || s.images?.thumbnail;
      const ranked = displaysCriticScore(s);
      const reviewed = s.status === 'open' && (ranked || !!s.scorePublic) && s.criticScore?.score != null;
      if (reviewed && ranked) ranks.set(s.id, Math.round(s.criticScore!.score!));
      // Absent rather than null: about 300 rows a city, and the app downloads the file on a phone.
      return {
        id: s.id,
        slug: s.slug,
        title: s.title,
        venue: s.venue,
        poster: poster ? versionedImagePath(poster) : undefined,
        category: s.category ?? 'broadway',
        status: s.status,
        score: reviewed ? Math.round(s.criticScore!.score!) : undefined,
        // The planner only asks when a run starts, so one start date is enough.
        ...startOf(s),
        closingDate: s.closingDate || undefined,
      };
    })
    // Best reviewed first; unscored shows after, by title so the order is stable.
    .sort((a, b) => (ranks.get(b.id) ?? -1) - (ranks.get(a.id) ?? -1) || a.title.localeCompare(b.title));

  // From the day before the build in that city, so an evening build still covers today.
  const from = addDays(getMarketDate(city === 'london' ? 'west-end' : 'broadway', new Date(generatedAt)), -1);
  const index = buildIndex(shows, getShowSchedule, from, (id) => getShowShowtimeIds(id)?.showtimes);
  // The planner offers TRIP_HORIZON_DAYS; later days would only make the phone download bigger.
  const last = addDays(from, TRIP_HORIZON_DAYS + MAX_TRIP_DAYS);
  if (index.last > last) {
    index.last = last;
    index.days = Object.fromEntries(Object.entries(index.days).filter(([day]) => day <= last));
  }
  return { v: 1, generatedAt, city, index, shows };
}
