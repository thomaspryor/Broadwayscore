'use strict';
/**
 * BRO-10189: which show page covers this diary-catalogue production?
 *
 * The diary catalogue (diary-shows.json, Mezzanine) and the site's own list (shows.json) name
 * the same production separately. A person whose visit was filed on the diary copy got an empty
 * page saying we have no reviews, even when the reviewed page existed or was added later.
 *
 *   pageForRow(row)          the page for that same production: same title, town, theatre and dates,
 *                            or the US tour whose published stop is this town and week
 *   pageForVisit(row, date)  the same; a diary row with no dates of its own is settled by the visit's
 *
 * Both answer { id, reason }, or null when unsure. Neither ever moves a visit to another town's
 * run of the title: "the only run open that day" sent a London Six to Broadway in review.
 *
 * Used when the diary files are built (generate-diary-data.js) and nightly (refile-diary-entries.js).
 */
// venue-write-guard-ok: compares venues, never writes one
const { foldDiacritics } = require('./title-match');
const { findCanonical } = require('./venue-aliases');

const DAY = 864e5;
const time = d => (d ? Date.parse(d) : NaN);
const known = (...ds) => ds.map(time).find(t => !Number.isNaN(t));

/** Straight quotes, no accents, "&" spelled out, no leading article or trailing "the Musical". */
const titleKey = t => foldDiacritics(String(t || '')).toLowerCase()
  // Sold and reviewed as one show in two parts; the diary has a row for each.
  .replace(/^(harry potter and the cursed child)\W+parts? (one|two|1|2)$/, '$1')
  .replace(/[\u2018\u2019\u201a\u2032'"\u201c\u201d]/g, '').replace(/&/g, ' and ')
  .replace(/\(musical\)\s*$/, '') // "Redwood (Musical)"
  .replace(/[^a-z0-9]+/g, ' ').trim().replace(/^(the|a|an) (?=.)/, '')
  .replace(/(?<=.) (the|a|a new|the new) musical$/, '');
/** "CrazySexyCool: The TLC Musical" and "Caroline (Play, 2025)" without the extra words. Same cut as src/lib/run-choice.ts; short-title-match.test.mjs compares them. */
const withoutSubtitle = t => String(t || '').replace(/ at the kit kat club$/i, '').split(/:(?!\d)| \((?=[^)]*\)?$)| [\u2013\u2014-] /)[0].trim();
const coreKey = t => titleKey(withoutSubtitle(t));
// Same run, but the diary has another title or a wrong opening date. Each checked by hand (BRO-10189).
const CHECKED = {
  '44-the-musical-us-regional-2025': '44-the-obama-musical-regional-2025',
  'the-sound-of-music-us-regional-2022': 'the-sound-of-music-paper-mill-playhouse-regional-2022', // opened December, not January
};

// Words that name a kind of room or are left out by one source.
const FILLER = new Set(['the', 'theatre', 'theater', 'theatres', 'theaters', 'theatr', 'at', 'of', 'and', 'for', 'arts', 'performing',
  'center', 'centre', 'stage', 'main', 'mainstage', 'studio', 'house', 'hall', 'room', 'space', 'upstairs', 'downstairs', 'auditorium', 's', 'company']);
const words = v => foldDiacritics(String(v || '')).toLowerCase().replace(/['\u2019]/g, '')
  .split(/[^a-z0-9]+/).filter(Boolean);
/** "Ford's Theatre, Washington, DC" -> the part before the city. */
function buildingOf(venue, city) {
  let v = String(venue || '').replace(/\(.*?\)/g, ' ');
  if (city) {
    const town = String(city).split(',')[0].trim();
    v = v.replace(new RegExp(`,\\s*${town.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b.*$`, 'i'), '');
  }
  return v.replace(/,\s*[A-Za-z .]+,\s*[A-Z]{2}\s*$/, '');
}
// The same house under a sponsor's name or its initials.
const HOUSE_NAMES = [[/\bcitizens (bank )?opera\b/g, 'boston opera'], [/\bppac\b/g, 'providence performing arts center'],
  [/\b(arts )?loeb drama center\b/g, 'american repertory'], [/\btpac\b/g, 'tennessee performing arts center'],
  [/^.*\bcalderwood\b.*$/g, 'calderwood'], [/\brep\b/g, 'repertory']];
const houseWords = v => words(HOUSE_NAMES.reduce((t, [re, to]) => t.replace(re, to), words(v).join(' ')));
/** A venue's names: "Judi Dench Theatre (formerly Shaftesbury Theatre)" has two. */
const namesOf = v => [String(v || ''), ...[...String(v || '').matchAll(/\(([^)]*)\)/g)].map(m => m[1].replace(/^\s*formerly\s+/i, ''))];
/** Same building: every telling word of the shorter name is in the longer one. */
function sameBuilding(a, b, cityA, cityB) {
  const key = (v, c, whole) => {
    const b0 = buildingOf(v, c);
    const all = houseWords(findCanonical(b0.trim()) || b0);
    const towns = whole ? [] : words(`${c || ''} london new york`); // "Apollo Theatre (London)": a town, not a second name
    const telling = all.filter(w => !FILLER.has(w) && !towns.includes(w));
    return telling.length || !whole ? telling : all; // "(Main Stage)" in brackets names no house
  };
  const match = (x, y) => {
    if (!x.length || !y.length) return false;
    const [s, l] = x.length <= y.length ? [x, new Set(y)] : [y, new Set(x)];
    return s.every(w => l.has(w));
  };
  const xs = namesOf(a).map((v, i) => key(v, cityA || cityB, i === 0));
  const ys = namesOf(b).map((v, i) => key(v, cityB || cityA, i === 0));
  return xs.some(x => ys.some(y => match(x, y)));
}

// A suburb the diary catalogue files under its city.
const TOWNS = { 'la jolla': 'san diego', haddam: 'east haddam' };
const town = (c) => { const t = words(String(c || '').split(',')[0]).join(' '); return TOWNS[t] || t; };
const isUkTour = p => /\((uk|uk and ireland) tour\)/i.test(p.venue || '');
const isTour = p => p.category === 'tour' || isUkTour(p);
const start = p => known(p.previewsStartDate, p.openingDate);
// A closed run with nothing recorded for its end covers a year at most.
const end = p => known(p.closingDate) ?? (p.status === 'closed' ? (start(p) ?? NaN) + 365 * DAY : Infinity);
const running = (p, t, before = 0, after = 0) => start(p) !== undefined && t >= start(p) - before * DAY && t <= end(p) + after * DAY;

const LONDON = /^(off-)?west-end$/;
const NYC = /^(broadway|off-broadway)$/;
/** A page and a diary row must be in the same place. A row that names no town is never sure. */
function samePlace(page, row) {
  if (!row.city) return false;
  if (LONDON.test(page.category)) return /^london$/i.test(row.city);
  if (NYC.test(page.category)) return /new york|manhattan|brooklyn/i.test(row.city);
  if (page.category === 'regional') {
    // "Theater, City, ST" names its town; a page that names none is never sure.
    return String(page.venue || '').split(',').slice(1).some(part => town(part) === town(row.city));
  }
  return false;
}

/**
 * @param shows   shows.json rows that have a page
 * @param tours   tour-schedules.json `tours`: id -> { stops: [{ city, venue, start, end }], otherCompany?: same }
 */
function buildPageMap({ shows, tours = {} }) {
  const group = (rows) => {
    const m = new Map();
    for (const r of rows) {
      const k = titleKey(r.title);
      if (k) m.set(k, [...(m.get(k) || []), r]);
    }
    return m;
  };
  // A page's declared earlier runs (priorRuns) are not matched: that visit was not this production.
  const pages = group(shows);
  const byCore = new Map(); // short title -> every page it could mean
  for (const s of shows) if (coreKey(s.title)) byCore.set(coreKey(s.title), [...(byCore.get(coreKey(s.title)) || []), s]);
  /** Pages whose title differs from the row's only by a subtitle one of them leaves out (BRO-10230). */
  const subtitled = row => (byCore.get(coreKey(row.title)) || [])
    .filter(p => titleKey(p.title) !== titleKey(row.title) && [titleKey(p.title), titleKey(row.title)].includes(coreKey(row.title)));
  const pageIds = new Set(shows.map(s => s.id));
  const pageById = new Map(shows.map(s => [s.id, s]));
  /** Everywhere the title played on that tour: the listed route and a second company's stops. */
  const playedStops = id => [...((tours[id] || {}).stops || []), ...((tours[id] || {}).otherCompany || [])];
  const only = (list, reason) => (list.length === 1 ? { id: list[0].id, reason } : null);

  function stopsAt(page, row, t) {
    return playedStops(page.id).some(s => town(s.city) === town(row.city) && sameBuilding(s.venue, row.venue, null, row.city)
      && t >= time(s.start) - 10 * DAY && t <= time(s.end) + 3 * DAY);
  }

  /**
   * Many one-person diary rows carry no dates ("Hamilton, Orpheum, San Francisco"), so they stand for
   * every run the title had there. The date of the visit picks one: the page at that theatre, or the
   * tour that was out, if it played the row's theatre.
   */
  function pageForUndated(row, at) {
    const open = (pages.get(titleKey(row.title)) || []).filter(p => running(p, at, 0, 3));
    const here = open.filter(p => !isTour(p) && row.venue && samePlace(p, row) && sameBuilding(p.venue, row.venue, null, row.city));
    if (here.length) return only(here, 'same-theatre-that-day');
    if (row.category !== 'us-regional' || !row.city || !row.venue) return null;
    // People log every city on one row ("Moulin Rouge, Orpheum, Minneapolis", seen in San Francisco):
    // it is still that tour, if the tour played the row's theatre.
    return only(open.filter(p => p.category === 'tour' && playedStops(p.id)
      .some(s => town(s.city) === town(row.city) && sameBuilding(s.venue, row.venue, null, row.city))), 'tour-out-that-day');
  }

  function pageForRow(row) {
    if (!row || pageIds.has(row.id)) return null; // already a page
    if (pageIds.has(CHECKED[row.id])) return { id: CHECKED[row.id], reason: 'checked-by-hand' };
    const same = pages.get(titleKey(row.title)) || [];
    const t = time(row.openingDate);
    if (Number.isNaN(t)) return null;
    const isHere = p => !isTour(p) && row.venue && samePlace(p, row)
      && sameBuilding(p.venue, row.venue, null, row.city) && running(p, t, 45, 0);
    let here = same.filter(isHere);
    if (!here.length) here = subtitled(row).filter(isHere);
    if (here.length) {
      const exact = here.filter(p => running(p, t));
      return only(exact.length ? exact : here, 'same-run');
    }
    // A US tour page whose published stop this is.
    if (row.category !== 'us-regional' || !row.city || !row.venue) return null;
    return only(same.filter(p => p.category === 'tour' && running(p, t, 10, 3) && stopsAt(p, row, t)), 'tour-stop');
  }

  /**
   * January 1 is how an import writes "some time in 2018" (theatres are dark or the date is
   * unknown). The year settles it when one tour, or one run at that theatre, fits the whole year;
   * two that fit leave the visit alone, even if one of them was open on January 1.
   */
  function pageForYear(row, year) {
    const from = Date.parse(`${year}-01-01`);
    const to = Date.parse(`${year}-12-31`);
    const open = (pages.get(titleKey(row.title)) || []).filter(p => start(p) <= to && end(p) >= from);
    const here = open.filter(p => !isTour(p) && row.venue && samePlace(p, row) && sameBuilding(p.venue, row.venue, null, row.city));
    const tour = row.category !== 'us-regional' || !row.city || !row.venue ? [] : open.filter(p => p.category === 'tour'
      && playedStops(p.id).some(s => town(s.city) === town(row.city) && sameBuilding(s.venue, row.venue, null, row.city)
        && time(s.start) <= to && time(s.end) >= from));
    return only([...here, ...tour], 'same-theatre-that-year');
  }

  function pageForVisit(row, dateSeen) {
    if (!row || pageIds.has(row.id)) return null;
    const at = time(dateSeen);
    if (!row.openingDate && /^\d{4}-01-01/.test(String(dateSeen || ''))) return pageForYear(row, String(dateSeen).slice(0, 4));
    if (!row.openingDate) return Number.isNaN(at) ? null : pageForUndated(row, at);
    const own = pageForRow(row);
    // A visit outside the page's run is a wrong date or another run: leave it alone.
    return own && (Number.isNaN(at) || running(pageById.get(own.id), at, 30, 30)) ? own : null;
  }

  return { pageForRow, pageForVisit };
}

module.exports = { buildPageMap, sameBuilding, samePlace, running, titleKey, withoutSubtitle };
