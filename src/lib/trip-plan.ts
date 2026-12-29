/**
 * Trip planner (BRO-10206): which of someone's To See shows play on each day of
 * a trip, best reviewed first. Pure: no clock, no storage, no network, so the
 * page and tests/unit/trip-plan.test.ts share it and the iPhone app mirrors it.
 *
 * It reads one city file (public/data/trip/<city>.json, built by
 * src/lib/trip-data.ts): a what's-playing index over every running or announced
 * show in that city, plus one compact row per show in the same order, which is
 * already best reviewed first.
 */
import { NO_TIME, addDays, playingOn, runsOn, type PlayingIndex } from './whats-playing';

export type TripCity = 'new-york' | 'london';

export const TRIP_CITIES: readonly { value: TripCity; label: string }[] = [
  { value: 'new-york', label: 'New York' },
  { value: 'london', label: 'London' },
];

/** The longest trip the planner lays out day by day. */
export const MAX_TRIP_DAYS = 21;
/** How far ahead a trip may start. */
export const TRIP_HORIZON_DAYS = 365;
/** Today plus three nights, the trip shown before any date is picked. */
const DEFAULT_EXTRA_DAYS = 3;

/** One show in a city file. Same order as the index's `ids`. */
export interface TripShow {
  id: string;
  slug: string;
  title: string;
  venue: string;
  poster?: string;
  category: string;
  status: string;
  /** The Critic Score the site displays; absent where it shows TBD. */
  score?: number;
  previewsStartDate?: string;
  openingDate?: string;
  closingDate?: string;
}

export interface TripCityFile {
  v: 1;
  generatedAt: string;
  city: TripCity;
  index: PlayingIndex;
  shows: TripShow[];
}

/** The To See fields the planner reads (a WatchlistEntry satisfies it). */
export interface TripEntry {
  show_id: string;
  planned_date: string | null;
  time_slot: 'matinee' | 'evening' | 'custom' | null;
  curtain_time: string | null;
}

export interface TripRow {
  show: TripShow;
  /** "HH:MM", NO_TIME (plays, clock time not posted) or null (no such performance). */
  m: string | null;
  e: string | null;
  /** The visitor's own plan for this day; null when the show is only an option. */
  plan: Pick<TripEntry, 'time_slot' | 'curtain_time'> | null;
  /** The other trip day this show is planned for, when it is not this one. */
  plannedFor: string | null;
}

export interface TripDay {
  day: string;
  rows: TripRow[];
  /** One of their shows may play this day, but its times are not posted. */
  unknown: boolean;
}

export type NotPlayingReason =
  | { kind: 'opens'; date: string }
  | { kind: 'closed'; date: string }
  | { kind: 'dark' };

export interface TripPlan {
  days: TripDay[];
  /** Running on these dates, but some or all days have no posted times. */
  unposted: { show: TripShow; partial: boolean }[];
  /** Already planned for a date outside the trip. */
  elsewhere: { show: TripShow; date: string }[];
  /** In this city, but not on these dates. */
  notPlaying: { show: TripShow; reason: NotPlayingReason }[];
  /** Shows with a performance, or a plan, on at least one day. */
  playingCount: number;
  /** How many of their shows are in this city at all. */
  cityCount: number;
}

/** A real calendar day: "2027-02-31" is refused, as a link can carry anything. */
const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const dayOf = (s: string | undefined): string | null => {
  const d = (s || '').slice(0, 10);
  return isDay(d) ? d : null;
};

/** Every day of the trip, first to last, never more than MAX_TRIP_DAYS. */
export function tripDays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < MAX_TRIP_DAYS; d = addDays(d, 1)) out.push(d);
  return out;
}

/**
 * Two dates that always make a trip: from today on, in order, at most
 * MAX_TRIP_DAYS long. A missing or unusable date falls back to the default trip.
 * When `from` moves past `to`, the trip keeps its length.
 */
export function normalizeTrip(
  wanted: { from?: string | null; to?: string | null },
  today: string,
  lastDay: string,
  previous?: { from: string; to: string },
): { from: string; to: string } {
  // `lastDay` is the last day a trip may start; it may still run its full length from there.
  const until = (last: string) => (d: string) => (d < today ? today : d > last ? last : d);
  const from = until(lastDay)(isDay(wanted.from) ? wanted.from : today);
  const clamp = until(addDays(lastDay, MAX_TRIP_DAYS - 1));
  let to = isDay(wanted.to) ? clamp(wanted.to) : clamp(addDays(from, DEFAULT_EXTRA_DAYS));
  if (to < from) {
    const extra = previous && previous.to >= previous.from ? tripDays(previous.from, previous.to).length - 1 : 0;
    to = clamp(addDays(from, extra));
  }
  const max = addDays(from, MAX_TRIP_DAYS - 1);
  return { from, to: to > max ? max : to };
}

/** The city that holds more of this person's To See shows; New York on a tie. */
export function defaultCity(entries: readonly { show_id: string }[], files: Partial<Record<TripCity, TripCityFile>>): TripCity {
  const count = (city: TripCity) => {
    const ids = new Set(files[city]?.index.ids ?? []);
    return entries.filter((e) => ids.has(e.show_id)).length;
  };
  return count('london') > count('new-york') ? 'london' : 'new-york';
}

