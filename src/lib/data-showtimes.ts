// Showtimes / weekly schedule data module
// Imports: show-schedules.json (~small) for weekly performance schedules

import type { ShowSchedule } from './data-types';
import { createShowtimeCalculations } from './showtime-calculations';
import scheduleData from '../../data/show-schedules.json';
import showtimeIdsData from '../../data/todaytix-showtimes.json';

interface ScheduleFile {
  lastUpdated: string;
  source: string;
  currentMonday: string;
  shows: Record<string, ShowSchedule>;
  /** Shows whose times came from a ticket seller, not the Broadway schedule source. */
  supplements?: Record<string, unknown>;
}

const schedules = scheduleData as unknown as ScheduleFile;

/**
 * Get schedule data for a specific show by ID
 */
export function getShowSchedule(showId: string): ShowSchedule | undefined {
  // hasOwn: ids like "constructor" or "__proto__" would otherwise return Object internals.
  if (!Object.hasOwn(schedules.shows, showId)) return undefined;
  const schedule = schedules.shows[showId];
  return schedules.supplements && Object.hasOwn(schedules.supplements, showId) ? { ...schedule, fromSeller: true } : schedule;
}

/**
 * Get the current Monday date string (YYYYMMDD)
 */
export function getScheduleCurrentMonday(): string {
  return schedules.currentMonday;
}

/**
 * Get last updated timestamp
 */
export function getScheduleLastUpdated(): string {
  return schedules.lastUpdated;
}

// ─── TodayTix showtime IDs (for deep links) ─────────────

export interface TodayTixShowtimeData {
  todaytixId: number;
  showtimes: Record<string, { m?: number; e?: number }>;
}

interface ShowtimeIdsFile {
  lastUpdated: string;
  shows: Record<string, TodayTixShowtimeData>;
}

const showtimeIds = showtimeIdsData as unknown as ShowtimeIdsFile;

/**
 * Get TodayTix showtime IDs for a specific show.
 * Called in the server component (page.tsx) and passed as a prop to ShowtimesCard.
 */
export function getShowShowtimeIds(showId: string): TodayTixShowtimeData | undefined {
  // Only the daypart IDs belong in props. The feed's byCurtain index is
  // for server lookups and can be much larger than the visible week.
  const row = Object.hasOwn(showtimeIds.shows, showId) ? showtimeIds.shows[showId] : undefined;
  return row && { todaytixId: row.todaytixId, showtimes: row.showtimes };
}

// ─── Showtime picker defaults ─────────────────────────────
// The logic lives in showtime-calculations.ts (no data imports), so browser code can use it.

const calculations = (showId: string) => createShowtimeCalculations(getShowSchedule(showId), schedules.currentMonday);
export { mondayOfWeekYyyymmdd, weekdayIndexMonFirst } from './showtime-calculations';
export const resolveShowtimeDefault: ReturnType<typeof createShowtimeCalculations>['resolveShowtimeDefault'] = (id, date, slot, history) => calculations(id).resolveShowtimeDefault(id, date, slot, history);
export const isKnownDarkForSlot: ReturnType<typeof createShowtimeCalculations>['isKnownDarkForSlot'] = (id, date, slot) => calculations(id).isKnownDarkForSlot(id, date, slot);
export const scheduledShowtime: ReturnType<typeof createShowtimeCalculations>['scheduledShowtime'] = (id, date, slot, history) => calculations(id).scheduledShowtime(id, date, slot, history);
export const onlyPerformanceSlot = (id: string, date: string) => calculations(id).onlyPerformanceSlot(id, date);
export const needsScheduleHistory = (id: string, date: string) => calculations(id).needsScheduleHistory(id, date);
