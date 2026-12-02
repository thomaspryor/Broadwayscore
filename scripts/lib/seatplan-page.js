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
 *   - one event's venue is ours: same name once known renames are applied
 *     (venue-aliases: Duke of York's = Tom Stoppard Theatre), or nested names
 *     (venuesNest: every distinctive word of one name is in the other);
 *   - its latest event has not ended before today.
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

/** @returns {{ venues: string[], latestEnd: string|null, events: number }} */
function parseSeatplanPage(html) {
  const venues = new Set();
  let latestEnd = null;
  let events = 0;
  for (const m of String(html || '').matchAll(LD_JSON)) {
    let data;
    try { data = JSON.parse(m[1]); } catch { continue; }
    for (const item of flatten(data, [])) {
      const type = [].concat(item['@type'] || []);
      if (!type.includes('TheaterEvent')) continue;
      events++;
      const loc = item.location;
      const name = loc && typeof loc === 'object' ? loc.name : loc;
      if (name) venues.add(String(name));
      const end = [item.endDate, item.startDate].find(d => ISO.test(String(d || '')));
      if (end && (!latestEnd || String(end).slice(0, 10) > latestEnd)) latestEnd = String(end).slice(0, 10);
    }
  }
  return { venues: [...venues], latestEnd, events };
}

const flat = v => foldDiacritics(String(findCanonical(v) || '')).toLowerCase().replace(/^the\s+/, '').replace(/[^a-z0-9]+/g, '');

/** Same venue: identical after aliases ("Playhouse Theatre" has no distinctive word), or nested names. */
function sameVenue(a, b) {
  const x = flat(a);
  return (!!x && x === flat(b)) || venuesNest(findCanonical(a), findCanonical(b));
}

function ourVenue(show) {
  const v = show && show.venue;
  const name = v && typeof v === 'object' ? v.name : v;
  return String(name || '').split(',')[0].trim();
}

/**
 * @param html   SeatPlan page body
 * @param show   our shows.json row
 * @param today  YYYY-MM-DD
 * @returns {{ ok: boolean, reason: string, venues: string[] }}
 *   reason: 'match' | 'no-event' | 'no-venue' | 'wrong-venue' | 'ended'
 */
function seatplanPageMatches(html, show, today) {
  const page = parseSeatplanPage(html);
  const verdict = (ok, reason) => ({ ok, reason, venues: page.venues });
  if (!page.events) return verdict(false, 'no-event');
  const ours = ourVenue(show);
  if (!ours || !page.venues.length) return verdict(false, 'no-venue');
  if (!page.venues.some(v => sameVenue(v, ours))) return verdict(false, 'wrong-venue');
  if (page.latestEnd && today && page.latestEnd < String(today).slice(0, 10)) return verdict(false, 'ended');
  return verdict(true, 'match');
}

module.exports = { parseSeatplanPage, seatplanPageMatches, sameVenue };
