'use strict';
/**
 * Match a TodayTix NYC/London listing that carries no market tag
 * (Broadway / Off-Broadway / West End / Off West End) to one of our rows.
 *
 * TodayTix tags many real listings only with "Must-See", "Stars on Stage",
 * a genre, or nothing at all (Neil Simon's Rumors, The Apple Boys, We're
 * Gonna Kill Billy, Dec 2026). enrich-todaytix-data.js skipped every one of
 * them, so on-sale shows showed no paid TodayTix button (BRO-8682).
 *
 * With no tag to vouch for the market, the bar is higher than the tagged
 * passes: the title slug must be EXACTLY equal (no "contains" fallback) and
 * the venue names must agree. Exactly one of our rows may qualify; two
 * (a duplicate pair) means we don't guess.
 */
const { venuesAgree } = require('./todaytix-tour-tickets');

const MARKETS = {
  1: ['broadway', 'off-broadway'],
  2: ['west-end', 'off-west-end'],
};

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/['‘’]/g, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function venueOf(v) {
  const name = v && typeof v === 'object' ? v.name : v;
  // "Hope Mill Theatre, Manchester": the town after the comma isn't the venue.
  return String(name || '').split(',')[0].trim();
}

/** @returns the single agreeing row, or null. */
function matchUntaggedListing(listing, shows, location) {
  const markets = MARKETS[location];
  if (!markets) return null;
  const ttSlug = slugify(listing.displayName || listing.name);
  const ttVenue = venueOf(listing.venue);
  if (!ttSlug || !ttVenue) return null;
  const hits = shows.filter(s =>
    s.status !== 'closed'
    && markets.includes(s.category || 'broadway')
    && slugify(s.title) === ttSlug
    && venueOf(s.venue) !== ''
    && venuesAgree(ttVenue, venueOf(s.venue)));
  return hits.length === 1 ? hits[0] : null;
}

module.exports = { matchUntaggedListing, MARKETS };
