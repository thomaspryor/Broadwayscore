'use strict';

/**
 * BRO-7976 (Dec 23): which website sells a show, when no hand allowlist names it.
 *
 * The free ticket phases only read hosts someone had typed into
 * ticket-link-discovery.js / city-finder-config.js, so a show at the London
 * Palladium or the Coliseum had no button at all although data/venue-info.json
 * already held both theatres' websites, and a regional show at Round House
 * Theatre had none although roundhousetheatre.org is that theatre's name.
 *
 * Pure decisions only; enrich-fallback-ticket-links.js does the reading. A host
 * from here is never enough by itself: the caller accepts only a link that is
 * on the site's home or what's-on page NOW and carries the show's title.
 */

const { foldTitle } = require('./ticket-link-discovery');
const { isBlockedOfficialUrl } = require('./official-url-discovery');
const { isFirstPartyVenueUrl } = require('./first-party-venue-url');

const MARKET_PREFIX = { 'west-end': 'london', 'off-west-end': 'london', broadway: 'nyc', 'off-broadway': 'nyc' };
const MARKET_CITY = { london: 'London', nyc: 'New York' };
const TLDS = { london: ['co.uk', 'com', 'org'], other: ['org', 'com'] };
// A shorter compact name ("signature", "lyric") is somebody else's domain.
const MIN_GUESS_LENGTH = 12;
// A search for the show already led to the host, so ten will do.
const MIN_SEARCHED_LENGTH = 10;

