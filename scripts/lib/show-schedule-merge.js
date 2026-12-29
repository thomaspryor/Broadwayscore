'use strict';

// BRO-10191. The two importers own complete calendars, never individual
// slots. Keep the writer and *its own* observation clock outside each row
// so that the app and show pages continue receiving just { weeks }.
const { isDeepStrictEqual } = require('node:util');
const TTL = 48 * 60 * 60 * 1000;
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const isClock = x => typeof x === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(x);
const isID = x => Number.isSafeInteger(x) && x > 0;
const { isBroadwayCategory: isBroadway } = require('./venue-classification');
const primaryStatus = new Set(['open', 'previews', 'upcoming']);

const isoDay = v => (/^\d{4}-\d{2}-\d{2}/.test(v || '') && Number.isFinite(Date.parse(v.slice(0, 10))) ? v.slice(0, 10) : null);

// The first day an upcoming run can play: its first preview, or, when only the
// opening is known, up to 60 days of previews before it. null = start unknown.
function earliestPerformance(show) {
  const previews = isoDay(show.previewsStartDate);
  if (previews) return previews;
  const opening = isoDay(show.openingDate);
  return opening && new Date(Date.parse(opening) - 60 * 86400000).toISOString().slice(0, 10);
}

// Two productions of one title can carry the same seller product (a run and
// its later return). An upcoming one takes the listings only when no other
// production on the calendar shares its product (BRO-10206). With no known
// start its dates cannot be told from a past run's, so a closed one counts too.
function sellerProductIsUnique(show, catalog) {
  const rivals = s => primaryStatus.has(s.status) || !earliestPerformance(show);
  return isID(show.todaytixId) &&
    catalog.filter(s => rivals(s) && s.todaytixId === show.todaytixId).length === 1;
}

function mondayOf(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  if (!Number.isFinite(+d) || d.toISOString().slice(0, 10) !== iso) throw Error('Invalid schedule date');
  const index = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - index);
  return { key: d.toISOString().slice(0, 10).replaceAll('-', ''), index };
}

// Seller keys are theatre-local dates. Find that day before doing UTC
// date arithmetic. A Sunday night in New York can be Monday in London.
function calendarDay(now, timeZone) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone }).format(now);
  return { today, cutoff: mondayOf(today).key };
}

function validMonday(key) {
  if (typeof key !== 'string' || !/^\d{8}$/.test(key)) return false;
  return mondayOf(key.slice(0, 4) + '-' + key.slice(4, 6) + '-' + key.slice(6)).key === key;
}

