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
 * BRO-8228: a save may not make two rows share an ibdbUrl. A row this save adds,
 * or whose ibdbUrl it changes, keeps its on-disk url (null for a new row) when
 * any other row holds the same url. Rows the save did not change are never
 * rewritten (an established holder stays put); pairs already on disk are left
 * for fix-shared-ibdb-urls.js. Mutates `shows`, like holdUncheckedLongRuntimes.
 * Exact string compare, the same as validate-data.js "Shared ibdbUrl".
 *
 * Why it exists: backfill-cast.js copied an empty-cast tombstone's queried url
 * (the 2006 Three Days of Rain page) onto the 2026 revival on every run; a later
 * job nulled it and the next run put it back, failing test.yml's "Run data
 * validation" step each time (5 of 14 sampled incidents, 2026-11-09..12-16).
 *
 * @param {Array<object>} shows - rows about to be written (mutated)
 * @param {() => Array<object>} onDiskRows - rows of the file being replaced
 * @param {{env?: object}} [opts]
 * @returns {Array<{id: string, value: string, kept: string|null, heldBy: string}>}
 */
function holdNewlySharedIbdbUrls(shows, onDiskRows, opts = {}) {
  const env = opts.env || process.env;
  if (env.SHOWS_IBDB_SHARE_GUARD_DISABLED === 'true') return [];
  const holders = new Map();
  for (const s of shows || []) if (s && s.ibdbUrl) (holders.get(s.ibdbUrl) || holders.set(s.ibdbUrl, []).get(s.ibdbUrl)).push(s);
  const shared = [...holders.values()].filter((g) => g.length > 1);
  if (shared.length === 0) return [];
  const before = new Map();
  for (const s of onDiskRows() || []) if (s && s.id) before.set(s.id, s.ibdbUrl || null);
  const held = [];
  for (const group of shared) {
    for (const row of group) {
      const prev = before.has(row.id) ? before.get(row.id) : null;
      if (prev === row.ibdbUrl) continue; // unchanged by this save: never rewritten here
      // Name the established holder when there is one (another changed row may be held too).
      const other = group.find((o) => o !== row && before.get(o.id) === row.ibdbUrl) || group.find((o) => o !== row);
      held.push({ id: row.id, value: row.ibdbUrl, kept: prev, heldBy: other.id });
    }
  }
  const byId = new Map((shows || []).filter(Boolean).map((s) => [s.id, s]));
  for (const h of held) byId.get(h.id).ibdbUrl = h.kept;
  // A restored url can itself be taken by another row in this save (A: U->V while C: null->U):
  // that row falls back to no url, which can never collide.
  for (const h of held) {
    if (h.kept && ibdbUrlHeldElsewhere(shows, h.id, h.kept)) { h.kept = null; byId.get(h.id).ibdbUrl = null; }
  }
  return held;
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

/**
 * BRO-8228: backfill-cast.js's sync of each cast file's ibdbUrl onto its show.
 * Skips a url another show holds (an empty-cast tombstone stamps the page it
 * QUERIED, which can be an earlier production of the same title). Mutates `shows`.
 *
 * @param {Array<object>} shows
 * @param {(id: string) => (object|null)} readCastFile - parsed cast file, or null when absent
 * @returns {{synced: string[], skipped: Array<{id: string, ibdbUrl: string, holder: string}>}}
 */
function syncIbdbUrlsFromCastFiles(shows, readCastFile) {
  const before = (shows || []).map((s) => ({ id: s.id, ibdbUrl: s.ibdbUrl || null }));
  const changed = [];
  for (const show of shows || []) {
    const cast = readCastFile(show.id);
    // The show's own link wins (BRO-10182): a corrected link was put back to the wrong run from the old
    // cast file on the next pass. backfill-cast.js re-reads such a file from the corrected link instead.
    if (!cast || !cast.ibdbUrl || show.ibdbUrl) continue;
    show.ibdbUrl = cast.ibdbUrl;
    changed.push(show.id);
  }
  // Judge ownership on the whole proposed mapping.
  // Same rule (and kill switch) as the shows-write-guard save.
  const held = holdNewlySharedIbdbUrls(shows, () => before);
  const heldIds = new Set(held.map((h) => h.id));
  return {
    synced: changed.filter((id) => !heldIds.has(id)),
    skipped: held.map((h) => ({ id: h.id, ibdbUrl: h.value, holder: h.heldBy })),
  };
}

module.exports = { planSharedIbdbUrlFixes, productionEpoch, holdNewlySharedIbdbUrls, ibdbUrlHeldElsewhere, syncIbdbUrlsFromCastFiles };