const bareHost = (url) => {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
};
const venueKey = (name) => foldTitle(String(name || '').replace(/['’]/g, '')).replace(/^the /, '');

/** "Round House Theatre, Bethesda, MD" -> { name, city }; no city for a bare London/NY venue. */
function splitVenue(venue) {
  const parts = String(venue || '').split(',').map((p) => p.trim()).filter(Boolean);
  return { name: parts[0] || '', city: parts[1] || null };
}

/**
 * The website data/venue-info.json records for this show's venue, or null.
 * Market-scoped: "Unicorn Theatre, Stockbridge, MA" must never take London's
 * Unicorn Theatre. `shared` = the same host serves several differently named
 * venues (lwtheatres.co.uk), so a page there must also name this venue.
 */
function venueInfoSite(show, venueInfo) {
  const prefix = MARKET_PREFIX[show && show.category];
  const venues = (venueInfo && venueInfo.venues) || {};
  if (!prefix || !show.venue) return null;
  const want = venueKey(show.venue);
  if (!want) return null;
  const inMarket = Object.entries(venues).filter(([k]) => k.startsWith(`${prefix}/`)).map(([, v]) => v);
  const hit = inMarket.find((v) => v && v.fields && v.fields.website && venueKey(v.name) === want);
  if (!hit) return null;
  const website = hit.fields.website;
  const host = bareHost(website);
  if (!host || !/^https?:\/\//i.test(website) || isBlockedOfficialUrl(website)) return null;
  const shared = inMarket.some((v) => v && v !== hit && v.fields && bareHost(v.fields.website) === host && venueKey(v.name) !== want);
  return { host, website: website.replace(/^http:/i, 'https:'), shared, known: true };
}

/**
 * Hosts spelled by the theatre's whole name, with the city its site must name.
 * Only a guess: the caller must see the city on the page and the show's link.
 */
function guessedVenueSites(show) {
  const { name, city } = splitVenue(show && show.venue);
  const market = MARKET_PREFIX[show && show.category] || null;
  const mustNameCity = city || MARKET_CITY[market] || null;
  if (!mustNameCity) return [];
  return houseNames(name, city)
    .filter((n) => venueKey(n).replace(/ /g, '').length >= MIN_GUESS_LENGTH && venueKey(n).split(' ').length >= 2)
    .flatMap((n) => (TLDS[market] || TLDS.other).map((tld) => {
      const host = `${venueKey(n).replace(/ /g, '')}.${tld}`;
      return { host, website: `https://${host}/`, mustNameCity, mustNameVenue: n, known: false };
    }))
    .filter((s) => !isBlockedOfficialUrl(s.website));
}

/**
 * The names a theatre's own site goes by, fullest first. Ours can carry the town
 * ("Marriott Lincolnshire Theatre, Lincolnshire" is marriotttheatre.com) or the
 * company word the site drops ("Huntington Theatre Company"). BRO-10359.
 */
function houseNames(name, city) {
  const words = String(name || '').replace(/^the\s+/i, '').split(/\s+/).filter(Boolean);
  const town = city ? venueKey(city) : '';
  const names = [name];
  // Only from the middle: in "Olney Theatre Center" the town is the name, and what is left ("Theatre Center") is anybody's.
  const at = town ? words.findIndex((w) => venueKey(w) === town) : -1;
  if (at > 0 && at < words.length - 1) names.push(words.filter((_, i) => i !== at).join(' '));
  if (/^(company|center|centre)$/i.test(words[words.length - 1] || '')) names.push(words.slice(0, -1).join(' '));
  return [...new Set(names.filter(Boolean))].slice(0, 2); // each name costs up to three reads (VENUE_WEBSITE_ITEM_WORST_MS)
}

/**
 * BRO-10359: open shows whose only button is a matched TodayTix listing. That listing
 * stops selling some days before the last performance, and the theatre's own page was
 * only looked for once it had gone, so each run ended with a page without a button.
 */
function listingOnlyShows(shows, regionalTickets) {
  const listed = regionalTickets || {};
  return (shows || []).filter((s) => s && (s.status === 'open' || s.status === 'previews')
    && !(s.ticketLinks && s.ticketLinks.length) && !s.officialUrl && !!(listed[s.id] && listed[s.id].onSale));
}

/**
 * BRO-9840: theatre websites a ticket search turned up. A search for "Alice,
 * Formerly of Wonderland" at TheatreWorks Silicon Valley answered with
 * theatreworks.org every day, and the step threw it away because no list names
 * that host and the whole name spells another one.
 *
 * The search supplies the host only. It must be spelled by the theatre's name
 * from its first word on, in whole words, and it stays a guess: the caller sees
 * the theatre and city named on its front page and the show linked from it now.
 */
function searchedVenueSites(results, show) {
  const { name, city } = splitVenue(show && show.venue);
  const market = MARKET_PREFIX[show && show.category] || null;
  const mustNameCity = city || MARKET_CITY[market] || null;
  if (!mustNameCity || !Array.isArray(results)) return [];
  const words = venueKey(name).split(' ').filter(Boolean);
  const hosts = new Set(words.map((_, i) => words.slice(0, i + 1).join('')).filter((h) => h.length >= MIN_SEARCHED_LENGTH)
    .flatMap((h) => (TLDS[market] || TLDS.other).map((tld) => `${h}.${tld}`)));
  const found = [...new Set(results.map((r) => bareHost(r && (r.url || r.link))).filter((h) => h && hosts.has(h.replace(/-/g, ''))))];
  return found.map((host) => ({ host, website: `https://${host}/`, mustNameCity, mustNameVenue: name, known: false }))
    .filter((s) => !isBlockedOfficialUrl(s.website));
}

/** Visible page text, folded and space-padded so names match on whole words. */
function foldedText(html) {
  const text = String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:#39|#8217|rsquo|apos);|['’]/gi, '')
    .replace(/&[a-z#0-9]+;/gi, ' ');
  return ` ${foldTitle(text)} `;
}

/** Does the page's visible text contain this name (diacritics, case, leading "the" ignored)? */
function pageNames(html, name) {
  const want = venueKey(name);
  return want !== '' && foldedText(html).includes(` ${want} `);
}

/** An officialUrl that is only a site's front page, so the show's own page would be better. */
function isSiteRoot(url) {
  try {
    const u = new URL(url);
    return u.pathname.replace(/\/+$/, '') === '' && !u.search;
  } catch { return false; }
}

/**
 * The sites worth reading for a show, best first: the researched website, else
 * the spelled guesses. A show that already has an official page is read again
 * only when that page is the venue's own front page (a show page is better) or
 * one this phase stored (so a wrong or dead pick can be corrected). A show's
 * own site, or any page set by another step or by hand, is never touched.
 */
function venueSitesForShow(show, venueInfo) {
  if (!show) return [];
  const known = venueInfoSite(show, venueInfo);
  if (show.officialUrl) {
    const host = bareHost(show.officialUrl);
    const ours = /^venue-site:/.test(show.officialUrlSource || '');
    const venueOwned = !!known && known.host === host;
    if (!host || !(ours || (isSiteRoot(show.officialUrl) && (venueOwned || isFirstPartyVenueUrl(show.officialUrl, show.venue))))) return [];
    return [{ host, website: `https://${host}/`, shared: venueOwned && known.shared, known: true }];
  }
  return known ? [known] : guessedVenueSites(show);
}

/**
 * BRO-7976: who gets the day's paid searches. The rotation ran over every open
 * show without a ticket link, and on 2026-12-22 nine of ten searches went to
 * national tours (which sell per stop through data/tour-tickets.json; 4 of 72
 * ever got a link this way). Now shows whose page has no button get up to 70%
 * of the slots, tours one slot in ten, and shows with only an official page
 * the rest; a group too small for its share gives the slots on. Each group
 * rotates by `day` (days since epoch, so the cycle does not restart monthly).
 */
function serpTurnOrder(targets, limit, day) {
  const isTour = (s) => s.category === 'tour';
  const groups = [
    { list: targets.filter((s) => !isTour(s) && !s.officialUrl), share: Math.ceil(limit * 0.7) },
    { list: targets.filter((s) => !isTour(s) && s.officialUrl), share: limit - Math.ceil(limit * 0.7) - Math.floor(limit / 10) },
    { list: targets.filter(isTour), share: Math.floor(limit / 10) },
  ].map(({ list, share }) => {
    const step = Math.max(1, Math.min(share, list.length));
    const offset = list.length ? (day * step) % list.length : 0;
    return { rotated: list.slice(offset).concat(list.slice(0, offset)), share };
  });
  const head = groups.flatMap(({ rotated, share }) => rotated.slice(0, share));
  const spare = groups.flatMap(({ rotated, share }) => rotated.slice(share));
  return head.concat(spare).slice(0, limit);
}

/** The same list starting one place further on each day, so a cap never leaves out the same rows. */
function rotateByDay(list, day) {
  const at = list.length ? day % list.length : 0;
  return list.slice(at).concat(list.slice(0, at));
}

module.exports = {
  venueInfoSite, guessedVenueSites, venueSitesForShow, searchedVenueSites, pageNames, isSiteRoot, serpTurnOrder, splitVenue,
  houseNames, listingOnlyShows, rotateByDay,
};
