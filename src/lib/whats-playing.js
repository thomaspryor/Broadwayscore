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
/**
 * How far ahead a visitor may pick a day (BRO-9793). It used to be 180 days, so a
 * July pick made in December was silently dropped (iPhone Safari ignores the
 * picker's max) and the page stayed on today.
 */
const PICK_HORIZON_DAYS = 730;
/**
 * The index covers every pickable day (plus one: it starts the day before the build).
 * Shows sell a year or more ahead, so a shorter index calls posted performances "not
 * posted". It still ends at the last posted day; later days list scheduled shows.
 */
const HORIZON_DAYS = PICK_HORIZON_DAYS + 1;
/**
 * Index size cap (bytes of JSON) enforced by the unit test. The page's real
 * index (about 120 Broadway + Off-Broadway shows) is about 80KB; the cap is the
 * worst case of every scheduled show in one city (New York or London).
 */
const INDEX_MAX_BYTES = 200 * 1024;

/**
 * A performance in the index is [showPosition, flags, timesPosition]: flags
 * 1 = matinee, 2 = evening; timesPosition points into `t`, the table of distinct
 * [matineeTime, eveningTime] pairs (null = plays, clock time not posted).
 * A day's `u` points into `us`, the table of distinct lists of running shows with
 * no posted times: far-off days share one long list, so it is stored once.
 * @typedef {{ from: string, last: string, ids: string[], t: Array<[string | null, string | null]>, us: number[][], days: Record<string, { p: Array<[number, number, number]>, u: number, n: number }> }} PlayingIndex
 */

/** Marks a slot that plays on a day whose clock time is not posted. */
const NO_TIME = '*';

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

const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const WEEKDAY_ALIASES = {
  mon: 0, monday: 0, tue: 1, tues: 1, tuesday: 1, wed: 2, weds: 2, wednesday: 2,
  thu: 3, thur: 3, thurs: 3, thursday: 3, fri: 4, friday: 4, sat: 5, saturday: 5, sun: 6, sunday: 6,
};
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The first day on or after `today` that falls on this weekday (Monday=0). */
function nextWeekday(today, weekday) {
  return addDays(today, (weekday - weekdayMonFirst(today) + 7) % 7);
}

const validDate = (y, m, d) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};

/**
 * Turns a phrase into a day: "tonight", "today", "tomorrow", a weekday name or
 * abbreviation (the next one, today included), "dec 26", "december 26th", "12/26",
 * and with allowIso a "YYYY-MM-DD". A month and day already past this year mean
 * next year. Returns { day, kind } or null when it is not a day, or the day is
 * before today or past the pick horizon. Used by the ?day= link and the header search.
 * @param {string} text
 * @param {string} today "YYYY-MM-DD" in New York
 * @param {{ allowIso?: boolean }} [opts]
 * @returns {{ day: string, kind: 'today' | 'tonight' | 'tomorrow' | 'weekday' | 'date' } | null}
 */
