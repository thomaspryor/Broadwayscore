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

/** scrape-tony-awards.js still updates these seasons; two writers could undo each other. */
const UNSETTLED_FROM = '2020';

/** Acting awards name each nominee; any other category is one nomination however many people share it. */
const isActing = (category) => /\b(?:Actor|Actress)\b/.test(category);

const categoryIn = (category, season) =>
  (/^Best Revival of a (?:Play|Musical)$/.test(category) && Number(season.slice(0, 4)) < FIRST_SPLIT_REVIVAL ? 'Best Revival' : category);

/**
 * Adds missing categories to the shows' tony nodes, in place. Never removes one,
 * except where REBUILD says the stored record is another production's.
 * @param {Record<string, object>} awardsShows
 * @param {Array<{season: string, showId: string, category: string, name: string, won: boolean, ceremony?: number}>} nominations
 * @param {(id: string) => string | null} seasonOf the season a show opened in
 * @returns {string[]} what was added
 */
function fillTonyGaps(awardsShows, nominations, seasonOf) {
  const byShow = new Map(); // "showId|season" -> category -> { count, won }
  for (const row of [...nominations, ...SPECIAL_EVENTS]) {
    if (row.season >= UNSETTLED_FROM) continue;
    const fix = CORRECTIONS[row.showId];
    const applies = fix && (!fix.from || fix.from === row.season);
    const showId = (applies && fix.showId) || row.showId;
    const season = REBUILD[row.showId] === row.season ? seasonOf(row.showId) : (applies && fix.season) || row.season;
    if (!showId || !season) continue;
    const category = categoryIn(row.category, season);
    const key = `${showId}|${season}`;
    if (!byShow.has(key)) byShow.set(key, new Map());
    const cats = byShow.get(key);
    if (!cats.has(category)) cats.set(category, { names: new Set(), won: false });
    const c = cats.get(category);
    c.names.add(isActing(category) ? row.name : '');
    c.won = c.won || !!row.won;
  }

  const added = [];
  for (const [key, cats] of byShow) {
    const [id, season] = key.split('|');
    const stored = awardsShows[id] && awardsShows[id].tony;
    // Another season's row belongs to another production, unless there is no record to disagree with.
    if (stored && (stored.nominatedFor || []).length ? stored.season !== season : seasonOf(id) !== season) continue;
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

module.exports = { fillTonyGaps, SPECIAL_EVENT };
