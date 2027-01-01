'use strict';
/**
 * BRO-10447: the Sunday Times shares thetimes.com with the daily, so a show that
 * holds the daily review reads as covered and the normal search never looks for
 * the Sunday one. The Times lists every article of a date at
 * /html-sitemap/YYYY-MM-DD; these are the pure decisions for reading the Sundays.
 */

const { foldDiacritics } = require('./title-match');

const FIRST_YEAR = 2016;
const LAST_YEAR = 2023;
const MIN_OUTLETS = 10;
const DAYS_BEFORE = 8;
const DAYS_AFTER = 36;
const DAY_MS = 864e5;

const norm = (s) => ` ${foldDiacritics(String(s || '')).toLowerCase().replace(/&/g, ' and ').replace(/[‘’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim()} `;

function isLondonShow(show) {
  return /west-end|london/i.test(`${show.category || ''} ${show.market || ''}`);
}

function outletsByShow(reviews) {
  const by = new Map();
  for (const r of reviews) {
    if (!by.has(r.showId)) by.set(r.showId, new Set());
    by.get(r.showId).add(r.outletId);
  }
  return by;
}

/** Share of 2016-2023 London shows (10+ outlets) holding a Sunday Times review, per year. */
function coverageByYear(shows, reviews) {
  const by = outletsByShow(reviews);
  const out = {};
  for (const s of shows) {
    const year = Number(String(s.openingDate || '').slice(0, 4));
    if (!isLondonShow(s) || year < FIRST_YEAR || year > LAST_YEAR) continue;
    const outlets = by.get(s.id);
    if (!outlets || outlets.size < MIN_OUTLETS) continue;
    out[year] = out[year] || { shows: 0, held: 0 };
    out[year].shows += 1;
    if (outlets.has('sunday-times')) out[year].held += 1;
  }
  return out;
}

function missingShows(shows, reviews) {
  const by = outletsByShow(reviews);
  return shows.filter((s) => {
    const year = Number(String(s.openingDate || '').slice(0, 4));
    const outlets = by.get(s.id);
    return isLondonShow(s) && year >= FIRST_YEAR && year <= LAST_YEAR
      && outlets && outlets.size >= MIN_OUTLETS && !outlets.has('sunday-times');
  });
}

/** The Sundays (YYYY-MM-DD) on which a run's Sunday review could have appeared. */
function sundaysFor(openingDate) {
  const open = Date.parse(`${openingDate}T00:00:00Z`);
  if (!Number.isFinite(open)) return [];
  const out = [];
  for (let t = open - DAYS_BEFORE * DAY_MS; t <= open + DAYS_AFTER * DAY_MS; t += DAY_MS) {
    if (new Date(t).getUTCDay() === 0) out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

const OTHER_ARTFORM = /\b(film|films|movie|tv|television|dance|ballet|opera|book|books|album|pop|rock|classical|jazz|restaurant|art|exhibition|radio|podcast|game|car)\b[^:;]{0,12}\breviews?\b/i;

/** Could this sitemap link be a theatre review (single or round-up) for one of these titles? */
function isCandidateLink({ headline, url }, titles) {
  if (!/\/article\//.test(url || '')) return false;
  const h = String(headline || '');
  if (/\binterview\b/i.test(h)) return false;
  const named = titles.some((t) => norm(h).includes(norm(t)));
  const theatre = /\btheatre\b/i.test(h) || /\/theatre-dance\//.test(url);
  const review = /\breviews?\b/i.test(h) || /^theatre\s*:/i.test(h);
  if (named && (review || theatre)) return true;
  if (OTHER_ARTFORM.test(h)) return false;
  return theatre && review;
}

const VENUE_NOISE = /\b(theatre|theater|the|at|london|studio|playhouse)\b/g;

function venueMentioned(text, venue) {
  const core = norm(venue).replace(VENUE_NOISE, ' ').replace(/\s+/g, ' ').trim();
  // "Playhouse Theatre" reduces to nothing: fall back to the full venue name.
  return norm(text).includes(core.length >= 3 ? ` ${core} ` : norm(venue));
}

module.exports = {
  FIRST_YEAR, LAST_YEAR, norm, isLondonShow, coverageByYear, missingShows,
  sundaysFor, isCandidateLink, venueMentioned,
};
