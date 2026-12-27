'use strict';

/**
 * TodayTix url format check (BRO-9376). A listing url needs a numeric id after
 * /<city>/shows/; the "-slug" is optional (id-only urls 301 to the slugged page)
 * and the city is any region slug (nyc, london, washington-dc, chicago, ...).
 * Search urls (/shows?q=) have no id and 404.
 */
const VALID_TODAYTIX_PATTERN = /^https?:\/\/(?:www\.)?todaytix\.com\/[a-z][a-z-]*\/shows\/(\d+)(?:-[^/?#]*)?\/?(?:[?#]|$)/;

function isValidTodayTixUrl(url) {
  return typeof url === 'string' && VALID_TODAYTIX_PATTERN.test(url);
}

module.exports = { VALID_TODAYTIX_PATTERN, isValidTodayTixUrl };
