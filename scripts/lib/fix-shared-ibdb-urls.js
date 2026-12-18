'use strict';

/**
 * Shared-ibdbUrl self-heal (decision logic).
 *
 * validate-data.js hard-fails when two shows share an ibdbUrl ("each IBDB
 * production maps to one show; null the stale url on the revival entry so it
 * can't inherit the original production's dates"). That error blocked the
 * Update Show Status discovery commit daily from 2026-07-03 (The Sound of
 * Music 1998/2026, A Few Good Men 1989/2026) until someone hand-edited
 * shows.json. This module implements the validator's prescribed remedy as a
 * sweep: the EARLIEST production keeps the URL, every later entry (the
 * revival that inherited it from a stub/copy) gets it nulled. Enrichment
 * (backfill-ibdb-urls.js / auto-fix-show-data.js) can later re-add the
 * revival's own correct URL.
 */

/** Sort key: openingDate, else previewDate, else trailing year in the id, else +Inf. */
function productionEpoch(show) {
  for (const field of ['openingDate', 'previewDate']) {
    const t = show[field] ? Date.parse(show[field]) : NaN;
    if (!Number.isNaN(t)) return t;
  }
  const yearMatch = /(\d{4})$/.exec(show.id || '');
  if (yearMatch) return Date.parse(`${yearMatch[1]}-01-01`);
  return Infinity;
}

/**
 * Plan which shows should have their ibdbUrl nulled.
 *
 * @param {Array<object>} shows - shows.json entries
 * @returns {Array<{id: string, ibdbUrl: string, keptOn: string}>} one entry
 *   per show that must be cleared (empty array = nothing shared)
 */
function planSharedIbdbUrlFixes(shows) {
  const groups = new Map();
  for (const s of shows) {
    if (!s.ibdbUrl) continue;
    if (!groups.has(s.ibdbUrl)) groups.set(s.ibdbUrl, []);
    groups.get(s.ibdbUrl).push(s);
  }

  const fixes = [];
  for (const [url, members] of groups) {
    if (members.length < 2) continue;
    const sorted = [...members].sort((a, b) => {
      const d = productionEpoch(a) - productionEpoch(b);
      if (d !== 0) return d;
      return String(a.id).localeCompare(String(b.id)); // deterministic tie-break
    });
    const keeper = sorted[0];
    for (const stale of sorted.slice(1)) {
      fixes.push({ id: stale.id, ibdbUrl: url, keptOn: keeper.id });
    }
  }
  return fixes;
}

/**
 * BRO-8228: the shared-ibdbUrl fixes a save would CREATE. A url counts as newly
 * shared when at least one row holding it differs from the file being replaced
 * (`beforeRows`): a new row, or a row whose ibdbUrl changed. Pairs already on
 * disk are left for fix-shared-ibdb-urls.js, so an unrelated writer's save
 * never rewrites rows it did not touch. Same remedy as the sweep: the earliest
 * production keeps the url.
 *
 * Why it exists: backfill-cast.js copied an empty-cast tombstone's queried url
 * (the 2006 Three Days of Rain page) onto the 2026 revival on every run; the
 * sweep nulled it and the next run put it back, failing test.yml's "Run data
 * validation" step each time (5 of 14 sampled incidents, 2026-11-09..12-16).
 *
 * @param {Array<object>} shows - rows about to be written
 * @param {Array<object>} beforeRows - rows of the file being replaced
 * @returns {Array<{id: string, ibdbUrl: string, keptOn: string}>}
 */
function newlySharedIbdbUrlFixes(shows, beforeRows) {
  const before = new Map();
  for (const s of beforeRows || []) if (s && s.id) before.set(s.id, s.ibdbUrl || null);
  const changedUrls = new Set();
  for (const s of shows || []) {
    if (s && s.ibdbUrl && (!before.has(s.id) || before.get(s.id) !== s.ibdbUrl)) changedUrls.add(s.ibdbUrl);
  }
  if (changedUrls.size === 0) return [];
  return planSharedIbdbUrlFixes(shows).filter((f) => changedUrls.has(f.ibdbUrl));
}

/**
 * BRO-8228: may `url` be copied onto show `id`? No when another show already
 * holds it: an IBDB production page belongs to one show (validate-data.js
 * "Shared ibdbUrl"). Returns the other holder's id, or null when the url is free.
 */
function ibdbUrlHeldElsewhere(shows, id, url) {
  if (!url) return null;
  const other = (shows || []).find((s) => s && s.id !== id && s.ibdbUrl === url);
  return other ? other.id : null;
}

module.exports = { planSharedIbdbUrlFixes, productionEpoch, newlySharedIbdbUrlFixes, ibdbUrlHeldElsewhere };
