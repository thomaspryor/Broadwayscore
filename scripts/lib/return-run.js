'use strict';
/**
 * Is this run a return of the same show to the same theatre within a year?
 *
 * 2026-12-28: the weekly email announced Degenerates as "Opened Tue Dec 15".
 * It was an encore of the fall run at Playwrights Horizons, so the card now
 * says "Reopened". Only the same theatre counts: a transfer to a new house is
 * an opening there.
 */
const { foldDiacritics } = require('./title-match.js');

const YEAR_MS = 366 * 86400000;
const venueKey = (v) => foldDiacritics(String(v || '').split('/')[0]).toLowerCase().replace(/^the\s+/, '').replace(/[^a-z0-9]/g, '');

function isReturnRun(show) {
  const opened = Date.parse(show && show.openingDate);
  const venue = venueKey(show && show.venue);
  if (!venue || Number.isNaN(opened) || !Array.isArray(show.priorRuns)) return false;
  return show.priorRuns.some((run) => {
    const closed = Date.parse(run && run.closingDate);
    return venueKey(run && run.venue) === venue && closed <= opened && opened - closed <= YEAR_MS;
  });
}

module.exports = { isReturnRun };
