/**
 * closing-line.js (BRO-9894, BRO-9928)
 *
 * The amber closing-date line every reader email prints under a show's venue:
 * the weekly show updates, the opening-night email and the Sunday roundup.
 * One place, so the wording and the "is it over yet" rule cannot drift apart.
 */

'use strict';

const { esc } = require('./email-components');
const { isLondonMarket } = require('./venue-classification');
const BRAND = require('./brand-colors');
const { getClosingExtensionCount, closingPrefix } = require('../../src/lib/closing-extensions');

const CLOSING_COLOR = BRAND.accents.amber; // the site's closing-date color
const DATE_SPACES = / (?=\d)/g; // keeps "Jun 13, 2027" on one line

const NEARBY_DAYS = 300; // under a year, so a date without its year can only mean one day

/** A closing alert promises a final date, never an ordinary extension's booking limit. */
function hasFinalClosingDate(show) {
  return Boolean(show?.closingDate) && getClosingExtensionCount(show) === 0;
}

/** "Jan 10, 2027", the short date the site's show cards use; "Jan 10" without the year. */
function shortDate(iso, withYear = true) {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(withYear && { year: 'numeric' }), timeZone: 'UTC' });
}

/**
 * The show's closing date in the site's own words, or '' when none is known
 * (Tom Dec 25: every show in these emails carries its closing date).
 * Left out when a news line on the same card already gives that exact date.
 * opts.dropNearbyYear: "Closes Jan 10" when the date is within NEARBY_DAYS of
 * now. The Sunday roundup writes its dates that way, and its narrow info column
 * wraps the longer form on a 320px phone, which fails the card-height gate.
 */
function closingLine(show, changes = [], now = new Date(), { dropNearbyYear = false } = {}) {
  const date = typeof show.closingDate === 'string' ? show.closingDate.slice(0, 10) : '';
  const parsed = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return '';
  if (changes.some(c => c.closingDate === date)) return '';
  const today = now.toLocaleDateString('en-CA', { timeZone: isLondonMarket(show.category) ? 'Europe/London' : 'America/New_York' });
  const withYear = !dropNearbyYear || Math.abs(parsed - now) > NEARBY_DAYS * 86400000;
  if (date < today) return `Closed ${shortDate(date, withYear)}`;
  return `${closingPrefix(getClosingExtensionCount(show))} ${shortDate(date, withYear)}`;
}

/** A closing line made safe for HTML, with the date kept on one line. */
function closingLineHtml(line) {
  return esc(line).replace(DATE_SPACES, '&nbsp;');
}

module.exports = { shortDate, closingLine, closingLineHtml, hasFinalClosingDate, CLOSING_COLOR };
