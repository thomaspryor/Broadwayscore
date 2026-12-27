// Showtime picker logic with no data imports, so browser code can use it
// without bundling the schedule files (BRO-9241). Server code uses the same
// functions through data-showtimes.ts.

import type { ShowSchedule } from './data-types';

/** "2026-09-14" → Monday-of-week as "20260914" (bwayrush schedule key format). */
export function mondayOfWeekYyyymmdd(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const day = dt.getDay(); // 0=Sun..6=Sat
  dt.setDate(dt.getDate() + (day === 0 ? -6 : 1 - day));
  return `${dt.getFullYear()}${String(dt.getMonth() + 1).padStart(2, '0')}${String(dt.getDate()).padStart(2, '0')}`;
}

/** "2026-09-14" → weekday index matching WeekSchedule's Mon=0..Sun=6 order. */
export function weekdayIndexMonFirst(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const day = new Date(y, m - 1, d).getDay(); // 0=Sun..6=Sat
  return day === 0 ? 6 : day - 1;
}

/** Generic curtain times used when the real schedule doesn't cover this date. */
const GENERIC_SLOT_TIME: Record<'matinee' | 'evening', string> = {
  matinee: '14:00',
  evening: '19:00',
};

/** Showtime lookups over one show's live schedule (undefined = no schedule listed for it). */
export function createShowtimeCalculations(schedule: ShowSchedule | undefined, currentMonday: string) {
  /**
   * Resolve a "HH:MM" default for a matinee/evening pick on a specific planned
   * date. Prefers the actual scheduled time for that weekday (bwayrush only
   * publishes a few weeks out, so most far-future dates miss and fall back to a
   * generic convention) — either way the picker still saves a real curtain_time,
   * and the user can always override via the custom-time tier.
   *
   * Callers that can act on it should check isKnownDarkForSlot() first — this
   * function alone can't distinguish "no schedule data" from "the show is
   * confirmed dark that day" (e.g. the near-universal Broadway Monday dark
   * night), so used blindly it would fabricate a plausible-looking time for a
   * performance that isn't happening.
   */
  function resolveShowtimeDefault(showId: string, date: string, slot: 'matinee' | 'evening', history?: ShowSchedule): string {
    const scheduled = scheduledTime(showId, date, slot, history);
    return scheduled || GENERIC_SLOT_TIME[slot];
  }

  /**
   * True only when we have real schedule coverage for this exact date AND that
   * slot is explicitly dark — never true for an uncovered date (bwayrush's
   * rolling few-week window means "no data" is the common case, not "dark").
   */
  function isKnownDarkForSlot(showId: string, date: string, slot: 'matinee' | 'evening'): boolean {
    // Live schedule only: an empty day in the past-week archive means "no
    // performance known" (rebuilt mid-week listings drop past days), never a
    // confirmed dark slot, so it must not strike out a performance (BRO-6877).
    const day = dayFor(showId, date);
    if (!day) return false;
    return (slot === 'matinee' ? day.m : day.e) === null;
  }

  /** The real scheduled "HH:MM" for this slot on this date, or null (uncovered date, or dark). */
  function scheduledShowtime(showId: string, date: string, slot: 'matinee' | 'evening', history?: ShowSchedule): string | null {
    return scheduledTime(showId, date, slot, history);
  }

  /**
   * When the schedule covers this date and only one performance plays, that
   * slot (BRO-6783 auto-select); otherwise null.
   */
  function onlyPerformanceSlot(showId: string, date: string): 'matinee' | 'evening' | null {
    const m = scheduledTime(showId, date, 'matinee');
    const e = scheduledTime(showId, date, 'evening');
    if (m && !e && isKnownDarkForSlot(showId, date, 'evening')) return 'matinee';
    if (e && !m && isKnownDarkForSlot(showId, date, 'matinee')) return 'evening';
    return null;
  }

  /**
   * True when only the past-week archive (BRO-6877,
   * /data/show-schedule-history.json) can cover this date: a week that has
   * started that the live schedule no longer carries for this show (a past
   * week, or a show that closed this week).
   */
  function needsScheduleHistory(showId: string, date: string): boolean {
    if (!date) return false;
    const key = mondayOfWeekYyyymmdd(date);
    return key <= currentMonday && !schedule?.weeks[key];
  }

  /**
   * The day's {m, e} from the live schedule, else from the past-week archive
   * the caller loaded for this show (optional; never bundled).
   */
  function dayFor(showId: string, date: string, history?: ShowSchedule) {
    const key = mondayOfWeekYyyymmdd(date);
    const idx = weekdayIndexMonFirst(date);
    return schedule?.weeks[key]?.[idx] ?? history?.weeks[key]?.[idx];
  }

  function scheduledTime(showId: string, date: string, slot: 'matinee' | 'evening', history?: ShowSchedule): string | null {
    const day = dayFor(showId, date, history);
    return (slot === 'matinee' ? day?.m : day?.e) ?? null;
  }

  return { resolveShowtimeDefault, isKnownDarkForSlot, scheduledShowtime, onlyPerformanceSlot, needsScheduleHistory };
}
