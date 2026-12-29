'use strict';
// BRO-10189: which diary entries sit on a copy of a show we have a page for? Pure; the reading and
// writing is in scripts/refile-diary-entries.js.

/**
 * @param entries [{ table, id, show_id, date_seen? }]
 * @param diaryById Map of diary-catalogue id -> row
 * @param map from buildPageMap()
 * @returns [{ table, id, from, to, reason, dateSeen }]
 */
function planRefiles(entries, diaryById, map) {
  const out = [];
  for (const e of entries) {
    const row = diaryById.get(e.show_id);
    if (!row) continue;
    // A want-to-see or a list entry has no visit date to go by.
    const hit = e.table === 'reviews' ? map.pageForVisit(row, e.date_seen) : map.pageForRow(row);
    if (hit) out.push({ table: e.table, id: e.id, from: e.show_id, to: hit.id, reason: hit.reason, dateSeen: e.date_seen || null });
  }
  return out;
}

/** Too many moves in one night means the show list or the matching broke, not that readers were busy. */
const NIGHTLY_LIMIT = 200;

module.exports = { planRefiles, NIGHTLY_LIMIT };
