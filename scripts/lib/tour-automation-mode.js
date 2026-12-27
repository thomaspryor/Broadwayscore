'use strict';

/**
 * Mode for the unattended national-tour writers (BRO-4262): enrich-tour-dates
 * (TOUR_DATES_MODE) and create-tour-entries (TOUR_AUTOCREATE).
 *
 * An explicit repo variable wins: off | report | write. Unset, they run
 * report-only for their first week, then write, so the switch-on needs no one
 * (the owner has no Vercel/GitHub settings access from a phone).
 */

const LIVE_FROM = '2026-10-06';

function tourAutomationMode(value, now = new Date()) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'off' || v === 'report' || v === 'write') return v;
  return now.toISOString().slice(0, 10) >= LIVE_FROM ? 'write' : 'report';
}

/**
 * Mode for creating STANDALONE tours (BRO-4931): touring shows with no tracked
 * production to descend from, found on Tours To You alone (the page's title and
 * type are the only anchor). It was report-only until the owner looked at the
 * first results; BRO-9400 (owner 2026-12-15: nothing in the data pipeline waits
 * for a person) removed that wait: unset (or unreadable) now follows the main
 * switch, so standalone tours are written once TOUR_AUTOCREATE writes.
 * TOUR_STANDALONE_AUTOCREATE=off|report still turns it down. It is never louder
 * than the main switch: with TOUR_AUTOCREATE=off or report it is off or report too.
 */
const RANK = { off: 0, report: 1, write: 2 };
function standaloneTourMode(value, mainMode) {
  const v = String(value || '').trim().toLowerCase();
  const own = Object.prototype.hasOwnProperty.call(RANK, v) ? v : 'write';
  const main = Object.prototype.hasOwnProperty.call(RANK, mainMode) ? mainMode : 'report';
  return RANK[own] <= RANK[main] ? own : main;
}

module.exports = { tourAutomationMode, standaloneTourMode, LIVE_FROM };
