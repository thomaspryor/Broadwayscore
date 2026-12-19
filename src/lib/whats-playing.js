// Pick-a-date page (BRO-9584): which shows play on a chosen day.
//
// Pure decision functions, shared by the server page (builds the compact index),
// the browser component (reads it) and tests/unit/whats-playing.test.mjs.
// CommonJS on purpose, like browse-sort.js: tsconfig has allowJs, so the .tsx
// files import the named exports, and plain `node --test` can load it too.
//
// A date is not a Date: every day is a "YYYY-MM-DD" string so no function here
// depends on the machine's time zone. Only nyToday() reads a clock, and it takes
// the instant as an argument.

'use strict';

const NY_TZ = 'America/New_York';
/** The strip shows today plus this many days (14 chips in total). */
const STRIP_DAYS = 14;
/** The index covers this many days from its start; later days read "not posted yet". */
const HORIZON_DAYS = 90;
/**
 * Index size cap (bytes of JSON) enforced by the unit test. The page's real
 * index (about 120 Broadway + Off-Broadway shows) is about 60KB; the cap is the
 * worst case of every scheduled show on the site, West End included.
 */
const INDEX_MAX_BYTES = 200 * 1024;

/**
 * @typedef {{ from: string, last: string, ids: string[], days: Record<string, { p: Array<[number, string | null, string | null]>, u: number[], n: number }> }} PlayingIndex
 */

