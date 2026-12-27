'use strict';

/**
 * next-lives.js: what comes next for a Broadway production (owner, Dec 15 2026).
 *
 * Tom: "Two Strangers has definitely announced a tour ... and then announced
 * moving to Off-Broadway. If we missed that, it's a big gap." Both were missed
 * because the email only followed explicit links (tourOf / transferOf /
 * transferredTo), the Off-Broadway entry carried none, and a tour announced
 * with no dates never becomes a tour entry (tour-discovery.js only creates
 * tours running now or booked within UPCOMING_DAYS).
 *
 * Three sources, one answer:
 *   1. explicit links on our show list,
 *   2. a production of the same title in another market (Off-Broadway, West End,
 *      tour) that is not closed and starts after the Broadway opening. Only for
 *      new works: a revival's title (Hamlet, Chicago) is shared by unrelated
 *      productions,
 *   3. tours announced on Tours To You with no dates yet
 *      (data/audit/tour-autocreate.json discovery.announced, by parent id).
 *
 * Pure: no I/O.
 */

const { titleKeys } = require('./tour-discovery');

const TITLE_MATCH_YEARS = 3;

function whereOf(x) {
  if (x.market === 'tour' || x.type === 'tour' || x.category === 'tour' || x.tourOf) return 'National tour';
  if (x.market === 'west-end' && (x.category || 'west-end') === 'west-end') return 'West End'; // not Off-West-End fringe
  if (x.category === 'off-broadway') return 'Off-Broadway';
  return null;
}

/**
 * @param {object} show a Broadway production from shows.json
 * @param {object[]} shows every production (all markets)
 * @param {string} today YYYY-MM-DD
 * @param {{ announced?: Array<{parentId: string, url?: string}> }} [opts]
 * @returns {Array<{where: string, start: string|null, started: boolean, announced?: boolean, year?: number|null}>} soonest first
 */
function nextLivesOf(show, shows, today, { announced = [] } = {}) {
  if (!show) return [];
  const ids = new Set([show.slug, show.id].filter(Boolean));
  const revival = show.isRevival === true || show.type === 'revival' || (Array.isArray(show.tags) && show.tags.includes('revival'));
  const ownStart = show.openingDate || show.previewsStartDate || '';
  // Title matching needs a new work with a known start: a revival's title is shared by unrelated productions.
  const keys = revival || !ownStart ? new Set() : titleKeys(show.title);
  // Where the show came FROM: a market that had this title before Broadway (Cursed Child in the West End)
  // gets no title-only match, so a re-staging there never reads as the show's next life.
  const origins = new Set();
  if (keys.size) {
    for (const x of shows || []) {
      const w = x && x !== show && whereOf(x);
      const st = x && (x.previewsStartDate || x.openingDate);
      if (w && st && st < ownStart && [...titleKeys(x.title)].some((k) => keys.has(k))) origins.add(w);
    }
  }
  const endBy = show.closingDate ? `${Number(show.closingDate.slice(0, 4)) + TITLE_MATCH_YEARS}${show.closingDate.slice(4)}` : null;
  const seen = new Set();
  const out = [];
  for (const x of shows || []) {
    if (!x || x === show || ids.has(x.id) || ids.has(x.slug) || x.status === 'closed' || seen.has(x.slug)) continue;
    const where = whereOf(x);
    if (!where) continue;
    const start = x.previewsStartDate || x.openingDate || null;
    const linked = ids.has(x.tourOf) || ids.has(x.transferOf)
      || (show.transferredTo && (x.slug === show.transferredTo || x.id === show.transferredTo));
    const sameTitle = !linked && keys.size > 0 && !origins.has(where) && [...titleKeys(x.title)].some((k) => keys.has(k))
      && !!start && start > ownStart && (!endBy || start <= endBy);
    if (!linked && !sameTitle) continue;
    seen.add(x.slug);
    out.push({ where, start, started: !!start && start <= today });
  }
  // A tour Tours To You lists with no dates yet, unless a dated tour already covers it.
  const ann = (announced || []).find((a) => a && ids.has(a.parentId));
  if (ann && !out.some((n) => n.where === 'National tour')) {
    out.push({ where: 'National tour', start: ann.firstDate || null, started: false, announced: true, year: Number.isInteger(ann.tourYear) ? ann.tourYear : null });
  }
  return out.sort((a, b) => String(a.start || '9').localeCompare(String(b.start || '9')));
}

/**
 * The announced-tour list kept in data/audit/tour-autocreate.json across runs: discovery reads only part
 * of Tours To You each run, so a page not read this run keeps its earlier entry; a page read this run
 * is replaced by what this run found (dropped when it no longer reads as announced). Entries whose
 * parent is gone from the show list are dropped.
 */
function mergeAnnounced(prev, found, readSlugs, shows, nowIso = new Date().toISOString(), eligibleSlugs = null) {
  const read = new Set(readSlugs || []);
  // A page Tours To You dropped, or one now ruled out as not a production, leaves the list.
  const eligible = Array.isArray(eligibleSlugs) ? new Set(eligibleSlugs) : null;
  const ids = new Set((shows || []).flatMap((s) => [s && s.id, s && s.slug]).filter(Boolean));
  const kept = (prev || []).filter((a) => a && !read.has(a.slug) && (!eligible || eligible.has(a.slug)));
  const prevBySlug = new Map((prev || []).filter(Boolean).map((a) => [a.slug, a]));
  const fresh = (found || []).map((a) => ({ ...a, seenAt: (prevBySlug.get(a.slug) || {}).seenAt || nowIso, lastSeen: nowIso }));
  return [...kept, ...fresh].filter((a) => ids.has(a.parentId)).sort((a, b) => a.slug.localeCompare(b.slug));
}

module.exports = { nextLivesOf, mergeAnnounced, whereOf, TITLE_MATCH_YEARS };