/** Why a show in this city has nothing on the trip's dates. */
function whyNot(show: TripShow, from: string, to: string): NotPlayingReason {
  const first = dayOf(show.previewsStartDate) ?? dayOf(show.openingDate);
  const last = dayOf(show.closingDate);
  if (first && first > to) return { kind: 'opens', date: first };
  if (last && last < from) return { kind: 'closed', date: last };
  return { kind: 'dark' };
}

/**
 * Lays the visitor's To See shows out over the trip.
 *
 * Every day lists every show that plays it, best reviewed first, planned or
 * not: a tap marks a time and nothing on the page moves. Entries whose planned
 * date is before `today` are skipped: that visit has happened. Shows missing
 * from the city file (another city, closed, no dates yet) are left out, never
 * called "not playing".
 */
export function buildTrip(
  file: TripCityFile,
  entries: readonly TripEntry[],
  trip: { from: string; to: string },
  today: string,
): TripPlan {
  const byId = new Map(file.shows.map((s, i) => [s.id, { show: s, order: i }]));
  // What the index says for each day, once: id -> times, and the ids it cannot answer for.
  const days = tripDays(trip.from, trip.to).map((day) => {
    const a = playingOn(file.index, day);
    return { day, rows: [] as TripRow[], unknown: false, playing: new Map(a.playing.map((p) => [p.id, p])), covered: a.status === 'ok', unposted: new Set(a.unposted) };
  });

  const plan: TripPlan = { days: [], unposted: [], elsewhere: [], notPlaying: [], playingCount: 0, cityCount: 0 };
  const seen = new Set<string>();
  const mine = entries
    .filter((e) => byId.has(e.show_id) && !seen.has(e.show_id) && !!seen.add(e.show_id))
    .filter((e) => !(isDay(e.planned_date) && e.planned_date < today))
    .sort((a, b) => byId.get(a.show_id)!.order - byId.get(b.show_id)!.order);
  plan.cityCount = mine.length;

  for (const entry of mine) {
    const { show } = byId.get(entry.show_id)!;
    const planned = isDay(entry.planned_date) ? entry.planned_date : null;
    if (planned && !days.some((d) => d.day === planned)) { plan.elsewhere.push({ show, date: planned }); continue; }
    let posted = 0;
    let unknown = 0;
    for (const d of days) {
      const p = d.playing.get(show.id);
      const own = d.day === planned ? { time_slot: entry.time_slot, curtain_time: entry.curtain_time } : null;
      if (p || own) {
        d.rows.push({ show, m: p?.m ?? null, e: p?.e ?? null, plan: own, plannedFor: own ? null : planned });
        posted += 1;
      } else if (runsOn(show, d.day) && (!d.covered || d.unposted.has(show.id))) {
        // A day past the posted listings, or one nobody has posted, is unknown for every running show.
        d.unknown = true;
        unknown += 1;
      }
    }
    if (posted > 0) plan.playingCount += 1;
    // Once it is planned, its other days no longer matter.
    if (planned) continue;
    if (unknown > 0) plan.unposted.push({ show, partial: posted > 0 });
    else if (posted === 0) plan.notPlaying.push({ show, reason: whyNot(show, trip.from, trip.to) });
  }

  plan.days = days.map(({ day, rows, unknown }) => ({ day, rows, unknown }));
  return plan;
}

export interface TripChoice {
  /** null = the visitor planned the day without a time. */
  slot: 'matinee' | 'evening' | 'custom' | null;
  /** "HH:MM", or null when only the slot is known. */
  time: string | null;
  picked: boolean;
}

/**
 * The times to offer on a row: the posted ones, plus the visitor's own plan when
 * it is not among them (a day with no time, a custom time, or a posted time that
 * has changed since they picked it).
 */
export function tripChoices(row: TripRow): TripChoice[] {
  const slot = row.plan?.time_slot ?? null;
  const own = row.plan?.curtain_time?.slice(0, 5) ?? null;
  const out: TripChoice[] = [];
  if (row.m) out.push({ slot: 'matinee', time: row.m === NO_TIME ? null : row.m, picked: false });
  if (row.e) out.push({ slot: 'evening', time: row.e === NO_TIME ? null : row.e, picked: false });
  if (row.plan) {
    // Same clock time, whatever its slot is called; else same slot, when either side has no clock time.
    const mine = (own && out.find((c) => c.time === own)) || (slot && out.find((c) => c.slot === slot && (!own || !c.time)));
    if (mine) mine.picked = true;
    else out.unshift({ slot, time: own, picked: true });
  }
  return out;
}

/** The To See fields to save for a tapped time; tapping the picked one clears the plan. */
export function planFieldsFor(day: string, choice: TripChoice): Pick<TripEntry, 'planned_date' | 'time_slot' | 'curtain_time'> {
  if (choice.picked) return { planned_date: null, time_slot: null, curtain_time: null };
  return { planned_date: day, time_slot: choice.slot, curtain_time: choice.time ? `${choice.time}:00` : null };
}
