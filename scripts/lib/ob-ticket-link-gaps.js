'use strict';

/**
 * Pure decision logic for BRO-166 (OB discovery S7: ticket links + affiliate
 * coverage for new shows / off-off-broadway).
 *
 * enrich-todaytix-data.js and enrich-fallback-ticket-links.js already try to
 * find an affiliate-able ticketLinks entry for every open/previews show —
 * this module identifies the shows that come out of that pipeline with
 * NEITHER a ticketLinks entry NOR an officialUrl, i.e. shows that dead-end
 * with no buy button at all (owner decision 2026-08-04: an unmonetized
 * "Official Site" link beats no link — never hold a show back for lack of
 * an affiliate deal).
 *
 * "Off-off-broadway" has no distinct category in shows.json yet (BRO-2485
 * tracks that enumeration work) — new OOB shows are promoted with
 * category: 'off-broadway' (scripts/promote-ob-venue-candidates.js), so this
 * targets that category plus off-west-end (its West End-side sibling).
 */

const { foldDiacritics } = require('./title-match');
const { isBlockedOfficialUrl } = require('./official-url-discovery');
const { venueHostForShow } = require('./ticket-link-discovery');
const { venueKey } = require('./ob-venue-reader-coverage');

// BRO-5531: ticket fallbacks only, not discovery readers. These mixed-program
// venues need a buy path even when no dated listing reader is configured.
// Official booking pages checked 2026-12-08; venueFallbackUrl keeps the stable
// site root. Exact aliases prevent Soho Rep/Place and other namesakes matching.
const LONDON_TICKET_VENUES = [
  { name: 'Soho Theatre', coverageExact: ['Soho Theatre', 'Soho Theatre Upstairs', 'Soho Theatre Downstairs', 'Soho Theatre Walthamstow'], url: 'https://sohotheatre.com/dean-street/' },
  { name: 'Donmar Warehouse', coverageExact: ['Donmar Warehouse', 'Donmar'], url: 'https://www.donmarwarehouse.com/whats-on/' },
  { name: "Sadler's Wells", coverageExact: ["Sadler's Wells", "Sadler's Wells Theatre", "Sadler's Wells East"], url: 'https://www.sadlerswells.com/whats-on/' },
  { name: 'Barbican', coverageExact: ['Barbican', 'Barbican Theatre', 'Barbican Centre', 'Barbican Pit', 'The Pit at the Barbican'], url: 'https://www.barbican.org.uk/whats-on/theatre-dance' },
  { name: 'Theatre503', coverageExact: ['Theatre503', 'Theatre 503'], url: 'https://theatre503.com/whats-on/' },
  { name: 'The Yard Theatre', coverageExact: ['The Yard Theatre', 'Yard Theatre', 'The Yard'], url: 'https://www.theyardtheatre.co.uk/' },
  { name: 'Battersea Arts Centre', coverageExact: ['Battersea Arts Centre', 'BAC'], url: 'https://bac.org.uk/whats-on/' },
];

// Statuses a "new show" can be in before it's fully on sale. `closed` and
// anything else are excluded — a closed show correctly has no buy button.
const ACTIVE_STATUSES = new Set(['open', 'previews', 'upcoming', 'announced']);

// off-off-broadway shows are promoted under category 'off-broadway' (no
// distinct category exists yet — see BRO-2485); off-west-end is the West
// End-side equivalent tier.
//
// BRO-7437: 'regional' too. Regional rows (UK regional backfills, the US city
// hubs) were ~80 of the ~100 open shows the freshness report flagged
// missing_tickets every day, and this "never dead-end" producer never looked
// at them, so the owner's 2026-08-04 rule (an unmonetized venue/official link
// beats no link) was never applied to the category that needed it most.
const TARGET_CATEGORIES = new Set(['off-broadway', 'off-west-end', 'regional']);

// Categories that get SERP discovery of a show-specific site. Regional rows do
// not: their titles are mostly revivals of famous works ("King Lear", "Annie",
// "Little Women"), so a title-in-domain match would hand a local production
// some other production's site. They take the venue-scoped fallback only.
const SERP_CATEGORIES = new Set(['off-broadway', 'off-west-end']);

function usesSerpDiscovery(show) {
  return !!show && SERP_CATEGORIES.has(show.category);
}

