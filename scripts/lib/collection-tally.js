'use strict';
/**
 * Tally for a "critic-lists" collection (data/collections.json, BRO-9163):
 * which shows were named on the most outside lists. Shared by the
 * /collections/[slug] page and scripts/discover-collection-lists.js so the
 * number on the page and the number the daily job reports are one formula.
 */

/** Key for an entry: the show id when we matched one, else its normalized title. */
function normalizeTitle(title) {
  return String(title || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‘’']/g, '')
    .replace(/&/g, ' and ')
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * The title without a billing line: "The Lost Boys: A New Musical" is The Lost Boys
 * (BRO-10337: Mashable's spelling counted as a second show). Input is normalized.
 */
function stripBilling(normalized) {
  return normalized.replace(/\s+(a|an|the)\s+((new|epic|broadway)\s+){0,3}(musical|play)$/, '') || normalized;
}

/**
 * List points (owner 2026-12-11, "some kind of weighted score"): on a ranked
 * list No. 1 earns 10 down to 1 for No. 10 and below; an unranked pick earns
 * 5.5, the average of 1..10, so a critic who declines to rank neither helps
 * nor hurts a show against a ranked list. Every critic list counts the same; staff lists count half (STAFF_POINTS).
 */
const UNRANKED_POINTS = 5.5;
/**
 * A pick on a staff list (owner 2026-12-22: "add those staff picks lists, just
 * with an applicable way of counting them"): Playbill's or New York Theatre
 * Guide's team list, where each pick is one staffer's single choice rather
 * than a critic's whole year. Half an unranked pick, so a 15-pick staff list
 * moves the tally about as much as a critic's top 10 would at most.
 */
const STAFF_POINTS = UNRANKED_POINTS / 2;
function pickPoints(rank, staff = false) {
  if (staff) return STAFF_POINTS;
  if (rank == null) return UNRANKED_POINTS;
  return Math.max(1, 11 - rank);
}

function entryKey(entry) {
  return entry.showId ? `id:${entry.showId}` : `t:${stripBilling(normalizeTitle(entry.title))}`;
}

/**
 * @param {Array<{id:string, outlet:string, ranked?:boolean, entries:Array<{title:string, showId?:string|null, image?:string}>}>} lists
 * @returns {{ rows: Array<{key:string, title:string, showId:string|null, image:string|null, count:number, points:number, listIds:string[], ranks:Object<string,number|null>, outlets:string[], bestRank:number|null}>, tiedAtTop:number, listCount:number, outletCount:number, showCount:number }}
 */
function tallyCollection(lists) {
  // An unmatched entry whose title another list matched to a show joins that
  // show's row, so one show never splits into two rows (ship-check, BRO-9163).
  const idByTitle = new Map();
  for (const list of lists || []) {
    for (const e of list.entries || []) {
      const t = stripBilling(normalizeTitle(e.title));
      if (e.showId && !idByTitle.has(t)) idByTitle.set(t, e.showId);
    }
  }
  const byKey = new Map();
  for (const list of lists || []) {
    const seenInList = new Set();
    (list.entries || []).forEach((raw, i) => {
      const entry = raw.showId ? raw : { ...raw, showId: idByTitle.get(stripBilling(normalizeTitle(raw.title))) || null };
      const key = entryKey(entry);
      if (seenInList.has(key)) return; // a list naming a show twice counts once
      seenInList.add(key);
      let row = byKey.get(key);
      if (!row) {
        row = { key, title: entry.title, showId: entry.showId || null, image: null, count: 0, criticCount: 0, staffCount: 0, points: 0, listIds: [], ranks: {}, outlets: [], bestRank: null };
        byKey.set(key, row);
      }
      // Art saved for an entry with no show page (BRO-9357); the first list that has it wins.
      if (!row.image && !row.showId && typeof raw.image === 'string' && raw.image.startsWith('/images/collections/')) row.image = raw.image;
      row.count += 1;
      row.listIds.push(list.id);
      if (!row.outlets.includes(list.outlet)) row.outlets.push(list.outlet);
      const rank = list.ranked && !list.staff ? i + 1 : null;
      row.ranks[list.id] = rank;
      row.points += pickPoints(rank, list.staff === true);
      if (list.staff) row.staffCount += 1; else row.criticCount += 1;
      if (rank !== null && (row.bestRank === null || rank < row.bestRank)) row.bestRank = rank;
    });
  }
  const rows = [...byKey.values()].sort((a, b) =>
    b.points - a.points
    || b.count - a.count
    || b.outlets.length - a.outlets.length
    || (a.bestRank ?? 99) - (b.bestRank ?? 99)
    || a.title.localeCompare(b.title));
  const outlets = new Set((lists || []).map(l => l.outlet));
  // How many rows share the top points: the page says "tied" instead of
  // crowning whichever row the tiebreak sorted first.
  const topPoints = rows.length ? rows[0].points : 0;
  const tiedAtTop = rows.filter(r => r.points === topPoints).length;
  const staffListCount = (lists || []).filter(l => l.staff === true).length;
  return { rows, tiedAtTop, listCount: (lists || []).length, criticListCount: (lists || []).length - staffListCount, staffListCount, outletCount: outlets.size, showCount: rows.length };
}

/**
 * Is this title on any of the lists? Includes `alsoNamed`, the shows a long list names
 * below the part we count, and reads "Pride - Bridge Theatre" as the Pride a critic named, so the
 * page never says "On no list" about a show that is on one (BRO-10525).
 */
function namedOnAnyList(lists) {
  const named = new Set((lists || []).flatMap(l => [...(l.entries || []).map(e => e.title), ...(l.alsoNamed || [])]).map(normalizeTitle));
  return title => named.has(normalizeTitle(title)) || named.has(normalizeTitle(String(title || '').split(/\s+[-–]\s+/)[0]));
}

module.exports = { namedOnAnyList, tallyCollection, normalizeTitle, stripBilling, entryKey, pickPoints, UNRANKED_POINTS, STAFF_POINTS };
