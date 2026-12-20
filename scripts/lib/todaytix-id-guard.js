'use strict';
/**
 * TodayTix id title-match guard (BRO-9538).
 *
 * data/todaytix-ids.json maps showId -> TodayTix id. One TodayTix id is one
 * production, so every show sharing an id must have the same title. Same-title
 * siblings (venue/regional/revival variants) are allowed; different titles
 * (e.g. id 42 = The Lion King AND The Caretaker) are mapping errors.
 */
const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'musical', 'play', 'new', 'live', 'in', 'at', 'to']);

function titleTokens(title) {
  return String(title || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\bon broadway\b/g, ' ')
    .replace(/([a-z0-9]) s\b/g, '$1s')
    .split(/\s+/)
    .filter((w) => w && !STOP.has(w));
}

/** True when two titles are the same show (token sets equal, or the shorter 2+ token title fully inside the longer). */
function titlesMatch(a, b) {
  const ta = new Set(titleTokens(a));
  const tb = new Set(titleTokens(b));
  if (!ta.size || !tb.size) return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  const shared = [...ta].filter((w) => tb.has(w)).length;
  const small = Math.min(ta.size, tb.size);
  const big = Math.max(ta.size, tb.size);
  // equal token sets, or the shorter title (2+ tokens) fully inside the longer one
  return shared === small && (small >= 2 || big === small);
}

/**
 * @param {Object<string,{id:number|null}>} idMap  shows map of todaytix-ids.json
 * @param {Array<{id:string,title:string}>} shows   shows.json records
 * @returns {Array<{todaytixId:number,groups:Array<{title:string,showIds:string[]}>}>}
 */
function findTitleConflicts(idMap, shows) {
  const titleOf = new Map(shows.map((s) => [s.id, s.title]));
  const byId = new Map();
  for (const [showId, v] of Object.entries(idMap || {})) {
    if (!v || v.id == null) continue;
    const title = titleOf.get(showId);
    if (!title) continue; // orphan key: not a show we can compare
    if (!byId.has(v.id)) byId.set(v.id, []);
    byId.get(v.id).push({ showId, title });
  }
  const out = [];
  for (const [todaytixId, members] of byId) {
    if (members.length < 2) continue;
    const groups = [];
    for (const m of members) {
      const g = groups.find((x) => titlesMatch(x.title, m.title));
      if (g) g.showIds.push(m.showId);
      else groups.push({ title: m.title, showIds: [m.showId] });
    }
    if (groups.length > 1) out.push({ todaytixId, groups });
  }
  return out;
}

/**
 * Remove the wrong side of every conflict, in place. The right side is the
 * entry whose slug (or the show record's own todaytixId) matches its title;
 * same-title siblings of a right entry stay. A conflict with no right side
 * loses every member (a missing id is safe, a wrong one links the wrong show).
 * @returns {string[]} removed show ids
 */
function pruneTitleConflicts(idMap, shows) {
  const by = new Map(shows.map((s) => [s.id, s]));
  const removed = [];
  for (const c of findTitleConflicts(idMap, shows)) {
    const members = c.groups.flatMap((g) => g.showIds);
    const keepers = members.filter((id) => {
      const e = idMap[id];
      const sh = by.get(id);
      return (e.slug && titlesMatch(String(e.slug).replace(/-/g, ' '), sh.title)) || sh.todaytixId === e.id;
    });
    // Keepers that disagree on the title are ambiguous evidence: drop every member.
    const ambiguous = keepers.some((k) => !titlesMatch(by.get(k).title, by.get(keepers[0]).title));
    for (const id of members) {
      if (!ambiguous && keepers.some((k) => titlesMatch(by.get(k).title, by.get(id).title))) continue;
      delete idMap[id];
      removed.push(id);
    }
  }
  return removed;
}

module.exports = { titleTokens, titlesMatch, findTitleConflicts, pruneTitleConflicts };
