/**
 * London near-opening coverage (BRO-9524), pure.
 *
 * Discovery reads the London listings (TodayTix, Official London Theatre,
 * Theatremonkey, LondonTheatre.co.uk). A show those listings carry can still
 * miss shows.json (a row cap, a page never read, a dedup false positive, a
 * crash mid-run), and then its reviews arrive days after opening night: 6 of
 * 109 London openings from Oct 15 to Dec 17 2026 were added on or after
 * opening night, Sophie's Surprise Christmas Party 12 days late.
 *
 * This names every listed London show whose first performance is close
 * (started up to `pastDays` ago or starting within `aheadDays`) and that no
 * London row in shows.json, pending add-show plan or retired id accounts
 * for. scripts/check-off-broadway-source-coverage.js runs it daily and
 * alerts on new gaps; discovery itself adds the show on its next run, so the
 * alert means the automatic path is broken, not that someone must add it.
 */

'use strict';

// venue-write-guard-ok: venue strings here go into an in-memory gap report and the
// coverage state file's ledger, never into shows.json.

const { normalizeTitle, foldDiacritics } = require('./title-match');

const DAY_MS = 86400000;
const LONDON_CATEGORIES = new Set(['west-end', 'off-west-end']);

// "Julius Caesar - Globe", "Pride - Bridge Theatre": listings add the house
// after a dash; shows.json may or may not. A listing row may also carry a
// subtitle after a colon ("Frozen: The Musical"), so a listing row also
// tries the part before the colon; a shows.json row does not, or an old
// "Frozen: The Musical" row would hide a new "Frozen".
function titleKeys(title, { colon = true } = {}) {
  const t = String(title || '');
  const keys = new Set([normalizeTitle(t)]);
  const dash = t.split(/\s+[-\u2013\u2014]\s+/);
  if (dash.length > 1) keys.add(normalizeTitle(dash[0]));
  if (colon) {
    const c = t.split(/:\s+/);
    if (c.length > 1) keys.add(normalizeTitle(c[0]));
  }
  keys.delete('');
  return [...keys];
}

function slugOf(title) {
  return foldDiacritics(normalizeTitle(title)).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function isoDay(v) {
  if (!v) return null;
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

/**
 * @param {object} args
 * @param {{title:string, venue?:string, previewsStartDate?:string, closingDate?:string, source?:string}[]} args.rows listing rows
 * @param {object[]} args.shows shows.json rows
 * @param {object[]} [args.pendingShows] add-show plan shows
 * @param {{id:string,title?:string}[]} [args.retired] retired-show-ids.json
 * @param {string} args.todayIso
 * @param {number} [args.pastDays=14]
 * @param {number} [args.aheadDays=28]
 * @param {number} [args.closedGraceDays=60] a closed row older than this does not count as listed
 * @param {number} [args.retiredGraceDays=365] a retired id older than this does not hide a listing
 * @returns {{title:string, venue:string|null, start:string, sources:string[]}[]}
 */
function findNearOpeningGaps({ rows, shows, pendingShows = [], retired = [], todayIso, pastDays = 14, aheadDays = 28, closedGraceDays = 60, retiredGraceDays = 365 }) {
  const today = Date.parse(`${todayIso}T00:00:00Z`);
  // A run that closed long ago does not account for a new listing of the
  // same title: that is a revival, which needs its own row.
  const closedCutoff = new Date(today - closedGraceDays * DAY_MS).toISOString().slice(0, 10);
  const known = new Set();
  for (const s of [...(shows || []), ...(pendingShows || [])]) {
    if (!s || !s.title) continue;
    if (s.category && !LONDON_CATEGORIES.has(s.category)) continue;
    const closed = isoDay(s.closingDate);
    // A closed row with no closing date is historical too.
    if (s.status === 'closed' && (!closed || closed < closedCutoff)) continue;
    for (const k of titleKeys(s.title, { colon: false })) known.add(k);
  }
  // Retired ids hide a listing only while recent: a retirement from years
  // back must not hide a later production of the same title.
  const retiredCutoff = today - retiredGraceDays * DAY_MS;
  const retiredSlugs = new Set();
  for (const r of retired || []) {
    if (!r || !(Date.parse(r.retiredAt) >= retiredCutoff)) continue;
    // retired-show-ids.json covers every market; only a London id hides a London listing.
    if (!/-(?:off-)?west-end-\d{4}/.test(String(r.id || ''))) continue;
    if (r.title) retiredSlugs.add(slugOf(r.title));
    if (r.id) retiredSlugs.add(String(r.id).replace(/-(?:off-)?west-end-\d{4}.*$/, ''));
  }
  const byKey = new Map();
  for (const row of rows || []) {
    if (!row || !row.title) continue;
    const start = isoDay(row.previewsStartDate || row.openingDate);
    if (!start) continue;
    const days = (Date.parse(`${start}T00:00:00Z`) - today) / DAY_MS;
    if (days < -pastDays || days > aheadDays) continue;
    const end = isoDay(row.closingDate);
    if (end && end < todayIso) continue;
    const keys = titleKeys(row.title);
    if (keys.some(k => known.has(k))) continue;
    if (retiredSlugs.has(slugOf(row.title))) continue;
    const key = keys[0];
    const hit = byKey.get(key);
    if (hit) { if (row.source && !hit.sources.includes(row.source)) hit.sources.push(row.source); continue; }
    byKey.set(key, { title: row.title, venue: row.venue || null, start, sources: row.source ? [row.source] : [] });
  }
  return [...byKey.values()].sort((a, b) => a.start.localeCompare(b.start));
}

module.exports = { findNearOpeningGaps, titleKeys };
