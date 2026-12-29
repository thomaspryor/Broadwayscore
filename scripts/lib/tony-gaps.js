'use strict';
/**
 * Tony categories awards.json never took in, filled from data/tony-nominations.json.
 *
 * The reader's Drama Desk gap (BRO-10106) had a Tony twin. A category printed under
 * another name was dropped: featured acting was "Supporting or Featured" until 1976
 * and "Best Revival" was one award for plays and musicals until 1994. So The Wiz
 * lacked two acting wins and Anything Goes (1987) its revival win.
 */

/** Plays and musicals shared one revival award in these seasons; the source also files it under "of a Play" or "of a Musical". */
const FIRST_SPLIT_REVIVAL = 1993;

/** Rows whose season or show the source has wrong, by the show id it gives. */
const CORRECTIONS = {
  'cyrano-1973': { season: '1973-74' },
  'grease-1994': { season: '1993-94' },
  // The nominated production opened in 2009; 2011 was its return visit.
  'hair-2011': { showId: 'hair-2009' },
  // Nominated for the 1986 revival.
  'the-life-and-adventures-of-nicholas-nickleby-1981': { from: '1986-87', showId: 'the-life-and-adventures-of-nicholas-nickleby-1986' },
};
/** One record that swallowed another production's: Cabaret's 1998 revival, on the 1987 page. */
const REBUILD = { 'cabaret-1987': '1997-98' };

/**
 * Best Special Theatrical Event: the Tony for shows that were neither play nor musical,
 * given 2001 to 2009 and never in tony-nominations.json. It is finished, so this is the
 * whole list for shows we have a page for (Wikipedia, checked 2026-12-28).
 */
const SPECIAL_EVENT = 'Best Special Theatrical Event';
const SPECIAL_EVENTS = [
  ['2004-05', '700-sundays-2004', true],
  ['2004-05', 'dame-edna-back-with-a-vengeance-2004'],
  ['2004-05', 'laugh-whore-2004'],
  ['2004-05', 'whoopi-2004'],
  ['2006-07', 'jay-johnson-the-two-and-only-2006', true],
  ['2006-07', 'kiki-herb-alive-on-broadway-2006'],
  ['2008-09', 'slavas-snowshow-2008'],
  ['2008-09', 'youre-welcome-america-2009'],
].map(([season, showId, won = false]) => ({ season, showId, category: SPECIAL_EVENT, name: '', won }));

/** The season a date falls in by the calendar: May to April. Null for no usable date. */
function seasonOfDate(date) {
  const m = /^(\d{4})-(\d{2})/.exec(typeof date === 'string' ? date : '');
  if (!m) return null;
  const from = Number(m[1]) - (Number(m[2]) >= 5 ? 0 : 1);
  return `${from}-${String(from + 1).slice(2)}`;
}

/** scrape-tony-awards.js still updates these seasons; two writers could undo each other. */
const UNSETTLED_FROM = '2020';

/** Acting awards name each nominee; any other category is one nomination however many people share it. */
const isActing = (category) => /\b(?:Actor|Actress)\b/.test(category);

const categoryIn = (category, season) =>
  (/^Best Revival of a (?:Play|Musical)$/.test(category) && Number(season.slice(0, 4)) < FIRST_SPLIT_REVIVAL ? 'Best Revival' : category);

