'use strict';
// BRO-7167: the morning import trims the private archive to its total byte budget BEFORE importing, then imports. With
// the archive already at the cap, every new night is refused as over-budget (runs 42271306379, 42394058660, 42504014736
// on 2026-11-06..08: 106846388 bytes > 104857600 total) and the job goes red until the post-import trim, one run late.
// Trim to the cap minus room for the incoming artifacts instead, so the import that follows always fits.
// Lives outside scripts/lib/lane-recorded-nights/ on purpose: that folder is lane code and changing it changes arming.

const MAX_INCOMING_NIGHTS = 4; // headroom is bounded so one huge backlog cannot wipe the archive

/**
 * @param {{maxTotalBytes: number, maxNightBytes: number}} budgets the import module's MAX_TOTAL_BYTES / MAX_NIGHT_BYTES
 * @param {number|number[]} incoming how many artifacts are about to be imported, or each one's size in bytes (each is
 *   reserved at most maxNightBytes, so a small or skipped artifact does not cost the archive a whole night)
 * @returns {number} the total the archive must be trimmed to before importing
 */
function preImportTotalBytes({ maxTotalBytes, maxNightBytes }, incoming) {
  const sizes = Array.isArray(incoming) ? incoming.map((b) => Math.min(Math.max(0, Number(b) || 0), maxNightBytes)) : Array(Math.max(0, incoming | 0)).fill(maxNightBytes);
  const room = sizes.sort((a, b) => b - a).slice(0, MAX_INCOMING_NIGHTS).reduce((t, b) => t + b, 0);
  return Math.max(0, maxTotalBytes - room);
}

/**
 * An over-budget artifact whose night is older than every night the archive keeps would be evicted by retention the
 * moment it was imported, so refusing it loses nothing and must not turn the job red (five Sep 28 to Oct 29 nights did).
 * @param {string} night YYYY-MM-DD of the refused artifact
 * @param {string[]} archivedNights nights currently in the archive (any show)
 */
function isBeyondRetention(night, archivedNights) {
  const isNight = (n) => /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(String(n));
  const kept = (archivedNights || []).filter(isNight).sort(); // a stray directory name never decides what is old
  return isNight(night) && kept.length > 0 && String(night) < kept[0];
}

/**
 * True only for an `over-budget` refusal caused by the archive TOTAL (not one night being too big on its own) for a night
 * retention would evict anyway. A per-night overrun is a recorder size regression and stays red.
 */
function isHarmlessOverBudget(result, night, archivedNights) {
  return !!result && result.status === 'over-budget' && /total/.test(String(result.detail || '')) && isBeyondRetention(night, archivedNights);
}

/**
 * BRO-8432: nights the recorded-night fixtures replay (scripts/lib/lane-recorded-nights/<show>.js). Retention never drops
 * them, so a busy month cannot evict the one night a fixture was built from. Add a night here when you add a fixture.
 */
const PINNED_NIGHTS = Object.freeze([
  'galileo-2026/2026-12-06',
  'inter-alia-2026/2026-12-01',
  'west-end-lives-of-others-2026/2026-10-29',
]);

/**
 * BRO-8432: decide, BEFORE anything is downloaded or imported, which show/nights the archive keeps. The old flow imported
 * in whatever order artifacts were listed, refused anything that did not fit the total budget (red), and let retention
 * evict nights the same run had just imported. With ~25 MB nights and 20+ openings a month, eight Nov 18 to Dec 1 nights
 * were refused every morning from Dec 13 on: always red, never imported, and the nights were never going to be kept.
 *
 * The rule is the one retention applies (pinned nights, then newest first, at most keepPerShow per show, within the total
 * budget), so the post-import retention pass never removes what this kept. Incoming nights that do not make the cut are
 * skipped on purpose (a notice, never red) and not downloaded.
 *
 * @param {object} o
 * @param {{show:string,night:string,bytes:number}[]} o.existing show/nights already archived, bytes on disk
 * @param {{name:string,show:string,night:string,bytes:number}[]} o.incoming artifacts to import; bytes is the artifact
 *   size (an estimate of the stored size, capped at maxNightBytes per artifact)
 * @param {number} o.maxTotalBytes
 * @param {number} o.maxNightBytes
 * @param {number} o.keepPerShow
 * @param {readonly string[]} [o.pinned]
 * @returns {{keep: string[], importNames: string[], skip: {name:string, unit:string}[], evict: string[], plannedBytes: number}}
 */
function planArchive({ existing = [], incoming = [], maxTotalBytes, maxNightBytes, keepPerShow, pinned = PINNED_NIGHTS }) {
  const units = new Map(); // 'show/night' -> {show, night, bytes}
  const unit = (show, night) => {
    const k = `${show}/${night}`;
    if (!units.has(k)) units.set(k, { key: k, show, night, bytes: 0 });
    return units.get(k);
  };
  for (const e of existing) unit(e.show, e.night).bytes += Math.max(0, Number(e.bytes) || 0);
  for (const a of incoming) unit(a.show, a.night).bytes += Math.min(Math.max(0, Number(a.bytes) || 0), maxNightBytes);
  const pin = new Set(pinned);
  const order = [...units.values()].sort((a, b) => (pin.has(b.key) - pin.has(a.key)) || b.night.localeCompare(a.night) || a.show.localeCompare(b.show));
  const perShow = new Map();
  const keep = new Set();
  let total = 0;
  for (const u of order) {
    const pinnedUnit = pin.has(u.key);
    if (!pinnedUnit && (perShow.get(u.show) || 0) >= keepPerShow) continue;
    if (total + u.bytes > maxTotalBytes && keep.size > 0) continue;
    keep.add(u.key);
    total += u.bytes;
    if (!pinnedUnit) perShow.set(u.show, (perShow.get(u.show) || 0) + 1);
  }
  const existingKeys = new Set(existing.map((e) => `${e.show}/${e.night}`));
  return {
    keep: [...keep],
    importNames: incoming.filter((a) => keep.has(`${a.show}/${a.night}`)).map((a) => a.name),
    skip: incoming.filter((a) => !keep.has(`${a.show}/${a.night}`)).map((a) => ({ name: a.name, unit: `${a.show}/${a.night}` })),
    evict: [...existingKeys].filter((k) => !keep.has(k)).sort(),
    plannedBytes: total,
  };
}

module.exports = { preImportTotalBytes, isBeyondRetention, isHarmlessOverBudget, planArchive, PINNED_NIGHTS, MAX_INCOMING_NIGHTS };
