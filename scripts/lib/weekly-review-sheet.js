'use strict';
/**
 * Weekly volunteer review sheet: pure diff of two shows.json snapshots.
 *
 * Output rows match the "Broadway Scorecard: shows to check" Google Sheet
 * (columns A-H; the volunteer fills in I-L). Only Broadway and Off-Broadway
 * shows are listed. New shows are any id missing from the baseline; updates are
 * shows still running or upcoming whose cast, creative team, dates or theater
 * changed. Reordering a cast list is not a change.
 */

const HEADER = [
  'Show', 'Page on the site', 'What changed', 'Type', 'Theater',
  'First performance', 'What to check', 'Looks right',
  'Your correction', 'Source for your correction', 'Status', 'Note from Tom',
];

const SITE = 'https://broadwayscorecard.com/show/';
const TYPES = { broadway: 'Broadway', 'off-broadway': 'Off-Broadway' };
const LIVE_STATUSES = new Set(['open', 'previews', 'upcoming', 'announced']);
const STATUS_RANK = { previews: 0, open: 1, upcoming: 2, announced: 3 };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function isListable(show) {
  return !!show && !!TYPES[show.category] && !show.localOnly && !show._devOnly;
}

function formatDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  if (!m) return 'Not announced';
  return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}

function people(list) {
  const seen = new Set();
  for (const p of Array.isArray(list) ? list : []) {
    const name = String((p && p.name) || '').trim().toLowerCase();
    if (!name) continue;
    seen.add(`${name}|${String((p && p.role) || '').trim().toLowerCase()}`);
  }
  return [...seen].sort();
}

function sameList(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Which tracked fields differ between two versions of the same show. */
function changedFields(before, after) {
  const out = [];
  if (!sameList(people(before.cast), people(after.cast))) out.push('cast');
  if (!sameList(people(before.creativeTeam), people(after.creativeTeam))) out.push('creative team');
  if ((before.openingDate || null) !== (after.openingDate || null)) out.push('opening date');
  if ((before.closingDate || null) !== (after.closingDate || null)) out.push('closing date');
  if ((before.venue || null) !== (after.venue || null)) out.push('theater');
  return out;
}

function joinAnd(items) {
  return items.join(' and ');
}

function baseRow(show) {
  return [
    show.title || show.id,
    SITE + (show.slug || show.id),
    '',
    TYPES[show.category],
    show.venue || 'Not announced',
    formatDate(show.previewsStartDate || show.openingDate),
    '',
    false,
  ];
}

function newShowCheck(show) {
  const hasCast = people(show.cast).length > 0;
  const hasTeam = people(show.creativeTeam).length > 0;
  if (show.status === 'closed') return 'Older show added to the archive. Are the dates and theater right?';
  if (!hasCast && !hasTeam) return 'No cast or creative team yet. Add them if announced.';
  const parts = [hasCast && 'cast', hasTeam && 'creative team'].filter(Boolean);
  return `Does the ${joinAnd(parts)} look right and current?`;
}

/**
 * @param {object[]} baseline shows as of the cutoff
 * @param {object[]} current  shows now
 * @param {{maxUpdates?: number}} [opts]
 * @returns {{rows: Array<Array<string|boolean>>, counts: object}}
 */
function diffShows(baseline, current, opts = {}) {
  const maxUpdates = opts.maxUpdates || 80;
  const before = new Map((baseline || []).map((s) => [s.id, s]));
  const added = [];
  const updated = [];

  for (const show of current || []) {
    if (!isListable(show)) continue;
    const prev = before.get(show.id);
    if (!prev) {
      const row = baseRow(show);
      row[2] = 'New show';
      row[6] = newShowCheck(show);
      added.push({ show, row });
      continue;
    }
    if (!LIVE_STATUSES.has(show.status)) continue;
    const fields = changedFields(prev, show);
    if (fields.length === 0) continue;
    const row = baseRow(show);
    row[2] = `Updated: ${fields.join(', ')}`;
    row[6] = `Does the ${joinAnd(fields)} look right and current?`;
    updated.push({ show, row });
  }

  const typeOrder = (e) => (e.show.category === 'broadway' ? 0 : 1);
  const byTitle = (a, b) => String(a.show.title).localeCompare(String(b.show.title));
  added.sort((a, b) => typeOrder(a) - typeOrder(b) || byTitle(a, b));
  updated.sort((a, b) =>
    typeOrder(a) - typeOrder(b)
    || (STATUS_RANK[a.show.status] ?? 9) - (STATUS_RANK[b.show.status] ?? 9)
    || byTitle(a, b));

  const shownUpdates = updated.slice(0, maxUpdates);
  return {
    rows: [...added, ...shownUpdates].map((e) => e.row),
    counts: {
      added: added.length,
      updated: updated.length,
      updatedShown: shownUpdates.length,
      updatedOverflow: updated.length - shownUpdates.length,
    },
  };
}

module.exports = { HEADER, diffShows, changedFields, formatDate, people, isListable };