const startYear = (season) => Number(season.slice(0, 4));
const ordinal = (n) => `${n}${n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;

/**
 * A show opening around the ceremony is stored under the season its opening date suggests, which can be a year off the
 * season it was nominated in (70, Girls, 70 opened April 1971, after that spring's Tonys). When no
 * row names the stored season and every stored category is in the rows of one other season, the rows are right: one year
 * apart, the season is corrected; further apart, the nominations were another production's (Company's 1995 revival on
 * the 1993 concert's page) and leave this one.
 * @returns {string|null} what was changed
 */
function reseason(id, show, seasons) {
  const node = show && show.tony;
  if (!node || !(node.nominatedFor || []).length || !node.season || node.season >= UNSETTLED_FROM) return null;
  if (seasons.size !== 1 || seasons.has(node.season)) return null;
  const [[season, { cats, ceremony }]] = seasons;
  if (!node.nominatedFor.every((c) => cats.has(categoryIn(c, season)))) return null;
  const from = node.season;
  if (Math.abs(startYear(season) - startYear(from)) > 1) { delete show.tony; return `${id} lost the ${season} nominations of another production`; }
  node.season = season;
  if (ceremony) node.ceremony = ordinal(ceremony);
  return `${id} moved from ${from} to ${season}`;
}

/**
 * Adds missing categories to the shows' tony nodes, in place. Never removes one,
 * except where REBUILD says the stored record is another production's.
 * @param {Record<string, object>} awardsShows
 * @param {Array<{season: string, showId: string, category: string, name: string, won: boolean, ceremony?: number}>} nominations
 * @param {(id: string) => string | null} seasonOf the season a show opened in
 * @param {(id: string) => string | null} [openedOn] its opening date, YYYY-MM-DD
 * @returns {string[]} what was added or moved
 */
function fillTonyGaps(awardsShows, nominations, seasonOf, openedOn = () => null) {
  // Shows still open to nomination in May or June belong to the season then ending (Grease, May 11, 1994).
  const openedInTime = (id, season) => {
    const d = String(openedOn(id) || '');
    return seasonOf(id) === season || (d.slice(0, 4) === String(startYear(season) + 1) && /^0[56]$/.test(d.slice(5, 7)));
  };
  const seasonsOf = new Map(); // showId -> season -> { cats, ceremony }
  const byShow = new Map(); // "showId|season" -> category -> { count, won }
  for (const row of [...nominations, ...SPECIAL_EVENTS]) {
    if (row.season >= UNSETTLED_FROM) continue;
    const fix = CORRECTIONS[row.showId];
    const applies = fix && (!fix.from || fix.from === row.season);
    const showId = (applies && fix.showId) || row.showId;
    const season = REBUILD[row.showId] === row.season ? seasonOf(row.showId) : (applies && fix.season) || row.season;
    if (!showId || !season) continue;
    const category = categoryIn(row.category, season);
    if (!seasonsOf.has(showId)) seasonsOf.set(showId, new Map());
    const inSeason = seasonsOf.get(showId);
    if (!inSeason.has(season)) inSeason.set(season, { cats: new Set(), ceremony: row.ceremony });
    inSeason.get(season).cats.add(category);
    const key = `${showId}|${season}`;
    if (!byShow.has(key)) byShow.set(key, new Map());
    const cats = byShow.get(key);
    if (!cats.has(category)) cats.set(category, { names: new Set(), won: false });
    const c = cats.get(category);
    c.names.add(isActing(category) ? row.name : '');
    c.won = c.won || !!row.won;
  }

  const added = [];
  for (const [id, seasons] of seasonsOf) {
    const moved = !REBUILD[id] && reseason(id, awardsShows[id], seasons);
    if (moved) added.push(moved);
  }
  for (const [key, cats] of byShow) {
    const [id, season] = key.split('|');
    const stored = awardsShows[id] && awardsShows[id].tony;
    // Another season's row belongs to another production, unless there is no record to disagree with.
    if (stored && (stored.nominatedFor || []).length ? stored.season !== season : !openedInTime(id, season)) continue;
    const show = awardsShows[id] || (awardsShows[id] = {});
    const node = show.tony || (show.tony = { season });
    node.season = season;
    const rebuild = !!REBUILD[id] && (node.nominatedFor || []).some((c) => !cats.has(c));
    if (rebuild) { node.nominatedFor = []; node.wins = []; }
    node.nominatedFor = (node.nominatedFor || []).map((c) => categoryIn(c, season));
    node.wins = (node.wins || []).map((c) => categoryIn(c, season));
    let changed = rebuild;
    for (const [category, { names, won }] of cats) {
      // A category already there keeps its count: two names can be one shared nomination
      // (Side Show's sisters, Billy Elliot's three boys) or one person spelled twice.
      if (!node.nominatedFor.includes(category)) {
        for (let i = 0; i < names.size; i++) node.nominatedFor.push(category);
        added.push(`${id} nominated ${category}`);
        changed = true;
      }
      if (won && !node.wins.includes(category)) {
        node.wins.push(category);
        added.push(`${id} won ${category}`);
        changed = true;
      }
    }
    if (!changed) continue;
    node.nominations = node.nominatedFor.length;
    delete node.shutOut;
  }
  return added;
}

module.exports = { fillTonyGaps, seasonOfDate, SPECIAL_EVENT };
