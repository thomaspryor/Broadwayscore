'use strict';
/**
 * regional-search-pick.js (BRO-10446): which regional and touring shows today's review search covers. Pure.
 *
 * The old weekly pick gave a show priority only while it was playing AND had fewer than 3 reviews; everything else
 * rotated through a pool of ~950, 21 a week, so a show with 3 reviews, or one that closed last Sunday, came up about
 * once in 45 weeks. Chicago Shakespeare's The Winter's Tale stayed at 3 of 9 reviews through its whole run.
 * Now every current show is searched every RESEARCH_DAYS days however many reviews it has, and the rest of the pool
 * fills what is left, least recently searched first, newest opening first among those never searched.
 */
const { isUkTourVenue } = require('./market-label');

const MAX_SHOWS_PER_RUN = 60;
const REST_SLOTS = 10; // always kept for the wider pool, so older runs are never starved
const RESEARCH_DAYS = 4;
const TAIL_DAYS = 60; // small sites publish, and Google lists, for weeks after a short run closes
const OPEN_ENDED_DAYS = 120;
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const firstNight = (s) => s.previewsStartDate || s.openingDate || null;

/** National tours are left to discover-tour-stop-reviews.js, which searches every stop by city and date each day. */
function isCurrent(s, today) {
  if (s.market !== 'regional') return false;
  const start = firstNight(s);
  if (!start) return s.status === 'open' || s.status === 'previews';
  if (start > today) return false;
  if (s.closingDate) return s.closingDate >= addDays(today, -TAIL_DAYS);
  if (s.status === 'closed') return false;
  return isUkTourVenue(s.venue) || start >= addDays(today, -OPEN_ENDED_DAYS);
}

/**
 * @param {Array} shows the discovery pool
 * @param {Object<string,string>} searchedAt show id → ISO time of its last completed search
 * @returns {{shows:Array, current:number, currentTotal:number, overdue:number}}
 */
function pickShows(shows, searchedAt, now = new Date(), max = MAX_SHOWS_PER_RUN) {
  const stamps = searchedAt || {};
  const today = now.toISOString().slice(0, 10);
  const last = (s) => Date.parse(stamps[s.id] || '') || 0;
  const playing = (s) => (s.closingDate && s.closingDate < today ? 1 : 0);
  // Among equally overdue shows, those still playing go first.
  const order = (a, b) => last(a) - last(b) || playing(a) - playing(b) || String(firstNight(b) || '').localeCompare(String(firstNight(a) || '')) || (a.id < b.id ? -1 : 1);
  const playable = shows.filter((s) => !firstNight(s) || firstNight(s) <= today);
  const all = playable.filter((s) => isCurrent(s, today));
  // Half a day of slack: the daily run starts at a different hour each day.
  const due = all.filter((s) => now.getTime() - last(s) >= (RESEARCH_DAYS - 0.5) * 86400000).sort(order);
  const current = due.slice(0, Math.max(0, max - REST_SLOTS));
  const ids = new Set(all.map((s) => s.id));
  const rest = playable.filter((s) => !ids.has(s.id)).sort(order).slice(0, max - current.length);
  // Spread the wider pool through the run: listed last, it would be what a used-up time budget drops every day.
  const step = rest.length ? Math.max(1, Math.floor(current.length / rest.length)) : 0;
  const mixed = [];
  const left = [...rest];
  current.forEach((s, i) => { mixed.push(s); if (left.length && (i + 1) % step === 0) mixed.push(left.shift()); });
  return { shows: [...mixed, ...left], current: current.length, currentTotal: all.length, overdue: due.length - current.length };
}

/** Stamps with this run's added and ids no longer in the pool dropped. */
function mergeStamps(prev, done, poolIds, atIso) {
  const keep = new Set(poolIds);
  const out = {};
  for (const [id, at] of Object.entries(prev || {})) if (keep.has(id)) out[id] = at;
  for (const id of done) out[id] = atIso;
  return out;
}

const LOCAL_MIN = 3;
/**
 * City slug → outlets that mostly review that city: 3+ of its shows and at least half of the outlet's regional reviews.
 * A San Francisco Chronicle review headlined without the theater is then known to be local even when its page is paywalled.
 */
function localOutletIndex(shows, reviews) {
  const city = new Map(shows.filter((s) => s.market === 'regional' && s.city && !isUkTourVenue(s.venue)).map((s) => [s.id, s.city]));
  const total = {}; const by = {};
  for (const r of reviews || []) {
    const c = city.get(r.showId);
    if (!c || !r.outletId) continue;
    total[r.outletId] = (total[r.outletId] || 0) + 1;
    const k = `${c}|${r.outletId}`;
    by[k] = (by[k] || 0) + 1;
  }
  const out = {};
  for (const [k, n] of Object.entries(by)) {
    const [c, o] = k.split('|');
    if (n >= LOCAL_MIN && n * 2 >= total[o]) (out[c] = out[c] || new Set()).add(o);
  }
  return out;
}

module.exports = { MAX_SHOWS_PER_RUN, REST_SLOTS, RESEARCH_DAYS, isCurrent, pickShows, mergeStamps, localOutletIndex };