const pad = (n) => String(n).padStart(2, '0');
const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** The calendar day in New York at this instant, "YYYY-MM-DD". */
function nyToday(now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: NY_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** "YYYY-MM-DD" plus n days (n may be negative), by UTC arithmetic: no DST, no local zone. */
function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** Weekday index, Monday=0 .. Sunday=6 (the order of a schedule week). */
function weekdayMonFirst(day) {
  const [y, m, d] = day.split('-').map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

/** The Monday of this day's week as "YYYYMMDD" (the show-schedules.json week key). */
function mondayKey(day) {
  return addDays(day, -weekdayMonFirst(day)).replace(/-/g, '');
}

/** The strip: today first, then the next days. */
function stripDays(today, count = STRIP_DAYS) {
  return Array.from({ length: count }, (_, i) => addDays(today, i));
}

/**
 * Does this run include the day? Previews count; the closing day counts. A show
 * with no known first performance is judged by its closing date alone.
 * show: { status, previewsStartDate?, openingDate?, closingDate? }
 */
function runsOn(show, day) {
  if (!show || show.status === 'closed') return false;
  // A date that is not YYYY-MM-DD ("Spring 2027", a bare year) is unknown, not a bound.
  const first = (show.previewsStartDate || show.openingDate || '').slice(0, 10);
  const last = (show.closingDate || '').slice(0, 10);
  if (isDay(first) && day < first) return false;
  if (isDay(last) && day > last) return false;
  return true;
}

/**
 * What the schedule says about one show on one day.
 *   'posted'  the week is held and at least one performance plays: { m, e }
 *   'dark'    the week is held and nothing plays
 *   'unknown' the week is not held (a gap, or past the posted weeks)
 * schedule: { weeks: { YYYYMMDD: [{m,e} x 7] } } or undefined
 */
function dayState(schedule, day) {
  const week = schedule && schedule.weeks && schedule.weeks[mondayKey(day)];
  const entry = week && week[weekdayMonFirst(day)];
  if (!entry) return { state: 'unknown' };
  if (!entry.m && !entry.e) return { state: 'dark' };
  return { state: 'posted', m: entry.m || null, e: entry.e || null };
}

/**
 * Compact per-day index for the browser.
 *   { from, last, ids: [showId...], days: { 'YYYY-MM-DD': { p: [[i, m, e], ...], u: [i, ...], n: covered } } }
 * i = position in `ids`. p = shows with a performance, u = running shows with
 * no posted schedule that day, n = running shows whose schedule is held (posted
 * or dark). Dark days are only counted in n, never listed. `last` is the final
 * day indexed: the last day with any held week, capped at HORIZON_DAYS from
 * `from`. Beyond that the page says "not posted yet".
 * shows: [{ id, status, previewsStartDate?, openingDate?, closingDate? }]
 * getSchedule: (id) => schedule | undefined
 */
/**
 * @param {Array<{ id: string, status: string, previewsStartDate?: string | null, openingDate?: string | null, closingDate?: string | null }>} shows
 * @param {(id: string) => any} getSchedule
 * @param {string} from
 * @returns {PlayingIndex}
 */
function buildIndex(shows, getSchedule, from) {
  const schedules = new Map(shows.map((s) => [s.id, getSchedule(s.id)]));
  const cap = addDays(from, HORIZON_DAYS);
  let last = from;
  for (const sch of schedules.values()) {
    for (const key of Object.keys((sch && sch.weeks) || {})) {
      const end = addDays(`${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6, 8)}`, 6);
      if (end > last) last = end;
    }
  }
  if (last > cap) last = cap;
  const ids = shows.map((s) => s.id);
  const pos = new Map(ids.map((id, i) => [id, i]));
  /** @type {PlayingIndex['days']} */
  const days = {};
  for (let day = from; day <= last; day = addDays(day, 1)) {
    const p = [];
    const u = [];
    let n = 0;
    for (const show of shows) {
      if (!runsOn(show, day)) continue;
      const st = dayState(schedules.get(show.id), day);
      if (st.state === 'unknown') u.push(pos.get(show.id));
      else {
        n += 1;
        if (st.state === 'posted') p.push([pos.get(show.id), st.m, st.e]);
      }
    }
    days[day] = { p, u, n };
  }
  return { from, last, ids, days };
}

/**
 * The browser's answer for one day and one time-of-day filter.
 *   status 'not-posted': nothing held for that day (before `from`, after `last`,
 *     or no running show has a held week): say so, do not show an empty list.
 *   status 'ok': playing = [{ id, m, e }], unposted = ids of running shows whose
 *     times are not posted that day. slot: 'any' | 'm' | 'e'.
 */
/**
 * @param {PlayingIndex} index
 * @param {string} day
 * @param {'any' | 'm' | 'e'} [slot]
 * @returns {{ status: 'ok' | 'not-posted', playing: Array<{ id: string, m: string | null, e: string | null }>, unposted: string[] }}
 */
function playingOn(index, day, slot = 'any') {
  const entry = isDay(day) && index.days[day];
  if (!entry || entry.n === 0) return { status: 'not-posted', playing: [], unposted: [] };
  const playing = entry.p
    .filter(([, m, e]) => (slot === 'm' ? !!m : slot === 'e' ? !!e : true))
    .map(([i, m, e]) => ({ id: index.ids[i], m, e }));
  return { status: 'ok', playing, unposted: entry.u.map((i) => index.ids[i]) };
}

/** "14:00" -> "2:00 PM". */
function formatTime(t) {
  const [h, m] = t.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${pad(m)} ${h >= 12 ? 'PM' : 'AM'}`;
}

/** The card's info line: "2:00 PM and 8:00 PM". With a slot filter, only that slot. */
function curtainLabel(m, e, slot = 'any') {
  const times = [];
  if (m && slot !== 'e') times.push(formatTime(m));
  if (e && slot !== 'm') times.push(formatTime(e));
  return times.join(' and ');
}

/** Size of the index as the browser receives it (JSON bytes). */
function indexBytes(index) {
  return Buffer.byteLength(JSON.stringify(index), 'utf8');
}

module.exports = {
  NY_TZ, STRIP_DAYS, HORIZON_DAYS, INDEX_MAX_BYTES,
  nyToday, addDays, weekdayMonFirst, mondayKey, stripDays,
  runsOn, dayState, buildIndex, playingOn, formatTime, curtainLabel, indexBytes,
};