function parseDay(text, today, opts = {}) {
  if (typeof text !== 'string' || !isDay(today)) return null;
  const q = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!q || q.length > 30) return null;
  let hit = null;
  if (q === 'today' || q === 'tonight') hit = { day: today, kind: q };
  else if (q === 'tomorrow') hit = { day: addDays(today, 1), kind: 'tomorrow' };
  else if (Object.prototype.hasOwnProperty.call(WEEKDAY_ALIASES, q)) hit = { day: nextWeekday(today, WEEKDAY_ALIASES[q]), kind: 'weekday' };
  else {
    let y = null, mo = null, d = null, m;
    if (opts.allowIso && (m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(q))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
    else if ((m = /^([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?$/.exec(q))) {
      const i = MONTHS.indexOf(m[1].slice(0, 3));
      if (i >= 0 && (m[1].length === 3 || /^(january|february|march|april|may|june|july|august|september|october|november|december|sept)$/.test(m[1]))) { mo = i + 1; d = +m[2]; }
    } else if ((m = /^(\d{1,2})\/(\d{1,2})$/.exec(q))) { mo = +m[1]; d = +m[2]; }
    if (mo !== null) {
      if (y === null) {
        y = +today.slice(0, 4);
        if (`${y}-${pad(mo)}-${pad(d)}` < today) y += 1;
      }
      if (validDate(y, mo, d)) hit = { day: `${y}-${pad(mo)}-${pad(d)}`, kind: 'date' };
    }
  }
  if (!hit || hit.day < today || hit.day > lastPickableDay(today)) return null;
  return hit;
}

/** "Tonight", "Today", "Tomorrow" or "Saturday, December 26": how the day reads in the search row. */
function dayLabel(parsed) {
  if (parsed.kind === 'tonight') return 'tonight';
  if (parsed.kind === 'today') return 'today';
  if (parsed.kind === 'tomorrow') return 'tomorrow';
  return new Date(`${parsed.day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

/** The shareable link for a day: ?day=YYYY-MM-DD. */
function dayHref(day) {
  return `/browse/whats-playing?day=${day}`;
}

/**
 * What the address bar should do after the picked day changes: 'set' (write ?day=),
 * 'delete' (drop it) or 'none'. The plain page treats today as "no param"; a landing
 * page (it has a preset) needs an explicit ?day= for any day but its own preset day.
 * @param {{ day: string, today: string, presetDay: string | null, hasParam: boolean }} a
 * @returns {'set' | 'delete' | 'none'}
 */
function urlDayAction({ day, today, presetDay, hasParam }) {
  if (presetDay) return day === presetDay ? (hasParam ? 'delete' : 'none') : 'set';
  if (day === today) return hasParam ? 'delete' : 'none';
  return 'set';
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
 * What the data says about one show on one day.
 *   'posted'  something plays: { m, e }, each a "HH:MM" curtain time, NO_TIME
 *             (plays, clock time not posted) or null (no such performance)
 *   'dark'    the day is covered and nothing plays
 *   'unknown' the day is not covered (a gap, or past what is posted)
 * Two sources. showtimes (ticket listings, { 'YYYY-MM-DD': { m?, e? } }) says
 * which slots play on every day between its first and last listed day (the
 * schedule can add a slot the listings dropped). Outside that range the schedule
 * alone answers, and a day neither covers is unknown. schedule ({ weeks: { YYYYMMDD: [{m,e} x 7] } }) adds the clock times, and
 * stands in alone for a show with no ticket listings. The page stays correct,
 * minus clock times, if the schedule file is empty.
 */
function dayState(schedule, day, showtimes) {
  const sched = schedule && schedule.weeks && schedule.weeks[mondayKey(day)];
  const slots = sched && sched[weekdayMonFirst(day)];
  const keys = showtimes ? Object.keys(showtimes).filter(isDay).sort() : [];
  if (keys.length > 0 && day >= keys[0] && day <= keys[keys.length - 1]) {
    // A listed day with no seats left may be missing from the listings while the
    // schedule still has the show playing, so either source can say a slot plays.
    const listed = showtimes[day] || {};
    const m = listed.m ? (slots && slots.m) || NO_TIME : (slots && slots.m) || null;
    const e = listed.e ? (slots && slots.e) || NO_TIME : (slots && slots.e) || null;
    if (!m && !e) return { state: 'dark' };
    return { state: 'posted', m, e };
  }
  if (!slots) return { state: 'unknown' };
  if (!slots.m && !slots.e) return { state: 'dark' };
  return { state: 'posted', m: slots.m || null, e: slots.e || null };
}

/**
 * Compact per-day index for the browser.
 *   { from, last, ids: [showId...], days: { 'YYYY-MM-DD': { p: [[i, m, e], ...], u: position in `us`, n: covered } } }
 * i = position in `ids`. p = shows with a performance, u = running shows with
 * no posted schedule that day, n = running shows whose schedule is held (posted
 * or dark). Dark days are only counted in n, never listed. `last` is the final
 * day indexed: the last day with any held week, capped at HORIZON_DAYS from
 * `from`. Beyond that the page says "not posted yet".
 * shows: [{ id, status, previewsStartDate?, openingDate?, closingDate? }]
 * getSchedule: (id) => schedule | undefined (clock times)
 * getShowtimes: (id) => { 'YYYY-MM-DD': { m?, e? } } | undefined (which days play)
 */
/**
 * @param {Array<{ id: string, status: string, previewsStartDate?: string | null, openingDate?: string | null, closingDate?: string | null }>} shows
 * @param {(id: string) => any} getSchedule
 * @param {string} from
 * @param {(id: string) => any} [getShowtimes]
 * @returns {PlayingIndex}
 */
function buildIndex(shows, getSchedule, from, getShowtimes = () => undefined) {
  const schedules = new Map(shows.map((s) => [s.id, getSchedule(s.id)]));
  const listings = new Map(shows.map((s) => [s.id, getShowtimes(s.id)]));
  const cap = addDays(from, HORIZON_DAYS);
  let last = from;
  for (const sch of schedules.values()) {
    for (const key of Object.keys((sch && sch.weeks) || {})) {
      const end = addDays(`${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6, 8)}`, 6);
      if (end > last) last = end;
    }
  }
  for (const lst of listings.values()) {
    for (const d of Object.keys(lst || {})) if (isDay(d) && d > last) last = d;
  }
  if (last > cap) last = cap;
  const ids = shows.map((s) => s.id);
  const pos = new Map(ids.map((id, i) => [id, i]));
  /** @type {PlayingIndex['t']} */
  const t = [];
  const tPos = new Map();
  /** @type {PlayingIndex['us']} */
  const us = [];
  const uPos = new Map();
  /** @type {PlayingIndex['days']} */
  const days = {};
  for (let day = from; day <= last; day = addDays(day, 1)) {
    const p = [];
    const u = [];
    let n = 0;
    for (const show of shows) {
      if (!runsOn(show, day)) continue;
      const st = dayState(schedules.get(show.id), day, listings.get(show.id));
      if (st.state === 'unknown') u.push(pos.get(show.id));
      else {
        n += 1;
        if (st.state === 'posted') {
          const m = st.m === NO_TIME ? null : st.m;
          const e = st.e === NO_TIME ? null : st.e;
          const key = `${m || ''}|${e || ''}`;
          if (!tPos.has(key)) { tPos.set(key, t.length); t.push([m, e]); }
          p.push([pos.get(show.id), (st.m ? 1 : 0) | (st.e ? 2 : 0), tPos.get(key)]);
        }
      }
    }
    const uKey = u.join(',');
    if (!uPos.has(uKey)) { uPos.set(uKey, us.length); us.push(u); }
    days[day] = { p, u: uPos.get(uKey), n };
  }
  return { from, last, ids, t, us, days };
}

/**
 * The browser's answer for one day and one time-of-day filter.
 *   status 'not-posted': nothing held for that day (before `from`, after `last`,
 *     or no running show has a held week): say so, do not show an empty list.
 *   status 'ok': playing = [{ id, m, e }], unposted = ids of running shows whose
 *     times are not posted that day. slot: 'any' | 'm' | 'e'.
 *     m / e on a playing row: "HH:MM", NO_TIME (plays, no clock time) or null.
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
    .filter(([, flags]) => (slot === 'm' ? !!(flags & 1) : slot === 'e' ? !!(flags & 2) : true))
    .map(([i, flags, ti]) => ({
      id: index.ids[i],
      m: flags & 1 ? index.t[ti][0] || NO_TIME : null,
      e: flags & 2 ? index.t[ti][1] || NO_TIME : null,
    }));
  return { status: 'ok', playing, unposted: index.us[entry.u].map((i) => index.ids[i]) };
}

/** "14:00" -> "2:00 PM". */
function formatTime(t) {
  const [h, m] = t.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${pad(m)} ${h >= 12 ? 'PM' : 'AM'}`;
}

/**
 * The card's info line: "2:00 PM and 8:00 PM". A slot with no posted clock time
 * reads "Matinee" / "Evening" ("Matinee and evening" when neither has a time).
 * With a slot filter, only that slot.
 */
function curtainLabel(m, e, slot = 'any') {
  const parts = [];
  if (m && slot !== 'e') parts.push({ time: m === NO_TIME ? null : m, word: 'matinee' });
  if (e && slot !== 'm') parts.push({ time: e === NO_TIME ? null : e, word: 'evening' });
  if (parts.length > 0 && parts.every((x) => !x.time)) {
    const words = parts.map((x) => x.word).join(' and ');
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  return parts.map((x) => (x.time ? formatTime(x.time) : x.word[0].toUpperCase() + x.word.slice(1))).join(' and ');
}

/** Size of the index as the browser receives it (JSON bytes). */
function indexBytes(index) {
  return Buffer.byteLength(JSON.stringify(index), 'utf8');
}

/**
 * The last day the date picker may offer: the same horizon parseDay accepts, so a
 * day picked here always reopens from its shared ?day= link (a later pick used to
 * reopen as today).
 * @param {string} today "YYYY-MM-DD" in New York
 * @returns {string}
 */
function lastPickableDay(today) { return addDays(today, PICK_HORIZON_DAYS); }

/**
 * The day a date-picker value lands on. Browsers that ignore min/max (iPhone
 * Safari) can hand back any date: a past one becomes today and one past the pick
 * horizon becomes its last day, never a silently ignored pick. null = no date.
 * @param {string} value the input's "YYYY-MM-DD" (or "" when cleared)
 * @param {string} today "YYYY-MM-DD" in New York
 * @returns {string | null}
 */
function pickedDay(value, today) {
  if (!isDay(value) || !isDay(today)) return null;
  const [y, m, d] = value.split('-').map(Number);
  if (!validDate(y, m, d)) return null;
  if (value < today) return today;
  const last = lastPickableDay(today);
  return value > last ? last : value;
}

/**
 * Shows scheduled to be running on a day, for a day whose times are not posted
 * (past the index, or no schedule held): the same run test the index uses.
 * @template {{ status: string, previewsStartDate?: string | null, openingDate?: string | null, closingDate?: string | null }} S
 * @param {S[]} shows
 * @param {string} day
 * @returns {S[]}
 */
function scheduledOn(shows, day) {
  if (!isDay(day)) return [];
  return shows.filter((s) => runsOn(s, day));
}

/**
 * The time-of-day filter a parsed day phrase starts with: "tonight" means evening
 * performances, whether it came from the /tonight page or a ?day=tonight link.
 * @param {{ kind: string } | null | undefined} parsed
 * @returns {'e' | 'any'}
 */
function slotForParsed(parsed) { return parsed && parsed.kind === 'tonight' ? 'e' : 'any'; }

module.exports = {
  NY_TZ, STRIP_DAYS, HORIZON_DAYS, PICK_HORIZON_DAYS, INDEX_MAX_BYTES, NO_TIME, pickedDay, scheduledOn,
  nyToday, urlDayAction, lastPickableDay, slotForParsed, addDays, weekdayMonFirst, WEEKDAYS, nextWeekday, parseDay, dayLabel, dayHref, mondayKey, stripDays,
  runsOn, dayState, buildIndex, playingOn, formatTime, curtainLabel, indexBytes,
};