function validInstant(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

function fresh(value, now) {
  const age = now.getTime() - Date.parse(value);
  return validInstant(value) && age >= 0 && age <= TTL;
}

// The only correction this writer can currently reverse. An unknown
// marker must not be silently copied into a new generation or discarded.
const production = 'a-few-good-men-2026';
const replaced = '2027-01-06T19:00';

function validateSchedule(file) {
  if (!isObject(file?.shows) || ('currentMonday' in file && !validMonday(file.currentMonday))
      || ('supplements' in file && !isObject(file.supplements))) throw Error('Invalid show schedules');
  if ('primaryCorrections' in file && (!isDeepStrictEqual(file.primaryCorrections, { [production]: replaced }) ||
      file.shows[production]?.weeks?.['20270104']?.[2]?.e !== '20:00')) throw Error('Invalid primary correction');
  if ('pendingTimes' in file) {
    if (!isObject(file.pendingTimes)) throw Error('Invalid pending calendars');
    for (const [id, saved] of Object.entries(file.pendingTimes)) {
      if (!Object.hasOwn(file.shows, id) || !isID(saved?.product) || !validInstant(saved.observedAt) ||
          Object.hasOwn(file.supplements || {}, id)) throw Error('Invalid pending production ' + id);
      validateSchedule({ shows: { [id]: saved.row } });
    }
  }
  for (const [id, row] of Object.entries(file.shows)) {
    if (!isObject(row?.weeks)) throw Error('Invalid weeks for ' + id);
    for (const [key, week] of Object.entries(row.weeks)) {
      if (!validMonday(key) || !Array.isArray(week) || week.length !== 7 ||
          !week.every(day => isObject(day) && [day.m, day.e].every(t => t === null || isClock(t)))) {
        throw Error('Invalid schedule for ' + id + ' in ' + key);
      }
    }
  }
  for (const [id, meta] of Object.entries(file.supplements || {})) {
    if (!Object.hasOwn(file.shows, id) || !isID(meta?.product) || !validInstant(meta.observedAt)
        || !['todaytix', 'published'].includes(meta.source)) throw Error('Invalid schedule source for ' + id);
  }
}

function byWeek(dates, currentMonday) {
  const weeks = {};
  for (const [day, slots] of Object.entries(dates)) {
    const { key, index } = mondayOf(day);
    if (key < currentMonday) continue;
    weeks[key] ??= Array.from({ length: 7 }, () => ({ m: null, e: null }));
    weeks[key][index] = { m: slots.m ?? null, e: slots.e ?? null };
  }
  return { weeks };
}

function trimmed(row, currentMonday) {
  return { weeks: Object.fromEntries(Object.entries(row.weeks).filter(([key]) => key >= currentMonday)) };
}

// Only reconstruct a legacy seller row if the published slot IDs can
// all be resolved uniquely to a local time on the same date and product.
function fromIndex(entry, currentMonday) {
  if (!isObject(entry?.byCurtain) || !isObject(entry.showtimes)) return null;
  const times = new Map();
  for (const [stamp, id] of Object.entries(entry.byCurtain)) {
    if (!isID(id) || times.has(id) || stamp.length !== 16 || stamp[10] !== 'T' || !isClock(stamp.slice(11))) return null;
    times.set(id, stamp);
  }
  const dates = {};
  for (const [date, slots] of Object.entries(entry.showtimes)) {
    if (!isObject(slots) || !Object.keys(slots).length) return null;
    const day = {};
    for (const [key, id] of Object.entries(slots)) {
      const stamp = times.get(id);
      if (!['m', 'e'].includes(key) || !stamp || stamp.slice(0, 10) !== date) return null;
      day[key] = stamp.slice(11);
    }
    if (day.m && day.e && day.m >= day.e) return null;
    dates[date] = day;
  }
  return byWeek(dates, currentMonday);
}

// On Dec 29 these published performances had no sale inventory.
// Times are evidence of a performance only. Retire each list on its last
// published date. Never put showtime IDs or availability in this fallback.
const checkedAt = '2026-12-29T01:26:00.000Z';
const published = {
  // https://www.youngvic.org/whats-on/eurotrash
  // https://www.todaytix.com/london/shows/46826-eurotrash
  'eurotrash-off-west-end-2026': {
    product: 46826, until: '2027-01-09',
    times: [
      '2026-12-29T19:30', '2026-12-30T14:30', '2026-12-30T19:30', '2026-12-31T14:30',
      '2027-01-02T19:30', '2027-01-04T19:30', '2027-01-05T19:30', '2027-01-06T14:30',
      '2027-01-06T19:30', '2027-01-07T19:30', '2027-01-08T19:30', '2027-01-09T14:30',
      '2027-01-09T19:30',
    ],
  },
  // https://www.newyorktheatreguide.com/show/46309-imitation-of-life
  // https://www.todaytix.com/nyc/shows/46309-imitation-of-life
  'imitation-of-life-off-broadway-2026': {
    product: 46309, until: '2027-01-03',
    times: [
      '2026-12-29T19:30', '2026-12-30T13:00', '2026-12-30T19:30', '2027-01-02T13:00',
      '2027-01-02T19:30', '2027-01-03T13:00', '2027-01-03T19:30',
    ],
  },
  // https://www.londontheatredirect.com/play/the-lives-of-others-tickets
  // https://www.todaytix.com/london/shows/46914-the-lives-of-others
  'the-lives-of-others-west-end-2026': {
    product: 46914, until: '2027-01-09',
    times: [
      '2026-12-29T19:30', '2026-12-30T14:30', '2026-12-30T19:30', '2026-12-31T14:30',
      '2027-01-02T14:30', '2027-01-02T19:30', '2027-01-04T19:30', '2027-01-05T14:30',
      '2027-01-05T19:30', '2027-01-06T19:30', '2027-01-07T19:30', '2027-01-08T19:30',
      '2027-01-09T14:30', '2027-01-09T19:30',
    ],
  },
  // https://totoroshow.com/
  'my-neighbour-totoro-west-end-2025': {
    product: 25389, until: '2027-01-03',
    times: [
      '2026-12-29T14:00', '2026-12-29T19:00', '2026-12-30T19:00', '2026-12-31T14:00',
      '2027-01-01T17:00', '2027-01-02T14:00', '2027-01-02T19:00', '2027-01-03T14:00',
    ],
  },
};

function publishedCalendar(show, monday, today) {
  const info = published[show.id];
  if (!info || info.product !== show.todaytixId || today > info.until) return null;
  const dates = {};
  for (const stamp of info.times) {
    const [day, clock] = stamp.split('T');
    if (day > info.until || (show.closingDate && day > show.closingDate)) continue;
    const slots = dates[day] ??= {};
    slots[clock < '17:00' ? 'm' : 'e'] = clock;
  }
  return byWeek(dates, monday);
}

// Record a correction separately from the display row. Re-evaluate it from
// the original primary time on every seller refresh, even if sales stop.
function withEvening(row, time) {
  const week = row.weeks['20270104'].slice();
  week[2] = { ...week[2], e: time };
  return { ...row, weeks: { ...row.weeks, '20270104': week } };
}

// Telecharge (https://www.telecharge.com/Broadway/A-Few-Good-Men),
// checked Dec 29, lists 2pm and 8pm on Jan 6. Require independent,
// current agreement for both showings. Never manufacture a seller ID.
function correctedBroadway(show, row, entry, today) {
  if (show.id !== production || show.todaytixId !== 47264 || today > '2027-01-06' ||
      entry?.todaytixId !== 47264 || !isObject(entry.byCurtain)) return row;
  const wed = row.weeks['20270104']?.[2];
  if (wed?.m !== '14:00' || wed.e !== '19:00') return row;
  const sales = entry.showtimes?.['2027-01-06'];
  if (!isID(sales?.m) || !isID(sales.e) || sales.m === sales.e ||
      entry.byCurtain['2027-01-06T14:00'] !== sales.m ||
      entry.byCurtain['2027-01-06T20:00'] !== sales.e ||
      Object.keys(entry.byCurtain).filter(t => t.startsWith('2027-01-06T')).length !== 2) return row;
  return withEvening(row, '20:00');
}


// Broadway owns primary rows, even upcoming productions with no sale
// inventory. The old feed lacked attribution. Only one legacy Broadway
// row was added by the supplemental writer in 19aed80a8, verified against
// the 56 primary rows in 2f4d2480f. Never infer ownership by equal dates.
function legacySeller(show) {
  return !isBroadway(show) || show.id === 'its-a-wonderful-life-a-live-radio-play-2026';
}

// primary = complete new BwayRush file, otherwise this is a TodayTix run.
// seller.dates contains successful listings ({} means confirmed empty).
// Absence means the fetch failed or was outside the requested range.
function mergeSchedules({ previous, catalog, priorFeed, primary, seller, now = new Date() }) {
  validateSchedule(previous);
  if (primary) validateSchedule(primary);
  if (Boolean(primary) === Boolean(seller) || !Array.isArray(catalog) || !catalog.length ||
      !isObject(priorFeed?.shows)) throw Error('Invalid schedule inputs');
  const ny = calendarDay(now, 'America/New_York');
  const london = calendarDay(now, 'Europe/London');
  // Keep a shared week until the last market rolls over. Never advance
  // the history cutoff past an older Monday supplied by Broadway.
  const currentMonday = primary?.currentMonday < ny.cutoff ? primary.currentMonday : ny.cutoff;
  const out = { ...(primary || previous), currentMonday, lastUpdated: now.toISOString(), shows: {}, supplements: {} };
  delete out.primaryCorrections;
  delete out.pendingTimes;
  const migration = !Object.hasOwn(previous, 'supplements');
  const priorCurrent = fresh(priorFeed.lastUpdated, now);
  const entryFeed = primary ? priorFeed : seller.feed;
  const entries = fresh(entryFeed.lastUpdated, now) ? entryFeed.shows : {};
  const products = new Map();
  const ids = new Set();
  for (const show of catalog) {
    if (typeof show.id !== 'string' || !show.id || ids.has(show.id)) throw Error('Invalid or duplicate production');
    ids.add(show.id);
    if (show.status === 'open' || show.status === 'previews') {
      products.set(show.todaytixId, (products.get(show.todaytixId) || 0) + 1);
    }
  }
  if (primary && Object.keys(primary.shows).some(id => !ids.has(id))) throw Error('Unknown primary production');

  for (const show of catalog) {
    const { id, todaytixId: product } = show;
    if (!primaryStatus.has(show.status)) continue;
    const { today, cutoff } = show.category === 'west-end' || show.category === 'off-west-end' ? london : ny;
    const meta = previous.supplements?.[id];
    const old = previous.shows[id];
    const primaryRow = primary ? primary.shows[id] :
      (isBroadway(show) && !meta && !(migration && legacySeller(show)) ? old : undefined);
    const active = show.status === 'upcoming' ? sellerProductIsUnique(show, catalog)
      : isID(product) && products.get(product) === 1;
    const saved = previous.pendingTimes?.[id];
    const pending = active && saved?.product === product && fresh(saved.observedAt, now) ? saved : null;
    if (primaryRow) {
      if (!isBroadway(show)) throw Error('Wrong primary market for ' + id);
      const undo = !primary && id === production && previous.primaryCorrections?.[id] === replaced &&
        today <= '2027-01-06';
      const baseline = undo ? withEvening(primaryRow, '19:00') : primaryRow;
      out.shows[id] = active ? correctedBroadway(show, baseline, entries[id], today) : baseline;
      if (out.shows[id] !== baseline) out.primaryCorrections = { [id]: replaced };
      // A partial seller run discards old IDs for safety. If a primary
      // drops this production next, retain only its times under their
      // original clock. A successful empty clears this handoff as well.
      if (active && !(seller && Object.hasOwn(seller.dates, id))) {
        let fallback = pending;
        const prior = priorFeed.shows[id];
        if (seller && priorCurrent && prior?.todaytixId === product) {
          const row = fromIndex(prior, cutoff);
          if (row) fallback = { product, observedAt: priorFeed.lastUpdated, row };
        } else if (primary && !prior && meta?.source === 'todaytix' &&
            meta.product === product && fresh(meta.observedAt, now)) {
          fallback = { product, observedAt: meta.observedAt, row: trimmed(old, cutoff) };
        }
        if (fallback && Object.keys(fallback.row.weeks).length) {
          out.pendingTimes ??= {};
          out.pendingTimes[id] = fallback;
        }
      }
      continue;
    }
    if (!active) continue;

    const retain = (row, source, observedAt) => {
      if (!row || !Object.keys(row.weeks).length) return;
      out.shows[id] = row;
      out.supplements[id] = { product, source, observedAt };
    };
    if (seller && Object.hasOwn(seller.dates, id)) {
      const dates = seller.dates[id];
      if (Object.keys(dates).length) {
        if (seller.feed.shows[id]?.todaytixId !== product) throw Error('Mismatched product for ' + id);
        retain(byWeek(dates, cutoff), 'todaytix', seller.feed.lastUpdated);
      } else {
        retain(publishedCalendar(show, cutoff, today), 'published', checkedAt);
      }
      continue;
    }
    if (meta) {
      if (meta.product !== product) continue;
      if (meta.source === 'published') {
        retain(publishedCalendar(show, cutoff, today), 'published', meta.observedAt);
      } else if (fresh(meta.observedAt, now)) {
        retain(trimmed(old, cutoff), 'todaytix', meta.observedAt);
      }
      continue;
    }
    // Recover from a current index on first migration or when a new
    // primary list omits a previously primary production. An already
    // removed seller row has no predecessor and must stay removed.
    const handoff = primary && old && isBroadway(show) && !(migration && legacySeller(show));
    if (handoff && pending && !priorFeed.shows[id]) {
      retain(trimmed(pending.row, cutoff), 'todaytix', pending.observedAt);
      continue;
    }
    if ((!migration && !handoff) || !priorCurrent) continue;
    const entry = priorFeed.shows[id];
    if (entry?.todaytixId !== product) continue;
    const row = fromIndex(entry, cutoff);
    if (!row) continue;
    if (old && !handoff && !isDeepStrictEqual(trimmed(old, cutoff), row)) continue;
    retain(row, 'todaytix', priorFeed.lastUpdated);
  }
  validateSchedule(out);
  return out;
}

module.exports = { mergeSchedules, sellerProductIsUnique, earliestPerformance };