/**
 * Shows that currently dead-end with no buy button: active, off-broadway
 * (or off-west-end) tier, no ticketLinks, no officialUrl.
 */
function findDeadEndShows(shows) {
  return (shows || []).filter((s) => {
    if (!s || !TARGET_CATEGORIES.has(s.category)) return false;
    if (!ACTIVE_STATUSES.has(s.status)) return false;
    if (s.officialUrl) return false;
    if (Array.isArray(s.ticketLinks) && s.ticketLinks.length > 0) return false;
    return true;
  });
}

const VENUE_STOPWORDS = new Set(['the', 'theater', 'theatre']);

function significantTokens(s) {
  // Fold diacritics BEFORE stripping non-ASCII, or an accented venue name
  // shreds into fragments that can never match — see task #648.
  return foldDiacritics(s).toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !VENUE_STOPWORDS.has(w));
}

/**
 * Match a show's venue name against a list of venue configs (shape:
 * {name, url}, e.g. scripts/lib/venue-listing-discover.js's
 * OB_VENUE_CONFIGS) and return that venue's own site as a last-resort
 * "Official Site" link. Word-token prefix match (not raw substring) both
 * so abbreviations resolve ("Irish Rep" config ⇔ "Irish Repertory Theatre"
 * venue) and so a short config name like "BAM" can't accidentally match an
 * unrelated venue purely by character overlap (e.g. "Alabama Theatre").
 * When both market registries are supplied, Off-West End uses the London
 * registry only. Keeping them separate prevents a NY namesake from winning.
 */
function venueFallbackUrl(show, venueConfigs, oweVenueConfigs = venueConfigs) {
  if (show && show.category === 'regional') return regionalVenueFallbackUrl(show);
  const venueTokens = significantTokens(show && show.venue);
  if (venueTokens.length === 0) return null;
  const configs = show && show.category === 'off-west-end'
    ? [...(oweVenueConfigs || []), ...LONDON_TICKET_VENUES]
    : venueConfigs;
  const match = (configs || []).find((v) => {
    // A reader's exact scope also applies when its URL becomes a buy link.
    // Otherwise Park Theatre reduces to "park" and claims unrelated houses.
    if (Array.isArray(v.coverageExact)) {
      return v.coverageExact.some(name => venueKey(name) === venueKey(show.venue));
    }
    const configTokens = significantTokens(v.name);
    if (configTokens.length === 0) return false;
    return configTokens.every((ct) =>
      venueTokens.some((vt) => vt.startsWith(ct) || ct.startsWith(vt))
    );
  });
  if (!match) return null;
  // Editorial readers use a listing site's URL for discovery. An explicit
  // null disables their official-site fallback without disabling the reader.
  const url = Object.hasOwn(match, 'officialUrl') ? match.officialUrl : match.url;
  if (!url || isBlockedOfficialUrl(url)) return null;
  // officialUrl is set once and never re-verified (same as every other
  // enricher), so persisting OB_VENUE_CONFIGS' listing-page URL verbatim
  // risks freezing a season-specific path forever — e.g. MCC Theater's
  // config URL embeds the season ("our-2025-26-season") and is documented
  // there as needing a manual bump every year. Normalize to the venue's
  // domain root, which is still a genuine, stable "Official Site" link.
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.origin + '/';
  } catch {
    return null;
  }
}

/**
 * Regional shows: the venue's own site, but only for a venue already in the
 * venue-scoped first-party registry (ticket-link-discovery.js
 * REGIONAL_VENUE_SITES, matched on the show's venue line). The NY/London
 * venue configs are never consulted, so a "Theatre Royal" outside Bath cannot
 * pick up Bath's site. Unknown venue -> null (still a gap, still reported).
 */
function regionalVenueFallbackUrl(show) {
  if (!show || show.category !== 'regional') return null;
  const host = venueHostForShow(show);
  if (!host) return null;
  const url = `https://${host}/`;
  return isBlockedOfficialUrl(url) ? null : url;
}

module.exports = {
  LONDON_TICKET_VENUES,
  ACTIVE_STATUSES,
  TARGET_CATEGORIES,
  SERP_CATEGORIES,
  findDeadEndShows,
  usesSerpDiscovery,
  venueFallbackUrl,
  regionalVenueFallbackUrl,
};
