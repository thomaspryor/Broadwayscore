import { isBookingFeedCurrent } from './booking-freshness';
import { addDaysToYyyymmdd } from './calendar/format';
import type { ShowSchedule } from './data-types';
import type { TodayTixShowtimeData } from './data-showtimes';
import type { TicketLinkData } from './ticket-utils';

type Listing = TodayTixShowtimeData & { byCurtain?: Record<string, number> };
type Feed = { curtainVersion?: number; lastUpdated: string; shows: Record<string, Listing> };
type Matches = TodayTixShowtimeData & { importedAt: number };

function sameProduct(id: number, link: TicketLinkData | undefined) {
  if (link?.platform !== 'TodayTix' || !Number.isSafeInteger(id) || id <= 0) return false;
  try {
    const url = new URL(link.url);
    if (url.username || url.password || url.port || url.search || url.hash || url.protocol !== 'https:' ||
        !['www.todaytix.com', 'todaytix.com'].includes(url.hostname)) return false;
    return url.pathname.match(/^\/(?:[a-z0-9-]+\/)?shows\/(\d+)(?:-[a-z0-9_-]+)?\/?$/i)?.[1] === String(id);
  } catch {
    return false;
  }
}

// A malformed alternative can still conflict with an otherwise valid ID.
function duplicateIds(values: unknown[]) {
  const seen = new Set<number>();
  const duplicates = new Set<number>();
  for (const value of values) {
    const id = typeof value === 'string' ? Number(value) : value;
    if (typeof id !== 'number') continue;
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return duplicates;
}

// Dayparts alone cannot identify a performance. The visible schedule and
// the seller data refresh separately, so resolve on the server using both.
export function bookingResolver(feed: Feed) {
  const importedAt = Date.parse(feed?.lastUpdated);
  const valid = feed?.curtainVersion === 1 && Number.isFinite(importedAt) &&
    new Date(importedAt).toISOString() === feed.lastUpdated;

  return function resolve(showId: string, schedule: ShowSchedule | undefined,
    link: TicketLinkData | undefined, now = Date.now()): Matches | undefined {
    if (!valid || !isBookingFeedCurrent(importedAt, now) || !schedule?.weeks) return;
    const listing = feed.shows?.[showId];
    if (!listing?.byCurtain || !listing.showtimes || !sameProduct(listing.todaytixId, link)) return;

    const repeated = duplicateIds(Object.values(listing.byCurtain));
    const legacyRepeats = duplicateIds(Object.values(listing.showtimes).flatMap(day => Object.values(day ?? {})));
    const showtimes: TodayTixShowtimeData['showtimes'] = {};
    for (const [monday, week] of Object.entries(schedule.weeks)) {
      if (!/^\d{8}$/.test(monday) || !Array.isArray(week) || week.length !== 7) continue;
      const start = addDaysToYyyymmdd(monday, 0);
      if (start.replace(/-/g, '') !== monday || new Date(start + 'T00:00:00Z').getUTCDay() !== 1) continue;
      week.forEach((day, index) => {
        if (!day || day.m === day.e) return;
        // Use the same civil date as ShowtimesCard, never convert a venue clock to UTC.
        const date = addDaysToYyyymmdd(monday, index);
        for (const slot of ['m', 'e'] as const) {
          const time = day[slot];
          if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) continue;
          // Do not turn a previously generic ticket link into a direct checkout.
          const previous = listing.showtimes[date]?.[slot];
          if (!previous || !Number.isSafeInteger(previous) || previous < 1 || legacyRepeats.has(previous)) continue;
          const id = listing.byCurtain![date + 'T' + time];
          if (Number.isSafeInteger(id) && id > 0 && !repeated.has(id)) (showtimes[date] ??= {})[slot] = id;
        }
      });
    }
    if (Object.keys(showtimes).length) return { todaytixId: listing.todaytixId, showtimes, importedAt };
  };
}
