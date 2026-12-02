'use strict';
/**
 * Decide whether a SeatPlan show page sells OUR production (BRO-8684).
 *
 * enrich-seatplan-links.js guesses seatplan.com/london/{slug}-tickets/ from
 * our title and used to accept any 200. Generic titles landed on another
 * production: "Peter Pan" (ours: Polka Theatre) on the National Theatre's,
 * "Cinderella" on Lloyd Webber's closed 2022 run, "Robin Hood" on the 2024
 * Palladium panto, and "It's a Wonderful Life" on a news page with no tickets.
 *
 * The page's JSON-LD TheaterEvent blocks name the venue and dates. A page
 * counts only when:
 *   - it has at least one TheaterEvent (a news/FAQ page has none);
 *   - an event's venue is ours: same name once known renames are applied
 *     (venue-aliases: Duke of York's = Tom Stoppard Theatre), or nested names
 *     (venuesNest: every distinctive word of one name is in the other);
 *   - that same event has no endDate, or one on or after today.
 * Pure: takes HTML, returns a verdict. The enricher does the fetching.
 */
const { venuesNest } = require('./todaytix-untagged-match');
const { findCanonical } = require('./venue-aliases');
const { foldDiacritics } = require('./title-match');

const LD_JSON = /<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi;
const ISO = /^\d{4}-\d{2}-\d{2}/;

function flatten(node, out) {
  if (Array.isArray(node)) { node.forEach(n => flatten(n, out)); return out; }
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  if (node['@graph']) flatten(node['@graph'], out);
  return out;
}

/**
 * @returns {{ venues: string[], latestEnd: string|null, events: number,
 *             list: { place: string|null, end: string|null }[] }}
 * end is the event's endDate only: a missing endDate means an open-ended run,
 * so a past startDate never makes a running show look ended.
 */
function parseSeatplanPage(html) {
  const venues = new Set();
  const list = [];
  let latestEnd = null;
  for (const m of String(html || '').matchAll(LD_JSON)) {
    let data;
    try { data = JSON.parse(m[1]); } catch { continue; }
    for (const item of flatten(data, [])) {
      const type = [].concat(item['@type'] || []);
      if (!type.includes('TheaterEvent')) continue;
      const loc = item.location;
      const name = loc && typeof loc === 'object' ? loc.name : loc;
      if (name) venues.add(String(name));
      const end = ISO.test(String(item.endDate || '')) ? String(item.endDate).slice(0, 10) : null;
      if (end && (!latestEnd || end > latestEnd)) latestEnd = end;
      list.push({ place: name ? String(name) : null, end });
    }
  }
  return { venues: [...venues], latestEnd, events: list.length, list };
}

const flat = v => foldDiacritics(String(findCanonical(v) || '')).toLowerCase().replace(/^the\s+/, '').replace(/[^a-z0-9]+/g, '');

// Outer-London places that tell two same-named venues apart: "Lyric Theatre"
// (Shaftesbury Avenue) is not the "Lyric Hammersmith". Nesting alone would
// match them, so a place word on one side only means a different venue.
const PLACES = ['hammersmith', 'richmond', 'wimbledon', 'stratford', 'greenwich', 'kingston', 'bromley', 'croydon', 'wembley', 'ealing', 'watford', 'windsor'];
const placesOf = v => PLACES.filter(p => foldDiacritics(String(v || '')).toLowerCase().includes(p)).join(',');

/** Same venue: identical after aliases ("Playhouse Theatre" has no distinctive word), or nested names. */
function sameVenue(a, b) {
  const x = flat(a);
  if (!!x && x === flat(b)) return true;
  if (placesOf(a) !== placesOf(b)) return false;
  return venuesNest(findCanonical(a), findCanonical(b));
}

// The whole name: cutting at a comma turned "Theatre Royal, Haymarket" into a
// bare "Theatre Royal" that nests inside every Theatre Royal.
function ourVenue(show) {
  const v = show && show.venue;
  const name = v && typeof v === 'object' ? v.name : v;
  return String(name || '').trim();
}

const DAY = 86400000;

/**
 * @param html   SeatPlan page body
 * @param show   our shows.json row
 * @param today  YYYY-MM-DD
 * @returns {{ ok: boolean, reason: string, venues: string[], daysPastEnd?: number }}
 *   reason: 'match' | 'no-event' | 'no-venue' | 'wrong-venue' | 'ended'
 * Venue and dates are judged per event, so an old run at our venue plus a
 * current run elsewhere is 'ended', never a match.
 */
function seatplanPageMatches(html, show, today) {
  const page = parseSeatplanPage(html);
  const verdict = (ok, reason, extra) => ({ ok, reason, venues: page.venues, ...extra });
  if (!page.events) return verdict(false, 'no-event');
  const ours = ourVenue(show);
  if (!ours || !page.venues.length) return verdict(false, 'no-venue');
  const atOurs = page.list.filter(e => e.place && sameVenue(e.place, ours));
  if (!atOurs.length) return verdict(false, 'wrong-venue');
  const day = String(today || '').slice(0, 10);
  if (!day || atOurs.some(e => !e.end || e.end >= day)) return verdict(true, 'match');
  const lastEnd = atOurs.map(e => e.end).sort().pop();
  const daysPastEnd = Math.round((Date.parse(day) - Date.parse(lastEnd)) / DAY);
  return verdict(false, 'ended', { daysPastEnd });
}

/**
 * Order the shows to look up: open before upcoming, and within each group a
 * shuffle keyed by the run's date. SeatPlan throttles a run after ~60-130
 * requests, so a fixed order (or one keyed by month, with weekly runs)
 * re-checks the same head of the list every run and never reaches the tail
 * (BRO-8692). Same date, same order, so a dry run matches a real run that day.
 * @param shows  rows to order (not mutated)
 * @param today  YYYY-MM-DD
 */
function orderCandidates(shows, today) {
  const crypto = require('crypto');
  const day = String(today || '').slice(0, 10);
  const spin = s => crypto.createHash('md5').update(`${s.id}|${day}`).digest('hex');
  const rank = s => (s.status === 'upcoming' ? 1 : 0);
  return [...shows].sort((a, b) => rank(a) - rank(b) || (spin(a) < spin(b) ? -1 : spin(a) > spin(b) ? 1 : 0));
}

module.exports = { parseSeatplanPage, seatplanPageMatches, sameVenue, orderCandidates };
