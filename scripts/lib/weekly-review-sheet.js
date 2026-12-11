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
const DEFAULT_MAX_UPDATES = 120;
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

function norm(v) {
  return String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function people(list) {
  const seen = new Set();
  for (const p of Array.isArray(list) ? list : []) {
    const name = norm(p && p.name);
    if (!name) continue;
    seen.add(`${name}|${norm(p && p.role)}`);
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
  if ((before.previewsStartDate || null) !== (after.previewsStartDate || null)) out.push('first preview date');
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
  const maxUpdates = opts.maxUpdates ?? DEFAULT_MAX_UPDATES;
  const before = new Map((baseline || []).map((s) => [s.id, s]));
  const added = [];
  const updated = [];

  for (const show of current || []) {
    if (!isListable(show)) continue;
    const prev = before.get(show.id);
    // A show that was on the site but not on the Broadway/Off-Broadway lists (West End, regional...) and moved onto them is new to the volunteer.
    if (!prev || !isListable(prev)) {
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

  // Intentionally NOT isBroadwayCategory: the helper also matches off-broadway, and this sort puts strict Broadway first.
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

/**
 * Refuse a baseline that cannot be a real snapshot, so a bad fetch never turns every show into "New show".
 * @returns {void} throws on a baseline that is missing, empty or far smaller than the current list.
 */
function assertSaneBaseline(baselineShows, currentShows) {
  if (!Array.isArray(baselineShows) || baselineShows.length === 0) {
    throw new Error('Baseline has no shows array. Refusing to write a sheet that would call every show new.');
  }
  if (!Array.isArray(currentShows) || currentShows.length === 0) {
    throw new Error('Current shows.json has no shows array.');
  }
  const base = baselineShows.filter(isListable).length;
  const now = currentShows.filter(isListable).length;
  if (base < now * 0.5) {
    throw new Error(`Baseline has ${base} Broadway/Off-Broadway shows against ${now} now. Refusing: that looks like a bad snapshot, not real growth.`);
  }
}

/** Parse --since: a date (00:00 UTC) or a full UTC timestamp. Returns epoch ms, or null if invalid or in the future. */
function parseSince(text, nowMs = Date.now()) {
  const t = String(text || '');
  const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)Z)?$/.exec(t);
  if (!m) return null;
  const ms = Date.parse(m[2] ? `${m[1]}T${m[2]}Z` : `${m[1]}T00:00:00Z`);
  return Number.isFinite(ms) && ms <= nowMs ? ms : null;
}

/** Remove a credential from text that may be shown or logged. */
function scrubSecrets(text, token) {
  let out = String(text);
  if (token) out = out.split(token).join('***');
  out = out.replace(/x-access-token:[^@\s]+@/g, 'x-access-token:***@');
  if (token) out = out.split(Buffer.from(`x-access-token:${token}`).toString('base64')).join('***');
  return out;
}

module.exports = {
  HEADER, DEFAULT_MAX_UPDATES, diffShows, changedFields, formatDate, people, isListable,
  assertSaneBaseline, parseSince, scrubSecrets,
};
