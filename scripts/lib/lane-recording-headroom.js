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
 * BRO-8432: decide, BEFORE anything is downloaded, which show/nights the archive keeps. The old flow imported in whatever
 * order artifacts were listed and refused anything that did not fit the total budget (red). With ~24 MB nights and 20+
 * openings a month, eight Nov 18 to Dec 1 nights were refused every morning from Dec 13 on: always red, never kept.
 *
 * The rule is the one retention applies: pinned nights always, then newest first (at most keepPerShow per show) until the
 * first night that does not fit; everything older is outside the archive. So the post-import retention pass removes only
 * what this already left out. Incoming nights outside the plan are skipped on purpose (a notice, never red) and not
 * downloaded. Nothing is evicted here: the import runs over the cap and retention trims after it, so a failed import
 * never costs an archived night.
 *
 * Bytes are per kind: an incoming artifact replaces the archived copy of its own kind (importRecording keeps the larger
 * one, so the larger size is planned), and the other kind stays.
 *
 * @param {object} o
 * @param {{show:string,night:string,kind?:string,bytes:number}[]} o.existing archived show/night/kinds, bytes on disk
 * @param {{name:string,show:string,night:string,kind?:string,bytes:number}[]} o.incoming artifacts to import; bytes is the
 *   artifact size (an estimate of the stored size, capped at maxNightBytes)
 * @param {number} o.maxTotalBytes
 * @param {number} o.maxNightBytes
 * @param {number} o.keepPerShow
 * @param {readonly string[]} [o.pinned]
 * @returns {{keep: string[], importNames: string[], skip: {name:string, unit:string}[], evict: string[], plannedBytes: number}}
 */
function planArchive({ existing = [], incoming = [], maxTotalBytes, maxNightBytes, keepPerShow, pinned = PINNED_NIGHTS }) {
  const units = new Map(); // 'show/night' -> {key, show, night, kinds: Map(kind -> bytes)}
  const unit = (show, night) => {
    const k = `${show}/${night}`;
    if (!units.has(k)) units.set(k, { key: k, show, night, kinds: new Map() });
    return units.get(k);
  };
  const add = (u, kind, bytes) => u.kinds.set(kind, Math.max(u.kinds.get(kind) || 0, bytes));
  for (const e of existing) add(unit(e.show, e.night), e.kind || '_all', Math.max(0, Number(e.bytes) || 0));
  for (const a of incoming) add(unit(a.show, a.night), a.kind || '_all', Math.min(Math.max(0, Number(a.bytes) || 0), maxNightBytes));
  const bytesOf = (u) => [...u.kinds.values()].reduce((t, b) => t + b, 0);
  const pin = new Set(pinned);
  const keep = new Set();
  let total = 0;
  for (const u of units.values()) if (pin.has(u.key)) { keep.add(u.key); total += bytesOf(u); } // pins are kept unconditionally, as retention does
  const rest = [...units.values()].filter((u) => !pin.has(u.key)).sort((a, b) => b.night.localeCompare(a.night) || b.show.localeCompare(a.show)); // exact reverse of retention's removal order
  const perShow = new Map();
  let full = false;
  for (const u of rest) {
    if ((perShow.get(u.show) || 0) >= keepPerShow) continue;
    const b = bytesOf(u);
    if (full || total + b > maxTotalBytes) { full = true; continue; } // newest first: once one does not fit, older ones are out too
    keep.add(u.key);
    total += b;
    perShow.set(u.show, (perShow.get(u.show) || 0) + 1);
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

/**
 * The total budget importRecording checks during a run: the cap plus room for every artifact being imported. The archive
 * may sit over the cap on disk until the post-import retention pass trims it, so a full archive never refuses (red) a
 * night the plan chose, and nothing archived is deleted before its replacement has imported.
 * @param {number} maxTotalBytes
 * @param {number} maxNightBytes
 * @param {number} importing how many artifacts this run imports
 */
function importRunTotalBytes(maxTotalBytes, maxNightBytes, importing) {
  return maxTotalBytes + Math.max(0, importing | 0) * (maxNightBytes + 8 * 1024 * 1024); // + manifest and meta per night
}

module.exports = { preImportTotalBytes, isBeyondRetention, isHarmlessOverBudget, planArchive, importRunTotalBytes, PINNED_NIGHTS, MAX_INCOMING_NIGHTS };
